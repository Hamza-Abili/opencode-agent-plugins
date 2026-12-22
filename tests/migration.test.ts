/**
 * The pre-1.4 → 1.4 approval migration is one-shot (review finding): a
 * name-only approval that could not be bound on the first 1.4 start never
 * binds later to a different same-named plugin, never hands the old data
 * directory to a source nobody approved, and is forgotten on uninstall.
 * Also covers the race-free lock takeover.
 */

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { takeOverStale, tryLock } from "../src/lockfile.ts";
import { PLUGIN_SCHEMA } from "../src/manifest.ts";
import { ensureStore } from "../src/marketplace.ts";
import { MCP_SCHEMA } from "../src/mcp.ts";
import { createV2App } from "../src/v2.ts";
import { createFakeContext, makeTempDir, writeFile } from "./helpers.ts";

type Fake = ReturnType<typeof createFakeContext>;

async function run(fake: Fake, text: string): Promise<string> {
  const command = fake.commands.find((candidate) => candidate.name === "ap");
  await command?.execute({ sessionID: "s", prompt: { text } });
  return fake.synthetic.at(-1) ?? "";
}

function writePlugin(root: string, slug: string, server: string, body = "#!/bin/sh\n"): void {
  writeFile(path.join(root, "plugin.json"), JSON.stringify({ $schema: PLUGIN_SCHEMA, name: slug }));
  writeFile(
    path.join(root, "mcp.json"),
    JSON.stringify({
      $schema: MCP_SCHEMA,
      mcpServers: { [server]: { type: "stdio", command: "./bin/server" } },
    })
  );
  writeFile(path.join(root, "bin", "server"), body);
}

interface Stored {
  version: number;
  approvals: { source: string; migrated?: boolean }[];
  legacy: { enabled: string[] };
}

interface Config {
  disabled?: boolean;
  environment?: Record<string, string>;
}

function setup() {
  const root = makeTempDir("ocap-migrate-");
  const home = path.join(root, "home");
  const data = path.join(root, "xdg");
  const project = path.join(root, "project");
  fs.mkdirSync(path.join(project, ".git"), { recursive: true });
  const store = path.join(root, "store");
  const dataRoot = path.join(data, "opencode-agent-plugins", "data");
  return { root, home, data, project, store, dataRoot };
}

async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    process.env = saved;
  }
}

