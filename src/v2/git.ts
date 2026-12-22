/**
 * opencode-agent-plugins — git runner for marketplace installs.
 *
 * Argument arrays only (never a shell), no interactive prompts (a credential
 * or host-key prompt would otherwise hang until the timeout), a hard
 * timeout, concurrent pipe draining, separate stdout/stderr, and a fallback
 * for servers without partial-clone support.
 */

import fs from "node:fs";

export const GIT_TIMEOUT_MS = 120_000;

export interface GitResult {
  code: number;
  /** stderr when non-empty, otherwise stdout (human-readable diagnostics). */
  output: string;
  stdout: string;
  stderr: string;
}

/** Hardening options placed before every git subcommand. */
const GIT_CONFIG_ARGS = ["-c", "protocol.ext.allow=never", "-c", "core.hooksPath=/dev/null"];

export function gitEnvironment(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) if (value !== undefined) env[key] = value;
  env.GIT_TERMINAL_PROMPT = "0";
  // An empty askpass disables GUI/terminal helpers; configured credential
  // helpers still work.
  env.GIT_ASKPASS = "";
  env.SSH_ASKPASS = "";
  env.SSH_ASKPASS_REQUIRE = "never";
  env.GCM_INTERACTIVE = "never";
  if (env.GIT_SSH_COMMAND === undefined && env.GIT_SSH === undefined) {
    env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
  }
  return env;
}

export async function runGit(args: string[], cwd: string): Promise<GitResult> {
  const first = await spawnGit(["git", ...GIT_CONFIG_ARGS, ...args], cwd);
  if (first.code !== 0 && args[0] === "clone" && args.includes("--filter=blob:none")) {
    // Older servers do not support partial clone — retry a plain clone.
    const fallback = [
      "git",
      ...GIT_CONFIG_ARGS,
      ...args.filter((arg) => arg !== "--filter=blob:none"),
    ];
    return spawnGit(fallback, cwd);
  }
  return first;
}

export async function spawnGit(
  command: string[],
  cwd: string,
  timeoutMs = GIT_TIMEOUT_MS
): Promise<GitResult> {
  try {
    fs.mkdirSync(cwd, { recursive: true });
    const proc = Bun.spawn({
      cmd: command,
      cwd,
      env: gitEnvironment(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill("SIGKILL");
      } catch {
        // already exited
      }
    }, timeoutMs);
    // Drain both pipes before waiting on exit so a large error output
    // cannot fill the pipe and stall the process until the timeout.
    const stdoutPromise = new Response(proc.stdout).text();
    const stderrPromise = new Response(proc.stderr).text();
    const code = await proc.exited;
    clearTimeout(timer);
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
    if (timedOut) {
      const message = `git timed out after ${Math.round(timeoutMs / 1000)}s`;
      return { code: 124, output: message, stdout, stderr: `${stderr}\n${message}` };
    }
    const output = stderr.trim() !== "" ? stderr : stdout;
    return { code, output, stdout, stderr };
  } catch (error) {
    return { code: 1, output: String(error), stdout: "", stderr: String(error) };
  }
}
