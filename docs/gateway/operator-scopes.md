---
summary: "Operator roles, scopes, and approval-time checks for Gateway clients"
read_when:
  - Debugging missing operator scope errors
  - Reviewing device or node pairing approvals
  - Adding or classifying Gateway RPC methods
title: "Operator scopes"
---

Operator scopes gate what a Gateway client can do after it authenticates.
They are a control-plane guardrail inside one trusted Gateway operator domain,
not hostile multi-tenant isolation. For strong separation between people,
teams, or machines, run separate Gateways under separate OS users or hosts.

Related: [Security](/gateway/security), [Gateway protocol](/gateway/protocol),
[Gateway pairing](/gateway/pairing), [Devices CLI](/cli/devices).

## Connection roles

Every Gateway WebSocket client connects with one role:

- `operator`: control-plane clients such as CLI, Control UI, automation, and
  trusted helper processes.
- `node`: capability hosts (macOS, iOS, Android, headless) that expose
  commands through `node.invoke`.

Operator RPC methods require the `operator` role. Node-originated methods
require the `node` role.

## Scope levels

| Scope                     | Grants                                                                                                                                  | Also satisfies                                                         |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `operator.read`           | Read-only status, lists, catalog, logs, session reads, retained audit and execution-identity diagnostics, and other non-mutating calls. | `operator.sessions.read`                                               |
| `operator.sessions.read`  | Read visible sessions, history, and session metadata without general Gateway read access.                                               | none                                                                   |
| `operator.sessions.write` | Read visible sessions, organize owned sessions, and start or continue the authenticated person's own work.                              | `operator.sessions.read`                                               |
| `operator.write`          | Mutating operator actions: sending messages, invoking tools, updating talk/voice settings, node command relay.                          | `operator.read`, both session scopes, `operator.cron`, `operator.talk` |
| `operator.cron`           | Conversation-scoped automation access through an authenticated agent turn. Not direct human mutation or global administration.          | none                                                                   |
| `operator.admin`          | Administrative access: config mutation, updates, native hooks, reserved namespaces, and high-risk approvals.                            | every `operator.*` scope                                               |
| `operator.pairing`        | Device and node pairing management: list, approve, reject, remove, rotate, revoke.                                                      | none                                                                   |
| `operator.approvals`      | Approval APIs, with an own-request restriction for invited session access.                                                              | none                                                                   |
| `operator.questions`      | Listing, reading, answering, and resolving interactive questions.                                                                       | none                                                                   |
| `operator.talk`           | Creating, steering, and closing Talk sessions without general Gateway write access.                                                     | none                                                                   |
| `operator.talk.secrets`   | Reading Talk configuration with secrets included.                                                                                       | none                                                                   |
| `operator.talk.context`   | Giving one Gateway-relayed Talk session its own `sessionContext`. No default connection or setup profile carries it.                    | none                                                                   |

