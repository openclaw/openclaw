---
title: "Skills"
sidebarTitle: "Skills"
summary: "Skills teach your agent how to use tools. Learn how they load, how precedence works, and how to configure gating, allowlists, and environment injection."
read_when:
  - Adding or modifying skills
  - Changing skill gating, allowlists, or load rules
  - Understanding skill precedence and snapshot behavior
---

Skills are markdown instruction files that teach the agent how and when to use
tools. Each skill lives in a directory containing a `SKILL.md` file with YAML
frontmatter and a markdown body. OpenClaw loads bundled skills plus any local
overrides, and filters them at load time based on environment, config, and
binary presence.

<CardGroup cols={2}>
  <Card title="Creating skills" href="/tools/creating-skills" icon="hammer">
    Build and test a custom skill from scratch.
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
identity and revision rather than discovered by scanning every user's files.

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
workspace's `skills/` and `.agents/skills/` directories. These skills follow the
entire agent catalog in precedence and prompt order; within the execution
workspace, `skills/` wins over `.agents/skills/`. Both directories participate in
snapshot refresh and sandbox synchronization. Sandboxed runs read the
materialized copies, not the original host paths.

After a Gateway restart, sandbox skill synchronization compares existing copies
with the current source content. Unchanged files are retained; changed or removed
instructions and supporting files are reconciled before the turn uses them.
Filesystem admission and mutations for the sandbox copy run on the skills worker,
with live mutation authority retained by the Gateway.

Managed worktree sessions keep their recorded source workspace as the skill
source. That source is read and watched on the Gateway, even when a File Transfer
plugin serves the agent workspace from a paired node. The node reads its configured
agent skill roots; it does not receive Gateway source paths. Selected skill files
and supporting resources are delivered from their owning host. Model-facing
workspace-hosted entries use `workspace-skill://` read locations, so an identical
Gateway path cannot redirect the read to the node.
The configured agent workspace remains the primary skill source even when
the session executes in a worktree; only selecting that worktree as the agent's
workspace gives its skills primary precedence. A selected nested workspace stays
nested: discovery does not walk up to its parent repository. Installing OpenClaw
from a repository does not make that
repository's `.agents/skills/` a global bundled skill source.

Each discovery pass reports one summary per winning/losing discovery root and
source kind, with the skill count and up to three example names. Workspace or
project skills overriding bundled skills, and managed-worktree skills overriding
project checkout skills, are warnings; other collisions are informational.
Worktree provenance uses the configured `worktreeRoot` (the state directory's
`worktrees/` by default), without checking Git. Identical content stays silent.
Unchanged root-pair summaries are not repeated on refresh or when switching
between execution workspaces and the agent-only catalog; changes to content,
declared metadata, or collision membership update the summary. Precedence is unchanged.

Skill roots support grouped layouts. OpenClaw discovers a skill whenever
`SKILL.md` appears anywhere under a configured root (up to 6 levels deep):

```text
<workspace>/skills/research/SKILL.md          ✓ found as "research"
<workspace>/skills/personal/research/SKILL.md ✓ also found as "research"
```

During grouped discovery, finding `SKILL.md` ends traversal below that directory.
Invalid skill files are reported and skipped; valid siblings can still load.

The folder path is for organization only. The skill's name and slash command
come from the `name` frontmatter field (or the directory name when `name` is
missing). Agent allowlists (below) also match on this `name`.

The release-versioned [Custodian skill library](/tools/custodian-skills) shares
the bundled precedence tier but is absent for every agent except the configured
system/Custodian agent.

<Note>
  Codex CLI's native `$CODEX_HOME/skills` directory is **not** an OpenClaw
  skill root. Use `openclaw migrate plan codex` to inventory those skills, then
  `openclaw migrate codex` to copy them into your OpenClaw workspace.
</Note>

## Node-hosted skills

A connected headless node can publish skills installed in its active OpenClaw
skills directory (`~/.openclaw/skills` by default; profile environment overrides
apply). They appear in the normal agent skill list while the node is connected
and disappear when it disconnects. A local or Gateway skill keeps its name on
collision; the node skill receives a stable node-prefixed name.
Node-hosted v1 requires the directory name to match the skill's `name`
frontmatter field. The published name, description, and instructions come from
the same captured file content.

