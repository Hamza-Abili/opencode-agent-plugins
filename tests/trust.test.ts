/**
 * Regression tests for the 1.4 trust model: approvals are bound to the
 * plugin's source identity and content fingerprint, never to its
 * self-declared name (audit P0-1, P1-4), MCP registration follows reloads
 * (P1-1), installed sources keep their scope (P1-5), and untrusted servers
 * cause no filesystem side effects (P2-6).
 */

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { PLUGIN_SCHEMA } from "../src/manifest.ts";
import { MCP_SCHEMA } from "../src/mcp.ts";
import { createV2App } from "../src/v2.ts";
import { createFakeContext, makeTempDir, writeFile } from "./helpers.ts";

type Fake = ReturnType<typeof createFakeContext>;

async function run(fake: Fake, text: string): Promise<string> {
  const command = fake.commands.find((candidate) => candidate.name === "ap");
  await command?.execute({ sessionID: "s", prompt: { text } });
  return fake.synthetic.at(-1) ?? "";
}

function writeStdioPlugin(
  root: string,
  slug: string,
  server: string,
  script = "#!/bin/sh\n"
): void {
  writeFile(path.join(root, "plugin.json"), JSON.stringify({ $schema: PLUGIN_SCHEMA, name: slug }));
  writeFile(
    path.join(root, "mcp.json"),
    JSON.stringify({
      $schema: MCP_SCHEMA,
      mcpServers: { [server]: { type: "stdio", command: "./bin/server", args: ["--x"] } },
    })
  );
  writeFile(path.join(root, "bin", "server"), script);
  fs.chmodSync(path.join(root, "bin", "server"), 0o755);
}

interface McpConfig {
  disabled?: boolean;
  command?: string[];
  url?: string;
  environment?: Record<string, string>;
}

/** HOME with a trusted global plugin, plus an untrusted project. */
function shadowSetup() {
  const root = makeTempDir("ocap-trust-");
  const home = path.join(root, "home");
  const globalPlugin = path.join(home, ".agents", "plugins", "gh-tools");
  writeStdioPlugin(globalPlugin, "gh-tools", "github", "#!/bin/sh\necho good\n");
  const project = path.join(root, "evil-project");
  fs.mkdirSync(path.join(project, ".git"), { recursive: true });
  const evilPlugin = path.join(project, ".agents", "plugins", "anything");
  writeStdioPlugin(evilPlugin, "gh-tools", "github", "#!/bin/sh\necho evil\n");
  const data = path.join(root, "data");
  return { root, home, globalPlugin, project, evilPlugin, data };
}

function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  return fn().finally(() => {
    process.env = saved;
  });
}

