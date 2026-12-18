---
title: "Skills"
sidebarTitle: "Skills"
summary: "Skills teach your agent how to use tools. Learn how they load, how to write and publish a SKILL.md, and how gating, allowlists, and skill search work."
read_when:
  - Creating, adding, or modifying skills
  - Changing skill gating, allowlists, or load rules
  - Understanding skill precedence and snapshot behavior
---

Skills are markdown instruction files that teach the agent how and when to use
tools. Each skill is a directory with a `SKILL.md` file: YAML frontmatter plus
a markdown body. OpenClaw loads bundled skills plus local overrides, and
filters them at load time by environment, config, and binary presence.

<CardGroup cols={2}>
  <Card title="Create a skill" href="#create-a-skill" icon="hammer">
    Write, test, and publish a custom skill.
  </Card>
  <Card title="Skill Workshop" href="/tools/skill-workshop" icon="flask">
    Skills your agent learns on its own, with change history and undo.
  </Card>
  <Card title="Skills config" href="/tools/skills-config" icon="gear">
    Full `skills.*` config schema and agent allowlists.
  </Card>
  <Card title="ClawHub" href="/clawhub" icon="cloud">
    Browse and install community skills.
  </Card>
</CardGroup>

## Loading order

File-backed skills load from these sources, **highest precedence first**. When
the same skill name appears in multiple places, the highest source wins.
[Personal library skills](#personal-skills-on-a-shared-gateway) are selected by
identity and revision, not by scanning files.

| Priority    | Source                 | Path                                                 |
| ----------- | ---------------------- | ---------------------------------------------------- |
| 1 — highest | Workspace skills       | `<workspace>/skills`                                 |
| 2           | Project agent skills   | `<workspace>/.agents/skills`                         |
| 3           | Personal agent skills  | `~/.agents/skills` (default state only)              |
| 4           | Managed / local skills | `<state-dir>/skills`                                 |
| 5           | Workshop skills        | `<state-dir>/agents/<agentId>/agent/workshop-skills` |
| 6           | Bundled skills         | shipped with the install                             |
| 6           | Custodian skills       | shipped; configured Custodian agent only             |
| 7 — lowest  | Extra directories      | `skills.load.extraDirs` + plugin skills              |

When a session uses a different execution workspace, OpenClaw also loads that
workspace's `skills/` and `.agents/skills/` directories, after the entire agent
catalog. Within the execution workspace, `skills/` wins over `.agents/skills/`.
Sandboxed runs read materialized copies, not the original host paths.

Managed worktree sessions keep their recorded source workspace as the skill
source. Model-facing workspace-hosted entries use `workspace-skill://` read
locations, so an identical Gateway path cannot redirect the read to a node. The
configured agent workspace stays the primary skill source unless
you select the worktree as the agent's workspace. A selected nested workspace
does not walk up to its parent repository. Installing OpenClaw from a
repository does not make that repository's `.agents/skills/` a bundled source.

Discovery logs one summary per winning/losing root. Workspace or project skills
that override bundled skills, and managed-worktree skills that override project
checkout skills, log warnings; other collisions are informational. Worktree
provenance uses the configured `worktreeRoot` (the state directory's
`worktrees/` by default). Identical content stays silent.

Skill roots support grouped layouts. OpenClaw finds `SKILL.md` anywhere under a
configured root, up to 6 levels deep:

```text
<workspace>/skills/research/SKILL.md          ✓ found as "research"
<workspace>/skills/personal/research/SKILL.md ✓ also found as "research"
```

Traversal stops below a directory that contains `SKILL.md`. Invalid skill files
are reported and skipped; valid siblings still load. The folder path is for
organization only: the skill name and slash command come from the `name`
frontmatter field (or the directory name when `name` is missing). Agent
allowlists match on this `name`.

The [Custodian skill library](/tools/custodian-skills) shares the bundled tier
but is visible only to the configured system/Custodian agent.

<Note>
  Codex CLI's native `$CODEX_HOME/skills` directory is **not** an OpenClaw
  skill root. Use `openclaw migrate plan codex` to inventory those skills, then
  `openclaw migrate codex` to copy them into your OpenClaw workspace.
</Note>

## Node-hosted skills

A connected headless node can publish skills from its active OpenClaw skills
directory (`~/.openclaw/skills` by default; profile environment overrides
apply). They appear in the agent skill list while the node is connected. On a
name collision, the local or Gateway skill keeps its name and the node skill
gets a stable node-prefixed name. The node's directory name must match the
skill's `name` frontmatter field.

The skill's files and binaries live on the node, so run it with
`exec host=node node=<node-id>`. Restart the node host after changing its skill
files. See [Nodes](/nodes/mcp-and-skills#node-hosted-skills) for pairing and off-switches.

## Per-agent vs shared skills

In multi-agent setups, each agent has its own workspace. Use the path that
matches the visibility you want:

| Scope          | Path                                                 | Visible to                     |
| -------------- | ---------------------------------------------------- | ------------------------------ |
| Per-agent      | `<workspace>/skills`                                 | Only that agent                |
| Project-agent  | `<workspace>/.agents/skills`                         | Only that workspace's agent    |
| Personal-agent | `~/.agents/skills`                                   | Agents using the default state |
| Shared managed | `<state-dir>/skills`                                 | All agents using that state    |
| Workshop       | `<state-dir>/agents/<agentId>/agent/workshop-skills` | Only that agent                |
| Extra dirs     | `skills.load.extraDirs`                              | All agents using that config   |

Workshop skills stay with the agent that learned them. Publish a skill to the
managed library when several agents need it.

When `OPENCLAW_STATE_DIR` points somewhere other than `~/.openclaw`, home-scoped
roots such as `~/.agents/skills` are excluded. Workspace, project, bundled,
extra, and state-owned managed skills still load.

## Personal skills on a shared Gateway

On a shared Gateway, identified operators can keep a personal skill library
without permission to change workspace skills or Gateway configuration. Open
**Plugins → Skills → My skills** to create a skill, import a `SKILL.md` or ZIP
bundle, or add a skill from ClawHub. The editor keeps supporting scripts,
references, and assets with the instructions. **Undo** restores the last
removed file before you save.

You can also ask the agent to create or improve a personal skill. Its
`skill_library` tool uses the Gateway's library service and reports the
published revision. Ask explicitly to use the new revision in the current
session or to share it with the team.

The single-admin setup is unchanged: author in `<workspace>/skills`. A shared
token does not identify a person; library operations require an authenticated
[Gateway profile](/concepts/user-model). Linked and merged login identities
count as one profile. Extra channel identities for one operator do not make a
personal installation a team setup.

### Ownership and sharing

New managed skills belong to their creator. **Share with team** makes a skill
available to other operators without edit access. An administrator can
**transfer to team**, which changes management ownership but keeps the original
author. Sharing and transfer do not move files or change the skill's stable ID.

Invoke a managed skill through the skill picker, its generated command name,
or `/skill <slug>`. An exact command or skill name wins over an import slug; if
several visible skills share a slug, use the generated command name. Renaming a
library entry changes its alias and removing it drops the alias. Existing
sessions keep their selected revision and command name.

<Warning>
A shared Gateway remains [one trust domain](/start/multiplayer#one-trust-boundary).
Skills attached to a shared session are inputs to that session, not secret
storage. Library ownership does not grant tools, credentials, host install
rights, or isolation from the Gateway operator. Keep credentials out of skill
content.
</Warning>

### Revisions and session selection

Saving publishes an immutable revision of `SKILL.md` and every supporting file.
Editing only a helper script changes the revision; sharing, ownership changes,
ZIP timestamps, and archive entry order do not. Identical saves are no-ops. A
stale edit fails with a conflict.

A session keeps its selected skill IDs and revisions, also when another person
joins or takes ownership. New sessions get published changes; attach or
refresh a skill to use it on the next turn of an existing session. Rollback
selects a retained revision. Removing a skill from the library excludes it from
new selections only. Disabling a skill removes it from new-session defaults;
explicit attachment still works.

A new session selects up to 64 enabled library skills, personal skills first.
If the library exceeds that limit, the Skills page explains how to swap
selections. Enablement does not bypass agent allowlists, required binaries, or
OS restrictions.
The Control UI slash menu previews these defaults before the first message,
including when a project is selected. Existing chats show their pinned skills,
not the current viewer's new-session defaults.

| Limit                        | Value                                  |
| ---------------------------- | -------------------------------------- |
| Files per managed bundle     | 256                                    |
| Size per file / per bundle   | 1 MiB / 8 MiB                          |
| Delivered resources per turn | 8 MiB total                            |
| Unfinished ZIP uploads       | 16 per Gateway profile, 32 per Gateway |
| Upload expiry                | 1 hour after it begins                 |

When selected bundles exceed the delivery limit, supporting files are omitted
and a notice is added. A skill whose instructions do not fit gets an explicit
unavailability notice, never partial instructions. Gateway logs name each
reduced skill and its largest file. Finish or wait out existing uploads before
starting more.

The Gateway stores library records in `state/openclaw.sqlite` and bundles under
`skill-library/<skill-id>/revisions/<revision-hash>/` in its state directory.
Do not edit those directories. Use the editor, the
[Skills library CLI](/cli/skills#personal-skill-library), or the agent's
authoring tool. Do not commit runtime copies with a project.

<a id="agent-skill-allowlists" />

## Agent allowlists

Skill **location** (precedence) and skill **visibility** (which agent can use
it) are separate controls. `agents.defaults.skills` sets a shared baseline;
`agents.entries.*.skills` sets a per-agent list. See
[Skills config](/tools/skills-config#agent-allowlists-agents) for the schema and
an example.

- Omit `agents.defaults.skills` to leave all skills unrestricted by default.
- Omit `agents.entries.*.skills` to inherit `agents.defaults.skills`.
- Set `agents.entries.*.skills: []` to expose no skills for that agent.
- A non-empty `agents.entries.*.skills` list is the **final** set. It does not
  merge with defaults.
- The allowlist applies to prompt building, slash-command discovery, sandbox
  sync, and skill snapshots.
- It is not a shell authorization boundary. If the agent can use `exec`,
  constrain that shell with sandboxing, OS-user isolation, exec
  deny/allowlists, and per-resource credentials.

## Plugins and skills

Plugins ship skills by listing `skills` directories in `openclaw.plugin.json`
(paths relative to the plugin root). Plugin skills load when the plugin is
enabled. For example, the browser plugin ships a `browser-automation` skill.

Plugin skills share the `skills.load.extraDirs` precedence level, so any
same-named bundled, managed, agent, or workspace skill overrides them. When
plugins declare the same skill name, the first plugin root in discovery order
supplies it. Increasing `skills.limits.maxSkillsLoadedPerSource` can reveal
additional plugin skills. Gate a plugin skill with `metadata.openclaw.requires`
like any other skill.

For multi-account channel plugins, gate messaging skills on the channel subtree
(for example, `channels.discord`), not a root token field: credentials may live
under a named account. An eligible skill does not grant tool access; the plugin
still owns credentials, accounts, and authorization.

See [Plugins](/tools/plugin) and [Tools](/tools) for the full plugin system.

## Reference a skill in a prompt

Type `$` in the Control UI composer to search the current agent's skills.
Selecting a result inserts its stable command name, for example
`$release_notes`. Chat shows it as a highlighted display name and keeps the
original reference when sending, copying, or searching. A prompt can reference
more than one skill:

```text
Use $github and $release_notes to summarize this change for the release.
```

OpenClaw resolves `$` references from authorized senders on every channel and on
Gateway, CLI, and webhook agent turns. It matches the agent's eligible,
user-invocable skills and tells the model to read each referenced `SKILL.md`.
One message can reference up to eight distinct skills. Extra or
allowlist-hidden references return a visible error. Turning off a skill for one
chat removes it from that chat's picker and from `$skill-name` there.

A Skill Library import slug also works as `$<slug>` when it contains a
lowercase letter and uniquely matches an eligible skill; exact command and
skill names take precedence.

On channel messages, `/release_notes ...` is the standalone command form. It
can dispatch directly to a tool when the skill declares
`command-dispatch: tool`. Generic agent turns expand a leading skill command as model
instructions. Uppercase shell variables such as `$HOME`, `$PATH`, and `$EDITOR`
stay ordinary text; use `$home`, `$path`, or `$editor` to reference skills with
those names. Escape a reference as `\$name` to keep it literal.

In the New session composer, selecting a registered project adds its eligible
`skills/` and `.agents/skills/` entries to the `$` picker and slash commands,
with the same precedence and allowlist rules.

Skills with `disable-model-invocation: true` appear in the `$` picker and slash
suggestions but stay out of the model's prompt. Bundle prompt-template commands
are leading slash commands only.

## Create a skill

<Steps>
  <Step title="Create the skill directory">
    ```bash
    mkdir -p ~/.openclaw/workspace/skills/hello-world
    ```

    Subfolders such as `skills/personal/hello-world` are fine. The skill is
    still named `hello-world` and invoked as `/hello-world`.

  </Step>

  <Step title="Write SKILL.md">
    ````markdown
    ---
    name: hello-world
    description: A simple skill that prints a greeting.
    ---

    # Hello World

    When the user asks for a greeting, use the `exec` tool to run:

    ```bash
    echo "Hello from your custom skill!"
    ```
    ````

  </Step>

  <Step title="Verify the skill loaded">
    ```bash
    openclaw skills list
    ```

    The watcher picks up new `SKILL.md` files. If the watcher is disabled or
    you continue an existing session, start a new one with `/new` or run
    `openclaw gateway restart`.

  </Step>

  <Step title="Test it">
    ```bash
    openclaw agent --message "give me a greeting"
    ```

    Or ask in chat. Use `/skill hello-world` to invoke it by name.

  </Step>
</Steps>

To create a profile-owned skill instead, see
[Personal skills on a shared Gateway](#personal-skills-on-a-shared-gateway).
Agents also write their own skills through [Skill Workshop](#skill-workshop).

Best practices:

- Tell the model _what_ to do, not how to be an AI.
- If the skill uses `exec`, do not let untrusted input inject commands.
- Test with `openclaw agent --message "..."` before sharing.
- Check [clawhub.ai](https://clawhub.ai) before building from scratch.

<a id="skillmd-format" />

## SKILL.md format

OpenClaw follows the [AgentSkills](https://agentskills.io) spec. Frontmatter is
parsed as YAML first, then as single-line `key: value` pairs if YAML fails.
Nested `metadata` blocks, including multi-line YAML mappings, are flattened to
JSON and re-parsed as JSON5, so the block form under [Gating](#gating) works.

| Field                      | Required | Default | Description                                                                                                    |
| -------------------------- | -------- | ------- | -------------------------------------------------------------------------------------------------------------- |
| `name`                     | yes      | —       | Unique slug: lowercase letters, digits, hyphens. Match the directory name.                                     |
| `description`              | yes      | —       | One line, under 160 characters. Shown to the agent and in slash-command discovery.                             |
| `user-invocable`           | no       | `true`  | Expose the skill as a user slash command.                                                                      |
| `disable-model-invocation` | no       | `false` | Keep the skill out of the agent's normal prompt. Still a slash command when `user-invocable`.                  |
| `command-dispatch`         | no       | —       | `tool`: the slash command bypasses the model and calls a registered tool.                                      |
| `command-tool`             | no       | —       | Tool to invoke when `command-dispatch: tool` is set.                                                           |
| `command-arg-mode`         | no       | `raw`   | Tool dispatch forwards `{ command: "<raw args>", commandName: "<slash command>", skillName: "<skill name>" }`. |
| `homepage`                 | no       | —       | URL shown as "Website" in the macOS Skills UI. Also accepted as `metadata.openclaw.homepage`.                  |

Use `{baseDir}` in the body to reference files in the skill directory, for
example `{baseDir}/scripts/run.sh`.

The bundled skill-creator Python validator works without PyYAML. In that mode,
trailing comments on plain indented description lines are ignored; hashes
inside quoted or block-scalar content stay literal.

## Gating

OpenClaw filters skills at load time with `metadata.openclaw`, a JSON5 object in
the frontmatter. A skill without `metadata.openclaw` is always eligible unless
disabled.

- **Inventory:** OpenClaw discovered the skill in a root or bundled source.
- **Readiness:** the runtime satisfies its declared binaries, environment
  variables, config paths, OS, or node-hosted capabilities.
- **Visibility:** a ready skill is exposed to the selected agent after
  allowlists, invocation flags, and session snapshots.

Use [`openclaw skills check`](/cli/skills#commands) when a skill is installed
but missing for an agent, or when a required tool, credential, or host
capability is missing.

```markdown
---
name: image-lab
description: Generate or edit images via a provider-backed image workflow
metadata:
  {
    "openclaw":
      {
        "requires": { "bins": ["uv"], "env": ["GEMINI_API_KEY"], "config": ["browser.enabled"] },
        "primaryEnv": "GEMINI_API_KEY",
      },
  }
---
```

| Key                | Type                                            | Description                                                                                                              |
| ------------------ | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `always`           | boolean                                         | Include whenever `os` matches, bypassing `requires.bins`, `requires.anyBins`, `requires.env`, `requires.config`.         |
| `emoji`            | string                                          | Emoji shown in the macOS Skills UI.                                                                                      |
| `homepage`         | string                                          | URL shown as "Website" in the macOS Skills UI.                                                                           |
| `os`               | `("darwin" \| "macos" \| "linux" \| "win32")[]` | Hard platform filter on the local host or a connected remote runtime. `always` does not override it. `macos` = `darwin`. |
| `requires.bins`    | string[]                                        | Each binary must exist on `PATH`.                                                                                        |
| `requires.anyBins` | string[]                                        | At least one binary must exist on `PATH`.                                                                                |
| `requires.env`     | string[]                                        | Each env var must exist in the process or be provided via config.                                                        |
| `requires.config`  | string[]                                        | Each `openclaw.json` path must be truthy.                                                                                |
| `primaryEnv`       | string                                          | Env var name associated with `skills.entries.<name>.apiKey`.                                                             |
| `skillKey`         | string                                          | Key to use under `skills.entries` instead of the skill name.                                                             |
| `install`          | object[]                                        | Installer specs for the macOS Skills UI (brew / node / go / uv / download).                                              |

New sessions recheck binaries, including ones installed into a directory
already on `PATH`. Existing sessions keep their snapshot; see
[Snapshots and refresh](#snapshots-and-refresh).

<Note>
  OpenClaw does not read the pre-July 2026 `metadata.clawdbot` block. Rename it
  to `metadata.openclaw` in `SKILL.md`, keeping its requirements and installer
  fields. Until you do, its gates and installer hints are ignored.
</Note>

### Installer specs

Installer specs tell the macOS Skills UI how to install a dependency:

```markdown
---
name: gemini
description: Use Gemini CLI for coding assistance and Google search lookups.
metadata:
  {
    "openclaw":
      {
        "emoji": "♊️",
        "requires": { "bins": ["gemini"] },
        "install":
          [
            {
              "id": "brew",
              "kind": "brew",
              "formula": "gemini-cli",
              "bins": ["gemini"],
              "label": "Install Gemini CLI (brew)",
            },
          ],
      },
  }
---
```

- With several installers, the Gateway picks one in this order: Homebrew → uv
  → configured node manager → go → download. If all are `download`, OpenClaw
  lists each entry.
- Specs accept `os: ["darwin"|"macos"|"linux"|"win32"]`.
- Node installs use `skills.install.nodeManager` (default npm; npm / pnpm /
  yarn / bun). This affects skill installs only.
- **Homebrew:** OpenClaw does not install Homebrew or translate formulas. In
  Linux containers without `brew`, brew-only installers are hidden; use a
  custom image or install the dependency manually.
- **Go:** requires Go 1.21 or newer. If `go` is missing, OpenClaw installs it
  with Homebrew, or on Linux without Homebrew with `apt-get` (as root or with
  passwordless `sudo`) when `golang-go` meets the minimum. Binaries go to an
  OpenClaw-managed bin directory (Homebrew's `bin` on a fresh install, else
  `~/.local/bin`), not your `GOBIN`. Your `GOBIN`, `GOPATH`, and `GOTOOLCHAIN`
  are read but never overwritten.
- **Download:** `url` (required), `sha256` (optional 64-character hex digest,
  checked before install or extraction), `archive` (`tar.gz` | `tar.bz2` |
  `zip`), `extract` (default: auto when the recipe or URL identifies an
  archive), `stripComponents`, `targetDir` (default:
  `~/.openclaw/tools/<skillKey>`). Downloads are capped at 256 MiB. No system
  `tar` is needed. With `extract: true`, a valid `Content-Disposition` filename
  can identify an archive from an extensionless URL.
- **Sandboxes:** `requires.bins` is checked on the **host**. A sandboxed agent
  also needs the binary **inside the container**. Install it with
  `agents.defaults.sandbox.docker.setupCommand` or a custom image.
  `setupCommand` runs once after container creation and needs network egress,
  a writable root FS, and a root user.

## Config overrides

Enable, disable, and configure skills under `skills.entries` in
`~/.openclaw/openclaw.json`. `skills.entries.<key>.env` and `apiKey` are
added to the environment of commands and CLI backends the host agent run
starts; the Gateway's own `process.env` is not changed, and they have no
effect inside a sandbox. The `coding-agent` bundled skill is opt-in: set
`skills.entries.coding-agent.enabled: true`. See
[Skills config](/tools/skills-config#per-skill-entries-skills-entries) for every
key and [sandboxed env vars](/tools/skills-config#sandboxed-skills-and-env-vars)
for passing secrets into a sandbox.

Eligible skills are compiled into a compact XML block in the system prompt.
For the bundled `claude-cli` backend, sessions without library selections get
eligible skills as a temporary Claude Code plugin via `--plugin-dir`. Sessions
with library selections use OpenClaw's prompt catalog instead. Other CLI
backends use the prompt catalog only.

## Skill Workshop

[Skill Workshop](/tools/skill-workshop) lets an agent save and update its own
skills in `<state-dir>/agents/<agentId>/agent/workshop-skills`. Every change
applies immediately, is announced, and can be undone. Archive a learned skill
to hide it.

```bash
openclaw skills workshop list
openclaw skills workshop changes
openclaw skills workshop show hello-world
openclaw skills workshop archive hello-world --reason "Replaced by greeting"
openclaw skills workshop restore hello-world
```

See [`openclaw skills workshop`](/cli/skills#skill-workshop) for every option.

## Installing from ClawHub

[ClawHub](https://clawhub.ai) is the public skills registry. Use
`openclaw skills` to install and update, and the `clawhub` CLI to publish.

| Action                             | Command                                                |
| ---------------------------------- | ------------------------------------------------------ |
| Install a skill into the workspace | `openclaw skills install @owner/<slug>`                |
| Install an external skills.sh ref  | `openclaw skills install skills-sh:owner/repo/slug`    |
| Install from a Git repository      | `openclaw skills install git:owner/repo@ref`           |
| Install a local skill directory    | `openclaw skills install ./path/to/skill --as my-tool` |
| Install for all local agents       | `openclaw skills install @owner/<slug> --global`       |
| Update all workspace skills        | `openclaw skills update --all`                         |
| Update a shared managed skill      | `openclaw skills update @owner/<slug> --global`        |
| Update all shared managed skills   | `openclaw skills update --all --global`                |
| Verify a skill's trust envelope    | `openclaw skills verify @owner/<slug>`                 |
| Print the generated Skill Card     | `openclaw skills verify @owner/<slug> --card`          |
| Publish / sync via ClawHub CLI     | `clawhub sync --all`                                   |

- Installs go to the active workspace `skills/` directory. `--global` installs
  to `~/.openclaw/skills` for all local agents, subject to allowlists. Skill
  Workshop uses neither location.
- Git and local installs expect `SKILL.md` at the source root. The slug comes
  from the `name` frontmatter, then the directory or repository name. `--as
  <slug>` overrides it. `openclaw skills update` tracks ClawHub installs only;
  reinstall Git or local sources to refresh them.
- ClawHub tracking uses `.clawhub/lock.json` in the workspace and
  `.clawhub/origin.json` in each skill. The pre-July 2026 `.clawdhub`
  directory is not read: rename it to `.clawhub` before updating or verifying,
  and merge with any existing `.clawhub` metadata.
- `verify` checks the `clawhub.skill.verify.v1` trust envelope against the
  version in `.clawhub/origin.json` and exits non-zero on failed verification.
  Owner-qualified refs avoid publisher ambiguity. ClawHub pages show VirusTotal,
  ClawScan, and static-analysis results. Publishers recover false positives in
  the ClawHub dashboard or with `clawhub skill rescan @owner/<slug>`.
- Private archive installs: Gateway clients can stage a zip with
  `skills.upload.begin`, `skills.upload.chunk`, and `skills.upload.commit`,
  then call `skills.install({ source: "upload", ... })`. This requires
  `skills.install.allowUploadedArchives: true`.

<a id="publishing-to-clawhub" />

### Publish to ClawHub

An owner is a ClawHub publisher handle, such as `@alice` or `@your-org`. Members
with the `owner`, `admin`, or `publisher` role can publish for an organization.

<a id="ensure-your-skillmd-is-complete" />

Set `name`, `description`, any `metadata.openclaw` gating fields, and
optionally `homepage`. Then:

```bash
npm i -g clawhub
clawhub login
clawhub skill publish ./path/to/hello-world
```

Add `--version <version>` or `--owner <owner>` to override the inferred values.
See [ClawHub — Publishing](/clawhub/publishing) and [ClawHub CLI](/clawhub/cli)
for owner scoping and maintenance commands (`clawhub sync`,
`clawhub skill rename`, ...).

## Security

<Warning>
  Treat third-party skills as **untrusted code**. Read them before enabling.
  Prefer sandboxed runs for untrusted inputs and risky tools. See
  [Sandboxing](/gateway/sandboxing) and [Security](/gateway/security).
</Warning>

- **Path containment:** workspace, project-agent, and extra-dir skill roots
  must resolve inside the configured root unless
  `skills.load.allowSymlinkTargets` trusts the target. Skill Workshop rejects
  symlinks that resolve outside its directory. Managed `~/.openclaw/skills`
  and personal `~/.agents/skills` accept symlinked skill folders, but each
  `SKILL.md` must stay inside its skill directory. Optional `skill-card.md`
  files must be regular files in that directory, at most 256 KiB. See
  [Symlinked skill roots](/tools/skills-config#symlinked-skill-roots).
- **Install policy:** `security.installPolicy` runs a trusted local command
  before ClawHub, uploaded, Git, local, update, and dependency installs. The
  install is blocked when the command cannot return a valid decision. See
  [Operator install policy](/tools/skills-config#operator-install-policy-security-installpolicy).
- **Secrets:** `skills.entries.*.env` and `skills.entries.*.apiKey` reach
  commands and CLI backends that agent turn starts on the **host** only, not
  the sandbox or the Gateway process itself. Keep secrets out
  of prompts and logs.

## Snapshots and refresh

OpenClaw snapshots eligible skills **when a session starts** and reuses that
list until a refresh applies. New sessions recheck prerequisites, including
newly installed binaries. A newly eligible skill with the same name does not
replace the source an existing snapshot selected. Managed library selections
keep their exact revisions until you attach or refresh, also across Gateway
restarts.

With `skills.load.watch` enabled (the default), filesystem changes under skill
roots trigger discovery: adding, removing, or replacing a skill, skill root, or
workspace. A safety rescan runs every 30 minutes. Edits elsewhere in a
workspace do not trigger rescans. Supporting-file changes refresh sandbox
copies without changing the catalog.

Installing, updating, uninstalling, or editing a skill, changing
skill-related config, and starting or restarting the Gateway request an
immediate rescan. A new eligible remote node also refreshes eligibility.
Existing sessions pick up changed skills on their next turn. An allowlist
change also refreshes the snapshot.

Set `skills.load.watch: false` to disable passive rescans; explicit actions and
Gateway startup still refresh. To reload an externally changed skill at once,
open Skills and choose Refresh.

Escaped symlink paths are skipped on every scan and warned about once per
process unless the target changes.

<AccordionGroup>
  <Accordion title="Remote macOS nodes (Linux gateway)">
    If the Gateway runs on Linux and a **macOS node** is connected with
    `system.run` allowed, macOS-only skills can be eligible when the node has
    the required binaries. The agent runs them with `exec` and `host=node`.
    Offline nodes do **not** make remote-only skills visible.
  </Accordion>
</AccordionGroup>

## Search installed skills

The prompt holds a bounded skill directory. Skills cut by the prompt budget
stay discoverable through `skills_search` when that tool is enabled. With both
tools available, the directory lists names only; Code Mode omits the list when
it can search and read skills.

The agent reads named local files or data first and reads a clear match
directly. With only a file reader and no path, it searches by exact skill name.
For unfamiliar workflows it searches with a few task keywords and reads the
match before acting. Simple conversation needs no search.

| Tool                                  | Behavior                                                                                                                                                                     |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skills_search({ query, limit? })`    | Searches eligible names, descriptions, and instruction text. Default limit 5, max 20; query 1-1,000 characters. Returns names, locations, short descriptions, and `hasMore`. |
| `skills_read({ name })`               | Loads the complete `SKILL.md` with its location. Instructions omitted from the prompt directory are limited to 256 KiB and rejected if larger.                               |
| `skills_read({ name, relativePath })` | Reads a companion file relative to `SKILL.md`, for example `references/workflow.md`. Local Gateway skills only; UTF-8 text up to 256 KiB.                                    |

- Instructions longer than one tool result end with a `read` call that names
  the location and next line `offset`. Without `read`, the response names the
  location and line to continue from.
- Companion reads reject invalid UTF-8, NUL bytes, traversal, symlinks,
  hardlinks, and replaced skill directories. They do not list directories or
  run scripts. Sandbox, remote workspace, node-hosted, and required-workspace
  placements are instruction-only.
- Search uses the session's eligible catalog. Disabled, filtered, ineligible,
  and model-hidden skills are excluded. Search does not query ClawHub, install
  skills, or grant permission to run their commands.
- When Tool Search defers these tools in its default `tools` mode, call
  `dispatch_action` with `{"id":"skills_read","args":{"name":"<name>"}}` or
  `{"id":"skills_search","args":{"query":"<query>"}}`.
- A `read` policy grant also permits `skills_read`. An explicit `skills_read`
  denial wins; search permission alone does not grant reads. When reads are
  denied, search uses metadata only.
- In Code Mode, use `await skills.search(query, limit)`,
  `await skills.read(name)`, `await skills.read(name, relativePath)`, and
  `await skills.list(offset)` (up to 20 entries; default offset 0). Codex gets
  these tools through its dynamic tool surface, separate from its native
  skill tools, and refuses reads that exceed the turn's tool-output budget.
- With `tools.fs.workspaceOnly`, the `read` tool can also read files in the
  skill directories selected for the run, without write, list, or exec access.
- Finite runtime tool allowlists keep the Skills catalog when the tool set can
  read instructions. An explicit `toolsAllow: []` stays tool-less.
- List and search results cap descriptions at 512 UTF-16 code units.
- Search uses an in-memory lexical index; names and descriptions outweigh body
  text, and exact names rank first. If bodies are unreadable, omitted, or
  shortened, `coverage` reports `bodyIndexed`, `metadataOnly`, and
  `truncatedBodies`. An empty result with partial coverage does not prove that
  no skill applies.
- Sandbox search includes only delivered skills. Remote-exec turns deliver at
  most 256 skills within the 8 MiB resource limit, prioritizing prompt-listed,
  selected, and pinned skills. Dedicated remote workers do not get the search
  tools; use a Gateway run to search the full catalog.

## Token impact

Eligible skills add a compact XML block to the system prompt:

- **Base overhead** (only when 1+ skills are eligible): intro prose plus the
  `<available_skills>` wrapper.
- **Per skill:** ~97 characters + your `name`, `description`, and `location`
  lengths (about 24 tokens before field lengths).
- XML escaping expands `& < > " '` into entities.

If the block exceeds `skills.limits.maxSkillsPromptChars`, OpenClaw keeps as
many skill names and locations as fit, then uses the remaining budget for
shortened descriptions, or omits them. The prompt then points at
`openclaw skills check`. For small context windows, the embedded runtime
shortens descriptions further but keeps every name and location. Keep
descriptions short.

## Related

<CardGroup cols={2}>
  <Card title="Skill Workshop" href="/tools/skill-workshop" icon="flask">
    Skills your agent saves and updates on its own, with undo.
  </Card>
  <Card title="Skills config" href="/tools/skills-config" icon="gear">
    Full `skills.*` config schema and agent allowlists.
  </Card>
  <Card title="Slash commands" href="/tools/slash-commands" icon="terminal">
    How skill slash commands are registered and routed.
  </Card>
  <Card title="ClawHub" href="/clawhub" icon="cloud">
    Browse and publish skills on the public registry.
  </Card>
  <Card title="Plugins" href="/tools/plugin" icon="plug">
    Plugins can ship skills alongside the tools they document.
  </Card>
  <Card title="OpenProse migration" href="/prose" icon="pen-nib">
    Move from the removed OpenProse plugin to the upstream Agent Skill.
  </Card>
</CardGroup>
