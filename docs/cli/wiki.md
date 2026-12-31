---
summary: "CLI reference for `openclaw wiki` (memory-wiki vault status, search, compile, lint, apply, bridge, ChatGPT import, and Obsidian helpers)"
read_when:
  - You want to use the memory-wiki CLI
  - You are documenting or changing `openclaw wiki`
title: "Wiki"
---

# `openclaw wiki`

Inspect and maintain the `memory-wiki` vault. Enable the bundled plugin first:

```bash
openclaw plugins enable memory-wiki
```

See the [Memory Wiki plugin](/plugins/memory-wiki) for concepts and configuration.

## Common commands

```bash
openclaw wiki status
openclaw wiki doctor
openclaw wiki init
openclaw wiki ingest ./notes/alpha.md
openclaw wiki compile
openclaw wiki lint
openclaw wiki search "alpha"
openclaw wiki get entity.alpha --from 1 --lines 80
```

- Use `wiki search` and `wiki get` when you need to know which page a fact came
  from. For broad recall, use `openclaw memory search`.
- Use `wiki apply` instead of editing generated sections by hand.
- Run `wiki lint` after larger changes, and before you trust contradictory or
  low-confidence content.

## Agent selection

When `plugins.entries.memory-wiki.config.vault.scope` is `agent`, each agent has its
own vault. Choose one with `--agent <id>`; the default is the default agent:

```bash
openclaw wiki status --agent support
openclaw wiki ingest ./campaign-notes.md --agent marketing
```

With a `global` scope, the option only matters for `search` and `get` when
`bridge.ownership` is `owner` or the search reads shared memory; other commands
ignore it. Gateway clients must pass `agentId` on `wiki.*` requests when several
agents have their own vaults.

Use an agent ID from `openclaw agents list`. ASCII case and surrounding spaces may
differ, but an ID that only matches after other characters are changed, such as
`Ops中文`, is refused instead of selecting another agent.

## Commands

### `wiki status`

Show the vault mode, scope, agent, and health, and whether the Obsidian CLI is
available. In bridge mode, `status` and `doctor` ask the running Gateway.

### `wiki doctor`

Report problems and how to fix them. Exits non-zero when unhealthy. Typical issues:

- bridge mode without public memory artifacts
- invalid or missing vault layout
- missing Obsidian CLI when Obsidian mode expects it

### `wiki init`

Create the vault layout and starter pages.

### `wiki ingest <path>`

Import a local Markdown or text file as a source page, then recompile the vault.
URLs and binary files are not supported.

| Flag              | Default            | Description                                                               |
| ----------------- | ------------------ | ------------------------------------------------------------------------- |
| `--title <title>` | from the file name | Source title. Not with `--batch`.                                         |
| `--batch <file>`  | none               | Ingest every file listed in `<file>` and compile once. Not with `<path>`. |
| `--json`          | `false`            | Print JSON.                                                               |

If a file is rejected as not valid UTF-8, save it as UTF-8 and retry. Ingest waits up
to five minutes when the vault is busy.

Each line of a `--batch` list is a path, optionally followed by a tab and a title. The
path is used as written, and relative paths resolve against the current directory.
Blank lines and lines starting with `#` are skipped. The list must be a regular UTF-8
file. A page is named after its title, lowercased, with spaces and punctuation
collapsed to hyphens. Two listed files whose titles give the same name, such as
`Week 1` and `week-1`, or `a/notes.md` and `b/notes.md` without titles, write the
same page: give them titles that differ in letters or digits.

```bash
openclaw wiki ingest --batch ./chapters.tsv
```

Files are saved in list order. The batch stops at the first file that fails, or before
`sources/` would hold more than the 20,000 entries that `wiki compile` reads. Files
saved before that stay saved and are compiled. If the compile fails, the command says
so and names the `wiki compile` command to run. A batch that stops or cannot compile
exits non-zero, and with `--json` it lists each write under `results`, so a page two
files share appears twice. A batch
that has held the vault for 30 seconds releases it between two files, so that other
writers can take a turn. Ctrl+C stops the batch: the files already written stay, and
`openclaw wiki compile` indexes them.

### `wiki okf import <path>`

Import an unpacked Open Knowledge Format (OKF) bundle as pages under `concepts/`,
then recompile the vault.

```bash
openclaw wiki okf import ./bundles/ga4
openclaw wiki search "BigQuery Table" --mode source-evidence --json
```

Each concept file needs a non-empty `type` field. `index.md` and `log.md` are not
imported. A damaged concept file is skipped with a warning; an unreadable root
`index.md` stops the import. After any warning, outdated pages are not removed. Fix
the file and import again.

### `wiki compile`

Rebuild indexes, related blocks, and the compiled digest. With
`render.createDashboards`, it also refreshes report pages. Run it after bulk
changes.

