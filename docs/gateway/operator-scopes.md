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

| Scope                     | Meaning                                                                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `operator.read`           | Read-only status, lists, catalog, logs, session reads, retained audit and execution-identity diagnostics, and other non-mutating calls.                       |
| `operator.sessions.read`  | Read visible sessions, history, and session metadata without general Gateway read access.                                                                     |
| `operator.sessions.write` | Read visible sessions, organize owned sessions, and start or continue the authenticated person's own work.                                                    |
| `operator.write`          | Mutating operator actions: sending messages, invoking tools, updating talk/voice settings, node command relay. Also satisfies `operator.read`.                |
| `operator.cron`           | Conversation-scoped automation access through an authenticated agent turn. Included in `operator.write`; not direct human mutation or global administration.  |
| `operator.admin`          | Administrative access. Satisfies every `operator.*` scope. Required for config mutation, updates, native hooks, reserved namespaces, and high-risk approvals. |
| `operator.pairing`        | Device and node pairing management: list, approve, reject, remove, rotate, revoke.                                                                            |
| `operator.approvals`      | Approval APIs, with an own-request restriction for invited session access.                                                                                    |
| `operator.questions`      | Listing, reading, answering, and resolving interactive questions.                                                                                             |
| `operator.talk`           | Creating, steering, and closing Talk sessions without general Gateway write access. `operator.write` also satisfies this scope.                               |
| `operator.talk.secrets`   | Reading Talk configuration with secrets included.                                                                                                             |

`config.get` answers by scope. With `operator.admin`, it returns the redacted
snapshot, including `raw` source text. Without it, it returns only a fixed set of
display and policy values (appearance, session keys, agent models and tool policy,
MCP server names and origins, plugin activation) in `config` and `runtimeConfig`,
with `raw` and `parsed` set to `null`.

`operator.cron` allows a fresh authenticated conversation turn to create automations
and manage jobs owned by that conversation and account. It does not make the
requester a Gateway owner. Combine it with `operator.sessions.write` when the
requester also needs permission to start a conversation; `operator.write` already
includes both capabilities. Read-only and session-only scopes do not imply
`operator.cron`.

The agent runtime supplies the authenticated conversation boundary. Direct human
owner mutations require `operator.write`, including editing, pausing, running,
deleting, and changing scratch through the Control UI, CLI, or Gateway API.
`operator.read` or `operator.cron` alone does not authorize these mutations.
Existing cron-only users need `operator.write` in their role and their paired
device grant. Ownership alone does not grant write access. The Gateway checks
the stored human owner again when the change commits. Other people's automations
remain read-only without `operator.admin`. Global creation and administration
still require `operator.admin`. Global scheduler status requires `operator.read`.

Fresh authenticated admin chat turns from the Control UI or a native app UI can
manage automations across conversations. Native UI identity alone is insufficient:
the connection must hold `operator.admin`. The deployment-level
`tools.gatewayPolicy.automations.scope: "caller"` restriction still takes precedence.

The **Owner** field under **Agent** shows the human responsible for an automation.
Its current human owner or an administrator can select another existing profile.
Transferring ownership pauses the automation, cancels any active occurrence, and
retires captured operator authority. Model execution uses the owning agent's
normal credentials or the automation's explicit `model@profile` pin.
The recipient must recapture runtime authority when required before resuming model execution.
Existing jobs inherit a human owner from trusted creator provenance when available.
Jobs without that provenance remain administrator-managed.

Human ownership does not grant host command execution, arbitrary session routing,
or bypass tool and approval policies. Scheduled operator continuations retain the
creator's actual scopes and revalidate their source authority; they do not become
admin runs.

Personal profile editing is a narrowly self-scoped exception to read-only
behavior: `operator.read` or `operator.sessions.read` (including their implied
write/admin scopes) allows an authenticated person to change their own display
name, avatar, and credit preference. Avatar downloads under session-only scopes
are restricted to that person's profile. Editing someone else's profile,
assigning roles, linking identity aliases, and merging profiles still require
`operator.admin`. These edits do not grant general write access.

Personal GitHub connection management is a narrowly self-scoped exception to
read-only behavior: `users.github.*` requires `operator.read` plus the exact
authenticated durable profile. That person can connect, poll, cancel,
reconnect, or disconnect only their own account. These methods do not expose
team secrets, mutate shared configuration, or grant OpenClaw write/admin scopes. System
and per-agent GitHub changes remain `operator.admin`.

Session-scoped readers can load agent avatar images from the Control UI
`/avatar/<agentId>` route, which serves the avatar URL that `agent.identity.get`
already returns to them. Assistant media file reads still require `operator.read`.

Session-scoped readers can read shared GitHub publication options and receipts
for sessions they can view through `sessions.github.options` and
`sessions.github.status`. For these narrow callers, the shared publication option
is available only when the session has a current managed worktree or repository
workspace with a supported GitHub remote. Positive worktree target discovery reuses
verified Git metadata for up to 15 seconds; worktree ownership, registry changes,
and session access are checked on every request. Publication always resolves the
current Git remote again. Unavailable targets do not hide existing shared receipts.
Reopen the chat or reconnect after the managed workspace changes to refresh its
options. Personal account discovery and personal receipts still
require `operator.read` and the authenticated owner. The request fixes that profile
and its role and scope ceiling at admission. A reconnect or permission change does
not revoke an admitted read; the next request uses the new authority. Personal reads
never follow a profile merge into another person's credentials. Credential-generation,
session lifecycle, and workspace identity fences still protect the selected target.