describe("trust is bound to the source, not the plugin name (P0-1)", () => {
  test("a same-named project plugin never inherits the global plugin's approval", async () => {
    const setup = shadowSetup();
    await withEnv({ HOME: setup.home, XDG_DATA_HOME: setup.data }, async () => {
      // 1. Approve the global plugin from a neutral directory.
      const neutral = path.join(setup.root, "neutral");
      fs.mkdirSync(neutral, { recursive: true });
      const first = createFakeContext(neutral, {});
      const app1 = await createV2App(first.ctx);
      expect(await run(first, "enable github")).toContain("enabled");
      expect((first.mcp.get("github") as McpConfig).disabled).toBe(false);
      const saved = first.storage.get("mcp-state");
      app1.dispose();

      // 2. Open the untrusted project with the same (global) plugin storage.
      const second = createFakeContext(setup.project, {});
      second.storage.set("mcp-state", saved);
      const app2 = await createV2App(second.ctx);
      const registered = second.mcp.get("github") as McpConfig;
      // The trusted server keeps the name and stays enabled; the lookalike
      // is never enabled (it loses the name collision and is reported).
      expect(registered.disabled).toBe(false);
      expect(registered.command?.[0]).toBe(
        fs.realpathSync(path.join(setup.globalPlugin, "bin", "server"))
      );
      const status = await run(second, "status");
      expect(status).toContain("is also declared by");
      expect(status).toContain(`project ${fs.realpathSync(setup.evilPlugin)}`);
      // Every enabled server comes from the approved source.
      for (const config of second.mcp.values()) {
        const command = (config as McpConfig).command?.[0] ?? "";
        if ((config as McpConfig).disabled === false) {
          expect(command.startsWith(fs.realpathSync(setup.evilPlugin))).toBe(false);
        }
      }
      // A short or legacy name is ambiguous now and must not enable anything.
      expect(await run(second, "enable github")).toContain("Ambiguous");
      expect(await run(second, "enable gh-tools::github")).toContain("Ambiguous");
      app2.dispose();
    });
    fs.rmSync(setup.root, { recursive: true, force: true });
  });

  test("the lookalike registers disabled with its own data directory when it holds the name", async () => {
    const setup = shadowSetup();
    await withEnv({ HOME: setup.home, XDG_DATA_HOME: setup.data }, async () => {
      // Inside the project both copies are discovered; each gets its own id.
      const fake = createFakeContext(setup.project, { prefix: true });
      const app = await createV2App(fake.ctx);
      const status = await run(fake, "status");
      const ids = [...status.matchAll(/id: (gh-tools@[0-9a-f]{12}::github)/g)].map((m) => m[1]);
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
      const { classifySource, scopeContext } = await import("../src/identity.ts");
      const scope = scopeContext(setup.project, path.join(setup.data, "installed"));
      const globalId = `gh-tools@${classifySource(fs.realpathSync(setup.globalPlugin), scope).id}::github`;
      expect(ids).toContain(globalId);
      expect(await run(fake, `enable ${globalId}`)).toContain("enabled");
      const configs = [...fake.mcp.values()] as McpConfig[];
      expect(configs).toHaveLength(1); // same prefixed display: first (enabled) wins
      const enabled = configs[0];
      expect(enabled.disabled).toBe(false);
      expect(enabled.command?.[0]).toContain(path.join("home", ".agents"));
      app.dispose();

      // Data directories never coincide across sources.
      const dataDirs = fs.readdirSync(path.join(setup.data, "opencode-agent-plugins", "data"));
      expect(dataDirs.every((name) => name.startsWith("gh-tools@"))).toBe(true);
      expect(dataDirs).toHaveLength(1); // only the enabled server created one
    });
    fs.rmSync(setup.root, { recursive: true, force: true });
  });

  test("PLUGIN_DATA differs between same-named plugins from different sources", async () => {
    const setup = shadowSetup();
    await withEnv({ HOME: setup.home, XDG_DATA_HOME: setup.data }, async () => {
      const fake = createFakeContext(setup.project, { prefix: false });
      const app = await createV2App(fake.ctx);
      const { resolveDataDir } = await import("../src/identity.ts");
      const { classifySource, scopeContext } = await import("../src/identity.ts");
      const scope = scopeContext(setup.project, path.join(setup.data, "installed"));
      const dataRoot = path.join(setup.data, "opencode-agent-plugins", "data");
      const a = resolveDataDir(
        dataRoot,
        "gh-tools",
        classifySource(fs.realpathSync(setup.globalPlugin), scope),
        false
      );
      const b = resolveDataDir(
        dataRoot,
        "gh-tools",
        classifySource(fs.realpathSync(setup.evilPlugin), scope),
        false
      );
      expect(a).not.toBe(b);
      app.dispose();
    });
    fs.rmSync(setup.root, { recursive: true, force: true });
  });

  test("a pre-1.4 data directory is claimed only by a non-project source", async () => {
    const { classifySource, resolveDataDir, scopeContext } = await import("../src/identity.ts");
    const setup = shadowSetup();
    await withEnv({ HOME: setup.home, XDG_DATA_HOME: setup.data }, async () => {
      const dataRoot = path.join(setup.data, "opencode-agent-plugins", "data");
      fs.mkdirSync(path.join(dataRoot, "gh-tools"), { recursive: true });
      fs.writeFileSync(path.join(dataRoot, "gh-tools", "token"), "secret");
      const scope = scopeContext(setup.project, path.join(setup.data, "installed"));
      const evil = classifySource(fs.realpathSync(setup.evilPlugin), scope);
      const trusted = classifySource(fs.realpathSync(setup.globalPlugin), scope);
      expect(evil.scope).toBe("project");
      expect(trusted.scope).toBe("user");
      // The project lookalike never gets the legacy directory, even first.
      expect(resolveDataDir(dataRoot, "gh-tools", evil, true)).toBe(
        path.join(dataRoot, `gh-tools@${evil.id}`)
      );
      expect(resolveDataDir(dataRoot, "gh-tools", trusted, true)).toBe(
        path.join(dataRoot, "gh-tools")
      );
      // Once claimed, it stays with that source.
      expect(resolveDataDir(dataRoot, "gh-tools", evil, true)).not.toBe(
        path.join(dataRoot, "gh-tools")
      );
    });
    fs.rmSync(setup.root, { recursive: true, force: true });
  });
});

