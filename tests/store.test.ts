/**
 * Managed-store safety (audit P2-2): startup cleanup only runs inside a
 * store this plugin created, only touches its own naming patterns, never a
 * live process's in-flight directories, and installRoot must be absolute.
 */

import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  acquireStoreLock,
  cleanupInternalDirs,
  ensureStore,
  isManagedStore,
  STORE_LOCK_STALE_MS,
  STORE_MARKER,
  uninstallEntry,
} from "../src/marketplace.ts";
import { parseOptions, resolveInstallRoot } from "../src/options.ts";
import { createV2App } from "../src/v2.ts";
import { createFakeContext, makeTempDir, writeFile } from "./helpers.ts";

const DEAD_PID = 2 ** 30;

describe("cleanupInternalDirs", () => {
  test("never touches a directory that is not a marked store", () => {
    const dir = makeTempDir("ocap-store-");
    for (const name of [
      "thesis",
      "thesis.backup-2024",
      "photos.backup-20241201",
      ".tmp-notes",
      "site.staging-1",
    ]) {
      writeFile(path.join(dir, name, "keep.txt"), "user data");
    }
    cleanupInternalDirs(dir);
    expect(fs.readdirSync(dir).sort()).toEqual(
      [
        ".tmp-notes",
        "photos.backup-20241201",
        "site.staging-1",
        "thesis",
        "thesis.backup-2024",
      ].sort()
    );
    expect(isManagedStore(dir)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a pre-marker store with .provenance is recognised and marked", () => {
    const dir = makeTempDir("ocap-store-");
    fs.mkdirSync(path.join(dir, ".provenance"));
    expect(isManagedStore(dir)).toBe(true);
    expect(fs.existsSync(path.join(dir, STORE_MARKER))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("in-flight directories of a live process are left alone", () => {
    const dir = makeTempDir("ocap-store-");
    ensureStore(dir);
    writeFile(path.join(dir, "demo", "plugin.json"), "{}");
    writeFile(path.join(dir, `demo.staging-${process.ppid}`, "x"), "live");
    writeFile(path.join(dir, `.tmp-${process.ppid}-abc123`, "x"), "live");
    writeFile(path.join(dir, `.tmp-${DEAD_PID}-abc123`, "x"), "dead");
    writeFile(path.join(dir, `demo.backup-${DEAD_PID}`, "x"), "dead");
    cleanupInternalDirs(dir);
    const names = fs.readdirSync(dir);
    expect(names).toContain(`demo.staging-${process.ppid}`);
    expect(names).toContain(`.tmp-${process.ppid}-abc123`);
    expect(names).not.toContain(`.tmp-${DEAD_PID}-abc123`);
    expect(names).not.toContain(`demo.backup-${DEAD_PID}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("cleanup is skipped while another live process holds the store lock", () => {
    const dir = makeTempDir("ocap-store-");
    ensureStore(dir);
    fs.writeFileSync(path.join(dir, ".lock"), `${process.ppid}\n`);
    writeFile(path.join(dir, `demo.staging-${DEAD_PID}`, "x"), "dead");
    cleanupInternalDirs(dir);
    expect(fs.existsSync(path.join(dir, `demo.staging-${DEAD_PID}`))).toBe(true);
    expect(acquireStoreLock(dir)).toBeNull();
    // A lock left by a dead process is taken over.
    fs.writeFileSync(path.join(dir, ".lock"), `${DEAD_PID}\n`);
    const release = acquireStoreLock(dir);
    expect(release).not.toBeNull();
    release?.();
    expect(fs.existsSync(path.join(dir, ".lock"))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("store lock survives crashes and pid reuse", () => {
  test("a lock with our pid but another process's token is stale", () => {
    const dir = makeTempDir("ocap-store-");
    ensureStore(dir);
    const lock = path.join(dir, ".lock");
    // Left by an earlier process that had the same pid (reboot/container),
    // in the 1.4 format and in the old pid-only format.
    for (const leftover of [`${process.pid} 0123456789abcdef\n`, `${process.pid}\n`]) {
      fs.writeFileSync(lock, leftover);
      const release = acquireStoreLock(dir);
      expect(release).not.toBeNull();
      // While we hold it, a second acquire in this process is refused.
      expect(acquireStoreLock(dir)).toBeNull();
      release?.();
      expect(fs.existsSync(lock)).toBe(false);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a lock whose pid looks alive is taken over after the age cap", () => {
    const dir = makeTempDir("ocap-store-");
    ensureStore(dir);
    const lock = path.join(dir, ".lock");
    fs.writeFileSync(lock, `${process.ppid} othertoken\n`); // pid reused by a live process
    expect(acquireStoreLock(dir)).toBeNull();
    const young = (Date.now() - STORE_LOCK_STALE_MS + 60_000) / 1000;
    fs.utimesSync(lock, young, young);
    expect(acquireStoreLock(dir)).toBeNull();
    const old = (Date.now() - STORE_LOCK_STALE_MS - 60_000) / 1000;
    fs.utimesSync(lock, old, old);
    const release = acquireStoreLock(dir);
    expect(release).not.toBeNull();
    release?.();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("the locked message names the lock path", () => {
    const dir = makeTempDir("ocap-store-");
    ensureStore(dir);
    fs.writeFileSync(path.join(dir, ".lock"), `${process.ppid}\n`);
    const result = uninstallEntry(dir, "demo");
    expect(result.ok).toBe(false);
    expect(result.message).toContain(path.join(dir, ".lock"));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("cleanup removes leftovers carrying our own pid from an earlier process", () => {
    const dir = makeTempDir("ocap-store-");
    ensureStore(dir);
    writeFile(path.join(dir, `demo.staging-${process.pid}`, "x"), "old");
    cleanupInternalDirs(dir);
    expect(fs.existsSync(path.join(dir, `demo.staging-${process.pid}`))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("startup cleanup is isolated", () => {
  test("a throwing cleanup logs a warning and the plugin still loads", async () => {
    const dir = makeTempDir("ocap-store-");
    ensureStore(dir);
    fs.writeFileSync(path.join(dir, ".lock"), `${process.ppid}\n`);
    const realExists = fs.existsSync;
    const exists = spyOn(fs, "existsSync").mockImplementation((file) => {
      if (String(file).endsWith(".lock")) throw new Error("EIO: simulated");
      return realExists(file);
    });
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      const fake = createFakeContext(path.join(import.meta.dir, "fixtures"), { installRoot: dir });
      const app = await createV2App(fake.ctx);
      expect(fake.commands.some((command) => command.name === "ap")).toBe(true);
      expect(lines.some((line) => line.includes("install store cleanup failed"))).toBe(true);
      app.dispose();
    } finally {
      exists.mockRestore();
      log.mockRestore();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("installRoot must be absolute", () => {
  test("relative values fall back to the default store; ~ expands", () => {
    const fallback = parseOptions({}, "/tmp").installRoot;
    expect(resolveInstallRoot("relative/store")).toBe(fallback);
    expect(resolveInstallRoot("~/store")).toBe(path.join(process.env.HOME ?? "", "store"));
    expect(resolveInstallRoot("/abs/store/")).toBe("/abs/store/");
    expect(parseOptions({ installRoot: "./x" }, "/tmp").installRoot).toBe(fallback);
  });
});
