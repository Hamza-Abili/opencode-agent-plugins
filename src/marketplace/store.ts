/**
 * opencode-agent-plugins — managed install store.
 *
 * Provenance, listing, crash recovery and uninstall. Only directories named
 * as managed entries are ever plugins; backups and staging copies are
 * internal and recovered or removed on startup.
 */

import fs from "node:fs";
import path from "node:path";
import { isInside, listEntries, pathExists, readJSON, realpathOrNull } from "../fs.ts";
import { pidAlive, tryLock, unlock } from "../lockfile.ts";
import { logger } from "../log.ts";
import type { Provenance } from "./types.ts";
import { ENTRY_NAME_PATTERN, isRecord } from "./util.ts";

export function provenanceFile(storeRoot: string, name: string): string {
  return path.join(storeRoot, ".provenance", `${name}.json`);
}

export function readProvenance(storeRoot: string, name: string): Provenance | null {
  if (!ENTRY_NAME_PATTERN.test(name)) return null;
  const parsed = readJSON(provenanceFile(storeRoot, name));
  if (parsed.error !== undefined || !isRecord(parsed.value)) return null;
  const value = parsed.value;
  if (
    typeof value.name !== "string" ||
    typeof value.marketplace !== "string" ||
    typeof value.commit !== "string" ||
    typeof value.installedAt !== "string" ||
    !isRecord(value.source) ||
    (value.source.type !== "url" && value.source.type !== "git-subdir") ||
    typeof value.source.url !== "string"
  ) {
    return null;
  }
  return value as unknown as Provenance;
}

export function listInstalled(storeRoot: string): string[] {
  const entries = listEntries(storeRoot);
  if (entries === null) return [];
  return entries
    .filter((entry) => entry.kind === "dir" && ENTRY_NAME_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/** Marker identifying a directory as this plugin's managed install store. */
export const STORE_MARKER = ".opencode-agent-plugins-store";

/** Create the store (if needed) and its marker. */
export function ensureStore(storeRoot: string): void {
  fs.mkdirSync(storeRoot, { recursive: true });
  const marker = path.join(storeRoot, STORE_MARKER);
  if (!pathExists(marker)) {
    fs.writeFileSync(marker, `${JSON.stringify({ version: 1 })}\n`, { mode: 0o600 });
  }
}

/**
 * True only for a directory this plugin created as its store. Stores written
 * by versions before the marker existed are recognised by their
 * `.provenance/` directory and get the marker added.
 */
export function isManagedStore(storeRoot: string): boolean {
  if (pathExists(path.join(storeRoot, STORE_MARKER))) return true;
  try {
    if (fs.statSync(path.join(storeRoot, ".provenance")).isDirectory()) {
      ensureStore(storeRoot);
      return true;
    }
  } catch {
    // not a store
  }
  return false;
}

export { pidAlive };

const LOCK_FILE = ".lock";
/**
 * A store lock older than this is taken over even if its pid looks alive
 * (pid reused by an unrelated process after a crash). Far above the worst
 * case of an install: a few sequential git calls of at most 2 minutes each.
 */
export const STORE_LOCK_STALE_MS = 30 * 60 * 1000;

export function storeLockPath(storeRoot: string): string {
  return path.join(storeRoot, LOCK_FILE);
}

/** User-facing message when the store lock is held. */
export function storeLockedMessage(storeRoot: string): string {
  const lock = storeLockPath(storeRoot);
  return `another install/update is running (lock ${lock}) — try again; if none is running, remove ${lock}`;
}
/** Legacy `.tmp-XXXXXX` directories (no pid) older than this are stale. */
const LEGACY_TMP_AGE_MS = 60 * 60 * 1000;

/**
 * Exclusive store lock for install/update/uninstall/cleanup. The lock file
 * holds the owner pid and a per-process token; a lock left by a dead process,
 * by an earlier process with the same pid, or older than
 * `STORE_LOCK_STALE_MS` is taken over without a double-holder race (see
 * `lockfile.ts`). Returns a release function, or null when another live
 * process holds the lock.
 */
export function acquireStoreLock(storeRoot: string): (() => void) | null {
  const lock = storeLockPath(storeRoot);
  if (!tryLock(lock, STORE_LOCK_STALE_MS)) return null;
  return () => unlock(lock);
}

function internalOwnerPid(
  name: string
): { kind: "backup" | "staging" | "tmp"; entry?: string; pid?: number } | null {
  const swap = /^(.+)\.(backup|staging)-(\d+)$/.exec(name);
  if (swap !== null && ENTRY_NAME_PATTERN.test(swap[1])) {
    return { kind: swap[2] as "backup" | "staging", entry: swap[1], pid: Number(swap[3]) };
  }
  const tmp = /^\.tmp-(?:(\d+)-)?[A-Za-z0-9]+$/.exec(name);
  if (tmp !== null) return { kind: "tmp", pid: tmp[1] !== undefined ? Number(tmp[1]) : undefined };
  return null;
}

/**
 * Remove internal staging/backup leftovers from interrupted installs. Runs
 * only inside a marked store, under the store lock, and only touches
 * directories whose naming matches ours and whose owning process is gone
 * (another live instance may be mid-install).
 */
export function cleanupInternalDirs(storeRoot: string): void {
  if (!isManagedStore(storeRoot)) return;
  const release = acquireStoreLock(storeRoot);
  if (release === null) {
    logger.debug("install store is locked by another process — cleanup skipped");
    return;
  }
  // We hold the store lock, so no install of THIS process is in flight: a
  // directory carrying our pid was left by an earlier process with that pid.
  const ownerAlive = (pid: number) => pid !== process.pid && pidAlive(pid);
  try {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(storeRoot, { withFileTypes: true });
    } catch {
      return;
    }
    const handled = new Set<string>();
    // Recover interrupted update swaps first: the only working copy may live
    // in a backup directory.
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const owner = internalOwnerPid(entry.name);
      if (owner === null || owner.kind !== "backup" || owner.entry === undefined) continue;
      handled.add(entry.name);
      if (owner.pid !== undefined && ownerAlive(owner.pid)) continue;
      const destination = path.join(storeRoot, owner.entry);
      const backup = path.join(storeRoot, entry.name);
      try {
        if (pathExists(destination)) {
          fs.rmSync(backup, { recursive: true, force: true });
        } else {
          fs.renameSync(backup, destination);
          logger.warn(`recovered interrupted update: restored ${owner.entry}`);
        }
      } catch (error) {
        logger.warn(`cannot recover backup ${entry.name}: ${String(error)}`);
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || handled.has(entry.name)) continue;
      const owner = internalOwnerPid(entry.name);
      if (owner === null) continue;
      const full = path.join(storeRoot, entry.name);
      if (owner.pid !== undefined) {
        if (ownerAlive(owner.pid)) continue;
      } else {
        // Legacy temp dir without a pid: only when clearly abandoned.
        try {
          if (Date.now() - fs.statSync(full).mtimeMs < LEGACY_TMP_AGE_MS) continue;
        } catch {
          continue;
        }
      }
      try {
        fs.rmSync(full, { recursive: true, force: true });
        logger.info(`removed stale install directory ${entry.name}`);
      } catch (error) {
        logger.warn(`cannot remove stale install directory ${entry.name}: ${String(error)}`);
      }
    }
  } finally {
    release();
  }
}

