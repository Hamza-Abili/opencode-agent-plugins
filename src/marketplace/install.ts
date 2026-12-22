/**
 * opencode-agent-plugins — marketplace installation.
 *
 * Installs run only from explicit commands. Git sources are cloned into a
 * private temp directory, validated with the full plugin loader, copied with
 * symlink-escape checks, and swapped into place atomically with provenance
 * and rollback.
 */

import fs from "node:fs";
import path from "node:path";
import { discoverPluginRoot } from "../discovery.ts";
import { isInside, pathExists, realpathOrNull } from "../fs.ts";
import { resolveNpmSource } from "../packages.ts";
import {
  acquireStoreLock,
  ensureStore,
  provenanceFile,
  readProvenance,
  storeLockedMessage,
} from "./store.ts";
import {
  COMMIT_PATTERN,
  type Installer,
  type InstallResult,
  type Marketplace,
  type MarketplaceEntry,
  type MarketplaceSourceGit,
  type Provenance,
  SAFE_SHA_PATTERN,
} from "./types.ts";
import { ENTRY_NAME_PATTERN } from "./util.ts";

interface FetchedSource {
  sourceDir: string;
  tempDir: string;
  commit: string;
}

/**
 * Validate a candidate plugin tree. When `expectedName` is given, the
 * manifest name must equal it: a catalog entry `foo` must not install a
 * plugin that calls itself `bar`.
 */
function validateTarget(dir: string, expectedName?: string): string | null {
  const plugin = discoverPluginRoot(dir);
  if (plugin === null) {
    return "not a valid Agent Plugin (manifest rejected, unreadable, or escaping the plugin root)";
  }
  if (expectedName !== undefined && plugin.slug !== expectedName) {
    return `plugin.json name ${JSON.stringify(plugin.slug)} does not match the entry name ${JSON.stringify(expectedName)}`;
  }
  return null;
}

/**
 * Local and npm sources stay in place, so their directory and manifest name
 * may legitimately differ from the catalog entry (trust is bound to the
 * location, not the name). Say so instead of hiding it.
 */
function nameNote(dir: string, entryName: string): string {
  const slug = discoverPluginRoot(dir)?.slug;
  return slug !== undefined && slug !== entryName
    ? `\n⚠ the plugin calls itself ${JSON.stringify(slug)} (catalog entry ${JSON.stringify(entryName)})`
    : "";
}

/** Strict `git rev-parse` output: exactly one full commit id. */
function parseCommit(stdout: string | undefined, output: string): string | null {
  const text = (stdout ?? output).trim();
  return COMMIT_PATTERN.test(text) ? text : null;
}

async function revParse(installer: Installer, cwd: string, spec: string): Promise<string | null> {
  const result = await installer.git(["rev-parse", "--verify", "--quiet", spec], cwd);
  if (result.code !== 0) return null;
  return parseCommit(result.stdout, result.output);
}

/**
 * Resolve the commit to check out without DWIM ambiguity: a full sha is
 * used as-is; a ref must resolve as exactly one of a remote branch or a tag
 * (both with different commits is refused); no ref means the remote HEAD.
 */
async function resolveTarget(
  installer: Installer,
  tempDir: string,
  source: MarketplaceSourceGit
): Promise<{ commit: string } | { error: string }> {
  if (source.sha !== undefined) {
    const sha = source.sha.toLowerCase();
    if (!SAFE_SHA_PATTERN.test(sha)) {
      return {
        error:
          "git sha must be a full 40- or 64-hex commit id (an abbreviated pin is ambiguous; reinstall with a full commit id)",
      };
    }
    return { commit: sha };
  }
  if (source.ref !== undefined) {
    const branch = await revParse(installer, tempDir, `refs/remotes/origin/${source.ref}^{commit}`);
    const tag = await revParse(installer, tempDir, `refs/tags/${source.ref}^{commit}`);
    if (branch !== null && tag !== null && branch !== tag) {
      return {
        error: `git ref ${source.ref} is ambiguous (a branch and a tag point to different commits)`,
      };
    }
    const commit = branch ?? tag;
    if (commit === null) return { error: `git ref ${source.ref} not found` };
    return { commit };
  }
  const head = await revParse(installer, tempDir, "HEAD^{commit}");
  if (head === null) return { error: "cannot resolve the repository HEAD" };
  return { commit: head };
}

