# Security

Loading third-party packages into an agent that runs tools is a security
decision. This plugin's posture is the product.

## Model

- **Skills are inert data** (markdown + frontmatter). Loading a skill never
  executes code, but skill *content* enters the agent's context — treat it as
  untrusted prompt material, like any file an agent reads.
- **MCP servers are executable code** (local processes or remote endpoints).
  They are always registered **disabled**; enabling one (`/ap enable` or a
  pasted block on v1) is an explicit, per-server decision. `/ap enable` and
  `/ap disable` persist; `enabledMcp` is only a per-session seed.
- **Trust is bound to the source and the content, not to the name.** A
  plugin's `name` is self-declared, so an approval is stored against the
  plugin's source identity (scope `project`/`user`/`installed` plus its
  canonical realpath root) and a fingerprint (sha256 of the exact
  `plugin.json`, the server's portable configuration, and the contents of the
  `./` command and of arguments that resolve to files inside the plugin root;
  files above 64 MiB are fingerprinted by size/mtime/inode). Consequences:
  - a same-named plugin from another location never inherits an approval or
    the trusted plugin's `PLUGIN_DATA` directory (each source gets
    `data/<name>@<source-id>`); it is registered disabled, reported in
    `/ap status`, and an enabled server registers first, so a lookalike
    cannot displace it by name;
  - a changed fingerprint registers the server disabled until it is
    re-approved; the fingerprint is re-checked when the MCP registry is
    rebuilt, not only at startup;
  - approvals written by versions before 1.4 (names only) migrate once, on
    the first 1.4 start, and only when the name is unambiguous and the plugin
    is not project-scoped; the rest are display-only "needs re-approval" and
    never bind to a plugin that appears later. A pre-1.4 `PLUGIN_DATA/<name>`
    directory is handed over only to the source whose approval was migrated.
- **Containment** (realpath, after symlink resolution):
  - `plugin.json` must resolve inside the plugin root, or the plugin is
    rejected.
  - `skills/`, each `SKILL.md` and `mcp.json` must resolve inside the plugin
    root, or that component/skill is skipped with a reported warning.
  - `./` MCP commands must exist as regular files inside the plugin root and are
    emitted as absolute post-containment paths, so the spawn `cwd` cannot
    redirect which executable runs. `../` and out-of-root absolute paths are
    rejected; bare commands resolve through `PATH` like any local tool.
  - `cwd` must exist and resolve inside the plugin root (plugin-relative and
    `${PLUGIN_ROOT}` forms) or inside the plugin data directory
    (`${PLUGIN_DATA}` forms, created when missing); `..` and escaping symlinks
    are rejected. The emitted value is always a realpath.
  - `env` may not set `PLUGIN_ROOT` or `PLUGIN_DATA`; the client sets them
    last, so a plugin can never re-point another server's runtime.
  - `${PLUGIN_ROOT}`/`${PLUGIN_DATA}` are expanded in args/env/cwd only —
    never in `command`.
- **Remote MCP URLs** must use https; plain http is allowed on `localhost` or
  a loopback IP literal only. Embedded credentials and fragments are
  rejected (a query string is allowed by the spec). Header names and values
  must be valid HTTP fields, without case-insensitive duplicates.
- **Bounded input.** JSON documents are capped at 1 MiB and each `SKILL.md`
  at 256 KiB (checked on the open descriptor before reading, so FIFOs and
  huge files cannot stall the host). Project discovery never walks above the
  git root or `$HOME`, and outside a git repository it scans only the current
  directory, so another local user cannot plant plugins in `/tmp`.
- **Marketplace installs** run only on explicit `/ap install`, accept
  https/ssh git URLs without credentials/query/fragment, reject `..`
  traversal and marketplace-root escapes, validate the target as an Agent
  Plugin whose manifest name equals the entry name before completing,
  install through a staging path (never a half-installed directory), verify
  that the checked-out commit is the one requested (full 40/64-hex `sha`
  pins only; a `ref` naming both a branch and a different tag is refused),
  and record provenance (source + commit).
  `/ap update` fetches **only** from the recorded source: a catalog cannot
  redirect an installed plugin and the recorded source URL is never
  rewritten. Git runs without prompts (`GIT_TERMINAL_PROMPT=0`, empty
  askpass, ssh `BatchMode`), without hooks, with a timeout, and the commit id
  is parsed strictly from stdout.
  `uninstall` only removes directories inside the managed store and forgets
  approvals for that store path. Startup cleanup runs only in a store that
  carries this plugin's marker, takes the store lock, and only removes this
  plugin's own leftovers whose owning process has exited.