The skill entry includes the node locator. Its files, relative references, and
binaries live on the node, so load and execute it with
`exec host=node node=<node-id>`. Restart the node host after changing its skill
files. See [Nodes](/nodes/mcp-and-skills#node-hosted-skills) for pairing and off-switches.

## Per-agent vs shared skills

In multi-agent setups, each agent has its own workspace. Use the path that
matches your desired visibility:

| Scope          | Path                                                 | Visible to                     |
| -------------- | ---------------------------------------------------- | ------------------------------ |
| Per-agent      | `<workspace>/skills`                                 | Only that agent                |
| Project-agent  | `<workspace>/.agents/skills`                         | Only that workspace's agent    |
| Personal-agent | `~/.agents/skills`                                   | Agents using the default state |
| Shared managed | `<state-dir>/skills`                                 | All agents using that state    |
| Workshop       | `<state-dir>/agents/<agentId>/agent/workshop-skills` | Only that agent                |
| Extra dirs     | `skills.load.extraDirs`                              | All agents using that config   |

Workshop skills learned by one agent are not shared with another agent. Publish
a skill to the managed library when it must be available to multiple agents.

When `OPENCLAW_STATE_DIR` points somewhere other than the default
`~/.openclaw`, session skill indexes exclude home-scoped personal or
compatibility skill roots such as `~/.agents/skills`. Workspace, project,
bundled, extra, and state-owned managed skills continue to load normally.

## Personal skills on a shared Gateway

On a shared Gateway, identified operators can keep a personal skill library
without receiving permission to change everybody's workspace skills or Gateway
configuration. Open **Plugins → Skills** to create a skill, import a `SKILL.md`
or ZIP bundle, or add a skill from ClawHub. The editor keeps supporting scripts,
references, and assets with the instructions. Removing a supporting file changes
only the draft. Use **Undo** to put the last removed file back before saving.

The ordinary single-admin setup stays unchanged: workspace authoring still
uses `<workspace>/skills`, and existing file-backed skills are not moved into
the library. A shared token does not identify a person. Personal library
operations require an authenticated [Gateway profile](/concepts/user-model).
The team-specific interface and agent guidance use distinct Gateway
profiles, not channel senders, contacts, accounts, agents, devices, or browser
connections. Linked and merged login identities count as one profile.

### Ownership and sharing

New managed skills belong to the authenticated creator. **Share with team**
makes a skill available to other operators without giving them edit access.
An administrator can **transfer to team**, changing management ownership while
retaining the original author. Sharing and transfer do not move files or change
the skill's stable ID. Profile merges retain existing revision paths.

Use the skill picker, the generated command name, or `/skill <slug>` to invoke a managed skill.
An exact command or skill name takes precedence over an import slug. If several visible skills share the slug, use the generated command name.
Renaming a library entry changes its alias, and removing the entry drops the alias. Existing sessions keep their selected revision and generated command name.

<Warning>
A shared Gateway remains [one trust domain](/start/multiplayer#one-trust-boundary).
Skills attached to a shared session are inputs to that session, not secret
storage. Library ownership governs management and discovery; it does not grant
new tools, credentials, host installation rights, or isolation from the Gateway
operator. Keep credentials out of skill content.
</Warning>

### Revisions and session selection

Saving publishes a complete immutable revision: `SKILL.md` and every supporting
file. The revision hash includes portable file paths, exact content, sizes, and
executable flags. Editing only a helper script still changes the revision;
sharing, ownership changes, ZIP timestamps, and archive entry order do not.
Identical saves are no-ops. A stale edit fails with a conflict instead of
overwriting a newer revision.

A session retains its selected skill IDs and revisions. Another person joining
or taking ownership of the session does not replace that selection. Published
changes are available to new sessions; explicitly attach or refresh a skill to
use it on the next turn of an existing session. Rollback selects a retained
revision. Removing a skill from the library excludes it from new selections
without deleting a revision already selected by a session. Disabling a skill
removes it from new-session defaults; explicit attachment remains available.

A new session selects up to 64 enabled library skills, with personal skills
first and stable ID ordering within each group. If the library exceeds that
limit, the Skills page explains how to detach a selected skill and attach
another. Enablement does not bypass agent allowlists, required binaries,
operating-system restrictions, or other prerequisites.

A managed bundle is limited to 256 files, 1 MiB per file, and 8 MiB total.
Worker resource delivery also has an 8 MiB aggregate limit. If the selected
bundles exceed it, delivery omits supporting files and adds a notice to the
delivered instructions. Complete instructions are retained when they fit;
otherwise that skill receives an explicit unavailability notice, never partial
instructions. The turn can continue with available tools. The notice explains
how to request a missing resource or narrow the selection. Gateway logs identify
each reduced skill, its size, and its largest file. Published revisions are
retained, including revisions still selected by older sessions.

ZIP imports allow up to 16 unfinished uploads per Gateway profile and 32
across the Gateway. Linked or merged identities share the profile limit.
Completed imports do not count toward either limit, and uploads expire one
hour after they begin. If a profile merge or upgrade leaves more uploads than
the limit allows, existing unexpired uploads can still be completed. Finish
existing uploads or wait for them to expire before starting more.

The Gateway stores library records and revision metadata in
`state/openclaw.sqlite`, and immutable bundles under
`skill-library/<skill-id>/revisions/<revision-hash>/` inside its state directory.
Do not edit those managed directories directly. Use the editor, the
[Skills library CLI](/cli/skills#personal-skill-library), or the agent's
authorized authoring tool. Runtime copies are separate from project files and
must not be committed with a project.

<a id="agent-skill-allowlists" />

## Agent allowlists

Skill **location** (precedence) and skill **visibility** (which agent can use
it) are separate controls. Use allowlists to restrict which skills an agent sees,
regardless of where they are loaded from.

```json5
{
  agents: {
    ownership: "explicit",
    defaults: {
      skills: ["github", "weather"], // shared baseline
      systemAgent: { agentId: "writer" },
      authInheritance: { agentId: "writer" },
    },
    entries: {
      writer: { workspace: "~/.openclaw/workspace" }, // inherits github, weather
      docs: { skills: ["docs-search"] }, // replaces defaults entirely
      "locked-down": { skills: [] }, // no skills
    },
  },
  talk: { agentId: "writer" },
}
```

<AccordionGroup>
  <Accordion title="Allowlist rules">
    - Omit `agents.defaults.skills` to leave all skills unrestricted by default.
    - Omit `agents.entries.*.skills` to inherit `agents.defaults.skills`.
    - Set `agents.entries.*.skills: []` to expose no skills for that agent.
    - A non-empty `agents.entries.*.skills` list is the **final** set — it does not
      merge with defaults.
    - The effective allowlist applies across prompt building, slash-command
      discovery, sandbox sync, and skill snapshots.
    - This is not a host shell authorization boundary. If the same agent can
      use `exec`, constrain that shell separately with sandboxing, OS-user
      isolation, exec deny/allowlists, and per-resource credentials.
  </Accordion>
</AccordionGroup>

## Plugins and skills

Plugins can ship their own skills by listing `skills` directories in
`openclaw.plugin.json` (paths relative to the plugin root). Plugin skills load
when the plugin is enabled — for example, the browser plugin ships a
`browser-automation` skill for multi-step browser control.

Plugin skill directories merge at the same low-precedence level as
`skills.load.extraDirs`, so a same-named bundled, managed, agent, or workspace
skill overrides them. When discovered plugin skills declare the same name in
`SKILL.md`, the first plugin root in discovery order supplies that skill. If
several copies in that root declare the same name, the last published SDK link
in sorted order wins. If none of the matching copies has a published link, the
last matching directory in discovery order wins. Increasing
`skills.limits.maxSkillsLoadedPerSource` can reveal additional plugin skills.
A name already visible from a plugin keeps its winning plugin root.
Gate a plugin skill's own eligibility via
`metadata.openclaw.requires` in its frontmatter, same as any other skill.

For multi-account channel plugins, gate general messaging skills on the channel
subtree (for example, `channels.discord`), not a root token field: credentials
may live under a named account. This is a coarse skill-visibility check. The
plugin still owns credential resolution, account enablement, action availability,
and authorization; an eligible skill does not grant tool access.

See [Plugins](/tools/plugin) and [Tools](/tools) for the full plugin system.

## Reference a skill in a prompt

Type `$` in the Control UI composer to search the skills available to the
current agent. Selecting a result inserts its stable command name, for example
`$release_notes`, without replacing the rest of your message. Chat and New session
show the selected skill as a highlighted display name without the `$`. The whole
name acts as one unit when moving the caret or deleting. Chat also highlights
recognized skill references in sent messages. The original `$release_notes`
reference is preserved when sending or using **Copy message**. In chat search,
either the displayed name or the original reference finds the message. A prompt can
reference more than one skill:

```text
Use $github and $release_notes to summarize this change for the release.
```

The picker matches display titles across composed and decomposed Unicode forms
without changing the displayed title or inserted command name.

OpenClaw resolves explicit references from authorized senders on every channel
and on generic Gateway, CLI, and webhook agent turns. It matches the current
agent's eligible, user-invocable skills and tells the model to read each
referenced `SKILL.md` before acting. A Skill Library import slug also works as a `$<slug>` reference when it contains at least one lowercase letter and uniquely matches an eligible skill. Exact command and skill names take precedence.
Turning off a bundled or workspace skill for one
chat removes it from that chat's picker and stops `$skill-name` from selecting it there.
A single message can reference up to eight
distinct skills; OpenClaw returns a visible error instead of ignoring extra or
allowlist-hidden references. The `$` form is composable prompt text. On channel
messages, `/release_notes ...` remains the standalone command form and may use
direct tool dispatch when the skill declares `command-dispatch: tool`; generic
agent turns expand the same leading skill command as model instructions without
running the channel command dispatcher. Common uppercase shell variables such
as `$HOME`, `$PATH`, and `$EDITOR` remain ordinary text; use lowercase `$home`,
`$path`, or `$editor` to reference skills with those names. Escape a reference
as `\$name` when it should stay literal.

In the Control UI New session composer, selecting a registered project adds that
project's eligible `skills/` and `.agents/skills/` entries to the `$` picker and
slash commands, with the same precedence and allowlist as the execution
workspace catalog above. They appear only when you could create a session in that
project, and switching projects replaces the list.

Eligible, user-invocable skills with `disable-model-invocation: true` appear in
the `$` picker and inline slash suggestions, but stay out of the model's normal
prompt so it cannot select them on its own. Selecting one inserts an explicit
`$skill-name` reference. Bundle prompt-template commands remain available as
leading slash commands, not as `$` references or inline skill suggestions.

## Skill Workshop

[Skill Workshop](/tools/skill-workshop) lets an agent save and update its own
skills in `<state-dir>/agents/<agentId>/agent/workshop-skills`. Every change
applies immediately, is announced, and saves the previous version so it can be
undone. Learned skills are always visible to their agent; archive one to hide
it. Operators edit skills outside that directory through their owning tools or
files.

```bash
openclaw skills workshop list
openclaw skills workshop changes
openclaw skills workshop archive <name>
openclaw skills workshop restore <name>
```

See [Skill Workshop](/tools/skill-workshop) for how agents learn skills and
[`openclaw skills workshop`](/cli/skills#skill-workshop) for the CLI reference.

## Installing from ClawHub

[ClawHub](https://clawhub.ai) is the public skills registry. Use
`openclaw skills` commands for install and update, or the `clawhub` CLI for
publish and sync.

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

<AccordionGroup>
  <Accordion title="Install details">
    `openclaw skills install` installs into the active workspace `skills/`
    directory by default. Add `--global` to install into the shared
    `~/.openclaw/skills` directory, visible to all local agents unless agent
    allowlists narrow it.

    Skill Workshop does not install into either location. Generated skills live
    in the selected agent's `<state-dir>/agents/<agentId>/agent/workshop-skills`.

    Git and local installs expect `SKILL.md` at the source root. The slug comes
    from `SKILL.md` frontmatter `name` when valid, then falls back to the
    directory or repository name. Use `--as <slug>` to override.
    `openclaw skills update` tracks ClawHub installs only — reinstall Git or
    local sources to refresh them.

    ClawHub tracking uses `.clawhub/lock.json` in the workspace and
    `.clawhub/origin.json` in each installed skill. The pre-July 2026
    `.clawdhub` directory is no longer read. For older installs, rename those
    metadata directories to `.clawhub` before updating or verifying skills;
    preserve and reconcile any existing `.clawhub` metadata instead of overwriting it.

  </Accordion>
  <Accordion title="Verification and security scanning">
    `openclaw skills verify @owner/<slug>` asks ClawHub for the skill's
    `clawhub.skill.verify.v1` trust envelope. Installed ClawHub skills verify
    against the version and registry recorded in `.clawhub/origin.json`.
    Bare slugs remain accepted for existing installed or unambiguous skills, but
    owner-qualified refs avoid publisher ambiguity.

    ClawHub skill pages expose the latest security scan state before install,
    with detail pages for VirusTotal, ClawScan, and static analysis. The
    command exits non-zero when ClawHub marks verification as failed. Publishers
    recover false positives through the ClawHub dashboard or
    `clawhub skill rescan @owner/<slug>`.

  </Accordion>
  <Accordion title="Private archive installs">
    Gateway clients that need non-ClawHub delivery can stage a zip skill archive
    with `skills.upload.begin`, `skills.upload.chunk`, and `skills.upload.commit`,
    then install with `skills.install({ source: "upload", ... })`. This path is
    off by default and requires `skills.install.allowUploadedArchives: true` in
    `openclaw.json`. Normal ClawHub installs never need that setting.
  </Accordion>
</AccordionGroup>

## Security

<Warning>
  Treat third-party skills as **untrusted code**. Read them before enabling.
  Prefer sandboxed runs for untrusted inputs and risky tools. See
  [Sandboxing](/gateway/sandboxing) for agent-side controls.
</Warning>

<AccordionGroup>
  <Accordion title="Path containment">
    Workspace, project-agent, and extra-dir skill discovery only accepts skill
    roots whose resolved realpath stays inside the configured root, unless
    `skills.load.allowSymlinkTargets` explicitly trusts a target root.
    Skill Workshop rejects symlinked skills that resolve outside
    `<state-dir>/agents/<agentId>/agent/workshop-skills`.
    Managed `~/.openclaw/skills` and personal `~/.agents/skills` may contain
    symlinked skill folders, but every `SKILL.md` realpath must still stay
    inside its resolved skill directory.
    Optional `skill-card.md` files must be regular files inside that directory
    and no larger than 256 KiB, including when they grow during a read.
  </Accordion>
  <Accordion title="Operator install policy">
    Configure `security.installPolicy` to run a trusted local policy command
    before skill installs continue. The policy receives metadata and the staged
    source path, applies to ClawHub, uploaded, Git, local, update, and
    dependency-installer paths, and blocks the install when the command cannot return
    a valid decision.
  </Accordion>
  <Accordion title="Secret injection scope">
    `skills.entries.*.env` and `skills.entries.*.apiKey` inject secrets into the
    commands and CLI backends that agent turn starts on the **host** only — not
    into the sandbox and not into the Gateway process itself. Keep secrets out of
    prompts and logs.
  </Accordion>
</AccordionGroup>

For the broader threat model and security checklists, see
[Security](/gateway/security).

## SKILL.md format

Every skill needs at minimum a `name` and `description` in the frontmatter:

```markdown
---
name: image-lab
description: Generate or edit images via a provider-backed image workflow
---

When the user asks to generate an image, use the `image_generate` tool...
```

<Note>
  OpenClaw follows the [AgentSkills](https://agentskills.io) spec. Frontmatter
  is parsed as YAML first; if that fails, it falls back to a single-line-only
  parser. Nested `metadata` blocks (including multi-line YAML mappings) are
  flattened to a JSON string and re-parsed as JSON5, so the block form shown
  under [Gating](#gating) works. Use `{baseDir}` in the body to reference the
  skill folder path.
</Note>

The bundled skill-creator Python validator also works without PyYAML. In that
mode, trailing comments on plain indented description lines are ignored; hashes
inside quoted or block-scalar content remain literal.

### Optional frontmatter keys

<ParamField path="homepage" type="string">
  URL shown as "Website" in the macOS Skills UI. Also supported via
  `metadata.openclaw.homepage`.
</ParamField>

<ParamField path="user-invocable" type="boolean" default="true">
  When `true`, the skill is exposed as a user-invocable slash command.
</ParamField>

<ParamField path="disable-model-invocation" type="boolean" default="false">
  When `true`, OpenClaw keeps the skill's instructions out of the agent's normal
  prompt. The skill is still available as a slash command when `user-invocable`
  is also `true`.
</ParamField>

<ParamField path="command-dispatch" type='"tool"'>
  When set to `tool`, the slash command bypasses the model and dispatches
  directly to a registered tool.
</ParamField>

<ParamField path="command-tool" type="string">
  Tool name to invoke when `command-dispatch: tool` is set.
</ParamField>

<ParamField path="command-arg-mode" type='"raw"' default="raw">
  For tool dispatch, forwards the raw args string to the tool with no
  core parsing. The tool receives
  `{ command: "<raw args>", commandName: "<slash command>", skillName: "<skill name>" }`.
</ParamField>

## Gating

OpenClaw filters skills at load time using `metadata.openclaw` (JSON5 object
embedded in the frontmatter, see the parsing note above). A skill with no
`metadata.openclaw` block is always eligible unless explicitly disabled.

Skill **inventory**, skill **readiness**, and skill **visibility** are related
but different:

- **Inventory** answers whether OpenClaw discovered the skill in a configured
  root or bundled source.
- **Readiness** answers whether the current runtime can satisfy the skill's
  declared requirements, such as binaries, environment variables, config paths,
  operating system constraints, or reachable node-hosted capabilities.
- **Visibility** answers whether a ready, eligible skill is exposed to the
  selected agent after agent allowlists, invocation flags, and session snapshot
  rules are applied.

A skill can be present in inventory but still not ready or visible. Use
[`openclaw skills check`](/cli/skills#commands) when debugging a skill that
appears in configuration but does not show up for an agent, or when its required
tool, credential, or host capability is missing.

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

<ParamField path="always" type="boolean">
  When `true`, include the skill whenever its `os` requirement is compatible,
  bypassing `requires.bins`, `requires.anyBins`, `requires.env`, and
  `requires.config`.
</ParamField>

<ParamField path="emoji" type="string">
  Optional emoji shown in the macOS Skills UI.
</ParamField>

<ParamField path="kind" type='"workflow"'>
  Set `metadata.openclaw.kind` to `workflow` for a skill that carries out a task
  with a result. When the agent uses the skill, select **Run in background**
  beside the active command to keep chatting. The chat keeps its title and
  draft. Each task shows its request and status. Choose **View progress**
  for tools and approvals, or **Stop** beside the task you want to cancel.

Choose **View result** to read a finished task’s answer or **View details**
if it stopped or failed. The original chat’s permissions apply. A Gateway
restart can interrupt delivery.

OpenClaw continues the conversation in a copy through the last completed
reply. A finished text reply also goes to that copy. Anyone who can read
the copy can read the reply, including people with a public link if you
publish it. Check who can read the copy before sharing it.

The action requires permission to fork the chat. It is unavailable in
Incognito, the main chat, channel conversations and chats with a locked model.
</ParamField>

<ParamField path="homepage" type="string">
  Optional URL shown as "Website" in the macOS Skills UI.
</ParamField>

<ParamField path="os" type='("darwin" | "macos" | "linux" | "win32")[]'>
  Hard platform filter. When set, the skill is only eligible when the local
  host or a connected remote runtime matches a listed OS. `always` does not
  override this filter. `macos` is accepted as an alias for `darwin`.
</ParamField>

<ParamField path="requires.bins" type="string[]">
  Each binary must exist on `PATH`.
</ParamField>

<ParamField path="requires.anyBins" type="string[]">
  At least one binary must exist on `PATH`.
</ParamField>

Fresh dependency checks detect binaries installed into directories already on
`PATH`. This does not refresh an existing session's skill snapshot; see
[Snapshots and refresh](/tools/skills#snapshots-and-refresh).

<ParamField path="requires.env" type="string[]">
  Each env var must exist in the process or be provided via config.
</ParamField>

<ParamField path="requires.config" type="string[]">
  Each `openclaw.json` path must be truthy.
</ParamField>

<ParamField path="primaryEnv" type="string">
  Env var name associated with `skills.entries.<name>.apiKey`.
</ParamField>

<ParamField path="install" type="object[]">
  Optional installer specs used by the macOS Skills UI (brew / node / go / uv / download).
</ParamField>

<Note>
  The pre-July 2026 `metadata.clawdbot` format is no longer read. To update an
  older skill, edit its `SKILL.md` frontmatter and rename that block to
  `metadata.openclaw`, preserving its requirements and installer fields. If
  both blocks exist, keep the current block and merge only the legacy fields
  you still want. OpenClaw does not rewrite the file; the old block's dependency
  gates and installer hints are ignored until you update it.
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

<AccordionGroup>
  <Accordion title="Installer selection rules">
    - When multiple installers are listed, the gateway picks one preferred
      option (brew when available, otherwise node).
    - If all installers are `download`, OpenClaw lists each entry so you can
      see all available artifacts.
    - Specs can include `os: ["darwin"|"macos"|"linux"|"win32"]` to filter by platform.
    - Node installs honor `skills.install.nodeManager` in `openclaw.json`
      (default: npm; options: npm / pnpm / yarn / bun). This only affects skill
      installs; the Gateway runtime should still be Node.
    - Gateway installer preference: Homebrew → uv → configured node manager →
      go → download.
  </Accordion>
  <Accordion title="Per-installer details">
    - **Homebrew:** OpenClaw does not auto-install Homebrew or translate brew
      formulas into system package commands. In Linux containers without
      `brew`, brew-only installers are hidden; use a custom image or install
      the dependency manually.
    - **Go:** OpenClaw requires Go 1.21 or newer for automatic skill installs.
      If `go` is missing and Homebrew is available, OpenClaw installs Go via
      Homebrew first; on Linux without Homebrew it can instead use `apt-get`
      as root or through passwordless `sudo` when the refreshed `golang-go`
      candidate meets the minimum version. The actual `go install` for the
      dependency always targets a dedicated OpenClaw-managed bin directory
      (Homebrew's `bin` on a fresh install, else `~/.local/bin`) rather than
      your configured `GOBIN` — your own `GOBIN`, `GOPATH`, and `GOTOOLCHAIN`
      env vars are read but never overwritten.
    - **Download:** `url` (required), `sha256` (optional 64-character hexadecimal
      digest, verified after download and before the file is installed or extracted),
      `archive` (`tar.gz` | `tar.bz2` | `zip`), `extract` (default: auto when
      the recipe or URL identifies an archive), `stripComponents`, `targetDir` (default:
      `~/.openclaw/tools/<skillKey>`). Existing specs without `sha256` keep the
      previous download behavior. Response bodies are capped at 256 MiB; larger
      transfers are aborted while streaming, and partial staging data is removed.
      Archive extraction does not require a system `tar` command.
      With `extract: true`, a valid `Content-Disposition` filename can identify
      an archive served from an extensionless URL. Invalid or empty response
      filenames fall back to the URL; response headers do not enable extraction
      for recipes that omit `extract`.
  </Accordion>
  <Accordion title="Sandboxing notes">
    `requires.bins` is checked on the **host** at skill load time. If an agent
    runs in a sandbox, the binary must also exist **inside the container**.
    Install it via `agents.defaults.sandbox.docker.setupCommand` or a custom
    image. `setupCommand` runs once after container creation and requires
    network egress, a writable root FS, and a root user in the sandbox.
  </Accordion>
</AccordionGroup>

## Config overrides

Toggle and configure bundled or managed skills under `skills.entries` in
`~/.openclaw/openclaw.json`:

```json5
{
  skills: {
    entries: {
      "image-lab": {
        enabled: true,
        apiKey: { source: "env", provider: "default", id: "GEMINI_API_KEY" },
        env: { GEMINI_API_KEY: "GEMINI_KEY_HERE" },
        config: {
          endpoint: "https://example.invalid",
          model: "nano-pro",
        },
      },
      peekaboo: { enabled: true },
      sag: { enabled: false },
    },
  },
}
```

<ParamField path="enabled" type="boolean">
  `false` disables the skill even when bundled or installed. The `coding-agent`
  bundled skill is opt-in — set `skills.entries.coding-agent.enabled: true`
  and check that one of `claude`, `codex`, `opencode`, or another supported CLI
  is installed and authenticated.
</ParamField>

<ParamField path="apiKey" type='string | { source, provider, id }'>
  Convenience field for skills that declare `metadata.openclaw.primaryEnv`.
  Supports a plaintext string or a SecretRef object.
</ParamField>

<ParamField path="env" type="Record<string, string>">
  Environment variables injected for the agent run. Only injected when the
  variable is not already set in the process.
</ParamField>

<ParamField path="config" type="object">
  Optional bag for custom per-skill configuration fields.
</ParamField>

<ParamField path="allowBundled" type="string[]">
  Optional allowlist for **bundled** skills only. When set, only bundled skills
  in the list are eligible. Managed and workspace skills are unaffected.
</ParamField>

<Note>
  Config keys match the **skill name** by default. If a skill defines
  `metadata.openclaw.skillKey`, use that key under `skills.entries` instead.
  Quote hyphenated names: JSON5 allows quoted keys.
</Note>

## Environment injection

When an agent run starts, OpenClaw:

<Steps>
  <Step title="Reads skill metadata">
    OpenClaw resolves the effective skill list for the agent, applying gating
    rules, allowlists, and config overrides.
  </Step>
  <Step title="Injects env and API keys">
    `skills.entries.<key>.env` and `skills.entries.<key>.apiKey` are added to
    the environment of commands and CLI backends the run starts. The Gateway's
    own `process.env` is not changed.
  </Step>
  <Step title="Builds the system prompt">
    Eligible skills are compiled into a compact XML block and injected into the
    system prompt.
  </Step>
  <Step title="Drops the overrides">
    After the run ends, child processes started later no longer receive them.
  </Step>
</Steps>

<Warning>
  Env injection is scoped to the **host** agent run, not the sandbox. Inside a
  sandbox, `env` and `apiKey` have no effect. See
  [Skills config](/tools/skills-config#sandboxed-skills-and-env-vars) for how
  to pass secrets into sandboxed runs.
</Warning>

For the bundled `claude-cli` backend, sessions without library selections
materialize eligible skills as a temporary Claude Code plugin, passed via
`--plugin-dir`. Sessions with library selections use OpenClaw's prompt catalog
and pinned revision paths instead. OpenClaw omits `--plugin-dir` for those
sessions to keep Claude's native skill aliases from conflicting with library
command identities. Other CLI backends use the prompt catalog only.

## Snapshots and refresh

OpenClaw snapshots eligible skills **when a session starts** and reuses that
list until a refresh trigger below applies. New sessions recheck skill
prerequisites, including binaries installed into an existing `PATH` directory,
even when the skill files have not changed.
Existing snapshots keep their selected skill sources: a newly eligible skill
with the same name does not replace another source's implementation during hydration.

Managed library selections keep their exact revisions until an explicit
attach or refresh, including across Gateway restarts. The refresh triggers
below apply to ordinary file-backed skill roots.

One background worker discovers local file-backed skills across managed,
bundled, plugin, personal, and workspace skill roots. With `skills.load.watch`
enabled, filesystem events trigger discovery after on-disk changes, including
adding or removing a skill and creating, removing, or replacing a skill root or
workspace. A safety rescan every 30 minutes catches missed events, including on
filesystems without reliable native notifications. Each discovery pass reads a shared root once for matching discovery
limits and file policies, then applies each workspace's precedence separately.
Unchanged roots need no discovery work between events and safety rescans.
Sessions share immutable parsed skill facts for unchanged files while retaining
their own eligibility, allowlists, and prompt selections. A changed file replaces
those facts on refresh; snapshots already in use keep their original revision.
When a fresh eligibility check produces an identical snapshot, sessions also
share its metadata and rendered prompt within the existing bounded snapshot pool.

Explicit OpenClaw actions request an immediate rescan: installing, updating,
uninstalling, or editing a skill; changing configuration that affects skills;
and starting or restarting the Gateway. A new eligible remote node also refreshes
skill eligibility. Remote workspace discovery stays with the host that owns
those files. Configuration changes replace source plans and subscriptions on the
healthy discovery worker; they do not wait for an unnecessary worker restart.

The worker publishes a complete snapshot after discovery. While a scan is running,
turns reuse the last published skills without waiting for other workspaces. First
discovery and explicit refresh actions still wait for publication. Existing sessions
pick up changed file-backed skills on their next agent turn. If the effective
agent allowlist changes, OpenClaw refreshes the snapshot to keep visible skills
aligned.

Set `skills.load.watch` to `false` to disable passive automatic rescans. Explicit
OpenClaw actions and Gateway startup still refresh skills immediately.

<AccordionGroup>
  <Accordion title="Automatic skill refresh">
    The background discovery worker scans configured skill roots, so ordinary
    source edits elsewhere in a workspace do not trigger skill rescans.
    Missing skill roots observe their nearest existing ancestor; unrelated
    sibling writes and ancestor metadata changes do not trigger discovery.
    Configure under `skills.load`:

    ```json5
    {
      skills: {
        load: {
          extraDirs: ["~/path/to/agent-scripts/skills"],
          allowSymlinkTargets: ["~/path/to/skills"],
          watch: true, // default
        },
      },
    }
    ```

    Native file events are coalesced into a discovery pass. Supporting-file
    changes refresh sandbox copies without changing the skill catalog. Unchanged
    names, configuration keys, sources, precedence winners, and `SKILL.md` content
    keep the same snapshot version and do not notify chat metadata consumers.
    Copies with identical `SKILL.md` content and declared metadata do not produce
    precedence collision logs. Different content is summarized per ordered
    winner/loser discovery root and source kind. During a Gateway process,
    refreshes with the same aggregate digest stay silent; editing either copy or
    changing the colliding skill names updates the summary. Precedence stays the same.

    Use `allowSymlinkTargets`
    for intentional symlinked layouts where a skill
    root symlink points outside the configured root, for example
    `<workspace>/skills/manager -> ~/path/to/skills`.
    Skill Workshop does not use these configured symlink targets.
    Escaped paths are skipped on every scan, but each source/root/path warning is
    logged once per process unless its resolved target changes. The warning cache
    retains up to 1,024 paths; evicted paths can warn again. Audit diagnostics are
    still reported on every scan.

  </Accordion>
  <Accordion title="Remote macOS nodes (Linux gateway)">
    If the Gateway runs on Linux but a **macOS node** is connected with
    `system.run` allowed, OpenClaw can treat macOS-only skills as eligible when
    the required binaries are present on that node. The agent should run those
    skills via the `exec` tool with `host=node`.

    Offline nodes do **not** make remote-only skills visible. If a node stops
    answering bin checks, OpenClaw clears its cached bin matches.

    Connect-time bin checks wait briefly for the node's command handlers.
    Gateway shutdown cancels this readiness wait and still joins checks that
    have already started.

  </Accordion>
</AccordionGroup>

## Search installed skills

The prompt contains a bounded skill directory. Skills omitted by the prompt
budget remain discoverable through `skills_search` when that tool is enabled.
With both tools available, the directory lists names only. Code Mode omits
the list when it can search and read skills.

Read named local files or data first. Read a clear match directly when you
can. If you only have a file reader and lack the path, search by exact skill
name to find its location. For unfamiliar workflows, search with a few task
keywords. Read the matching instructions before acting. Simple conversation
and self-contained answers need no search.

- `skills_search({ query, limit? })` searches eligible installed names,
  descriptions, and bounded instruction text. The default limit is 5; the maximum
  is 20. Queries must contain 1-1,000 characters. Results contain names, locations,
  and shortened descriptions, not instructions. `hasMore` indicates that additional
  matches exist.
- `skills_read({ name })` loads the complete `SKILL.md` for an exact name.
  The response includes the skill's location and any host-specific guidance, so
  relative resource paths can be resolved without a preceding search. The
  instruction body is unchanged. Instructions omitted
  from the prompt directory are limited to 256 KiB and rejected if larger, not
  truncated. Prompt-listed instructions retain the existing whole-read contract,
  including Code Mode's separate program-data limits.
- Instructions larger than one tool result are not cut from the middle. The
  `skills_read` response shows the first lines and ends with the `read` call,
  with the skill location and the next line `offset`, that continues the
  document. Each `read` page names the next offset until the end. When `read`
  is unavailable, the response names the location and line to continue from
  with another file tool, such as a harness's native reader. A `read` of
  a skill's `SKILL.md` that fits is still served whole and ignores paging
  arguments; a larger one pages through the normal `read` continuation.

Both tools use the current session's eligible catalog. Disabled, filtered,
ineligible, and model-hidden skills are not added by search. Existing explicit
user references remain separate. Search does not query ClawHub, install a
skill, or grant permission to execute its commands.

When Tool Search defers these tools in its default `tools` mode, call
`dispatch_action` with `{"id":"skills_read","args":{"name":"<name>"}}` or
`{"id":"skills_search","args":{"query":"<query>"}}`. The Skills prompt selects
this invocation automatically; directly callable tools keep their normal syntax.

Instruction-body indexing requires the effective native `skills_read` tool.
When reads are denied or shadowed, search uses metadata only and performs no
instruction-body reads. Revocation also excludes cached body matches and rejects
in-flight indexing started under the previous grant.

In OpenClaw Code Mode, use `await skills.search(query, limit)` and
`await skills.read(name)`. These calls dispatch through the same tools and
policies. The read returns a string with the same location context and complete
instructions. Cloud worker turns use the Gateway's admitted skill catalog for
search and reads, with the same turn-lifetime checks. If a request fails, the
Code Mode bridge reports a bounded, redacted cause.
`await skills.list(offset)` returns up to 20 directory entries;
the default offset is 0. Codex receives the OpenClaw tools through its dynamic
tool surface; these are distinct from Codex's native skill-resource tools.
Codex refuses a skill read that exceeds the turn's dynamic-tool output budget
instead of returning partial instructions as a successful read.
An existing `read` policy grant also permits `skills_read`. An explicit
`skills_read` denial still wins; search permission alone does not grant reads.

For installed local Gateway skills, `skills_read({ name, relativePath })` and
Code Mode's `await skills.read(name, relativePath)` read a companion file relative
to the directory containing `SKILL.md`, for example `references/workflow.md`.
Companions return plain UTF-8 text, capped at 256 KiB; invalid UTF-8 and NUL bytes
are rejected. Reads reject traversal, symlinks, hardlinks, and replaced skill
directories. This extends the existing skill-read grant to that skill's files;
it does not list directories or execute scripts. Sandbox, remote workspace,
node-hosted, and required-workspace placements remain instruction-only.

With `tools.fs.workspaceOnly`, the ordinary `read` tool can also read files in
the installed skill directories selected for that run. Those reads retain the
physical directory selected during preparation. Replacing that directory requires
a newly prepared selection; it does not grant access to neighboring files or
permit writes, directory listing, or script execution.

For embedded runs, finite runtime tool allowlists retain the Skills catalog when
the final callable tool set supports reading instructions. Missing readers are
not added automatically, and an explicit `toolsAllow: []` remains tool-less.
Skill and reference files must also be accessible in the run's execution environment.

List and search results cap descriptions at 512 UTF-16 code units without splitting
surrogate pairs. The source `SKILL.md` and complete skill instructions stay unchanged.

Search uses an in-memory lexical index of the prepared catalog. It follows the
existing [snapshot and refresh rules](/tools/skills#snapshots-and-refresh), with
no embedding service or persistent search index.
The first search reads bodies through the admitted filesystem owner.
Concurrent first searches share one build; cancelling a waiter does not cancel
its owner. Later searches reuse the completed index for that prepared catalog
and still check current run authority. Names and descriptions have twice the lexical
weight of body text; exact names rank first.
Fresh runs share metadata preparation from compact published skill revisions,
without retaining another copy of every description in their lookup keys.
Up to four catalog selections retain their current content-only indexes between
runs, within a shared 64 MiB conservative byte budget. Oversized selections remain
available to their active run but are not retained for later runs. Readers and permission checks remain run-specific. Local file bodies still
pass file admission on each fresh run before their confirmed revisions reuse an index.
Delivered instruction bodies reuse the same index when only companion files change.
Prepared bodies share a 12 MiB cache, bounded to 2,048 revisions; byte limits and
UTF-8 normalization are part of each prepared document's identity.

Body indexing reads at most 1,024 skills in name order, four at a time. Each body
contributes at most 16 KiB, reduced equally across the selected skills
to keep their total at most 4 MiB. Local files contribute a bounded prefix, with
one extra byte read to detect truncation. Owners that reject oversized bounded
reads or do not support bounded search reads retain metadata only.
Remote workspace owners with whole-skill reads only do not use their document
bridge for indexing. Already-delivered inline bodies can contribute a bounded
prefix. Metadata remains searchable for the full eligible catalog.
If bodies are unreadable, omitted, or shortened,
`coverage` reports `bodyIndexed`, `metadataOnly`, and `truncatedBodies`.
An empty result with partial coverage does not prove that no applicable skill exists.
Indexing never executes skill content, and index limits do not truncate `skills_read`.

Sandbox search includes only readable, delivered skills. Remote-exec turns
transfer eligible discovery skills as well as prompt-listed skills, within the
existing 8 MiB total resource limit. Delivery includes at most 256 skills;
prompt-listed, explicitly selected, and pinned library resources take priority
over additional discovery-only skills. On paired nodes, prompt references, search,
and instruction reads use the same verified delivery for the admitted turn,
even without a filesystem bridge. A different placement or a retired turn cannot
reuse that delivery.
Dedicated remote workers retain their existing tool protocol; the new search
tools are not added to that protocol. Use a Gateway run to search its full
eligible catalog.

## Token impact

When skills are eligible, OpenClaw injects a compact XML block into the system
prompt. The cost follows a fixed formula and scales linearly per skill:

- **Base overhead** (only when 1+ skills are eligible): a fixed block of intro
  prose plus the `<available_skills>` wrapper.
- **Per skill:** ~97 characters + your `name`, `description`, and `location`
  field lengths.
- XML escaping expands `& < > " '` into entities, adding a few characters per
  occurrence.
- At ~4 chars/token, 97 chars ≈ 24 tokens per skill before field lengths.

If the rendered block would exceed the configured prompt budget
(`skills.limits.maxSkillsPromptChars`), OpenClaw first preserves as many skill
identities (name and location) as the description-free compact format
can fit. It then uses any remaining budget for shortened descriptions. If no
description budget remains, descriptions are omitted. The prompt includes a
note pointing at `openclaw skills check` whenever compact formatting or list
truncation is required.

Keep descriptions short and descriptive to minimize prompt overhead.

For small context windows, the OpenClaw embedded runtime further shortens the
descriptions in the already-admitted catalog. It retains every admitted name,
location, and loading note, even when these exceed the description budget.
Full skill instructions and saved snapshots are unchanged; Code Mode can still
read every admitted skill. Native harnesses retain their own prompt policy.

## Related

<CardGroup cols={2}>
  <Card title="Creating skills" href="/tools/creating-skills" icon="hammer">
    Step-by-step guide to authoring a custom skill.
  </Card>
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
