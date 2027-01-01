---
title: "Skills"
sidebarTitle: "Skills"
summary: "Skills teach your agent how to use tools. Learn how to write, install, share, and restrict them."
read_when:
  - Creating, adding, or modifying skills
  - Changing skill gating, allowlists, or load rules
  - Checking which skill wins when names collide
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

If a session runs in a different workspace, OpenClaw also loads that workspace's `skills/` and
`.agents/skills/` at the lowest precedence. It does not load skills from a parent repository.

You can group skills in subfolders, up to 6 levels deep. A skill's name, slash command, and allowlist
entry come from its `name` field, or from the directory name when `name` is missing. A Git or local skill
installed with `--as` uses that name instead.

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

On a shared Gateway, each signed-in operator can keep a personal skill library. It does not need
permission to change workspace skills or Gateway configuration. Open **Plugins → Skills → My skills** to
create a skill, import a `SKILL.md` or ZIP file, or add one from ClawHub. You can also
[ask the agent](/tools/skill-workshop/personal-library).

You need an authenticated [Gateway profile](/concepts/user-model). A shared token does not identify a
person.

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

Saving publishes a new revision. If someone else saved first, your edit fails with a conflict. You can
roll back to a kept revision.

New sessions use the latest revisions. An existing session keeps the revisions it has until you attach or
refresh the skill. A new session selects up to 64 enabled library skills, personal skills first.

| Limit                     | Value                                  |
| ------------------------- | -------------------------------------- |
| Files per skill           | 256                                    |
| Size per file / per skill | 1 MiB / 8 MiB                          |
| Skill files per turn      | 8 MiB total                            |
| Unfinished ZIP uploads    | 16 per Gateway profile, 32 per Gateway |
| Upload expiry             | 1 hour after it begins                 |

Do not edit library files on disk. Use the Control UI, the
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

An allowlist does not limit what the agent can do in a shell. If the agent can use `exec`, restrict it with
sandboxing, a separate OS user, or exec allowlists.

## Plugins and skills

Plugins can include skills, listed as `skills` directories in `openclaw.plugin.json`. They load when the
plugin is enabled, at the lowest precedence. If plugin skills are missing, increase
`skills.limits.maxSkillsLoadedPerSource`.

Plugin authors can gate a skill with `metadata.openclaw.requires`. For channel plugins with several
accounts, gate on the channel (for example, `channels.discord`), not on a token field. See
[Plugins](/tools/plugin).

## Reference a skill in a prompt

Type `$` in the Control UI composer to search the agent's skills. `$` references from
authorized senders also work on every channel and in Gateway, CLI, and webhook agent
turns:

```text
Use $github and $release_notes to summarize this change for the release.
```

- One message can reference up to eight skills. More, or a skill the agent cannot use, returns an error.
- Uppercase variables such as `$HOME` and `$PATH` stay ordinary text. To keep another word literal, write
  `\$name`.