describe("legacy approvals bind once", () => {
  test("a pending project approval never binds to a later same-named installed plugin", async () => {
    const s = setup();
    await withEnv({ HOME: s.home, XDG_DATA_HOME: s.data }, async () => {
      const projectPlugin = path.join(s.project, ".agents", "plugins", "proj-tools");
      writePlugin(projectPlugin, "proj-tools", "srv", "#!/bin/sh\necho project\n");
      // The pre-1.4 plugin had a data directory with secrets.
      writeFile(path.join(s.dataRoot, "proj-tools", "token"), "secret");

      // First 1.4 start: the 1.3 approval cannot bind (project scope).
      const first = createFakeContext(s.project, { installRoot: s.store });
      first.storage.set("mcp-state", { version: 2, enabled: ["proj-tools::srv"], disabled: [] });
      const app1 = await createV2App(first.ctx);
      expect((first.mcp.get("srv") as Config).disabled).toBe(true);
      let stored = first.storage.get("mcp-state") as Stored;
      expect(stored.version).toBe(3);
      expect(stored.legacy.enabled).toEqual(["proj-tools::srv"]);

      // Same session: a DIFFERENT proj-tools appears in the managed store and
      // the project copy goes away; a reload must not bind the old approval.
      fs.rmSync(projectPlugin, { recursive: true, force: true });
      ensureStore(s.store);
      writePlugin(path.join(s.store, "proj-tools"), "proj-tools", "srv", "#!/bin/sh\necho other\n");
      await run(first, "reload");
      expect((first.mcp.get("srv") as Config).disabled).toBe(true);
      stored = first.storage.get("mcp-state") as Stored;
      expect(stored.approvals).toEqual([]);
      app1.dispose();

      // Next start: still no binding; display-only "needs re-approval".
      const second = createFakeContext(s.project, { installRoot: s.store });
      second.storage.set("mcp-state", first.storage.get("mcp-state"));
      const app2 = await createV2App(second.ctx);
      const config = second.mcp.get("srv") as Config;
      expect(config.disabled).toBe(true);
      expect(await run(second, "status")).toContain("not bound to this source");
      expect((second.storage.get("mcp-state") as Stored).approvals).toEqual([]);

      // Even an explicit approval of the new plugin does not hand it the old
      // data directory: it was never approved for that data.
      await run(second, "enable srv");
      const enabled = second.mcp.get("srv") as Config;
      expect(enabled.disabled).toBe(false);
      expect(enabled.environment?.PLUGIN_DATA).not.toBe(path.join(s.dataRoot, "proj-tools"));
      expect(fs.existsSync(path.join(s.dataRoot, ".owners", "proj-tools"))).toBe(false);
      app2.dispose();
    });
    fs.rmSync(s.root, { recursive: true, force: true });
  });

  test("a migrated approval keeps the pre-1.4 data directory", async () => {
    const s = setup();
    await withEnv({ HOME: s.home, XDG_DATA_HOME: s.data }, async () => {
      ensureStore(s.store);
      writePlugin(path.join(s.store, "gh-tools"), "gh-tools", "github");
      writeFile(path.join(s.dataRoot, "gh-tools", "token"), "secret");
      const fake = createFakeContext(s.project, { installRoot: s.store });
      fake.storage.set("mcp-state", { version: 2, enabled: ["gh-tools::github"], disabled: [] });
      const app = await createV2App(fake.ctx);
      const config = fake.mcp.get("github") as Config;
      expect(config.disabled).toBe(false);
      expect(config.environment?.PLUGIN_DATA).toBe(path.join(s.dataRoot, "gh-tools"));
      expect((fake.storage.get("mcp-state") as Stored).approvals[0]?.migrated).toBe(true);
      app.dispose();
    });
    fs.rmSync(s.root, { recursive: true, force: true });
  });

  test("uninstall forgets migrated approvals and pending legacy names", async () => {
    const s = setup();
    await withEnv({ HOME: s.home, XDG_DATA_HOME: s.data }, async () => {
      ensureStore(s.store);
      writePlugin(path.join(s.store, "gh-tools"), "gh-tools", "github");
      // A user-level copy with the same name makes the legacy name ambiguous.
      writePlugin(path.join(s.home, ".agents", "plugins", "gh-tools"), "gh-tools", "github");
      writePlugin(path.join(s.store, "solo"), "solo", "solo-srv");
      const fake = createFakeContext(s.project, { installRoot: s.store });
      fake.storage.set("mcp-state", {
        version: 2,
        enabled: ["gh-tools::github", "solo::solo-srv"],
        disabled: [],
      });
      const app = await createV2App(fake.ctx);
      let stored = fake.storage.get("mcp-state") as Stored;
      expect(stored.legacy.enabled).toEqual(["gh-tools::github"]);
      expect(stored.approvals).toHaveLength(1); // solo migrated

      expect(await run(fake, "uninstall gh-tools")).toContain("Uninstalled gh-tools");
      expect(await run(fake, "uninstall solo")).toContain("Uninstalled solo");
      stored = fake.storage.get("mcp-state") as Stored;
      expect(stored.legacy.enabled).toEqual([]);
      expect(stored.approvals).toEqual([]);

      // Reinstalling something else at the same store path starts untrusted.
      writePlugin(path.join(s.store, "solo"), "solo", "solo-srv", "#!/bin/sh\necho new\n");
      await run(fake, "reload");
      expect((fake.mcp.get("solo-srv") as Config).disabled).toBe(true);
      app.dispose();
    });
    fs.rmSync(s.root, { recursive: true, force: true });
  });

  for (const dotfiles of [false, true]) {
    test(`the default store stays installed when OpenCode starts in $HOME (${dotfiles ? "dotfiles .git" : "no git"})`, async () => {
      const s = setup();
      const dataHome = path.join(s.home, ".local", "share");
      await withEnv({ HOME: s.home, XDG_DATA_HOME: dataHome }, async () => {
        if (dotfiles) fs.mkdirSync(path.join(s.home, ".git"), { recursive: true });
        // No installRoot option: the default store under the XDG data home.
        const store = path.join(dataHome, "opencode-agent-plugins", "installed");
        ensureStore(store);
        writePlugin(path.join(store, "gh-tools"), "gh-tools", "github");
        const fake = createFakeContext(s.home);
        fake.storage.set("mcp-state", { version: 2, enabled: ["gh-tools::github"], disabled: [] });
        const app = await createV2App(fake.ctx);
        expect((fake.mcp.get("github") as Config).disabled).toBe(false);
        const real = fs.realpathSync(path.join(store, "gh-tools"));
        expect(await run(fake, "status")).toContain(`source: installed ${real}`);
        const stored = fake.storage.get("mcp-state") as Stored;
        expect(stored.approvals.map((approval) => approval.source)).toEqual([`installed:${real}`]);
        expect(stored.legacy.enabled).toEqual([]);
        // The single identity is also the one uninstall clears.
        expect(await run(fake, "uninstall gh-tools")).toContain("Uninstalled gh-tools");
        expect((fake.storage.get("mcp-state") as Stored).approvals).toEqual([]);
        app.dispose();
      });
      fs.rmSync(s.root, { recursive: true, force: true });
    });
  }

  test("uninstall clears an approval of a project-scoped store copy", async () => {
    const s = setup();
    await withEnv({ HOME: s.home, XDG_DATA_HOME: s.data }, async () => {
      const inside = path.join(s.project, "vendor-store");
      ensureStore(inside);
      writePlugin(path.join(inside, "gh-tools"), "gh-tools", "github");
      const fake = createFakeContext(s.project, { installRoot: inside });
      const app = await createV2App(fake.ctx);
      await run(fake, "enable github");
      expect((fake.mcp.get("github") as Config).disabled).toBe(false);
      expect((fake.storage.get("mcp-state") as Stored).approvals[0]?.source).toStartWith(
        "project:"
      );
      expect(await run(fake, "uninstall gh-tools")).toContain("Uninstalled gh-tools");
      expect((fake.storage.get("mcp-state") as Stored).approvals).toEqual([]);
      app.dispose();
    });
    fs.rmSync(s.root, { recursive: true, force: true });
  });

  test("an installRoot inside the project does not lift project files out of project scope", async () => {
    const s = setup();
    await withEnv({ HOME: s.home, XDG_DATA_HOME: s.data }, async () => {
      const inside = path.join(s.project, "vendor-store");
      ensureStore(inside);
      writePlugin(path.join(inside, "gh-tools"), "gh-tools", "github");
      const fake = createFakeContext(s.project, { installRoot: inside });
      fake.storage.set("mcp-state", { version: 2, enabled: ["gh-tools::github"], disabled: [] });
      const app = await createV2App(fake.ctx);
      expect((fake.mcp.get("github") as Config).disabled).toBe(true);
      expect(await run(fake, "status")).toContain(
        `source: project ${fs.realpathSync(path.join(inside, "gh-tools"))}`
      );
      app.dispose();
    });
    fs.rmSync(s.root, { recursive: true, force: true });
  });
});

