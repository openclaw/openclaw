---
summary: "Enable the bundled `oc-path` plugin for the `openclaw path` CLI and `oc://` workspace-file addresses"
read_when:
  - You want to inspect or edit a single leaf inside a workspace file from the terminal
  - You are scripting against workspace state and need a stable, kind-agnostic addressing scheme
  - You are deciding whether to enable the optional `oc-path` plugin on a self-hosted Gateway
title: "OC Path plugin"
---

The bundled `oc-path` plugin adds the [`openclaw path`](/cli/path) CLI for the
`oc://` workspace-file addressing scheme. It is off until you enable it.

`oc://` addresses point at a single leaf (or a wildcard set of leaves) inside
a workspace file. The plugin understands four file kinds:

- **markdown** (`.md`): frontmatter, sections, items, fields
- **jsonc** (`.jsonc`, `.json`): comments and formatting preserved
- **jsonl** (`.jsonl`, `.ndjson`): line-oriented records
- **yaml** (`.yaml`, `.yml`, `.lobster`): map, sequence, and scalar nodes

See the [CLI reference](/cli/path) for the grammar, flags, and examples per
file kind.

## Why enable it

Enable `oc-path` to read or change one value in a workspace file without
writing a parser for each format:

- **Local automation**: shell scripts resolve or update one workspace value
  with `openclaw path … --json`.
- **Agent-visible edits**: an agent shows a dry-run diff for one leaf before
  writing.
- **Editor integrations**: an editor maps `oc://AGENTS.md/tools/gh` to the
  exact markdown node and line number.
- **Diagnostics**: `emit` round-trips a file through the parser, so you can
  check that it stays byte-stable before relying on automated edits.

```bash
# Is the GitHub plugin enabled in this config?
openclaw path resolve 'oc://config.jsonc/plugins/github/enabled' --json

# Which tool-call names appear in this session log?
openclaw path find 'oc://session.jsonl/[event=tool_call]/name' --json

# What bytes would this tiny config edit write?
openclaw path set 'oc://config.jsonc/plugins/github/enabled' 'true' --dry-run
```

## Where it runs

The plugin runs inside the `openclaw` CLI on the host where you invoke the
command. It does not need a running Gateway and opens no network sockets.

## Enable

```bash
openclaw plugins enable oc-path
```

`openclaw path` works immediately on the same host. A running Gateway applies
enablement automatically; see
[Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

Disable with:

```bash
openclaw plugins disable oc-path
```

<a id="dependencies" />
<a id="what-it-provides" />

## Relationship to other plugins

- **`memory-*`**: write memory through the memory plugins, not `oc-path`.
- **Config recovery**: `path` does not know about last-known-good config
  restore. If you edit a tracked config file through `path`, OpenClaw may
  promote or recover it, the same as after any other direct write.

## Safety

A leaf that contains `__OPENCLAW_REDACTED__`, including a new JSON/JSONC key
supplied with `+key`, is refused at write time with `OC_EMIT_SENTINEL`. The CLI
prints that marker as `[REDACTED]` in human and JSON output.

## Related

- [`openclaw path` CLI reference](/cli/path)
- [Manage plugins](/plugins/manage-plugins)
- [Building plugins](/plugins/building-plugins)
