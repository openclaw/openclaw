---
summary: "CLI reference for `openclaw path` (inspect and edit workspace files via the `oc://` addressing scheme)"
read_when:
  - You want to read or write a leaf inside a workspace file from the terminal
  - You're scripting against workspace state and want a stable, kind-agnostic addressing scheme
  - You're debugging a `oc://` path (validate the syntax, see what it resolves to)
title: "Path"
---

# `openclaw path`

Read or change one value inside a Markdown, JSON, JSONC, JSONL, or YAML file. You name the value with
an `oc://` address, and the rest of the file keeps its comments and formatting.

Use it in scripts and hooks for small edits. For whole files or config migrations, use the command that
owns the file.

The bundled [`oc-path` plugin](/plugins/oc-path) provides this command. Enable it first:

```bash
openclaw plugins enable oc-path
```

## Quick start

```bash
# Read a value
openclaw path resolve 'oc://config.jsonc/plugins/github/enabled'

# Preview a change, then apply it
openclaw path set 'oc://config.jsonc/plugins/github/enabled' 'true' --dry-run --diff
openclaw path set 'oc://config.jsonc/plugins/github/enabled' 'true'

# Find every match in a log
openclaw path find 'oc://session.jsonl/[event=tool_call]/name'
```

## Subcommands

| Subcommand              | Purpose                                                                    |
| ----------------------- | -------------------------------------------------------------------------- |
| `resolve <oc-path>`     | Print the one match at the path. Rejects wildcards.                        |
| `find <pattern>`        | List matches. File names cannot contain wildcards.                         |
| `set <oc-path> <value>` | Write one value, or insert a new one. Rejects wildcards.                   |
| `validate <oc-path>`    | Check the syntax and show the parts of the path. Does not read files.      |
| `emit <file>`           | Parse a file and print it back. The output should match the input exactly. |

## Global flags

| Flag            | Applies to                       | Purpose                                                         |
| --------------- | -------------------------------- | --------------------------------------------------------------- |
| `--cwd <dir>`   | `resolve`, `find`, `set`, `emit` | Directory for relative file names (default: current directory). |
| `--file <path>` | `resolve`, `find`, `set`, `emit` | Use this file instead of the one named in the path.             |
| `--json`        | all                              | JSON output (default when stdout is not a terminal).            |
| `--human`       | all                              | Human output (default when stdout is a terminal).               |
| `--value-json`  | `set`                            | Parse `<value>` as JSON. For JSON, JSONC, and JSONL only.       |
| `--dry-run`     | `set`                            | Print the result without writing.                               |
| `--diff`        | `set` (requires `--dry-run`)     | Print a unified diff instead of the full file.                  |

JSON from `resolve` has `resolved`, `ocPath`, and `match`. JSON from `find` has `count` and a
`matches` list of `path` and `match`. Each `match` has a `line` and a `kind`: `root`, `node`, `leaf`,
or `insertion-point`. A `leaf` also has `valueText` and `leafType` (`string`, `number`, `boolean`, or
`null`).

## `oc://` syntax

```text
oc://FILE/SECTION/ITEM/FIELD?session=SCOPE
```

Each part needs the one before it. Dots inside a part go deeper, so `agents.defaults.models` and
`agents/defaults/models` both work in JSON files.

| Syntax                                                  | Meaning                                                                                                                    |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `"a/b.c"`                                               | A literal key or file name that contains `/`, `.`, or special characters. Escape with `\"` and `\\`. `""` is an empty key. |
| `*`, `**`                                               | One segment, or any number of segments. `find` only.                                                                       |
| `{a,b,c}`                                               | Any of these.                                                                                                              |
| `[k=v]`, `[k!=v]`, `[k<v]`, `[k<=v]`, `[k>v]`, `[k>=v]` | Entries whose field matches. `<` and `>` compare numbers.                                                                  |
| `$first`, `$last`                                       | First or last entry.                                                                                                       |
| `#N`                                                    | The Nth match in the document.                                                                                             |
| `+`, `+key`, `+nnn`                                     | Append, insert a key, or insert at an index. `set` only.                                                                   |
| `?session=cron-daily`                                   | Session scope.                                                                                                             |

`?`, `&`, and `%` must be quoted, except inside predicates and unions. Control characters are rejected.

Limits: 4096 bytes per path, 64 dotted segments per part, 256 levels of nesting, and 16 MiB per file
(`OC_JSONC_INPUT_TOO_LARGE` or `OC_PATH_INPUT_TOO_LARGE`).

## Addressing by file kind