- **Scoped sources.** A local entry installed from a project catalog (or an
  npm package inside the project) is recorded with that project and loaded
  only there; unscoped records from older versions load only once they can be
  bound to the project that contains them.
- **No silent configuration mutation.** The v1 adapter only manages symlinks
  it created (state in `$XDG_DATA_HOME/opencode-agent-plugins/v1-skills.json`,
  recording the source and the directory, written atomically under a lock);
  it never edits `opencode.json`. Project plugin skills are linked into that
  project's `.opencode/skills/` (never the global directory, and never when
  `.opencode` or `.opencode/skills` is not a real directory inside the
  project). The v2 adapter registers exclusively through plugin
  transforms.
- **User configuration always wins.** Skill ids and MCP server names that
  already exist are skipped, never overwritten.
- **Zero runtime dependencies** — no transitive supply chain.

## Known limitations

- The fingerprint covers what a server names directly (manifest, config,
  `./` command, file arguments inside the plugin root). It does not cover
  modules an interpreter loads on its own (`node server.js` importing
  `./lib/*.js`, `node_modules`), binaries resolved through `PATH`, or what a
  bare command such as `npx`/`uvx` downloads at start. Changes there do not
  trigger re-approval.
- `enabledMcp` and `installRoot` are configuration-level trust. `enabledMcp`
  enables servers by name for the session and is not fingerprinted; anything
  inside `installRoot` is treated as installed (user) scope, except when a
  non-default store lies inside the current project (a project rooted at
  `$HOME` or a store under the XDG data home never counts). A project-level OpenCode config can
  set plugin options; use `/ap enable` for servers you do not control and
  keep `installRoot` in your user configuration.
- `PLUGIN_DATA` isolation is defense in depth, not a sandbox: every stdio
  server runs as your user and can read all of `data/*` (and the rest of
  your files) directly. It keeps honest plugins from sharing state by
  accident and stops a lookalike from being *handed* another plugin's data
  directory. Reinstalling at the same store path reuses the same
  `data/<name>@<source-id>` directory once you explicitly enable it again.
- Source identity is the canonical path: moving or re-cloning a plugin to a
  new path requires re-approval, and a different plugin later placed at the
  exact same path is trusted only if its fingerprint matches the approval.
- Whether OpenCode's plugin storage is global or per project has not been
  verified; the design assumes the worst case (global) and scopes project
  sources and approvals explicitly.
- Portable hooks (`hooks.json`, Agent Plugins 1.1.0) are not implemented.

- Skill content is not sanitized; a malicious skill can try prompt injection
  against the agent (same exposure as any untrusted file an agent reads).
  Review skills before installing.
- On v1, MCP opt-in is a manual config edit; the plugin prints the block but
  does not verify it after you add it. The kill switches
  (`AGENT_PLUGINS_DISABLED`, `AGENT_PLUGINS_SKILLS=0`) remove owned links
  from the recorded and current skills directories, but a directory that is
  not writable at that moment keeps its ownership record for a later retry.
- Symlinked plugin directories are resolved before containment checks, so a
  plugin whose *root itself* is a symlink into another directory is loaded
  from its real location.
- `./` commands must exist as regular files and `cwd` must exist at map time;
  both are emitted as realpaths. Local/npm plugin trees are assumed not to be
  mutated concurrently by an attacker; only marketplace git installs are
  copied into a managed store.
- A marketplace entry's `policy.authentication` is informational: this client
  never auto-authenticates or auto-enables anything.

## Reporting

Report vulnerabilities privately via GitHub's "Report a vulnerability" flow
on the repository. Do not open a public issue for suspected vulnerabilities.
