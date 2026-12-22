---
summary: "Operator roles, scopes, and approval-time checks for Gateway clients"
read_when:
  - Debugging missing operator scope errors
  - Reviewing device or node pairing approvals
  - Adding or classifying Gateway RPC methods
title: "Operator scopes"
---

Operator scopes limit what a Gateway client can do after it signs in. They organize
access inside one trusted Gateway; they do not isolate hostile tenants. To separate
people, teams, or machines that do not trust each other, run separate Gateways under
separate OS users or hosts.

## Connection roles

| Role       | Clients                                                                             |
| ---------- | ----------------------------------------------------------------------------------- |
| `operator` | CLI, Control UI, automation, and trusted helpers. Needed for operator RPC methods.  |
| `node`     | macOS, iOS, Android, and headless hosts that expose commands through `node.invoke`. |

## Scope levels

| Scope                                                         | Grants                                                                                                                                      | Also satisfies                                                         |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `operator.read`                                               | Read-only status, lists, catalog, logs, session reads, retained audit and execution-identity diagnostics, and other non-mutating calls.     | `operator.sessions.read`                                               |
| `operator.sessions.read`                                      | Read visible sessions, history, and session metadata without general Gateway read access.                                                   | none                                                                   |
| `operator.sessions.write`                                     | Read visible sessions, organize owned sessions, and start or continue the authenticated person's own work.                                  | `operator.sessions.read`                                               |
| `operator.write`                                              | Mutating operator actions: sending messages, invoking tools, updating talk/voice settings, node command relay.                              | `operator.read`, both session scopes, `operator.cron`, `operator.talk` |
| `operator.cron`                                               | Conversation-scoped automation access through an authenticated agent turn. Not direct human mutation or global administration.              | none                                                                   |
| `operator.admin`                                              | Administrative access: config mutation, updates, native hooks, reserved namespaces, and high-risk approvals.                                | every `operator.*` scope                                               |
| `operator.pairing`                                            | Device and node pairing management: list, approve, reject, remove, rotate, revoke.                                                          | none                                                                   |
| `operator.approvals`                                          | Approval APIs, with an own-request restriction for invited session access.                                                                  | none                                                                   |
| `operator.questions`                                          | Listing, reading, answering, and resolving interactive questions.                                                                           | none                                                                   |
| `operator.talk`                                               | Creating, steering, and closing Talk sessions without general Gateway write access.                                                         | none                                                                   |
| `operator.talk.secrets`                                       | Reading Talk configuration with secrets included.                                                                                           | none                                                                   |
| `operator.session-share.read`, `operator.session-share.steer` | Restricted [Session Share](/plugins/session-share) device transports. Each must be the paired device's only scope and needs its own opt-in. | none                                                                   |

Any other `operator.*` scope needs an exact match or `operator.admin`. When an agent
tool needs a scope that the turn's role lacks, the result names the tool and the Gateway
log names the missing scope.

`config.get` returns the redacted snapshot, including `raw`, with `operator.admin`.
Without it, `config` and `runtimeConfig` hold only display and policy values, and `raw`
and `parsed` are `null`.

### Automations

`operator.cron` lets an authenticated turn create automations and manage that
conversation's jobs for the same account. Add `operator.sessions.write` to start
conversations.

| Action                                                                                           | Requirement                                                                          |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Scheduler status                                                                                 | `operator.read`                                                                      |
| Edit, pause, resume, run, or remove your own jobs, or change their scratch data                  | Verified ownership, with `operator.write` in the role and the paired device grant    |
| Create jobs directly, manage or reassign other people's jobs, or jobs without a verified creator | `operator.admin`                                                                     |
| Change, enable, or manually run command jobs, on-exit jobs, and Gateway-hosted streams           | `operator.admin`. Owners can still rename, pause, delete, or transfer eligible jobs. |
| Manage jobs across conversations                                                                 | A fresh Control UI or native app admin turn with `operator.admin`                    |
| Restrict everyone, including admins, to their own scope                                          | `tools.gatewayPolicy.automations.scope: "caller"`                                    |

Shared Gateway profiles do not prove ownership.

**Transfer a job.** Change **Agent** > **Owner** and save. The job moves at once when an
admin chooses their own personal profile, or when only the owner changes and the
recipient's authorization still applies. Otherwise the recipient selects **Accept and use
my account**; until then the owner and schedule stay the same. Paused jobs stay paused,
and accepting starts no run. Owners can cancel an offer. Reauthorize a suspended offer
before you accept or cancel it. If the recipient's profile is linked to another one, cancel
and select that profile. On a conflict, copy your edits before you select **Cancel**.

Only the OpenClaw ID owner signed in as **Shared owner** with admin access can accept for
that profile; a token or password is not enough. They can also take a paused agent turn
without an offer: select **Shared owner** and save. For paused system events, or with
OpenClaw ID off, choose a personal profile.

Scheduled runs use the owning agent's credentials or the job's `model@profile`, and keep
the creator's scopes. A new owner does not widen the job's command, routing, tool, or
approval limits.

### Self-service exceptions

These read-scoped methods change only the caller's own data and do not grant
general write access:

