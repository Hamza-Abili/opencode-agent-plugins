/**
 * opencode-agent-plugins — `/ap` commands.
 *
 * The command layer owns user-facing actions: status, enable/disable,
 * marketplace install/update/uninstall and reload. Installs run only here,
 * from an explicit command.
 */

import path from "node:path";
import { discoverPluginRoot } from "../discovery.ts";
import { isInside, realpathOrNull } from "../fs.ts";
import { serverFingerprint } from "../identity.ts";
import { logger } from "../log.ts";
import {
  type Installer,
  installEntry,
  type Marketplace,
  type MarketplaceEntry,
  type MarketplaceSource,
  type MarketplaceSourceGit,
  readProvenance,
  uninstallEntry,
  updateEntry,
} from "../marketplace.ts";
import { resolveNpmSource } from "../packages.ts";
import {
  HELP_TEXT,
  listText,
  marketplaceText,
  packagesText,
  sourceLabel,
  statusText,
} from "./format.ts";
import { runGit } from "./git.ts";
import type { V2Context } from "./host.ts";
import { addSource, reloadState } from "./reload.ts";
import { applyTrust, type ServerView, type V2State } from "./state.ts";
import { persistSources, persistState } from "./storage.ts";

export async function registerCommands(ctx: V2Context, state: V2State): Promise<void> {
  const commandCtx = ctx.command;
  if (!commandCtx || typeof commandCtx.transform !== "function") {
    logger.debug("host has no command.transform surface — /ap commands not registered");
    return;
  }

  await commandCtx.transform((editor) => {
    try {
      editor.add({
        name: "ap",
        description:
          "Agent Plugins: status, enable/disable MCP, marketplace install/update/uninstall, packages, reload",
        execute: async (input) => {
          try {
            const text = await runCommand(ctx, state, input.sessionID, input.prompt.text);
            await respond(ctx, input.sessionID, text);
          } catch (error) {
            logger.error(`/ap failed: ${String(error)}`);
          }
        },
      });
    } catch (error) {
      logger.error(`command registration failed: ${String(error)}`);
    }
  });
}

async function respond(ctx: V2Context, sessionID: string, text: string): Promise<void> {
  if (typeof sessionID === "string" && sessionID !== "" && ctx.session?.synthetic) {
    await ctx.session.synthetic({ sessionID, text });
    return;
  }
  console.log(text);
}

async function runCommand(
  ctx: V2Context,
  state: V2State,
  _sessionID: string,
  raw: string
): Promise<string> {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .filter((token) => token !== "");
  const sub = tokens[0] ?? "";
  const argument = tokens[1] ?? "";

  switch (sub) {
    case "":
    case "help":
      return HELP_TEXT;
    case "status":
      return statusText(state);
    case "list":
      return listText(state);
    case "enable":
      return toggle(ctx, state, argument, true);
    case "disable":
      return toggle(ctx, state, argument, false);
    case "reload":
      return reload(ctx, state);
    case "marketplace":
      return marketplaceText(state);
    case "install":
      return installCommand(ctx, state, argument);
    case "update":
      return updateCommand(ctx, state, argument);
    case "uninstall":
      return uninstallCommand(ctx, state, argument);
    case "packages":
      return packagesText(state);
    default:
      return `Unknown /ap command ${JSON.stringify(sub)}.\n\n${HELP_TEXT}`;
  }
}

function findMcpTargets(state: V2State, argument: string): ServerView[] {
  if (argument === "") return [];
  const exact = state.servers.filter(
    (view) =>
      view.display === argument ||
      view.canonical === argument ||
      view.legacyCanonical === argument ||
      view.short === argument
  );
  if (exact.length > 0) return exact;
  return state.servers.filter(
    (view) => view.display.endsWith(`-${argument}`) || view.canonical.endsWith(`::${argument}`)
  );
}

function dropLegacyNames(state: V2State, view: ServerView): void {
  for (const alias of [
    view.canonical,
    view.legacyCanonical,
    `${view.slug}-${view.short}`,
    view.short,
  ]) {
    state.legacyEnabled.delete(alias);
    state.legacyDisabled.delete(alias);
  }
}

