/**
 * opencode-agent-plugins — pure command output formatting.
 *
 * These functions only read state and return markdown; they never mutate it.
 */

import path from "node:path";
import { classifySource } from "../identity.ts";
import { listInstalled, type MarketplaceEntry } from "../marketplace.ts";
import type { ServerStatus, ServerView, V2State } from "./state.ts";

export const HELP_TEXT = `**/ap — Agent Plugins**

/ap status                  — plugins, sources, skills, MCP servers (what each runs)
/ap list                    — compact plugin list
/ap enable <mcp-server>     — enable an MCP server (persists across sessions)
/ap disable <mcp-server>    — disable an MCP server
/ap marketplace             — list marketplace catalogs and installable entries
/ap install <plugin>        — install one marketplace entry (explicit action)
/ap update <plugin>         — update a managed git install from its recorded source
/ap uninstall <plugin>      — remove a managed install
/ap packages                — show configured npm package sources
/ap reload                  — rescan every source

MCP servers load **disabled** for safety. An approval is bound to the plugin's location and
content: a same-named plugin elsewhere, or a changed server, needs a new /ap enable.
Skills are markdown-only and load immediately.`;

const STATUS_LABEL: Record<ServerStatus, string> = {
  enabled: "[enabled]",
  seeded: "[enabled] (enabledMcp option)",
  disabled: "[disabled]",
  denied: "[disabled] (/ap disable)",
  changed: "[disabled] — CHANGED since approval: review, then /ap enable to re-approve",
  "needs-reapproval":
    "[disabled] — the approval from an older version is not bound to this source: /ap enable to re-approve",
};

function describeServer(view: ServerView): string {
  const server = view.server;
  if (server.type === "stdio") {
    const command = [server.command ?? "", ...(server.args ?? [])].map((part) =>
      JSON.stringify(part)
    );
    const extras: string[] = [];
    if (server.cwd !== undefined) extras.push(`cwd ${server.cwd}`);
    const envKeys = Object.keys(server.env ?? {});
    if (envKeys.length > 0) extras.push(`env ${envKeys.join(", ")}`);
    return `stdio ${command.join(" ")}${extras.length > 0 ? ` (${extras.join("; ")})` : ""}`;
  }
  const headerKeys = Object.keys(server.headers ?? {});
  return `${server.type} ${server.url ?? ""}${headerKeys.length > 0 ? ` (headers ${headerKeys.join(", ")})` : ""}`;
}

export function statusText(state: V2State): string {
  const { plugins, rejected } = state.discovery;
  const skillCount = plugins.reduce((sum, plugin) => sum + plugin.skills.length, 0);
  const mcpCount = plugins.reduce((sum, plugin) => sum + plugin.mcpServers.length, 0);

  const lines: string[] = [
    `**Agent Plugins** — ${plugins.length} plugin(s), ${skillCount} skill(s), ${mcpCount} MCP server(s)`,
  ];
  const registered = new Set(state.registeredMcp.map((entry) => entry.canonical));

  for (const plugin of plugins) {
    const version = plugin.manifest.version !== undefined ? ` v${plugin.manifest.version}` : "";
    const identity = classifySource(plugin.root, state.scope);
    lines.push(`\n**${plugin.slug}**${version}`);
    lines.push(`- source: ${identity.scope} ${identity.root}`);
    const views = state.servers.filter((view) => view.plugin === plugin);
    const conflicts = views[0]?.conflicts ?? [];
    if (conflicts.length > 0) {
      lines.push(
        `- ⚠ the name ${JSON.stringify(plugin.slug)} is also declared by ${conflicts.join(", ")} — tracked separately, approvals are never shared`
      );
    }
    for (const skill of plugin.skills) lines.push(`- skill: ${skill.name}`);
    for (const view of views) {
      const label = STATUS_LABEL[view.status];
      const notRegistered =
        state.options.mcp && !registered.has(view.canonical) ? " (not registered — see log)" : "";
      lines.push(`- mcp: ${view.display} ${label}${notRegistered}`);
      lines.push(`  - id: ${view.canonical}`);
      lines.push(`  - runs: ${describeServer(view)}`);
    }
    if (plugin.skills.length === 0 && plugin.mcpServers.length === 0)
      lines.push("- (no loadable components)");
    for (const problem of plugin.problems) lines.push(`- ⚠ ${problem.message}`);
  }

  for (const entry of rejected) {
    lines.push(`\n**${path.basename(entry.root)}** — rejected (${entry.root})`);
    for (const problem of entry.problems) lines.push(`- ⛔ ${problem.message}`);
  }

  if (state.marketplaces.length > 0) lines.push(`\nmarketplaces: ${state.marketplaces.length}`);
  if (state.sources.length > 0) lines.push(`installed sources: ${state.sources.length}`);
  return lines.join("\n");
}

export function listText(state: V2State): string {
  if (state.discovery.plugins.length === 0) return "**Agent Plugins** — no plugins discovered.";
  const lines = ["**Agent Plugins** — discovered:"];
  for (const plugin of state.discovery.plugins) {
    lines.push(
      `- ${plugin.slug} (${plugin.skills.length} skill(s), ${plugin.mcpServers.length} mcp)`
    );
  }
  return lines.join("\n");
}

export function marketplaceText(state: V2State): string {
  const lines = ["**Agent Plugins — marketplaces**"];
  if (state.marketplaces.length === 0 && state.marketplaceProblems.length === 0) {
    lines.push("No `.agents/plugins/marketplace.json` found.");
    return lines.join("\n");
  }
  const installed = new Set([
    ...listInstalled(state.options.installRoot),
    ...state.sources.map((source) => path.basename(source.path)),
  ]);
  for (const marketplace of state.marketplaces) {
    const title =
      marketplace.displayName !== undefined
        ? `${marketplace.displayName} (${marketplace.name})`
        : marketplace.name;
    lines.push(
      `\n**${title}** — ${marketplace.entries.length} entries (${marketplace.scope ?? "project"} catalog ${marketplace.file})`
    );
    for (const entry of marketplace.entries) {
      const marks: string[] = [];
      if (installed.has(entry.name)) marks.push("installed");
      if (entry.installation === "NOT_AVAILABLE") marks.push("not available");
      const suffix = marks.length > 0 ? ` [${marks.join(", ")}]` : "";
      lines.push(`- ${entry.name} — ${sourceLabel(entry)}${suffix}`);
    }
    for (const problem of marketplace.problems) lines.push(`- ⚠ ${problem.message}`);
  }
  for (const problem of state.marketplaceProblems) lines.push(`- ⚠ ${problem.message}`);
  return lines.join("\n");
}

export function sourceLabel(entry: MarketplaceEntry): string {
  switch (entry.source.type) {
    case "local":
      return `local ${entry.source.path}`;
    case "npm":
      return `npm ${entry.source.package}`;
    default:
      return `git ${entry.source.url}${entry.source.path !== undefined ? `#${entry.source.path}` : ""}`;
  }
}

export function packagesText(state: V2State): string {
  if (state.options.packages.length === 0) {
    return "**Agent Plugins — packages**\nNo `packages` configured. Add npm package names that ship an Agent Plugin.";
  }
  const lines = ["**Agent Plugins — packages**"];
  for (const resolution of state.packages) {
    if (resolution.directory !== undefined)
      lines.push(`- ${resolution.packageName} → ${resolution.directory}`);
    else lines.push(`- ${resolution.packageName} — ⚠ ${resolution.error ?? "unresolved"}`);
  }
  return lines.join("\n");
}