| Surface                                                                     | Requirement                                                  | Still needs `operator.admin`                                                |
| --------------------------------------------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------- |
| Own display name, avatar, credit preference                                 | `operator.read` or `operator.sessions.read`                  | Editing others, assigning roles, linking identity aliases, merging profiles |
| `users.github.*` (connect, poll, cancel, reconnect, disconnect own account) | `operator.read` plus the exact authenticated durable profile | System and per-agent GitHub changes                                         |

With session scopes only, avatar downloads are limited to the caller's own profile.

### Session-scoped access

`operator.sessions.read` and `operator.sessions.write` cover these surfaces for
sessions the caller can currently read. Existing sharing, agent, and sandbox
rules always apply.

| Surface                                                              | Session read                                                                           | Session write adds                                                 |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Sessions, history, live updates, copy as Markdown                    | Visible conversations                                                                  | Rename, pin, archive, restore own sessions                         |
| New Session, send, stop own runs, fork, recovery                     | No                                                                                     | Yes, for own work                                                  |
| Model, effort, fast mode, non-full permission mode                   | No                                                                                     | Yes, on owned sessions                                             |
| `sessions.diff`                                                      | Yes, with an admitted project checkout                                                 |                                                                    |
| `sessions.files.list`, `sessions.files.get`, `sessions.files.assets` | Within the workspace admitted to both session and caller                               |                                                                    |
| `canvas.document.preview`                                            | Yes                                                                                    |                                                                    |
| `canvas.document.view` with `sessionKey`                             | Saved inline widgets with a successful `show_widget` result in a readable conversation |                                                                    |
| Dashboards and focus commands                                        | Read visible dashboards; core report, progress, and website widgets                    | Arrange tabs and add widgets on own dashboards                     |
| `artifacts.list`, `artifacts.get`, `artifacts.download`              | Yes                                                                                    |                                                                    |
| `tools.effective`                                                    | Core summaries and policy-filtered GitHub action descriptions                          |                                                                    |
| `sessions.github.options`, `sessions.github.status`                  | Shared publication options and receipts                                                | Publish ordinary changes from own sessions via the shared account  |
| `/avatar/<agentId>` Control UI route                                 | Yes                                                                                    |                                                                    |
| `question.*`                                                         | No                                                                                     | Questions bound to the caller's own admitted run and owned session |
| Presence                                                             | Who is online, last activity, watched readable sessions                                |                                                                    |

Limits for callers with session scopes only:

- Other people's sessions are read-only, even when shared. Session scopes never delete
  sessions or change sharing. Full permission mode, sandbox changes, and context-window
  changes need `operator.admin`.
