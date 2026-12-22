/**
 * Agent Plugins 1.1.0 support (audit P1-2) plus loader hardening: read size
 * caps (P2-5), native-shaped skill content (P2-4) and the bounded project
 * walk (P2-7).
 */

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { buildDefaultDirectories, discoverPlugins } from "../src/discovery.ts";
import { parseSkillFile } from "../src/frontmatter.ts";
import { MAX_JSON_BYTES, MAX_SKILL_BYTES } from "../src/fs.ts";
import { PLUGIN_SCHEMA_1_0, PLUGIN_SCHEMA_1_1, validateManifest } from "../src/manifest.ts";
import { MCP_SCHEMA_1_0, MCP_SCHEMA_1_1, parseMcp } from "../src/mcp.ts";
import { makeTempDir, writeFile } from "./helpers.ts";

describe("plugin.json 1.1.0", () => {
  test("accepts the 1.1.0 schema and its new metadata fields", () => {
    const result = validateManifest({
      $schema: PLUGIN_SCHEMA_1_1,
      name: "new-plugin",
      displayName: "New Plugin",
      privacyPolicyUrl: "https://example.com/privacy",
      termsOfServiceUrl: "https://example.com/terms",
      extensions: { "com.example.tool": { anything: [1, 2] } },
    });
    expect(result.problems).toEqual([]);
    expect(result.manifest?.specVersion).toBe("1.1.0");
    expect(result.manifest?.displayName).toBe("New Plugin");
  });

  test("1.1.0 fields are unknown (non-fatal) under 1.0.0", () => {
    const result = validateManifest({
      $schema: PLUGIN_SCHEMA_1_0,
      name: "old",
      displayName: "Old",
    });
    expect(result.manifest?.specVersion).toBe("1.0.0");
    expect(result.problems.some((problem) => problem.message.includes("displayName"))).toBe(true);
    expect(result.manifest?.displayName).toBeUndefined();
  });

  test("a non-object extensions field is fatal in 1.1.0 but only reported in 1.0.0", () => {
    expect(
      validateManifest({ $schema: PLUGIN_SCHEMA_1_1, name: "x", extensions: [] }).manifest
    ).toBeUndefined();
    expect(
      validateManifest({
        $schema: PLUGIN_SCHEMA_1_1,
        name: "x",
        extensions: { "com.example": "no" },
      }).manifest
    ).toBeUndefined();
    const legacy = validateManifest({ $schema: PLUGIN_SCHEMA_1_0, name: "x", extensions: [] });
    expect(legacy.manifest).toBeDefined();
    expect(legacy.problems[0]?.level).toBe("warning");
  });

  test("metadata typed wrongly is fatal (schema violation)", () => {
    expect(
      validateManifest({ $schema: PLUGIN_SCHEMA_1_1, name: "x", displayName: 3 }).manifest
    ).toBeUndefined();
  });
});

function pluginWithMcp(version: "1.0.0" | "1.1.0", mcp: unknown): string {
  const dir = makeTempDir("ocap-spec-");
  const root = path.join(dir, "p");
  writeFile(
    path.join(root, "plugin.json"),
    JSON.stringify({
      $schema: version === "1.0.0" ? PLUGIN_SCHEMA_1_0 : PLUGIN_SCHEMA_1_1,
      name: "p",
    })
  );
  writeFile(path.join(root, "mcp.json"), JSON.stringify(mcp));
  return dir;
}

