# Changelog

## 1.4.0 — source-bound trust, Agent Plugins 1.1.0, live MCP reload

Security (MCP trust and update provenance):

- **Approvals are bound to the plugin's source and content, not its name.**
  `/ap enable` stores the source identity (scope `project`/`user`/`installed`
  + canonical root) and a fingerprint (exact `plugin.json`, server
  configuration, `./` command and plugin-local file arguments). Before, a
  project plugin that declared the same `name` as a trusted global plugin
  inherited its enabled state and its `PLUGIN_DATA` directory. Now such a
  lookalike gets its own id (`<name>@<source-id>::<server>`), starts
  disabled, gets its own data directory, is reported in `/ap status`, and
  cannot displace an enabled server by name.
- **A changed server needs re-approval.** When the fingerprint changes
  (`git pull`, package bump, `/ap update`, edited files) the server is
  registered disabled and `/ap status` shows "CHANGED since approval".
- **`/ap update` uses the recorded install source only.** A catalog (for
  example a project `marketplace.json`) can no longer redirect an installed
  plugin to another repository, and the recorded source is never rewritten.
  A catalog that now lists a different source is reported.
- Git installs require the manifest name to equal the entry name, accept only
  full 40/64-hex `sha` pins, refuse a `ref` that names both a branch and a
  different tag, and verify the checked-out commit. Git runs without
  prompts, without hooks, with a hard timeout, and the commit is parsed
  strictly from stdout (a warning can no longer be recorded as the commit).
- Startup cleanup only runs in a store carrying this plugin's marker (stores
  from older versions are recognised by `.provenance/`), takes a store lock,
  and only removes its own leftovers from processes that have exited.
  `installRoot` must be absolute (`~/` expands).
- Installed local/npm sources are stored with their scope: an entry from a
  project catalog is loaded only inside that project (before, it was loaded
  in every project).
- Uninstalling a managed plugin forgets approvals for its store path.
- Lock files (install store, v1 state) take over a stale lock under a
  short-lived takeover guard and re-check it there, so two processes can no
  longer both hold the lock after a crash. Locks carry a per-process token,
  so a lock left by an earlier process with the same pid (reboot, container)
  is stale; the install-store lock is also taken over after 30 minutes, and
  the "another install/update is running" message names the lock file.
- A failing install-store cleanup at startup is logged and no longer stops
  the plugin from loading.

Migration from 1.3.x:

- Name-only approvals are bound **once**, on the first 1.4 start, and only
  when the name resolves to exactly one server, is not shared by another
  source, and the plugin is not project-scoped. Everything else is shown as
  needing re-approval and never binds later (a same-named plugin that appears
  afterwards stays disabled); uninstalling a plugin also forgets its pending
  names. Existing disables apply to every matching server.
- An existing `data/<name>` directory is handed over only to the source whose
  approval was carried over by that migration. Every other source, including
  an explicitly enabled different plugin with the same name, gets
  `data/<name>@<source-id>`. v1 opt-in snippets now print the per-source
  path too (blocks you already pasted are unchanged).
- Unscoped installed-source records load once they can be bound to their
  project. Storage moves to `mcp-state` version 3.
- **Git installs pinned to an abbreviated `sha` must be reinstalled**: such
  catalog entries are now rejected, and `/ap update` refuses a recorded
  short pin. Pin a full 40/64-hex commit, then `/ap uninstall` and
  `/ap install` again.
- `enabledMcp` and `installRoot` are configuration-level trust: `enabledMcp`
  enables by name without a fingerprint, and anything inside `installRoot`
  counts as installed (user) scope — except when a non-default store lies
  inside the current project, where its contents stay project-scoped (a
  project rooted at `$HOME`, or a store under the XDG data home, never
  demotes the store).

Spec and correctness:

- **Agent Plugins 1.1.0** is supported alongside 1.0.0 through a
  version-keyed rule table: `displayName`, `privacyPolicyUrl`,
  `termsOfServiceUrl`, per-server `extensions` (ignored; non-object skips the
  server), stricter 1.1.0 manifest `extensions`, and the §10.1 rule that
  `mcp.json` must target the same version as `plugin.json`. A hooks-only
  package is reported (hooks are not implemented).
- **`/ap reload`, `install`, `update` and `uninstall` refresh MCP servers.**
  The MCP transform used a startup snapshot, so new servers could not be
  enabled and edited ones stayed stale until restart.