`operator.talk.context` is a separate grant, not a broader Talk level. Session
context becomes part of the realtime model's system text for that call, so
`operator.talk` and `operator.write` do not include it, and CLI defaults,
setup codes, and mobile handoffs do not request it. Grant it only to an
integration you trust to shape the realtime prompt for its own calls, such as a
phone bridge. See [Talk session context](/nodes/talk/realtime-sessions#session-context-grant).

Unknown future `operator.*` scopes require an exact match unless the caller
holds `operator.admin`. Session scopes do not grant general diagnostics,
configuration changes, Gateway-wide tool invocation, or publication outside the
own-session shared-account path.

RPCs, events, and background tools use the same scope rules. When an agent tool
call needs a scope that the turn's role lacks, the tool result names the refused
tool and tells the model to ask a Gateway admin instead of retrying; the Gateway
log keeps the missing scope.

`config.get` answers by scope. With `operator.admin`, it returns the redacted
snapshot, including `raw` source text. Without it, it returns only display and
policy values (appearance, session keys, agent models and tool policy, MCP
server names and origins, plugin activation) in `config` and `runtimeConfig`,
with `raw` and `parsed` set to `null`.

### Automations

`operator.cron` lets a fresh authenticated conversation turn create automations
and manage jobs owned by that conversation and account. Editing, pausing,
running, deleting, or changing scratch of your own automations through the
Control UI, CLI, or Gateway API requires `operator.write` in both your role and
your paired device grant; `operator.read`, `operator.cron`, or ownership alone
is not enough. Other people's automations stay read-only without `operator.admin`. `operator.cron` does not make the
requester a Gateway owner. Combine it with `operator.sessions.write` to also
start conversations. Read-only and session-only scopes do not imply
`operator.cron`.

| Action                                  | Requirement                                                                        |
| --------------------------------------- | ---------------------------------------------------------------------------------- |
| Global scheduler status                 | `operator.read`                                                                    |
| Global creation and administration      | `operator.admin`                                                                   |
| Manage automations across conversations | Fresh admin chat turn from the Control UI or a native app UI with `operator.admin` |
| Deployment-wide caller-only restriction | `tools.gatewayPolicy.automations.scope: "caller"`; overrides admin management      |

The **Owner** field under **Agent** shows the human responsible for an
automation. The current owner or an administrator can select another existing
profile. Transferring ownership pauses the automation, cancels any active
occurrence, and retires captured operator authority; the recipient must
recapture runtime authority when required before resuming model execution.
Model execution uses the owning agent's credentials or the automation's explicit
`model@profile` pin. Jobs without trusted creator provenance remain
administrator-managed.

Human ownership does not grant host command execution, arbitrary session
routing, or bypass tool and approval policies. Scheduled continuations keep the
creator's actual scopes and do not become admin runs. Browser and native UI
(macOS, Linux, iOS, Android) administrator turns use the same automation
delegation policy; timing-only edits cannot upgrade a job's delegation.

### Self-service exceptions

These read-scoped methods change only the caller's own data and do not grant
general write access:

| Surface                                                                     | Requirement                                                  | Still needs `operator.admin`                                                |
| --------------------------------------------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------- |
| Own display name, avatar, credit preference                                 | `operator.read` or `operator.sessions.read`                  | Editing others, assigning roles, linking identity aliases, merging profiles |
| `users.github.*` (connect, poll, cancel, reconnect, disconnect own account) | `operator.read` plus the exact authenticated durable profile | System and per-agent GitHub changes                                         |

Under session-only scopes, avatar downloads are limited to the caller's
profile. `users.github.*` does not expose team secrets or mutate shared
configuration.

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

Limits for session-only callers:

- Writers act on their own sessions only; other people's visible sessions,
  including shared ones, stay read-only. Session grants never delete sessions or
  change sharing and visibility. Full permission mode, sandbox changes, and
  context-window changes need `operator.admin`.
- Another person's Activity timeline and per-person counts return `FORBIDDEN`.
  Presence device, network, connection, and email details, `presence.query`,
  assistant media file reads, and the full `tools.effective` response need
  `operator.read` ([presence](/gateway/protocol/presence#broadcast-event-scoping)).
- `sessions.diff` returns `not_git` for unmanaged private sandbox workspaces,
  retryable `UNAVAILABLE` if the workspace changes mid-read (refresh Review), and
  `FORBIDDEN` for authorization failures.
- A caller whose role requires a sandbox cannot read an unsandboxed host
  workspace through another person's session. Reads outside the session root
  also need Gateway-host file access and permission to start a turn there.
- `canvas.document.view` without `sessionKey` needs `operator.read`. Canvas
  imports need a saved widget receipt in the dashboard conversation.
- Live HTML dashboards can run only an approved named `github.actions.runs`
  query; the Gateway fixes its repository, workflow, branch, filters, limit, and
  fields and rejects overrides. `board.data.read` bindings need broader access.
- Shared publication is offered only for sessions with a managed worktree or
  repository workspace with a supported GitHub remote; reconnect after it
  changes. Personal accounts and receipts need `operator.read`; personal
  publication and workflow-definition changes need `operator.write`. See
  [GitHub connections](/concepts/user-model#github-connections).
- A fork of a Draft stays Draft unless the request selects another audience, and
  is refused when new Draft creation is disabled.
- A session writer allowed to use an agent can open and start its unused main
  conversation, becoming its creator.
- Sessionless questions and secret prompts keep `operator.questions` and
  administrative checks. Direct `agent` RPC calls keep their broader scopes.

## Named operator roles

Team Gateways enable named-role enforcement by setting `gateway.roles.default`.
This binds authenticated durable profiles to named operator roles, including the
administrator who sets it. Before turning on a default, assign yourself a role
that includes `operator.admin`. The Gateway refuses a role change (a config
write to `gateway.roles` or `users.setRole`) that would leave the profile making
it without `operator.admin`, and the Control UI Roles page asks who stays an
administrator before it sets a default. The gateway owner and shared-token
connections are never under roles, so `openclaw config unset gateway.roles.default`
on the Gateway host always turns enforcement off.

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

Administrators can manage roles in the Control UI under **Settings → Team →
Roles**: create, duplicate, edit and delete definitions, choose the default
role, and assign people. Edits use `config.patch`, so a concurrent change is
reported instead of overwritten.

A role's agent list also covers `memory.search`, `memory.get`,
`memory.status`, `agents.files.*`, `agents.workspace.*` and `doctor.memory.*`.
When such a request omits the agent, the Gateway default agent must be in the
list. Agent discovery and the Control UI agent picker show only allowed agents;
discovery does not change which existing sessions the caller can read.

### Role assignment

Resolution order: a valid explicit `users.setRole` assignment, then the
`byGithubLogin` mapping for the profile's cached verified primary GitHub
identity, then `gateway.roles.default`.

- `users.setRole` (administrator) takes `{ profileId, role }`; `role: null`
  clears the assignment, even when enforcement is off. Changes close that
  profile's connections; reconnecting applies the new ceiling.
- `users.getRole` takes an exact email alias or profile ID and returns the
  assigned role, effective role, and source. Both are in the full `gateway`
  chat tool, not the maintenance-only tool profile.
- `users.list` reports `role` (explicit assignment), `effectiveRole`, and
  `roleSource` (`"assigned"`, `"githubLogin"`, or `"default"`).
- `byGithubLogin` keys match case-insensitively after trimming. Malformed and
  duplicate normalized logins are rejected. Every mapped role must exist.
  Profiles without a cached GitHub identity never match.

Without a default, roles govern only current OpenClaw ID members through their
canonical linked profile. Others keep the access of a Gateway without `roles`;
`users.setRole` can still save assignments that take effect once a default is
set.

An enforced person with no resolvable role, or a role with no scopes, gets
`OPERATOR_ACCESS_DENIED`. Owner devices keep owner authority; device pairing
does not override the role ceiling. When the role does not allow administrator
access, **Settings > Profile > Your access** hides **Request admin**: ask an
administrator to change the role, then reconnect. The optional
`hello-ok.auth.roleAllowsAdmin` field reports this for presentation only.

When `gateway.roles.default` is set, identity-authenticated operator connections
do not receive reusable device or bootstrap tokens. Device-token or
bootstrap-token authentication without a verified user identity is rejected for
operator connections and HTTP requests. Reconnect through the trusted proxy or
another verified identity, such as Tailscale; a device-token connection through
Tailscale Serve carries the Tailscale identity. Node connections and
shared-secret/password access are unaffected.

### Access policy plugins

Set `accessPolicyPlugin` to the exact plugin ID when that plugin must confirm
the person's current access. For example, Visitor Access requires
`accessPolicyPlugin: "visitor-access"` on its restricted default role. A denied
connection receives `OPERATOR_ACCESS_DENIED`. The requirement stays enforced
when the plugin is missing, disabled, broken, or starting; restore the plugin to
admit the role. Config validation accepts an unavailable plugin so the Gateway
can start for repair.

### Live reload

With live config reload enabled, edits to `gateway.roles` and
`gateway.auth.identityScopes` apply without a restart. Clients reconnect to get
the current ceiling, except for edits confined to `modelPolicy`, project grants,
or identity-scope edits that leave a connection's resolved grants unchanged.
When a role change widens access, open connections reconnect to pick it up.
Changing a connection's grants revokes its retained and delegated work;
restoring the grant does not revive it. A rejected reload keeps the last applied
configuration.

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

Membership can raise `"invited"`, `"view"`, or `"suggest"` access for one
session. To enable invitation-only discovery, set the guest role's
`sessions.others` to `"invited"`, assign profiles, and reconnect them. The
creator or an admin can add members directly or by selecting a human @mention
in a chat; the committed message grants membership to recipients with
`"invited"` access or a `"view"`/`"suggest"` role with `maxInvitedAccess`.
Removing a member revokes access; replaying the old message cannot regrant it.

Explicitly published sessions stay readable through sanitized public transcript
links, which do not grant membership or expose raw history, tools, or files.
**Shared** visibility alone does not make a session public.

An invited collaborator (`"invited"` or `maxInvitedAccess`) may only tighten a
session's permission mode (`read-only` < `guarded` < `workspace` < `full`) and
cannot clear an override to Default. This does not apply to the creator,
administrators, role-wide `write` teammates, or `view`/`suggest` members without
`maxInvitedAccess`. `full` and `sandboxMode` changes require `operator.admin`.
See [Session permission modes](/gateway/permission-modes).

### Invited participation

`sessions.maxInvitedAccess` is an opt-in ceiling for roles with
`sessions.others` set to `"invited"`, `"view"`, or `"suggest"`. Access per
session is the lower of the stored invitation level (unspecified means `"read"`)
and this ceiling. On `"view"` and `"suggest"` roles it applies only to member
sessions. A `"send"` invitation permits bounded participation with a
session-read scope, not general write authority.

`sessions.invitedPermission` caps each participant input at the lower of this
value and the session's permission mode:

| Value         | Behavior                                         |
| ------------- | ------------------------------------------------ |
| `"read-only"` | Denies file mutations.                           |
| `"guarded"`   | Uses human approval.                             |
| `"workspace"` | Default. Uses the command reviewer.              |
| `"full"`      | Removes the participation-specific exec ceiling. |

File tools stay contained to the session root in every mode; participant exec
starts only inside it, which is not an OS sandbox. Human approvals remain
creator/admin-only. Queued inputs keep the captured ceiling. On a role with
`maxInvitedAccess`, `sandbox: "required"` governs sessions the role owns;
participation uses the other session's sandbox settings.

**Participant tools.** Set `sessions.invitedTools` to replace the defaults or
`sessions.invitedAlsoAllow` to add to them. Setting both is an error.
`invitedTools: []` permits no tools; `invitedAlsoAllow: []` keeps the defaults.
The defaults are `read`, `write`, `edit`, `apply_patch`, `ls`, `exec`,
`process`, `sessions_spawn`, `sessions_yield`, `session_project`,
`github_publish`, `skills_search`, `skills_read`, `web_search`, `web_fetch`,
`tool_search`, `tool_describe`, `dispatch_action`, `view_image`, and
`progress_card`. Lists use ordinary tool-policy names, groups, and wildcards.

```json5 validate=false
{
  sessions: {
    others: "invited",
    maxInvitedAccess: "send",
    invitedTools: ["read", "ls", "tool_search", "tool_describe", "dispatch_action"],
  },
}
```

```json5 validate=false
{
  sessions: {
    others: "invited",
    maxInvitedAccess: "send",
    invitedAlsoAllow: ["browser"],
  },
}
```

- Include `tool_search`, `tool_describe`, and `dispatch_action` when the
  participant needs deferred tools.
- A participant with automation access can edit their own automations;
  allowing `automations` lets them create jobs within the invitation.
- The `openclaw` tool is always denied. Participants cannot change Gateway
  config, roles, membership, or plugins, reload plugins, or restart the
  Gateway, even with `"*"`.
- Participant `sessions_spawn` creates only hidden, same-agent children with
  the same invitation and ceilings. Child exec approvals need the session
  creator.
- Plugin JavaScript, MCP servers, desktop access, and channel credentials are
  not sandboxed by the tool list.
- Participant turns require Gateway-local **OpenClaw** execution, not a
  native/CLI harness or remote worker.
- Tool policy belongs to the role. To give one person different tools,
  duplicate the role and assign them to it.

**Tool access requests.** The participant's turn lists the session's full tool
catalog; the participant list applies when a tool is called. A tool no
participant can use (such as `openclaw`) is refused with
`participation.status: "not_grantable"`. A tool another policy denies keeps
that refusal. When the invitation is the only reason a listed tool is refused,
the call is held and the session creator gets an access request in connected
approval clients, showing the participant, tool, and arguments. The
participant's turn tells the agent to make such calls rather than refuse them
in advance. Only the
creator can answer. Requests are not sent to chat channels or push
notifications. Tools reached through tool search or `dispatch_action` are
refused rather than held.

| Answer                     | Effect                                                                                                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Allow once**             | Runs that exact call. The next call is held again.                                                                                                                                                            |
| **Allow for this session** | Runs the call and lets the participant use the tool from their next message. Not offered for Gateway owner-only tools, `session_project`, `automations`, `github_publish`, or in the iPhone and Android apps. |
| **Deny**                   | Returns a refusal.                                                                                                                                                                                            |
| No answer in two minutes   | Refusal; the request stays in history. Immediate refusal when no approval client is connected.                                                                                                                |

These refusals have `participation.status: "requestable"`, a
`participation.access` of `denied`, `no_response`, `no_reviewer`, `pending`,
`granted`, `cancelled`, or `unavailable`, and `approvalId` when there is one.
A second call while a request is pending returns `pending`. After **Allow for
this session**, a further call in the same turn is refused with `granted`.
Stopping the run cancels the request.

Session grants appear in Session details under People as **Allowed for this
session**. The creator and session administrators can **Revoke** a grant there
or with `session.members.revokeToolGrant`; `session.members.listEvidence`
returns grants as `toolGrants`. Grants end when the participant is removed or
lowered below send access, or the session is reset or gets a new transcript.
They are not copied to forks, and reinviting does not restore them.

Removing membership or lowering it below `send` blocks new participant work;
re-adding it does not revive cancelled input. Narrowing invitation tools or
permission narrows retained work; widening does not.

To keep a participant's grants beyond the session, a role administrator can
select **Make permanent…** in People. If the participant is the only person
explicitly assigned a role that is neither the default nor a GitHub login
mapping target, **Add to their role** adds the tools to that role with
`config.patch`. Otherwise the dialog copies the role for that person and
assigns it with `users.setRole`, which reconnects them. The tools go into
`sessions.invitedTools`, or `sessions.invitedAlsoAllow` when the role uses
default tools. The dialog then removes the session grants with
`session.members.revokeToolGrant` and `coveredByRole: true`, which does not
stop running work. A failed step is reported and retried alone.
`session.members.listEvidence` offers the `makePermanent` grant action only to
viewers who can call `config.patch` and `users.setRole`.

Participant turns use Code Mode only when the agent's
[Code Mode executor](/tools/code-mode/executors) is QuickJS and available;
under `node`, they run without Code Mode. Each tool call from a QuickJS cell is
checked like a direct call. `catalog.search` needs `tool_search`, `API.read`
needs `tool_describe`, and `skills.list` needs `skills_search`. `store` and
`load` return a refusal, and a participant's `wait` cannot resume another
turn's cell. The **Remote access** page names agents whose guests would run
without Code Mode, and administrators can switch them to QuickJS there.

### Project grants

Set `projects` to registry project IDs, or `"*"` for every registered project,
to share private repositories with a role that lacks `operator.write`. Grants
add to the public-repository access described under
[Method scope is only the first gate](#method-scope-is-only-the-first-gate).
A granted project appears in `projects.list` and opens through
`sessions.create`, native background spawns, inherited child checkouts, and
[conversation moves](/tools/session-project). The Gateway always creates an
isolated managed worktree when the grant is the only reason the caller can use
the project. A `projectGitUrl` naming a granted project opens it like its
`projectId`. Grants do not extend folder browsing, `cwd`, cloning by URL, or
`projects.searchRemote`.

For a private GitHub repository, the person needs a verified github.com account
that can read it. The Gateway checks with its GitHub service credential
(`gateway.controlUi.github.token`, or `GH_TOKEN` / `GITHUB_TOKEN`), which must
read collaborator permissions. No account, permission, credential, or answer
from GitHub means no access. With a GitHub Enterprise `gateway.github.host`,
grants do not admit private repositories on that host. Listings may lag up to
10 minutes; each source handoff asks GitHub again. Unknown project IDs are
ignored. Removing a grant denies new sessions and checkouts but keeps existing
checkouts. Agent-workspace projects are governed by `agents`.

```json5
{
  gateway: {
    roles: {
      definitions: {
        guest: {
          sessions: { others: "invited" },
          agents: ["roboclaw"],
          scopes: ["operator.sessions.read", "operator.sessions.write"],
          projects: ["handbook"], // or "*" for every registered project
        },
      },
    },
  },
}
```

### Session approvals

When access comes from a session invitation, a noncreator collaborator can list,
inspect, and resolve only approvals raised by their own profile, including
approval events and notifications. Unattributed approvals do not qualify. This
is a restriction, not a grant: approval scopes and reviewer/device bindings
still apply. Creators, administrators, role-wide teammates, and device-based
approvers are unaffected.

### OpenClaw ID member roles

A member's linked Gateway profile role is the single authority across OpenClaw
ID, trusted proxy, Tailscale, and other identified sign-in routes. Invite
approval assigns the invite's role; an owner or `operator.admin` administrator
can change it with `users.setRole` or **Settings → Team → Roles**. The
membership role shown in Discovery and Access is a label for the profile role.
On upgrade, the Gateway imports each member's membership role into an
unassigned profile once and keeps explicit assignments.

Role changes disconnect the person, including tunnels, and revoke their
active, queued, child, and resumed runs.

Enabling OpenClaw ID installs missing presets, keeping existing definitions,
defaults, and assignments. Installing presets rewrites the config file as JSON
and removes JSON5 comments, even with `gateway.reload.mode: "off"`. If the
saved activation cannot apply at runtime, OpenClaw ID service status asks for a
Gateway restart.

| Preset     | Scopes                                                           | Agents | Other sessions                                  |
| ---------- | ---------------------------------------------------------------- | ------ | ----------------------------------------------- |
| `admin`    | `operator.admin`                                                 | all    | writable; assigned to nobody by default         |
| `operator` | read, write, approvals, questions, talk                          | all    | writable; default invite role                   |
| `viewer`   | `operator.sessions.read` (no logs, `users.list`, or diagnostics) | all    | viewable                                        |
| `guest`    | `operator.sessions.read`, `operator.sessions.write`              | all    | invited only, up to Send; `sandbox: "required"` |

Presets are editable. A member with `operator.admin` is a Gateway
administrator, not the shared Gateway owner. Membership changes, invitations, approvals of members or owner devices, node
admission, the owner roster, Discovery publication, and root/recovery
ceremonies still need an owner-device signature. Administrator scope is not an
owner signing key.

A member's sandbox requirement comes from their role, even without
`gateway.roles.default`. **Access** warns when an invite's role requires
sandboxing but Docker or Podman is unavailable; set up
[sandboxing](/gateway/sandboxing). Before inviting someone you do not trust
with the machine, review the [sandbox exclusions](#sandbox-exclusions).

Missing role definitions deny member admission everywhere. With OpenClaw ID
enabled and a role catalog present, `openclaw doctor` reports missing member
definitions, missing presets, unavailable Docker or Podman backends, and stored
assignments with no effect because the default is absent. Preset repair needs
confirmation (or `--fix`/`--yes`) and never sets a default or assignments.
Queued GitHub publication rechecks the member's role before later writes. See
[OpenClaw ID remote access](/concepts/experimental-features#member-roles).

### Access program grants

An operator with `operator.admin` can use eligible Access programs when the role
omits `accessPrograms`. An explicit `accessPrograms.cyber` list is a ceiling,
including for administrators; an empty list permits Standard only. Operators
without `operator.admin` get Standard by default, and need an entry for each of
Blue and Red:

```json5 validate=false
// Inside gateway.roles.definitions.maintainer
accessPrograms: { cyber: ["daybreak_blue", "daybreak_red"] },
```

Red does not imply Blue, or the reverse. Grants come from the effective role,
not per person, and are independent of `modelPolicy`. The selected model,
provider account, and runtime must also advertise the program. Changing grants
revokes existing work. Shared-secret use and Gateways without
`gateway.roles.default` keep provider capability checks only. Runtimes that
cannot enforce a role's model or Access restrictions fail before inference.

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

Lists accept exact `provider/model` references, source-agent aliases, and
trailing wildcards (`provider/*`, `provider/family/*`, `provider/restricted-*`).
Other wildcard placements are rejected. Exclusions match resolved identities,
so aliases cannot bypass them.

Without `allow`, the policy follows the configured models of each kind minus
`deny`: the source agent's text models, Talk voice and transcription models,
generation chains, and image and PDF models. A model named in a request (a
tool's `model`, or a Talk `provider` or `model`) must be one of the source
agent's text models. With `allow`, every model must match `allow`, for example
`openai/gpt-realtime-*` or `openai/gpt-image-*`.

- The policy is an additional ceiling on agent rules. Fallback chains are
  filtered; an empty result is an error. Removing a model cancels its active
  requests.
- Uncertified plugin runtimes, including Codex, refuse restricted requests with
  a compatible-runtime error; the built-in OpenClaw runtime is certified.
- Talk sessions (`talk.client.create`, and `talk.session.create` in realtime or
  streaming transcription mode) refuse a denied model before opening a provider
  session. `image_generate`, `video_generate`, and `music_generate` refuse
  denied requested models and skip denied chain entries.
- Session observer digests and Activity recaps use the session owner's role
  (or the authenticated creator's). See
  [Activity tab](/web/control-ui/settings#activity-tab).
- Omitting `modelPolicy` keeps the role's model access. Visitor Access requires
  an explicit model policy. For native Codex limits, see the
  [native model-policy boundary](/plugins/codex-harness/routing#operator-role-model-permissions).

### Sandbox requirement

`sandbox: "required"` requires a sandbox for exec and file tools in every new
session created by a person with that role, even when the agent's sandbox mode
is `"off"`. In the example above, maintainers use host execution on `roboclaw`
while guests use a per-person sandbox.

Required sandboxes are per authenticated creator: different guests get separate
environments and workspaces, and one guest's sessions share theirs. If the agent
sets `workspaceAccess: "rw"`, OpenClaw reduces it to `"ro"` for these sessions
and logs an `agent/sandbox` warning.

Creating an OpenClaw ID invite for the role, or changing a member to it, fails
with `sandbox_unavailable` unless every allowed agent has a reachable Docker or
Podman backend and sandbox image. The **Access** page disables unready roles;
**Ask OpenClaw to set it up** starts a setup chat, then choose **Check again**.
SSH and plugin backends do not block. An advisory notice names agents whose
guests would run without Code Mode; **Turn on for guests…** shows the config
change and rechecks readiness after saving. `openclaw doctor` reports a missing
engine or image for existing members and offers to build the default image.

The requirement is recorded before a session first runs, follows forks,
recovery, cron, Voice Call, and spawned children, and cannot be removed later.
Blocked overwrites emit a `session-sqlite` warning; inspect them with
[`openclaw logs --follow`](/cli/logs). An unavailable backend is an error, not a
fallback to the Gateway or a node. `/elevated`, `exec` host overrides, and
configured host targets do not bypass it. The chat bash command (`!`, `/bash`)
runs in the sandbox.

- Session-run admission rejects a target without the required sandbox stamp,
  even when the requester is invited. A `wake` without `sessionKey` runs in the
  agent's main session.
- Voice Call keeps the requirement of the `voicecall.initiate` or
  `voicecall.start` caller, or the session that used the `voice_call` tool. A
  call routed to an existing session without the requirement, or to a non-agent
  key such as `global`, does not start a turn.
- Recovery and branching requested by another person use that person's role.
  Automation scripts of a child of a required session do not run.

By default, the agent's managed GitHub identity is not injected into sandboxed
execution: `GH_CONFIG_DIR` is absent, and `GH_TOKEN` and `GITHUB_TOKEN` are
blanked. Set `agents.entries.<id>.tools.github.allowInSandbox: true` to mount
it read-only at `/openclaw/github` in that agent's Docker or Podman sandbox.
Effective `"shared"` scope refuses this and logs a warning;
`openclaw security audit` warns for each opted-in agent. See
[GitHub identity](/gateway/config-tools/github-identity#sandbox-opt-in).

<a id="sandbox-exclusions" />

A required sandbox contains the session's exec and file tools, not the Gateway
host. Configure these paths before admitting people you do not trust with the
host:

- Code Mode under the default `node` executor runs in the Gateway process. Use
  the [QuickJS executor](/tools/code-mode/executors#choose-an-executor).
- [CLI backends](/gateway/cli-backends) such as Claude CLI run their own tools
  on the Gateway host. Exclude them with the role's `modelPolicy`.
- A role with `operator.write` or `operator.admin` can call `node.invoke` (for
  example `system.run`) on a paired node directly. Node command policy and
  approvals still apply. The stock guest preset lacks these scopes.
- `worker-turn` cloud workers receive the agent's shared GitHub identity
  regardless of `allowInSandbox`. Keep restricted people off worker profiles.
- `sessions.others: "view"` exposes complete shared transcripts. Keep sensitive
  work in draft sessions.
- Gateway-brokered GitHub publication uses the shared account. See
  [Workflow and CI changes](/gateway/config-tools/github-identity#workflow-and-ci-changes).

### Scope ceiling

A role's `scopes` caps scopes from connection auth, identity grants, pairing,
scope upgrades, and authenticated trusted-proxy HTTP requests. It only filters
existing grants and honors implications: a write grant under a read-only role
keeps `operator.read`; an admin grant under a write role keeps `operator.write`.
An empty grant or role stays empty. A role with only `operator.admin` permits
the Control UI's full scope request, but approval is still required.

- Plugin HTTP requests and WebSocket upgrades without a scope header start with
  `operator.write`, then apply the ceiling. Control UI plugin grants carry the
  profile in a signed cookie and are rejected without a matching identity when
  roles are enabled.
- [Principal-bound remote ingress](/plugins/sdk-gateway-ingress) intersects its
  plugin-approved ceiling with the role. **Read + write** uses `operator.read`
  and `operator.write`; **Full** uses `operator.admin`, still limited by the
  role. Ingress never issues a reusable device token.
- An administrator-attested
  [channel identity link](/concepts/user-model#channel-identity-links) inherits
  channel-owner authority from the role's `operator.admin`. With enforcement
  off, a matching administrative identity-scope grant is used instead.
- A linked channel sender always runs under its role. With no scopes or a
  refused access policy, a mention, direct message, or command gets one refusal;
  other group messages get no reply. Senders in `commands.ownerAllowFrom` keep
  owner authority.

Named roles organize collaboration within one trusted Gateway. Diagnostic audit
methods such as `audit.run.inspect` stay `operator.read` surfaces not filtered
by role, and `operator.write` still authorizes Gateway-wide tool invocation and
node command relay. Use separate Gateways when mutually untrusted people must
not share diagnostics or write authority.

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

Email keys match case-insensitively; other identities match exactly. Config
validation rejects unknown scope names.

Connection authority is resolved in this order:

1. For trusted-proxy Control UI connections, `x-openclaw-scopes` caps device
   enrollment or upgrade requests; device authorization sets the persistent
   scopes. A device-less session contributes no self-declared scopes.
2. A matching identity grant is unioned with those scopes.
3. `x-openclaw-scopes` caps the union. An absent header means no cap; an empty
   header yields no scopes. An `operator.write` grant with an `operator.read`
   cap yields `operator.read`.
4. An effective named role's ceiling is applied.

The result drives `hello.auth.scopes` and method authorization. Identity grants
are session-only and do not change pairing records. Token, password, no-auth,
and `node`-role connections receive no grant.

## Method scope is only the first gate

Each Gateway RPC has a least-privilege method scope that decides whether a
request reaches its handler. Params-aware methods derive it before dispatch.
Handlers can then apply stricter checks. Session mutation authority comes from
negotiated scopes, not `client.id` or `client.mode`.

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
| `talk.session.create` with `sessionContext`                  | Also `operator.talk.context`; `operator.talk` and `operator.write` do not satisfy it. Requests without the field are admitted as before.                                                                                                                                                                    |
| `audit.run.inspect`                                          | `operator.read`. Returns pseudonymized execution-identity context to every reader; use separate Gateways to keep it private.                                                                                                                                                                                |
| `device.pair.approve`                                        | `operator.pairing`, plus [device approval rules](#device-pairing-approvals).                                                                                                                                                                                                                                |
| `node.pair.approve`                                          | `operator.pairing`, plus [command-derived scopes](#node-pairing-approvals).                                                                                                                                                                                                                                 |

`sessions.create` details:

- Existing device folders (`deviceFolder: { deviceId, path }`) need
  `operator.write`, a session host advertising folder support, and node-local
  consent through `nodeHost.workerRuns.folders`. The folder becomes the
  session's workspace root; set `nodeHost.workerRuns.folders` if you rely on
  `tools.fs.workspaceOnly` or exec restrictions to contain `operator.write`
  sessions.
- Incognito sessions and any `execNode` request need `operator.admin`.
- Non-admin `cwd` is limited to agent workspaces. `projectId` cannot combine
  with `cwd` or `execNode`.
- Cloning by `projectGitUrl` needs `operator.write`. Without it, a URL naming an
  openable registered project continues as that `projectId`; any other URL is
  refused and nothing is fetched.

Callers without `operator.write` (for example the `guest` and `contributor`
roles) see and open only agent-workspace projects, registry projects whose
origin is a public GitHub repository on the configured host, and
[granted projects](#project-grants). Private and Enterprise `internal`
repositories, non-GitHub origins, and failed visibility lookups are hidden from
`projects.list`, `projects.checkoutOptions`, project skills in `commands.list`,
`sessions.create`, native background spawns, and inherited child checkouts.
Visibility is cached up to 10 minutes. `repositoryIdentity` is omitted for
origins outside the configured GitHub host and is not permission to read
private content.

`operator.read` alone cannot start, stop, or move a session. Cloud profile
setup, pairing and Connect machine, direct `execNode` execution, and arbitrary
host or node paths stay `operator.admin`.

## Device pairing approvals

Device pairing records are the durable source of approved roles and scopes. A
reconnect that asks for a broader role or scopes creates a new pending upgrade
request.

A limited Control UI with broad read access can file that request through
**Settings > Profile > Your access > Request admin**; approval uses
`device.pair.approve`.

Requests outside the person's role ceiling are denied, not queued. The Gateway
rechecks the role before returning the token. The Control UI shows the denial
without **Retry**; an administrator must change the role first.

Exception: the owner profile issued on the Gateway host by `openclaw dashboard`
or graphical onboarding carries a single-use bootstrap for that browser.

| Request                                                                                                                                                                                                                   | Approver needs                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| No operator role                                                                                                                                                                                                          | No operator scope approval                                    |
| Non-operator role (for example `node`)                                                                                                                                                                                    | `operator.admin`                                              |
| `operator.read`, `operator.write`, `operator.approvals`, `operator.sessions.read`, `operator.sessions.write`, `operator.questions`, `operator.pairing`, `operator.talk`, `operator.talk.secrets`, `operator.talk.context` | That scope, or `operator.admin`                               |
| `operator.admin`                                                                                                                                                                                                          | `operator.admin`                                              |
| Repair with no explicit scopes                                                                                                                                                                                            | The existing token's scopes; `operator.admin` if admin-scoped |

Non-admin shared-secret and trusted-proxy sessions can approve operator-device
requests only within their own scopes.

For paired-device token sessions without `operator.admin`, management is
self-scoped on every transport, including HTTP plugin routes such as
`/api/v1/admin/rpc`: the caller sees and manages only its own entry.
`/pair pending` and `/pair approve` follow the same rules. A verified channel command
owner can approve a node with only the `operator.pairing` ceiling.

## Node pairing approvals

`node.pair.*` approvals are stored on the paired device record. See
[Gateway pairing](/gateway/pairing).

`node.pair.approve` derives extra scopes from the pending command list:

| Declared commands                                                                                                                               | Required scopes                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| none                                                                                                                                            | `operator.pairing`                    |
| ordinary node commands                                                                                                                          | `operator.pairing` + `operator.write` |
| `system.run`, `system.run.prepare`, `system.which`, `browser.proxy`, `browser.proxy.upload.v1`, `fs.listDir`, or `system.execApprovals.get/set` | `operator.pairing` + `operator.admin` |

Here, `fs.listDir` is the node command relayed through `node.invoke`.

For `computer.act`, the node advertises the command only after Computer Control
is enabled locally; once approved, invoking it needs `operator.write`. Commands
classified as dangerous or privacy-heavy also need a
`gateway.nodes.commands.allow` entry. Node pairing does not replace a node's
own `system.run` exec approval policy.

## Shared-secret auth

Shared gateway token/password auth is trusted operator access. OpenAI-compatible
HTTP surfaces, `/tools/invoke`, and HTTP session-history endpoints grant the
full default operator scope set to shared-secret bearer auth, even if a caller
declares narrower scopes. Identity-bearing modes, such as trusted proxy auth or
private-ingress `none`, honor declared scopes. Use separate Gateways for real
trust boundaries.

## Recovering from inactive authority

If a turn reports that operator source or execution authority is no longer
active, reconnect to the Gateway and send the message again. If reconnecting
denies access, ask an administrator to restore it. A new conversation does not
restore a revoked grant, and reconnecting never reactivates old tools or
callbacks.

## Related

- [Trusted proxy auth](/gateway/trusted-proxy-auth) — how a trusted proxy supplies the operator identity these scopes attach to
- [Gateway protocol](/gateway/protocol) — the methods these scopes authorize
- [Cloud Workers](/gateway/cloud-workers) — worker dispatch, whose environment and session calls are authorized against these scopes
