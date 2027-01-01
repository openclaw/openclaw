---
summary: "Operator scopes and roles: what each person and client may do on a Gateway"
read_when:
  - Debugging missing operator scope errors
  - Reviewing device or node pairing approvals
  - Adding or classifying Gateway RPC methods
title: "Operator scopes"
---

Operator scopes limit what a client can do after it signs in. Roles limit each person on a team Gateway. Both organize access inside one trusted Gateway; they do not isolate people who do not trust each other. For that, run separate Gateways under separate OS users or hosts.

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

When an agent tool needs a scope that the person's role lacks, the result names the tool and the Gateway log names the scope.

Without `operator.admin`, `config.get` returns only display and policy values, and `raw` and `parsed` are `null`.

### Automations

| Action                                                                                            | Requirement                                                                       |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Scheduler status                                                                                  | `operator.read`                                                                   |
| Edit, pause, resume, run, or remove your own jobs, or change their scratch data                   | Verified ownership, with `operator.write` in the role and the paired device grant |
| Create jobs directly, manage or take over other people's jobs, or jobs without a verified creator | `operator.admin`                                                                  |
| Change, enable, or manually run command jobs, on-exit jobs, and Gateway-hosted streams            | `operator.admin`. Owners can still rename, pause, or delete them.                 |
| Manage jobs across conversations                                                                  | A fresh Control UI or native app admin turn with `operator.admin`                 |
| Restrict everyone, including admins, to their own scope                                           | `tools.gatewayPolicy.automations.scope: "caller"`                                 |

**Take over a job.** An administrator signed in with their own profile, not only a token, opens it and chooses **Take over**. It runs with their access. Paused jobs stay paused, except guest jobs whose invitation ended. Jobs cannot be assigned to others.

Offers from earlier versions still work: the recipient can **Accept and use my account**, the owner can **Cancel transfer**.

### Self-service exceptions

These read-scoped methods change only the caller's own data and do not grant
general write access:

| Surface                                                                     | Requirement                                                  | Still needs `operator.admin`                                                |
| --------------------------------------------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------- |
| Own display name, avatar, credit preference                                 | `operator.read` or `operator.sessions.read`                  | Editing others, assigning roles, linking identity aliases, merging profiles |
| `users.github.*` (connect, poll, cancel, reconnect, disconnect own account) | `operator.read` plus the exact authenticated durable profile | System and per-agent GitHub changes                                         |

With session scopes only, avatar downloads are limited to the caller's own profile.

### Session-scoped access

`operator.sessions.read` and `operator.sessions.write` cover sessions the caller can currently see. Sharing, agent and sandbox rules still apply.

| Surface                                                                               | Session read                                        | Session write adds                                                 |
| ------------------------------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------ |
| Sessions, history, live updates                                                       | Visible conversations                               | Rename, pin, archive and restore own sessions                      |
| New Session, send, stop, fork, recovery                                               | No                                                  | Own work                                                           |
| Model, effort, fast mode, permission mode                                             | No                                                  | Own sessions, except full permission mode                          |
| `sessions.diff`, `sessions.files.list`, `sessions.files.get`, `sessions.files.assets` | Files in a workspace the caller may open            |                                                                    |
| `canvas.document.preview`, `canvas.document.view` with `sessionKey`                   | Widgets in visible conversations                    |                                                                    |
| Dashboards                                                                            | View visible dashboards                             | Arrange tabs and add widgets on own dashboards                     |
| `artifacts.list`, `artifacts.get`, `artifacts.download`                               | Yes                                                 |                                                                    |
| `tools.effective`                                                                     | Summaries only                                      |                                                                    |
| `sessions.github.options`, `sessions.github.status`                                   | Shared publication options and receipts             | Publish ordinary changes from own sessions with the shared account |
| `/avatar/<agentId>` Control UI route                                                  | Yes                                                 |                                                                    |
| `question.*`                                                                          | No                                                  | Questions from the caller's own run and session                    |
| Presence                                                                              | Who is online and which visible sessions they watch |                                                                    |

What these scopes do not allow:

- Changing other people's sessions, even shared ones, deleting any session, or changing sharing.
- Full permission mode, sandbox changes and context-window changes. These need `operator.admin`.
- Another person's Activity timeline, `presence.query`, assistant media files and `canvas.document.view` without `sessionKey`. Most of these need `operator.read`.
- Personal GitHub accounts (`operator.read`), and personal publication or workflow changes (`operator.write`). See [GitHub connections](/concepts/user-model#github-connections).
- Reading an unsandboxed host workspace through another person's session, when the caller's role requires a sandbox.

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

A role's agent list also covers memory search, agent files and agent workspaces. A request that names no agent needs the Gateway's default agent in the list. The list does not hide existing sessions.

### Role assignment

A person's role is the first match of:

1. An assignment made with `users.setRole` or in **Settings → Team → Roles**
2. A `byGithubLogin` entry for their verified primary GitHub account
3. `gateway.roles.default`

| Method          | Use                                                                                                                                             |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `users.setRole` | `{ profileId, role }`. `role: null` clears the assignment. The person is disconnected and reconnects with the new role. Needs an administrator. |
| `users.getRole` | Takes an email alias or profile ID. Returns the assigned role, effective role and source.                                                       |
| `users.list`    | Reports `role`, `effectiveRole` and `roleSource` (`"assigned"`, `"githubLogin"` or `"default"`).                                                |

Without a default role, assignments are saved but apply only to OpenClaw ID members.

`OPERATOR_ACCESS_DENIED` means the person has no usable role, or a role without scopes. An administrator must assign or change the role. Device pairing never overrides a role.

With a default role, operator device tokens need a verified person. Node and shared-secret access do not change.

For a new operator device, a valid bootstrap request stages the requested profile
against the signed device key until the original setup credential expires. With
named roles enabled, the handshake returns `AUTH_VERIFIED_USER_REQUIRED` before
pairing or issuing a device token. Sign in through the trusted proxy or Tailscale
and reconnect with the same device key, omitting the bootstrap credential. The
Gateway applies the current pairing policy and the verified user's role to that
connection. The staged profile supplies no permissions.

### Access policy plugins

Set `accessPolicyPlugin` to a plugin that must confirm each person's current access, for example `"visitor-access"` on the restricted default role for Visitor Access. A refused person gets `OPERATOR_ACCESS_DENIED`. So does everyone with the role when the plugin is missing, disabled or broken.

### Live reload

Changes to `gateway.roles` and `gateway.auth.identityScopes` apply without restarting. Affected clients reconnect, and running work continues. Reduced access applies from the next message or run, except to [automations without roles](/automation/cron-jobs/how-it-works#who-a-job-runs-as).

### Other people's sessions

People always own the sessions they create. `sessions.others` controls sessions created by others:

| Value       | Behavior                                                                                                 |
| ----------- | -------------------------------------------------------------------------------------------------------- |
| `"none"`    | Hidden, even to members. Gateway-wide `usage.cost` is denied.                                            |
| `"invited"` | Visible only while the person is a member. Gateway-wide cost and meeting transcript archives are denied. |
| `"view"`    | Read only. Shows complete shared transcripts, tool output included, from every agent.                    |
| `"suggest"` | View, plus suggest messages.                                                                             |
| `"write"`   | Take part, excluding drafts and incognito sessions.                                                      |

Drafts are not a security boundary: people allowed unsandboxed commands can still read them. A role's [`sandbox: "required"`](#sandbox-requirement) blocks this for covered session commands; [exclusions apply](#sandbox-exclusions).

The creator or an admin adds members directly or by an @mention in the chat. On `"view"` and `"suggest"` roles, a mention works only with `maxInvitedAccess`. Removing a member revokes access.

A public transcript link stays readable to anyone who has it. It shows no tools or files.

Invited people can only make a session's permission mode stricter. See [Session permission modes](/gateway/permission-modes#invited-collaborators).

### Invited participation

Set `sessions.maxInvitedAccess` to let invited people do more than read. Each person gets the lower of this value and their invitation level (default `"read"`).

`sessions.invitedPermission` limits what the agent may do for their messages. The stricter of this value and the session's mode applies:

| Value         | Behavior                                         |
| ------------- | ------------------------------------------------ |
| `"read-only"` | Denies file mutations.                           |
| `"guarded"`   | Uses human approval.                             |
| `"workspace"` | Default. Uses the command reviewer.              |
| `"full"`      | Removes the participation-specific exec ceiling. |

File tools stay in the session root. Commands start there but are not confined to it. Only the creator or an admin can approve requests. If the role has `sandbox: "required"`, it applies to sessions the person owns, not to the ones they join.

**Participant tools.** By default participants can use `read`, `write`, `edit`, `apply_patch`, `ls`, `exec`, `process`, `sessions_spawn`, `sessions_yield`, `session_project`, `github_publish`, `skills_search`, `skills_read`, `web_search`, `web_fetch`, `tool_search`, `tool_describe`, `dispatch_action`, `view_image` and `progress_card`.

`sessions.invitedTools` replaces this list, and `[]` allows none. `sessions.invitedAlsoAllow` adds to it. Set only one of them. Lists accept tool names, groups and wildcards.

```json5 validate=false
{
  sessions: {
    others: "invited",
    maxInvitedAccess: "send",
    invitedTools: ["read", "ls", "tool_search", "tool_describe", "dispatch_action"],
  },
}
```

- Include `tool_search`, `tool_describe` and `dispatch_action` when participants need deferred tools. Include `automations` to let them change the jobs they already have; participants cannot create new ones.
- Participants can never use the `openclaw` tool or change config, roles, members or plugins, even with `"*"`.
- The list does not sandbox plugins, MCP servers, desktop access or channel credentials.
- Participant turns need the **OpenClaw** runtime on the Gateway, not a CLI harness or a remote worker.
- Participants get Code Mode only with the QuickJS [executor](/tools/code-mode/executors). Each participant's `store` and `load` use their own values, separate from the owner's and other participants'.

**Tool access requests.** When a participant's message needs a tool they do not have, the session creator gets a request in the Control UI or app, not in chat channels:

| Answer                                | Effect                                                                                                                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Allow once**                        | Runs that call.                                                                                                                                                                      |
| **Allow for this session**            | Also allows the tool from the participant's next message. Not offered for owner-only tools, `session_project`, `automations` or `github_publish`, or in the iPhone and Android apps. |
| **Deny**, or no answer in two minutes | The call is refused. With no approval client connected, it is refused at once.                                                                                                       |

A refusal reports `participation.status`: `"not_grantable"`, or `"requestable"` with `participation.access` (`denied`, `no_response`, `no_reviewer`, `pending`, `granted`, `cancelled` or `unavailable`) and an optional `approvalId`.

Session grants are listed under People in Session details. **Revoke** removes one, and so does `session.members.revokeToolGrant`. **Make permanent…** adds the tool to the person's role, or to a copy of it when others use the role. `session.members.listEvidence` returns grants as `toolGrants`. A grant ends when the person loses send access or the session is reset.

### Project grants

Set `projects` to project IDs, or `"*"`, to share private repositories with a role that lacks `operator.write`. Such roles always see public repositories.

```json5 validate=false
// Inside gateway.roles.definitions.guest
projects: ["handbook"], // or "*" for every registered project
```

- A granted project opens in its own managed worktree. The grant does not cover folder browsing, `cwd`, cloning by URL or `projects.searchRemote`.
- For a private GitHub repository, the person also needs a verified github.com account that can read it. The Gateway checks this with `gateway.controlUi.github.token`, `GH_TOKEN` or `GITHUB_TOKEN`, which must be able to read collaborator permissions. If the check fails, access is refused.
- With a GitHub Enterprise `gateway.github.host`, grants do not cover private repositories on that host.
- Changes can take up to 10 minutes to show. Removing a grant keeps existing checkouts.

### Session approvals

An invited collaborator can approve only requests from their own messages, and only with the approval scope.

### OpenClaw ID member roles

OpenClaw ID members use the role of their linked Gateway profile. An invitation assigns its role. Change it with `users.setRole` or in **Settings → Team → Roles**. Changes disconnect the person; [lowering the role](/concepts/multi-user#lowering-someones-role) stops their work.

Turning on OpenClaw ID adds any missing preset below and keeps your own roles. This rewrites the config file as JSON and removes its comments, even with `gateway.reload.mode: "off"`. Restart the Gateway if the OpenClaw ID status asks for it.

| Preset     | Scopes                                                           | Agents | Other sessions                                  |
| ---------- | ---------------------------------------------------------------- | ------ | ----------------------------------------------- |
| `admin`    | `operator.admin`                                                 | all    | writable; assigned to nobody by default         |
| `operator` | read, write, approvals, questions, talk                          | all    | writable; default invite role                   |
| `viewer`   | `operator.sessions.read` (no logs, `users.list`, or diagnostics) | all    | viewable                                        |
| `guest`    | `operator.sessions.read`, `operator.sessions.write`              | all    | invited only, up to Send; `sandbox: "required"` |

You can edit the presets. A member with `operator.admin` is an administrator, not the Gateway owner. Membership changes, invitations, node admission and recovery still need the owner's device.

A member's sandbox requirement applies even without `gateway.roles.default`. **Access** warns when Docker or Podman is missing. Before you invite someone you do not trust with the machine, read [what a sandbox does not cover](#sandbox-exclusions).

A member whose role has no definition is refused everywhere. `openclaw doctor --fix` restores missing presets. See [OpenClaw ID remote access](/concepts/experimental-features#member-roles).

### Access program grants

`accessPrograms.cyber` lists the Access programs a role can use:

```json5 validate=false
// Inside gateway.roles.definitions.maintainer
accessPrograms: { cyber: ["daybreak_blue", "daybreak_red"] },
```

Without this key, roles with `operator.admin` can use every eligible program and other roles only Standard. A list also limits administrators, and an empty list allows only Standard. The model, provider account and runtime must support the program too.

Shared-secret connections, and Gateways without `gateway.roles.default`, are not limited by this key.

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

Lists accept exact `provider/model` references, aliases, and trailing wildcards (`provider/*`, `provider/family/*`, `provider/restricted-*`). An alias cannot bypass `deny`.

Without `allow`, a role can use the source agent's configured models minus `deny`. With `allow`, list every model the role needs, including voice and image models such as `openai/gpt-realtime-*` and `openai/gpt-image-*`.

- The policy adds to the agent's own rules. Denied fallbacks are skipped. If no model is left, the request fails.
- Runtimes that cannot enforce the policy, including Codex, refuse the request. Use the OpenClaw runtime. See [Codex and role models](/plugins/codex-harness/routing#operator-role-model-permissions).
- It also applies to Talk and to `image_generate`, `video_generate` and `music_generate`.
- Visitor Access requires a model policy.

### Sandbox requirement

`sandbox: "required"` puts exec and file tools in a sandbox for every new session the person creates, even when the agent's sandbox mode is `"off"`. Each person gets their own environment. `workspaceAccess: "rw"` is reduced to `"ro"`.

If the sandbox is unavailable, nothing runs. Work is never moved to the Gateway or a node. `/elevated`, `exec` host overrides and `!` or `/bash` do not bypass it. The person cannot run turns in a session that lacks the sandbox.

Inviting someone to this role fails with `sandbox_unavailable` when Docker or Podman, or its sandbox image, is missing. On the **Access** page, **Ask OpenClaw to set it up** starts a setup chat. `openclaw doctor` can build the default image.

Sandboxes do not get the agent's GitHub credentials unless you set `agents.entries.<id>.tools.github.allowInSandbox: true`. `openclaw security audit` warns about each such agent. See [GitHub identity](/gateway/config-tools/github-identity#sandbox-opt-in).

<a id="sandbox-exclusions" />

<Warning>
A required sandbox contains the session's exec and file tools, not the Gateway host.
Configure these paths before you admit people you do not trust with the host.
</Warning>

- Code Mode with the default `node` executor runs in the Gateway process. Use the [QuickJS executor](/tools/code-mode/executors#choose-an-executor).
- [CLI backends](/gateway/cli-backends) such as Claude CLI run their own tools on the Gateway host. Exclude them with `modelPolicy`.
- A role with `operator.write` or `operator.admin` can run commands on a paired node with `node.invoke`. Node policy and approvals still apply. The guest preset lacks these scopes.
- `sessions.others: "view"` shows complete shared transcripts.
- GitHub publication uses the shared account. See [Workflow and CI changes](/gateway/config-tools/github-identity#workflow-and-ci-changes).

### Scope ceiling

A role's `scopes` limits every other grant: sign-in, identity grants, pairing and HTTP scope headers. It never adds scopes. Under a read-only role, a write grant leaves `operator.read`.

- Plugin HTTP requests without a scope header start with `operator.write`, limited by the role.
- [Remote ingress](/plugins/sdk-gateway-ingress) uses the lower of its approved access and the role.
- A linked [channel sender](/concepts/user-model#channel-identity-links) runs under their role, and is a channel owner when the role has `operator.admin`. Senders in `commands.ownerAllowFrom` keep owner authority.

Roles do not filter diagnostic methods such as `audit.run.inspect`, and `operator.write` allows Gateway-wide tool calls and node commands. Use separate Gateways for people who must not share these.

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

A person's scopes are worked out in this order:

1. The paired device's scopes. A session without a device has none.
2. Plus the identity grant.
3. Limited by `x-openclaw-scopes`, when sent. An empty header leaves no scopes.
4. Limited by the person's role.

`hello.auth.scopes` shows the result. Token, password, no-auth and `node` connections do not get identity grants.

## Method scope is only the first gate

Each method needs at least the scope below. Some calls need more, depending on their parameters.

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

- Incognito sessions and `execNode` need `operator.admin`. So does a `cwd` outside agent workspaces.
- `deviceFolder: { deviceId, path }` needs `operator.write`. The folder becomes the workspace root. If you rely on `tools.fs.workspaceOnly` or exec restrictions, set `nodeHost.workerRuns.folders`. See [Existing folders on paired devices](/gateway/protocol/rpc-session-control#existing-folders-on-paired-devices).
- `projectGitUrl` needs `operator.write`, unless it is a registered project the caller can open.
- `projectId` cannot be combined with `cwd` or `execNode`.

Callers without `operator.write`, such as guests and viewers, see only agent workspaces, registered projects with a public GitHub origin, and [granted projects](#project-grants).

## Device pairing approvals

A device keeps the role and scopes approved when it paired. To get more, use **Settings > Profile > Your access > Request admin**. A request above the person's role is denied; an administrator must change the role first.

The URL from `openclaw dashboard` on the Gateway host signs in the owner's browser once without this approval.

| Request                                                                                                                                                                                          | Approver needs                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| No operator role                                                                                                                                                                                 | No operator scope approval                                    |
| Non-operator role (for example `node`)                                                                                                                                                           | `operator.admin`                                              |
| `operator.read`, `operator.write`, `operator.approvals`, `operator.sessions.read`, `operator.sessions.write`, `operator.questions`, `operator.pairing`, `operator.talk`, `operator.talk.secrets` | That scope, or `operator.admin`                               |
| `operator.admin`                                                                                                                                                                                 | `operator.admin`                                              |
| Repair with no explicit scopes                                                                                                                                                                   | The existing token's scopes; `operator.admin` if admin-scoped |

Without `operator.admin`, paired devices see and manage only their own entry.

## Node pairing approvals

`node.pair.approve` needs more scopes when the node declares commands. See [Gateway pairing](/gateway/pairing).

| Declared commands                                                                                                                                                  | Required scopes                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------- |
| none                                                                                                                                                               | `operator.pairing`                    |
| ordinary node commands                                                                                                                                             | `operator.pairing` + `operator.write` |
| `system.run`, `system.run.prepare`, `system.which`, `browser.proxy`, `browser.proxy.upload.v1`, `fs.listDir`, `terminal.upload`, or `system.execApprovals.get/set` | `operator.pairing` + `operator.admin` |

A node offers `computer.act` only when Computer Control is on. Calling it needs `operator.write`. Dangerous or privacy-heavy commands also need an entry in `gateway.nodes.commands.allow`. Pairing does not replace the node's own `system.run` approval policy.

## Shared-secret auth

A shared Gateway token or password is full operator access. OpenAI-compatible HTTP endpoints, `/tools/invoke` and HTTP session history grant every default operator scope, even when the caller declares fewer. Trusted proxy auth and private-ingress `none` honor the scopes the caller declares.

## Recovering from inactive authority

If a turn reports that operator source or execution authority is no longer active, reconnect to the Gateway and send the message again. If you are refused, ask an administrator to restore your access.

## Related

- [Security](/gateway/security)
- [Gateway pairing](/gateway/pairing)
- [Devices CLI](/cli/devices)
- [Trusted proxy auth](/gateway/trusted-proxy-auth) — how a trusted proxy supplies the operator identity these scopes attach to
- [Gateway protocol](/gateway/protocol) — the methods these scopes authorize
- [Cloud Workers](/gateway/cloud-workers) — worker dispatch, whose environment and session calls are authorized against these scopes
