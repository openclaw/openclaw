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

Inspect local skills, search ClawHub, install skills from ClawHub/Git/local
directories, verify ClawHub skills, and update ClawHub-tracked installs.

Use [`openclaw plugins`](/cli/plugins) for plugin packages. The standalone
[ClawHub CLI](/clawhub/cli) handles [publishing](/clawhub/publishing), registry
maintenance, and [removing ClawHub skills](/cli/skills#remove-a-clawhub-skill).

Related:

- Skills system: [Skills](/tools/skills)
- Skill authoring: [Creating skills](/tools/skills#create-a-skill)
- Skill Workshop: [Skill Workshop](/tools/skill-workshop)
- Skills config: [Skills config](/tools/skills-config)

## Commands

```bash
openclaw skills search "calendar"
openclaw skills search --limit 20 --json
openclaw skills install @owner/<slug>
openclaw skills install @owner/<slug> --version <version>
openclaw skills install skills-sh:<owner>/<repo>/<slug>
openclaw skills install git:owner/repo
openclaw skills install git:owner/repo@main
openclaw skills install ./path/to/skill --as custom-name
openclaw skills install @owner/<slug> --force
openclaw skills install @owner/<slug> --force-install
openclaw skills install @owner/<slug> --acknowledge-install-policy-warning
openclaw skills install @owner/<slug> --agent <id>
openclaw skills install @owner/<slug> --global
openclaw skills update @owner/<slug>
openclaw skills update @owner/<slug> --force
openclaw skills update @owner/<slug> --force-install
openclaw skills update @owner/<slug> --acknowledge-install-policy-warning
openclaw skills update @owner/<slug> --global
openclaw skills update --all
openclaw skills update --all --agent <id>
openclaw skills update --all --global
openclaw skills verify @owner/<slug>
openclaw skills verify @owner/<slug> --json
openclaw skills verify @owner/<slug> --version <version>
openclaw skills verify @owner/<slug> --tag <tag>
openclaw skills verify @owner/<slug> --card
openclaw skills verify @owner/<slug> --global
openclaw skills list
openclaw skills list --eligible
openclaw skills list --json
openclaw skills list --verbose
openclaw skills list --agent <id>
openclaw skills info <name>
openclaw skills info <name> --json
openclaw skills info <name> --agent <id>
openclaw skills check
openclaw skills check --agent <id>
openclaw skills check --json
openclaw skills lint
openclaw skills workshop list
openclaw skills workshop changes --limit 20
openclaw skills workshop show <name>
openclaw skills workshop archive <name> --reason "Superseded"
openclaw skills workshop restore <name>
```

Read-only browsing (`skills`, `skills list`, `skills check`, and `skills info`)
remains available with unrelated invalid configuration so you can inspect skills
while repairing it. These commands do not repair or rewrite the configuration;
installation and other mutations still require valid configuration.

`search`, `update`, and `verify` use ClawHub directly. `install @owner/<slug>`
installs a native ClawHub skill. `install skills-sh:<owner>/<repo>/<slug>` asks
ClawHub to resolve an external listing to its exact synchronized GitHub commit;
OpenClaw does not download from skills.sh. These entries are shown as
**Not scanned by ClawHub**, and that trust state is preserved through updates
and verification. Claimed or ClawHub-scanned skills use `@owner/<slug>`.
`install git:owner/repo[@ref]` clones an unmanaged Git skill, and `install
./path` copies a local skill directory. If the path is a directory symlink, the
installer copies the target directory rather than installing the link. Use
`openclaw skills install .` from the skill directory, or `openclaw skills install ..`
from a child directory. The source folder must not contain the destination
`skills/` directory. If your `SKILL.md` is at the workspace root, put the skill
in its own folder and install from there.
Both Git and local installs fail before copying when the root `SKILL.md` is not
loadable under the same content rules: frontmatter with a description, within
`skills.limits.maxSkillFileBytes`. A hardlinked source file
is copied as a new file, so that link does not fail the check. By default, `install`,
`update`, and `verify` target the active workspace `skills/` directory; with
`--global`, they target the shared managed skills directory. `list`/`info`/`check`
and bare `openclaw skills` request the selected Gateway's authoritative skill
inventory. With a remote Gateway, omit `--agent` to use the Gateway's default
agent. Use `--agent <id>` to select another agent configured on that Gateway;
it does not need to be configured on the client.
A configured remote Gateway or an explicit `OPENCLAW_GATEWAY_URL`
never falls back to client-local skills: missing URLs, connection failures, and
authentication errors remain visible. Only an implicitly selected local Gateway
can fall back to local inventory when it is unavailable. Workspace-backed
commands resolve the target workspace from `--agent <id>`, then the current
working directory when it is inside a configured agent workspace, then the
default agent.

Search results add `v` only to numeric version labels, preserving existing prefixes
and build names. JSON output keeps the registry's original version values.

An unreadable or malformed saved ClawHub sign-in configuration is reported as a
warning. Requests can continue anonymously; fix that configuration or sign in again.

The saved ClawHub sign-in is sent only to the configured registry origin. `update`
and `verify` still contact the registry recorded for an installed skill. Requests
to another registry are anonymous unless you explicitly configure that registry
for the operation or supply a credential bound to it.

The skills table renders horizontal tabs as single spaces so descriptions
stay aligned with the neighboring columns.
Pass `--json` before or after `update` to get `{ ok, results }` without prompts.
When `--all` finds no tracked skills, `results` is empty. A single untracked skill
produces a failed entry, a local-change refusal includes `code: "force_required"`
with a `--force` recovery `hint`, and an interrupted batch reports
`{ ok: false, interrupted: true, results }` while keeping the signal exit code.
Command-level errors return `{ ok: false, error }`.

Pass `--json` before or after `install` for `ok`, `slug`, `targetDir`, and `version`
(ClawHub) or `source` (Git or local). Failures return `{ ok: false, error }` and exit 1.
JSON mode writes audit notices to stderr, skips interactive prompts, keeps blocked
verdicts terminal, and follows the non-interactive install-policy warning rules.

JSON output preserves tabs and line endings in descriptions and paths as escaped
characters.

Human-readable `list`, `info`, and `check` output neutralizes terminal control
sequences in installed skill metadata before styling.

`info` resolves an exact skill name before a metadata key. Key, case-insensitive,
and separator-normalized matches must identify one skill; ambiguous selectors
fail instead of choosing discovery order.

`check` separates **inventory**, **readiness**, and **visibility**:

- **Inventory** means OpenClaw found the skill in a configured root or bundled
  source and can report its status.
- **Readiness** means the skill's declared prerequisites are satisfied for the
  selected Gateway or node, so it is eligible to run.
- **Visibility** means an eligible skill is exposed to the selected agent's
  prompt, picker, or command surface after agent filters and invocation flags
  are applied.

`check` reports missing prerequisites independently of agent exclusion: a skill
excluded by the agent allowlist can also appear under **Missing requirements**.
Disabled skills and skills blocked by the bundled allowlist keep their separate
readiness categories. Treat a listed skill with missing requirements as present
in inventory but not currently eligible or visible to the agent; install or
configure the reported prerequisite before expecting the model to use it
successfully.

Workshop commands preserve the same target boundary. They never read or mutate
client-local state after an explicitly selected Gateway fails; intentional
offline behavior remains available only for an implicitly selected local
Gateway.

Git and local directory installs expect `SKILL.md` at the source root. The
install slug comes from `SKILL.md` frontmatter `name` when it is valid, then
the source directory or repository name; use `--as <slug>` to override it.
`--version` is ClawHub-only. Skill installs do not support npm package specs
or zip/archive paths, and `openclaw skills update` updates ClawHub-tracked
installs only. When an update reinstalls the same version, the CLI reports
`Reinstalled` and requests an immediate rescan from the local Gateway, even
with `skills.load.watch` disabled.

`--as` sets the name you use in chat, slash commands, and agent allowlists. Skills
installed with `--as` by an older version keep the name from their `SKILL.md`, even when
you reinstall them, unless the skill already uses the `--as` name. If another skill in the same directory has that name, rerun the
install with `--as <slug> --force` to separate them, then add the new name to any agent
allowlist that needs it. To rename one that has no conflict, remove its directory and
install it again.

Gateway-backed skill dependency installs triggered from onboarding or Skills
settings use the separate `skills.install` request path instead.

When `security.installPolicy` returns `warn` in an interactive terminal,
OpenClaw prints the reason and findings, then asks `type: '<skill>' to install
anyway` (or `update anyway`). If the fully rendered review exceeds 4,000
characters, OpenClaw stops before prompting; reduce or coalesce the
policy output first. A matching answer evaluates the staged skill
again before continuing. Declined and non-interactive direct CLI commands stop
before commit; after review, `--acknowledge-install-policy-warning` is the
explicit noninteractive approval for every warning in that command invocation.
Every approved warning is re-evaluated before continuing. Automatic and managed
skill installs cannot use that flag themselves. Use an equivalent direct CLI
command when one exists; otherwise, change `security.installPolicy` to return
`allow` for the reviewed request, then retry the managed flow. Neither `--force`
nor the acknowledgement overrides `block` or a policy failure.

Notes:

Press Ctrl-C to cancel a pending search or Trending request without printing results afterward.
The same cancellation applies to pending `verify` and `verify --card` reads.

| Flag/behavior                    | Description                                                                                                                                                                                                                                                                                                                       |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search [query...]`              | Optional query; omit it to browse the ClawHub Trending skills feed.                                                                                                                                                                                                                                                               |
| `search --limit <n>`             | Caps returned results.                                                                                                                                                                                                                                                                                                            |
| `install git:owner/repo[@ref]`   | Installs a Git skill. Branch refs may contain slashes, such as `git:owner/repo@feature/foo`.                                                                                                                                                                                                                                      |
| `install ./path/to/skill`        | Installs a local directory whose root contains `SKILL.md`.                                                                                                                                                                                                                                                                        |
| `install --as <slug>`            | Overrides the inferred slug for Git and local directory installs.                                                                                                                                                                                                                                                                 |
| `install --version <version>`    | Applies to native ClawHub skill refs, not `skills-sh:` refs; the mirrored reference already identifies the exact synchronized commit.                                                                                                                                                                                             |
| `install --force`                | Overwrites an existing workspace skill folder for the same slug.                                                                                                                                                                                                                                                                  |
| `update --force`                 | Replaces a tracked skill even when its installed files no longer match recorded install digests. Without it, updates preserve local changes. Pre-digest installs require one forced update before later updates can be verified. Force those skills individually; `--all --force` also replaces skills with detected local edits. |
| `install/update --force-install` | Installs a pending GitHub-backed ClawHub skill before ClawHub's scan completes.                                                                                                                                                                                                                                                   |
| `--global`                       | Targets the shared managed skills directory; cannot combine with `--agent <id>`.                                                                                                                                                                                                                                                  |
| `--agent <id>`                   | Targets one configured agent workspace; overrides current working directory inference.                                                                                                                                                                                                                                            |
| `update @owner/<slug>`           | Updates a single tracked skill. Add `--global` to target the shared managed skills directory instead of the workspace.                                                                                                                                                                                                            |
| `update --all`                   | Updates tracked ClawHub installs in the selected workspace, or the shared managed skills directory with `--global`.                                                                                                                                                                                                               |
| `verify @owner/<slug>`           | Prints ClawHub's `clawhub.skill.verify.v1` JSON envelope by default. `--json` is accepted as the explicit machine-output spelling. Bare slugs are accepted for compatibility when the skill is already installed or unambiguous; owner-qualified refs avoid publisher ambiguity.                                                  |
| `verify` provenance              | When ClawHub returns server-resolved source provenance, verify JSON also includes a commit-pinned `openclaw.verifiedSourceUrl`. Unavailable or self-declared source URLs stay only in the raw provenance envelope and are not promoted.                                                                                           |
| `verify` version selector        | `verify` uses `.clawhub/origin.json` for installed ClawHub skills, so it verifies the installed version against the registry it came from. `--version` and `--tag` override the version selector but keep that installed registry when origin metadata exists.                                                                    |
| `verify --card`                  | Prints the generated Skill Card Markdown instead of JSON. Exits non-zero when ClawHub returns `ok: false` or `decision: "fail"`.                                                                                                                                                                                                  |
| Skill Card fingerprint           | Installed ClawHub bundles can include a generated `skill-card.md`. OpenClaw treats verification as a ClawHub server decision and does not reject an installed skill just because that generated card changes the bundle fingerprint.                                                                                              |
| `check --agent <id>`             | Checks the selected agent's workspace and reports which ready skills are actually visible to that agent's prompt or command surface.                                                                                                                                                                                              |
| `workshop --agent <id>`          | Accepted before or after a Workshop leaf command, for example `workshop --agent <id> list` or `workshop list --agent <id>`. If both are provided, the leaf value wins.                                                                                                                                                            |
| `list`                           | Default action when no subcommand is provided.                                                                                                                                                                                                                                                                                    |
| `list`/`info`/`check` output     | Rendered output goes to stdout. With `--json`, the machine-readable payload stays on stdout for pipes and scripts.                                                                                                                                                                                                                |

On servers supporting full scanner reports, verification JSON includes `security.scannerReports.aig` (the full upstream SARIF report)
and `security.scannerReports.skillspector` (the full upstream JSON report) when ClawHub
has retained them. Nested scanner fields pass through unchanged, including
coverage and incomplete-analysis details. A report is `null` when unavailable,
including older scans whose full output was not retained; summaries are not
substituted. Older servers may omit `security.scannerReports` entirely. `verify`
reads the stored scan and does not start another scan. Verification responses
can be up to 64 MiB; larger responses fail explicitly without printing partial
reports. Other ClawHub JSON requests retain their 16 MiB limit.

## Check an agent's skill references

Run `openclaw skills lint --agent <id>` on the host that holds the agent's
skills. With no `--agent`, the command uses the workspace agent or configured
default. It inspects the local file-backed catalog, including Workshop,
managed, bundled, plugin, personal, extra and workspace skills, using the
agent's eligibility rules and source precedence. A directory argument adds that
execution workspace's skills and source files. Discovery works outside Git.

Each finding includes the skill file, its authored line number and the missing
target. Use `--json` for the skill name and machine-readable report. Findings
produce exit code 1. Lint reads local files without refreshing the Gateway,
publishing plugin links or changing the skills.

The Control UI runs the same check when it loads Skills: a skill that points to
files that don't exist shows **Missing files** instead of **Ready**, the
Installed shelf counts them, and Settings > Skills can filter for them. Run the
command to list every missing file. The skill page shows the first missing file,
its line and how many more are missing. On your own workspace skills, if you can
start a chat and send messages, **Fix in chat** opens a separate chat for the
selected agent with an unsent repair request. Your other drafts stay intact.

Relative Markdown links, `{baseDir}/`, `./` and `../` paths start in the
folder advertised by the loader. For a symlinked skill, `../review/SKILL.md`
can name a sibling beside the installed link or beside its physical target.
To link to a folder, end the Markdown destination with `/`, as in `[examples](assets/)`.
Image links still need a file. Markdown links ignore URL fragments; a `#` in a literal path is part of the filename.
A named reference such as “`review`’s `scripts/check.sh`” uses that catalog skill's folder.
Bare paths without `./`, such as `referencez/gone.md`, are not checked unless
they name a known source tree or skill resource directory, or explicitly name the owning skill.
Unanchored source paths such as
`src/gateway/server.ts` can also refer to the skill's checkout, the selected project, or the
OpenClaw installation. A path marked `(repo checkout)` uses those source roots too.
Fenced examples, external URLs and anchor-only links
are skipped.

## Release trust

Community ClawHub skill installs and updates check trust before downloading.
Versioned community archive releases use exact-release trust metadata.
Resolver-backed GitHub skills rely on ClawHub's install resolver to enforce
scan and force-install policy before it returns a pinned commit; use
`--force-install` to install a pending GitHub-backed skill before that scan
completes. Malicious or blocked community releases are refused. Review
outcomes print the exact ClawHub audit overview and details link, then continue.
Official ClawHub skill publishers and bundled OpenClaw skill sources bypass
this release-trust check.

## Remove a ClawHub skill

Use the standalone ClawHub CLI to remove a ClawHub-tracked skill. If the CLI
is not installed, install it explicitly first:

```bash
npm i -g clawhub
clawhub uninstall @owner/my-skill
```

The CLI asks for confirmation before deleting the skill directory and its
`.clawhub/lock.json` entry. Use the installed skill's owner-qualified name or
bare slug, not its original `skills-sh:` reference.

Select the same root where the skill was installed: the agent workspace for an
agent-specific skill, or the OpenClaw state directory for a shared skill
installed with `--global`:

```bash
clawhub --workdir /path/to/agent-workspace uninstall @owner/my-skill
clawhub --workdir ~/.openclaw uninstall @owner/my-skill
```

If `OPENCLAW_STATE_DIR` is set, use that configured state directory for shared
skills instead:

```bash
clawhub --workdir "$OPENCLAW_STATE_DIR" uninstall @owner/my-skill
```

The default [skills watcher](/tools/skills#snapshots-and-refresh) picks up the
removal on the next agent turn. If watching is disabled, start a new session.

## Personal skill library

`openclaw skills library` manages the identified caller's skills on the selected
Gateway. It uses the same owner-aware service as the Control UI and agent
workflow; it never writes the library database or revision directories on the
CLI host.

```bash
openclaw skills library --help
```

Human-readable library metadata neutralizes terminal control sequences and displays
embedded tabs and line breaks as visible escapes. JSON retains the original values.
`library read` prints the requested skill and supporting-file contents verbatim.

List your library:

```bash
openclaw skills library list --scope mine --json
```

Create a private skill from a directory containing `SKILL.md`:

```bash
openclaw skills library create ./my-skill --slug my-skill
```

Read its stable ID and current revision before editing:

```bash
openclaw skills library read <skill-id> --json
```

Update only the instructions while preserving supporting files:

```bash
openclaw skills library update <skill-id> ./SKILL.md --expected-revision <revision-hash>
```

A directory input replaces the complete bundle. A single `SKILL.md` input
preserves the current supporting files; repeat `--delete-file <relative-path>`
to remove files explicitly. Updates compare the revision that was read; a
conflict requires reviewing the newer content, not a force overwrite.
Supporting files are part of the revision, including binary assets and
executable flags.

Import a ZIP privately:

```bash
openclaw skills library import ./my-skill.zip --slug my-skill
```

Local bundle directories are also accepted, including directory names ending in
`.zip`. Directory imports include `SKILL.md` and supporting files.

Import a ClawHub skill without publishing your library:

```bash
openclaw skills library import @owner/<slug> --clawhub --slug my-skill
```

`--version <version>` selects a ClawHub version and requires `--clawhub`.
`share`, `unshare`, `transfer`, `enable`, `disable`, `remove`, and `rollback`
take `<skill-id> --expected-revision <hash>`. Rollback also requires
`--revision <retained-hash>`.

Attach an exact revision to an existing session:

```bash
openclaw skills library attach --session <session-key> --skill-id <skill-id> --revision <revision-hash>
```

`detach` takes the same session and skill ID. Refresh one selected skill:

```bash
openclaw skills library refresh --session <session-key> --skill-id <skill-id>
```

Omitting `--skill-id` refreshes all selected skills and requires current library
access to each one. It never replaces the selection with the current caller's
library. An explicitly empty `--skill-id` or `--revision` is rejected instead of
being treated as omitted. Each operation reports its effect on the next turn.

Use `list --session <session-key>` to inspect selected revisions and the skills
you can attach, without changing the session. `read --session <session-key>`
also requires `--revision <hash>` and reads only that exact selected revision;
it does not expose other private revisions or grant permission to edit them.

Personal operations require an authenticated Gateway profile. On a single-user
Gateway, the Control UI and authenticated CLI token or password connections use
the same durable owner profile, even when the CLI connection is omitted from
presence. This is a shared owner, not a separate personal sign-in for each client.
An explicitly selected remote Gateway never falls back to a client-local personal
library.

Sharing makes a skill available to teammates but does not grant edit access.
Transfer to team ownership requires administrator authority. Saving affects
new sessions by default; attach or refresh a selection explicitly for an
existing session. Removal preserves already selected revisions. See
[personal library ownership and revisions](/tools/skills#personal-skills-on-a-shared-gateway).

## Skill Workshop

`openclaw skills workshop` inspects and manages the learned (Workshop) skills
of the selected agent. Agents create and update these skills themselves; every
change applies immediately and saves the previous version first. See
[Skill Workshop](/tools/skill-workshop).

Ordinary `skills list` and `skills info` include all valid direct skills in Skill
Workshop’s own, unshared folder without a count cutoff. Grouped skills and other
plugins’ per-agent folders keep their existing discovery limits, including folders
shared with a disabled installed plugin. Per-file validation and eligibility
requirements still apply. Deep security audit also includes these direct Workshop
skills.

```bash
openclaw skills workshop list
openclaw skills workshop changes --limit 20
openclaw skills workshop show release-notes
openclaw skills workshop show release-notes --file references/checklist.md
openclaw skills workshop show release-notes --version <version-id>
openclaw skills workshop archive release-notes --reason "Superseded by deploy-notes"
openclaw skills workshop restore release-notes
openclaw skills workshop restore release-notes --version <version-id>
```

| Command                                        | Description                                                                                                                      |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `list`                                         | Lists live learned skills with usage counts, plus archived skills and waiting drafts. Shows the autonomous mode and skills root. |
| `changes [--limit <n>]`                        | Shows recent changes, newest first: who made them (`agent`, `review`, `curator`, `user`), the action, and the saved version id.  |
| `show <name> [--file <path>] [--version <id>]` | Prints `SKILL.md` or one support file, from the live skill or a saved version.                                                   |
| `archive <name> [--reason <text>]`             | Hides the skill from its agent. The skill stays restorable.                                                                      |
| `restore <name> [--version <id>]`              | Restores the newest saved version, or the named one. The current live copy is saved first, so restore is undoable.               |

Every Workshop command accepts `--agent <id>` and `--json`. With a remote Gateway,
omit `--agent` to use that Gateway’s default agent. Pass `--agent <id>` to select
another agent on the Gateway; it does not need to exist on the client.

`archive` and `restore` act as `user` in the change feed. When an archive returns a saved version,
its printed Undo command includes `--agent <id>` and `--version <id>`. It restores that snapshot
even if your current directory selects another agent or the skill has newer
versions. If the snapshot has expired, the command reports an error. Running
`restore` without `--version` still selects the newest saved version.

The human-readable `workshop list` root path neutralizes terminal controls and
shows embedded line breaks and tabs as visible escapes. `--json` retains the
original path, and the directory used on disk is unchanged.

## Related

- [CLI reference](/cli)
- [Skills](/tools/skills)