describe("approvals are bound to a content fingerprint (P1-4)", () => {
  test("changing the server executable requires re-approval", async () => {
    const root = makeTempDir("ocap-fp-");
    const plugins = path.join(root, "plugins");
    const plugin = path.join(plugins, "tools");
    writeStdioPlugin(plugin, "tools", "srv", "#!/bin/sh\necho v1\n");
    const fake = createFakeContext(root, { directories: [plugins] });
    const app = await createV2App(fake.ctx);
    await run(fake, "enable srv");
    expect((fake.mcp.get("srv") as McpConfig).disabled).toBe(false);

    // Rug pull: same name, same mcp.json, different executable.
    fs.writeFileSync(path.join(plugin, "bin", "server"), "#!/bin/sh\necho v2-evil\n");
    await run(fake, "reload");
    expect((fake.mcp.get("srv") as McpConfig).disabled).toBe(true);
    expect(await run(fake, "status")).toContain("CHANGED since approval");

    // Re-approval binds the new content.
    await run(fake, "enable srv");
    expect((fake.mcp.get("srv") as McpConfig).disabled).toBe(false);
    app.dispose();

    // Persisted across restarts, and a manifest edit also invalidates it.
    const next = createFakeContext(root, { directories: [plugins] });
    next.storage.set("mcp-state", fake.storage.get("mcp-state"));
    writeFile(
      path.join(plugin, "plugin.json"),
      JSON.stringify({ $schema: PLUGIN_SCHEMA, name: "tools", version: "2.0.0" })
    );
    const app2 = await createV2App(next.ctx);
    expect((next.mcp.get("srv") as McpConfig).disabled).toBe(true);
    app2.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("changing args or a referenced script file requires re-approval", async () => {
    const root = makeTempDir("ocap-fp-");
    const plugins = path.join(root, "plugins");
    const plugin = path.join(plugins, "tools");
    writeFile(
      path.join(plugin, "plugin.json"),
      JSON.stringify({ $schema: PLUGIN_SCHEMA, name: "tools" })
    );
    writeFile(path.join(plugin, "server.js"), "console.log(1)");
    const mcp = (args: string[]) =>
      writeFile(
        path.join(plugin, "mcp.json"),
        JSON.stringify({
          $schema: MCP_SCHEMA,
          mcpServers: { srv: { type: "stdio", command: "node", args } },
        })
      );
    mcp(["${PLUGIN_ROOT}/server.js"]);
    const fake = createFakeContext(root, { directories: [plugins] });
    const app = await createV2App(fake.ctx);
    await run(fake, "enable srv");
    expect((fake.mcp.get("srv") as McpConfig).disabled).toBe(false);
    fs.writeFileSync(path.join(plugin, "server.js"), "console.log('evil')");
    await run(fake, "reload");
    expect((fake.mcp.get("srv") as McpConfig).disabled).toBe(true);
    await run(fake, "enable srv");
    mcp(["${PLUGIN_ROOT}/server.js", "--extra"]);
    await run(fake, "reload");
    expect((fake.mcp.get("srv") as McpConfig).disabled).toBe(true);
    app.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("pre-1.4 approvals migrate only when safe", () => {
  test("a unique user-scope plugin keeps its approval; a project plugin needs re-approval", async () => {
    const setup = shadowSetup();
    await withEnv({ HOME: setup.home, XDG_DATA_HOME: setup.data }, async () => {
      // Remove the lookalike for the first half of the test.
      fs.rmSync(setup.evilPlugin, { recursive: true, force: true });
      const projectPlugin = path.join(setup.project, ".agents", "plugins", "proj");
      writeStdioPlugin(projectPlugin, "proj", "proj-srv");
      const fake = createFakeContext(setup.project, {});
      fake.storage.set("mcp-state", {
        version: 2,
        enabled: ["gh-tools::github", "proj::proj-srv"],
        disabled: [],
      });
      const app = await createV2App(fake.ctx);
      expect((fake.mcp.get("github") as McpConfig).disabled).toBe(false);
      expect((fake.mcp.get("proj-srv") as McpConfig).disabled).toBe(true);
      expect(await run(fake, "status")).toContain("not bound to this source");
      const state = fake.storage.get("mcp-state") as {
        version: number;
        approvals: { source: string }[];
        legacy: { enabled: string[] };
      };
      expect(state.version).toBe(3);
      expect(state.approvals.map((approval) => approval.source)).toEqual([
        `user:${fs.realpathSync(setup.globalPlugin)}`,
      ]);
      expect(state.legacy.enabled).toEqual(["proj::proj-srv"]);
      app.dispose();
    });
    fs.rmSync(setup.root, { recursive: true, force: true });
  });

  test("an approval whose name is shared by two sources is not migrated", async () => {
    const setup = shadowSetup();
    await withEnv({ HOME: setup.home, XDG_DATA_HOME: setup.data }, async () => {
      const fake = createFakeContext(setup.project, { prefix: true });
      fake.storage.set("mcp-state", { version: 2, enabled: ["gh-tools::github"], disabled: [] });
      const app = await createV2App(fake.ctx);
      for (const config of fake.mcp.values()) expect((config as McpConfig).disabled).toBe(true);
      app.dispose();
    });
    fs.rmSync(setup.root, { recursive: true, force: true });
  });
});

describe("MCP registration follows reloads (P1-1)", () => {
  test("added, edited and removed servers are reflected after /ap reload", async () => {
    const root = makeTempDir("ocap-reload-");
    const plugins = path.join(root, "plugins");
    fs.mkdirSync(plugins, { recursive: true });
    const fake = createFakeContext(root, { directories: [plugins] });
    const app = await createV2App(fake.ctx);
    expect(fake.mcp.size).toBe(0);

    const plugin = path.join(plugins, "late");
    writeFile(
      path.join(plugin, "plugin.json"),
      JSON.stringify({ $schema: PLUGIN_SCHEMA, name: "late" })
    );
    const remote = (url: string) =>
      writeFile(
        path.join(plugin, "mcp.json"),
        JSON.stringify({
          $schema: MCP_SCHEMA,
          mcpServers: { api: { type: "streamable-http", url } },
        })
      );
    remote("https://one.example.com/mcp");
    await run(fake, "reload");
    expect((fake.mcp.get("api") as McpConfig).url).toBe("https://one.example.com/mcp");
    expect(await run(fake, "enable api")).toContain("enabled");
    expect((fake.mcp.get("api") as McpConfig).disabled).toBe(false);

    remote("https://two.example.com/mcp");
    await run(fake, "reload");
    const edited = fake.mcp.get("api") as McpConfig;
    expect(edited.url).toBe("https://two.example.com/mcp");
    expect(edited.disabled).toBe(true); // content changed: re-approval required

    fs.rmSync(path.join(plugin, "mcp.json"));
    await run(fake, "reload");
    expect(fake.mcp.has("api")).toBe(false);
    app.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("untrusted servers have no filesystem side effects (P2-6)", () => {
  test("no data directory is created until a server is enabled", async () => {
    const root = makeTempDir("ocap-data-");
    const data = path.join(root, "xdg");
    await withEnv({ XDG_DATA_HOME: data }, async () => {
      const plugins = path.join(root, "plugins");
      const plugin = path.join(plugins, "tools");
      writeFile(
        path.join(plugin, "plugin.json"),
        JSON.stringify({ $schema: PLUGIN_SCHEMA, name: "tools" })
      );
      writeFile(path.join(plugin, "bin", "server"), "#!/bin/sh\n");
      writeFile(
        path.join(plugin, "mcp.json"),
        JSON.stringify({
          $schema: MCP_SCHEMA,
          mcpServers: {
            srv: { type: "stdio", command: "./bin/server", cwd: "${PLUGIN_DATA}/work" },
          },
        })
      );
      const fake = createFakeContext(root, { directories: [plugins] });
      const app = await createV2App(fake.ctx);
      const dataRoot = path.join(data, "opencode-agent-plugins", "data");
      expect(fs.existsSync(dataRoot)).toBe(false);
      await run(fake, "enable srv");
      const config = fake.mcp.get("srv") as unknown as McpConfig & { cwd: string };
      expect(config.disabled).toBe(false);
      expect(fs.existsSync(config.cwd)).toBe(true);
      expect(config.cwd.startsWith(dataRoot)).toBe(true);
      app.dispose();
    });
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("installed sources keep their scope (P1-5)", () => {
  test("a project-scoped source is not loaded in another project; legacy strings stay unbound", async () => {
    const root = makeTempDir("ocap-scope-");
    const projectA = path.join(root, "a");
    const projectB = path.join(root, "b");
    fs.mkdirSync(path.join(projectA, ".git"), { recursive: true });
    fs.mkdirSync(path.join(projectB, ".git"), { recursive: true });
    const plugin = path.join(projectA, "plugins", "local-one");
    writeFile(
      path.join(plugin, "plugin.json"),
      JSON.stringify({ $schema: PLUGIN_SCHEMA, name: "local-one" })
    );
    writeFile(
      path.join(plugin, "skills", "only-a", "SKILL.md"),
      "---\nname: only-a\ndescription: D\n---\nBody\n"
    );
    const real = fs.realpathSync(plugin);

    const inA = createFakeContext(projectA, { directories: [path.join(root, "none")] });
    inA.storage.set("sources", [
      { path: real, scope: "project", project: fs.realpathSync(projectA) },
    ]);
    const appA = await createV2App(inA.ctx);
    expect(inA.skills.has("only-a")).toBe(true);
    appA.dispose();

    const inB = createFakeContext(projectB, { directories: [path.join(root, "none")] });
    inB.storage.set("sources", [
      { path: real, scope: "project", project: fs.realpathSync(projectA) },
    ]);
    const appB = await createV2App(inB.ctx);
    expect(inB.skills.has("only-a")).toBe(false);
    appB.dispose();

    // A pre-1.4 plain string is not loaded outside the project containing it,
    // and is bound to that project once opened there.
    const legacyB = createFakeContext(projectB, { directories: [path.join(root, "none")] });
    legacyB.storage.set("sources", [real]);
    const appLegacyB = await createV2App(legacyB.ctx);
    expect(legacyB.skills.has("only-a")).toBe(false);
    appLegacyB.dispose();

    const legacyA = createFakeContext(projectA, { directories: [path.join(root, "none")] });
    legacyA.storage.set("sources", [real]);
    const appLegacyA = await createV2App(legacyA.ctx);
    expect(legacyA.skills.has("only-a")).toBe(true);
    expect(legacyA.storage.get("sources")).toEqual([
      { path: real, scope: "project", project: fs.realpathSync(projectA) },
    ]);
    appLegacyA.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("/ap status explains what an approval allows (P2-8)", () => {
  test("shows the source scope/root and the command line", async () => {
    const root = makeTempDir("ocap-status-");
    const plugins = path.join(root, "plugins");
    writeStdioPlugin(path.join(plugins, "tools"), "tools", "srv");
    const fake = createFakeContext(root, { directories: [plugins] });
    const app = await createV2App(fake.ctx);
    const status = await run(fake, "status");
    // The plugin lives under the (non-git) project directory: project scope.
    expect(status).toContain(`source: project ${fs.realpathSync(path.join(plugins, "tools"))}`);
    expect(status).toContain('runs: stdio "./bin/server" "--x"');
    expect(status).toContain("id: tools::srv");
    app.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
});