/**
 * Reject symlinks that resolve outside the plugin tree (or dangling ones)
 * before copying: the installed tree must contain exactly what the loader
 * validated, never a window into the host filesystem.
 */
function escapingSymlink(root: string): string | null {
  const realRoot = realpathOrNull(root) ?? root;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const candidate = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const real = realpathOrNull(candidate);
        if (real === null) return `dangling symlink ${candidate}`;
        if (!isInside(real, realRoot)) return `symlink ${candidate} escapes the plugin tree`;
      } else if (entry.isDirectory()) {
        stack.push(candidate);
      }
    }
  }
  return null;
}

/** Copy a plugin tree, excluding VCS metadata, after escape checks. */
function copyTree(sourceRoot: string, destination: string): string | null {
  const escapeError = escapingSymlink(sourceRoot);
  if (escapeError !== null) return escapeError;
  try {
    fs.cpSync(sourceRoot, destination, {
      recursive: true,
      dereference: true,
      filter: (entry) => !entry.split(path.sep).includes(".git"),
    });
  } catch (error) {
    return `copy failed: ${String(error)}`;
  }
  return null;
}

/**
 * Clone and validate a git entry into a temp directory. The caller owns
 * `tempDir` and must remove it.
 */
async function fetchGitSource(
  installer: Installer,
  source: MarketplaceSourceGit,
  expectedName: string
): Promise<{ fetched: FetchedSource } | { error: string }> {
  let tempDir: string;
  try {
    ensureStore(installer.storeRoot);
    tempDir = fs.mkdtempSync(path.join(installer.storeRoot, `.tmp-${process.pid}-`));
  } catch (error) {
    return { error: `cannot prepare install store: ${String(error)}` };
  }
  const fail = (error: string) => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    return { error };
  };
  try {
    const clone = await installer.git(
      // `--` stops option parsing even if a URL slips through validation.
      ["clone", "--quiet", "--no-checkout", "--filter=blob:none", "--", source.url, tempDir],
      installer.storeRoot
    );
    if (clone.code !== 0) return fail(`git clone failed: ${clone.output.trim()}`);
    const target = await resolveTarget(installer, tempDir, source);
    if ("error" in target) return fail(target.error);
    let checkout = await installer.git(["checkout", "--quiet", "--detach", target.commit], tempDir);
    if (checkout.code !== 0 && source.sha !== undefined) {
      // A pinned commit outside the advertised refs: fetch it explicitly.
      await installer.git(["fetch", "--quiet", "origin", target.commit], tempDir);
      checkout = await installer.git(["checkout", "--quiet", "--detach", target.commit], tempDir);
    }
    if (checkout.code !== 0) {
      return fail(`git checkout ${target.commit} failed: ${checkout.output.trim()}`);
    }
    const rev = await installer.git(["rev-parse", "HEAD"], tempDir);
    if (rev.code !== 0) return fail(`git rev-parse failed: ${rev.output.trim()}`);
    const commit = parseCommit(rev.stdout, rev.output);
    if (commit === null) return fail("git rev-parse did not return a full commit id");
    if (commit !== target.commit) {
      return fail(`checked-out commit ${commit} does not match the requested ${target.commit}`);
    }

    let sourceDir = tempDir;
    if (source.path !== undefined) {
      const candidate = path.resolve(tempDir, source.path);
      const realTemp = realpathOrNull(tempDir) ?? tempDir;
      const realSource = realpathOrNull(candidate);
      if (realSource === null || !isInside(realSource, realTemp)) {
        return fail(`plugin path ${source.path} escapes the repository`);
      }
      sourceDir = realSource;
    }
    const validationError = validateTarget(sourceDir, expectedName);
    if (validationError !== null) {
      return fail(`repository does not contain a valid Agent Plugin: ${validationError}`);
    }
    return { fetched: { sourceDir, tempDir, commit } };
  } catch (error) {
    return fail(`git install failed: ${String(error)}`);
  }
}

