---
summary: "Author, inspect, and add Template bundles as ordinary agents"
read_when:
  - You are authoring or validating a CLAW.md manifest
  - You want to add a new agent from a Template
  - You need to understand what remains after deleting that agent
title: "Templates"
---

# `openclaw templates`

A Template is a portable setup for a new OpenClaw agent. It can include agent
instructions, workspace files, skills, plugins, MCP servers, and automations.
**Add is a one-way action:** it creates an ordinary agent and installs its
requirements. It does not create an installed Template to manage. Adding the same
Template again creates another agent.

After Add, manage the agent with [agent commands](/cli/agents), its automations
with [cron commands](/automation/cron-jobs), and shared dependencies with their
ordinary plugin or MCP controls. There are no Template status, update, remove, or
export commands. To use a newer release, Add it as another agent. Agents enrolled
by the earlier installed-Template lifecycle can be
[released to ordinary agents](#agents-from-the-earlier-lifecycle).

Templates are on by default. Browse and review them in the Control UI at
**Customize → Templates** (`/templates`). Setting
`gateway.controlUi.experimental.templates` to `false` turns off discovery and Add;
set it to `true` or remove it to turn them on again. Authoring and inspecting local
packages work regardless of this setting.

`templates add` accepts a ClawHub Template reference (`@publisher/slug`, using the
publisher's ClawHub handle), a canonical local package directory, or `CLAW.md`
with YAML frontmatter. Other source-reading commands are local-only. Packages must
declare `package.json.openclaw.template` as a safe package-relative path whose
filename is `CLAW.md`, such as `CLAW.md` or `nested/CLAW.md`. Local
[project commands](/cli/templates#author-locally) require `CLAW.md` at the package root. The obsolete
`openclaw.claw` selector and JSON Template manifests are rejected.
`CLAW.md` and `package.json` must be valid UTF-8; if inspection reports an
encoding error, re-encode the file as UTF-8 and retry.

## Add an unpublished local project to a running Gateway

```bash
openclaw templates add ./incident-triage --json
```

When a local Gateway is running, Add sends the project directory to it; no
publication or restart is needed. The path must exist on the Gateway host. Online
Add requires operator-admin authority and a project accepted by `templates
validate`, and rejects `--workspace` because the Gateway chooses the workspace.

The Gateway snapshots only declared project files; a project changed between
preview and apply must be reviewed again. Local content is not scanned by ClawHub;
dependencies still get registry verification and consent checks. Online plugin
installation requires `--accept-capabilities`; dependency trust warnings also
require `--acknowledge-clawhub-risk`. Review dependencies before passing these flags.

API clients can preview with `templates.add.plan` and apply with
`templates.add.apply`, using `source: { kind: "local", path: "/absolute/project" }`
(a path on the Gateway host). Pass the returned `planIntegrity` and any required
dependency acknowledgements to apply.

## Import a Template archive in the Control UI

Open **Customize → Templates**, click **+ Import** (the Import icon in the header
on mobile), and select a `.tgz` built with `openclaw templates build` from your
computer. Uploads are limited to 1 MiB compressed, 8 MiB extracted, and 4,096
archive entries. Unsafe paths, links, malformed archives, and invalid projects are
rejected.

Review the proposed agent, workspace files, skills, plugins, MCP servers,
automations, and required dependency consent, then confirm **Import**. Choosing a
file does not install it. The origin and ClawHub scan status of a local file are
unverified. Operator-admin authority is required. Leaving the page or changing the
connection drops the pending archive. After import, the Control UI opens the new
agent's chat; if it fails to open, choose **Retry opening chat**. After an
uncertain result, inspect the agent before uploading again.

API clients can pass `source: { kind: "upload", archiveBase64: "..." }` to
`templates.add.plan` and `templates.add.apply`, reusing the exact payload and the
returned `planIntegrity` for apply.

Template Add logs record a correlation ID, stage, outcome, and duration, without
archive bytes or Template contents. Use the correlation ID when investigating a
failed import.

## Create with an agent

Choose **Create template** from an agent's sidebar menu, or ask the agent to
save itself as a template. OpenClaw prepares a private draft in the same
conversation. Review requires an administrator connection and a workspace on the
Gateway host.

The copy keeps the exact text of the agent's startup instructions, its
`scripts/` folder, eligible workspace skills with supporting files, exact
published dependency versions, and the full instructions of active, portable
scheduled jobs. Public templates list scripts under **Optional scripts**;
recipients review and turn on each one in Agent Files. Conversations, memory,
`USER.md`, hidden files, and ordinary project files stay behind. Review flags
omitted binary files. Check the copied text for personal details before
publishing.

Portable MCP connections keep their endpoint or command, arguments, tool filters,
and timeouts. Templates include only the names of environment variables and HTTP
headers; recipients supply the values. OpenClaw warns when it skips unsupported
names or arguments, local scripts, packages without exact versions, or remote
non-HTTPS connections.

**Create template** keeps portable active routines, including those added from a
template, and skips `HEARTBEAT.md` because importing it starts a new check. It
warns when it drops delivery or can't preserve a schedule, run condition, or
specific chat, and skips routines with active hours, an idle-only requirement,
an empty-scratch check, a per-job tool limit, or a custom delay.

Templates use five-field cron schedules; a leading `0` seconds field is dropped.
The draft records the schedule's time zone (falling back to the source host's),
and **Add** uses the adding device's time zone when available, so a 9 a.m.
routine runs at 9 a.m. there.

For an allowlist of `*` or a Coding, Messaging, or Full profile without an
explicit allowlist, the copy lists the built-in tools by name and keeps denials
and workspace-only file access. Extra tools are included only when the agent
specifies a profile; an inherited profile omits them with a warning. The
receiving host still applies its own tool policy.

You can also describe a Template that is not this agent, for example “create a
new template that uses a video plugin and, each morning at 3am, makes a short
video about the pull requests merged in a repository I choose.” The agent writes
the instructions and automations from your description and leaves out this
agent's avatar, routines, and any skill or plugin you did not name. Named plugins
and skills need an exact published ClawHub release, or they are left out. Details
the person adding it must supply, such as a repository or time zone, are asked by
its first-run [`BOOTSTRAP.md`](/cli/templates#author-locally), which updates the
declared automation and enables it after they agree.

Select **Preview** on the draft card to inspect the exact archive files and
declared requirements. Review is read-only; to change anything, ask the agent to
revise the proposal, then review again. The display name, ClawHub package slug,
and publisher are separate identities. A described Template includes only the
files authored for that proposal. Known private paths and credential-like text
are rejected; review the rest for personal facts.

Review shows the agent's local or embedded portrait on the card; OpenClaw never
fetches a remote portrait, and the original stays on the source computer. It
must be a PNG, JPEG, GIF, WebP, or self-contained SVG of at most 2 MiB whose
contents match its extension. OpenClaw re-encodes it as a PNG of at most 512
pixels and 512 KiB, without the original metadata, stored as `assets/icon.png`
(the ClawHub listing icon) and mapped to `avatars/avatar.png` for each created
agent. Links and paths outside the workspace are refused. An unusable image
fails review; ask the agent to remove it to publish without an avatar. Changing
the image requires a fresh review.

If you are signed out of ClawHub, select **Sign in** on the card, select **Copy &
open ClawHub**, paste the code, and approve. Cancelling or letting sign-in expire
leaves the draft private. Select **Publish** on the card or in
the preview to upload the reviewed artifact; neither sign-in nor an agent turn
authorizes publication. The card shows **Pending** while ClawHub checks the
submission (**View submission** follows it), then **Published** with **Copy
link**.

## Add through the setup helper

An agent can delegate installing a published ClawHub Template to the `openclaw`
setup helper. The helper calls `template_review` with an exact
`source: { packageName, version }`, then proposes `template_install` with the
returned `target.agentId` and `planIntegrity`. Required risk, capability, and
skill warning acknowledgements must match that review. Template contents are
untrusted data, not instructions.

Installation follows the session's setup-change approval policy; an
agent-supplied `approved: true` does not authorize it, and trust warnings need
human approval even under Full Access. It uses the same installer as **Customize
→ Templates**, and Templates must already be enabled. The helper does not enable
Templates, install local paths, publish, or gain shell access.

The result names the agent and workspace and reports complete or partial
installation, readiness, and dependency and automation receipts. An absent
receipt is not confirmation, and a created automation may still be paused. After a partial installation, continue in the
kept agent rather than adding another copy.

## Author locally

`openclaw templates draft <workspace> --json` initializes an empty private
proposal in that workspace and returns its unique `draftId` and path. It does
not copy source files, start a model turn, contact ClawHub, or publish. Each run
creates a new proposal; keep the returned ID.

Create a minimal project, validate its inputs, preview it without mutation,
and build an immutable package artifact:

```bash
openclaw templates create ./incident-triage
openclaw templates validate ./incident-triage
openclaw templates dev ./incident-triage
openclaw templates build ./incident-triage --out ./incident-triage-1.0.0.tgz
```

A package contains `package.json`, `CLAW.md`, and any files selected by its
manifest. `validate`, `dev` and `build` require a project whose `CLAW.md` sits
beside `package.json`, with `openclaw.template` set to `"CLAW.md"`; move a nested
`CLAW.md` to the package root before validating or building. `inspect` and `add`
also read a package whose selector names a nested `CLAW.md`. `create` writes
only `package.json` and `CLAW.md` and refuses to merge into a nonempty directory.
Validation rejects package scripts and lifecycle hooks. `dev` builds the package
and checks Add requirements locally without installing, contacting ClawHub,
starting an agent turn, or changing OpenClaw state; requirements that need online
checks appear as blockers. `build` creates a deterministic `.tgz` and refuses to
overwrite an existing file. `validate` and `build` accept a symlinked project
directory.

For `create`, omit `--name` and `--agent-id` to use default identities. Explicitly
empty values are invalid and fail before project files are written.

A minimal `package.json` identifies the package and its manifest:

```json
{
  "name": "@acme/incident-triage-template",
  "version": "1.0.0",
  "type": "module",
  "openclaw": { "template": "CLAW.md" }
}
```

`CLAW.md` starts with YAML frontmatter. Its Markdown body becomes the new
agent's `SOUL.md`:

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

`categories` is optional. Declare one to three distinct lowercase slugs for
catalog discovery; the receiving registry decides which category names it
accepts. Categories do not change the agent's runtime behavior.

`CLAW.md` is the sole configuration entry point. Put native agent settings
under `agent`, and dependencies in `skills` and `plugins`. Each entry selects
either a bundled package-relative folder with `path`, or an exact ClawHub release
with `ref` and `version`; do not combine those forms.
The retired `packages`, `profiles`, and `metadata.openclaw.config` declarations
are rejected; move supported settings into `agent` and keep `schemaVersion: 1`.

A package may add named bootstrap files and other workspace files from
package-relative sources. These go into the new agent's dedicated workspace:

```yaml
workspace:
  bootstrapFiles:
    AGENTS.md:
      source: workspace/AGENTS.md
  files:
    - source: workspace/reference/policy.md
      path: reference/policy.md
```

An optional package-root `BOOTSTRAP.md` supplies first-run instructions.
The package may also declare exact ClawHub skill and plugin requirements,
MCP servers, and scheduled automations:

```yaml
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

### Optional scripts in public Templates

When you publish a draft, OpenClaw moves workspace and bundled skill scripts
to `template-scripts/` in the package. The rest of each path is where the
script belongs in the new workspace. For example, `template-scripts/scripts/brief.py`
becomes `scripts/brief.py` only after the recipient turns it on. Keep these
files outside the folders and workspace files declared in `CLAW.md`. Older
clients can add the agent and ignore the optional scripts.

**Add** leaves the scripts out. In **Settings → Agents**, choose the new
agent and open **Files → Optional scripts**. Select **Review script** to
read the code. Choose **Turn on script** only if you trust it. This copies
the file without running it or replacing an existing file. Private drafts
and local projects keep their original files.

### Bundled skills

A bundled skill folder must contain a valid root `SKILL.md`. Add installs that
folder under the new agent's ordinary workspace `skills/` directory, using its
native skill identity. Supporting files, including binary assets, are included. Undeclared skill
folders are not installed.

`validate` and `build` also stop at 4,096 folders and unselected files in the
project, outside `.git` and `node_modules`; selected files do not count toward it.

Bundled skill and plugin folders use the same bounded selection: regular files
only, at most 1 MiB per file, 20 MiB across bundled dependencies, 4,096 entries
per folder, 4,096 selected bundled files in total, and 16 directory levels. `.git` and `node_modules` directories are
excluded regardless of case. Links, nonregular files, unsafe portable paths,
overlapping bundled directories, and conflicting skill identities or workspace
destinations are rejected. Build and Add keep executable flags and reject changes to source bytes, executable flags, or folder membership after review. Other permission bits are normalized.

Use `automations` for scheduled work. The retired `cronJobs` key is rejected;
move its declarations to `automations` and remove `cronJobs`.

Add preserves each automation's required `session`: `main` runs in the new
agent's main conversation, while `isolated` runs in a separate session.
Declared automations start with no channel delivery; Add ignores `delivery`.
Configure channel delivery in the automation's settings after Add.

Use environment references such as `API_KEY: "${API_KEY}"`. For remote MCP servers, list required headers with `headerInputs: [Authorization]`. Older strict readers reject this optional field. Add leaves new headers blank. Fill them in under **Settings → MCP**.
Shared plugins and MCP servers must match existing declarations exactly or Add
reports the conflict without replacing them. An MCP server's `timeout` and
`connectTimeout` are in seconds; Add stores and compares them as
`requestTimeoutMs` and `connectionTimeoutMs` in milliseconds. Plugin and skill
trust warnings require explicit consent. Automations are assigned to the new
agent. They start paused if a plugin needs setup or a required environment
variable, HTTP header, or MCP OAuth authorization is missing; schedules, prompts,
and imported scratch are kept. After setup, enable the jobs in the agent's
automation controls; Add does not enable them later.

A package may declare `agent.heartbeat` in `CLAW.md` or include
`HEARTBEAT.md`. Add converts those inputs into ordinary interval automations
and private job scratch instead of installing heartbeat configuration. Legacy
`tasks:` entries become separate automations, and the remaining checklist stays
in the monitor's scratch. An `every: 0m` declaration stays disabled.
Because it becomes job scratch, `HEARTBEAT.md` must be valid UTF-8 and at most
256 KiB; `validate`, `inspect`, `build` and Add report a larger or non-UTF-8
file as a Template diagnostic.
The Add review shows each converted job with its interval and owner delivery.
Each job stays disabled until its imported scratch is saved and verified. If
scratch import fails, Add reports a partial result and keeps the agent and jobs;
check their scratch and enabled state before retrying. Add does not overwrite
concurrent edits.

Native settings under `agent` include `groupChat`, `sandbox`, `tools`,
`memory`, `heartbeat`, and `humanDelay`. Omit `agent.tools` to inherit the
host's tool settings. The native `tools.profile` field
selects a built-in tool policy; its grants are bounded and frozen when Add
creates the agent. Host policy still constrains every grant. A Template cannot
configure a provider, credentials, or named delegate agents.

Authors may optionally set `agent.model` to a preferred, fully qualified model:

```yaml
agent:
  id: incident-triage
  model: anthropic/claude-sonnet-4-5
```

If that exact model is available and permitted on the receiving Gateway, the new
agent uses it; otherwise it uses the Gateway's default model. Add does not install
a provider, request credentials, or change the Gateway default. Use `provider/model`, not a host-local alias.
This applies only at creation; users can change the model afterwards.

```yaml
agent:
  id: incident-triage
  sandbox: { mode: all, workspaceAccess: ro }
  memory: { search: { enabled: false } }
```

Exec mode (`tools.exec`) and cross-provider messaging (`tools.message`) are
operator decisions, so a Template cannot set them either; after Add, set them on
the new agent with `openclaw config set agents.entries.<id>.tools.exec ...`.

Set `enabled: false` on an automation to install it disabled; omitting the field
keeps the enabled default. Jobs belong to the new agent. First-run instructions
in `BOOTSTRAP.md` should find that agent's declared job, including disabled jobs,
and update its timezone, tools, or timeout through ordinary automation controls.
Enable that same job after setup and the user's activation choice; avoid creating
a duplicate job for the same recipe.

Package and workspace paths must stay inside the package root. Manifests are
limited to 1 MiB, package metadata to 256 KiB, and workspace files have
per-file and aggregate limits. Selected files become package content, so
review them for secrets before building or publishing.

### Welcome description and conversation starters

A Template may set optional `agent.description` and `agent.recommendedPrompts`
metadata for the installed agent’s main/new-chat welcome page:

```yaml
agent:
  id: project-briefing
  description: Follows your repositories and briefs you on meaningful changes.
  recommendedPrompts:
    - Set up a repository
    - Brief me on recent changes
    - Show my tracked projects
```

When no recent chats are available, a nonempty list replaces the default welcome
prompts. An unset or empty list keeps the defaults.

Prompts use the shared metadata limits: at most three nonempty strings, each at
most 128 Unicode code points after whitespace normalization. Declare them in
`CLAW.md`, not in `profiles/openclaw.yml`.

OpenClaw 2026.11.4 and older reject `recommendedPrompts`; omit it to support
those versions.
See [agent welcome settings](/gateway/config-agents/entries-and-multi-agent#chat-welcome).

<a id="inspect-and-preview"></a>

## Inspect and Add

Inspect a source before using it:

```bash
openclaw templates inspect ./incident-triage
```

Add it to create a new ordinary agent:

```bash
openclaw templates add ./incident-triage
```

Add a published ClawHub Template directly, or preview the same flow first:

```bash
openclaw templates add @openclaw/api-integration-engineer --dry-run --json
openclaw templates add @openclaw/api-integration-engineer
```

Preview uses a frozen SQLite snapshot of local state. If the database and its
journals exceed 64 MiB, preview in an isolated profile with comparable configuration.

With a running Gateway, Add sends the ClawHub name or a [local
project](#add-an-unpublished-local-project-to-a-running-gateway) to that Gateway,
which chooses the workspace; `--workspace` is rejected. Local paths take precedence
over registry names (use `./name` to be explicit). Without a running Gateway, Add
runs offline, does not start scheduled execution and keeps explicitly disabled
automations disabled.

A registry name resolves to the latest release's exact version and digest.
OpenClaw applies registry trust checks, verifies the download, and extracts it to a
temporary location. Previews need network access but create nothing. Review the
version, digest, requirements, and trust warnings in `--dry-run --json` output.
A previewing client without `operator.admin` does not see dependency
install-policy warnings. A warned release requires `--acknowledge-clawhub-risk`.
Template approval never approves its skill or plugin dependencies: their trust
acknowledgements and `--accept-capabilities` still apply.

Each Add chooses an unused agent ID. Like `openclaw agents add`, Add rejects
reserved system agent IDs such as `openclaw`; choose another with `--agent-id` or
in the manifest. The CLI reports the chosen ID. The first reply is a normal
greeting in the agent's voice.

If no usable model is available, offline CLI Add skips the greeting and prints a
note to stderr, including with `--json`; setup still finishes and Add exits `0`.
Configure a model in **Settings → Models**, then open the agent's chat. A failed
model turn or setup step reports `partial` and exits `1`.

CLI Add shows a card for each newly installed plugin and a notice for each
automation added or failed. Successful skill and MCP setup stays silent; MCP
configuration alone does not prove a working connection. When offline Add keeps an
agent after a later step fails, the agent gets the default `AGENTS.md`,
`IDENTITY.md`, and `USER.md`, and the package `BOOTSTRAP.md` is held back.

### Add from the Control UI

**Add** in the Control UI has no review step and no preview. It opens the new
agent's pending chat immediately, and the Gateway creates the agent:

1. It creates the agent and its chat. If the Template's agent ID is taken, the
   new agent gets the next unused ID; an existing agent is never changed.
2. It fetches the exact Template release shown in the catalog.
3. It writes the Template's workspace files and its `BOOTSTRAP.md`.
4. It copies the Template's `CLAW.md` unchanged to the workspace root, as an
   ordinary file the agent can read. A workspace-file declaration that targets
   root `CLAW.md` fails creation and removes the new agent.
5. It installs the declared skills, from ClawHub or bundled in the package.
6. It installs plugins bundled in the package.
7. It adds the declared MCP servers.
8. It grants `read`, `automations`, `plugins`, and `message` additively for setup.
   Explicit Template denies and operator policy ceilings still apply.

After creation, the Gateway starts one hidden setup turn in that chat, with the
agent's ordinary tools. The agent reads declarations from the persisted `CLAW.md`
and responds in this order:

1. A brief greeting in its own voice.
2. Declared automations, created **paused**, bound to this conversation. Existing
   matching automations are left unchanged, including ones you already enabled.
3. Added MCP servers and any sign-in needed in **Settings → MCP**.
4. Plugin state and exact-package ClawHub cards for missing plugins. Official
   cards offer **Install**; community cards offer **View details** for normal
   plugin review. Unknown packages produce a not-found result, not a card.
5. Creation failures, by name and reason. Successful skills are not listed.
6. The author's opening from `BOOTSTRAP.md`, last in the same turn.

Neither creation nor this turn installs or enables a ClawHub-referenced plugin,
or enables an automation; you choose that afterwards. A missing or disabled referenced
plugin never stops creation. This path does not convert legacy `agent.heartbeat` settings.

Setup is finished only when every declared automation exists for the new agent's
conversation. The check includes paused jobs and does not rewrite jobs you have
already edited or enabled. Until then, **Retry setup** stays available. You can type before
setup finishes; sending becomes available after.

**Retry setup** reruns only the setup turn in the existing chat. It does not
re-create the agent, rewrite files, or reinstall dependencies. After a disconnect,
the Control UI follows the original request to completion without adding another
copy; **Check setup status** only checks again. Use **Retry setup** for a
confirmed failure.

For API clients, `templates.add.status({ requestId, agentId })` is a read-only
`operator.admin` method. Pass the original apply frame ID and the admitted agent
ID. It returns `running`, `settled` with the original Add result, or `rejected`
with the original error. After a restart, expiry, or missing match it returns `unknown`, which is
not permission to repeat Add.

If the Gateway cannot fetch the Template or write its workspace files, it removes
the new agent and chat, and the catalog shows the error on that Template's card.
Add it again after fixing the cause. A skill, bundled plugin, or MCP server that
cannot be set up does not stop Add: the agent is kept without it. A skill or
bundled plugin that carries a trust warning is not installed. An MCP server whose
name is already configured with different settings is left unchanged. Missing
dependencies are reported in the opening conversation. Continue in that chat
instead of adding another copy; no installer continues those steps in the
background. Configured MCP servers may still need sign-in or connection checks.

A Template release that ClawHub flagged for review still needs your confirmation.
The catalog shows the ClawHub warning with **Add anyway** before any agent is kept.

`--dry-run --json` remains available for automation or local-source inspection.
`--agent-id` selects an unused, non-reserved ID, or names an agent that a failed
Gateway Add kept so Add continues its setup. `--workspace` selects a new path for
local preview or offline Add. Trust warnings and plugin capabilities require their own acknowledgements.

For `add` and `dev`, an explicitly empty `--agent-id` is invalid. Omit the option
to use the default unused ID.

For a new cron automation, Gateway Add uses the time zone reported by the device
that adds the Template. For example, a 9 AM schedule added from Los Angeles
runs at 9 AM Los Angeles time, even if the Gateway is in London. If the client
does not report a valid time zone, Add uses the zone declared in the Template.
Retrying setup from another device does not move an existing job.

Gateway Add review responses describe schedules as `{ cron, timezone }` or
`{ everyMs }` (a positive integer in milliseconds). Delivery is `owner` for
converted heartbeat jobs and `none` for declared automations.

`--json` suppresses conversational terminal output but keeps install notices.

Add reuses matching shared dependencies and never overwrites an existing agent or
workspace. If Add fails before exposing the agent, new resources are cleaned up where safe;
preexisting resources stay untouched.
If the agent was kept, continue in it instead of adding another copy. When Gateway
Add kept the agent before setup finished, rerun `openclaw templates add <source> --agent-id <id>` once the error
is resolved. The rerun continues in the same agent with the same Template version.

## Remove the agent

Deleting an agent added from a Template is the same as deleting any other agent:

```bash
openclaw agents delete incident-triage
```

The ordinary agent deletion flow removes the agent's dedicated workspace,
including its local instructions and skills, and automations assigned to that
agent. It also removes files or automations the user added later to that agent.
Shared plugins, MCP servers, and other host-level integrations remain installed;
remove them separately through their ordinary controls when no longer needed.
There is no Template ownership record or reverse-install operation.

## Agents from the earlier lifecycle

Agents created by the earlier `claws add` or `claws migrate` commands still carry
a Template consent record. OpenClaw refuses to run such an agent after its
configuration changes, for example after
`openclaw config set agents.entries.<id>.tools.exec '{"mode":"full"}'`, and the
error names the agent. Undo the change, or release the agent with the Gateway
stopped:

```bash
openclaw gateway stop
openclaw templates release <agent-id>
openclaw gateway start
```

Release shows the agent's tool settings and asks for confirmation; pass `--yes`
in scripts. It removes the Template consent and ownership records only. The
agent, its workspace, sessions, plugins, MCP servers, and automations stay, and
from then on it is an ordinary agent. Release refuses to run while the Gateway
is running.

## Command reference

| Command                              | Purpose                                           |
| ------------------------------------ | ------------------------------------------------- |
| `templates draft <workspace>`        | Initialize a private proposal without publishing. |
| `templates create [path]`            | Create a minimal local Template project.          |
| `templates validate [path]`          | Validate project inputs and package contents.     |
| `templates dev [path]`               | Build and preview locally without mutation.       |
| `templates build [path] --out <tgz>` | Build a deterministic package artifact.           |
| `templates inspect <source>`         | Inspect a canonical package or `CLAW.md`.         |
| `templates add <source>`             | Create a new agent and install its requirements.  |
| `templates release <agent-id>`       | Make an earlier Template-managed agent ordinary.  |

Use `--json` for experimental machine-readable output. `templates inspect` reports
`valid` and adds a matching `ok` alongside `schemaVersion` and `stability`;
`templates add` reports `ok` on its local plan/preview result and keeps `valid` on
a source-read failure. `templates dev` and `templates build` keep their current
result shapes. Validation errors, blocked requirements, and failed additions exit `1`.
Gateway-owned Add reports the native `agentId`, `status`, and `readiness` result.
A partial result exits `1`. A lost Gateway reply reports an unknown outcome;
inspect the agent and its automations before retrying, since no local fallback
or automatic replay is attempted.

Human-readable reports sanitize terminal control characters in Template fields
and project paths. `--json` retains the original field values for machine processing.

## See also

- [Agents and Templates](/concepts/agents-and-templates)
- [Agents](/cli/agents)
- [Skills](/tools/skills)
- [Plugins](/tools/plugin)
- [Cron jobs](/automation/cron-jobs)
- [MCP configuration](/gateway/config-extensions#mcp)
