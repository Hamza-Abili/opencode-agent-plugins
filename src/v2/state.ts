/**
 * opencode-agent-plugins — v2 plugin state and trust rules.
 *
 * Every discovered MCP server becomes a `ServerView` bound to its plugin's
 * source identity (scope + canonical root) and a content fingerprint. User
 * decisions (`/ap enable` / `/ap disable`) are stored against the source
 * identity and the server name — never against the self-declared plugin
 * name — so a same-named plugin from another location never inherits trust,
 * and an approval only stays effective while the fingerprint is unchanged.
 *
 * Names users type resolve through an alias map (canonical id, legacy
 * `<slug>::<server>`, prefixed display, short name). Ambiguous aliases fail
 * closed.
 */

import {
  classifySource,
  type ScopeContext,
  type SourceIdentity,
  serverFingerprint,
} from "../identity.ts";
import { logger } from "../log.ts";
import type { Marketplace } from "../marketplace.ts";
import type { PackageResolution } from "../packages.ts";
import type { DiscoveredPlugin, DiscoveryResult, McpServer, PluginOptions } from "../types.ts";

export interface RegisteredMcp {
  /** Name exposed to OpenCode (prefixed when the option is on). */
  display: string;
  /** Canonical id of the server view (see `ServerView.canonical`). */
  canonical: string;
  /** The plugin author's server name, regardless of the prefix option. */
  short: string;
}

export type ServerStatus =
  /** Approved with `/ap enable` and unchanged since. */
  | "enabled"
  /** Enabled for this session by the `enabledMcp` option (name-based). */
  | "seeded"
  | "disabled"
  /** Explicitly disabled with `/ap disable`. */
  | "denied"
  /** Approved, but the fingerprint changed: re-approval required. */
  | "changed"
  /** Approved by an older version that recorded no source: re-approval required. */
  | "needs-reapproval";

export interface ServerView {
  /**
   * User-facing identity: `<slug>::<server>`, or `<slug>@<source-id>::<server>`
   * when more than one source declares the same plugin name.
   */
  canonical: string;
  /** Pre-1.4 identity `<slug>::<server>` (ambiguous for shared names). */
  legacyCanonical: string;
  display: string;
  short: string;
  slug: string;
  plugin: DiscoveredPlugin;
  server: McpServer;
  source: SourceIdentity;
  fingerprint: string;
  /** Other source keys that declare the same plugin name. */
  conflicts: string[];
  status: ServerStatus;
}

/** One explicit `/ap enable`, bound to a source and a fingerprint. */
export interface Approval {
  source: string;
  server: string;
  slug: string;
  fingerprint: string;
  approvedAt: string;
  /**
   * Set when the approval was carried over from a pre-1.4 name-only
   * approval by the one-shot upgrade migration. Only such an approval may
   * take over the pre-1.4 `PLUGIN_DATA/<slug>` directory.
   */
  migrated?: boolean;
}

/** One explicit `/ap disable`, bound to a source. */
export interface Denial {
  source: string;
  server: string;
}

/** A persisted installed source with its scope. */
export interface SourceRecord {
  path: string;
  /**
   * `project` sources load only inside `project`; `user` sources load
   * everywhere; `unbound` entries came from an older version without a scope
   * and load only once they can be bound to the current project.
   */
  scope: "project" | "user" | "unbound";
  project?: string;
}

export interface V2State {
  options: PluginOptions;
  directory: string;
  discovery: DiscoveryResult;
  scope: ScopeContext;
  servers: ServerView[];
  /** Canonical ids effective in this session. */
  enabledMcp: Set<string>;
  approvals: Approval[];
  denials: Denial[];
  /** Pre-1.4 decisions not yet bound to a source (never effective). */
  legacyEnabled: Set<string>;
  legacyDisabled: Set<string>;
  registeredMcp: RegisteredMcp[];
  /** alias → canonical ids, covering every accepted name form. */
  aliases: Map<string, Set<string>>;
  /** Every canonical id currently discovered. */
  canonicalIds: Set<string>;
  dataRoot: string;
  sources: SourceRecord[];
  marketplaces: Marketplace[];
  marketplaceProblems: { level: "error" | "warning"; message: string }[];
  packages: PackageResolution[];
}