function writeProvenance(installer: Installer, provenance: Provenance): void {
  const file = provenanceFile(installer.storeRoot, provenance.name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, JSON.stringify(provenance, null, 2));
  fs.renameSync(temp, file);
}

export async function installEntry(
  installer: Installer,
  marketplace: Marketplace,
  entry: MarketplaceEntry
): Promise<InstallResult> {
  if (!ENTRY_NAME_PATTERN.test(entry.name)) {
    return { ok: false, message: `invalid plugin name ${JSON.stringify(entry.name)}` };
  }
  if (entry.installation === "NOT_AVAILABLE") {
    return { ok: false, message: `${entry.name} is marked NOT_AVAILABLE by its marketplace` };
  }
  const destination = path.join(installer.storeRoot, entry.name);

  if (entry.source.type === "local") {
    // Re-resolve at install time: the path may have been missing or benign
    // when the catalog was parsed and replaced since.
    const realRoot = realpathOrNull(marketplace.root);
    const realSource = realpathOrNull(entry.source.path);
    if (realRoot === null || realSource === null || !isInside(realSource, realRoot)) {
      return { ok: false, message: "local source escapes its marketplace root" };
    }
    const error = validateTarget(realSource);
    if (error !== null)
      return { ok: false, message: `local source is not a valid Agent Plugin: ${error}` };
    return {
      ok: true,
      directory: realSource,
      message: `local source registered: ${realSource} (no copy; the marketplace owns this directory)${nameNote(realSource, entry.name)}`,
    };
  }

  if (entry.source.type === "npm") {
    const resolved = resolveNpmSource(installer.projectDir, entry.source.package);
    if (resolved === null) {
      return {
        ok: false,
        message: `npm package ${entry.source.package} is not installed in ${installer.projectDir}; run \`bun add ${entry.source.package}\` first`,
      };
    }
    const error = validateTarget(resolved);
    if (error !== null)
      return { ok: false, message: `npm package is not a valid Agent Plugin: ${error}` };
    return {
      ok: true,
      directory: resolved,
      message: `npm source registered: ${resolved} (package-managed; the package manager owns this directory)${nameNote(resolved, entry.name)}`,
    };
  }

  // git install
  if (pathExists(destination)) {
    return {
      ok: false,
      message: `${entry.name} is already installed at ${destination}; run /ap update ${entry.name}`,
    };
  }
  const source = entry.source;
  return withLock(installer, async () => {
    if (pathExists(destination)) {
      return { ok: false, message: `${entry.name} is already installed at ${destination}` };
    }
    const result = await fetchGitSource(installer, source, entry.name);
    if ("error" in result) return { ok: false, message: result.error };
    const { fetched } = result;
    const staging = `${destination}.staging-${process.pid}`;
    try {
      fs.rmSync(staging, { recursive: true, force: true });
      const copyError = copyTree(fetched.sourceDir, staging);
      if (copyError !== null) {
        return { ok: false, message: `install copy refused: ${copyError}` };
      }
      const stagingError = validateTarget(staging, entry.name);
      if (stagingError !== null) {
        return { ok: false, message: `staged copy is not a valid Agent Plugin: ${stagingError}` };
      }
      // Provenance is written before the destination is exposed: a failure
      // here leaves nothing installed and the user can retry cleanly.
      try {
        writeProvenance(installer, {
          name: entry.name,
          marketplace: marketplace.name,
          ...(marketplace.file !== "" ? { marketplaceFile: marketplace.file } : {}),
          source,
          commit: fetched.commit,
          installedAt: (installer.now?.() ?? new Date()).toISOString(),
        });
      } catch (error) {
        return { ok: false, message: `cannot record provenance: ${String(error)}` };
      }
      try {
        fs.renameSync(staging, destination);
      } catch (error) {
        fs.rmSync(provenanceFile(installer.storeRoot, entry.name), { force: true });
        return { ok: false, message: `install swap failed: ${String(error)}` };
      }
      return {
        ok: true,
        directory: destination,
        commit: fetched.commit,
        message: `installed at ${destination} from ${source.url} (commit ${fetched.commit.slice(0, 12)})`,
      };
    } finally {
      fs.rmSync(fetched.tempDir, { recursive: true, force: true });
      fs.rmSync(staging, { recursive: true, force: true });
    }
  });
}

