/**
 * opencode-agent-plugins — v2 persistence.
 *
 * `mcp-state` (version 3) holds explicit `/ap enable` approvals and
 * `/ap disable` denials, each bound to a plugin source identity; approvals
 * also carry the fingerprint the user approved. Decisions written by older
 * versions (names only) are bound once, on the first read of the old layout
 * (see `migrateLegacyDecisions`); what could not be bound stays under
 * `legacy` for display only. `sources` holds installed source
 * directories with their scope. Option seeds are never written here. A
 * missing storage surface degrades to in-memory state and never wipes
 * existing decisions.
 */

import { logger } from "../log.ts";
import type { V2Context } from "./host.ts";
import type { Approval, Denial, SourceRecord, V2State } from "./state.ts";

const STORAGE_STATE = "mcp-state";
const STORAGE_SOURCES = "sources";
const LEGACY_ENABLED = "enabled-mcp";
const LEGACY_DISABLED = "disabled-mcp";
const STATE_VERSION = 3;

export interface PersistedRead {
  available: boolean;
  approvals: Approval[];
  denials: Denial[];
  /** Name-only decisions from older layouts, not yet bound to a source. */
  legacyEnabled: Set<string>;
  legacyDisabled: Set<string>;
  /** True when the value came from the pre-1.2 two-key layout (seeds were persisted). */
  pre12: boolean;
  /** True when the stored value is not the current layout (rewrite it). */
  outdated: boolean;
}

function stringSet(value: unknown): Set<string> | null {
  if (!Array.isArray(value)) return null;
  return new Set(value.filter((item): item is string => typeof item === "string"));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseApprovals(value: unknown): Approval[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) =>
    isRecord(item) &&
    typeof item.source === "string" &&
    typeof item.server === "string" &&
    typeof item.slug === "string" &&
    typeof item.fingerprint === "string"
      ? [
          {
            source: item.source,
            server: item.server,
            slug: item.slug,
            fingerprint: item.fingerprint,
            approvedAt: typeof item.approvedAt === "string" ? item.approvedAt : "",
            ...(item.migrated === true ? { migrated: true } : {}),
          },
        ]
      : []
  );
}

function parseDenials(value: unknown): Denial[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) =>
    isRecord(item) && typeof item.source === "string" && typeof item.server === "string"
      ? [{ source: item.source, server: item.server }]
      : []
  );
}

function empty(available: boolean): PersistedRead {
  return {
    available,
    approvals: [],
    denials: [],
    legacyEnabled: new Set(),
    legacyDisabled: new Set(),
    pre12: false,
    outdated: false,
  };
}

export async function loadPersistence(ctx: V2Context): Promise<PersistedRead> {
  if (!ctx.storage || typeof ctx.storage.get !== "function") return empty(false);
  try {
    const stored = await ctx.storage.get(STORAGE_STATE);
    if (isRecord(stored)) {
      if (stored.version === STATE_VERSION) {
        const legacy = isRecord(stored.legacy) ? stored.legacy : {};
        return {
          ...empty(true),
          approvals: parseApprovals(stored.approvals),
          denials: parseDenials(stored.denials),
          legacyEnabled: stringSet(legacy.enabled) ?? new Set(),
          legacyDisabled: stringSet(legacy.disabled) ?? new Set(),
        };
      }
      if (stored.version === 2) {
        // 1.2–1.3: canonical `<slug>::<server>` names, no source binding.
        return {
          ...empty(true),
          legacyEnabled: stringSet(stored.enabled) ?? new Set(),
          legacyDisabled: stringSet(stored.disabled) ?? new Set(),
          outdated: true,
        };
      }
    }
    // Pre-1.2 layout: two separate keys, option seeds were persisted.
    const legacyEnabled = stringSet(await ctx.storage.get(LEGACY_ENABLED));
    const legacyDisabled = stringSet(await ctx.storage.get(LEGACY_DISABLED));
    if (legacyEnabled !== null || legacyDisabled !== null) {
      return {
        ...empty(true),
        legacyEnabled: legacyEnabled ?? new Set(),
        legacyDisabled: legacyDisabled ?? new Set(),
        pre12: true,
        outdated: true,
      };
    }
    return empty(true);
  } catch (error) {
    logger.warn(`cannot read enabled state: ${String(error)}`);
    return empty(false);
  }
}

/** Persist every decision in one write. */
export async function persistState(ctx: V2Context, state: V2State): Promise<void> {
  if (!ctx.storage || typeof ctx.storage.set !== "function") return;
  try {
    await ctx.storage.set(STORAGE_STATE, {
      version: STATE_VERSION,
      approvals: state.approvals,
      denials: state.denials,
      legacy: { enabled: [...state.legacyEnabled], disabled: [...state.legacyDisabled] },
    });
  } catch (error) {
    logger.warn(`cannot persist enabled state: ${String(error)}`);
  }
}

export async function persistSources(ctx: V2Context, state: V2State): Promise<void> {
  if (!ctx.storage || typeof ctx.storage.set !== "function") {
    logger.warn(
      "host has no storage surface — installed sources are still discovered from the managed store"
    );
    return;
  }
  try {
    await ctx.storage.set(STORAGE_SOURCES, state.sources);
  } catch (error) {
    logger.warn(`cannot persist installed sources: ${String(error)}`);
  }
}

/**
 * Read installed sources. Plain strings come from versions before 1.4, which
 * recorded no scope: they are returned `unbound` and only load once they can
 * be bound to the project that contains them.
 */
export async function loadSources(ctx: V2Context): Promise<SourceRecord[]> {
  if (!ctx.storage || typeof ctx.storage.get !== "function") return [];
  try {
    const stored = await ctx.storage.get(STORAGE_SOURCES);
    if (!Array.isArray(stored)) return [];
    return stored.flatMap((item): SourceRecord[] => {
      if (typeof item === "string") return [{ path: item, scope: "unbound" }];
      if (!isRecord(item) || typeof item.path !== "string") return [];
      if (item.scope === "user") return [{ path: item.path, scope: "user" }];
      if (item.scope === "project" && typeof item.project === "string")
        return [{ path: item.path, scope: "project", project: item.project }];
      if (item.scope === "unbound") return [{ path: item.path, scope: "unbound" }];
      return [];
    });
  } catch (error) {
    logger.warn(`cannot read installed sources: ${String(error)}`);
  }
  return [];
}
