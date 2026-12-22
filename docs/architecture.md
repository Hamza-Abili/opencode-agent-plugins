# Architecture

The plugin is deliberately split into a host-agnostic core and two thin
adapters. The core owns every portable rule; adapters only translate those
rules into what each OpenCode line understands.

```text
src/
├── types.ts            shared model (manifest, skills, MCP entries, options)
├── fs.ts               realpath containment helpers, JSON reads, XDG paths
├── frontmatter.ts      SKILL.md frontmatter (flat subset + block scalars)
├── manifest.ts         plugin.json validation (1.0.0/1.1.0 rule table in code)
├── skills.ts           skills/ discovery and per-skill failure isolation
├── mcp.ts              mcp.json validation + mapping (containment, variables)
├── discovery.ts        bounded scanning, plugin loading, extension diagnostics
├── identity.ts         source identity, trust fingerprints, PLUGIN_DATA dirs
├── options.ts          v2 object options / v1 environment options
├── packages.ts         npm package resolution (project node_modules, cache)
├── marketplace/        catalog parse, managed store, install/update
├── legacy.ts           OpenCode v1 adapter (factory + skill symlink farm)
├── v2/                 OpenCode v2 adapter
│   ├── host.ts         structural host surfaces (probed, degradable)
│   ├── state.ts        server views, approvals/denials, trust, aliases
│   ├── format.ts       pure command output
│   ├── storage.ts      mcp-state v3 (approvals, denials, legacy) + scoped sources
│   ├── reload.ts       discovery reload and registry reconcile
│   ├── commands.ts     /ap command layer (the only install entry point)
│   ├── git.ts          argument-array git runner (no prompts, timeout, fallbacks)
│   └── app.ts          registration + application entry
├── index.ts            v2 plugin entry
└── v2.ts, marketplace.ts  compatibility barrels
```

## Invariants

1. **Core has no OpenCode imports.** Everything under the core modules is
   plain Node/Bun code with no host dependency, so it is unit-tested directly.
2. **Adapters probe, never assume.** A missing `ctx.skill` / `ctx.mcp` /
   `ctx.command` / `ctx.storage` surface degrades to a warning; setup never
   throws into the host.
3. **Containment is realpath-based and checked before reads.** `plugin.json`,
   `skills/`, `SKILL.md`, `mcp.json` must resolve inside the plugin root;
   `./` commands must be regular files inside it and are emitted as absolute
   resolved paths; `cwd` must exist (or is created under `PLUGIN_DATA`) and is emitted as a realpath.
4. **MCP servers are opt-in, and trust is bound to source + content.** The
   v2 transform always sets `disabled: true` unless an approval exists for
   the server's source identity (`<scope>:<realpath root>`) and server name
   *and* its fingerprint matches (manifest bytes, portable server config,
   referenced plugin-local files), or the session `enabledMcp` seed names it
   unambiguously. A disable wins. The plugin name is only a label: when two
   sources share a name, both get `<slug>@<source-id>::<server>` ids, and
   aliases that resolve to more than one server fail closed. The MCP
   transform reads the current server views on every replay (reload,
   install, update, uninstall) and re-checks the fingerprint; enabled
   servers register first. `PLUGIN_DATA` is per source and created only for
   enabled servers.
5. **User configuration wins.** Colliding skill ids and MCP names are skipped,
   never overwritten. The v1 adapter never edits `opencode.json`; the v2
   adapter registers through transforms only.
6. **Installs are explicit, atomic and provenance-bound.** Only `/ap install`
   and `/ap update` run git; the checked-out commit is verified; clones are
   validated with the full loader (manifest name = entry name), copied
   through staging, swapped with a backup under a store lock, and recorded
   with provenance. Updates fetch only from the recorded source. Crash
   leftovers are recovered or removed at startup — only inside a marked
   store, and only for processes that have exited.
7. **No runtime dependencies.** The published package imports only Node/Bun
   built-ins and host-resolved module specifiers.
8. **Scopes never leak.** Installed local/npm sources are stored with their
   scope and project; project sources load only inside that project. On v1,
   project plugin skills are farmed into the project's `.opencode/skills/`,
   user-level ones into the global directory; the farm state is per
   directory, written atomically under a lock.
9. **Client extensions are reported, never executed.** `ai.opencode/` is not
   loaded: a package that ships only those components gets one warning naming
   them, while a package that also contributes skills or MCP servers stays
   silent about the unloaded components. The namespace is contained like every
   other package path before it is listed, so a malformed path is still
   reported.

## Testing

- `bun test` — the full unit/regression suite over the core and both adapters,
  including a fake host that reproduces transform replay semantics.
- `bun run smoke` — live test against an installed OpenCode binary in an
  isolated HOME/XDG environment: verifies a real skill registration (with
  body-only content), a 1.1.0 package, and the MCP `disabled` status. Not
  part of CI (needs the binary).
- Tests run with `XDG_DATA_HOME` pointed at a temporary directory
  (`tests/setup.ts`, preloaded via `bunfig.toml`), so they never touch real
  plugin data. Git tests use local repositories only.
- `AGENT_PLUGINS_TRACE=/path` writes a JSONL trace of discovery and MCP
  registration for field debugging; it is inert when unset.