- Skill content is now the body after the frontmatter, like native OpenCode
  skills. A UTF-8 BOM is accepted; `----` is no longer a frontmatter opener.
- Remote MCP URLs may carry a query string (allowed by the spec); loopback
  means `localhost` or any 127.0.0.0/8 / `::1` literal; header names/values
  are validated and case-insensitive duplicates rejected.
- Read caps: 1 MiB per JSON document, 256 KiB per `SKILL.md`.
- No `PLUGIN_DATA` (or `${PLUGIN_DATA}` cwd) directory is created for a
  disabled server.
- Project discovery and catalogs stop at the git root and `$HOME`; outside a
  git repository only the current directory is scanned, and `/` is never a
  project location.
- `/ap status` shows each plugin's source and each server's id, state and
  command line or URL; `/ap marketplace` shows the catalog file.

v1 adapter:

- Project plugin skills are linked into `<project>/.opencode/skills/`, never
  into the global skills directory (`AGENT_PLUGINS_V1_PROJECT_SKILLS=0`
  disables project farming). Links an older version farmed globally for
  project skills are removed. The state file is updated under a lock, so
  concurrent v1 sessions no longer remove each other's links; a `.opencode`
  that is a symlink is never farmed into.

Release and docs:

- The release workflow fails when `NPM_TOKEN` is missing (it used to pass
  without publishing) and publishes with npm provenance. CI pins Bun and
  runs with read-only permissions.
