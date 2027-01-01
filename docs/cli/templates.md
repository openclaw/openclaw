---
summary: "Author, inspect, and add Template bundles as ordinary agents"
read_when:
  - You are authoring or validating a CLAW.md manifest
  - You want to add a new agent from a Template
  - You need to understand what remains after deleting that agent
title: "Templates"
---

# `openclaw templates`

A Template is a portable setup for a new OpenClaw agent. It can include
instructions, workspace files, skills, plugins, MCP servers, and automations.

**Adding a Template creates an ordinary agent.** There is no installed Template to
update or remove later. Adding the same Template again creates another agent.
Manage the result with [agent commands](/cli/agents),
[cron commands](/automation/cron-jobs), and the usual plugin and MCP settings.

Browse Templates in the Control UI under **Customize → Templates** (`/templates`).
To turn off browsing and adding, set `gateway.controlUi.experimental.templates` to
`false`. Local authoring keeps working.

## Command reference

| Command                              | Purpose                                                                           |
| ------------------------------------ | --------------------------------------------------------------------------------- |
| `templates add <source>`             | Create a new agent and install its requirements.                                  |
| `templates inspect <source>`         | Show what a local package or `CLAW.md` contains.                                  |
| `templates create [path]`            | Create a minimal local Template project.                                          |
| `templates validate [path]`          | Validate project inputs and package contents.                                     |
| `templates dev [path]`               | Build and preview locally without installing.                                     |
| `templates build [path] --out <tgz>` | Build a package. Refuses to overwrite a file.                                     |
| `templates draft <workspace>`        | Create an empty private draft in a workspace.                                     |
| `templates release <agent-id>`       | Release [earlier Template ownership records](#agents-from-the-earlier-lifecycle). |

All commands accept `--json`, whose format is experimental. Validation errors,
blocked requirements, and failed or partial additions exit `1`.

<a id="inspect-and-preview"></a>
<a id="inspect-and-add"></a>

## Add a Template

```bash
openclaw templates add @openclaw/api-integration-engineer --dry-run --json
openclaw templates add @openclaw/api-integration-engineer
openclaw templates add ./incident-triage
```

The source is a ClawHub reference (`@publisher/slug`), a local package directory,
or a `CLAW.md` file. A matching local path wins over a ClawHub name; write `./name`
to be explicit.

| Flag                         | Description                                                               |
| ---------------------------- | ------------------------------------------------------------------------- |
| `--dry-run`                  | Preview the version, digest, requirements, and warnings. Creates nothing. |
| `--agent-id <id>`            | Use this unused agent ID, or continue an agent that a failed Add kept.    |
| `--workspace <path>`         | New workspace path. Only when no Gateway is running.                      |
| `--accept-capabilities`      | Accept the listed plugin capabilities. Review them first.                 |
| `--acknowledge-clawhub-risk` | Accept ClawHub trust warnings. Review them first.                         |
| `--json`                     | Machine-readable output.                                                  |

With a running Gateway, Add runs there. It needs operator-admin authority, chooses
the workspace itself, and a local path must exist on the Gateway host. Without a
Gateway, Add works offline and does not start scheduled jobs.

- Approving a Template does not approve its skills and plugins. Their warnings need
  their own acknowledgement.
- Add never overwrites an existing agent, workspace, plugin, or MCP server. A
  different existing plugin or MCP configuration is reported as a conflict.
- Automations start paused when a plugin needs setup or a required environment
  variable, header, or sign-in is missing. Finish setup, then enable them yourself.
- If no model is configured, Add still finishes. Configure one in
  **Settings → Models**, then open the agent's chat.

If Add reports a partial result or loses its connection, check the agent list
before you retry. If a running Gateway kept the agent, fix the error and continue with it:

```bash
openclaw templates add <source> --agent-id <id>
```

<a id="add-an-unpublished-local-project-to-a-running-gateway"></a>

Adding a local project needs no publication or restart. ClawHub does not scan local
content, so review it yourself.

### Add from the Control UI

**Add** has no preview. It opens the new agent's chat and creates the agent. A
Template that ClawHub flagged shows a warning and **Add anyway** first.

The first conversation greets you and lists what still needs attention:
automations (created **paused**), MCP sign-ins under **Settings → MCP**, missing
plugins, and anything that failed. Plugins from ClawHub are never installed or
enabled for you.

- **Retry setup** repeats the first conversation. It does not create the agent
  again or reinstall anything.
- **Check setup status** only checks progress.
- If the Template cannot be downloaded or its files cannot be written, the new
  agent is removed and the Template card shows the error.
- If a skill, plugin, or MCP server fails, the agent is kept without it. Continue
  in that chat instead of adding another copy.

Automations use the time zone of the device that added the Template, or the
Template's own zone if the device reports none.

### Import a Template archive in the Control UI

Open **Customize → Templates**, click **+ Import**, and select a `.tgz` built with
`openclaw templates build`. Limits are 1 MiB compressed, 8 MiB extracted, and 4,096
entries. Review the contents, then confirm **Import**. The origin of a local file is
not verified. Operator-admin authority is required.

### Add through the setup helper

An agent can ask the `openclaw` setup helper to install a published Template. This
follows the session's approval policy for setup changes. Trust warnings always need
a human, even under Full Access.

### Gateway API

| Method                 | Use                                                                                                                                                             |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `templates.add.plan`   | Preview. `source` can be `{ kind: "local", path: "/absolute/project" }` or `{ kind: "upload", archiveBase64: "..." }`. Returns `planIntegrity`.                 |
| `templates.add.apply`  | Apply. Pass the same source, `planIntegrity`, and the required acknowledgements.                                                                                |
| `templates.add.status` | `{ requestId, agentId }`: returns `running`, `settled`, `rejected`, or `unknown`. `unknown` does not mean that it is safe to add again. Needs `operator.admin`. |

Schedules in responses are `{ cron, timezone }` or `{ everyMs }`. Delivery is
`owner` for converted heartbeat jobs and `none` for declared automations. A
previewing client without `operator.admin` does not see dependency install-policy
warnings.

## Create with an agent

Choose **Create template** from an agent's sidebar menu, or ask the agent to save
itself as a template. You can also describe a new Template that is not this agent.
Review needs an administrator connection and a workspace on the Gateway host.

| Copied                                    | Left out                                                     |
| ----------------------------------------- | ------------------------------------------------------------ |
| Startup instructions                      | Conversations and memory                                     |
| `scripts/` folder                         | `USER.md`, `HEARTBEAT.md`, hidden files                      |
| Eligible workspace skills                 | Ordinary project files                                       |
| Exact published plugin and skill versions | Values of secrets, variables, and headers                    |
| Active, portable scheduled jobs           | Jobs with active hours or other limits that cannot be copied |
| Portable MCP connections                  | Local MCP scripts and non-HTTPS servers                      |

1. Select **Preview** on the draft card to see the exact files and requirements.
   Warnings list what was dropped. To change something, ask the agent, then review
   again.
2. Check the text for personal details. OpenClaw rejects known private paths and
   credential-like text, but it cannot find everything.
3. Select **Sign in** if you are signed out of ClawHub.
4. Select **Publish**. The card shows **Pending** while ClawHub checks it, then
   **Published**.

The agent's portrait is included when it is a local PNG, JPEG, GIF, WebP, or
self-contained SVG of at most 2 MiB. If the image fails review, ask the agent to
remove it.

Scripts in a published Template are not installed automatically. The recipient
opens **Settings → Agents → Files → Optional scripts**, selects **Review script**,
then **Turn on script** only if they trust it.

## Author locally

```bash
openclaw templates create ./incident-triage
openclaw templates validate ./incident-triage
openclaw templates dev ./incident-triage
openclaw templates build ./incident-triage --out ./incident-triage-1.0.0.tgz
```

`create` accepts `--name` and `--agent-id`, and needs an empty directory. `dev`
does not contact ClawHub, so requirements that need online checks show as blockers.

A package contains `package.json` and `CLAW.md` at its root, plus the files that
`CLAW.md` names. Package scripts and lifecycle hooks are rejected.

```json
{
  "name": "@acme/incident-triage-template",
  "version": "1.0.0",
  "type": "module",
  "openclaw": { "template": "CLAW.md" }
}
```

For a new Template, omit `agent.tools` unless the user explicitly asks to change
which tools the agent can use. The agent inherits the receiving Gateway's tool
settings. A request to run browser tests and save a report describes the job,
not a request for an allowlist or denylist. Put the job in the instructions.

`CLAW.md` starts with YAML. The text below it becomes the new agent's `SOUL.md`:

```md
---
schemaVersion: 1
agent:
  id: incident-triage
  name: Incident triage
categories: [operations, research]
workspace:
  bootstrapFiles: {}
skills: []
plugins: []
mcpServers: {}
automations: []
---

# Incident triage

Review incoming incidents, identify severity and ownership, and leave
a concise handoff with evidence.
```

| Key           | Description                                                                                                                          |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `agent`       | Agent `id`, `name`, and settings. See [Agent settings](#agent-settings).                                                             |
| `categories`  | Optional. One to three lowercase slugs for the catalog.                                                                              |
| `workspace`   | `bootstrapFiles` and `files` to copy from the package into the workspace.                                                            |
| `skills`      | Each entry has either `path` (a folder in the package) or `ref` and an exact ClawHub `version`.                                      |
| `plugins`     | Same form as `skills`.                                                                                                               |
| `mcpServers`  | MCP servers. `timeout` and `connectTimeout` are in seconds. List required HTTP headers in `headerInputs`, such as `[Authorization]`. |
| `automations` | Scheduled jobs.                                                                                                                      |

A fuller example:

```yaml
workspace:
  bootstrapFiles:
    AGENTS.md:
      source: workspace/AGENTS.md
  files:
    - source: workspace/reference/policy.md
      path: reference/policy.md
skills:
  - path: skills/incident-checklist
  - ref: incident-triage
    version: 1.0.0
plugins:
  - ref: "@acme/audit-plugin"
    version: 2.0.0
mcpServers:
  statuspage:
    command: npx
    args: ["--yes", "@acme/statuspage-mcp@1.0.0"]
    env:
      STATUSPAGE_TOKEN: "${STATUSPAGE_TOKEN}"
automations:
  - id: daily-summary
    name: Daily incident summary
    schedule: { cron: "0 9 * * *", timezone: UTC }
    session: main
    message: Summarize active incidents.
```

Never put a secret value in a Template. Use a reference such as
`"${STATUSPAGE_TOKEN}"`; the person who adds it supplies the value. Everything you
select becomes public content when you publish.

### Automations

- `session` is required: `main` uses the agent's main conversation, `isolated` uses
  a separate one.
- `enabled: false` installs the job disabled.
- Cron schedules have five fields.
- `delivery` is ignored. Set channel delivery after adding.

`agent.heartbeat` or a `HEARTBEAT.md` file (UTF-8, at most 256 KiB) becomes ordinary
interval automations. Adding from the Control UI does not convert
`agent.heartbeat`.

### First-run instructions

An optional `BOOTSTRAP.md` at the package root tells the agent what to ask in its
first conversation, such as a repository or time zone. Have it update and enable
the automation you declared, not create a second one.

<a id="bundled-skills"></a>
<a id="optional-scripts-in-public-templates"></a>

### Bundled skills and scripts

A bundled skill folder needs a valid `SKILL.md` at its root. Skill and plugin
folders may contain only regular files, no links. Limits: 1 MiB per file, 20 MiB in
total, 4,096 files, and 16 directory levels. `CLAW.md` may be 1 MiB and
`package.json` 256 KiB.

To ship optional scripts, put them under `template-scripts/`. For example,
`template-scripts/scripts/brief.py` becomes `scripts/brief.py` when the recipient
turns it on.

### Agent settings

`agent` accepts `groupChat`, `sandbox`, `tools`, `memory`, `heartbeat`,
`humanDelay`, and an optional preferred `model`:

```yaml
agent:
  id: incident-triage
  model: anthropic/claude-sonnet-4-5
  sandbox: { mode: all, workspaceAccess: ro }
  memory: { search: { enabled: false } }
```

- If the `provider/model` is not available on the receiving Gateway, the agent uses
  the Gateway's default model.
- A Template cannot set providers, credentials, delegate agents, `tools.exec`, or
  `tools.message`. Set those after adding, for example with
  `openclaw config set agents.entries.<id>.tools.exec ...`.

#### Advanced: tool policy

Only set `agent.tools` for an explicit policy request, such as “deny shell
access.” Don't infer tool lists from the agent's role or its skills. An allowlist
can exclude tools the receiving Gateway would otherwise provide. The Gateway's
own restrictions still apply.

To override [Tool Search](/tools/tool-search) for the new agent, set
`agent.tools.toolSearch` to `true` or `false`. Older Gateways that don't
recognize this field reject the Template.

### Welcome description and conversation starters

These appear on the agent's new-chat page when there are no recent chats:

```yaml
agent:
  id: project-briefing
  description: Follows your repositories and briefs you on meaningful changes.
  recommendedPrompts:
    - Set up a repository
    - Brief me on recent changes
    - Show my tracked projects
```

Use at most three prompts of up to 128 characters. OpenClaw 2026.11.4 and older
reject `recommendedPrompts`. See
[agent welcome settings](/gateway/config-agents/entries-and-multi-agent#chat-welcome).

### Rejected keys

| Rejected                               | Use instead            |
| -------------------------------------- | ---------------------- |
| `package.json` key `openclaw.claw`     | `openclaw.template`    |
| JSON manifest                          | `CLAW.md`              |
| `cronJobs`                             | `automations`          |
| `packages`                             | `skills` and `plugins` |
| `profiles`, `metadata.openclaw.config` | `agent`                |

If a file is reported as not valid UTF-8, save it as UTF-8 and retry.

## Remove the agent

```bash
openclaw agents delete incident-triage
```

This removes the agent, its workspace, and its automations, including anything you
added later. Shared plugins and MCP servers stay; remove them separately.

## Agents from the earlier lifecycle

Agents created by the older `claws add` or `claws migrate` commands stop running
when their configuration changes. The error names the agent. Undo the change, or
release the agent:

```bash
openclaw gateway stop
openclaw templates release <agent-id>
openclaw gateway start
```

For a configured agent, release keeps its data and tool settings and makes it an
ordinary agent. If the agent is no longer configured, use the same command to
clear its remaining Template ownership records. Release only removes Template
ownership and consent records; any remaining workspace, sessions, plugins, MCP
servers, and automations stay. It does not restore resources previously deleted
with the agent. It asks for confirmation; use `--yes` in scripts. Release refuses
while the Gateway is running or if the selected agent has an unfinished deletion,
even if the agent is still configured. The Gateway may resume that deletion on
startup.

## Related

- [Agents and Templates](/concepts/agents-and-templates)
- [Agents](/cli/agents)
- [Skills](/tools/skills)
- [Plugins](/tools/plugin)
- [Cron jobs](/automation/cron-jobs)
- [MCP configuration](/gateway/config-extensions#mcp)
