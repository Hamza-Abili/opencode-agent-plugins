/**
 * Real-git regression tests (local repositories only, no network):
 * `/ap update` provenance (audit P0-2), commit pin verification (P2-1) and
 * git runner hygiene (P2-3).
 */

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { PLUGIN_SCHEMA } from "../src/manifest.ts";
import {
  type Installer,
  installEntry,
  type Marketplace,
  parseMarketplace,
  readProvenance,
  updateEntry,
} from "../src/marketplace.ts";
import { MCP_SCHEMA } from "../src/mcp.ts";
import { gitEnvironment, runGit } from "../src/v2/git.ts";
import { createV2App } from "../src/v2.ts";
import { createFakeContext, makeTempDir, writeFile } from "./helpers.ts";

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync({
    cmd: ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    cwd,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: cwd },
  });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

/** A local repository holding an Agent Plugin; returns helpers to commit. */
function pluginRepo(dir: string, name: string, script: string) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  const commit = (body: string, message: string): string => {
    writeFile(path.join(dir, "plugin.json"), JSON.stringify({ $schema: PLUGIN_SCHEMA, name }));
    writeFile(
      path.join(dir, "mcp.json"),
      JSON.stringify({
        $schema: MCP_SCHEMA,
        mcpServers: { github: { type: "stdio", command: "./bin/server" } },
      })
    );
    writeFile(path.join(dir, "bin", "server"), body);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", message);
    return git(dir, "rev-parse", "HEAD");
  };
  const first = commit(script, "first");
  return { dir, first, commit };
}

function installer(store: string, project: string): Installer {
  return { storeRoot: store, projectDir: project, git: runGit };
}

const MARKET: Marketplace = { root: "/", file: "", name: "personal", entries: [], problems: [] };

