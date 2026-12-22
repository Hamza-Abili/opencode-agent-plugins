/**
 * opencode-agent-plugins — plugin.json (manifest) validation.
 *
 * Implements the Agent Plugins 1.0.0 and 1.1.0 loading rules with the
 * canonical schema semantics expressed in code (nothing is fetched at
 * runtime). `$schema` selects a version-keyed rule table:
 *
 * - `$schema` must be exactly a supported manifest identifier; a missing or
 *   unsupported `$schema` rejects the plugin. Schemas are never fetched.
 * - `name` is required and constrained by the schema pattern.
 * - Unknown top-level fields are non-fatal: report and continue.
 * - 1.0.0 only: a non-object `extensions` field is non-fatal (report, ignore).
 *   1.1.0: `extensions` must be an object of objects; anything else is fatal.
 * - Every other schema violation rejects the complete plugin.
 */

import path from "node:path";
import { isInside, realpathOrNull } from "./fs.ts";
import type { PluginManifest, Problem, SpecVersion } from "./types.ts";

export const PLUGIN_SCHEMA_1_0 = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
export const PLUGIN_SCHEMA_1_1 = "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json";
/** Default identifier used by fixtures and docs (the oldest supported version). */
export const PLUGIN_SCHEMA = PLUGIN_SCHEMA_1_0;

interface ManifestRules {
  version: SpecVersion;
  fields: ReadonlySet<string>;
  stringFields: readonly (keyof PluginManifest & string)[];
  /** Whether a non-object `extensions` is merely reported (1.0.0) or fatal. */
  lenientExtensions: boolean;
}

const BASE_FIELDS = [
  "$schema",
  "name",
  "version",
  "description",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "extensions",
] as const;

const BASE_STRINGS = ["version", "description", "homepage", "repository", "license"] as const;

/** Version-keyed rule table: `$schema` selects exactly one entry. */
export const MANIFEST_RULES: ReadonlyMap<string, ManifestRules> = new Map([
  [
    PLUGIN_SCHEMA_1_0,
    {
      version: "1.0.0",
      fields: new Set<string>(BASE_FIELDS),
      stringFields: BASE_STRINGS,
      lenientExtensions: true,
    },
  ],
  [
    PLUGIN_SCHEMA_1_1,
    {
      version: "1.1.0",
      fields: new Set<string>([
        ...BASE_FIELDS,
        "displayName",
        "privacyPolicyUrl",
        "termsOfServiceUrl",
      ]),
      stringFields: [...BASE_STRINGS, "displayName", "privacyPolicyUrl", "termsOfServiceUrl"],
      lenientExtensions: false,
    },
  ],
]);

export const SUPPORTED_PLUGIN_SCHEMAS = [...MANIFEST_RULES.keys()];

/** Same language in 1.0.0 and 1.1.0 (1.1.0 rewrites the pattern only). */
const NAME_PATTERN = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

const KNOWN_AUTHOR_FIELDS = new Set(["name", "email", "url"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface ManifestResult {
  manifest?: PluginManifest;
  problems: Problem[];
}

/** Validate a parsed plugin.json against the rules its `$schema` selects. */
export function validateManifest(raw: unknown): ManifestResult {
  const problems: Problem[] = [];

  if (!isRecord(raw)) {
    return { problems: [{ level: "error", message: "plugin.json must be a JSON object" }] };
  }

  // --- $schema (fatal when missing or unsupported) ---
  const schema = raw.$schema;
  const rules = typeof schema === "string" ? MANIFEST_RULES.get(schema) : undefined;
  if (typeof schema !== "string" || schema === "") {
    return {
      problems: [{ level: "error", message: "plugin.json is missing the required $schema field" }],
    };
  }
  if (rules === undefined) {
    return {
      problems: [
        {
          level: "error",
          message: `unsupported $schema ${JSON.stringify(schema)} (supported: ${SUPPORTED_PLUGIN_SCHEMAS.join(", ")})`,
        },
      ],
    };
  }

  // --- name (fatal when invalid) ---
  const name = raw.name;
  if (typeof name !== "string" || name === "" || name.length > 64 || !NAME_PATTERN.test(name)) {
    problems.push({
      level: "error",
      message: "plugin.json name must be a 1-64 char slug matching the Agent Plugins pattern",
    });
  }

  // --- optional string fields (schema violations are fatal) ---
  for (const field of rules.stringFields) {
    const value = raw[field];
    if (value !== undefined && typeof value !== "string") {
      problems.push({ level: "error", message: `plugin.json ${field} must be a string` });
    }
  }

  // --- author (object with string fields; unknown keys are fatal) ---
  if (raw.author !== undefined) {
    if (!isRecord(raw.author)) {
      problems.push({ level: "error", message: "plugin.json author must be an object" });
    } else {
      for (const [key, value] of Object.entries(raw.author)) {
        if (!KNOWN_AUTHOR_FIELDS.has(key)) {
          problems.push({ level: "error", message: `plugin.json author has unknown field ${key}` });
        } else if (typeof value !== "string") {
          problems.push({ level: "error", message: `plugin.json author.${key} must be a string` });
        }
      }
    }
  }

  // --- keywords (array of strings) ---
  if (raw.keywords !== undefined) {
    const ok =
      Array.isArray(raw.keywords) && raw.keywords.every((item) => typeof item === "string");
    if (!ok) {
      problems.push({
        level: "error",
        message: "plugin.json keywords must be an array of strings",
      });
    }
  }

  // --- extensions (namespace contents are never validated) ---
  if (raw.extensions !== undefined) {
    if (!isRecord(raw.extensions)) {
      problems.push({
        level: rules.lenientExtensions ? "warning" : "error",
        message: rules.lenientExtensions
          ? "plugin.json extensions must be an object — ignored"
          : "plugin.json extensions must be an object",
      });
    } else if (!rules.lenientExtensions) {
      for (const [namespace, value] of Object.entries(raw.extensions)) {
        if (!isRecord(value)) {
          problems.push({
            level: "error",
            message: `plugin.json extensions.${namespace} must be an object`,
          });
        }
      }
    }
  }

  // --- unknown top-level fields (non-fatal per specification) ---
  for (const key of Object.keys(raw)) {
    if (!rules.fields.has(key)) {
      problems.push({
        level: "warning",
        message: `plugin.json has unknown top-level field ${JSON.stringify(key)} — ignored`,
      });
    }
  }

  const fatal = problems.some((problem) => problem.level === "error");
  if (fatal) return { problems };

  const manifest: PluginManifest = { name: name as string, specVersion: rules.version };
  for (const field of rules.stringFields) {
    const value = raw[field];
    if (typeof value === "string") (manifest as unknown as Record<string, string>)[field] = value;
  }
  if (isRecord(raw.author)) {
    const author: PluginManifest["author"] = {};
    for (const field of ["name", "email", "url"] as const) {
      const value = raw.author[field];
      if (typeof value === "string") author[field] = value;
    }
    manifest.author = author;
  }
  if (Array.isArray(raw.keywords)) {
    manifest.keywords = raw.keywords as string[];
  }

  return { manifest, problems };
}

/**
 * Path failure boundary #1: the manifest file must resolve inside the
 * plugin root. Returns a fatal problem when it escapes.
 */
export function manifestEscapesRoot(manifestFile: string, root: string): Problem | null {
  const realFile = realpathOrNull(manifestFile);
  const realRoot = realpathOrNull(root);
  if (realFile === null || realRoot === null || !isInside(realFile, realRoot)) {
    return {
      level: "error",
      message: `plugin.json (${path.resolve(manifestFile)}) resolves outside the plugin root`,
    };
  }
  return null;
}
