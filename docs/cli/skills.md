---
doc-schema-version: 1
summary: "CLI reference for `openclaw skills` (search/install/update/verify/list/info/check/lint/library/workshop)"
read_when:
  - You want to see which skills are available and ready to run
  - You want to search ClawHub or install skills from ClawHub, Git, or local directories
  - You need to remove an installed ClawHub skill
  - You want to verify a ClawHub skill with ClawHub
  - You want to debug missing binaries/env/config for skills
title: "Skills CLI"
---

# `openclaw skills`

Find, install, update, verify, and inspect skills.

For how skills work, see [Skills](/tools/skills). For plugin packages, use
[`openclaw plugins`](/cli/plugins). To publish skills, use the
[ClawHub CLI](/clawhub/cli).

## Commands

```bash
openclaw skills search "calendar"
openclaw skills install @owner/<slug>
openclaw skills install git:owner/repo@main
openclaw skills install ./path/to/skill --as custom-name
openclaw skills update @owner/<slug>
openclaw skills update --all
openclaw skills verify @owner/<slug>
openclaw skills list --eligible
openclaw skills info <name>
openclaw skills check --agent <id>
openclaw skills lint
openclaw skills library --help
openclaw skills workshop list
```

| Command                        | Description                                                                |
| ------------------------------ | -------------------------------------------------------------------------- |
| `search [query...]`            | Search ClawHub. Without a query, show Trending skills.                     |
| `install <source>`             | Install a skill. See [Install skills](#install-skills).                    |
| `update <ref>`, `update --all` | Update one or all ClawHub skills. See [Update skills](#update-skills).     |
| `verify <ref>`                 | Show ClawHub's verification result. See [Verify a skill](#verify-a-skill). |
| `list`                         | List skills. This is the default action. `--eligible` shows ready skills.  |
| `info <name>`                  | Show one skill.                                                            |
| `check`                        | Report which skills are ready and visible to the agent.                    |
| `lint [directory]`             | Check file references and installed version claims.                        |
| `library`                      | Manage your [personal skill library](#personal-skill-library).             |
| `workshop`                     | Manage [learned skills](#skill-workshop).                                  |

Options shared by most commands:

| Flag           | Description                                                                            |
| -------------- | -------------------------------------------------------------------------------------- |
| `--agent <id>` | Use this agent. Default: the agent whose workspace you are in, then the default agent. |
| `--global`     | Use the shared skills directory (`install`, `update`, `verify`). Not with `--agent`.   |
| `--json`       | Machine-readable output.                                                               |
| `--limit <n>`  | Maximum results for `search`.                                                          |
| `--verbose`    | More detail for `list`.                                                                |

`list`, `info`, and `check` show the skills on the selected Gateway. With a remote
Gateway, `--agent` names an agent on that Gateway (default: its default agent), and connection errors are
reported instead of showing local skills.

## Install skills

By default, skills are installed into the agent's workspace `skills/` directory.

Pass `--json` before or after `install` for `ok`, `slug`, `targetDir`, and `version`
(ClawHub) or `source` (Git or local). Failures return `{ ok: false, error }` and exit 1.
JSON mode writes audit notices to stderr, skips interactive prompts, keeps blocked
verdicts terminal, and follows the non-interactive install-policy warning rules.

| Source                            | What it installs                                                                                   |
| --------------------------------- | -------------------------------------------------------------------------------------------------- |
| `@owner/<slug>`                   | A ClawHub skill.                                                                                   |
| `skills-sh:<owner>/<repo>/<slug>` | An external listing that ClawHub resolves to a GitHub commit. Shown as **Not scanned by ClawHub**. |
| `git:owner/repo[@ref]`            | A Git repository. Branch names may contain slashes.                                                |
| `./path/to/skill`                 | A local directory. Run `install .` from inside the skill directory.                                |

| Flag                                   | Description                                                           |
| -------------------------------------- | --------------------------------------------------------------------- |
| `--version <version>`                  | ClawHub version. Not for `skills-sh:`, Git, or local sources.         |
| `--as <slug>`                          | Install name for a Git or local skill. Default: `name` in `SKILL.md`. |
| `--force`                              | Overwrite an existing workspace skill with the same slug.             |
| `--force-install`                      | Install a GitHub-backed ClawHub skill before its scan completes.      |
| `--acknowledge-install-policy-warning` | Approve install-policy warnings without a prompt. Review them first.  |

Git and local skills need a `SKILL.md` with a description at the source root, no
larger than `skills.limits.maxSkillFileBytes`. The source must not contain the
destination `skills/` directory; if `SKILL.md` is at your workspace root, move the
skill into its own folder first. npm packages and zip files are not supported.

`--as` sets the name you use in chat, slash commands, and agent allowlists. Skills
installed with `--as` by an older version keep the name from their `SKILL.md`, even when
you reinstall them, unless the skill already uses the `--as` name. If another skill in the same directory has that name, rerun the
install with `--as <slug> --force` to separate them, then add the new name to any agent
allowlist that needs it. To rename one that has no conflict, remove its directory and
install it again.

### Install policy warnings

When `security.installPolicy` returns `warn`, an interactive terminal shows the
findings and asks you to type the skill name. Without a terminal, the command
stops; review the findings, then rerun with `--acknowledge-install-policy-warning`.

`--force` and the acknowledgement never override a `block` result. Automatic
installs cannot acknowledge a warning: run the CLI command yourself, or change the
policy to return `allow`.

## Update skills

`update` works only on skills installed from ClawHub.

```bash
openclaw skills update @owner/<slug>
openclaw skills update --all --global
```

Pass `--json` before or after `update` to get `{ ok, results }` without prompts.
When `--all` finds no tracked skills, `results` is empty. A single untracked skill
produces a failed entry, a local-change refusal includes `code: "force_required"`
with a `--force` recovery `hint`, and an interrupted batch reports
`{ ok: false, interrupted: true, results }` while keeping the signal exit code.
Command-level errors return `{ ok: false, error }`.

It stops when installed files have local changes. `--force` replaces the skill
and discards those changes, and `--all --force` does so for every skill. Skills
installed before file digests were recorded need one forced update.

`--force-install` and `--acknowledge-install-policy-warning` work as for install.

## Verify a skill

`verify` prints ClawHub's `clawhub.skill.verify.v1` JSON. It reads the stored scan
and does not start a new one. The command exits non-zero when ClawHub returns
`ok: false` or `decision: "fail"`.

```bash
openclaw skills verify @owner/<slug>
openclaw skills verify @owner/<slug> --card
```

| Flag                  | Description                                       |
| --------------------- | ------------------------------------------------- |
| `--version <version>` | Check this version instead of the installed one.  |
| `--tag <tag>`         | Check the version behind this tag.                |
| `--card`              | Print the Skill Card as Markdown instead of JSON. |

Useful fields:

- `openclaw.verifiedSourceUrl`: the source at an exact commit, when ClawHub
  resolved it.
- `security.scannerReports.aig` and `security.scannerReports.skillspector`: full
  scanner reports, or `null` when not retained.

Your ClawHub sign-in is sent only to the configured registry. A skill installed
from another registry is checked there anonymously.

## Check readiness

`check` answers three separate questions:

- **Inventory:** did OpenClaw find the skill?
- **Readiness:** are its declared requirements met on the Gateway or node?
- **Visibility:** can the selected agent see it, after allowlists and invocation
  settings?

If a skill is listed under **Missing requirements**, install or configure what it
names before you expect the agent to use it.

## Check an agent's skill references

`openclaw skills lint` finds links in skills that point to missing files. Run it on
the host that holds the skills:

```bash
openclaw skills lint --agent <id>
openclaw skills lint ./project --json
```

Each finding gives the skill file, line number, and missing target. Findings
return exit code 1. A directory argument also checks that directory's skills. Lint
changes nothing.

Lint checks relative Markdown links, `{baseDir}/`, `./`, and `../` paths, starting
in the skill's folder. End a folder link with `/`, as in `[examples](assets/)`. It
skips code blocks, external URLs, and anchor-only links. A bare path without `./`
is usually not checked.
For a raw `.md` path ending in a heading slug, such as `./guide.md#setup`, lint
looks for the literal filename first, then checks `./guide.md`. Other raw paths
with `#`, such as `./guide#v2.md`, are checked as written.

The Control UI Skills page shows **Missing files** for the same problems, and
**Fix in chat** opens an unsent repair request.

After an upgrade, run lint on the Gateway host. If a skill says
“installed OpenClaw” or “running OpenClaw” followed by a release number
that differs from the local CLI, lint points to the first mismatch in that
skill. Check the instruction against the running Gateway before editing it.
This advisory skips fenced examples, appears in JSON as `versionHints` when
present, and leaves the exit code unchanged.

## Release trust

OpenClaw checks trust before it downloads a community ClawHub skill:

- Malicious or blocked releases are refused.
- Releases flagged for review print a link to the ClawHub audit, then continue.
- GitHub-backed skills with an unfinished scan need `--force-install`.
- Official ClawHub publishers and bundled skills skip this check.

## Remove a ClawHub skill

Use the standalone ClawHub CLI. It asks for confirmation before deleting the skill
directory:

```bash
npm i -g clawhub
clawhub --workdir /path/to/agent-workspace uninstall @owner/my-skill
```

For a skill installed with `--global`, use the OpenClaw state directory
(`~/.openclaw`, or `$OPENCLAW_STATE_DIR` if set):

```bash
clawhub --workdir ~/.openclaw uninstall @owner/my-skill
```

Use the installed owner-qualified name or bare slug, not a `skills-sh:` reference.
The removal takes effect on the next agent turn. If the
[skills watcher](/tools/skills#snapshots-and-refresh) is disabled, start a new
session.

## Personal skill library

`openclaw skills library` manages your own skills on the selected Gateway. It
requires an authenticated Gateway profile. On a single-user Gateway, the Control UI
and CLI share one owner. See
[personal library ownership and revisions](/tools/skills#personal-skills-on-a-shared-gateway).

```bash
openclaw skills library list --scope mine --json
openclaw skills library create ./my-skill --slug my-skill
openclaw skills library read <skill-id> --json
openclaw skills library update <skill-id> ./SKILL.md --expected-revision <revision-hash>
openclaw skills library import ./my-skill.zip --slug my-skill
openclaw skills library import @owner/<slug> --clawhub --slug my-skill
```

| Command                                           | Arguments                                                                                 |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `list`                                            | `--session <key>` shows selected revisions and skills you can attach.                     |
| `read <skill-id>`                                 | With `--session <key>`, also needs `--revision <hash>`.                                   |
| `create <directory>`                              | Directory must contain `SKILL.md`. The new skill is private.                              |
| `update <skill-id> <path>`                        | `--expected-revision <hash>`. `--delete-file <path>` removes a file; repeatable.          |
| `import <source>`                                 | ZIP file, directory, or ClawHub ref with `--clawhub` and optional `--version`.            |
| `share`, `unshare`, `enable`, `disable`, `remove` | `<skill-id> --expected-revision <hash>`.                                                  |
| `transfer`                                        | `<skill-id> --expected-revision <hash>`. Moving to team ownership needs an administrator. |
| `rollback`                                        | `<skill-id> --expected-revision <hash> --revision <retained-hash>`.                       |
| `attach`                                          | `--session <key> --skill-id <id>`, optional `--revision <hash>`.                          |
| `detach`                                          | `--session <key> --skill-id <id>`.                                                        |
| `refresh`                                         | `--session <key>`, optional `--skill-id <id>`. Without it, refreshes all selected skills. |

- Updating with a single `SKILL.md` keeps the supporting files. Updating with a
  directory replaces the whole skill.
- `--expected-revision` is the revision you last read. On a conflict, read the
  newer version first; there is no forced overwrite.
- Changes apply to new sessions. Use `attach` or `refresh` for an existing session.
- Sharing lets teammates use a skill, not edit it. Removing a skill keeps it in
  sessions that already selected it.

## Skill Workshop

`openclaw skills workshop` manages the skills an agent has learned. Agents change
these skills themselves, and the previous version is always saved first. See
[Skill Workshop](/tools/skill-workshop).

```bash
openclaw skills workshop list
openclaw skills workshop changes --limit 20
openclaw skills workshop show release-notes --file references/checklist.md
openclaw skills workshop archive release-notes --reason "Superseded by deploy-notes"
openclaw skills workshop restore release-notes --version <version-id>
```

| Command                                        | Description                                                                                                                      |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `list`                                         | Lists live learned skills with usage counts, plus archived skills and waiting drafts. Shows the autonomous mode and skills root. |
| `changes [--limit <n>]`                        | Shows recent changes, newest first: who made them (`agent`, `review`, `curator`, `user`), the action, and the saved version id.  |
| `show <name> [--file <path>] [--version <id>]` | Prints `SKILL.md` or one support file, from the live skill or a saved version.                                                   |
| `archive <name> [--reason <text>]`             | Hides the skill from its agent. The skill stays restorable, and the command prints an Undo command.                              |
| `restore <name> [--version <id>]`              | Restores the newest saved version, or the named one. The current live copy is saved first, so restore is undoable.               |

Every Workshop command accepts `--agent <id>` and `--json`.

## Related

- [CLI reference](/cli)
- [Skills](/tools/skills)
- [Creating skills](/tools/skills#create-a-skill)
- [Skills config](/tools/skills-config)
