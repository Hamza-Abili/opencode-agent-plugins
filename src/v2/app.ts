/**
 * opencode-agent-plugins — v2 application entry.
 *
 * Wires discovery, registration and commands. Every registration step and
 * every per-entry body is isolated so one failure cannot disable the rest.
 */

import fs from "node:fs";
import path from "node:path";
import { findWorktreeRoot } from "../discovery.ts";
import { xdgDataHome } from "../fs.ts";
import { scopeContext, serverFingerprint } from "../identity.ts";
import { logger, setLogLevel } from "../log.ts";
import { cleanupInternalDirs, discoverMarketplaces } from "../marketplace.ts";
import { mapMcpServer } from "../mcp.ts";
import { parseOptions } from "../options.ts";
import { resolvePackages } from "../packages.ts";
import type { OpenCodeMcpConfig } from "../types.ts";
import { registerCommands } from "./commands.ts";
import type { V2Context } from "./host.ts";
import { bindUnboundSources, currentDiscovery, syncTrust } from "./reload.ts";
import {
  findApproval,
  isMcpEnabled,
  mcpCanonicalId,
  resolveDataDir,
  type V2State,
} from "./state.ts";
import { loadSources, persistSources } from "./storage.ts";
import { trace } from "./trace.ts";

async function registerSkills(ctx: V2Context, state: V2State): Promise<void> {
  const skillCtx = ctx.skill;
  if (!skillCtx || typeof skillCtx.transform !== "function") {
    logger.debug("host has no skill.transform surface — skills not registered");
    return;
  }
  if (!state.options.skills) {
    logger.info("skill loading disabled by options");
    return;
  }

  await skillCtx.transform((editor) => {
    try {
      const existing = new Set(editor.list().map((skill) => skill.id));
      for (const plugin of state.discovery.plugins) {
        for (const skill of plugin.skills) {
          try {
            if (existing.has(skill.name)) {
              logger.warn(
                `skill ${JSON.stringify(skill.name)} from plugin ${JSON.stringify(plugin.slug)} collides with an existing skill — user/earlier registration wins`
              );
              continue;
            }
            editor.add({
              id: skill.name,
              name: skill.name,
              description: skill.description,
              path: skill.path,
              content: skill.content,
            });
            existing.add(skill.name);
            logger.debug(`registered skill ${skill.name} from ${plugin.slug}`);
          } catch (error) {
            logger.warn(
              `skill ${skill.name} from ${plugin.slug} failed to register: ${String(error)}`
            );
          }
        }
      }
    } catch (error) {
      logger.error(`skill registration failed: ${String(error)}`);
    }
  });
}

async function registerMcp(ctx: V2Context, state: V2State): Promise<void> {
  const mcpCtx = ctx.mcp;
  if (!mcpCtx || typeof mcpCtx.transform !== "function") {
    logger.debug("host has no mcp.transform surface — MCP servers not registered");
    return;
  }
  if (!state.options.mcp) {
    logger.info("MCP loading disabled by options");
    return;
  }

  await mcpCtx.transform((editor) => {
    try {
      // Transforms replay onto a fresh registry on every reload: read the
      // CURRENT server views (never a startup snapshot) and rebuild the
      // tracking list so reloads neither go stale nor accumulate duplicates.
      state.registeredMcp = [];
      // Enabled servers register first, so a disabled same-named server
      // (for example a project lookalike) cannot displace a trusted one.
      const ordered = [...state.servers].sort(
        (a, b) =>
          Number(isMcpEnabled(state, b.canonical)) - Number(isMcpEnabled(state, a.canonical))
      );
      for (const view of ordered) {
        try {
          let enabled = isMcpEnabled(state, view.canonical);
          if (enabled && view.status === "enabled") {
            // Re-check the fingerprint at registration time: files may have
            // changed since discovery (rug-pull window).
            const now = serverFingerprint(view.plugin, view.server);
            if (now !== view.fingerprint) {
              view.fingerprint = now;
              view.status = "changed";
              state.enabledMcp.delete(view.canonical);
              enabled = false;
              logger.warn(
                `mcp server ${JSON.stringify(view.display)} changed since it was approved — registered disabled; run /ap enable ${view.canonical} to re-approve`
              );
            }
          }
          const claimLegacy =
            enabled && view.status === "enabled" && findApproval(state, view)?.migrated === true;
          const dataDir = resolveDataDir(state.dataRoot, view.slug, view.source, claimLegacy);
          if (enabled) ensureDir(dataDir);
          const mapped = mapMcpServer(view.server, view.plugin.root, dataDir, {
            createDataDirs: enabled,
          });
          if ("error" in mapped) {
            logger.warn(
              `mcp server ${JSON.stringify(view.display)} from ${JSON.stringify(view.slug)} skipped: ${mapped.error}`
            );
            continue;
          }
          if (editor.get(view.display) !== undefined) {
            logger.warn(
              `mcp server ${JSON.stringify(view.display)} from ${view.source.key} collides with an existing server — user/earlier registration wins`
            );
            continue;
          }
          trace("mcp:entry", { name: view.display, canonical: view.canonical, enabled });
          // The v2 transform contract disables servers with `disabled: true`;
          // `enabled` belongs to the v1 config shape only.
          const config: OpenCodeMcpConfig & { disabled: boolean } = {
            ...mapped.config,
            disabled: !enabled,
          };
          editor.set(view.display, config);
          state.registeredMcp.push({
            display: view.display,
            canonical: view.canonical,
            short: view.short,
          });
          logger.debug(`registered mcp server ${view.display} (enabled: ${enabled})`);
        } catch (error) {
          trace("mcp:error", {
            name: view.display,
            error: error instanceof Error ? error.message : "unknown",
          });
          logger.warn(`mcp server ${view.display} failed to register: ${String(error)}`);
        }
      }
    } catch (error) {
      logger.error(`MCP registration failed: ${String(error)}`);
    }
  });
}