With `operator.sessions.write`, a requester can publish ordinary changes from
sessions they created through the shared GitHub account. Workflow definition
changes require the original requester's current full `operator.write`
authority. Personal publication also requires `operator.write`. Every publication
still requires current session authorization. See
[GitHub connections](/concepts/user-model#github-connections).

Unknown future `operator.*` scopes require an exact match unless the caller
already holds `operator.admin`.

`operator.sessions.write` includes `operator.sessions.read`. Broad
`operator.read` also includes session reads, and `operator.write` includes both
session scopes. The session scopes do not grant general diagnostics,
configuration changes, Gateway-wide tool invocation, or publication outside
the own-session shared-account path described above.

Session readers can browse visible conversations and receive their updates.
Session-only callers cannot open another person's Activity timeline or request
their per-person activity counts. The Gateway returns `FORBIDDEN`; the Control UI
shows the restriction and removes previously loaded activity. People and owner
facets contain only the caller's own profile. Visible shared-session rows and
their attribution remain available under the existing sharing policy.
Presence stays visible as a person-only view: who is online, their last activity
time, and watched sessions the caller can read. Device, network, connection, and
email details remain `operator.read` only, as does `presence.query`
([presence](/gateway/protocol/presence#broadcast-event-scoping)).
Named roles with `operator.read` retain access to other people's activity even
when a connection requests only session scopes.
They can inspect a visible session's effective tool names with `tools.effective`.
The session-only response includes core summaries and preserves policy-filtered
GitHub action descriptions. It omits other runtime descriptions, configuration
diagnostics, and MCP connection notices.
Session visibility and requester authority are checked before returning the preview;
general Gateway read access still receives the full diagnostic response.
The Control UI can copy visible history as Markdown. Session writers can rename,
pin, archive, or restore their own existing conversations. Other people's visible
sessions remain read-only under these grants, including shared sessions.
Session grants never authorize deletion or changes to an existing session's
sharing and visibility.
Archiving a session does not grant permission to delete it.

Session readers can review changes with `sessions.diff` for conversations they can
currently read when the session has an admitted project checkout. Unmanaged
private sandbox file workspaces return `not_git`; their Files browser remains
available. Existing sharing, agent, and sandbox access rules still apply; no
general Gateway read grant is needed.

The Control UI waits for the session's projected workspace access before loading
changes. When the operator role cannot read the host workspace, Review explains
the restriction without requesting a diff. If the workspace changes during an
admitted diff read, the Gateway returns retryable `UNAVAILABLE`; refresh Review
to read the current workspace. Authorization failures remain `FORBIDDEN`.

Session readers can use `sessions.files.list`, `sessions.files.get`, and
`sessions.files.assets` for files within the workspace admitted to both the
visible session and the caller. A caller whose role requires a sandbox cannot
read an unsandboxed host workspace through another person's visible session,
including an administrator's managed worktree. This does not require write access:
ordinary read-only callers retain their admitted in-root reads, and shared
sandbox sessions retain their own private workspace. Reads outside that root also
require the session's file tools to allow Gateway-host
access and the caller to have current permission to start a turn there, including
ownership, sharing-role, agent, and sandbox checks. Such previews are read-only.
`canvas.document.preview` also accepts session read access: it returns the
caller's HTML and isolated sandbox location without reading session data.
For saved inline widgets, `canvas.document.view` also accepts session read access
with `sessionKey`: the Gateway verifies a successful saved `show_widget` result
for that document in a conversation the caller can currently read. Inaccessible
conversations and unbound documents remain denied. Broad `operator.read` callers
retain document-ID-only access.

In the Control UI, session writers can use **New Session**, send messages in
their own conversations, fork from a persisted user message in an owned settled
conversation, use **Advanced → Fork conversation** on their own conversation,
and stop their own active runs. Whole-conversation forks preserve the saved
conversation history; while the source is working, they copy through its last
completed reply. A whole-conversation fork of a Draft stays Draft unless the
creation request explicitly selects another audience. If new Draft creation is
disabled, creating that Draft copy is refused; the existing Draft remains available
for continued work.
Forking does not grant access to another creator's conversation
or change the source's workspace and isolation rules. Their model, effort,
fast-mode, and non-full permission choices use the same session grant and the
Gateway's allowed model catalog. Full permission mode, sandbox changes, and
changes to an existing session's context window still require administrator access.
Reconnecting rechecks current permission before replaying a Stop for its original run.

Own-work methods, including message sending, ordinary session creation,
recovery, and forks, accept `operator.sessions.write` where their parameters
do not require administrator access. Session ownership, current authority,
agent access, and runtime and sandbox requirements still apply.
Before anyone has used an agent's main conversation, a session writer allowed
to start sessions for that agent can open it, subscribe to it, and send its
first turn, which makes them its creator. A subscription from a session-only
reader or a writer whose role excludes that agent, or to another conversation
that does not exist yet, still gets the same not-found answer as a hidden
conversation.

Session readers can read visible dashboards and receive their updates and focus
commands. Session writers can arrange tabs and put widgets on their own
dashboards without general Gateway read or write access. Core report, progress,
and website widgets are discoverable with session-read access; plugin-specific
scopes and widget approvals remain unchanged. Canvas imports require a saved widget
receipt in the dashboard conversation, with source access retained through the write.
Broad readers keep their existing document-ID-only access.

For saved summaries, an authorized agent can publish selected results as a
`session:report`; readers consume the saved session data. For live HTML
dashboards, session readers can execute an explicitly approved named
`github.actions.runs` query using only its view ticket and query name. The
Gateway resolves its fixed repository, workflow, branch, filters, result limit,
and returned fields. Runtime query overrides are rejected. The flexible
`board.data.read` binding form requires broader access. A repository-only grant does not approve a
named query, and changing a definition requires renewed approval under the
existing policy.

The Gateway authorizes the session from the view ticket and rechecks caller
access, widget revision and view generation, and the current query grant before
returning even cached data. Approval deliberately shares matching future and
private Actions results obtained with the agent's credentials; readers need no
GitHub repository access of their own. Session visibility alone is not approval.
Other dashboard host data bindings and actions retain their broader scopes.

Session readers can also use `artifacts.list`, `artifacts.get`, and
`artifacts.download` for artifacts in a conversation they can currently read.
Both session-key and run-ID queries retain the selected session's visibility,
identity, and lifecycle checks. An artifact ID alone does not grant access to
another conversation's files; reads and downloads recheck access before returning
content.

Hidden native sub-agents started through `sessions_spawn` use the initiating
person's session-write authority for the exact owned child and its private
parent completion. The child retains that person's current authority, model
policy, and required sandbox. Direct `agent` RPC calls keep their existing
broader scope requirements; copying a child session or run identifier does not
grant launch permission.

RPCs, events, and background tools use the same scope rules. A continuation with
`operator.write` can read its GitHub identity and session state without another
interactive message. Session access and execution-lifetime checks still apply.

When an agent tool call needs a scope that the turn's role lacks, the tool
result names the refused tool and tells the model to ask a Gateway admin
instead of retrying; the Gateway log keeps the missing scope.

`question.*` also accepts `operator.sessions.write` for ordinary questions
bound to the caller's own admitted run and owned session. The Gateway records
that binding from trusted run authority, never from caller-supplied session or
run identifiers. The same ownership check filters question events and recovery
reads. Session visibility or membership alone does not grant this access.
`operator.sessions.read` alone cannot answer questions. Sessionless questions,
secret prompts, and other privileged question workflows retain their existing
`operator.questions` and administrative checks.

## Named operator roles

Team Gateways enable named-role enforcement by setting `gateway.roles.default`.
This binds authenticated durable profiles to named operator roles, including the
administrator who sets it: a profile without an assignment gets the default too.
Before turning on a default, assign yourself a role that includes `operator.admin`.
The Gateway refuses a role change (a config write to `gateway.roles` or `users.setRole`)
that would leave the profile making it without `operator.admin`, and the Control UI
Roles page asks who stays an administrator before it sets a default. The gateway owner
and shared-token connections are never under roles, so `openclaw config unset
gateway.roles.default` on the Gateway host always turns enforcement back off.
When a role change widens someone's access, their open connections reconnect to pick it up.
Each role controls access to other people's sessions,
agents available for session creation and agent runs, a maximum set of operator
scopes, and whether newly created sessions require sandboxing. It can also require
an access policy supplied by a plugin.

A role's agent list also covers requests that name an agent's workspace or
memory: `memory.search`, `memory.get`, `memory.status`, `agents.files.*`,
`agents.workspace.*` and `doctor.memory.*` refuse an agent outside the list.
When such a request omits the agent, the Gateway default agent must be in the list.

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

Administrators can also manage roles in the Control UI under **Settings → Team →
Roles**: create, duplicate, edit and delete definitions, choose the default
role, and assign people. Edits use `config.patch` against the loaded
configuration, so a concurrent change is reported instead of overwritten.

Use the administrator-scoped `users.setRole` Gateway method with
`{ profileId, role }` to assign a configured role while named-role enforcement is
enabled. Set `role: null` to clear an assignment, even when enforcement is disabled. Assignment changes immediately invalidate and close that profile's
active Gateway connections. Reconnecting applies the current role and scope
ceiling. A committed change still retires the previous access if returning the
result fails. An authorized self-downgrade receives its response before its
connection closes.

When the full `gateway` tool is available in chat, use `users.getRole` with an exact email alias or profile ID to inspect the assigned role, effective role, and source. An administrator can then use `users.setRole` with that profile ID and a configured role name, or an explicit `null` to clear the assignment and return to the mapped or default role. These actions use the requesting operator on the current Gateway, not a remote URL or token. A maintenance-only tool profile does not expose them.

The Control UI distinguishes a role ceiling from limited browser pairing. When
the authenticated role does not allow administrator access, **Settings > Profile > Your access**
explains that device approval cannot grant it and does not offer
**Request admin**. Ask a Gateway administrator to change the role if more access
is needed, then reconnect. A role that permits administrator access can still
request an upgrade for a pairing-limited browser; approval and RPC authorization
continue to check the current role.

The optional `hello-ok.auth.roleAllowsAdmin` field reports this ceiling for
presentation. Clients can ignore it; it does not grant access or change RPC
authorization.

Use `gateway.roles.assignments.byGithubLogin` to declare assignments before a
person's first login or share the same mapping across Gateways. Keys are GitHub
logins, matched case-insensitively after trimming; malformed logins and duplicate
normalized logins are rejected. Every mapped role must exist in `definitions`.
The mapping requires `gateway.roles.default`, even when the mapping is empty.
A valid explicit `users.setRole` assignment wins, followed by the mapping for the
profile's cached verified primary GitHub identity, then `gateway.roles.default`. Profiles without
a cached GitHub identity never match this mapping. Clearing an explicit assignment
with `role: null` exposes the configured mapping or default again.

`users.list` keeps `role` as the explicit assignment and reports `effectiveRole`
with `roleSource` (`"assigned"`, `"githubLogin"`, or `"default"`).
`gateway.roles.default` is optional and must name an existing definition when set.
A default enables role enforcement for all identified profiles. Without a default,
the catalog governs only current OpenClaw ID members through their canonical linked
profile, including that same person's ordinary trusted-proxy, HTTP, channel, and
background access. A stored identity link alone is not membership. Other people keep
the same authentication, scopes, attribution, and session access as a Gateway without
`roles`. `users.setRole` can still save a named assignment for them; it takes effect
only once a default turns enforcement on, which lets administrators be chosen first.
An enforced person with no resolvable role, or a role that grants no scopes, cannot
connect. An otherwise permitted connection with an empty device or header scope
ceiling may still connect for health and scope-upgrade recovery. The Control UI
explains the `OPERATOR_ACCESS_DENIED` detail. Clearing an assignment exposes any
configured GitHub mapping or default; it suspends access only when no such fallback
grants it. Owner devices retain owner authority. Device pairing still authenticates
the device; it does not override the person's role ceiling.

Set a role's optional `accessPolicyPlugin` to the exact plugin ID when that plugin
must confirm the person's current access. For example, the Visitor Access plugin
requires `accessPolicyPlugin: "visitor-access"` on its restricted default role.
A denied connection receives the `OPERATOR_ACCESS_DENIED` connect error detail,
and the Control UI explains that the account has no access.
The requirement belongs to Gateway configuration and remains enforced when the
plugin or its manifest is missing, disabled, broken, or still starting. A loaded
plugin must return current authority for the person; another plugin's policy
cannot satisfy the requirement. Configuration validation permits an unavailable
plugin reference so the Gateway can still start for repair. Independent staff
roles without this binding and the Gateway owner retain their existing access.
Restore the required plugin to admit the bound role. Removing or changing the
binding applies through the same live role-policy update described below.

With live configuration reload enabled, edits to `gateway.roles` (including
GitHub login assignments) and
`gateway.auth.identityScopes` apply without restarting the Gateway. Existing
Gateway clients reconnect to receive the current scope ceiling, except for changes
confined to model policies as described below, project grants, and identity-scope edits that leave
an operator WebSocket login’s resolved grant set unchanged. Editing another login
or reordering the same scopes preserves that connection, its accepted runs, and
queued inputs. Changing its own resolved grants revokes retained and delegated
work; restoring the grant does not revive the original authority. Clients without
verified identities, node connections, HTTP requests, and plugin auth cookies do
not consume identity-scope grants and are unaffected by these edits. Pending handshakes and
mutations recheck the policy before acquiring authority;
already-admitted runs retain their normal completion and cancellation lifecycle,
including cancellation when their original access-policy grant expires or is revoked.
Temporary access-policy evaluation failures refuse the affected operation without
revoking accepted work, including restart recovery and subagent completions.
Completion delivery keeps its existing retry policy; definite denial or a changed
original grant still cancels retained work.

When `gateway.roles.default` is set, identity-authenticated operator connections do not
receive reusable device or bootstrap tokens: those tokens are not bound to a
person and could bypass the role ceiling. Device-token or bootstrap-token
authentication without a verified user identity is rejected for operator
Gateway connections and HTTP requests. Reconnect through the trusted proxy or
another supported verified identity, such as Tailscale. A device-token operator
connection that arrives through Tailscale Serve carries the verified Tailscale
identity. Node connections,
shared-secret/password access, and Gateways without named-role enforcement retain
their existing behavior.

For sessions created by other people, `sessions.others` supports these values:

- `"none"`: hides foreign sessions from lists and targeted access, filters
  session-level usage to visible sessions, and denies Gateway-wide `usage.cost`
  because its aggregate can include hidden sessions.
- `"invited"`: shows foreign sessions only while the person is a session member.
  This applies to lists, direct links, search, history, and live session events,
  even with broad `operator.read` or `operator.write` scopes. Gateway-wide cost
  and meeting transcript archives remain unavailable because they can include
  hidden sessions.
- `"view"`: allows reading but does not allow mutation, even when a session is
  otherwise shared.
- `"suggest"`: allows viewing and the existing suggestion flow.
- `"write"`: allows participation in foreign sessions. Draft and incognito
  restrictions remain in force.

A person always owns their own sessions. At `"none"`, explicit session membership
does not grant access to another person's sessions. Membership can raise `"invited"` or `"view"`
or `"suggest"` access for a specific session; `"write"` already permits participation
without membership. Connections holding `operator.admin` retain their
administrative session access.

Connection scopes and draft/incognito restrictions remain in force.

A collaborator whose role has `sessions.others: "invited"` or
`sessions.maxInvitedAccess` and who holds a session membership may only tighten
that session's permission mode
(`read-only` < `guarded` < `workspace` < `full`). They cannot clear an explicit
override to Default; from an unset default, only `read-only` is provably tighter.
This restriction does not apply to the creator, administrators, teammates with
role-wide `write` access, or members whose `view` or `suggest` role has no
`maxInvitedAccess`.
Existing scope checks still apply: `full` and `sandboxMode` changes require
`operator.admin`. See [Session permission modes](/gateway/permission-modes).

The opt-in Participate policy adds `sessions.maxInvitedAccess` (`"read"`,
`"suggest"`, or `"send"`) to roles with `sessions.others` set to `"invited"`,
`"view"`, or `"suggest"`. Its per-session resolver uses the lower of the stored
invitation level and this ceiling, treating an unspecified invitation level as
`"read"`. On a `"view"` or `"suggest"` role, the ceiling applies only to
sessions where the person is a member; other sessions keep the role-wide
access. A `"suggest"` role keeps the suggestion flow in member sessions whose
visibility allows it. Omitting the field
preserves existing membership behavior. A `"send"` invitation permits bounded
participation with a session-read scope, not general operator write authority.

Set `sessions.invitedPermission` on an invited-session role to choose `read-only`,
`guarded`, `workspace` (default), or `full`. Each input captures the lower of this
ceiling and the session's permission mode. Read-only also denies file mutations;
guarded uses human approval, workspace uses the command reviewer, and full removes
the participation-specific exec ceiling. Session, model, host, and tool restrictions
still apply. File tools remain contained to the session root in every mode. Shell
execution is not an OS filesystem sandbox; isolate untrusted programs separately.
Human approvals remain creator/admin-only, and the participant cannot grant them.
Queued and recovered inputs retain the captured ceiling; policy changes may narrow
it but never widen it. Stored inputs predating this field retain guarded authority.

On a role with `maxInvitedAccess`, `sandbox: "required"` governs sessions the
role creates or owns. Admitted send-level participation in another person's
session uses that session's sandbox settings plus the captured participant
ceiling. Invited members may read that session's workspace at their granted
level. The role's own unsandboxed sessions remain blocked; roles without this
opt-in keep the existing sandbox requirement for all sessions.

Set `sessions.invitedTools` to replace the participant tool defaults, or
`sessions.invitedAlsoAllow` to add to them. Both require `maxInvitedAccess`.
Configuring both fields is an error, even if either
list is empty. With neither field set, the defaults are:
`read`, `write`, `edit`, `apply_patch`, `ls`, `exec`, `process`, `sessions_spawn`,
`sessions_yield`, `session_project`, `github_publish`, `skills_search`, `skills_read`, `web_search`,
`web_fetch`, `tool_search`, `tool_describe`, `dispatch_action`, `view_image`, and
`progress_card`. A participant who already has automation access can also find and
edit their own automations. Explicitly allowing `automations` also lets them create
jobs within the invitation’s permissions. Sharing a conversation does not grant access
to another participant’s automations.
`invitedTools: []` permits no tools; `invitedAlsoAllow: []` keeps the defaults.

For example, replace a role's participant tools with file reads and discovery:

```json5 validate=false
{
  sessions: {
    others: "invited",
    maxInvitedAccess: "send",
    invitedTools: ["read", "ls", "tool_search", "tool_describe", "dispatch_action"],
  },
}
```

Or keep the defaults and add browser access:

```json5 validate=false
{
  sessions: {
    others: "invited",
    maxInvitedAccess: "send",
    invitedAlsoAllow: ["browser"],
  },
}
```

Both lists use ordinary tool-policy names, groups, and wildcards. Core, plugin,
and MCP tools are eligible when otherwise offered and authorized; there is no
fixed upper allowlist.

A participant's turn lists the same tools as the session owner's turn, and
tool search shows the session's whole catalog. The participant tool list
applies when a tool is called. Each participant turn tells the agent which tools
that participant can call. A call to a tool no participant can use, such as
`openclaw`, never runs and returns a refusal whose `participation.status` is
`not_grantable`. A tool that sender, group, agent, sandbox, run, or owner-only
policy also denies keeps that ordinary refusal, which the session creator cannot
waive. Those calls are never held for the creator.

When the invitation is the only reason a listed tool is refused, the call is held,
and the session creator gets an access request in their connected approval
clients, such as the Control UI. The participant's turn tells the agent to make
such a call rather than refuse it in advance, so a participant gets access by
asking for the work. The request names the participant, the tool, and
the call's arguments. Long arguments are shortened on the request and marked as
truncated; an allowed call still runs with the full arguments. The Control UI
approval card and inbox show the arguments with invisible and directional
control characters escaped, and **Show all** loads the full arguments in place,
escaped the same way. The terminal UI also escapes control characters, the
iPhone app shows the arguments on the approval card and review sheet, and the
Android app shows them on its approval card.
An approval client released before this feature can offer **Allow once**
without showing the arguments. Only the session
creator can answer it; administrators and other approval reviewers can't, and it
is not sent to chat channels or push notifications. Tools reached through tool
search or `dispatch_action` are refused rather than held.

- **Allow once** runs that exact call, with those arguments, in the participant's
  turn. The participant's permission mode, file root, and other restrictions
  still apply, and the next call to the tool is held again.
- **Allow for this session** runs that exact call and also lets this participant
  use this tool on their later messages in this session. It takes effect from
  the participant's next message. Inputs already queued or running, and
  subagents already started, keep the tools they were admitted with, so a
  further call to the tool in the same turn is refused with
  `participation.access: "granted"` and does not open another request. The
  grant only lifts the participant's invitation limit for that tool. Sender,
  group, agent and owner-only tool policy still apply, as do the participant's
  permission mode, file root and exec limits. It isn't offered for tools that
  carry their own authority: Gateway owner-only tools, `session_project`,
  `automations` and `github_publish`. Those requests offer only Allow once
  and Deny. Because the grant covers the tool rather than one set of arguments,
  a `before_tool_call` hook that changes the call's arguments doesn't open a
  second request, but the changed call still has to fit the operations the
  participant's other policies admit. The Control UI and the terminal UI offer
  **Allow for this session**; the iPhone and Android apps offer Allow once and
  Deny.
- **Deny** returns a refusal, and the call does not run.
- With no answer within two minutes, the call returns a refusal saying access
  was requested with no response. The expired request stays in approval history
  without actions. If the creator has no approval client connected, the refusal
  comes immediately.
- While one request is pending, another call to the same tool by the same
  participant in that session does not open a second request or wait for the
  first answer. It returns a refusal that names the pending request.
- Stopping the run cancels its pending request.

These refusals have `participation.status: "requestable"` and a
`participation.access` of `denied`, `no_response`, `no_reviewer`, `pending`,
`granted`, `cancelled`, or `unavailable`, plus the request's `approvalId` when
there is one.

Session grants appear in Session details under People as **Allowed for this
session**, with each tool and who allowed it. The session creator and session
administrators can **Revoke** a grant there or with
`session.members.revokeToolGrant`; `session.members.listEvidence` returns the
grants as `toolGrants`. Revoking stops that participant's running work that was
admitted with the tool, and their next message no longer has it. Grants end when the participant is removed or lowered
below send access, when the session is reset, and when the session gets a new
transcript. They are not copied to forks. Inviting the participant again does
not restore them. Agent tool policy and each tool's authorization checks
still apply. Listing a tool does not make an unavailable or agent-denied tool
available. The `openclaw` tool is always denied, and participants cannot mutate
Gateway configuration, roles, or membership, or restart the Gateway, even with
`"*"`. This includes installing, uninstalling, enabling, or disabling plugins,
which change Gateway configuration. Plugin reload is also denied because it can
approve new plugin capabilities. Tool policy belongs to the role, not the individual invitation. To give one
person a different tool policy, duplicate the role and assign that person to it.

To keep a participant's session grants beyond the session, a role administrator
can select **Make permanent…** in the same People section. A dialog opens over
the conversation. If the participant is the only person explicitly assigned
their current role, and it is neither the default role nor the target of a
GitHub login mapping, **Add to their role** adds the tools to that role in place
with `config.patch`. Otherwise the dialog creates a copy of their current role
with only that person selected for assignment and assigns it with
`users.setRole`, which reconnects the participant. Either way the role keeps
every other setting and gains only the tools in that person's grant rows, added
to its explicit `sessions.invitedTools` list, or to `sessions.invitedAlsoAllow`
when the role uses the default tools. After the role is saved, the dialog
removes that person's session grants for those tools with
`session.members.revokeToolGrant` with `coveredByRole: true`. Because the role
now lists the tools, this does not stop their running work, unlike an ordinary
revoke. If the copy is created but the assignment
fails, the dialog says so and retries only the assignment. If the grants can't
be removed after the role is saved, the dialog reports that the role was updated
and retries only the removal; the grants stay listed and can still be revoked.
`session.members.listEvidence` offers this as the `makePermanent` grant action
only to viewers who can call `config.patch` and `users.setRole`.

Participant turns use Code Mode only when the agent's
[Code Mode executor](/tools/code-mode/executors) is QuickJS and that executor
is available. A QuickJS cell has no host access, so every tool call it makes
is checked like a direct call: a call outside the participant's access never
runs and returns the same refusal a direct call would. The cell's discovery
globals follow the participant's discovery tools: `catalog.search` needs
`tool_search`, `API.read` of a tool declaration needs `tool_describe`, and
`skills.list` needs a `skills_search` the turn can call. Participant turns
can't use saved Code Mode values: `store` and `load` return a refusal, and the
conversation carries context between turns instead. A participant turn
reuses the Code Mode tool list an owner turn started when that list covers
every tool the participant's turn built. Under the default `node` executor, or
when QuickJS is unavailable, participant turns run without Code Mode because
Node cells run in the Gateway process. A participant's `wait` cannot resume a
cell from another turn, including the owner's. The **Remote access** page names
the agents whose guests would run without Code Mode, and why, for every role
whose guests can send. Administrators can switch those agents to QuickJS there;
see [Code Mode executors](/tools/code-mode/executors).

Participant skill tools read only installed skills eligible for that agent, including
text companions bounded to each skill directory. `invitedTools` can remove these
tools; enabling them does not expand the file tools' session root. Participant exec
starts only in directories whose real paths are within that root, including for
children. This constrains the starting directory, not command arguments or later
filesystem access by the command; it is not an operating-system sandbox.

Participant `sessions_spawn` calls create only hidden, same-agent, Gateway-local
OpenClaw children. They cannot change the original root through `cwd`, projects,
worktrees, thread binding, visible sessions, worker placement, ACP, or CLI runtimes.
Every child and descendant retains the original invitation, creator, incarnation,
root, tool ceiling, and permission ceiling. Each new child turn or private completion
rechecks that original invitation and the participant's current role. An admin
sending a new input to the child cannot replace its original participant source.
The parent's independent turns do not acquire the child's ceiling. Child exec
approvals require the original session creator, not an assignee, participant, or
unrelated administrator. Process tools expose only the child's own process scope.

Removing or reducing membership blocks new child work and completion admission.
There is no invitation epoch: reinviting the same person may admit a retained child
under the intersection of its stored ceiling and the current invitation. Missing
child rows or source bindings never restore owner authority. The retained spawn
record can require current completion custody; it cannot reconstruct that custody
or serve as a second restart mechanism.

Include the discovery tools when the participant needs deferred tools. Without
`tool_search`, `tool_describe`, and `dispatch_action`, tools the session defers
to search are listed but cannot be reached. Explicitly
allowing tools delegates the agent's or Gateway's capabilities intentionally.
Existing role and scope checks use the admitted participant, not the session
creator. Plugin JavaScript, MCP servers, desktop access, and channel credentials
may use agent-owned or shared resources; the participant tool list does not
sandbox them.

The Gateway captures the resolved tool list on each accepted input and preserves
it across queueing and restart. Re-admission intersects the retained and current
policies as independent restrictions: a tool must satisfy both, including when
they contain groups or wildcards. A wider role policy applies to newly submitted
inputs, not retained work. Participant turns require Gateway-local **OpenClaw**
execution, not a native/CLI harness or remote worker. Allowing `exec` never disables
the admitted permission ceiling, host approval requirements, sandbox policy, or
file-tool containment.

### Retained participant work

Participation is part of the admitted operator run authority, not a separate
execution option. The original input captures a bound invitation with the person's
profile, source agent and session, session incarnation, creator, root, permission,
and tool restrictions. Native execution, tools, approvals, and compaction consume
that admitted authority.

Queued inputs, scheduled work, and supported restart continuations retain the
same strict operator recovery source. Participant snapshots use version 2 and
include the bound invitation. Ordinary operator sources keep their existing
unversioned snapshot shape, size limits, approval behavior, and recovery rules;
no invitation is required for ordinary sessions or automations.

Children store an immutable delegated operator source in their private session
state. This is a restriction, not a grant: every new admission restores the
original person's current authority and rechecks the original invitation.
Recovery refuses changed source agents, session incarnations, creators, or roots.
Missing or oversized participant sources cannot become source-less owner or
System work. Sources are bounded; overflow is refused rather than truncating
policy intersections.

Removing membership or reducing it below `send` prevents new participant
admissions. Re-adding `send` may admit a future scheduled occurrence under its
retained ceiling; it does not revive cancelled queued input. Narrowing the same
role's invitation tools or permission narrows retained work. Widening those
fields does not widen work already accepted. Named-role reassignment and other
operator-policy changes retain their existing source invalidation rules.

Graceful restart uses the existing queued-input, scheduled-occurrence, and root
resume owners. A root resume retains the interrupted requester's source, not the
session owner's. Persisted child completion records alone do not authorize replay:
unsupported child/completion recovery remains non-executing until a supported
owner admits new work. Durable context-engine maintenance privately retains and
re-admits the participant source before native compaction; it does not expose
that source to context-engine plugins.

To enable invitation-only discovery, set the guest role's `sessions.others` to
`"invited"` after upgrading. Existing role definitions keep their current behavior.
Assign the intended profiles to that role, then reconnect them. The creator or an
admin can add members directly or select a human @mention in an ordinary chat.
The committed message grants membership to recipients with `"invited"` access
or with a `"view"` or `"suggest"` role that sets `maxInvitedAccess`.
Removing a member revokes access; replaying the old message cannot regrant it.

Explicitly published sessions remain readable through their sanitized public
transcript links. Public access does not grant membership or expose raw history,
tools, or files. **Shared** visibility alone does not make a session public.

Set `agents: "*"` to allow session creation and agent runs on every agent, list
agent IDs to allow only those agents, or use an empty array to disallow both.
The allowlist also applies when a run targets an already-existing session.
Agent discovery and the Control UI agent picker show only agents allowed by the
caller's role. An empty allowlist returns an empty agent roster; the Gateway's
session-routing ownership remains unchanged.
Discovery does not grant or revoke access to existing sessions: the role's
separate session-read policy still governs which sessions the caller can read.
The Control UI waits for a live agent roster after loading or reconnecting, so
an older browser roster cannot restore agents excluded by the current role.

<a id="project-grants" />

Set a role's optional `projects` to registry project IDs, or `"*"` for every
registered project, to share private repositories with a role that lacks
`operator.write`. Granted projects are added to the public-repository access
described under [Method scope is only the first gate](#method-scope-is-only-the-first-gate);
omitting the field keeps that behavior unchanged, and callers with
`operator.write` already reach every project. A granted project appears in
`projects.list` and can be opened with `sessions.create`, native background
spawns, inherited child checkouts, and [conversation moves](/tools/session-project). When the grant is the only reason a
caller can use a project, the Gateway always creates an isolated managed
worktree, even if the request asks for the current checkout. A `projectGitUrl`
that names a granted project opens it like its `projectId`. Grants do not extend
folder browsing, `cwd`, cloning by URL, or `projects.searchRemote`.
A grant admits local checkouts and projects whose origin is not on GitHub as
before. For a private GitHub repository, the grant admits only people whose own
GitHub account can read it: the person needs a verified GitHub account on their
profile, and the Gateway asks GitHub, with its GitHub service credential
(`gateway.controlUi.github.token`, or `GH_TOKEN` / `GITHUB_TOKEN`), whether that
account has at least read permission on the repository. That credential must be
able to read the repository's collaborator permissions. No verified GitHub
account, no repository permission, no credential, or no answer from GitHub
(outage or rate limit) means no access through the grant. Verified accounts are
github.com accounts, so with a GitHub Enterprise `gateway.github.host` a grant
does not admit private repositories on that host. Answers are cached like
visibility: listings may lag for up to 10 minutes, and every source handoff
asks GitHub again.
Unknown or removed project IDs are ignored. Grant edits apply to the next
request without reconnecting clients or stopping runs: background runs read the
driving person's current grant when they spawn or inherit a checkout. Removing a
grant denies new sessions, spawns, and inherited checkouts; existing checkouts
are kept.
Agent-workspace projects remain governed by `agents`.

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

When access comes from a session invitation (`sessions.others: "invited"` plus
membership), a noncreator collaborator can list, inspect, and resolve only
approvals raised by their own authenticated profile. The same restriction covers
approval events and notifications. Unattributed approvals do not qualify as
that invitee's own requests.

This is an additional restriction, not an approval grant. Existing approval
scopes and reviewer/device bindings remain required. Creators, administrators,
role-wide teammates, and legacy device-based approvers keep their existing
behavior; session membership alone does not activate the restriction. The
resolved Gateway profile role determines invitation access, independently of
sign-in transport.

### OpenClaw ID member roles

OpenClaw ID identifies the member's linked Gateway profile. That profile's effective
role is the single authority across OpenClaw ID, trusted proxy, Tailscale, and other
identified sign-in routes. Invite approval assigns the invite's role to the profile.
An owner or an `operator.admin` administrator can change it with `users.setRole`,
including from **Settings → Team → Roles**. The membership role is a display label: Discovery and Access
publish the current profile role, not a separate permission ceiling.

On upgrade, the Gateway imports each existing member's membership role into an
unassigned profile once. Existing explicit assignments are preserved. The import
also updates saved automation and recovery sources whose captured membership policy
matches the imported definition, without widening their captured grants. A persisted
per-member migration marker prevents later starts or admissions from restoring a
cleared assignment. Removing and inviting a member again assigns the new invite's
role. Role changes immediately disconnect the person's connections, including
tunnels, and revoke their active runs, queued input, child runs, and resumed runs.
Approving a profile's first membership does the same when the newly enforced role
reduces its access, even if the saved role name is unchanged.
An individual request already admitted may finish, including a pending history
or file read. An open history stream can receive later canonical messages, and a
previously issued connection-bound file ticket may start a later HTTP read within
its resource, ingress, visibility, and expiry limits. A session membership change
stops selected work only in the original agent, physical session store, and session
incarnation; the same person may keep working in another conversation. General
config reloads and role-policy edits apply to the next request. An admitted request
may issue an assistant-media ticket after credential rotation, or replace a newer
Gateway authentication credential using the current config revision. Fresh requests
must authenticate again and satisfy their method scopes. Automations and other fresh starts
recheck their saved source before running. Owner-device authority is unchanged.

Enabling OpenClaw ID, or starting a Gateway with it enabled, installs missing
`admin`, `operator`, `viewer`, and `guest` presets. Existing definitions, defaults, and assignments
are preserved. Installing presets rewrites the config file as JSON through the
standard config writer and removes JSON5 comments. Startup installs them before
publishing runtime policy, even with `gateway.reload.mode: "off"`. A saved
activation that cannot apply at runtime is reported in OpenClaw ID service status
with a request to restart the Gateway.

The admin preset grants `operator.admin` with all agents and writable shared sessions;
it is assigned to nobody until an administrator chooses who gets it. The operator preset grants read, write, approvals, questions, and
talk scopes with all agents and writable shared sessions. The viewer preset
allows all agents and viewable shared sessions but grants only
`operator.sessions.read`: conversation browsing, not logs, `users.list`, or general
Gateway diagnostics. The guest preset grants `operator.sessions.read` and `operator.sessions.write`,
all agents, `sandbox: "required"`, and other people's sessions only when invited,
up to Send (`maxInvitedAccess: "send"`). Operator remains the default
invite role. These are editable definitions; custom member roles may
include `operator.admin` and pairing scopes with no built-in ceiling.

A member granted `operator.admin` is a Gateway administrator, not the shared Gateway
owner. Through that member connection they can edit Gateway config, role definitions,
and the OpenClaw ID enable/disable switch; manage profiles, model accounts, devices,
nodes, plugins, secrets, approvals, automations, sessions, and environments; and use
the administrator update and restart APIs. The assigned profile role supplies that authority. Their own profile remains the actor, and the Control UI does not
show a limited-access notice for an administrator grant. Existing per-feature
requirements, including agent and sandbox restrictions, still apply.

Membership changes, invitations, approvals of members or owner devices, and node
admission still require an authorized owner-device signature. The owner roster and
Discovery publication remain owner-device surfaces. Root/recovery ceremonies remain
local-owner operations: editing the OpenClaw ID config switch does not implement
remote linking or the remote **Make reachable** flow. Administrator scope is not an
owner signing key.

Queued GitHub publication retains the initiating member device's attested membership
source and checks it again before later writes, including after recovery. Removal,
role changes, or a definition that no longer permits the request stop later writes;
a new access-policy requirement cannot replace the original grant. Every member uses
the same profile-role resolution, including nonadministrator members.

After upgrading, historical publication requests with neither a recorded membership
principal nor an authentication source are refused if the requester's profile has
an OpenClaw ID identity. This includes linked owners and people who queued the
request through another sign-in: the original sign-in cannot be inferred from the
profile. This one-time refusal affects requests in flight across the upgrade;
request publication again. A recorded membership principal attests the request even
without an authentication source. Retries retain the accepted principal and source
rather than adopting the later invocation's authority.

A member's sandbox requirement comes from their profile role definition, even when
`gateway.roles.default` is absent. New sessions record that requirement before execution;
forks, checkpoint branches, delegated children, and authorized cron and recovery
work retain that requirement. Their sessions' exec and file tools run in a
per-person sandbox. **Access** warns when an invite's role requires sandboxing
but the configured Docker or Podman backend is unavailable; set up
[sandboxing](/gateway/sandboxing) for those tools. Before inviting someone you do
not trust with the machine, review the [sandbox exclusions](/gateway/operator-scopes#sandbox-exclusions):
select the QuickJS Code Mode executor, exclude CLI backends with the role's
`modelPolicy`, and keep such roles off worker profiles. Direct paired-node
commands require separate scope and node-policy restrictions; the stock guest
preset does not grant `operator.write` or `operator.admin`.

Missing role definitions deny member admission across WebSocket, HTTP, the tunnel
API, and retained/recovered work. Definition changes apply through config reload;
removed permissions cannot survive in a connected member or its retained work.
With OpenClaw ID enabled and a role catalog present, `openclaw doctor` checks the
local claw record even when the Gateway is stopped. It reports missing member
definitions, missing presets, and unavailable Docker or Podman backends needed
by members or the named default. Its preset repair requires confirmation (or
`--fix`/`--yes`), preserves existing definitions, and never sets a default or
assignments. Doctor also warns when stored profile assignments have no effect
because the named default is absent.

Owner-device and node authority is independent of member definitions. See
[OpenClaw ID remote access](/concepts/experimental-features#member-roles).

### Access program grants

Execution capabilities follow the initiating operator's live authority, including
in child runs, retries, and recovery. An operator admitted with `operator.admin`
can use eligible Access programs without enumerating each execution mode when the
role omits `accessPrograms`. This does not expand permitted agents, models, account
access, tools, sandbox access, or authority for external actions.

An explicit `accessPrograms.cyber` list is a ceiling, including for administrators.
Use an empty list to permit Standard only. For operators without `operator.admin`,
Standard needs no additional grant, and Blue and Red each require an entry:

```json5 validate=false
// Inside gateway.roles.definitions.maintainer
accessPrograms: { cyber: ["daybreak_blue", "daybreak_red"] },
```

For restricted operators, omitting the field permits neither Blue nor Red. Granting
Red does not grant Blue, or vice versa. The person's effective role supplies these
grants through the same explicit assignment, GitHub mapping, and default-role
rules described above; there is no separate per-person Access assignment.

These ceilings are independent of `modelPolicy`: an unrestricted model list, model
wildcards, or the old Daybreak model aliases do not grant Access to restricted
operators. Internal runtime or adapter scopes cannot elevate the original operator.
The selected model still needs model permission. The exact
provider account and runtime must also advertise the program; provider metadata
is capability evidence, never an RBAC grant. Catalog choices show only the
intersection, and direct mutations and execution enforce it server-side.

With live reload enabled, changing these grants retires the role's existing
source authority. Queued, retained, and recovered work cannot reuse a removed
grant, and restoring it does not revive revoked authority. New admission is
required. An unset-selection cyber fallback can retry with Blue only when both
the role and provider permit Blue; an explicit Standard selection never escalates.

System/shared-secret use and deployments without `gateway.roles.default` keep their existing non-RBAC
behavior and provider capability checks. This is not a bypass available to a
role-governed person.

Native runtimes must support exact host-owned dispatch enforcement when a named role restricts either models or Access programs. An unrestricted model list alone does not disable Access enforcement. Incompatible runtimes fail before inference.

### Model policy

Set a role's optional `modelPolicy` to limit the models used by its requests:

```json5 validate=false
// Inside gateway.roles.definitions.guest
modelPolicy: {
  sourceAgent: "shared-agent",
  deny: ["provider/restricted-*"],
}
```

With no `allow` override, the policy follows that agent's configured primary and
fallback models in order. Omitting `sourceAgent` uses the configured system or
default agent, or the sole agent. A multi-agent Gateway without such an owner
must name a source agent. This reads the existing agent configuration; it does
not copy a model list or grant access to every installed model.

Use `allow` to replace the permitted set centrally, and `deny` to exclude models
from either source. An empty `allow: []` denies all models. Both lists accept
exact `provider/model` references, aliases from the source agent's model settings,
and trailing wildcards such as `provider/*`, `provider/family/*`, or
`provider/restricted-*`. Other wildcard placements are rejected. Exclusions
match resolved identities, so aliases cannot bypass them and a family prefix
also excludes newly configured family members.

The role policy is an additional ceiling. Existing agent rules still govern
manual model selection. Default can use the first permitted source model that
the target agent already allows manually or through its configured primary and
fallback chain. Automatic retries filter that chain before preparing providers;
an empty permitted result returns an error instead of widening access.

With config reload enabled, edits confined to existing roles' `modelPolicy`
settings apply when the config transaction commits, without restarting the
Gateway or reconnecting its clients. Other role changes hot-apply and reconnect
clients with current authority, including when combined with a model-policy edit.
Disabling config reload leaves the current policy active until config application
resumes.

The original role ceiling follows queued work and child runs. Accepted work must
satisfy both its original model ceiling and the current policy. Removing one
source model cancels its active model requests and blocks later calls using it,
while still-permitted sibling models and unrelated work retain their authority.
New requests use the updated source choices. Direct model requests, title
previews, and user-invoked model completion or decision tools apply the same
policy. Interactive plugin runtime attempts must certify exact model-policy
enforcement before they can execute restricted requests, regardless of who supplies
their credentials. Currently the built-in OpenClaw runtime supports these attempts;
uncertified plugin runtimes, including Codex, refuse them with a compatible-runtime error.
Adding a policy also cancels uncertified work that started without one, including
retained work after its foreground turn finishes. An outer selected model does
not establish which model a native runtime actually uses. Isolated prompt-only
completions keep their separate exact-route contract and bind the selected model
through completion and cleanup.

Talk sessions (`talk.client.create`, and `talk.session.create` in realtime or
streaming transcription mode) check the realtime voice or transcription model
the same way when the session starts, whether the request, Talk configuration,
or the provider default chose it. A denied model is refused with the role
refusal before any provider session is opened; the Gateway does not substitute
another model. The `image_generate`, `video_generate`, and `music_generate` tools
refuse a requested model the role denies, and skip denied models in the
configured generation chain; a chain with no permitted model is refused.

A policy without `allow` follows the configured models of each kind, minus
`deny`: the source agent's text models, and the configured Talk voice and
transcription models, generation chains, and image and PDF models. A model the
request names (the tool's `model` argument, or a Talk `provider` or `model`
parameter) must be one of the source agent's text models and not denied. With
`allow`, every model, configured or requested, must match `allow`, for example
`openai/gpt-realtime-*` or `openai/gpt-image-*`.

Progress narration uses the turn's role: execution skips utility models the role
refuses, and a role that refuses every utility model gets no narration. Session
observer digests use the session owner's role, resolved once when a run's
observation starts. An owner role that refuses every utility model or excludes
the agent turns observation off for that run. A session whose owner profile was
deleted, or that has no assigned human owner or authenticated profile creator, is
observed on Gateway service authority. Automatically generated session and thread
titles, operator-configured inbound media preprocessing, and host-owned execution
approval keep their existing service authority. Omitting `modelPolicy` preserves
the role's existing model access, and shared-secret System access is unchanged.

Activity recaps use the owning agent's utility route under the session's assigned
human owner's model policy, or its authenticated profile creator's policy when
there is no assigned human owner. Historical profile aliases resolve to the current
canonical profile before policy is bound. The Gateway checks committed policy before provider
requests, including retries and fallbacks; denied or revoked work is skipped with
a logged reason and retains the previous recap. Requesting a refresh still requires
session write access and never substitutes the viewer's model permissions for the
session owner's. Assigning a task to an agent or the system does not remove its
authenticated creator's policy. Sessions without an assigned human owner or
authenticated profile creator retain Gateway service authority. Cron, subagent,
and incognito sessions do not generate recaps. Disabling the owning agent's utility
routing stops all its recap generation. See [Activity tab](/web/control-ui/settings#activity-tab).

Native Codex staff work without a model policy has a limited attribution case
when qualified native hooks are disabled or unavailable: previously accepted
unrestricted input mixed with other work may continue under the receiver's valid
authority after its sender loses authorization or becomes restricted. Direct and
otherwise unambiguously bound work still observes revocation. See the
[native model-policy boundary](/plugins/codex-harness/routing#operator-role-model-permissions).
Visitor Access requires an explicit model policy; its Codex runs require the
qualified integration.

The optional `sandbox` policy defaults to `"inherit"`, which keeps the agent's
configured sandbox mode. Set `sandbox: "required"` to require a sandbox for the
exec and file tools in every new session created by an authenticated person with
that role, even when the agent's sandbox mode is `"off"`. The example lets
maintainers use host execution on `roboclaw` while guest-created sessions on the
same agent use a per-person sandbox for those tools.

Required sandboxes are isolated per authenticated session creator, not merely
per agent or per session. Different guests using the same agent receive separate
sandbox environments and workspaces. Multiple sessions created by the same guest
reuse that guest's environment and workspace. This per-guest boundary applies
regardless of the configured sandbox scope. If the agent configures
`workspaceAccess: "rw"`, OpenClaw reduces access to `"ro"` for role-required
sessions and logs an `agent/sandbox` warning, preventing the shared agent
workspace from becoming a writable bridge between guests. Maintainer sessions
and other sessions without a role-required sandbox keep their configured scope
and workspace access.

A role may require a sandbox before sandboxing is set up, but the Gateway refuses
to grant it until that sandbox can start. Creating an OpenClaw ID invite for the
role, or changing a member to it, fails with `sandbox_unavailable` unless every
agent the role can use has a reachable Docker or Podman backend and its sandbox
image. The **Access** page runs the same check when it loads: unready roles are
disabled in the role pickers, and **Ask OpenClaw to set it up** starts a chat
beside the page where your default agent sets up the sandbox it reports
missing. Choose **Check again** when it is done. Backends the Gateway cannot check, such as SSH or plugin backends, do not
block. Beside it, an advisory notice names agents whose invited guests would
run without Code Mode; it does not block invites. Administrators can choose
**Turn on for guests…**, review the config change under **Show config change**,
confirm with **Turn on**, and the page checks readiness again after saving. Existing members keep their role; `openclaw doctor` reports a missing
engine or image for them and offers to build the default image.

The Gateway records the authenticated creator and their sandbox requirement
together before a new session first runs, including chat, the OpenAI-compatible
HTTP endpoints, Talk, recovery, forks, checkpoint branches, cron, outbound
messages, and spawned children.
Voice Call keeps the requirement of whoever placed a call (the `voicecall.initiate`
or `voicecall.start` caller, or the session that used the `voice_call` tool) on
the call and its callbacks. A required call's turns run in a session created with
that requirement; a call routed to an existing session without it, or to a
non-agent key such as `global`, does not start a turn.
Delegated child work inherits a required parent's original creator and sandbox
policy, even after role changes. Recovery and branching requested by another
person use that person's own role rather than the source session's policy.

Required creation provenance is immutable. Role changes, sharing, participation,
`sessions.patch`, whole-entry replacement, legacy imports, and normalized-key
repair cannot remove or replace an existing required stamp. Blocked persisted
overwrites emit a `session-sqlite` warning. Inspect them with
[`openclaw logs --follow`](/cli/logs). Existing unstamped sessions and new sessions
whose creator does not require sandboxing retain their existing behavior.

Session-run admission rejects a target lacking the required sandbox stamp, even
when the requester is explicitly invited. A `wake` without `sessionKey` is
admitted as a run in the agent's main session. For a required session's exec and
file tools, an unavailable sandbox backend or failed provisioning is an error,
not a fallback to the Gateway or a node. `/elevated`, `exec` host overrides, and
configured host targets do not bypass that exec-tool policy. Direct messages and
side questions keep the session's requirement when their sandbox mode is
classified under a per-sender key, the chat bash command (`!`, `/bash`) runs in
the session's sandbox, and automation scripts of a child of a required session do not run.
This is not a restriction on every execution path available to the role.

By default, the agent's managed GitHub identity is not injected into sandboxed
execution: `GH_CONFIG_DIR` is absent, and `GH_TOKEN` and `GITHUB_TOKEN` are blanked.
An administrator can set `agents.entries.<id>.tools.github.allowInSandbox: true`
to expose that agent's managed identity to its own Docker or Podman sandbox,
including role-required sandboxes isolated per creator. The profile is mounted
read-only at `/openclaw/github`; sandboxed commands receive the managed token and
Git author. Effective `"shared"` scope refuses this injection and logs a warning
naming the agent. `openclaw security audit` warns for each opted-in agent. See
[GitHub identity](/gateway/config-tools/github-identity#sandbox-opt-in) for the
credential boundary and backend requirements.

<a id="sandbox-exclusions" />

A required sandbox contains the session's exec and file tools, not the whole
Gateway host. It does not
contain these paths, so configure them before admitting people you do not trust
with the Gateway host:

- Code Mode under the default `node` executor runs cells in the Gateway process.
  Use the [QuickJS executor](/tools/code-mode/executors#choose-an-executor).
- [CLI backends](/gateway/cli-backends) such as Claude CLI own their native
  tools and sandboxing on the Gateway host. Exclude them with the role's
  `modelPolicy`.
- A role that also grants `operator.write` or `operator.admin` can call
  `node.invoke`, for example `system.run`, directly on a paired node without a
  session. A sandbox requirement does not contain that path; node command policy
  and approvals still apply. The stock OpenClaw ID guest preset lacks those scopes.
- `worker-turn` cloud workers receive the agent's shared GitHub identity
  regardless of `allowInSandbox`. Keep restricted people off worker profiles.
- `sessions.others: "view"` exposes complete shared transcripts, including tool
  output, from every agent. Keep sensitive work in draft sessions.
- Gateway-brokered GitHub publication uses the shared account. See
  [Workflow and CI changes](/gateway/config-tools/github-identity#workflow-and-ci-changes)
  for what pull request workflows can run.

The role's `scopes` list caps scopes granted through connection auth, identity
grants, pairing, scope upgrades, and authenticated trusted-proxy HTTP requests.
The ceiling uses the normal scope implications: `operator.admin` permits every
operator scope, and `operator.write` permits `operator.read` and `operator.talk`.
It only filters existing grants. It cannot add scopes the connection did not
already receive.
The ceiling intersects capabilities, including those implied by a broader grant.
A write grant narrowed to a read-only role retains `operator.read`; an admin-only
grant narrowed to a write role retains `operator.write`. The role cannot grant
capabilities that the original credential did not allow, and an empty grant or
role remains empty.

Session reads and organization use the last successfully applied role
configuration. A rejected configuration reload leaves those permissions
unchanged.

This includes plugin HTTP requests and WebSocket upgrades: without a scope
header, ordinary Gateway-authenticated plugin routes start with only
`operator.write`, then apply the role ceiling. A read-only role therefore retains
`operator.read` on that path, while an empty role receives no runtime scopes.
Control UI plugin grants carry the authenticated profile inside a signed
cookie. Plugin HTTP requests reapply the profile's current role ceiling and
reject grants without a matching durable identity when roles are enabled.
Include `operator.admin` explicitly only when that role should retain
administrative connection authority.

[Principal-bound remote ingress](/plugins/sdk-gateway-ingress) uses a separate
plugin-approved ceiling intersected with the bound person's current role.
**Read + write** uses `operator.read` and `operator.write`; **Full** uses
`operator.admin`, whose implications are still limited by the role. Thus Full
for a read-only role yields read access, while an empty role or grant remains
empty. The same exact effective scopes apply to the remote UI and grant-bound
Gateway RPC: neither identity grants nor an admin plugin caller adds authority.
Role or profile changes fence existing delegated work. Ingress never issues a
reusable device token, and device scope upgrades cannot widen its grant ceiling.

An administrator-attested [channel identity link](/concepts/user-model#channel-identity-links)
also lets a sender inherit channel-owner authority from their effective role's
`operator.admin` scope. This does not require an additional identity-scope grant.
When named-role enforcement is off, channel ownership uses a matching administrative
identity-scope grant instead. Connection scope grants and ceilings are unchanged.

Named roles apply to authenticated durable profiles and their attested channel
identities. They organize collaboration within one trusted Gateway domain and do
not replace separate Gateways when hostile-tenant isolation is required.
Diagnostic audit methods, including `audit.run.inspect`, remain shared-domain
`operator.read` surfaces and are not filtered by session role. Likewise,
`operator.write` still authorizes Gateway-wide operations such as tool
invocation, ordinary node command relay, and other write-scoped control-plane
actions. Session restrictions do not turn that scope into a per-person
isolation boundary. Use separate Gateways when mutually untrusted people must
not share diagnostics or control-plane write authority.

A linked channel sender always runs under its role. When that role has no scopes,
or its access policy refuses the person, a message that would start a turn (a
mention, a direct message or a command) gets one refusal and runs nothing; other
group messages get no reply. A sender in `commands.ownerAllowFrom` keeps owner
authority.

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

The key is the verified proxy identity or Tailscale WhoIs login. Email keys
match case-insensitively. Non-email identities match exactly. Config validation
rejects scope names outside the closed set above.

Connection authority is resolved in this order:

1. For trusted-proxy Control UI connections, `x-openclaw-scopes` first caps
   device enrollment or upgrade requests. Device authorization then establishes
   the persistent scopes. A device-less session contributes no self-declared
   scopes.
2. OpenClaw unions a matching server-side identity grant with those scopes.
3. OpenClaw applies `x-openclaw-scopes` to the final union as the session cap.
   An absent header means no cap. A present-but-empty header yields no scopes.
   The intersection honors scope implications: an `operator.write` grant with
   an `operator.read` cap yields only `operator.read`.
4. If the authenticated profile has an effective named operator role,
   OpenClaw intersects the result with that role's configured scope ceiling.

The result is used for both `hello.auth.scopes` and Gateway method
authorization. Identity grants are session-only: they do not create or modify
pairing records or request a device scope upgrade. Token, password, and no-auth
connections carry no verified identity and receive no grant.
Identity grants apply only to `operator`-role connections. `node`-role connections never receive them.

## Method scope is only the first gate

Each Gateway RPC has a least-privilege method scope that decides whether a
request reaches its handler. Params-aware methods derive that scope before
dispatch so authorization failures have one standard structured response:

- `agent` needs `operator.write` for ordinary turns and `operator.admin` for
  `/new` or `/reset` session lifecycle commands.
- `node.invoke` needs `operator.write` for ordinary relay commands and
  `operator.admin` when relaying `browser.proxy`, `browser.proxy.upload.v1`,
  `fs.listDir`, or `terminal.upload` to a node.
- The top-level `fs.listDir` RPC needs `operator.write` for Gateway-host
  requests and `operator.admin` when `nodeId` targets a node. Its handler limits
  non-admin Gateway-host browsing to configured agent workspaces.
- `plugins.sessionAction` requires every scope declared in the selected action's
  `requiredScopes`. Omitted or empty lists default to `operator.write`.
  `operator.write` satisfies `operator.read` and `operator.talk`. Other scopes
  require an exact match, or `operator.admin`.
- `sessions.create` accepts `operator.sessions.write` for ordinary own-session
  creation, including a `projectId`, or the broader `operator.write` scope.
  Existing device folders (`deviceFolder: { deviceId, path }`) require the broader
  `operator.write` scope, a connected session host advertising folder support, and
  node-local consent through `nodeHost.workerRuns.folders`. They do not grant
  arbitrary node execution, but the selected folder becomes the session's
  workspace root. If you rely on `tools.fs.workspaceOnly` or exec restrictions to
  contain `operator.write` sessions, also set `nodeHost.workerRuns.folders` on the
  device. Incognito sessions and any `execNode` request require
  `operator.admin`.
  For non-admin callers, the handler limits `cwd` to configured agent
  workspaces. `projectId` cannot be combined with `cwd` or `execNode`.
  Cloning or reusing a repository by `projectGitUrl` with the Gateway's GitHub
  identity requires `operator.write`. Without it, a `projectGitUrl` that names a
  registered project the caller can open continues as that `projectId`; any
  other URL is refused with the same error, whether or not it is registered, and
  nothing is cloned or fetched.
- Callers without `operator.write` (for example the `guest` and `contributor`
  roles) only see and open agent-workspace projects, registry projects whose
  origin is a public GitHub repository on the configured host, and registry
  projects granted by their current role's `projects` field (private GitHub
  repositories only when their verified GitHub account can read them; see
  [Project grants](#project-grants)). Other GitHub `private` and Enterprise
  `internal` repositories, non-GitHub origins, and failed or rate-limited
  visibility lookups are hidden. This applies to
  `projects.list` (projects, recents; the default repository is write-only),
  `projects.checkoutOptions`, project skills in `commands.list`,
  `sessions.create` with `projectId`, native background spawns with
  `projectId`, and children that inherit their parent's checkout, which check
  the child's requester. Discovery caches visibility for up to 10 minutes;
  creating a session or child asks GitHub again. Existing checkouts are kept.
- `projects.searchRemote` and `worktrees.list` need `operator.write`;
  worktree listings include every session's paths, repository roots, and branches.
- `environments.list` needs `operator.read` for plain inventory and
  `operator.write` when `runtimeId` requests runtime-specific command eligibility.
  Session placement methods derive
  their scope from the requested target before schema validation:
  `sessions.dispatch` needs `operator.write` for explicit `deviceId`, `autoDevice`,
  or `profileId`. Cloud profile dispatch additionally requires an administrator
  or a current role’s `workerProfiles` grant for the session’s verified creator.
  Setup remains administrator-only. A target-less
  `cloudWorkers.projectProfiles` lookup requires `operator.admin`. `sessions.move` needs `operator.write`
  for Gateway or device targets and `operator.admin` for profile targets.
  `abandonSource: true` remains `operator.write` but is schema-valid only with
  a Gateway target and runtime-valid only for an exact offline device source.
  `sessions.reclaim` remains `operator.write`. Malformed dispatch params or a
  malformed move target use `operator.write` so the handler can return the
  precise schema error. All three methods retain session ownership,
  participation, and commit-time revalidation fences. `operator.read` alone
  cannot start, stop, or move a session. Cloud profile setup and configuration,
  pairing and Connect machine, raw `environments.create` or
  `environments.destroy`, incognito sessions, direct `execNode` execution, and
  arbitrary host or node paths remain `operator.admin`.
- `worktrees.branches` needs `operator.write`. Its handler limits non-admin
  callers to workspace-contained paths or registered-project roots. Other host
  paths require `operator.admin`.
- `talk.config` needs `operator.read`. `includeSecrets: true` also needs
  `operator.talk.secrets`.
- `talk.client.*`, `talk.session.*`, `talk.speak`, and `talk.mode` need
  `operator.talk` (or the compatible broader `operator.write`).
- `sessions.patch` and `sessions.patchMany` accept `operator.sessions.write`
  for organization fields, `model`, `agentRuntime`, thinking level, fast mode,
  and non-full permission modes on owned sessions. Metadata patches require
  an existing owned session; they cannot claim an unused key. Broad
  `operator.write` retains its existing session access. Full permission mode,
  sandbox changes, native runtime consent, and privileged or unknown fields
  require `operator.admin`. Runtime availability and sandbox checks still
  apply. Persisting a selected model as the configured agent default is
  admin-only.
- `sessions.delete` requires `operator.write` for an archived-only request
  with the supported fields, and `operator.admin` otherwise. Neither session
  scope authorizes deletion.
- `session.typing` accepts `operator.sessions.write` for draft previews in the
  authenticated creator’s own session, or broader `operator.write` access under
  the existing participation policy. Read-only access cannot publish typing;
  session visibility and current authority are checked again before a delayed
  preview is delivered.
- `session.reactions.list` accepts `operator.sessions.read` or broader read
  access and requires current session visibility. `session.reactions.set` requires `operator.write`, an identified
  author, and permission to send to or suggest in the session. A view-only
  operator role cannot react.

Project RPCs use these scopes:

| Method                                 | Required scope and additional gate                                                                                                                                                                            |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `projects.list`                        | `operator.sessions.read` or broader read access receives project names and optional read-safe `repositoryIdentity` (`org/repo`); only callers satisfying `operator.write` receive `repoRoot` and `originUrl`. |
| `projects.add`                         | `operator.write` and the `controlPlaneWrite` method flag.                                                                                                                                                     |
| `projects.register`, `projects.remove` | `operator.admin`.                                                                                                                                                                                             |
| `projects.rename`                      | `operator.admin`. Renames a registered or cloned project; agent-workspace projects are rejected.                                                                                                              |
| `projects.searchRemote`                | `operator.write`.                                                                                                                                                                                             |

`repositoryIdentity` describes only an already discoverable project, not a clone
URL or permission to read private repository content. Origins outside the
configured GitHub host or unsupported clone forms omit it. Remote search,
repository reads, and publication retain their existing access checks.

Some handlers then apply stricter checks based on the concrete thing being
approved or mutated:

- `device.pair.approve` is reachable with `operator.pairing`, but approving an
  operator device can only mint or preserve scopes the caller already holds.
- `node.pair.approve` is reachable with `operator.pairing`, then derives extra
  approval scopes from the pending node's declared command list.
- Another person's [personal device](/gateway/pairing#personal-devices-on-a-shared-gateway)
  is outside a non-admin caller's pairing reach: it is hidden from
  `device.pair.list` and `node.pair.list`, and approving, rejecting, renaming,
  removing it or rotating or revoking its tokens is refused. `/pair` commands
  from an admitted run follow the same rule.
- `chat.send` is a write-scoped method, but the `/config set` and
  `/config unset` chat commands require `operator.admin` on top of that,
  regardless of the caller's chat-send scope.

This lets lower-scope operators perform low-risk pairing actions without
making all pairing approval admin-only.

Session mutation RPCs are authorized by their negotiated operator scopes,
independent of the connecting client's `client.id` or `client.mode`. Client
identity can still affect connection and device-auth policy, but it neither
grants nor removes session mutation authority.

At the Gateway boundary, native app UI connections can receive the same
capability-supported presentation commands and display-safe plugin guidance as
browser Control UI connections. Agent UI commands target only the requesting
connection, never another person’s tab or device. Native dashboard command
recipients must also advertise UI-command support; an operator connection alone
does not prove that the app renders dashboards. Native node connections remain
separate and do not gain operator authority.

Native mobile shells retain their chat-first presentation policy and do not
advertise agent-driven UI commands. This is separate from operator permissions:
OS device access, browser-origin authentication, and host-owned navigation remain
platform-specific. Native and CLI avatar responses also retain their inline-image
contract instead of requiring browser-authenticated image requests.

`audit.run.inspect` intentionally uses `operator.read`. Every client with that
scope in a Gateway operator domain may receive the retained execution-identity
context, including bounded pseudonymized references and secret-redacted display
labels. `operator.read` is not a per-person or hostile multi-tenant privacy
boundary. Operators who must keep this data separate need separate Gateway
trust domains.

## Device pairing approvals

Device pairing records are the durable source of approved roles and scopes.
An already-paired device does not get broader access silently: a reconnect
that asks for a broader role or broader scopes creates a new pending upgrade
request.

A connected limited Control UI with broad read access can file that same pending request through
**Settings > Profile > Your access > Request admin** without attempting a broader
reconnect. The request is bound to the signed device identity on the live connection. Approval still
comes from `device.pair.approve` and therefore requires `operator.pairing` plus
authority for every requested scope. After approval rotates the operator token,
the Gateway returns the new token only to that device's live waiter. The browser
stores it before reconnecting. Canceling the wait or disconnecting before
approval falls back to the ordinary pairing repair flow on the next connection.

A role with only `operator.admin` permits the Control UI's full operator scope
request. Approval is still required. The role ceiling does not grant device
scopes on its own.

Requests outside the authenticated person's assigned role ceiling are denied,
not queued for device approval. The Gateway checks the current role again after
approval, before returning the token, so a role demotion during the wait still
blocks an out-of-role result. The Control UI shows the denial and administrator
guidance without **Retry**. An administrator must change the role first.

The explicit exception is the administrator-capable Control UI owner profile
issued directly on the Gateway host by `openclaw dashboard` or graphical
onboarding. Its short-lived, single-use bootstrap can approve the exact closed
scope set for a fresh browser or upgrade an existing limited credential only
when it binds to that same signed browser keypair. Generic Control UI and
Telegram handoffs, mobile setup profiles, shared credentials, locality, and
caller-selected scopes do not receive this exception.

Approving a device request:

- A request with no operator role does not need operator scope approval.
- A request for a non-operator device role (for example `node`) requires
  `operator.admin`, even though `device.pair.approve` itself only needs
  `operator.pairing`.
- A request for `operator.read`, `operator.write`, `operator.approvals`,
  `operator.sessions.read`, `operator.sessions.write`, `operator.questions`, `operator.pairing`, `operator.talk`, or
  `operator.talk.secrets` requires
  the caller to already hold that scope, or `operator.admin`.
- A request for `operator.admin` requires `operator.admin`.
- A repair request with no explicit scopes can inherit the existing operator
  token's scopes. If that token is admin-scoped, approval still requires
  `operator.admin`.

Non-admin shared-secret and trusted-proxy sessions can only approve
operator-device requests within their own declared operator scopes. Approving
non-operator roles is admin-only even when those sessions can otherwise use
`operator.pairing`.

For paired-device token sessions, management is self-scoped unless the caller
has `operator.admin`: a non-admin caller sees only its own pairing entries, and
can approve, reject, rotate, revoke, or remove only its own device entry. This
holds on every transport: a device token used as the bearer on a Gateway HTTP
plugin route such as `/api/v1/admin/rpc` gets the same answers as over WebSocket.
The `/pair pending` and `/pair approve` commands use these same manual-pairing
rules and lifecycle. A verified channel command owner can still approve a node;
that channel authority grants only the `operator.pairing` ceiling for operator
scopes.

## Node pairing approvals

`node.pair.*` capability approvals are stored on the paired device record in
the shared SQLite pairing store. Gateways migrate any remaining entries from
the retired standalone `nodes/paired.json` store into those records once at
startup. See [Gateway pairing](/gateway/pairing) for details.

`node.pair.approve` derives extra required scopes from the pending request's
command list:

| Declared commands                                                                                                                               | Required scopes                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| none                                                                                                                                            | `operator.pairing`                    |
| ordinary node commands                                                                                                                          | `operator.pairing` + `operator.write` |
| `system.run`, `system.run.prepare`, `system.which`, `browser.proxy`, `browser.proxy.upload.v1`, `fs.listDir`, or `system.execApprovals.get/set` | `operator.pairing` + `operator.admin` |

Here, `fs.listDir` is the node command declared for relay through `node.invoke`,
not the top-level Gateway RPC described above.

Approving a node declaration records its command surface. For `computer.act`,
the node advertises that surface only after Computer Control is enabled locally.
Once the pairing update is approved, invoking it through `node.invoke` requires
write scope but not admin scope for each action. Commands classified as
dangerous or privacy-heavy still require a persistent
`gateway.nodes.commands.allow` entry in addition to pairing.

Node pairing establishes identity and trust. It does not replace a node's own
`system.run` exec approval policy.

## Shared-secret auth

Shared gateway token/password auth is treated as trusted operator access for
that Gateway. OpenAI-compatible HTTP surfaces, `/tools/invoke`, and HTTP
session-history endpoints restore the full default operator scope set for
shared-secret bearer auth, even if a caller sends narrower declared scopes.

Identity-bearing modes, such as trusted proxy auth or private-ingress `none`,
can still honor explicit declared scopes. Use separate Gateways for real trust
boundary separation.

## Recovering from inactive authority

If a turn reports that operator source or execution authority is no longer active,
reconnect to the Gateway, then send the message again. If reconnecting denies
access, ask an administrator to restore your access. Starting a new conversation
does not restore a revoked connection grant. Accepted work retains its original
authority: reconnecting admits fresh requests but never reactivates old tools or
callbacks.

## Related

- [Trusted proxy auth](/gateway/trusted-proxy-auth) — how a trusted proxy supplies the operator identity these scopes attach to
- [Gateway protocol](/gateway/protocol) — the methods these scopes authorize
- [Cloud Workers](/gateway/cloud-workers) — worker dispatch, whose environment and session calls are authorized against these scopes

### Automation administrator delegation across UI clients

Browser and native UI administrator turns use the same automation delegation
policy. Authenticated macOS, Linux, iOS, and Android UI administrators retain
this delegation when their recorded operator source is restored for scheduled
runs, repair notices, and continuations. Restoration still revalidates the
original device, profile, scopes, and live authority. Timing-only edits cannot
upgrade a job's standing delegation. Historical browser grants remain valid;
historical native sources without recorded delegation are not upgraded.

This does not make native clients browser clients, grant direct-local command
execution, or equate distinct personal administrators. Authenticated shared-owner native UI
turns use the same continuation rules as shared-owner browser turns. Native UI
also retains signed-in requester identity, can acknowledge provider reviews and
submit human mentions, and can use task suggestions when advertising the required
capability. Device-backed native reconnects use the same exact-identity custody
checks. Explicit caller-only automation
policy and tool restrictions still apply.