/** Pre-1.4 canonical id (still accepted as an alias). */
export function mcpCanonicalId(slug: string, server: string): string {
  return `${slug}::${server}`;
}

/** One source of truth for enabled state across registration/status/toggle. */
export function isMcpEnabled(state: V2State, canonical: string): boolean {
  return state.enabledMcp.has(canonical);
}

/** Build one view per discovered MCP server, with identity and fingerprint. */
export function buildServerViews(
  discovery: DiscoveryResult,
  scope: ScopeContext,
  prefix: boolean
): ServerView[] {
  const sourcesBySlug = new Map<string, Set<string>>();
  const identities = new Map<DiscoveredPlugin, SourceIdentity>();
  for (const plugin of discovery.plugins) {
    const identity = classifySource(plugin.root, scope);
    identities.set(plugin, identity);
    const keys = sourcesBySlug.get(plugin.slug) ?? new Set<string>();
    keys.add(identity.key);
    sourcesBySlug.set(plugin.slug, keys);
  }
  const views: ServerView[] = [];
  for (const plugin of discovery.plugins) {
    const source = identities.get(plugin) as SourceIdentity;
    const shared = sourcesBySlug.get(plugin.slug) ?? new Set<string>();
    const conflicts = [...shared].filter((key) => key !== source.key);
    for (const server of plugin.mcpServers) {
      const legacyCanonical = mcpCanonicalId(plugin.slug, server.name);
      views.push({
        canonical:
          conflicts.length > 0 ? `${plugin.slug}@${source.id}::${server.name}` : legacyCanonical,
        legacyCanonical,
        display: prefix ? `${plugin.slug}-${server.name}` : server.name,
        short: server.name,
        slug: plugin.slug,
        plugin,
        server,
        source,
        fingerprint: serverFingerprint(plugin, server),
        conflicts,
        status: "disabled",
      });
    }
  }
  return views;
}

/**
 * Global alias map: canonical ids, legacy canonical ids, prefixed displays
 * and short names. Shared names resolve to every candidate, so they can
 * never enable anything by accident.
 */
export function buildAliases(views: readonly ServerView[]): Map<string, Set<string>> {
  const aliases = new Map<string, Set<string>>();
  const add = (alias: string, canonical: string) => {
    const current = aliases.get(alias) ?? new Set<string>();
    current.add(canonical);
    aliases.set(alias, current);
  };
  for (const view of views) {
    add(view.canonical, view.canonical);
    add(view.legacyCanonical, view.canonical);
    add(`${view.slug}-${view.short}`, view.canonical);
    add(view.short, view.canonical);
  }
  return aliases;
}

/** Resolve one alias to a canonical id; ambiguous aliases fail closed. */
export function resolveAlias(
  aliases: Map<string, Set<string>>,
  raw: string,
  quiet = false
): string | null {
  const matches = aliases.get(raw);
  if (matches === undefined) return null;
  if (matches.size !== 1) {
    if (!quiet) {
      logger.warn(
        `MCP name ${JSON.stringify(raw)} is ambiguous — ignored (use the canonical name shown by /ap status)`
      );
    }
    return null;
  }
  return [...matches][0];
}

export function findApproval(state: V2State, view: ServerView): Approval | undefined {
  return state.approvals.find(
    (approval) => approval.source === view.source.key && approval.server === view.short
  );
}

export function isDenied(state: V2State, view: ServerView): boolean {
  return state.denials.some(
    (denial) => denial.source === view.source.key && denial.server === view.short
  );
}