- A [Skill Library](#personal-skills-on-a-shared-gateway) slug works as `$<slug>` when it matches one
  skill.
- `/release_notes ...` runs a skill as a command on channels.
- Turning off a skill for one chat also turns off its `$` reference there.
- Skills with `disable-model-invocation: true` appear in the picker but not in the model's prompt.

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

Tell the model _what_ to do, not how to be an AI. If the skill uses `exec`, do not let untrusted input
inject commands.

<a id="skillmd-format" />

## SKILL.md format

OpenClaw follows the [AgentSkills](https://agentskills.io) spec. `metadata` can be a JSON5 object or a YAML
mapping.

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

| Key                | Type                                            | Description                                                                                                                                                                 |
| ------------------ | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `always`           | boolean                                         | Include whenever `os` matches, bypassing `requires.bins`, `requires.anyBins`, `requires.env`, `requires.config`.                                                            |
| `emoji`            | string                                          | Emoji shown in the macOS Skills UI.                                                                                                                                         |
| `homepage`         | string                                          | URL shown as "Website" in the macOS Skills UI.                                                                                                                              |
| `os`               | `("darwin" \| "macos" \| "linux" \| "win32")[]` | Hard platform filter on the local host or a connected remote runtime. `always` does not override it. `macos` = `darwin`.                                                    |
| `requires.bins`    | string[]                                        | Each binary must exist on `PATH`.                                                                                                                                           |
| `requires.anyBins` | string[]                                        | At least one binary must exist on `PATH`.                                                                                                                                   |
| `requires.env`     | string[]                                        | Each env var must exist in the process or be provided via config.                                                                                                           |
| `requires.config`  | string[]                                        | Each `openclaw.json` path must be truthy.                                                                                                                                   |
| `primaryEnv`       | string                                          | Env var name associated with `skills.entries.<name>.apiKey`.                                                                                                                |
| `skillKey`         | string                                          | Key to use under `skills.entries` instead of the skill name.                                                                                                                |
| `install`          | object[]                                        | Installer specs for the macOS Skills UI (brew / node / go / uv / download).                                                                                                 |
| `sandboxRuntime`   | `"node"`                                        | Verified bundled helpers only; see [sandbox runtimes](/gateway/sandboxing/images-and-setup#bundled-javascript-helpers-in-existing-sandboxes). Host invocation is unchanged. |

If a skill is installed but missing for an agent, run
[`openclaw skills check`](/cli/skills#commands).

<Note>
  OpenClaw does not read the pre-July 2026 `metadata.clawdbot` block. Rename it
  to `metadata.openclaw`. Until you do, its gates and installer hints are ignored.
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

Enable, disable, and configure skills under `skills.entries` in `~/.openclaw/openclaw.json`. For example, to
use the bundled `coding-agent` skill, set `skills.entries.coding-agent.enabled: true`.

`skills.entries.<key>.env` and `apiKey` apply to **host** runs, not to sandboxes. See
[Skills config](/tools/skills-config#per-skill-entries-skills-entries) for every key and
[sandboxed env vars](/tools/skills-config#sandboxed-skills-and-env-vars) for sandbox secrets.

## Skill Workshop

[Skill Workshop](/tools/skill-workshop) lets an agent save and update its own skills. You can undo every
change. To manage them from a terminal, see [`openclaw skills workshop`](/cli/skills#skill-workshop).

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
- Git and local installs need `SKILL.md` at the source root. `--as <slug>` overrides the name,
  so you can install two skills that share a name.
  `openclaw skills update` covers ClawHub installs only, so reinstall Git and local skills to update them.
- If the workspace or a skill has a `.clawdhub` directory, rename it to `.clawhub` before you update, and
  merge any existing metadata.
- `verify` exits non-zero on failure. Publishers can request a new scan with
  `clawhub skill rescan @owner/<slug>`.
- Gateway clients can install a private zip with `skills.upload.begin`, `skills.upload.chunk`, and
  `skills.upload.commit`, then `skills.install({ source: "upload", ... })`. This requires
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

- **Symlinks:** a workspace, project-agent, or extra-dir skill must not point outside its directory unless you
  trust the target. See [Symlinked skill roots](/tools/skills-config#symlinked-skill-roots).
- **Install policy:** `security.installPolicy` runs your own check before skill installs and updates. See
  [Operator install policy](/tools/skills-config#operator-install-policy-security-installpolicy).

## Snapshots and refresh

Detected skill changes apply on the next turn. Managed library skills
keep their revision until you attach or refresh them.

The agent reuses skill instructions it already read in the conversation. After you edit a skill, ask the agent
to read it again or start a new session.

OpenClaw looks for changes when you install, update, remove, or edit a skill, change skill config, or start the
Gateway. With `skills.load.watch` enabled (the default), it also watches the skill files.
File edits usually appear within seconds. If one is missed, OpenClaw can take up to 30 minutes to notice it.
To reload the skill list at once, open Skills in the Control UI and choose Refresh. Refresh does not make the agent reread
instructions already in the conversation.

**Remote macOS nodes:** if the Gateway runs on Linux and a **macOS node** is connected with
`system.run` allowed, macOS-only skills can be eligible when the node has the required
binaries. The agent runs them with `exec` and `host=node`.

## Search installed skills

Skills that do not fit in the prompt stay available through these tools:

| Tool                                  | Behavior                                                                                                                                                              |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skills_search({ query, limit? })`    | Searches names, descriptions, and instructions. Default limit 5, max 20; query 1-1,000 characters. Returns names, locations, short descriptions, and `hasMore`.       |
| `skills_read({ name })`               | Loads the complete `SKILL.md`, up to 256 KiB.                                                                                                                         |
| `skills_read({ name, relativePath })` | Reads a companion file, for example `references/workflow.md`. Local Gateway skills only; UTF-8 text up to 256 KiB. Symlinks and paths outside the skill are rejected. |

- Search covers the skills the session can use, not ClawHub.
- Allowing `read` also allows `skills_read`, unless you deny `skills_read`. When reads are denied, search does
  not look inside the instructions.
- If `coverage` shows that some skills were searched only in part, an empty result does not prove that no skill
  applies.
- With `tools.fs.workspaceOnly`, `read` can still read the skill directories.
- A run with `toolsAllow: []` has no skill tools. Dedicated remote workers do not have the search tools.
- In [Code Mode](/tools/code-mode), use `await skills.search(query, limit)`, `await skills.read(name)`,
  `await skills.read(name, relativePath)`, and `await skills.list(offset)`. In
  [Tool Search](/tools/tool-search), call `dispatch_action` with
  `{"id":"skills_search","args":{"query":"<query>"}}` or `{"id":"skills_read","args":{"name":"<name>"}}`.

## Token impact

Each skill adds about 97 characters plus its `name`, `description`, and `location` to the system prompt, so keep
descriptions short. Above `skills.limits.maxSkillsPromptChars`, OpenClaw shortens descriptions first and then
leaves out skills. Run `openclaw skills check` to see the result.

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
