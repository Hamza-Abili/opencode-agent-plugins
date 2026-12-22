/**
 * opencode-agent-plugins — discovery reload and trust synchronisation.
 *
 * Recomputes directories (including default dirs created after startup),
 * marketplaces, package sources and the managed store, then rebuilds the
 * server views, aliases and trust state. Host registries are reloaded last,
 * and the MCP transform reads the refreshed state, so `/ap reload`,
 * `install`, `update` and `uninstall` take effect without a restart.
 */

import path from "node:path";
import {
  buildDefaultDirectories,
  discoverPluginRoot,
  discoverPlugins,
  findWorktreeRoot,
} from "../discovery.ts";
import { isInside, realpathOrNull } from "../fs.ts";
import { scopeContext } from "../identity.ts";
import { logger } from "../log.ts";
import { discoverMarketplaces, listInstalled } from "../marketplace.ts";
import { resolvePackages } from "../packages.ts";
import type { DiscoveryResult } from "../types.ts";
import type { V2Context } from "./host.ts";
import {
  applyTrust,
  migrateLegacyDecisions,
  refreshServers,
  resolveAlias,
  type SourceRecord,
  type V2State,
} from "./state.ts";
import { loadPersistence, persistSources, persistState } from "./storage.ts";

export function mergeDiscovery(scan: DiscoveryResult, directRoots: string[]): DiscoveryResult {
  const seen = new Set(scan.plugins.map((plugin) => plugin.root));
  for (const entry of scan.rejected) seen.add(entry.root);
  const merged: DiscoveryResult = { plugins: [...scan.plugins], rejected: [...scan.rejected] };
  for (const root of directRoots) {
    const realRoot = realpathOrNull(root);
    if (realRoot === null || seen.has(realRoot)) continue;
    seen.add(realRoot);
    const plugin = discoverPluginRoot(realRoot);
    if (plugin !== null) merged.plugins.push(plugin);
  }
  return merged;
}

function realDirectory(state: V2State): string {
  return realpathOrNull(state.directory) ?? path.resolve(state.directory);
}

/** Installed sources that apply to the current directory. */
export function activeSourceDirs(state: V2State): string[] {
  const here = realDirectory(state);
  return state.sources
    .filter(
      (record) =>
        record.scope === "user" ||
        (record.scope === "project" &&
          record.project !== undefined &&
          isInside(here, record.project))
    )
    .map((record) => record.path);
}

/**
 * Bind pre-1.4 (unscoped) source records. A record inside the managed store
 * or listed by a personal catalog is user-scoped; a record inside the
 * current project is bound to it; anything else stays unbound (not loaded).
 * Returns true when a record changed.
 */
export function bindUnboundSources(state: V2State): boolean {
  let changed = false;
  const personalLocal = new Set<string>();
  for (const marketplace of state.marketplaces) {
    if (marketplace.scope !== "user") continue;
    for (const entry of marketplace.entries) {
      if (entry.source.type !== "local") continue;
      const real = realpathOrNull(entry.source.path);
      if (real !== null) personalLocal.add(real);
    }
  }
  state.sources = state.sources.map((record): SourceRecord => {
    if (record.scope !== "unbound") return record;
    const real = realpathOrNull(record.path);
    if (real === null) return record;
    if (isInside(real, state.scope.installRoot) || personalLocal.has(real)) {
      changed = true;
      return { path: real, scope: "user" };
    }
    if (state.scope.projectRoot !== null && isInside(real, state.scope.projectRoot)) {
      changed = true;
      return { path: real, scope: "project", project: state.scope.projectRoot };
    }
    return record;
  });
  return changed;
}

export function currentDiscovery(state: V2State): DiscoveryResult {
  const scan = discoverPlugins(state.options.directories);
  const packageDirs = state.packages.flatMap((resolution) =>
    resolution.directory !== undefined ? [resolution.directory] : []
  );
  // The managed store is the durable artifact: even when plugin storage is
  // unavailable or lost, installed copies are discovered from disk.
  const installedDirs = listInstalled(state.options.installRoot).map((name) =>
    path.join(state.options.installRoot, name)
  );
  return mergeDiscovery(scan, [...activeSourceDirs(state), ...packageDirs, ...installedDirs]);
}

/**
 * Load persisted decisions, rebuild the server views and bind legacy
 * decisions where that is safe. Persists when the layout changed.
 */
export async function syncTrust(ctx: V2Context, state: V2State): Promise<void> {
  const persistence = await loadPersistence(ctx);
  if (persistence.available) {
    state.approvals = persistence.approvals;
    state.denials = persistence.denials;
    state.legacyEnabled = persistence.legacyEnabled;
    state.legacyDisabled = persistence.legacyDisabled;
  }
  refreshServers(state);
  if (persistence.pre12) {
    // Pre-1.2 wrote option seeds into the enabled set: drop entries that are
    // an option seed (or resolve to one) so removing the option disables
    // them again.
    const seedCanonicals = new Set(
      state.options.enabledMcp
        .map((raw) => resolveAlias(state.aliases, raw, true))
        .filter((canonical): canonical is string => canonical !== null)
    );
    for (const raw of [...state.legacyEnabled]) {
      const canonical = resolveAlias(state.aliases, raw, true) ?? raw;
      if (state.options.enabledMcp.includes(raw) || seedCanonicals.has(canonical)) {
        state.legacyEnabled.delete(raw);
      }
    }
  }
  // One-shot: legacy approvals bind only on the first read of the old
  // layout. After that, leftovers are display-only and never bind to a
  // plugin that appears later.
  const migrated = persistence.outdated ? migrateLegacyDecisions(state) : false;
  applyTrust(state, state.options.enabledMcp);
  if (persistence.available && (migrated || persistence.outdated)) await persistState(ctx, state);
}

export async function reloadState(ctx: V2Context, state: V2State): Promise<void> {
  state.scope = scopeContext(state.directory, state.options.installRoot);
  if (!state.options.directoriesExplicit) {
    state.options.directories = buildDefaultDirectories(state.directory);
  }
  if (state.options.marketplaces) {
    const discovery = discoverMarketplaces(state.directory, findWorktreeRoot(state.directory));
    state.marketplaces = discovery.marketplaces;
    state.marketplaceProblems = discovery.problems;
  } else {
    state.marketplaces = [];
    state.marketplaceProblems = [];
  }
  if (bindUnboundSources(state)) await persistSources(ctx, state);
  state.packages = resolvePackages(state.options.packages, state.directory);
  state.discovery = currentDiscovery(state);
  await syncTrust(ctx, state);
  try {
    if (ctx.skill?.reload) await ctx.skill.reload();
  } catch (error) {
    logger.error(`skill reload failed: ${String(error)}`);
  }
  try {
    if (ctx.mcp?.reload) await ctx.mcp.reload();
  } catch (error) {
    logger.error(`MCP reload failed: ${String(error)}`);
  }
}

/** Record an installed source with its scope (replacing a same-path record). */
export function addSource(
  state: V2State,
  directory: string,
  scope: "project" | "user",
  project?: string
): void {
  const real = realpathOrNull(directory) ?? directory;
  state.sources = state.sources.filter(
    (record) => (realpathOrNull(record.path) ?? record.path) !== real
  );
  state.sources.push(
    scope === "project" && project !== undefined
      ? { path: real, scope, project }
      : { path: real, scope: "user" }
  );
}