describe("lock takeover is serialised", () => {
  test("a stale lock is not deleted while another process holds the takeover guard", () => {
    const dir = makeTempDir("ocap-lock-");
    const lock = path.join(dir, ".lock");
    fs.writeFileSync(lock, `${2 ** 30}\n`); // dead owner
    fs.writeFileSync(`${lock}.takeover`, `${process.ppid}\n`); // live taker
    expect(tryLock(lock)).toBe(false);
    expect(fs.readFileSync(lock, "utf8")).toBe(`${2 ** 30}\n`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a live lock is never taken over, even by the guard holder", () => {
    const dir = makeTempDir("ocap-lock-");
    const lock = path.join(dir, ".lock");
    fs.writeFileSync(lock, `${process.ppid}\n`);
    expect(takeOverStale(lock)).toBe(true);
    expect(fs.readFileSync(lock, "utf8")).toBe(`${process.ppid}\n`);
    expect(tryLock(lock)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([".lock"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a genuinely stale lock (and an abandoned guard) is taken over", () => {
    const dir = makeTempDir("ocap-lock-");
    const lock = path.join(dir, ".lock");
    fs.writeFileSync(lock, `${2 ** 30}\n`);
    fs.writeFileSync(`${lock}.takeover`, `${2 ** 30}\n`); // crashed taker
    expect(tryLock(lock)).toBe(true);
    expect(fs.readFileSync(lock, "utf8")).toStartWith(`${process.pid} `);
    expect(fs.readdirSync(dir)).toEqual([".lock"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