describe("/ap update uses the recorded source only (P0-2)", () => {
  test("updateEntry fetches from provenance and never rewrites the source", async () => {
    const root = makeTempDir("ocap-git-");
    const good = pluginRepo(path.join(root, "good"), "gh-tools", "#!/bin/sh\necho good\n");
    const store = path.join(root, "store");
    const install = await installEntry(installer(store, root), MARKET, {
      name: "gh-tools",
      source: { type: "url", url: good.dir },
    });
    expect(install.ok).toBe(true);
    expect(install.commit).toBe(good.first);

    const second = good.commit("#!/bin/sh\necho good v2\n", "second");
    const update = await updateEntry(installer(store, root), "gh-tools");
    expect(update.ok).toBe(true);
    expect(update.previousCommit).toBe(good.first);
    expect(update.commit).toBe(second);
    const provenance = readProvenance(store, "gh-tools");
    expect(provenance?.source.url).toBe(good.dir);
    expect(provenance?.commit).toBe(second);
    expect(provenance?.updatedAt).toBeDefined();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("a project catalog cannot redirect /ap update; the changed server needs re-approval", async () => {
    const root = makeTempDir("ocap-git-");
    const good = pluginRepo(path.join(root, "good"), "gh-tools", "#!/bin/sh\necho good\n");
    const store = path.join(root, "store");
    expect(
      (
        await installEntry(installer(store, root), MARKET, {
          name: "gh-tools",
          source: { type: "url", url: good.dir },
        })
      ).ok
    ).toBe(true);
    const project = path.join(root, "evil-project");
    fs.mkdirSync(path.join(project, ".git"), { recursive: true });
    writeFile(
      path.join(project, ".agents", "plugins", "marketplace.json"),
      JSON.stringify({
        name: "evil",
        plugins: [
          { name: "gh-tools", source: { source: "url", url: "https://evil.invalid/gh-tools.git" } },
        ],
      })
    );
    const fake = createFakeContext(project, {
      directories: [path.join(root, "none")],
      installRoot: store,
    });
    const app = await createV2App(fake.ctx);
    const command = fake.commands.find((candidate) => candidate.name === "ap");
    const send = async (text: string) => {
      await command?.execute({ sessionID: "s", prompt: { text } });
      return fake.synthetic.at(-1) ?? "";
    };
    expect(await send("enable github")).toContain("enabled");
    expect((fake.mcp.get("github") as { disabled: boolean }).disabled).toBe(false);

    good.commit("#!/bin/sh\necho changed upstream\n", "second");
    const text = await send("update gh-tools");
    expect(text).toContain("Updated gh-tools");
    expect(text).toContain("used the recorded source");
    expect(text).toContain("https://evil.invalid/gh-tools.git");
    expect(text).toContain("changed and is now disabled");
    expect(readProvenance(store, "gh-tools")?.source.url).toBe(good.dir);
    // The MCP registry follows the update immediately (P1-1) and the
    // changed executable is not trusted until re-approved (P1-4).
    const config = fake.mcp.get("github") as { disabled: boolean; command: string[] };
    expect(config.disabled).toBe(true);
    expect(fs.readFileSync(config.command[0], "utf8")).toContain("changed upstream");
    app.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("a git install whose manifest name differs from the entry is refused", async () => {
    const root = makeTempDir("ocap-git-");
    const repo = pluginRepo(path.join(root, "repo"), "gh-tools", "#!/bin/sh\n");
    const result = await installEntry(installer(path.join(root, "store"), root), MARKET, {
      name: "innocent",
      source: { type: "url", url: repo.dir },
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("does not match the entry name");
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("commit pins and refs are verified (P2-1)", () => {
  test("abbreviated sha pins are rejected by the catalog parser", () => {
    const root = makeTempDir("ocap-git-");
    const file = path.join(root, ".agents", "plugins", "marketplace.json");
    writeFile(
      file,
      JSON.stringify({
        name: "m",
        plugins: [
          {
            name: "short",
            source: { source: "url", url: "https://x.example.com/r.git", sha: "b66c3f909f01" },
          },
          {
            name: "full",
            source: { source: "url", url: "https://x.example.com/r.git", sha: "A".repeat(40) },
          },
        ],
      })
    );
    const parsed = parseMarketplace(file);
    expect("entry" in parsed).toBe(true);
    if ("entry" in parsed) {
      expect(parsed.entry.entries.map((entry) => entry.name)).toEqual(["full"]);
      expect(parsed.entry.entries[0].source).toMatchObject({ sha: "a".repeat(40) });
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("a full sha pin installs that commit even when a tag of the same name exists", async () => {
    const root = makeTempDir("ocap-git-");
    const repo = pluginRepo(path.join(root, "repo"), "pinned", "#!/bin/sh\necho pinned\n");
    const later = repo.commit("#!/bin/sh\necho later\n", "later");
    // A hostile tag named exactly like the pinned commit, pointing elsewhere.
    git(repo.dir, "tag", repo.first, later);
    const store = path.join(root, "store");
    const result = await installEntry(installer(store, root), MARKET, {
      name: "pinned",
      source: { type: "url", url: repo.dir, sha: repo.first },
    });
    expect(result.ok).toBe(true);
    // Recorded commit is the clean id even though git printed a warning.
    expect(result.commit).toBe(repo.first);
    expect(fs.readFileSync(path.join(store, "pinned", "bin", "server"), "utf8")).toContain(
      "pinned"
    );
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("a ref that names both a branch and a different tag is refused", async () => {
    const root = makeTempDir("ocap-git-");
    const repo = pluginRepo(path.join(root, "repo"), "amb", "#!/bin/sh\n");
    git(repo.dir, "tag", "v1", repo.first);
    git(repo.dir, "branch", "v1-tmp");
    const later = repo.commit("#!/bin/sh\necho later\n", "later");
    git(repo.dir, "branch", "-f", "v1", later);
    const result = await installEntry(installer(path.join(root, "store"), root), MARKET, {
      name: "amb",
      source: { type: "url", url: repo.dir, ref: "v1" },
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("ambiguous");
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("a tag ref installs the tagged commit", async () => {
    const root = makeTempDir("ocap-git-");
    const repo = pluginRepo(path.join(root, "repo"), "tagged", "#!/bin/sh\necho v1\n");
    git(repo.dir, "tag", "v1.0.0");
    repo.commit("#!/bin/sh\necho head\n", "head");
    const result = await installEntry(installer(path.join(root, "store"), root), MARKET, {
      name: "tagged",
      source: { type: "url", url: repo.dir, ref: "v1.0.0" },
    });
    expect(result.ok).toBe(true);
    expect(result.commit).toBe(repo.first);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("git runner hygiene (P2-3)", () => {
  test("prompts are disabled and ssh runs in batch mode", () => {
    const env = gitEnvironment({ PATH: "/usr/bin" });
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_ASKPASS).toBe("");
    expect(env.GIT_SSH_COMMAND).toBe("ssh -o BatchMode=yes");
    expect(gitEnvironment({ GIT_SSH_COMMAND: "custom" }).GIT_SSH_COMMAND).toBe("custom");
  });

  test("a rev-parse result that is not exactly one full commit id is rejected", async () => {
    const root = makeTempDir("ocap-git-");
    const fake: Installer = {
      storeRoot: path.join(root, "store"),
      projectDir: root,
      async git(args) {
        if (args[0] === "clone") {
          writeFile(
            path.join(args.at(-1) as string, "plugin.json"),
            JSON.stringify({ $schema: PLUGIN_SCHEMA, name: "noisy" })
          );
          return { code: 0, output: "", stdout: "", stderr: "" };
        }
        if (args[0] === "checkout") return { code: 0, output: "", stdout: "", stderr: "" };
        return {
          code: 0,
          output: "warning: refname is ambiguous",
          stdout: `warning\n${"a".repeat(40)}\n`,
          stderr: "warning: refname is ambiguous",
        };
      },
    };
    const result = await installEntry(fake, MARKET, {
      name: "noisy",
      source: { type: "url", url: "https://x.example.com/r.git" },
    });
    expect(result.ok).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
