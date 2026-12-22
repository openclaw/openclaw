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
tools. Each skill is a directory with a `SKILL.md` file: YAML frontmatter plus a
markdown body.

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

<a id="per-agent-vs-shared-skills" />

When the same skill name appears in several places, the highest source wins:

| Priority    | Source                                      | Path                                                 | Visible to                      |
| ----------- | ------------------------------------------- | ---------------------------------------------------- | ------------------------------- |
| 1 — highest | Workspace skills                            | `<workspace>/skills`                                 | Only that agent                 |
| 2           | Project agent skills                        | `<workspace>/.agents/skills`                         | Only that workspace's agent     |
| 3           | Personal agent skills                       | `~/.agents/skills`                                   | Agents using the default state  |
| 4           | Managed / local skills                      | `<state-dir>/skills`                                 | All agents using that state     |
| 5           | Workshop skills                             | `<state-dir>/agents/<agentId>/agent/workshop-skills` | Only that agent                 |
| 6           | Bundled skills                              | shipped with the install                             | All agents                      |
| 6           | [Custodian skills](/tools/custodian-skills) | shipped with the install                             | Configured Custodian agent only |
| 7 — lowest  | Extra directories                           | `skills.load.extraDirs` + plugin skills              | All agents using that config    |

When `OPENCLAW_STATE_DIR` is not `~/.openclaw`, `~/.agents/skills` is not loaded.
Publish a Workshop skill to the managed library when several agents need it.

When a session uses a different execution workspace, OpenClaw also loads that
workspace's `skills/` and `.agents/skills/`, after all sources above. Managed
worktree sessions keep their source workspace as the skill source. A selected
nested workspace does not use its parent repository's skills.

OpenClaw finds `SKILL.md` up to 6 levels below a root, so you can group skills in
subfolders. It does not look below a directory that contains `SKILL.md`. The skill
name, slash command, and allowlist entry come from the `name` frontmatter field, or
from the directory name when `name` is missing. Invalid skill files are reported and
skipped.

<Note>
  Codex CLI's native `$CODEX_HOME/skills` directory is **not** an OpenClaw
  skill root. Use `openclaw migrate plan codex` to inventory those skills, then
  `openclaw migrate codex` to copy them into your OpenClaw workspace.
</Note>

## Node-hosted skills

A connected headless node can publish skills from its OpenClaw skills directory
(`~/.openclaw/skills` by default). They appear while the node is connected. The
directory name must match the skill's `name` field. On a name collision, the node
skill gets a node-prefixed name.

