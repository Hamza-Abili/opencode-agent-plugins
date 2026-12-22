/**
 * opencode-agent-plugins — source identity and trust fingerprints.
 *
 * A plugin's self-declared `name` is not an identity: any directory can
 * claim any name. Trust decisions are therefore bound to
 *
 * - the **source identity**: the plugin's canonical (realpath) root plus its
 *   scope (`project`, `user` or `installed`), and
 * - a **fingerprint** of what an approval actually allows to run: the exact
 *   `plugin.json` bytes, the server's portable configuration, and the
 *   contents of plugin-local files the server references (the `./` command
 *   and arguments that resolve to files inside the plugin root).
 *
 * A same-named plugin from another location has a different identity and
 * never inherits an approval; a changed fingerprint requires re-approval.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findWorktreeRoot, globalPluginDirectories, isFilesystemRoot } from "./discovery.ts";
import { homeDir, isInside, realpathOrNull, xdgDataHome } from "./fs.ts";
import { logger } from "./log.ts";
import type { DiscoveredPlugin, McpServer } from "./types.ts";

export type SourceScope = "project" | "user" | "installed";

export interface SourceIdentity {
  scope: SourceScope;
  /** Canonical (realpath) plugin root. */
  root: string;
  /** Stable, human-readable identity: `<scope>:<root>`. */
  key: string;
  /** Short hash of `key` (12 hex), used in disambiguated ids and data dirs. */
  id: string;
}

export interface ScopeContext {
  /** Realpath of the current project root, or null when there is none. */
  projectRoot: string | null;
  /** Realpath (or resolved path) of the managed install store. */
  installRoot: string;
  /** Realpaths of the user-level plugin directories that exist. */
  globalDirs: string[];
  /**
   * True when a NON-default store lies inside the current project (for
   * example a project-level config pointing `installRoot` into the repo).
   * Its contents then stay project-scoped. Never true for a project rooted
   * at `$HOME` (no git root, or a dotfiles repo) or for a store under the
   * XDG data home, which is where the default store lives.
   */
  storeInProject?: boolean;
}

export function scopeContext(directory: string, installRoot: string): ScopeContext {
  const project = findWorktreeRoot(directory);
  const realProject = realpathOrNull(project) ?? path.resolve(project);
  const projectRoot = isFilesystemRoot(realProject) ? null : realProject;
  const realStore = realpathOrNull(installRoot) ?? path.resolve(installRoot);
  const realHome = realpathOrNull(homeDir()) ?? path.resolve(homeDir());
  const realDataHome = realpathOrNull(xdgDataHome()) ?? path.resolve(xdgDataHome());
  // Mirrors the `~/.agents/plugins` guard: a project that IS the home
  // directory must not demote the user's own store to project scope.
  const storeInProject =
    projectRoot !== null &&
    projectRoot !== realHome &&
    isInside(realStore, projectRoot) &&
    !isInside(realStore, realDataHome);
  return {
    projectRoot,
    installRoot: realStore,
    storeInProject,
    globalDirs: globalPluginDirectories().flatMap((dir) => {
      const real = realpathOrNull(dir);
      return real === null ? [] : [real];
    }),
  };
}

export function sourceKey(scope: SourceScope, root: string): string {
  return `${scope}:${root}`;
}

export function shortHash(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 12);
}

/**
 * Classify a plugin root by location. The managed store (unless it lies
 * inside the project) and the user-level plugin directories win over the project (a project rooted at `$HOME` must
 * not turn `~/.agents/plugins` into project scope). Anything else outside the
 * project (explicit directories, packages in the OpenCode cache) is user
 * configuration.
 */
export function classifySource(realRoot: string, context: ScopeContext): SourceIdentity {
  let scope: SourceScope = "user";
  // `installRoot` is configuration-level trust. A non-default store placed
  // inside the current project (for example by a project-level config) must
  // not lift the repository's own files out of project scope.
  if (isInside(realRoot, context.installRoot) && context.storeInProject !== true)
    scope = "installed";
  else if (context.globalDirs.some((dir) => isInside(realRoot, dir))) scope = "user";
  else if (context.projectRoot !== null && isInside(realRoot, context.projectRoot))
    scope = "project";
  const key = sourceKey(scope, realRoot);
  return { scope, root: realRoot, key, id: shortHash(key) };
}

/* ------------------------------ fingerprints ------------------------------ */

/** Files above this size are fingerprinted by size/mtime/inode, not content. */
export const MAX_HASHED_FILE_BYTES = 64 * 1024 * 1024;
/** At most this many referenced files are hashed per server. */
const MAX_HASHED_FILES = 16;