| Kind       | Extensions                  | How to address a value                                                                  |
| ---------- | --------------------------- | --------------------------------------------------------------------------------------- |
| Markdown   | `.md`                       | H2 section by slug, then bullet item by slug or `#N`. Frontmatter: `[frontmatter]/key`. |
| JSON/JSONC | `.json`, `.jsonc`           | Object keys and array indexes.                                                          |
| JSONL      | `.jsonl`, `.ndjson`         | Line (`L1`, `$last`, or a predicate), then keys inside that line.                       |
| YAML       | `.yaml`, `.yml`, `.lobster` | Map keys and sequence indexes.                                                          |

<a id="recipes-by-file-kind" />

### Markdown

```text
---
name: drafter
tier: core
---
## Tools
- gh: GitHub CLI
- send_email: enabled
```

```bash
$ openclaw path resolve 'oc://x.md/[frontmatter]/tier' --human
leaf @ L3: "core" (string)

$ openclaw path resolve 'oc://x.md/tools/gh/gh' --human
leaf @ L6: "GitHub CLI" (string)
```

Use slugs (`客服`, `send_email` → `send-email`) and literal field names.
`find` skips matches without an address that fits in 4096 bytes.

### JSONC

```bash
# Quote keys that contain / or .
openclaw path resolve 'oc://config.jsonc/agents.defaults.models/"anthropic/claude-opus-4-7"/alias'

# Search with a predicate
openclaw path find 'oc://config.jsonc/plugins/[enabled=true]/id'

# Replace a value with an object
openclaw path set 'oc://openclaw.json/gateway/auth/token' '{"source":"file","provider":"secrets","id":"/test"}' --value-json --dry-run

# Insert an object key or an array entry
openclaw path set 'oc://config.jsonc/plugins/+github' '{"enabled":true}' --dry-run
openclaw path set 'oc://config.jsonc/items/+1' '{"id":"new","enabled":true}' --dry-run
```

If a key appears twice, the last one is used. You cannot insert under a duplicated parent: merge the
duplicates first.

### JSONL

```bash
$ openclaw path find 'oc://session.jsonl/[event=action]/userId' --human
1 match for oc://session.jsonl/[event=action]/userId:
  oc://session.jsonl/L2/userId  →  leaf @ L2: "u1" (string)

# Append a record
$ openclaw path set 'oc://session.jsonl/+' '{"event":"checkpoint","ok":true}'
```

### YAML

```bash
openclaw path resolve 'oc://workflow.yaml/steps/0/id'
openclaw path set 'oc://workflow.yaml/steps/$last/id' 'classify-renamed' --dry-run
```

Reads follow aliases to their anchors. Writing through an alias is refused. Merge keys (`<<`) are not
expanded.

## Mutation contract

`set` writes one target and leaves the rest of the file unchanged, including comments and line endings.
A rejected write changes nothing. Use `--dry-run` first when the result matters.

For JSON, JSONC, and JSONL, `set` rejects a number if rounding it to an integer would change its value.
If the field accepts a string, quote the digits in JSON. To replace a numeric field, use
`openclaw path set 'oc://scores.json/id' '"9007199254740993"' --value-json`.
If the field requires a number, use an editor that preserves the exact digits.

| Kind       | Changing a value                                                                                                                                                       | Inserting                                                                                                            |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Markdown   | Always writes a string. Works for frontmatter values and `- key: value` items, not whole sections. Items cannot be blank.                                              | Sections, items, and frontmatter keys. Keys use ASCII letters, digits, `_`, and `-`, and start with a letter or `_`. |
| JSON/JSONC | Keeps the existing type (string, number, boolean, or null). Use `--value-json` to change the type.                                                                     | `<value>` must be JSON.                                                                                              |
| JSONL      | As JSON. Replacing a whole line needs JSON.                                                                                                                            | Appends `<value>` as a JSON record.                                                                                  |
| YAML       | Keeps the existing type. If the new value cannot replace the old one in place, the whole file is re-rendered. A file with syntax errors is refused with `parse-error`. | Map and sequence entries.                                                                                            |

`set` refuses any value that contains `__OPENCLAW_REDACTED__`, so masked output cannot overwrite a real
secret.

## Exit codes

| Code | Meaning                                                                                                                                              |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Success. `resolve` and `find` found at least one match.                                                                                              |
| `1`  | No match, an invalid path in `validate`, a missing argument, or a refused write.                                                                     |
| `2`  | Path or file parse error, a pattern where none is allowed, invalid options, or a file I/O error (`OC_PATH_FILE_UNREADABLE`, `OC_PATH_WRITE_FAILED`). |

`find` reports a wildcard in the file name as `OC_PATH_FILE_WILDCARD_UNSUPPORTED`. Quote a literal `?`,
for example `oc://"report?.jsonc"/items/*`.

<a id="output-mode" />

With JSON output, an error prints one object on stdout with `ok: false` and an `error` that contains
`type: "cli_error"`, `code`, and `message`.

## Related

- [CLI reference](/cli)
- [OC Path plugin](/plugins/oc-path)