Run these skills with `exec host=node node=<node-id>`, because their files live on
the node. Restart the node host after changing them. See
[Nodes](/nodes/mcp-and-skills#node-hosted-skills).

## Personal skills on a shared Gateway

On a shared Gateway, signed-in operators can keep a personal skill library without
permission to change workspace skills or Gateway configuration. Open
**Plugins → Skills → My skills** to create a skill, import a `SKILL.md` or ZIP
bundle, or add one from ClawHub. You can also ask the agent, which uses its
`skill_library` tool; ask explicitly to use the new revision in the current session
or to share it.

This needs an authenticated [Gateway profile](/concepts/user-model); a shared token
does not identify a person. With a single admin, keep using `<workspace>/skills`.

### Ownership and sharing

New skills belong to their creator. **Share with team** lets other operators use a
skill without editing it. An administrator can **transfer to team** to change who
manages it.

Invoke a skill through the picker, its generated command name, or `/skill <slug>`.
Use the generated command name if several skills share a slug.

<Warning>
A shared Gateway is [one trust domain](/start/multiplayer#one-trust-boundary).
Library ownership does not grant tools, credentials, host install rights, or
isolation from the Gateway operator. Keep credentials out of skill content.
</Warning>

### Revisions and session selection

Saving publishes a new revision of `SKILL.md` and all supporting files. An edit based
on an old revision fails with a conflict. Rollback selects a kept revision.

Sessions keep the skills and revisions they selected. New sessions get published
changes; in an existing session, attach or refresh the skill. Removing a skill only
affects new selections. Disabling it removes it from new-session defaults.

A new session selects up to 64 enabled library skills, personal skills first. Agent
allowlists, required binaries, and OS restrictions still apply.
The Control UI slash menu previews these defaults before the first message,
including when a project is selected.

| Limit                        | Value                                  |
| ---------------------------- | -------------------------------------- |
| Files per managed bundle     | 256                                    |
| Size per file / per bundle   | 1 MiB / 8 MiB                          |
| Delivered resources per turn | 8 MiB total                            |
| Unfinished ZIP uploads       | 16 per Gateway profile, 32 per Gateway |
| Upload expiry                | 1 hour after it begins                 |

When selected skills exceed the delivery limit, supporting files are omitted with a
notice. A skill whose instructions do not fit is reported as unavailable.

Library data lives in `state/openclaw.sqlite` and `skill-library/` in the state
directory. Do not edit it directly. Use the editor, the
[Skills library CLI](/cli/skills#personal-skill-library), or the agent.

<a id="agent-skill-allowlists" />

## Agent allowlists

An allowlist controls which skills an agent can use, whatever their location. See
[Skills config](/tools/skills-config#agent-allowlists-agents) for an example.

| Setting                                | Effect                                                 |
| -------------------------------------- | ------------------------------------------------------ |
| `agents.defaults.skills` omitted       | No restriction by default                              |
| `agents.entries.*.skills` omitted      | Inherits `agents.defaults.skills`                      |
| `agents.entries.*.skills: []`          | No skills for that agent                               |
| `agents.entries.*.skills` with entries | The **final** set; it does not merge with the defaults |

An allowlist is not a shell authorization boundary. If the agent can use `exec`,
constrain it with sandboxing, OS-user isolation, exec deny/allowlists, and
per-resource credentials.

## Plugins and skills

Plugins ship skills by listing `skills` directories in `openclaw.plugin.json`, with
paths relative to the plugin root. They load when the plugin is enabled, at the lowest
precedence. If two plugins use the same skill name, the first plugin root wins. If
plugin skills are missing, increase `skills.limits.maxSkillsLoadedPerSource`.

Gate a plugin skill with `metadata.openclaw.requires`. For multi-account channel
plugins, gate on the channel subtree (for example, `channels.discord`), not a root
token field. An eligible skill does not grant tool access. See
[Plugins](/tools/plugin).

## Reference a skill in a prompt

Type `$` in the Control UI composer to search the agent's skills. `$` references from
authorized senders also work on every channel and in Gateway, CLI, and webhook agent
turns:

```text
Use $github and $release_notes to summarize this change for the release.
```

- One message can reference up to eight skills. Extra or allowlist-hidden references
  return an error.
- A Skill Library slug works as `$<slug>` when it contains a lowercase letter and
  matches one skill. Exact command and skill names take precedence.
- Uppercase variables such as `$HOME`, `$PATH`, and `$EDITOR` stay ordinary text;
  use `$home`, `$path`, or `$editor` for skills with those names.
  Escape a reference as `\$name` to keep it literal.
- `/release_notes ...` is the standalone command form on channels. It can call a tool
  directly when the skill declares `command-dispatch: tool`.
- Turning off a skill for one chat also turns off its `$` reference there.
- In the New session composer, selecting a registered project adds its `skills/` and
  `.agents/skills/` entries.
- Skills with `disable-model-invocation: true` appear in the picker but not in the
  model's prompt.

## Create a skill

<Steps>
  <Step title="Create the skill directory">
    ```bash
    mkdir -p ~/.openclaw/workspace/skills/hello-world
    ```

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

    If the skill is missing or you continue an existing session, start a new one with
    `/new` or run `openclaw gateway restart`.

  </Step>

  <Step title="Test it">
    ```bash
    openclaw agent --message "give me a greeting"
    ```

    Or ask in chat. Use `/skill hello-world` to invoke it by name.

  </Step>
</Steps>

Tell the model _what_ to do, not how to be an AI. If the skill uses `exec`, do not let
untrusted input inject commands. Check [clawhub.ai](https://clawhub.ai) before building
from scratch.

<a id="skillmd-format" />

## SKILL.md format

OpenClaw follows the [AgentSkills](https://agentskills.io) spec. Frontmatter is parsed
as YAML, or as single-line `key: value` pairs if YAML fails. `metadata` can be a JSON5
object or a YAML mapping.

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

Use `{baseDir}` in the body to reference files in the skill directory, for example
`{baseDir}/scripts/run.sh`.

## Gating

`metadata.openclaw` in the frontmatter controls when a skill is eligible. A skill
without it is always eligible unless disabled.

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

| Key                  | Type                                            | Description                                                                                                                |
| -------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `always`             | boolean                                         | Include whenever `os` matches, bypassing `requires.bins`, `requires.anyBins`, `requires.env`, `requires.config`.           |
| `emoji`              | string                                          | macOS Skills UI emoji.                                                                                                     |
| `homepage`           | string                                          | macOS Skills UI website.                                                                                                   |
| `os`                 | `("darwin" \| "macos" \| "linux" \| "win32")[]` | Hard platform filter on the local host or a connected remote runtime. `always` does not override it. `macos` = `darwin`.   |
| `requires.bins`      | string[]                                        | Each binary must exist on `PATH`.                                                                                          |
| `requires.anyBins`   | string[]                                        | At least one binary must exist on `PATH`.                                                                                  |
| `requires.env`       | string[]                                        | Each env var must exist in the process or be provided via config.                                                          |
| `requires.config`    | string[]                                        | Each `openclaw.json` path must be truthy.                                                                                  |
| `primaryEnv`         | string                                          | Env var name associated with `skills.entries.<name>.apiKey`.                                                               |
| `skillKey`           | string                                          | Key to use under `skills.entries` instead of the skill name.                                                               |
| `install`            | object[]                                        | CLI installer recipes (brew / node / go / uv / download).                                                                  |
| `pluginDependencies` | object                                          | [Exact required plugin releases](/plugins/manifest/package-json#plugin-requirements), reviewed together in the Control UI. |

If a skill is installed but missing for an agent, run
[`openclaw skills check`](/cli/skills#commands).

<Note>
  OpenClaw does not read the pre-July 2026 `metadata.clawdbot` block. Rename it
  to `metadata.openclaw` to use gates and installer hints.
</Note>

### Installer specs

Installer specs support CLI installation and grouped Control UI review:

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

- **Selection:** with several installers, the Gateway picks Homebrew → uv → configured
  node manager → go → download. If all are `download`, OpenClaw lists each entry. Specs
  accept `os: ["darwin"|"macos"|"linux"|"win32"]`.
- **Node:** uses `skills.install.nodeManager` (default npm; npm / pnpm / yarn / bun).
- **Homebrew:** OpenClaw does not install Homebrew. Without `brew` in a Linux container,
  brew-only installers are hidden; use a custom image or install the dependency yourself.
- **Go:** requires Go 1.21 or newer. If `go` is missing, OpenClaw installs it with
  Homebrew, or with `apt-get` on Linux (as root or with passwordless `sudo`). Binaries go
  to an OpenClaw-managed bin directory, not your `GOBIN`.
- **Download:** `url` (required), `sha256` (optional 64-character hex digest), `archive`
  (`tar.gz` | `tar.bz2` | `zip`), `extract` (default: auto for archives),
  `stripComponents`, `targetDir` (default: `~/.openclaw/tools/<skillKey>`). Downloads are
  capped at 256 MiB.
- **Sandboxes:** `requires.bins` is checked on the **host**. A sandboxed agent also needs
  the binary **inside the container**: use
  `agents.defaults.sandbox.docker.setupCommand` or a custom image. `setupCommand` runs
  once after container creation and needs network egress, a writable root FS, and a root
  user.

## Config overrides

Enable, disable, and configure skills under `skills.entries` in
`~/.openclaw/openclaw.json`. For example, the bundled `coding-agent` skill is opt-in: set
`skills.entries.coding-agent.enabled: true`.

`skills.entries.<key>.env` and `apiKey` reach commands and CLI backends that the agent run
starts on the **host**. They do not reach the sandbox or change the Gateway process. Keep
secrets out of prompts and logs.

See [Skills config](/tools/skills-config#per-skill-entries-skills-entries) for every key
and [sandboxed env vars](/tools/skills-config#sandboxed-skills-and-env-vars) for passing
secrets into a sandbox.

## Skill Workshop

[Skill Workshop](/tools/skill-workshop) lets an agent save and update its own skills.
Every change applies immediately, is announced, and can be undone.

```bash
openclaw skills workshop list
openclaw skills workshop changes
openclaw skills workshop show hello-world
openclaw skills workshop archive hello-world --reason "Replaced by greeting"
openclaw skills workshop restore hello-world
```

See [`openclaw skills workshop`](/cli/skills#skill-workshop) for every option.

## Installing from ClawHub

[ClawHub](https://clawhub.ai) is the public skills registry.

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

- Installs go to the workspace `skills/` directory. `--global` installs to
  `~/.openclaw/skills` for all local agents, subject to allowlists.
- Git and local installs expect `SKILL.md` at the source root. `--as <slug>` overrides the
  name. `openclaw skills update` covers ClawHub installs only; reinstall Git or local
  sources to refresh them.
- ClawHub tracking uses `.clawhub/lock.json` in the workspace and `.clawhub/origin.json` in
  each skill. Rename a pre-July 2026 `.clawdhub` directory to `.clawhub` before updating,
  and merge any existing metadata.
- `verify` checks the `clawhub.skill.verify.v1` trust envelope and exits non-zero on
  failure. ClawHub pages also show scan results; publishers can request a rescan with
  `clawhub skill rescan @owner/<slug>`.
- Gateway clients can install a private zip with `skills.upload.begin`,
  `skills.upload.chunk`, and `skills.upload.commit`, then
  `skills.install({ source: "upload", ... })`. This requires
  `skills.install.allowUploadedArchives: true`.

<a id="publishing-to-clawhub" />

### Publish to ClawHub

<a id="ensure-your-skillmd-is-complete" />

Set `name`, `description`, any `metadata.openclaw` gating fields, and optionally
`homepage`. Then:

```bash
npm i -g clawhub
clawhub login
clawhub skill publish ./path/to/hello-world
```

Add `--version <version>` or `--owner <owner>` to override the inferred values. An owner is
a publisher handle such as `@alice` or `@your-org`. Publishing for an organization needs the
`owner`, `admin`, or `publisher` role. See
[ClawHub — Publishing](/clawhub/publishing) and [ClawHub CLI](/clawhub/cli).

## Security

<Warning>
  Treat third-party skills as **untrusted code**. Read them before enabling.
  Prefer sandboxed runs for untrusted inputs and risky tools. See
  [Sandboxing](/gateway/sandboxing) and [Security](/gateway/security).
</Warning>

- **Symlinks:** workspace, project-agent, and extra-dir skills must resolve inside their
  root unless `skills.load.allowSymlinkTargets` trusts the target. `~/.openclaw/skills` and
  `~/.agents/skills` accept symlinked skill folders, but each `SKILL.md` must stay inside
  its skill directory. `skill-card.md` files must be regular files, at most 256 KiB. See
  [Symlinked skill roots](/tools/skills-config#symlinked-skill-roots).
- **Install policy:** `security.installPolicy` runs a trusted local command before skill
  installs, updates, and dependency installs. The install is blocked when the command does
  not return a valid decision. See
  [Operator install policy](/tools/skills-config#operator-install-policy-security-installpolicy).

## Snapshots and refresh

Each session starts with a snapshot of eligible skills and their prerequisites. Existing
sessions pick up changed skills on their next turn, after a rescan. Managed library skills
keep their revision until you attach or refresh them.

- A rescan runs when you install, update, remove, or edit a skill, change skill config, or
  start the Gateway.
- With `skills.load.watch` enabled (the default), file changes under skill roots also
  trigger a rescan, with a full check every 30 minutes. Set `skills.load.watch: false` to
  turn this off.
- To reload an externally changed skill at once, open Skills and choose Refresh.

**Remote macOS nodes:** if the Gateway runs on Linux and a **macOS node** is connected with
`system.run` allowed, macOS-only skills can be eligible when the node has the required
binaries. The agent runs them with `exec` and `host=node`.

## Search installed skills

Skills that do not fit in the prompt stay available through these tools:

| Tool                                  | Behavior                                                                                                                                                                     |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skills_search({ query, limit? })`    | Searches eligible names, descriptions, and instruction text. Default limit 5, max 20; query 1-1,000 characters. Returns names, locations, short descriptions, and `hasMore`. |
| `skills_read({ name })`               | Loads the complete `SKILL.md` with its location. Instructions omitted from the prompt directory are limited to 256 KiB and rejected if larger.                               |
| `skills_read({ name, relativePath })` | Reads a companion file relative to `SKILL.md`, for example `references/workflow.md`. Local Gateway skills only; UTF-8 text up to 256 KiB.                                    |

- **Scope:** search covers the session's eligible skills, not ClawHub. It does not install
  skills or grant permission to run their commands.
- **Policy:** a `read` grant also permits `skills_read`. An explicit `skills_read` denial
  wins. When reads are denied, search uses metadata only.
- **Partial results:** `coverage` reports `bodyIndexed`, `metadataOnly`, and
  `truncatedBodies`. An empty result with partial coverage does not prove that no skill
  applies.
- **Companion files:** traversal, symlinks, and hardlinks are rejected. Sandbox, remote
  workspace, and node-hosted skills provide instructions only.
- **Tool Search:** in its default `tools` mode, call `dispatch_action` with
  `{"id":"skills_read","args":{"name":"<name>"}}` or
  `{"id":"skills_search","args":{"query":"<query>"}}`.
- **Code Mode:** use `await skills.search(query, limit)`, `await skills.read(name)`,
  `await skills.read(name, relativePath)`, and `await skills.list(offset)` (up to 20
  entries; default offset 0).
- **File access:** with `tools.fs.workspaceOnly`, `read` can still read the selected skill
  directories, without write, list, or exec access.
- **Tool allowlists:** an explicit `toolsAllow: []` run has no skill tools.
- **Remote runs:** remote-exec turns deliver at most 256 skills within the 8 MiB limit.
  Dedicated remote workers do not get the search tools.

## Token impact

Each eligible skill adds about 97 characters plus its `name`, `description`, and `location`
to the system prompt, so keep descriptions short. If the block exceeds
`skills.limits.maxSkillsPromptChars`, OpenClaw shortens or omits descriptions first, then
skills. Run `openclaw skills check` to see the result.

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
