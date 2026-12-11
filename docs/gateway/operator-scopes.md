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

| Scope                     | Meaning                                                                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `operator.read`           | Read-only status, lists, catalog, logs, session reads, retained audit and execution-identity diagnostics, and other non-mutating calls.                                         |
| `operator.sessions.read`  | Read visible sessions, history, and session metadata without general Gateway read access.                                                                                       |
| `operator.sessions.write` | Read visible sessions, organize owned sessions, and start or continue the authenticated person's own work.                                                                      |
| `operator.write`          | Mutating operator actions: sending messages, invoking tools, updating talk/voice settings, node command relay. Also satisfies `operator.read`.                                  |
| `operator.cron`           | Manage owned automations in the Control UI; create conversation-owned automations through an authenticated agent turn. Included in `operator.write`; not global administration. |
| `operator.admin`          | Administrative access. Satisfies every `operator.*` scope. Required for config mutation, updates, native hooks, reserved namespaces, and high-risk approvals.                   |
| `operator.pairing`        | Device and node pairing management: list, approve, reject, remove, rotate, revoke.                                                                                              |
| `operator.approvals`      | Approval APIs, with an own-request restriction for invited session access.                                                                                                      |
| `operator.questions`      | Listing, reading, answering, and resolving interactive questions.                                                                                                               |
| `operator.talk`           | Creating, steering, and closing Talk sessions without general Gateway write access. `operator.write` also satisfies this scope.                                                 |
| `operator.talk.secrets`   | Reading Talk configuration with secrets included.                                                                                                                               |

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

The agent runtime supplies the authenticated conversation boundary. An authenticated
human with `operator.cron` can also edit, pause, run, or delete their own automations
in the Control UI. The Gateway checks the stored human owner again when the change
is committed. Other people's automations remain read-only; global creation and
administration still require `operator.admin`. Global scheduler status requires
`operator.read`.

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
clients, such as the Control UI. The request names the participant, the tool, and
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
runs and returns the same refusal a direct call would. A participant turn
reuses the Code Mode tool list an owner turn started when that list covers
every tool the participant's turn built. Under the default `node` executor, or
when QuickJS is unavailable, participant turns run without Code Mode because
Node cells run in the Gateway process. A participant's `wait` cannot resume a
cell from another turn, including the owner's.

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