export function uninstallEntry(storeRoot: string, name: string): { ok: boolean; message: string } {
  if (!ENTRY_NAME_PATTERN.test(name))
    return { ok: false, message: `invalid plugin name ${JSON.stringify(name)}` };
  if (!isManagedStore(storeRoot)) {
    return { ok: false, message: `${name} is not installed in the managed store` };
  }
  const release = acquireStoreLock(storeRoot);
  if (release === null) return { ok: false, message: storeLockedMessage(storeRoot) };
  try {
    return uninstallLocked(storeRoot, name);
  } finally {
    release();
  }
}

function uninstallLocked(storeRoot: string, name: string): { ok: boolean; message: string } {
  const directory = path.join(storeRoot, name);
  const hasDestination = pathExists(directory);
  let leftovers: string[] = [];
  try {
    leftovers = fs
      .readdirSync(storeRoot)
      .filter(
        (entry) => entry.startsWith(`${name}.backup-`) || entry.startsWith(`${name}.staging-`)
      );
  } catch {
    leftovers = [];
  }
  if (!hasDestination && leftovers.length === 0) {
    return { ok: false, message: `${name} is not installed in the managed store` };
  }
  if (hasDestination) {
    const realStore = realpathOrNull(storeRoot);
    const realDir = realpathOrNull(directory);
    if (realStore === null || realDir === null || !isInside(realDir, realStore)) {
      return { ok: false, message: "refusing to remove a directory outside the managed store" };
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
  for (const entry of leftovers) {
    fs.rmSync(path.join(storeRoot, entry), { recursive: true, force: true });
  }
  fs.rmSync(provenanceFile(storeRoot, name), { force: true });
  return {
    ok: true,
    message: hasDestination
      ? `removed ${directory}`
      : `removed interrupted install leftovers for ${name}`,
  };
}