- Another person's Activity timeline and counts return `FORBIDDEN`. Presence device,
  network, and email details, `presence.query`, assistant media files, and the full
  `tools.effective` response need `operator.read`
  ([presence](/gateway/protocol/presence#broadcast-event-scoping)).
- `sessions.diff` returns `not_git` for unmanaged private sandbox workspaces, retryable
  `UNAVAILABLE` when the workspace changes during the read, and `FORBIDDEN` when access
  is refused.
- A caller whose role requires a sandbox cannot read an unsandboxed host workspace
  through another person's session. Reads outside the session root also need Gateway-host
  file access and permission to start a turn there.
- `canvas.document.view` without `sessionKey` needs `operator.read`. Canvas imports need a
  saved widget receipt in the dashboard conversation.
- Live HTML dashboards can run only an approved named `github.actions.runs` query.
  `board.data.read` needs broader access.
- Shared publication needs a managed worktree or repository workspace with a supported
  GitHub remote. Personal accounts and receipts need `operator.read`; personal
  publication and workflow changes need `operator.write`. See
  [GitHub connections](/concepts/user-model#github-connections).
- A fork of a Draft stays a Draft unless you choose another audience. It is refused when
  new Drafts are disabled.
- A session writer can open an agent's unused main conversation and becomes its creator.
- Questions without a session need `operator.questions`. Direct `agent` calls need their
  broader scopes.

## Named operator roles

Roles limit what each signed-in person can do on a team Gateway. Setting
`gateway.roles.default` turns them on for every authenticated profile, including yours.

1. Define your roles, and assign yourself one that includes `operator.admin`.
2. Set `gateway.roles.default`.

The Gateway refuses a `gateway.roles` or `users.setRole` change that would remove your own
`operator.admin`. The gateway owner and shared-token connections are never under roles, so
`openclaw config unset gateway.roles.default` on the Gateway host always turns roles off.

```json5
{
  gateway: {
    roles: {
      default: "guest",
      assignments: {
        byGithubLogin: { octocat: "maintainer" },
      },
      definitions: {
        maintainer: {
          sessions: { others: "write" },
          agents: ["roboclaw"],
          scopes: ["operator.read", "operator.write", "operator.approvals"],
        },
        guest: {
          sessions: { others: "invited" },
          agents: ["roboclaw"],
          scopes: ["operator.sessions.read", "operator.sessions.write"],
          sandbox: "required",
        },
      },
    },
  },
}
```

### Role configuration

| Key                                       | Type                                                    | Default       | Description                                                                                          |
| ----------------------------------------- | ------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------- |
| `gateway.roles.default`                   | string                                                  | unset         | Role for profiles without an assignment. Setting it enables enforcement. Must name a definition.     |
| `gateway.roles.assignments.byGithubLogin` | map of login to role                                    | unset         | Pre-declared assignments by GitHub login. Requires `default`.                                        |
| `gateway.roles.definitions.<role>`        | object                                                  | none          | Role definition (fields below).                                                                      |
| `scopes`                                  | string[]                                                | required      | Maximum operator scopes. See [Scope ceiling](#scope-ceiling).                                        |
| `agents`                                  | `"*"` or string[]                                       | required      | Agents allowed for session creation and runs, including runs on existing sessions. `[]` allows none. |
| `sessions.others`                         | `"none"`, `"invited"`, `"view"`, `"suggest"`, `"write"` | required      | Access to sessions created by other people.                                                          |
| `sessions.maxInvitedAccess`               | `"read"`, `"suggest"`, `"send"`                         | unset         | Ceiling for invited participation.                                                                   |
| `sessions.invitedPermission`              | `"read-only"`, `"guarded"`, `"workspace"`, `"full"`     | `"workspace"` | Permission ceiling for participant inputs. Requires `others: "invited"` or `maxInvitedAccess`.       |
| `sessions.invitedTools`                   | string[]                                                | unset         | Replaces participant tool defaults. Requires `maxInvitedAccess`.                                     |
| `sessions.invitedAlsoAllow`               | string[]                                                | unset         | Adds to participant tool defaults. Requires `maxInvitedAccess`.                                      |
| `sandbox`                                 | `"inherit"`, `"required"`                               | `"inherit"`   | Require a per-person sandbox for exec and file tools in new sessions.                                |
| `projects`                                | `"*"` or string[]                                       | unset         | Registry projects shared with roles that lack `operator.write`.                                      |
| `modelPolicy`                             | object                                                  | unset         | Model ceiling (`sourceAgent`, `allow`, `deny`).                                                      |
| `accessPrograms.cyber`                    | string[]                                                | unset         | Allowed Access programs (`daybreak_blue`, `daybreak_red`).                                           |
| `accessPolicyPlugin`                      | string                                                  | unset         | Plugin ID that must confirm the person's current access.                                             |
| `workerProfiles`                          | string[]                                                | unset         | Cloud worker profiles the role may dispatch its own sessions to. Unset denies cloud dispatch.        |

Administrators can also create, edit, and assign roles under **Settings → Team → Roles**.

A role's agent list also covers `memory.search`, `memory.get`, `memory.status`,
`agents.files.*`, `agents.workspace.*`, and `doctor.memory.*`. A request without an agent
needs the Gateway default agent in the list. The list does not change which existing
sessions the person can read.

### Role assignment

A person's role is the first match of: a `users.setRole` assignment, a `byGithubLogin` entry
for their verified primary GitHub account, then `gateway.roles.default`.

- `users.setRole` (administrator) takes `{ profileId, role }`. `role: null` clears the
  assignment. The person is disconnected and gets the new role when they reconnect.
- `users.getRole` takes an exact email alias or profile ID and returns the assigned role,
  effective role, and source.
- `users.list` reports `role`, `effectiveRole`, and `roleSource` (`"assigned"`,
  `"githubLogin"`, or `"default"`).
- `byGithubLogin` ignores case and surrounding spaces. Duplicate or malformed logins and
  unknown roles are rejected.

Without a default, roles apply only to OpenClaw ID members, through their linked profile.
Other assignments are saved and take effect when you set a default.

`OPERATOR_ACCESS_DENIED` means the person has no usable role, or a role without scopes.
Device pairing never overrides a role. Owner devices keep owner authority. When a role does
not allow administrator access, **Settings > Profile > Your access** hides **Request admin**
(`hello-ok.auth.roleAllowsAdmin` reports this for display): ask an administrator to change the
role, then reconnect.

With a default role, operator device and bootstrap tokens need a verified identity over
WebSocket and HTTP. Node and shared-secret access do not change. A promotion does not
restore scopes that you removed by rotating a personal token with narrower scopes.

### Access policy plugins

Set `accessPolicyPlugin` to the ID of a plugin that must confirm each person's current
access. Visitor Access, for example, needs `accessPolicyPlugin: "visitor-access"` on its
restricted default role. A refused person gets `OPERATOR_ACCESS_DENIED`. This also happens
when the plugin is missing, disabled, or broken; restore the plugin to admit the role.

### Live reload

With live config reload, changes to `gateway.roles` and `gateway.auth.identityScopes` apply
without a restart, and affected clients reconnect. Changing a person's grants also stops
their retained and delegated work; restoring the grant does not bring it back. A rejected
reload keeps the last working configuration.

### Other people's sessions

`sessions.others` controls sessions created by other people. A person always
owns their own sessions, and `operator.admin` keeps administrative session
access.

| Value       | Behavior                                                                                                                                                                                                                   |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"none"`    | Hides foreign sessions from lists and targeted access. Usage is filtered to visible sessions; Gateway-wide `usage.cost` is denied. Membership does not grant access.                                                       |
| `"invited"` | Shows foreign sessions only while the person is a member, in lists, links, search, history, and events, even with `operator.read` or `operator.write`. Gateway-wide cost and meeting transcript archives stay unavailable. |
| `"view"`    | Read only, even when a session is shared. Exposes complete shared transcripts, including tool output, from every agent.                                                                                                    |
| `"suggest"` | View plus the suggestion flow.                                                                                                                                                                                             |
| `"write"`   | Participate in foreign sessions. Draft and incognito restrictions remain.                                                                                                                                                  |

Membership can raise `"invited"`, `"view"`, or `"suggest"` access for one session. The
creator or an admin can add members directly or by an @mention in a chat. On `"view"` and
`"suggest"` roles, a mention works only with `maxInvitedAccess`. Removing a member revokes
access.

Public transcript links stay readable and do not grant membership or show raw history,
tools, or files. **Shared** visibility alone does not make a session public.

A collaborator whose access comes from `"invited"` or `maxInvitedAccess` can only tighten a session's permission mode (`read-only` <
`guarded` < `workspace` < `full`) and cannot reset it to Default. `full` and `sandboxMode` changes need `operator.admin`.
See [Session permission modes](/gateway/permission-modes).

### Invited participation

Set `sessions.maxInvitedAccess` to let invited people do more than read. Each person gets the
lower of their invitation level (default `"read"`) and this value. On `"view"` and
`"suggest"` roles it applies only to sessions they are a member of. A `"send"` invitation
works with a session-read scope.

`sessions.invitedPermission` caps each participant input at the lower of this
value and the session's permission mode:

| Value         | Behavior                                         |
| ------------- | ------------------------------------------------ |
| `"read-only"` | Denies file mutations.                           |
| `"guarded"`   | Uses human approval.                             |
| `"workspace"` | Default. Uses the command reviewer.              |
| `"full"`      | Removes the participation-specific exec ceiling. |

File tools stay in the session root in every mode. Commands start there too, but that is not
an OS sandbox. Only the creator or an admin can approve requests. When a role has
`maxInvitedAccess`, `sandbox: "required"` applies to sessions the person owns; another
person's session keeps its own sandbox settings.

**Participant tools.** `sessions.invitedTools` replaces the defaults, and
`sessions.invitedAlsoAllow` adds to them. Setting both is an error. `invitedTools: []` allows
no tools. The defaults are `read`, `write`, `edit`, `apply_patch`, `ls`, `exec`, `process`,
`sessions_spawn`, `sessions_yield`, `session_project`, `github_publish`, `skills_search`,
`skills_read`, `web_search`, `web_fetch`, `tool_search`, `tool_describe`, `dispatch_action`,
`view_image`, and `progress_card`. Lists accept tool-policy names, groups, and wildcards.

```json5 validate=false
{
  sessions: {
    others: "invited",
    maxInvitedAccess: "send",
    invitedTools: ["read", "ls", "tool_search", "tool_describe", "dispatch_action"],
  },
}
```

- Include `tool_search`, `tool_describe`, and `dispatch_action` when participants need
  deferred tools. Include `automations` to let them create jobs.
- The `openclaw` tool is always denied. Participants cannot change Gateway config, roles,
  membership, or plugins, or restart the Gateway, even with `"*"`.
- `sessions_spawn` creates only hidden children of the same agent with the same limits.
- The tool list does not sandbox plugin JavaScript, MCP servers, desktop access, or channel
  credentials.
- Participant turns need Gateway-local **OpenClaw** execution, not a native or CLI harness or
  a remote worker.
- To give one person different tools, duplicate the role and assign it to them.

**Tool access requests.** When the invitation is the only reason a tool is refused, the call
waits and the session creator gets a request in connected approval clients. Requests do not
go to chat channels or push notifications. Tools reached through tool search or
`dispatch_action` are refused instead.

| Answer                     | Effect                                                                                                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Allow once**             | Runs that exact call. The next call is held again.                                                                                                                                                            |
| **Allow for this session** | Runs the call and lets the participant use the tool from their next message. Not offered for Gateway owner-only tools, `session_project`, `automations`, `github_publish`, or in the iPhone and Android apps. |
| **Deny**                   | Returns a refusal.                                                                                                                                                                                            |
| No answer in two minutes   | Refusal; the request stays in history. Immediate refusal when no approval client is connected.                                                                                                                |

Refusals report `participation.status`: `"not_grantable"` when no participant can use the
tool, or `"requestable"` with `participation.access` (`denied`, `no_response`,
`no_reviewer`, `pending`, `granted`, `cancelled`, or `unavailable`) and an `approvalId` when
there is one.

Session grants appear in Session details under People as **Allowed for this session**. The
creator and session administrators can **Revoke** them there or with
`session.members.revokeToolGrant`. `session.members.listEvidence` returns them as
`toolGrants`. A grant ends when the person is removed or drops below send access, or the
session is reset or gets a new transcript. Forks and new invitations do not restore it.

To keep a grant beyond the session, a role administrator selects **Make permanent…** in
People. **Add to their role** changes the role when only this person is assigned to it and it is
neither the default nor a GitHub login mapping target; otherwise the dialog copies the role and assigns the copy, which reconnects them. It then removes the
session grants (`coveredByRole: true`). `session.members.listEvidence` offers
`makePermanent` only to people who can call `config.patch` and `users.setRole`.

Removing a member, lowering them below `send`, or narrowing their tools or permission also
limits work already started. Adding them again does not restore cancelled input.

Participant turns use Code Mode only when the agent's
[Code Mode executor](/tools/code-mode/executors) is QuickJS; under `node` they run without it.
In Code Mode, `catalog.search` needs `tool_search`, `API.read` needs `tool_describe`, and
`skills.list` needs `skills_search`; `store` and `load` are refused. The **Remote access** page
names affected agents and can switch them to QuickJS.

### Project grants

Set `projects` to registry project IDs, or `"*"` for all of them, to share private
repositories with a role that lacks `operator.write`. Such roles always get public
repositories; see [Method scope is only the first gate](#method-scope-is-only-the-first-gate).
A granted project appears in `projects.list` and opens in an isolated managed worktree. It
also works by `projectGitUrl` and in
[conversation moves](/tools/session-project). Grants do not cover folder browsing, `cwd`,
cloning by URL, or `projects.searchRemote`.

For a private GitHub repository, the person also needs a verified github.com account that can
read it. The Gateway checks with `gateway.controlUi.github.token`, or `GH_TOKEN` /
`GITHUB_TOKEN`, which must be able to read collaborator permissions. If the check cannot
complete, access is refused. With a GitHub Enterprise `gateway.github.host`, grants do not
admit private repositories on that host. Lists can lag by up to 10 minutes. Unknown project
IDs are ignored. Removing a grant blocks new sessions and checkouts and keeps existing
checkouts. `agents` governs agent-workspace projects.

```json5 validate=false
// Inside gateway.roles.definitions.guest
projects: ["handbook"], // or "*" for every registered project
```

### Session approvals

An invited collaborator can list and resolve only approvals raised by their own profile. They
still need the approval scope and device access. This does not limit creators, administrators,
role-wide teammates, or device-based approvers.

### OpenClaw ID member roles

OpenClaw ID members use the role of their linked Gateway profile on every sign-in route.
Approving an invite assigns the invite's role. Change it with `users.setRole` or **Settings → Team → Roles**. On upgrade, each member's old membership role is imported once into a profile
without a role. A role change disconnects the person, including tunnels, and stops their
active, queued, and child runs.

Enabling OpenClaw ID adds any missing presets below and keeps your existing roles. This
rewrites the config file as JSON and removes JSON5 comments, even with
`gateway.reload.mode: "off"`. Restart the Gateway if the OpenClaw ID service status asks for
it.

| Preset     | Scopes                                                           | Agents | Other sessions                                  |
| ---------- | ---------------------------------------------------------------- | ------ | ----------------------------------------------- |
| `admin`    | `operator.admin`                                                 | all    | writable; assigned to nobody by default         |
| `operator` | read, write, approvals, questions, talk                          | all    | writable; default invite role                   |
| `viewer`   | `operator.sessions.read` (no logs, `users.list`, or diagnostics) | all    | viewable                                        |
| `guest`    | `operator.sessions.read`, `operator.sessions.write`              | all    | invited only, up to Send; `sandbox: "required"` |

You can edit the presets. A member with `operator.admin` is an administrator, not the Gateway
owner. Membership changes, invitations, approvals of members or owner devices, node
admission, the owner roster, Discovery publication, and recovery still need an owner-device
signature.

A member's sandbox requirement applies even without `gateway.roles.default`. **Access** warns
when a role needs a sandbox and Docker or Podman is unavailable; set up
[sandboxing](/gateway/sandboxing). Before you invite someone you do not trust with the
machine, review the [sandbox exclusions](#sandbox-exclusions).

A missing role definition refuses the member everywhere. `openclaw doctor` reports missing
definitions and presets, unavailable sandbox backends, and assignments that have no effect
without a default. It restores presets after you confirm (or with `--fix`/`--yes`) and never
sets a default or assignments. See
[OpenClaw ID remote access](/concepts/experimental-features#member-roles).

### Access program grants

`accessPrograms.cyber` lists the Access programs a role can use. Without it, roles with
`operator.admin` can use every eligible program and other roles get Standard only. A list
limits administrators too, and an empty list allows Standard only. Red and Blue each need
their own entry:

```json5 validate=false
// Inside gateway.roles.definitions.maintainer
accessPrograms: { cyber: ["daybreak_blue", "daybreak_red"] },
```

The model, provider account, and runtime must also support the program. Grants belong to the
role, not the person, and are separate from `modelPolicy`. Changing them stops existing work.
Shared-secret use and Gateways without `gateway.roles.default` keep provider checks only. A
runtime that cannot enforce the role's model or Access limits fails before inference.

### Model policy

Set `modelPolicy` to limit the models a role's requests use:

```json5 validate=false
// Inside gateway.roles.definitions.guest
modelPolicy: {
  sourceAgent: "shared-agent",
  deny: ["provider/restricted-*"],
}
```

| Key           | Type     | Default                                    | Description                                                                                                     |
| ------------- | -------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `sourceAgent` | string   | system or default agent, or the sole agent | Agent whose configured models define the permitted set. Required on multi-agent Gateways without such an owner. |
| `allow`       | string[] | unset                                      | Replaces the permitted set. `[]` denies all models.                                                             |
| `deny`        | string[] | unset                                      | Excludes models from either source.                                                                             |

Lists accept exact `provider/model` references, aliases, and trailing wildcards (`provider/*`,
`provider/family/*`, `provider/restricted-*`). An alias cannot bypass `deny`.

Without `allow`, a role can use the source agent's configured models minus `deny`. A model
named in a request (a tool's `model`, or a Talk `provider` or `model`) must be one of its text
models. With `allow`, every model must match, including voice and image models such as
`openai/gpt-realtime-*` or `openai/gpt-image-*`.

- The policy adds to agent rules. Fallback chains are filtered, and an empty result is an
  error. Removing a model cancels its active requests.
- Plugin runtimes that cannot enforce the policy, including Codex, refuse the request with a
  compatible-runtime error; use the built-in OpenClaw runtime. See the
  [native model-policy boundary](/plugins/codex-harness/routing#operator-role-model-permissions).
- Talk (`talk.client.create`, and `talk.session.create` for realtime or streaming
  transcription) refuses a denied model before it connects. `image_generate`,
  `video_generate`, and `music_generate` refuse denied requests and skip denied fallbacks.
- Session digests and [Activity recaps](/web/control-ui/settings#activity-tab) use the
  session owner's role.
- Visitor Access requires a model policy.

### Sandbox requirement

`sandbox: "required"` puts exec and file tools in a sandbox for every new session the person
creates, even when the agent's sandbox mode is `"off"`. Each person gets a separate
environment and workspace, shared by their own sessions. `workspaceAccess: "rw"` is reduced to
`"ro"` with an `agent/sandbox` warning.

Inviting someone to this role, or moving a member to it, fails with `sandbox_unavailable`
when an allowed agent uses Docker or Podman and that engine or its sandbox image is
unavailable. SSH and plugin backends are not checked. On the
**Access** page, **Ask OpenClaw to set it up** starts a setup chat; then select **Check
again**. **Turn on for guests…** switches Code Mode for agents whose guests would run without
it. `openclaw doctor` reports a missing engine or image and offers to build the default image.

The requirement also covers forks, recovery, cron, Voice Call, and spawned children, and
cannot be removed from a session. An unavailable backend is an error; nothing runs on the
Gateway or a node instead. `/elevated`, `exec` host overrides, and the chat bash command (`!`,
`/bash`) do not bypass it.

- A run that targets a session without the required sandbox is refused, even for an invited
  person. Voice Call does not start a turn in such a session, or for a non-agent key such as
  `global`.
- A `wake` without `sessionKey` runs in the agent's main session.
- Automation scripts of a child of a required session do not run.
- Blocked changes emit a `session-sqlite` warning; read it with
  [`openclaw logs --follow`](/cli/logs).

Sandboxes do not get the agent's GitHub credentials (`GH_CONFIG_DIR` is absent; `GH_TOKEN` and
`GITHUB_TOKEN` are blank) unless you set `agents.entries.<id>.tools.github.allowInSandbox: true`,
which mounts them at `/openclaw/github`. `openclaw security audit` warns about each such agent.
See [GitHub identity](/gateway/config-tools/github-identity#sandbox-opt-in).

<a id="sandbox-exclusions" />

<Warning>
A required sandbox contains the session's exec and file tools, not the Gateway host.
Configure these paths before you admit people you do not trust with the host.
</Warning>

- Code Mode under the default `node` executor runs in the Gateway process. Use the
  [QuickJS executor](/tools/code-mode/executors#choose-an-executor).
- [CLI backends](/gateway/cli-backends) such as Claude CLI run their own tools on the Gateway
  host. Exclude them with `modelPolicy`.
- A role with `operator.write` or `operator.admin` can call `node.invoke` (for example
  `system.run`) on a paired node. Node command policy and approvals still apply. The guest
  preset lacks these scopes.
- `sessions.others: "view"` shows complete shared transcripts. Keep sensitive work in drafts.
- GitHub publication uses the shared account. See
  [Workflow and CI changes](/gateway/config-tools/github-identity#workflow-and-ci-changes).

### Scope ceiling

A role's `scopes` limits every other grant: connection auth, identity grants, pairing, scope
upgrades, and trusted-proxy HTTP requests. It never adds scopes. Implied scopes count: a write
grant under a read-only role keeps `operator.read`, and an admin grant under a write role keeps
`operator.write`. An empty role stays empty.

- Plugin HTTP requests and WebSocket upgrades without a scope header start with
  `operator.write`, then apply the role. With roles on, Control UI plugin requests need a
  matching identity.
- [Principal-bound remote ingress](/plugins/sdk-gateway-ingress) uses the lower of its
  approved access and the role. **Read + write** means `operator.read` and `operator.write`;
  **Full** means `operator.admin`.
- An administrator-approved
  [channel identity link](/concepts/user-model#channel-identity-links) makes the sender a
  channel owner when their role has `operator.admin`, or, with roles off, when a matching
  identity grant does.
- A linked channel sender runs under their role. Without access, a mention, direct message, or
  command gets one refusal; other group messages get no reply. Senders in
  `commands.ownerAllowFrom` keep owner authority.

Roles do not filter diagnostic methods such as `audit.run.inspect`, and `operator.write` allows
Gateway-wide tool calls and node commands. Use separate Gateways for people who must not share
these.

## Identity scope grants

`gateway.auth.identityScopes` grants operator scopes to verified user
identities from trusted-proxy auth or Tailscale WhoIs:

```json5
{
  gateway: {
    auth: {
      identityScopes: {
        "admin@example.com": ["operator.admin"],
        "operator@example.com": ["operator.read", "operator.write"],
      },
    },
  },
}
```

Email keys ignore case; other identities must match exactly. Unknown scope names are rejected.

The Gateway resolves scopes in this order:

1. Device authorization sets the base scopes. `x-openclaw-scopes` limits what a trusted-proxy
   Control UI device can request. A session without a device has none.
2. The identity grant is added.
3. `x-openclaw-scopes` limits the total. A missing header means no limit; an empty header
   leaves no scopes.
4. The named role limits the result.

`hello.auth.scopes` shows the result. Identity grants last for the session and do not change
pairing. Token, password, no-auth, and `node` connections do not get them.

## Method scope is only the first gate

Each method needs at least the scope below. The handler can then apply stricter checks.

| Method                                                       | Required scope                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent`                                                      | `operator.write`; `operator.admin` for `/new` or `/reset`.                                                                                                                                                                                                                                                  |
| `chat.send`                                                  | `operator.write`; `/config set` and `/config unset` also need `operator.admin`.                                                                                                                                                                                                                             |
| `node.invoke`                                                | `operator.write`; `operator.admin` to relay `browser.proxy`, `browser.proxy.upload.v1`, `fs.listDir`, or `terminal.upload`.                                                                                                                                                                                 |
| `fs.listDir` (top-level RPC)                                 | `operator.write` on the Gateway host (non-admins limited to agent workspaces); `operator.admin` with `nodeId`.                                                                                                                                                                                              |
| `plugins.sessionAction`                                      | Every scope in the action's `requiredScopes`; default `operator.write`. Non-implied scopes need an exact match or `operator.admin`.                                                                                                                                                                         |
| `sessions.create`                                            | `operator.sessions.write` or `operator.write`. See below.                                                                                                                                                                                                                                                   |
| `sessions.patch`, `sessions.patchMany`                       | `operator.sessions.write` for organization fields, `model`, `agentRuntime`, thinking level, fast mode, non-full permission modes on owned existing sessions. Full permission, sandbox, native runtime consent, privileged or unknown fields, and saving a model as the agent default need `operator.admin`. |
| `sessions.delete`                                            | `operator.write` for archived-only requests; otherwise `operator.admin`. Session scopes never delete.                                                                                                                                                                                                       |
| `session.typing`                                             | `operator.sessions.write` in own session, or `operator.write`.                                                                                                                                                                                                                                              |
| `session.reactions.list`                                     | `operator.sessions.read` and session visibility.                                                                                                                                                                                                                                                            |
| `session.reactions.set`                                      | `operator.write`, an identified author, and send or suggest permission.                                                                                                                                                                                                                                     |
| `sessions.dispatch`                                          | `operator.write` for `deviceId`, `autoDevice`, or `profileId`. Cloud profiles also need an administrator or the creator's `workerProfiles` grant.                                                                                                                                                           |
| `sessions.move`                                              | `operator.write` for Gateway or device targets; `operator.admin` for profile targets. `abandonSource: true` is valid only with a Gateway target and an offline device source.                                                                                                                               |
| `sessions.reclaim`                                           | `operator.write`.                                                                                                                                                                                                                                                                                           |
| `cloudWorkers.projectProfiles` (no target)                   | `operator.admin`.                                                                                                                                                                                                                                                                                           |
| `environments.list`                                          | `operator.read`; `operator.write` with `runtimeId`.                                                                                                                                                                                                                                                         |
| `environments.create`, `environments.destroy`                | `operator.admin`.                                                                                                                                                                                                                                                                                           |
| `worktrees.list`                                             | `operator.write`. Lists every session's paths, roots, and branches.                                                                                                                                                                                                                                         |
| `worktrees.branches`                                         | `operator.write` for workspace or registered-project paths; other host paths need `operator.admin`.                                                                                                                                                                                                         |
| `projects.list`                                              | `operator.sessions.read`: names and `repositoryIdentity` (`org/repo`). `repoRoot` and `originUrl` need `operator.write`.                                                                                                                                                                                    |
| `projects.add`                                               | `operator.write` and the `controlPlaneWrite` method flag.                                                                                                                                                                                                                                                   |
| `projects.register`, `projects.remove`                       | `operator.admin`.                                                                                                                                                                                                                                                                                           |
| `projects.rename`                                            | `operator.admin`. Agent-workspace projects are rejected.                                                                                                                                                                                                                                                    |
| `projects.searchRemote`                                      | `operator.write`.                                                                                                                                                                                                                                                                                           |
| `talk.config`                                                | `operator.read`; `includeSecrets: true` also needs `operator.talk.secrets`.                                                                                                                                                                                                                                 |
| `talk.client.*`, `talk.session.*`, `talk.speak`, `talk.mode` | `operator.talk` or `operator.write`.                                                                                                                                                                                                                                                                        |
| `audit.run.inspect`                                          | `operator.read`. Returns pseudonymized execution-identity context to every reader; use separate Gateways to keep it private.                                                                                                                                                                                |
| `device.pair.approve`                                        | `operator.pairing`, plus [device approval rules](#device-pairing-approvals).                                                                                                                                                                                                                                |
| `node.pair.approve`                                          | `operator.pairing`, plus [command-derived scopes](#node-pairing-approvals).                                                                                                                                                                                                                                 |

For `sessions.create`:

- `deviceFolder: { deviceId, path }` needs `operator.write` and a device that offers the
  folder. That folder becomes the workspace root, so set `nodeHost.workerRuns.folders` if you
  rely on `tools.fs.workspaceOnly` or exec restrictions. See
  [Existing folders on paired devices](/gateway/protocol/rpc-session-control#existing-folders-on-paired-devices).
- Incognito sessions and `execNode` need `operator.admin`.
- Without `operator.admin`, `cwd` is limited to agent workspaces. `projectId` cannot be
  combined with `cwd` or `execNode`.
- Cloning by `projectGitUrl` needs `operator.write`. Without it, only the URL of a registered
  project you can open works.

Callers without `operator.write`, such as the `guest` and `viewer` presets, see and open only
agent-workspace projects, registered projects with a public GitHub origin on the configured
host, and [granted projects](#project-grants). Private and Enterprise `internal` repositories,
other origins, and failed lookups are hidden, including in `projects.checkoutOptions` and
`commands.list`. Visibility is cached for up to 10 minutes. `repositoryIdentity` is omitted for
origins outside the configured GitHub host and does not prove read access.

`operator.read` alone cannot start, stop, or move a session. Cloud profile setup, pairing and
Connect machine, `execNode`, and arbitrary host or node paths need `operator.admin`.

## Device pairing approvals

A device keeps the role and scopes approved when it paired. Asking for more creates a new
pending request. In the Control UI, use **Settings > Profile > Your access > Request admin**;
an approver uses `device.pair.approve`.

A request above the person's role is denied, not queued; an administrator must change the role
first. The dashboard URL from `openclaw dashboard` or graphical onboarding on the Gateway host
signs in the owner's browser once without this approval.

| Request                                                                                                                                                                                          | Approver needs                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| No operator role                                                                                                                                                                                 | No operator scope approval                                    |
| Non-operator role (for example `node`)                                                                                                                                                           | `operator.admin`                                              |
| `operator.read`, `operator.write`, `operator.approvals`, `operator.sessions.read`, `operator.sessions.write`, `operator.questions`, `operator.pairing`, `operator.talk`, `operator.talk.secrets` | That scope, or `operator.admin`                               |
| `operator.admin`                                                                                                                                                                                 | `operator.admin`                                              |
| Repair with no explicit scopes                                                                                                                                                                   | The existing token's scopes; `operator.admin` if admin-scoped |

Non-admin shared-secret and trusted-proxy sessions can approve requests only within their own
scopes. Paired devices without `operator.admin` see and manage only their own entry on every
transport, including `/api/v1/admin/rpc`, `/pair pending`, and `/pair approve`. A verified
channel command owner can approve a node with `operator.pairing` alone.

## Node pairing approvals

`node.pair.approve` needs more scopes when the node declares commands. See
[Gateway pairing](/gateway/pairing).

| Declared commands                                                                                                                               | Required scopes                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| none                                                                                                                                            | `operator.pairing`                    |
| ordinary node commands                                                                                                                          | `operator.pairing` + `operator.write` |
| `system.run`, `system.run.prepare`, `system.which`, `browser.proxy`, `browser.proxy.upload.v1`, `fs.listDir`, or `system.execApprovals.get/set` | `operator.pairing` + `operator.admin` |

A node offers `computer.act` only after Computer Control is enabled on it; after approval,
calling it needs `operator.write`. Dangerous or privacy-heavy commands also need an entry in
`gateway.nodes.commands.allow`. Pairing does not replace the node's own `system.run` approval
policy.

## Shared-secret auth

A shared Gateway token or password is full operator access. OpenAI-compatible HTTP endpoints,
`/tools/invoke`, and HTTP session history grant it every default operator scope, even when the
caller declares fewer. Trusted proxy auth and private-ingress `none` honor declared scopes.

## Recovering from inactive authority

If a turn reports that operator source or execution authority is no longer active, reconnect to
the Gateway and send the message again. If you are refused, ask an administrator to restore
your access. A new conversation does not restore it.

## Related

- [Security](/gateway/security)
- [Gateway pairing](/gateway/pairing)
- [Devices CLI](/cli/devices)
- [Trusted proxy auth](/gateway/trusted-proxy-auth) — how a trusted proxy supplies the operator identity these scopes attach to
- [Gateway protocol](/gateway/protocol) — the methods these scopes authorize
- [Cloud Workers](/gateway/cloud-workers) — worker dispatch, whose environment and session calls are authorized against these scopes