async function withLock<T extends InstallResult>(
  installer: Installer,
  run: () => Promise<T>
): Promise<T | InstallResult> {
  try {
    ensureStore(installer.storeRoot);
  } catch (error) {
    return { ok: false, message: `cannot prepare install store: ${String(error)}` };
  }
  const release = acquireStoreLock(installer.storeRoot);
  if (release === null) return { ok: false, message: storeLockedMessage(installer.storeRoot) };
  try {
    return await run();
  } finally {
    release();
  }
}

export interface UpdateResult extends InstallResult {
  previousCommit?: string;
}

/**
 * Update a managed git install from its RECORDED source only. The catalog is
 * not consulted: a (project) catalog can never redirect an installed plugin,
 * and the recorded source is never overwritten. Fetch and validate first,
 * swap with a backup, roll back on failure.
 */
export async function updateEntry(installer: Installer, name: string): Promise<UpdateResult> {
  if (!ENTRY_NAME_PATTERN.test(name)) {
    return { ok: false, message: `invalid plugin name ${JSON.stringify(name)}` };
  }
  const destination = path.join(installer.storeRoot, name);
  const previous = readProvenance(installer.storeRoot, name);
  if (previous === null || !pathExists(destination)) {
    return { ok: false, message: `${name} is not a managed git install` };
  }
  return withLock(installer, async () => {
    const result = await fetchGitSource(installer, previous.source, name);
    if ("error" in result) return { ok: false, message: result.error };
    const { fetched } = result;

    const staging = `${destination}.staging-${process.pid}`;
    const backup = `${destination}.backup-${process.pid}`;
    try {
      fs.rmSync(staging, { recursive: true, force: true });
      const copyError = copyTree(fetched.sourceDir, staging);
      if (copyError !== null) {
        return { ok: false, message: `update copy refused (old install untouched): ${copyError}` };
      }
      const stagingError = validateTarget(staging, name);
      if (stagingError !== null) {
        return {
          ok: false,
          message: `staged copy is not a valid Agent Plugin (old install untouched): ${stagingError}`,
        };
      }
      fs.rmSync(backup, { recursive: true, force: true });
      fs.renameSync(destination, backup);
      try {
        fs.renameSync(staging, destination);
      } catch (error) {
        fs.renameSync(backup, destination); // roll back
        return { ok: false, message: `swap failed, old install restored: ${String(error)}` };
      }
      try {
        writeProvenance(installer, {
          ...previous,
          source: previous.source,
          commit: fetched.commit,
          updatedAt: (installer.now?.() ?? new Date()).toISOString(),
        });
      } catch (error) {
        // Roll the swap back so code and provenance never disagree.
        fs.rmSync(destination, { recursive: true, force: true });
        fs.renameSync(backup, destination);
        return {
          ok: false,
          message: `cannot record provenance, old install restored: ${String(error)}`,
        };
      }
      fs.rmSync(backup, { recursive: true, force: true });
      return {
        ok: true,
        directory: destination,
        commit: fetched.commit,
        previousCommit: previous.commit,
        message: `updated at ${destination} from recorded source ${previous.source.url} (${previous.commit.slice(0, 12)} → ${fetched.commit.slice(0, 12)})`,
      };
    } finally {
      fs.rmSync(fetched.tempDir, { recursive: true, force: true });
      fs.rmSync(staging, { recursive: true, force: true });
      if (pathExists(backup) && !pathExists(destination)) {
        fs.renameSync(backup, destination);
      }
    }
  });
}