const hashCache = new Map<string, string>();

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Content digest of a regular file inside `root`, or a marker string. */
export function fileDigest(candidate: string, root: string): string {
  const real = realpathOrNull(candidate);
  if (real === null) return "missing";
  if (!isInside(real, root)) return "outside";
  let stat: fs.Stats;
  try {
    stat = fs.statSync(real);
  } catch {
    return "missing";
  }
  if (!stat.isFile()) return "not-a-file";
  const cacheKey = `${real}\0${stat.size}\0${stat.mtimeMs}\0${stat.ino}\0${stat.ctimeMs}`;
  const cached = hashCache.get(cacheKey);
  if (cached !== undefined) return cached;
  let digest: string;
  if (stat.size > MAX_HASHED_FILE_BYTES) {
    digest = `meta:${stat.size}:${stat.mtimeMs}:${stat.ino}:${stat.ctimeMs}`;
  } else {
    try {
      const hash = crypto.createHash("sha256");
      const fd = fs.openSync(real, "r");
      try {
        const buffer = Buffer.alloc(1024 * 1024);
        for (;;) {
          const read = fs.readSync(fd, buffer, 0, buffer.length, null);
          if (read === 0) break;
          hash.update(buffer.subarray(0, read));
        }
      } finally {
        fs.closeSync(fd);
      }
      digest = `sha256:${hash.digest("hex")}`;
    } catch {
      return "unreadable";
    }
  }
  if (hashCache.size > 4096) hashCache.clear();
  hashCache.set(cacheKey, digest);
  return digest;
}

/** Plugin-local files referenced by a stdio server (command and file args). */
export function referencedFiles(server: McpServer, root: string): string[] {
  if (server.type !== "stdio") return [];
  const files: string[] = [];
  const add = (candidate: string) => {
    if (files.length >= MAX_HASHED_FILES || files.includes(candidate)) return;
    files.push(candidate);
  };
  if (server.command?.startsWith("./")) add(path.join(root, server.command));
  for (const arg of server.args ?? []) {
    let candidate: string | null = null;
    if (arg.startsWith("./")) candidate = path.join(root, arg);
    else if (arg === "${PLUGIN_ROOT}" || arg.startsWith("${PLUGIN_ROOT}/"))
      candidate = path.join(root, arg.slice("${PLUGIN_ROOT}".length));
    if (candidate === null) continue;
    const real = realpathOrNull(candidate);
    if (real === null || !isInside(real, root)) continue;
    try {
      if (fs.statSync(real).isFile()) add(candidate);
    } catch {
      // not a file: argument is data, not code
    }
  }
  return files;
}

/**
 * Fingerprint of one MCP server as approved: the manifest bytes, the
 * portable server configuration, and the referenced plugin-local files.
 */
export function serverFingerprint(plugin: DiscoveredPlugin, server: McpServer): string {
  const files: Record<string, string> = {};
  for (const file of referencedFiles(server, plugin.root)) {
    files[path.relative(plugin.root, file)] = fileDigest(file, plugin.root);
  }
  const document = {
    v: 1,
    manifest: plugin.manifestDigest,
    server: {
      name: server.name,
      type: server.type,
      command: server.command,
      args: server.args,
      env: server.env,
      cwd: server.cwd,
      url: server.url,
      headers: server.headers,
    },
    files,
  };
  return `sha256:${crypto.createHash("sha256").update(canonicalJson(document)).digest("hex")}`;
}

/* ------------------------------ data directories ------------------------------ */

function readOwner(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
}

/**
 * The persistent `PLUGIN_DATA` directory of one plugin instance. Each source
 * gets its own `<slug>@<source-id>` directory, so a same-named plugin from
 * another location can never read the trusted plugin's tokens or caches.
 *
 * A pre-1.4 `<slug>` directory belongs to whoever used it before the upgrade.
 * It is handed over only to a source whose approval was carried over by the
 * one-shot upgrade migration (`claimLegacy`): that source is the one the
 * user had approved under that name. The claim is recorded outside the data
 * directory (`.owners/<slug>`), which the plugin itself cannot edit through
 * its own `PLUGIN_DATA`. Any other source — a new install, an `/ap enable`
 * of a different same-named plugin, an `enabledMcp` seed — gets its own
 * directory, so old tokens never transfer to a plugin nobody approved for
 * them.
 *
 * `claimLegacy` is true only for an enabled server with a migrated approval;
 * every other call has no filesystem side effect.
 */
export function resolveDataDir(
  dataRoot: string,
  slug: string,
  source: SourceIdentity,
  claimLegacy: boolean
): string {
  const isolated = path.join(dataRoot, `${slug}@${source.id}`);
  const legacy = path.join(dataRoot, slug);
  const ownerFile = path.join(dataRoot, ".owners", slug);
  const owner = readOwner(ownerFile);
  if (owner === source.key) return legacy;
  if (owner !== null || source.scope === "project" || !claimLegacy) return isolated;
  let legacyExists = false;
  try {
    legacyExists = fs.statSync(legacy).isDirectory();
  } catch {
    legacyExists = false;
  }
  if (!legacyExists) return isolated;
  try {
    fs.mkdirSync(path.dirname(ownerFile), { recursive: true });
    fs.writeFileSync(ownerFile, `${source.key}\n`, { flag: "wx", mode: 0o600 });
    logger.info(`data directory ${legacy} is now owned by ${source.key}`);
    return legacy;
  } catch {
    // Lost a race (or cannot write): only a confirmed owner gets the legacy dir.
    return readOwner(ownerFile) === source.key ? legacy : isolated;
  }
}