- README/SECURITY: corrected the TSC list, the upstream issue status
  (#40993 closed as not planned) and the install-pinning claims; documented
  the trust model and its residual limits.
- 254 tests (was 192), including real-git tests against local repositories;
  the test run isolates `XDG_DATA_HOME`.

Compatibility watchdog automation:

- `upstream-watch` now closes its own compatibility loop: it installs the
  exact new OpenCode version, runs `bun run compat` (CI plus live smoke),
  and opens a docs-only pull request that moves the `tested on X.Y.Z;` README
  anchor. The PR body carries the evidence and the manual compatibility
  checklist; merging it updates the anchor. Only a failed verification or
  publish opens an issue (one per version, retried daily).
  The anchor never moves backwards.

## 1.3.1 — packaging and discoverability only

- No runtime changes: `src/` and `index.ts` are identical to 1.3.0.
- Added `homepage` and search keywords (`agent-skills`, `marketplace`,
  `plugin-manager`) to `package.json`, and a short cross-link section for the
  other plugins by the same author.

## 1.3.0 — unloaded client extensions are reported

- A package that ships only `ai.opencode/` client extensions (JS entry,
  agents, commands, modes, hooks) now gets one warning naming the components,
  instead of loading nothing and saying nothing. Packages that also ship
  skills or MCP servers stay silent: they already contribute, and the warning
  would turn into a false alarm once core loads the namespace.
- The namespace is realpath-contained before it is listed, and only entry
  names are read: escaping, dangling and unreadable namespaces are reported
  without being listed.
- 192 tests (was 183).

## 1.2.0 — closing the two accepted limitations

- `cwd` no longer has a lexical fallback: plugin-root forms must exist and
  `${PLUGIN_DATA}` forms are created client-side, then both are contained and
  emitted as realpaths. A missing leaf is rejected instead of frozen.
- `enabledMcp` is now a session seed, not persisted state. Explicit decisions
  live in one versioned `mcp-state` value (`{version, enabled, disabled}`),
  so writes are atomic, removing an option disables a seeded server, and
  `/ap disable` wins over the seed across restarts. Legacy two-key storage is
  migrated once (option-derived entries removed); canonical ids take
  precedence over shadowing short names, and an ambiguous persisted disable
  disables every candidate rather than fail open.
- 183 tests; live smoke unchanged and re-run before release.


## 1.1.1 — packaging only

- `docs/` is contributor documentation: it stays in the repository but is no
  longer shipped in the npm tarball.
- The README architecture link is absolute, so it also works on npm.
- No code or behavior changes (173 tests unchanged).


## 1.1.0 — live-host hardening and module split

- Fixed a real-host schema rejection: remote MCP configs no longer include
  `headers: undefined`; the v2 host validates the object and threw
  `SchemaError(Expected object at ["headers"])`, silently skipping the server.
  Optional fields are now omitted when absent.
- MCP transforms are reconciled once at startup (`ctx.mcp.reload()`), because
  the host applies them lazily; registration is materialized before the first
  session.
- Added a live smoke test (`bun run smoke`) that runs the plugin against a real
  OpenCode binary in an isolated HOME/XDG environment and asserts a registered
  skill plus the trust-first `disabled` MCP status (verified on 2.2.5).
- Added opt-in JSONL tracing (`AGENT_PLUGINS_TRACE=/path`) for field debugging.
- Split the two monoliths into cohesive modules: `src/marketplace/`
  (types, parse, store, install) and `src/v2/` (host, state, format, storage,
  reload, commands, git, app); the old paths are compatibility barrels.
- Internal-only refactor: public behavior unchanged; 173 tests.


## 1.0.0 — full Agent Plugins client: discovery, trust-first MCP, marketplace, npm sources

- Agent Plugins 1.0.0 client for OpenCode v1 and v2, zero runtime dependencies.
- Auto-discovery from `~/.agents/plugins/**` (global, incl. XDG data dir) and
  `<project>/.agents/plugins/**` walked up to the git worktree root, with
  realpath deduplication and configurable extra directories.
- Spec-conformant loading with the canonical 1.0.0 failure boundaries
  (semantics implemented in code, nothing fetched at runtime): fatal manifest
  violations reject the plugin; unknown top-level fields and non-object
  `extensions` are non-fatal warnings; `mcp.json` must be a regular file
  inside the plugin root; invalid MCP entries skip that entry only; legacy
  `sse` is skipped with a warning.
- Containment for every package path (realpath after symlink resolution):
  `plugin.json`, `skills/`, each `SKILL.md`, `mcp.json`, `./` MCP commands
  (emitted as absolute paths so the spawn cwd cannot redirect execution) and
  `cwd` (root or `PLUGIN_DATA`). `../` and out-of-root absolute paths are
  rejected; `${PLUGIN_ROOT}`/`${PLUGIN_DATA}` never expand in `command` and
  are always set client-side last.
- Remote MCP URLs require https (http only on loopback), without embedded
  credentials, query or fragment.
- v2: skills through the native skill transform; MCP servers through the MCP
  transform with the host's real contract (`disabled: true`) until explicitly
  enabled; enabled state is
  keyed by a canonical `<plugin>::<server>` identity and persisted through
  plugin storage; collisions with user configuration are skipped, never
  overwritten; every transform is isolated so one failure cannot disable the
  rest.
- v2 commands: `/ap status`, `list`, `enable`, `disable`, `marketplace`,
  `install`, `update`, `uninstall`, `packages`, `reload`; ambiguous names are
  reported instead of guessed.
- Marketplace catalogs (`.agents/plugins/marketplace.json`, Codex-compatible)
  with per-entry failure isolation; `local`, `url`, `git-subdir` and `npm`
  sources. Installs run only on explicit command, accept https/ssh git URLs
  without credentials/query/fragment, validate the target as an Agent Plugin
  before completing, copy through a staging path (never a half-installed
  directory), pin the resolved commit and record provenance; `update` reports
  old → new commit; `uninstall` only removes directories inside the managed
  store.
- npm-shipped Agent Plugins: the `packages` option resolves bundled plugins
  from the project's `node_modules` (the missing `skills.paths` wiring for
  packages such as `@dodopayments/opencode-plugin`).
- v1 (`./legacy`): skills through a state-tracked symlink farm that only
  touches entries it created (dangling entries included), replaces its own
  link when a skill source changes and never adopts an untracked link;
  `AGENT_PLUGINS_PACKAGES` loads npm-shipped plugins; MCP servers surfaced as
  an explicit opt-in config block (duplicate names keep the first entry),
  gated by `AGENT_PLUGINS_MCP`; the adapter never edits user configuration.
- 170 tests: validation/discovery/mapping units, every containment escape
  (manifest, `skills/` directory, `SKILL.md`, `mcp.json`, `./` command with
  symlinked parents, cwd), marketplace parsing, install/update/uninstall
  lifecycles (including failed-fetch and provenance-failure rollback, and
  refusal of post-parse local escapes), npm resolution, registration
  isolation, the v1 skill farm (ownership, replacement, dangling links,
  read-only directories, kill switches across recorded directories) and both
  adapters.