function ensureDir(dir: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    logger.warn(`cannot create plugin data directory ${dir}: ${String(error)}`);
  }
}

export interface V2App {
  dispose(): void;
}

export async function createV2App(ctx: V2Context): Promise<V2App> {
  const directory = ctx.location?.directory ?? process.cwd();
  const options = parseOptions(ctx.options, directory);
  setLogLevel(options.logLevel);

  // Housekeeping only: a failure here must never stop the plugin loading.
  try {
    cleanupInternalDirs(options.installRoot);
  } catch (error) {
    logger.warn(`install store cleanup failed: ${String(error)}`);
  }
  const sources = await loadSources(ctx);
  const packages = resolvePackages(options.packages, directory);
  const marketplaceDiscovery = options.marketplaces
    ? discoverMarketplaces(directory, findWorktreeRoot(directory))
    : { marketplaces: [], problems: [] };

  trace("options", {
    directories: options.directories,
    packages: options.packages,
    marketplaces: options.marketplaces,
  });
  const state: V2State = {
    options,
    directory,
    discovery: { plugins: [], rejected: [] },
    scope: scopeContext(directory, options.installRoot),
    servers: [],
    enabledMcp: new Set<string>(),
    approvals: [],
    denials: [],
    legacyEnabled: new Set<string>(),
    legacyDisabled: new Set<string>(),
    registeredMcp: [],
    aliases: new Map(),
    canonicalIds: new Set<string>(),
    dataRoot: path.join(xdgDataHome(), "opencode-agent-plugins", "data"),
    sources,
    marketplaces: marketplaceDiscovery.marketplaces,
    marketplaceProblems: marketplaceDiscovery.problems,
    packages,
  };
  if (bindUnboundSources(state)) await persistSources(ctx, state);
  state.discovery = currentDiscovery(state);
  await syncTrust(ctx, state);
  trace("discovery", {
    plugins: state.discovery.plugins.map((plugin) => ({
      slug: plugin.slug,
      servers: plugin.mcpServers.map((server) => server.name),
      problems: plugin.problems,
    })),
    enabled: [...state.enabledMcp],
  });

  logger.info(
    `loaded (host ${ctx.app?.version ?? "unknown"}); ${options.directories.length} scan directories, ${state.sources.length} installed source(s), ${packages.length} package(s), ${state.marketplaces.length} marketplace(s)`
  );

  for (const plugin of state.discovery.plugins) {
    logger.info(
      `discovered ${plugin.slug} (${plugin.skills.length} skill(s), ${plugin.mcpServers.length} mcp server(s))`
    );
    for (const problem of plugin.problems) {
      if (problem.level === "error") logger.error(`${plugin.slug}: ${problem.message}`);
      else logger.warn(`${plugin.slug}: ${problem.message}`);
    }
  }
  for (const view of state.servers) {
    if (view.conflicts.length > 0) {
      logger.warn(
        `plugin name ${JSON.stringify(view.slug)} is declared by more than one source; ${view.source.key} is tracked as ${view.canonical} and never inherits another source's approval`
      );
    }
    if (view.status === "changed") {
      logger.warn(
        `mcp server ${view.canonical} changed since it was approved — disabled until /ap enable ${view.canonical}`
      );
    }
  }
  for (const entry of state.discovery.rejected) {
    for (const problem of entry.problems) {
      logger.error(`${entry.root}: ${problem.message}`);
    }
  }
  for (const resolution of packages) {
    if (resolution.error !== undefined)
      logger.warn(`package ${resolution.packageName}: ${resolution.error}`);
  }

  for (const register of [registerSkills, registerMcp, registerCommands]) {
    try {
      await register(ctx, state);
    } catch (error) {
      logger.error(`registration step ${register.name} failed: ${String(error)}`);
    }
  }

  // MCP transforms are applied lazily by the host; force one reconcile so
  // registration is materialized at startup (same as an explicit reload).
  try {
    if (ctx.mcp?.reload) await ctx.mcp.reload();
  } catch (error) {
    logger.error(`initial MCP reconcile failed: ${String(error)}`);
  }

  return {
    dispose() {
      logger.debug("unloaded");
    },
  };
}

/* ------------------------------ test helpers ------------------------------ */

/** Exported for tests: the canonical enabled identity of an MCP server. */
export { mcpCanonicalId };