async function toggle(
  ctx: V2Context,
  state: V2State,
  argument: string,
  enable: boolean
): Promise<string> {
  if (argument === "") {
    return "Usage: /ap enable <mcp-server> or /ap disable <mcp-server>. Run /ap status for names.";
  }
  const targets = findMcpTargets(state, argument);
  if (targets.length === 0) {
    return `Unknown MCP server ${JSON.stringify(argument)} — run /ap status for the registered names.`;
  }
  if (targets.length > 1) {
    const names = targets
      .map((target) => `${target.display} [${target.canonical}, ${target.source.key}]`)
      .join(", ");
    return `Ambiguous MCP server ${JSON.stringify(argument)} — matches: ${names}. Use the canonical name.`;
  }
  const target = targets[0];
  const sameServer = (entry: { source: string; server: string }) =>
    entry.source === target.source.key && entry.server === target.short;
  state.approvals = state.approvals.filter((approval) => !sameServer(approval));
  state.denials = state.denials.filter((denial) => !sameServer(denial));
  dropLegacyNames(state, target);
  if (enable) {
    // Bind the approval to this exact source and to what will run now.
    target.fingerprint = serverFingerprint(target.plugin, target.server);
    state.approvals.push({
      source: target.source.key,
      server: target.short,
      slug: target.slug,
      fingerprint: target.fingerprint,
      approvedAt: new Date().toISOString(),
    });
  } else {
    state.denials.push({ source: target.source.key, server: target.short });
  }
  await persistState(ctx, state);
  applyTrust(state, state.options.enabledMcp);
  if (ctx.mcp?.reload) {
    await ctx.mcp.reload();
  } else {
    logger.debug("host has no mcp.reload surface — changes apply on next startup");
  }
  const registered = state.registeredMcp.some((entry) => entry.canonical === target.canonical);
  const note = registered
    ? ""
    : "\n⚠ The server is not registered in this session (name collision or invalid mapping) — see /ap status.";
  return `MCP server ${JSON.stringify(target.display)} ${enable ? "enabled" : "disabled"} (${target.canonical}, source ${target.source.key}).${note}`;
}

function findEntry(
  state: V2State,
  name: string
): { marketplace: Marketplace; entry: MarketplaceEntry } | null {
  for (const marketplace of state.marketplaces) {
    const entry = marketplace.entries.find((candidate) => candidate.name === name);
    if (entry !== undefined) return { marketplace, entry };
  }
  return null;
}

function createInstaller(state: V2State): Installer {
  return {
    storeRoot: state.options.installRoot,
    projectDir: state.directory,
    git: runGit,
  };
}

function projectKey(state: V2State): string {
  return (
    state.scope.projectRoot ?? realpathOrNull(state.directory) ?? path.resolve(state.directory)
  );
}

async function installCommand(ctx: V2Context, state: V2State, name: string): Promise<string> {
  if (name === "") return "Usage: /ap install <plugin>. Run /ap marketplace for available entries.";
  const found = findEntry(state, name);
  if (found === null) {
    const available = state.marketplaces.flatMap((marketplace) =>
      marketplace.entries.map((entry) => entry.name)
    );
    return available.length === 0
      ? `Unknown plugin ${JSON.stringify(name)} — no marketplace catalogs found.`
      : `Unknown plugin ${JSON.stringify(name)}. Available: ${available.join(", ")}`;
  }
  const result = await installEntry(createInstaller(state), found.marketplace, found.entry);
  if (!result.ok || result.directory === undefined) return `Install failed: ${result.message}`;
  if (found.entry.source.type !== "url" && found.entry.source.type !== "git-subdir") {
    // Local and npm sources stay where they are. They are only loaded in the
    // scope they came from: a project catalog's entry (or a package in the
    // project's node_modules) never becomes a global source.
    const real = realpathOrNull(result.directory) ?? result.directory;
    const inProject = state.scope.projectRoot !== null && isInside(real, state.scope.projectRoot);
    const projectScoped =
      found.entry.source.type === "local" ? found.marketplace.scope !== "user" : inProject;
    if (projectScoped) addSource(state, real, "project", projectKey(state));
    else addSource(state, real, "user");
    await persistSources(ctx, state);
  }
  await reloadState(ctx, state);
  return `**Installed ${name}**\nfrom catalog ${found.marketplace.file || found.marketplace.name}\n${result.message}\n\n${statusText(state)}`;
}

function sameGitSource(a: MarketplaceSourceGit, b: MarketplaceSource): boolean {
  return (
    (b.type === "url" || b.type === "git-subdir") &&
    a.url === b.url &&
    a.path === b.path &&
    a.ref === b.ref &&
    a.sha === b.sha
  );
}