describe("mcp.json 1.1.0", () => {
  test("per-server extensions are accepted and ignored", () => {
    const dir = pluginWithMcp("1.1.0", {
      $schema: MCP_SCHEMA_1_1,
      mcpServers: {
        remote: {
          type: "streamable-http",
          url: "https://x.example.com/mcp",
          extensions: { "com.example.client": { priority: 1 } },
        },
        local: { type: "stdio", command: "node", extensions: {} },
      },
    });
    const result = discoverPlugins([dir]);
    expect(result.plugins[0].mcpServers.map((server) => server.name)).toEqual(["local", "remote"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a non-object extensions value skips only that server", () => {
    const dir = pluginWithMcp("1.1.0", {
      $schema: MCP_SCHEMA_1_1,
      mcpServers: {
        bad: { type: "stdio", command: "node", extensions: "nope" },
        badNamespace: { type: "stdio", command: "node", extensions: { "com.example": 1 } },
        good: { type: "stdio", command: "node" },
      },
    });
    const plugin = discoverPlugins([dir]).plugins[0];
    expect(plugin.mcpServers.map((server) => server.name)).toEqual(["good"]);
    expect(
      plugin.problems.filter((problem) => problem.message.includes("extensions"))
    ).toHaveLength(2);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("extensions on a 1.0.0 server is still an unknown field", () => {
    const dir = pluginWithMcp("1.0.0", {
      $schema: MCP_SCHEMA_1_0,
      mcpServers: { s: { type: "stdio", command: "node", extensions: {} } },
    });
    expect(discoverPlugins([dir]).plugins[0].mcpServers).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("an mcp.json version different from plugin.json disables MCP (§10.1)", () => {
    for (const [pluginVersion, schema] of [
      ["1.0.0", MCP_SCHEMA_1_1],
      ["1.1.0", MCP_SCHEMA_1_0],
    ] as const) {
      const dir = pluginWithMcp(pluginVersion, {
        $schema: schema,
        mcpServers: { s: { type: "stdio", command: "node" } },
      });
      const plugin = discoverPlugins([dir]).plugins[0];
      expect(plugin.mcpServers).toEqual([]);
      expect(
        plugin.problems.some((problem) => problem.message.includes("targets Agent Plugins"))
      ).toBe(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("header names are validated and case-insensitive duplicates rejected", () => {
    const root = makeTempDir("ocap-spec-");
    writeFile(
      path.join(root, "mcp.json"),
      JSON.stringify({
        $schema: MCP_SCHEMA_1_1,
        mcpServers: {
          dup: {
            type: "streamable-http",
            url: "https://x.example.com",
            headers: { "X-A": "1", "x-a": "2" },
          },
          badName: {
            type: "streamable-http",
            url: "https://x.example.com",
            headers: { "Bad Name": "1" },
          },
          ok: { type: "streamable-http", url: "https://x.example.com", headers: { "X-A": "1" } },
        },
      })
    );
    expect(parseMcp(root, "1.1.0").servers.map((server) => server.name)).toEqual(["ok"]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("a hooks-only 1.1.0 plugin is reported instead of silently doing nothing", () => {
    const dir = makeTempDir("ocap-spec-");
    writeFile(
      path.join(dir, "h", "plugin.json"),
      JSON.stringify({ $schema: PLUGIN_SCHEMA_1_1, name: "h" })
    );
    writeFile(path.join(dir, "h", "hooks.json"), "{}");
    const plugin = discoverPlugins([dir]).plugins[0];
    expect(plugin.problems.some((problem) => problem.message.includes("hooks.json"))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("read size limits (P2-5)", () => {
  test("an oversized SKILL.md is skipped, not loaded", () => {
    const dir = makeTempDir("ocap-size-");
    writeFile(
      path.join(dir, "p", "plugin.json"),
      JSON.stringify({ $schema: PLUGIN_SCHEMA_1_0, name: "p" })
    );
    writeFile(
      path.join(dir, "p", "skills", "big", "SKILL.md"),
      `---\nname: big\ndescription: D\n---\n${"x".repeat(MAX_SKILL_BYTES + 1)}`
    );
    writeFile(
      path.join(dir, "p", "skills", "small", "SKILL.md"),
      "---\nname: small\ndescription: D\n---\nok\n"
    );
    const plugin = discoverPlugins([dir]).plugins[0];
    expect(plugin.skills.map((skill) => skill.name)).toEqual(["small"]);
    expect(plugin.problems.some((problem) => problem.message.includes("byte limit"))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("an oversized plugin.json rejects the plugin", () => {
    const dir = makeTempDir("ocap-size-");
    writeFile(
      path.join(dir, "p", "plugin.json"),
      JSON.stringify({
        $schema: PLUGIN_SCHEMA_1_0,
        name: "p",
        description: "x".repeat(MAX_JSON_BYTES),
      })
    );
    const result = discoverPlugins([dir]);
    expect(result.plugins).toEqual([]);
    expect(result.rejected[0]?.problems[0]?.message).toContain("byte limit");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("skill content matches native skills (P2-4)", () => {
  test("content is the body after the frontmatter", () => {
    const parsed = parseSkillFile(
      "---\nname: demo\ndescription: D\n---\n\nSay hello.\n",
      "demo",
      "/x"
    );
    expect("skill" in parsed && parsed.skill.content).toBe("\nSay hello.\n");
  });

  test("a UTF-8 BOM is accepted and ---- is not a frontmatter opener", () => {
    const bom = parseSkillFile("\uFEFF---\nname: demo\ndescription: D\n---\nBody", "demo", "/x");
    expect("skill" in bom).toBe(true);
    expect("error" in parseSkillFile("----\nname: demo\ndescription: D\n---\n", "demo", "/x")).toBe(
      true
    );
  });
});

describe("bounded project walk (P2-7)", () => {
  test("a non-git directory does not pick up plugins planted in an ancestor", () => {
    const root = makeTempDir("ocap-walk-");
    const planted = path.join(root, ".agents", "plugins");
    fs.mkdirSync(planted, { recursive: true });
    const cwd = path.join(root, "work");
    fs.mkdirSync(path.join(cwd, ".agents", "plugins"), { recursive: true });
    const saved = process.env.HOME;
    process.env.HOME = path.join(root, "no-home");
    try {
      const directories = buildDefaultDirectories(cwd).map((dir) => fs.realpathSync(dir));
      expect(directories).toContain(fs.realpathSync(path.join(cwd, ".agents", "plugins")));
      expect(directories).not.toContain(fs.realpathSync(planted));
    } finally {
      process.env.HOME = saved;
    }
    // With a git root above, the walk includes the intermediate levels.
    fs.mkdirSync(path.join(root, ".git"));
    process.env.HOME = path.join(root, "no-home");
    try {
      const directories = buildDefaultDirectories(cwd).map((dir) => fs.realpathSync(dir));
      expect(directories).toContain(fs.realpathSync(planted));
    } finally {
      process.env.HOME = saved;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
});