/** Views matched by a stored or typed name. */
export function viewsForAlias(state: V2State, raw: string): ServerView[] {
  const matches = state.aliases.get(raw);
  if (matches === undefined) return [];
  return state.servers.filter((view) => matches.has(view.canonical));
}

/**
 * Bind pre-1.4 decisions (stored by name only) to sources. ONE-SHOT: the
 * caller runs this only on the first read of the old storage layout. An
 * approval is migrated only when its name resolves to exactly one server,
 * that server's plugin name is not shared by another source, and the plugin
 * is not project-scoped (a project can be swapped for a same-named
 * lookalike). Everything else stays in `legacyEnabled` as display-only
 * "needs re-approval" and never binds later — otherwise a different
 * same-named plugin that appears afterwards (a later install, a moved
 * store) would silently inherit the old approval. Legacy disables bind to
 * every matching server (fail closed). Returns true when state changed.
 */
export function migrateLegacyDecisions(state: V2State, now: Date = new Date()): boolean {
  let changed = false;
  for (const raw of [...state.legacyEnabled]) {
    const views = viewsForAlias(state, raw);
    if (views.length !== 1) continue;
    const view = views[0];
    if (view.conflicts.length > 0 || view.source.scope === "project") continue;
    if (findApproval(state, view) === undefined) {
      state.approvals.push({
        source: view.source.key,
        server: view.short,
        slug: view.slug,
        fingerprint: view.fingerprint,
        approvedAt: now.toISOString(),
        migrated: true,
      });
    }
    state.legacyEnabled.delete(raw);
    changed = true;
    logger.info(`migrated MCP approval ${JSON.stringify(raw)} to ${view.source.key}`);
  }
  for (const raw of [...state.legacyDisabled]) {
    const views = viewsForAlias(state, raw);
    if (views.length === 0) continue;
    for (const view of views) {
      if (!isDenied(state, view))
        state.denials.push({ source: view.source.key, server: view.short });
    }
    state.legacyDisabled.delete(raw);
    changed = true;
  }
  return changed;
}

/**
 * Compute every view's status and the effective enabled set:
 * explicit denial > source-bound approval (fingerprint must match) >
 * `enabledMcp` option seed (session only, name-based, fails closed when
 * ambiguous) > disabled.
 */
export function applyTrust(state: V2State, optionNames: readonly string[]): void {
  const seeded = new Set<string>();
  for (const raw of optionNames) {
    const canonical = resolveAlias(state.aliases, raw);
    if (canonical === null) {
      if (!state.aliases.has(raw)) {
        logger.warn(
          `enabledMcp entry ${JSON.stringify(raw)} does not match a discovered server — ignored`
        );
      }
      continue;
    }
    seeded.add(canonical);
  }
  const effective = new Set<string>();
  for (const view of state.servers) {
    const approval = findApproval(state, view);
    if (isDenied(state, view)) view.status = "denied";
    else if (approval !== undefined && approval.fingerprint === view.fingerprint)
      view.status = "enabled";
    else if (seeded.has(view.canonical)) view.status = "seeded";
    else if (approval !== undefined) view.status = "changed";
    else if (
      [view.canonical, view.legacyCanonical, `${view.slug}-${view.short}`, view.short].some(
        (alias) => state.legacyEnabled.has(alias)
      )
    )
      view.status = "needs-reapproval";
    else view.status = "disabled";
    if (view.status === "enabled" || view.status === "seeded") effective.add(view.canonical);
  }
  state.enabledMcp = effective;
}

/** Recompute views, aliases and trust after discovery changed. */
export function refreshServers(state: V2State): void {
  state.servers = buildServerViews(state.discovery, state.scope, state.options.prefix);
  state.aliases = buildAliases(state.servers);
  state.canonicalIds = new Set(state.servers.map((view) => view.canonical));
  applyTrust(state, state.options.enabledMcp);
}

export { resolveDataDir } from "../identity.ts";