async function updateCommand(ctx: V2Context, state: V2State, name: string): Promise<string> {
  if (name === "") return "Usage: /ap update <plugin>.";
  const provenance = readProvenance(state.options.installRoot, name);
  if (provenance === null) {
    return `${JSON.stringify(name)} is not a managed git install (local and npm sources are updated by their owner).`;
  }
  // The update source is the recorded one. A catalog that now points
  // elsewhere is reported, never followed.
  const found = findEntry(state, name);
  const notes: string[] = [];
  if (found !== null && !sameGitSource(provenance.source, found.entry.source)) {
    notes.push(
      `⚠ catalog ${found.marketplace.file || found.marketplace.name} now lists ${JSON.stringify(name)} as ${sourceLabel(found.entry)}; the update used the recorded source ${provenance.source.url}. To switch sources: /ap uninstall ${name}, then /ap install ${name}.`
    );
  }
  const before = new Map(
    state.servers
      .filter((view) => view.source.scope === "installed" && view.slug === name)
      .map((view) => [view.canonical, view.status])
  );
  const result = await updateEntry(createInstaller(state), name);
  if (!result.ok || result.directory === undefined) {
    return [`Update failed (old install untouched): ${result.message}`, ...notes].join("\n");
  }
  await reloadState(ctx, state);
  for (const view of state.servers) {
    if (view.status === "changed" && before.get(view.canonical) === "enabled") {
      notes.push(
        `⚠ MCP server ${view.canonical} changed and is now disabled — review it, then /ap enable ${view.canonical}.`
      );
    }
  }
  const from = (result.previousCommit ?? provenance.commit).slice(0, 12);
  const to = (result.commit ?? "unknown").slice(0, 12);
  return [`**Updated ${name}**`, `${from} → ${to}`, result.message, ...notes].join("\n");
}

async function uninstallCommand(ctx: V2Context, state: V2State, name: string): Promise<string> {
  if (name === "") return "Usage: /ap uninstall <plugin>.";
  const removal = uninstallEntry(state.options.installRoot, name);
  if (removal.ok) {
    state.sources = state.sources.filter((source) => path.basename(source.path) !== name);
    // A later install under the same store path must start untrusted, even
    // when it comes from a different source.
    // Both scope forms of the store path (a store inside a project is
    // project-scoped) — no decision may outlive the uninstalled copy.
    const storePath = path.join(state.scope.installRoot, name);
    const storeKeys = new Set([`installed:${storePath}`, `project:${storePath}`]);
    state.approvals = state.approvals.filter((approval) => !storeKeys.has(approval.source));
    state.denials = state.denials.filter((denial) => !storeKeys.has(denial.source));
    // Pre-1.4 names that pointed at this plugin must not survive it either.
    for (const view of state.servers) {
      if (storeKeys.has(view.source.key) || view.slug === name) dropLegacyNames(state, view);
    }
    for (const raw of [...state.legacyEnabled]) {
      if (raw.startsWith(`${name}::`)) state.legacyEnabled.delete(raw);
    }
    await persistState(ctx, state);
    await persistSources(ctx, state);
    await reloadState(ctx, state);
    return `**Uninstalled ${name}**\n${removal.message}`;
  }
  // Local and npm sources are owned by the marketplace/package manager: drop
  // the registration, never delete the directory. Match by directory name or
  // by the plugin's own manifest name (an npm package directory usually
  // differs from the entry name).
  const entryDirs = new Set<string>();
  for (const marketplace of state.marketplaces) {
    const entry = marketplace.entries.find((candidate) => candidate.name === name);
    if (entry === undefined) continue;
    if (entry.source.type === "local") {
      entryDirs.add(realpathOrNull(entry.source.path) ?? entry.source.path);
    }
    if (entry.source.type === "npm") {
      // Resolve the package directly: the `packages` option may be empty even
      // though this entry was installed from npm.
      const resolved = resolveNpmSource(state.directory, entry.source.package);
      if (resolved !== null) entryDirs.add(resolved);
    }
  }
  const before = state.sources.length;
  state.sources = state.sources.filter((source) => {
    const real = realpathOrNull(source.path) ?? source.path;
    if (entryDirs.has(real)) return false;
    if (path.basename(source.path) === name) return false;
    return discoverPluginRoot(source.path)?.slug !== name;
  });
  if (state.sources.length === before) return `Uninstall failed: ${removal.message}`;
  await persistSources(ctx, state);
  await reloadState(ctx, state);
  return `**Unregistered ${name}**\nThe source directory was left in place (owned by its marketplace or package manager).`;
}

async function reload(ctx: V2Context, state: V2State): Promise<string> {
  await reloadState(ctx, state);
  return `Rescanned all sources.\n\n${statusText(state)}`;
}