### `wiki lint`

Check the vault and write a report covering:

- broken links, missing or duplicate IDs, and invalid frontmatter
- missing sources
- contradictions and open questions
- low-confidence or stale pages and claims

### `wiki search <query>`

```bash
openclaw wiki search "bgroux" --mode find-person
openclaw wiki search "who knows Teams rollout?" --mode route-question
openclaw wiki search "strong route Teams" --mode raw-claim --json
```

| `--mode`          | Searches                                       |
| ----------------- | ---------------------------------------------- |
| `auto`            | Default                                        |
| `find-person`     | Names, aliases, handles, IDs, and person pages |
| `route-question`  | Who to ask, and relationships                  |
| `source-evidence` | Source pages and evidence fields               |
| `raw-claim`       | Claim text                                     |

`search.backend` (`shared` or `local`) and `search.corpus` (`wiki`, `memory`, or
`all`) also affect results. When a result matches a claim, JSON includes
`matchedClaimId`, `matchedClaimStatus`, `matchedClaimConfidence`, `evidenceKinds`,
and `evidenceSourceIds`.

An unavailable native shared-memory provider is reported on stderr. Any local
matches remain in the normal output or JSON array. Use `--corpus wiki` for local
results only. A thrown search error still exits non-zero; with `--json`, it uses
the CLI's normal JSON error object instead of a results array.

### `wiki get <lookup>`

Read a page by ID or relative path. `--from <line>` and `--lines <n>` select a part.

```bash
openclaw wiki get entity.alpha
openclaw wiki get syntheses/alpha-summary.md --from 1 --lines 80
```

### `wiki apply`

Change a page without breaking its generated sections:

```bash
openclaw wiki apply synthesis "Alpha Summary" \
  --body "Short synthesis body" \
  --source-id source.alpha

openclaw wiki apply metadata entity.alpha \
  --source-id source.alpha \
  --status review \
  --question "Still active?"
```

`apply synthesis <title>` creates or refreshes a summary page.
`apply metadata <lookup>` updates an existing page.

| Flag                                           | Description                                                                 |
| ---------------------------------------------- | --------------------------------------------------------------------------- |
| `--source-id`, `--contradiction`, `--question` | Repeatable lists.                                                           |
| `--confidence <n>`                             | 0 to 1.                                                                     |
| `--status <status>`                            | New synthesis pages default to `active`. Omit it to keep the current value. |
| `--body <text>`, `--body-file <path>`          | Synthesis text. The file must be non-empty UTF-8 text.                      |
| `--clear-confidence`                           | Remove the stored confidence (`apply metadata` only).                       |

<Warning>
With `apply metadata`, each list you pass replaces the whole stored list. Read the
page first and repeat the flag for every value you want to keep.
</Warning>

To empty a list, use the `wiki_apply` agent tool with an empty array.

### `wiki bridge import`

In `bridge` mode, import the memory artifacts that the active memory plugin
publishes. With `ingest.autoCompile`, the vault is recompiled afterwards.

### `wiki unsafe-local import`

In `unsafe-local` mode, import from the paths in `unsafeLocal.paths`. Experimental,
and for the same machine only.

### `wiki chatgpt import`

Import a ChatGPT export as draft source pages:

```bash
openclaw wiki chatgpt import --export ./chatgpt-export --dry-run
openclaw wiki chatgpt import --export ./chatgpt-export
```

| Flag              | Default    | Description                                                   |
| ----------------- | ---------- | ------------------------------------------------------------- |
| `--export <path>` | (required) | ChatGPT export directory or `conversations.json` path.        |
| `--dry-run`       | `false`    | Preview created/updated/skipped counts without writing pages. |

The summary prints an import run ID. Keep it for a rollback.

Importing again keeps your handwritten Notes. If a page's Notes marker is missing,
that page is not changed; restore the marker and retry. If the export is not valid,
download a fresh one from ChatGPT.

### `wiki chatgpt rollback <run-id>`

Undo an import run. Pages it created are removed and pages it overwrote are
restored. Pages you changed since then are moved to
`.openclaw-wiki/import-runs/<run-id>/recovered/`. If a rollback is interrupted, run
it again.

### `wiki obsidian ...`

```bash
openclaw wiki obsidian status
openclaw wiki obsidian search "alpha"
openclaw wiki obsidian open syntheses/alpha-summary.md
openclaw wiki obsidian command workspace:quick-switcher
openclaw wiki obsidian daily
```

These need the official `obsidian` CLI on `PATH` when `obsidian.useOfficialCli` is
enabled. That setting cannot be used with `vault.scope: "agent"`.

## Related

- [CLI reference](/cli)
- [Memory wiki](/plugins/memory-wiki)
- [Memory overview](/concepts/memory)
- [CLI: memory](/cli/memory)
