/**
 * opencode-agent-plugins — pid lock files with serialised stale takeover.
 *
 * A lock is a file created with O_EXCL holding the owner pid and a random
 * per-process token. The token matters when a pid is reused (after a
 * reboot, or in containers where pids are deterministic and a restarted
 * OpenCode gets the same pid as the one that crashed): a lock carrying this
 * process's pid but not its token was left by an earlier process and is
 * stale, instead of counting as "held by me" forever. Taking over a
 * stale lock (dead owner, or older than `staleMs`) must not let two
 * processes both believe they hold it: with a naive "check, rm, create", B
 * can delete the fresh lock A created after both saw the same stale file.
 *
 * Takeover is therefore serialised by a short-lived guard file
 * (`<lock>.takeover`, also O_EXCL): only the guard holder may delete the
 * main lock, and it re-checks staleness while holding the guard. A fresh
 * lock can only appear after the guard holder deleted the stale one, so the
 * re-check can never delete a live holder's lock. After every successful
 * create the file is re-read to confirm ownership.
 *
 * Residual: a guard left by a process that crashed inside the (microsecond)
 * takeover window is itself considered stale after `GUARD_STALE_MS`; if two
 * processes then reclaim that abandoned guard at the same instant, the
 * original race can reappear once. This requires a crash plus a second
 * coincidence and is accepted.
 */

import crypto from "node:crypto";
import fs from "node:fs";

const GUARD_STALE_MS = 10_000;
/** Identifies this process instance, independent of pid reuse. */
const PROCESS_TOKEN = crypto.randomBytes(12).toString("hex");
const LOCK_CONTENT = `${process.pid} ${PROCESS_TOKEN}\n`;

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** True when `file` exists and its owner is dead (or it is older than `staleMs`). */
export function isStale(file: string, staleMs?: number): boolean {
  let content: string;
  let mtimeMs: number;
  try {
    content = fs.readFileSync(file, "utf8");
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return false; // gone (or unreadable): nothing to take over
  }
  const [pidField, token] = content.trim().split(/\s+/);
  const owner = Number.parseInt(pidField ?? "", 10);
  // Our own pid only counts as alive with our own token: anything else is
  // an earlier process that had the same pid.
  if (owner === process.pid) {
    if (token !== PROCESS_TOKEN) return true;
  } else if (!pidAlive(owner)) {
    return true;
  }
  return staleMs !== undefined && Date.now() - mtimeMs > staleMs;
}

function createExclusive(file: string): boolean {
  try {
    fs.writeFileSync(file, LOCK_CONTENT, { flag: "wx", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** Acquire the takeover guard, reclaiming one abandoned by a dead process. */
function acquireGuard(guard: string): boolean {
  if (createExclusive(guard)) return true;
  if (!isStale(guard, GUARD_STALE_MS)) return false;
  fs.rmSync(guard, { force: true });
  return createExclusive(guard);
}

/**
 * Remove `file` if it is stale, serialised by the takeover guard. Returns
 * false when another process is taking over right now.
 */
export function takeOverStale(file: string, staleMs?: number): boolean {
  const guard = `${file}.takeover`;
  if (!acquireGuard(guard)) return false;
  try {
    if (isStale(file, staleMs)) fs.rmSync(file, { force: true });
    return true;
  } finally {
    unlock(guard);
  }
}

/** One attempt to acquire `file`. Returns true when this process holds it. */
export function tryLock(file: string, staleMs?: number): boolean {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (createExclusive(file)) {
      // Re-read after write: confirm nobody replaced the file in between.
      try {
        return fs.readFileSync(file, "utf8") === LOCK_CONTENT;
      } catch {
        return false;
      }
    }
    if (!isStale(file, staleMs)) {
      // Held by a live process (or vanished just now: retry once).
      if (fs.existsSync(file)) return false;
      continue;
    }
    if (!takeOverStale(file, staleMs)) return false;
  }
  return false;
}

/** Release `file` only when this process still owns it. */
export function unlock(file: string): void {
  try {
    if (fs.readFileSync(file, "utf8") === LOCK_CONTENT) fs.rmSync(file);
  } catch {
    // already gone
  }
}
