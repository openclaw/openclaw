---
summary: "Context modes and the sessions_spawn, sessions_yield, and subagents tool contracts"
title: "Sub-agent tool reference"
read_when:
  - You are calling sessions_spawn and need its parameters
  - You need to choose between isolated and forked child context
  - You are waiting for child results with sessions_yield
---

## Context modes

Non-thread native sub-agents start isolated unless the caller explicitly asks
to fork the current transcript. Thread-bound spawns follow
`threadBindings.defaultSpawnContext`, which defaults to `fork`. Pass
`context: "isolated"` explicitly when the child must start with clean context.

| Mode       | When to use it                                                                                                                          | Behavior                                                                                |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `isolated` | Fresh research, independent implementation, slow tool work, or anything that can be briefed in the task text                            | Creates a clean child transcript. Default for non-thread spawns; keeps token use lower. |
| `fork`     | Work that depends on the current conversation, prior tool results, or detailed instructions already present in the requester transcript | Branches the requester transcript into the child session before the child starts.       |

Use `fork` sparingly. It is for context-sensitive delegation, not a
replacement for writing a clear task prompt.

<a id="tool-sessions-spawn" />

## Tool: `sessions_spawn`

Pass optional `user` (an admitted participant's verified `requester_profile.id`)
to select that person's authority for a new child. Omit it to keep the active
execution's original requester, including after collaborative steering. New child
admission resolves current destination policy for that requester; accepted work
survives normal parent completion, while revocation still stops it. The child does
not inherit the parent's participant roster. Codex native `spawn_agent` retains the
original requester and permits collaborative turns. Selecting a person does not
establish that they requested or approved the work.

Starts a sub-agent run on the spawning session's sub-agent queue, with
[per-session concurrency](/tools/subagents/operations#concurrency). Ordinary one-shot runs
use `deliver: false` and return through completion delivery to the requester; collectors, quiet
runs, and direct thread replies use the
[completion paths](/tools/subagents/slash-command#spawn-behavior).

Availability depends on the caller's effective tool policy. The built-in
`coding` and `messaging` profiles include `sessions_spawn`,
`sessions_yield`, and `subagents`; `minimal` does not. `full` allows every
tool. Add those tools with `tools.alsoAllow`, or use one of the profiles
above, for an agent on a custom narrower profile that should still
delegate work.
Channel/group, provider, sandbox, and per-agent allow/deny policies can
still remove the tool after the profile stage. Use `/tools` from the same
session to confirm the effective tool list.

Senders restricted by a channel, group, or per-sender tool policy may start only
hidden helpers of the same agent. `visible: true` and another `agentId` are
refused, including for ACP spawns. Hidden helpers inherit the restricted tools,
workspace, and session root; they cannot select another `cwd`, project, or managed
worktree. ACP additionally refuses a spawn when it cannot enforce the inherited
tools or filesystem restrictions; use `runtime: "subagent"` in that case.
Ordinary global, agent, and profile tool policies alone do not impose this rule.
Owner-authorized automations retain their own scheduling policy and workspace;
ordinary guests cannot gain that authority through a tool allowlist.

Children created before this rule was introduced lack sender-policy provenance.
Their existing tool allow/deny snapshots still apply, but start fresh helpers to
apply the inherited spawn limit.

**Defaults:**

- **Model:** same-agent native sub-agents inherit the caller's active model, including session and one-shot overrides, unless you set `agents.defaults.subagents.model` (or per-agent `agents.entries.*.subagents.model`). The inherited model ID is preserved exactly, even when it contains a provider prefix. Cross-agent spawns use the target agent's configured model. ACP runtime spawns use the same configured subagent model when present; otherwise the ACP harness keeps its own default. An explicit `sessions_spawn.model` still wins.
- **Account:** native children do not inherit the caller's selected account (a `/model ...@profile` pin or personal account), including with `context="fork"`; provider and model inheritance follow the Model rules above. An `@<profile>` suffix on the resolved child model pins its account, including an explicit `sessions_spawn.model`, a configured subagent model, or the target agent's primary model when used for a cross-agent spawn. Without a suffix, the child uses its target agent's [auth order](/tools/subagents/nesting#authentication). The suffix names a shared auth profile. A personal account cannot be selected this way: `visible: true` creation rejects it, because only an authenticated human can select one. Fallback from a pin follows the [pin rules](/concepts/multi-user#pin-and-default-rules), including the Claude CLI exception. ACP runtime spawns reject an `@<profile>` suffix on an explicit `sessions_spawn.model` override.
- **Thinking:** native sub-agents inherit the caller's explicitly selected thinking level, including one-shot thinking overrides, unless you set `agents.defaults.subagents.thinking` (or per-agent `agents.entries.*.subagents.thinking`). Unselected native children use their own model default. ACP runtime spawns also apply the target agent's `thinkingDefault`, then its per-model `agents.entries.*.models["provider/model"].params.thinking` or the shared `agents.defaults.models["provider/model"].params.thinking`. An explicit `sessions_spawn.thinking` still wins. Native children save this preference at creation and use subsequent session preference edits when they launch.
- **Fast mode:** with swarm enabled, native sub-agents inherit the requester's setting only when the resolved child provider and model match the requester's active model. A different child model uses its own defaults. Explicit `sessions_spawn.fastMode` values (`true`, `false`, or `"auto"`) take precedence; aliases resolving to the same model preserve inheritance.
- **Run timeout:** pass `runTimeoutSeconds` to set a timeout for a specific native, ACP, or visible sub-agent run. When omitted, OpenClaw uses `agents.defaults.subagents.runTimeoutSeconds` if configured; otherwise it falls back to `0` (no timeout). An explicit `0` disables the timeout for that run.
- **Process lifetime:** a detached OpenClaw sub-agent has its own run lifecycle. A background task created inside an external CLI backend is different: it shares the parent CLI subprocess and stops if that parent reaches `agents.defaults.timeoutSeconds`.
- **Task delivery:** hidden and visible native sub-agents receive their delegated task in a user message appended after any forked history. Model-only runtime context identifies the current assignment; the Control UI displays only the task text. Hidden sub-agents receive exact child and requester session identities (omitted for `blind` children), their label, and requester channel alongside the assignment. Their system prompt carries shared runtime rules, keeping its prefix reusable across equivalent child spawns. Inherited conversation remains background context.
- **Parent provenance:** visible children receive a verified parent marker on their opening task and on `sessions_send` follow-ups from their stored spawning parent, including after a reset. The opening task is labeled as a spawning-parent assignment. Follow-ups keep the generic inter-session data warning while carrying the verified parent metadata. Parent messages remain agent-authored and do not grant additional tool permissions or override your explicit instructions; messages from other sessions keep the same warning without the parent marker.
- **Audience:** when Draft sessions are enabled, a child spawned from a Draft session starts as Draft before receiving its task or forked history. This applies to hidden helpers, visible sessions, and admitted ACP children. `visible: true` controls navigation and persistence, not sharing. Publishing the parent later does not change the child's audience.
- **Disabled Draft creation:** spawning a new child from an existing Draft is refused while Draft creation is disabled, including when the policy changes during preparation. Continue in the existing Draft or ask an administrator to enable Draft creation. Work in an already-created child can continue.

Guests with `operator.sessions.write` can launch hidden native children for their
own sandboxed work and receive private parent completions. The child keeps the
initiating person's authority and model restrictions. See [Operator scopes](/gateway/operator-scopes#scope-levels).

Native sub-agent continuations after descendant completion or a `sessions_send`
follow-up preserve the recorded run timeout, including `0`
for no timeout, while the recorded session identity still matches. A replaced
session or a registration without a captured identity uses the ordinary agent
timeout instead. Steering an active turn keeps that turn's existing budget.
This includes rows persisted by v2026.9.6 without a captured identity: their next
continuation uses `agents.defaults.timeoutSeconds` (default: 48 hours), even if
their stored `runTimeoutSeconds` is `0`.
Completion, give-up, and pause wakes use the requester's own timeout: its recorded
sub-agent budget if registered, otherwise `agents.defaults.timeoutSeconds`
(default: 48 hours). A child's timeout never becomes its requester's wake budget.

Accepted native sub-agent spawns report their actual initialized `context`
(`fork` or `isolated`), including `isolated` when a requested fork exceeds the
parent-context size cap. The size check includes context added since the latest
model response, such as completed tool output, and respects compaction and reset
boundaries. An oversized fork starts isolated with an explanatory note. Spawns
also include resolved child model metadata:
`resolvedModel` contains the applied model ref and `resolvedProvider` contains
the provider prefix when the ref has one. Native subagent and visible-session
spawns also report `resolvedRuntime`, the runtime the child resolves to (for
example `openclaw` or `claude-cli`), and `resolvedAuth`, the credential kind:
`api-key`, `oauth`, `token`, `native` for a CLI runtime's own login (for
example the Claude CLI's sign-in, which the CLI owns), `unavailable` when the
selected route has no credential, or `unknown`. A harness login that reports
its credential kind shows that kind, so a Codex child signed in with an API key
reads `api-key`, as `session_status` does. `resolvedAuthProfile`
names the auth profile that supplies the credential (`personal account` for
personal account profiles). Together they show whether the child bills through
an API key or a subscription login, with one exception: `native` does not tell
a Claude CLI signed in with an API key, an `apiKeyHelper`, or a third-party
provider login apart from a claude.ai subscription login, because the Claude
CLI discovery reports one mode for every login method (`session_status` shows
`native (claude-cli)` for all of them). They describe the primary model at spawn
time; the run re-resolves credentials when it starts and may use a configured
fallback. Before the Gateway has published its prepared model facts (for
example right after startup), a CLI or harness runtime's own login is not
visible, so those children read `unknown`. Cloud-placed visible sessions omit
them because the worker's credentials are not visible to the Gateway.

### Cloud placement

`placement` is optional. Omit it to default to local execution, or select local
execution explicitly with `{ "kind": "local" }`. Both forms support native
subagents (including hidden review and test workers), visible sessions, and ACP
runs under their existing runtime and visibility rules. Local placement does not
accept cloud selectors. Do not supply dummy profile, OS, or machine identifiers.
An existing local worktree needs only `cwd`, not `worktree: true`, when the
session's filesystem policy permits that location. With an explicit permission
mode, changing a hidden native child's `cwd` does not widen its inherited
recorded session root. For work outside that root, the operator must use a
session whose recorded root includes the target repository. Required roots,
sender restrictions, and container mount boundaries still apply. For example:

```json
{
  "task": "Review the current changes and report findings",
  "runtime": "subagent",
  "mode": "run",
  "cwd": "/path/to/existing/worktree",
  "placement": { "kind": "local" },
  "completionTarget": "parent"
}
```

Omitting `placement` in this example has the same local behavior. For intentional
cloud execution, use `visible: true`, `worktree: true`, and a real configured
profile. Invalid placement, mixed local/cloud selectors, and failed cloud
placement do not fall back to local execution.

Discover configured profiles with `sessions({ action: "cloud_profiles" })`. The list returns at most 32 summaries and supplies `nextOffset` when another page is available. Pass that value as `offset`. Request `sessions({ action: "cloud_profiles", profileId: "build" })` for that profile's operating systems, availability, defaults, and per-OS machine classes. Discovery reads the same provider-authored catalog as the Control UI, not profile settings or credentials.

Then start the child using the selected identifiers:

```json
{
  "task": "Run the project tests on Linux and report failures",
  "visible": true,
  "worktree": true,
  "placement": {
    "kind": "profile",
    "profileId": "build",
    "os": "linux",
    "machineClass": "tiny"
  }
}
```

Cloud placement requires a live hosted Gateway session; standalone and local-embedded transports are rejected before creation. Cloud spawning waits for placement before returning acceptance; acceptance does not mean the task has finished. The result includes the resolved placement and the normal child session/run identifiers. The existing spawn policy, child limits, inherited tool restrictions, and Gateway placement authorization still apply.

To run the child on a GitHub repository, add `projectGitUrl` (and optionally `worktreeBaseRef` for a branch, tag, or commit). With profile or device placement the remote worker checks the repository out itself after dispatch, through the same idle `repository` session flow as New session; the task is sent only once placement is active, and no Gateway clone is made. `worktreeName` is unavailable for this remote checkout.

An error with `childSessionKey` means the child was retained. `initialTaskStatus: "not-sent"` means the tool did not submit its initial task; `"unknown"` means task admission was attempted but not confirmed. Inspect that child and its placement before retrying. Do not repeat the spawn merely because provisioning or the initial reply timed out. An attempted task that cannot be registered is settled through exact-run cancellation; its session and worker are preserved for inspection.

To run the child on one paired device instead, pass that device's node ID (the `nodeId` the `nodes` tool reports):

```json
{
  "task": "Run the macOS UI tests and report failures",
  "visible": true,
  "worktree": true,
  "placement": { "kind": "device", "deviceId": "<paired-device-id>" }
}
```

The Gateway dispatches the child with the same checks as `sessions.dispatch` with `deviceId`: the device must be paired and connected, and it must support the child's runtime and execution mode. Otherwise the spawn returns an error naming the device and the reason, keeps the child with `initialTaskStatus: "not-sent"`, and runs nothing elsewhere. On success, the receipt's `placement` names the selected device. See [Placement and machine selection](/gateway/cloud-workers/placement-and-machine-selection) for device requirements.

Selecting a cloud profile or paired device is available only to Gateway-side visible spawns. The restricted cloud-worker spawn tool keeps its existing parent-profile inheritance contract; it does not accept a different profile, OS, or size.

### Delegation prompt mode

`agents.defaults.subagents.delegationMode` controls prompt guidance only; it does not change tool policy or enforce delegation. With no explicit setting, OpenClaw uses `prefer` in each agent's main session and `suggest` in every other session.

- `suggest`: keep the standard prompt nudge to use sub-agents for larger or slower work.
- `prefer`: tell the agent to stay responsive and delegate anything more involved than a direct reply through `sessions_spawn`.

An explicit default or per-agent setting always wins, including `suggest` in a main session and `prefer` elsewhere. Per-agent overrides use `agents.entries.*.subagents.delegationMode`.

In either mode, delegated work is work that can run in parallel with the parent or would keep its turn busy for long; it uses ordinary subagents and returns its results to the parent task. The parent does sequential work and checks results itself. Use `sessions_spawn` with `visible: true` only when the user requests a separate session or needs to revisit and steer the work independently. A PR or report, long runtime, or isolated worktree alone does not justify a persistent sidebar session. Asking for subagents does not ask for separate sessions.

```json5
{
  agents: {
    defaults: {
      subagents: {
        delegationMode: "prefer",
        maxConcurrent: 4,
      },
    },
    entries: {
      coordinator: {
        subagents: { delegationMode: "prefer" },
      },
    },
  },
}
```

### Tool parameters

<ParamField path="task" type="string" required>
  The task description for the sub-agent.
</ParamField>
<ParamField path="taskName" type="string">
  Optional stable handle for identifying a specific child in later status output. Must match `[a-z][a-z0-9_-]{0,63}` and cannot be a reserved target such as `last` or `all`.
</ParamField>
<ParamField path="label" type="string">
  Optional short task title shown in session transcripts, and in the session sidebar for visible sessions. Name the work being done, not the agent; it is set on the child session at run start. Retained progress cards shorten this title to at most 120 UTF-16 code units without splitting surrogate pairs. The stored label stays unchanged.
</ParamField>
<ParamField path="agentId" type="string">
  Spawn under another configured agent id when allowed by `subagents.allowAgents`.
</ParamField>
<ParamField path="cwd" type="string">
  Optional task working directory for the child run. Native sub-agents still load bootstrap files from the target agent workspace; `cwd` only changes where runtime tools and CLI harnesses do the delegated work. Workspace-contained OpenClaw file tools resolve paths against `cwd`; configuration-only containment binds their root there. An explicit permission mode keeps the recorded session root, even when `cwd` changes. On the host, file tools also admit registered linked worktrees of the bound repository, checking registration at each write. Other repositories and Git metadata remain excluded; container mount boundaries still apply. Codex-native edits require a worktree selected as the turn cwd, including through `worktree: true`. For visible sessions, paths outside configured agent workspaces require `operator.admin`. With `worktree: true`, omitting `cwd`, `projectId`, and `projectGitUrl` inherits the same-agent parent's live managed repository or registered project, including an existing session opened directly at the registered project root. Otherwise the target agent workspace is used. For manually created linked worktrees outside the agent workspace, pass the repository as `cwd` at each spawn level when the session and sender policy permit it. A repository path in `task` or an `exec` `workdir` does not bind file tools. For a configuration-only host root escape, use an existing worker bound to the authorized repository, or start one with that repository as `cwd`; the existing worker cannot rebind itself. A recorded-root rejection requires an operator-authorized session whose root includes the target. This does not lift sender, container mount, or required-root restrictions.
</ParamField>
<ParamField path="projectId" type="string">
  Select a registered project through the same managed-project flow as New session. Native sub-agents only; hidden children ignore this selector unless `worktree: true`. Mutually exclusive with `projectGitUrl` and `cwd` when selecting a project. Registry selection does not grant arbitrary host-path access or bypass sandbox containment.
</ParamField>
<ParamField path="projectGitUrl" type="string">
  Select a GitHub HTTPS or `git@github.com` repository URL for a managed clone through New session's existing preparation flow. Requires `visible: true`; mutually exclusive with `projectId` and `cwd`. With profile or device `placement`, the remote worker checks the repository out after dispatch instead (see [Cloud placement](#cloud-placement)). Local paths, file URLs, and non-GitHub hosts are rejected. Existing Gateway GitHub credentials and sandbox checks apply. Without `operator.write`, only a URL of a registered project you can open works; it opens like that project's `projectId`.
</ParamField>
<ParamField path="runtime" type='"subagent" | "acp"' default="subagent">
  `acp` is only for external ACP harnesses (`claude`, `droid`, `gemini`, `opencode`, or explicitly requested Codex ACP/acpx) and for `agents.entries.*` entries whose `runtime.type` is `acp`.
</ParamField>
<ParamField path="resumeSessionId" type="string">
  ACP-only. Resumes an existing ACP harness session when `runtime: "acp"`; ignored for native sub-agent spawns.
</ParamField>
<ParamField path="streamTo" type='"parent"'>
  ACP-only. Streams ACP run output to the parent session when `runtime: "acp"`; omit for native sub-agent spawns.
</ParamField>
<ParamField path="model" type="string">
  Override the sub-agent model. Invalid values are skipped and the sub-agent runs on the default model with a warning in the tool result.
</ParamField>
<ParamField path="runTimeoutSeconds" type="integer">
  Override the configured run timeout for this child. Must be a non-negative integer; `0` disables the timeout. Applies to native, ACP, and visible sessions.
</ParamField>
<ParamField path="thinking" type="string">
  Override thinking level for the sub-agent run. With `visible: true`, the new session starts at this level from its first turn.
</ParamField>
<ParamField path="cyberAccessProgram" type='"standard" | "daybreak_blue" | "daybreak_red"'>
  Select the child's OpenAI [cyber Access](/providers/openai/models#chat-access-control): `daybreak_blue` is Blue and `daybreak_red` is Red. When omitted, a same-agent child on the requester's model keeps the requester's saved session Access; a child on another agent or model starts at its model default. The value is saved on the child session like a chat Access selection, and both the OpenClaw runtime and the Codex runtime check it against the child's account and model before every model request, so an unavailable program fails the child run instead of downgrading. Native sub-agents only (hidden or `visible: true`); rejected with `runtime: "acp"`. Code-mode `agents.run(prompt, { cyberAccessProgram })` and plugin `runtime.subagent.native.spawn({ ..., cyberAccessProgram })` use the same native spawn owner and checks. Session status shows a saved Access selection; this is a selected control, not proof that an account or model can use it.
</ParamField>
<ParamField path="thread" type="boolean" default="false">
  When `true`, requests channel thread binding for this sub-agent session.
</ParamField>
<ParamField path="mode" type='"run" | "session"' default="run">
  If `thread: true` and `mode` is omitted, default becomes `session`. `mode: "session"` requires `thread: true`.
  If thread binding is unavailable for the requester channel, use `mode: "run"` instead.
  With `visible: true`, omit `mode` or use the default `"run"`; the visible session remains persistent. `mode: "session"` is unavailable on this path.
</ParamField>
<ParamField path="cleanup" type='"delete" | "keep"' default="keep">
  `"delete"` archives the session immediately after announce and snapshots its managed worktree before removing the checkout through the session lifecycle. `"keep"` retains the session and worktree under normal idle and archive cleanup. The Control UI's **Tasks** inspector can preview the retained transcript under the [post-cleanup access rules](/tools/subagents/announce#announce).
</ParamField>
<ParamField path="expectsCompletionMessage" type="boolean" default="true">
  Set `false` for fire-and-forget children. When the child finishes, OpenClaw skips the completion handoff to the requester (no announce or steer turn), records the delivery as not required, and still runs child cleanup. Inspect such children with `subagents` or `sessions_history`. `collect: true` always uses `false`.
</ParamField>
<ParamField path="completionTarget" type='"parent"'>
  Return the result in a private requester turn with no automatic channel delivery. The parent reviews the result, continues unfinished work, and records the outcome internally. If the parent yielded while waiting, it resumes and answers under the conversation's normal reply rules; message-tool-only rooms still require the `message` tool. Supported only for hidden native `mode: "run"` children; unavailable with ACP, `collect`, `visible`, `thread`, session mode, or `expectsCompletionMessage: false`. Omit to keep normal completion delivery. See [Private parent completion](/tools/subagents/announce#private-parent-completion).
</ParamField>
<ParamField path="sandbox" type='"inherit" | "require"' default="inherit">
  `require` rejects the spawn unless the target child runtime is sandboxed.
</ParamField>
<ParamField path="context" type='"isolated" | "fork"'>
  `fork` branches the requester's current transcript into the child session, including the in-progress user turn and completed tool results. The requester can keep running while its visible or hidden child starts. Native sub-agents only. Non-thread spawns default to `isolated`; thread-bound spawns follow `threadBindings.defaultSpawnContext`, which defaults to `fork`. Pass `isolated` explicitly to guarantee clean context. All native forks, hidden or visible, must target the same agent as the requester.
  Codex-backed forked children receive completed tool output without secret masking and historical tool inputs summarized. Context size limits still apply.
</ParamField>
<ParamField path="blind" type="boolean" default="false">
  Blind trial: the child's prompt omits its model identity, the default model, its agent and session identities, and the agent workspace path, which appears as `<workspace>`. Model selection, tools, working directory, and receipts are unchanged, and the requester still sees the real model. Hidden `runtime: "subagent"` children with `context: "isolated"` only; later turns and hidden native descendants stay blind. See [Blind native children](/plugins/sdk-runtime/background-work#blind-native-children).
</ParamField>
<ParamField path="visible" type="boolean" default="false">
  Create a persistent dashboard session only when the user requests a separate session or needs to return to and steer the work independently. Omit this flag or use `false` for internal QA, research, coding, review, and test workers supporting the parent task. Visible spawns support only `runtime: "subagent"` and always keep the created session.
</ParamField>
<ParamField path="placement" type="object">
  Omit to default to local execution, or use `{ kind: "local" }` explicitly without cloud selectors. For a visible worktree session on a configured cloud profile, use `{ kind: "profile", profileId, os?, machineClass? }` with `visible: true` and `worktree: true`; OS and machine IDs come from cloud profile discovery. Omitted cloud selectors use the profile defaults. For one paired device, use `{ kind: "device", deviceId }` with the same `visible: true` and `worktree: true`; an unavailable or incompatible device fails the spawn. The Gateway creates the cloud child without starting its task, dispatches it, then admits its first task on the worker. Invalid placement and failed or uncertain cloud starts never silently fall back to local execution; a failed cloud start retains the child for inspection.
</ParamField>
<ParamField path="group" type="string">
  Optional custom sidebar group for a visible session; a new name creates the group. Omitted, empty, and whitespace-only values mean ungrouped and are also accepted for hidden or ACP runs. A nonempty group requires `visible: true`.
</ParamField>
<ParamField path="worktree" type="boolean" default="false">
  Provision a managed git worktree for a hidden or visible native sub-agent. Acceptance returns before checkout and setup finish; the first turn waits for the managed workspace. ACP does not support this option.
</ParamField>
For a same-agent repository-only parent, a cloud-profile child inherits an independent
repository workspace instead of creating a Gateway checkout. It keeps the parent
repository URL, selected ref, accepted base and checkpoint; setup permission is
limited by both parent and caller. Omit `worktreeName` and `worktreeBaseRef`. The
Gateway creates the child without an initial turn, then dispatches it before
sending its task. A disk-authoritative parent exports current private Git history
and working files while its workspace is quiesced. The child gets its own
checkpoint, never the parent’s disk or old initialization mirror. The parent
keeps its disk and staging index; the child starts with the exported HEAD and
working files, not a copy of the parent’s staging index.

<ParamField path="worktreeName" type="string">
  Optional managed-worktree name matching `[a-z0-9][a-z0-9-]{0,63}`. Pass a lowercase slug, not a branch name such as `codex/review`; OpenClaw supplies the `openclaw/` branch prefix. Invalid names are rejected before child creation. Used with `worktree: true` and `runtime: "subagent"`; hidden native children ignore this selector when `worktree` is false or omitted.
</ParamField>
<ParamField path="worktreeBaseRef" type="string">
  Optional git base ref for the managed worktree. Omit to use the fetched or cached default branch from `origin`, or the primary checkout's current `HEAD` commit when no `origin` remote is configured. An unavailable configured `origin` never falls back to local `HEAD`. Used with `worktree: true` and `runtime: "subagent"`; hidden native children ignore this selector when `worktree` is false or omitted.
</ParamField>

<Warning>
`sessions_spawn` does **not** accept channel-delivery params (`target`,
`channel`, `to`, `threadId`, `replyTo`, `transport`). Native sub-agents report
their latest assistant turn back to the requester; external delivery stays with
the parent/requester agent.
</Warning>

With `visible: true`, `group`, `model`, `thinking`, `cwd`, `projectId`, `projectGitUrl`, and a same-agent `context: "fork"` are supported. Reserve this durable mode for a separate session the user requests or needs to revisit and steer independently; it appears in the sidebar when the web UI is available and still works without it. Internal QA, coding, review, and test lanes stay ordinary subagents even when they produce a PR or report or need isolated source work. Hidden native workers can request a managed worktree with `worktree: true`; an isolated checkout does not require a sidebar session. Pass `group` to place the new session in that sidebar group atomically; omitted or blank values leave it ungrouped. A sandboxed target restricts `cwd` to that agent's workspace. Non-admin callers may use `cwd` only inside a configured agent workspace. With `worktree: true`, a same-agent child can inherit the parent’s registered project or managed repository and create a separate worktree, as described under `cwd`. For another repository, omit `cwd` and select exactly one of `projectId` or `projectGitUrl`; both reuse the existing New session preparation flow at ordinary write scope. Add `worktree: true` for a separate managed worktree. Project selection does not bypass the target sandbox or grant permission to run worktree setup scripts. Do not replace a rejected persistent spawn with the synchronous `openclaw agent` CLI, whose command deadline defaults to 600 seconds. Thread binding, `mode: "session"`, `lightContext`, and attachment staging are unavailable on this path because visible sessions are persistent dashboard sessions created through `sessions.create`. The default `mode: "run"`, empty `attachments`, and an empty `attachAs.mountPath` are accepted without changing that behavior. The new dashboard child inherits the requester's effective tool-policy ceiling before its first turn, except for an operator-configured [target delegation grant](/tools/subagents/tool-policy#delegate-tools-to-a-coding-agent). Session listing and addressing obey `tools.sessions.visibility`; the default `all` scope covers sessions across agents on the Gateway for unsandboxed callers. Cross-agent access is on by default and governed by `tools.agentToAgent`; use `allow` to restrict agent pairs or set `enabled: false` to block ordinary cross-agent access (requester-owned native subagent and ACP child sessions stay reachable under `tree` or `all`). Set `agent` for same-agent-only access, `tree` for current plus spawned scope (main retains its same-agent exception), or `self` for current-session-only access. Sandbox spawned-only clamps still apply. Cross-agent owned children are included by `tree`, not `agent`; preserve explicit `tree` for that workflow. See [Session tools](/concepts/session-tool#visibility) and [Managed worktrees](/concepts/managed-worktrees).

Hidden native children accept `projectId`, `worktree: true`, `worktreeName`, and `worktreeBaseRef`, including with `completionTarget: "parent"`. They keep the native subagent registry, completion routing, and `cleanup` behavior. Managed preparation records the same session worktree binding used by visible sessions; the first turn starts only when that checkout is ready.

If a call fails with `Parameters require visible=true`, omit the named `group` or `projectGitUrl` to keep the hidden runtime. Cloud placement profiles also require a visible worktree session. These errors include the exact corrected visible call, with incompatible completion, threading, attachment, swarm, and ACP-only options removed. Use that call only when a separate persistent session is intended. ACP cannot use managed-worktree parameters; select `runtime: "subagent"` or omit those parameters.

A visible spawn normally retains the requesting agent as its creator; a required sandbox instead preserves the parent's creator provenance. Its initial owner is the verified active human requester only when that person matches the parent session's human owner; otherwise it is the requesting agent. The accepted result doubles as a receipt with `childSessionKey`, `runId`, a Control UI `sessionUrl` (omitted when the Control UI is disabled), and an `owner` record. When acknowledging the spawn in a channel, put the session URL on the first line and `Owner: <label>` on the second so the user can open the session and see who is responsible. Owners can be reassigned later; see [Multi-user mode](/concepts/multi-user#agent-spawned-sessions).

### Task names and targeting

`taskName` is a model-facing handle for orchestration, not a session key.
Use it for stable child names such as `review_subagents`,
`linux_validation`, or `docs_update` when a coordinator may need to inspect
that child later.

Target resolution accepts exact `taskName` matches and unambiguous
prefixes. Matching is scoped to the same active/recent target window used
by numbered `/subagents` targets, so a stale completed child does not make
a reused handle ambiguous. If two active or recent children share the same
`taskName`, the target is ambiguous; use the list index, session key, or
run id instead.

The reserved targets `last` and `all` are not valid `taskName` values
because they already have control meanings.

## Tool: `sessions_yield`

Ends the current model turn and waits for announced child completion events
to arrive as the next message. Use it when the requester needs results from
announcing children before answering. It does not collect Swarm results:
collectors require `agents_wait`, or an awaited `agents.run()` in OpenClaw
Code Mode, and do not send completion notifications.

`sessions_yield` also awaits wake-armed background commands that the current
run started: the exec running result says so. Their first exit resumes the
yielded run with the exit result, bounded by the command's `timeoutSeconds`.
This is how a hidden subagent or an isolated cron run waits for a command,
because ending such a run's turn returns its final result instead of waiting.
A yielded subagent resumes as its original task; a cron run resumes in place,
and the resumed turn's reply is the run's result.

In automation turns, including cron jobs and jobs running in an existing session,
`sessions_yield` for children returns `status: "yielded"` and ends the current model turn.
The scheduler delivers child output under the job's delivery policy; yielding
does not register an interactive requester continuation or an incoming-message
wait, even with `waitFor: "message"`.
Use this handoff when child output is the deliverable. If the parent still needs
child results to finish the job, spawn with `collect: true` and collect them with
`agents_wait` in the same turn before synthesizing the final result.

`sessions_yield` is the waiting primitive for announced completions. Do not replace it with polling
loops over `subagents`, `sessions_list`, `sessions_history`, shell
`sleep`, or process polling just to detect child completion.

With Astra async tools, `sessions_yield` stays a synchronous call, so the model
response pauses at the yield. When an earlier async tool call in that response
has results the model has not received yet, OpenClaw defers the yield and keeps
the turn active. The next request delivers those results ahead of the deferred
yield result; the model yields again only if external work still requires
waiting. This applies even when the tool has already finished and its result
appears in the transcript.

Use the optional `message` field for private context that the resumed turn
should receive. This does not send a message to another session; use
`sessions_send` when available for inter-session communication. OpenClaw sends
a waiting reply when an interactive turn would otherwise end silently;
`acknowledgment` supplies its text.
This waiting reply is not sent to the user from sub-agent, heartbeat, or silent
turns, and it does not replace a reply or
message already delivered during the turn. This host-owned waiting status
bypasses message-tool-only source suppression; ordinary model replies remain
private unless the model sends them through the message tool.

On native Codex harness turns, `wait_agent` keeps the current turn active and
is reserved for an intentional same-turn wait when the immediate next step is
blocked on the child. Use `sessions_yield` instead when a native child's result
should resume the parent in a later turn.

Only use `sessions_yield` when the session's effective tool list includes
it. Some minimal or custom tool profiles may expose `sessions_spawn` and
`subagents` without exposing `sessions_yield`; in that case, do not invent
a polling loop just to wait for completion.

A sub-agent can also explicitly set `waitFor: "message"` to wait for an incoming
continuation about external work, such as a remote job it does not drive itself.
This does not schedule that message; an operator or integration must send it.
This applies to both visible and hidden native children, based on the active
registered task, not the session key format. Root sessions, collectors, stopped
tasks, and superseded generations cannot claim a child message wait. Separate
admitted follow-ups in the same child session remain independent tasks. A quiet
native child can pause without acquiring an announced completion or pause notice.
A turn that owns pending child or runtime completions is not waiting for a
message: those completions resume the session. There, `waitFor: "message"` is
not applied. The yield is an ordinary child wait, the requester gets no pause
notice, and the `yielded` result carries a `note` saying so. Omit `waitFor`
when yielding for your own children.
Without a real pending child/runtime completion, an awaited background command, or this explicit message intent,
yield is rejected. Return completed work as the normal final response:
`sessions_yield` is not a final-result submission. An accepted yield pauses
the child run instead of completing it. For a child with announced completion,
`waitFor: "message"` wakes its requester once per pause with a continuation-needed
notice containing the child's session key, run ID, label, and trimmed
`acknowledgment` text (up to 12,000 UTF-16 code units, the announce text limit),
or a default "Paused awaiting continuation." line. The acknowledgment is
presented as child-provided data using the same escaping as completion results. The
notice is distinct from a completion and uses the requester's existing message
queue policy if it is already running. It does not resume the child: send the
continuation to the named child session through an authorized caller with
`sessions_send`. Owning a child does not grant that tool; the child messaging
restrictions still apply. Yielding again in
the requester does not repeat an already delivered pause notice. A default
follow-up already admitted on the child's session while the child was still
yielding continues it instead, so no notice is sent. A follow-up with its own
requester stays a separate sibling and leaves the notice in place.

A plugin can then continue that same run
by calling `api.runtime.subagent.run` with the paused `sessionKey`, instead of
starting a sibling. The requester is announced once such a follow-up finishes
normally; a follow-up that yields again with `waitFor: "message"` leaves the run
paused and sends a new continuation-needed notice.
This also applies to a default-delivery plugin follow-up admitted while the
child is still finishing its yielding turn: when the pause publishes, the
follow-up takes over the requester's completion, and the requester is announced
once that follow-up finishes.

A yield claim belongs to the turn that spawned the children. When a later turn
of the same session calls `sessions_yield` while children spawned by an earlier
turn are still running or still owe their completion, the tool returns
`status: "already_pending"` with the pending children (session key, label,
start time, `running`/`completing`/`paused` state, and whether an earlier
yield already armed the wake) instead of an error. For running or completing
children nothing else is required: end that turn normally, and the child's
completion arrives in the session as a later turn. Do not re-spawn, re-send,
or poll to wake them. A `paused` child yielded with `waitFor: "message"` and
will not complete until it receives a continuation; send one with
`sessions_send` if this session owns that follow-up.

A requester woken by part of a yielded batch while siblings still work is told
which siblings remain. When the requester is not itself a subagent and nothing
needs the user's attention yet, the wake tells it that it may end the turn with
exactly `NO_REPLY`: the turn ends quietly and each remaining result wakes the
session again. A subagent requester is not offered that ending, because its
turn's reply is the result its own parent receives.

`sessions_yield` only waits for child sessions. With nothing to wait for, it
returns `status: "nothing_pending"`: guidance for the model, not a tool failure,
so the conversation gets no failure warning. Detached `image_generate`,
`video_generate`, and `music_generate` runs deliver their result as a later
turn; a turn that ends with such a run in flight and no final reply stays
pending instead of reporting a missing reply. Its waiting reply is the standard
waiting status, or on Telegram and Discord the turn's visible progress card, which
the result replaces; an undelivered result leaves the card showing the failed run.

The controlling parent resumes a paused native child with an ordinary
`sessions_send` continuation. The runtime preserves the original task and its
completion recipient without requiring `mode: "resume"`. An explicit
`mode: "followup"` deliberately starts a separate turn instead. Return completed
work normally after resuming; yielding again keeps the task waiting.

An operator can also resume the existing child with the `sessions.send` Gateway
method and its paused session key. This preserves the original task, requester,
and parent completion batch, so the parent continues when the child finishes.

A background `exec` command cannot wake a yielded sub-agent. Collect its result
with `process` before yielding; the tool rejects a self-yield while that process
is running or its result is uncollected. If an older version left a child waiting
this way, resume that existing child with `sessions.send` and have it reconcile
the retained result. Elapsed time alone does not prove that its work completed.

Collector runs are the exception, because their result is collected explicitly
rather than announced. Where collector context reaches the tool factory, such as
the embedded runner, the turn is not offered `sessions_yield`, and if an override
ever reaches the tool, it returns an error explaining that collector results are
collected explicitly. Other paths do not pass that context yet: a CLI-backed
collector turn through the Gateway tool resolver can still be offered the tool
and receive a successful `yielded` result. In every case a collector that yields
is settled at its own terminal instead of pausing, so its waiter resolves rather
than blocking for good. A collector that an earlier version persisted as yielded
without a result is settled by the first registry sweep after the registry
restores, and `agents_wait` then returns it. The sweep keeps the outcome and end
time that earlier version recorded: a row stored as `ok` returns `done` with the
reply its yielded turn ended on, as a collector that yields now does. A row with
no recorded outcome returns `failed` with an error that says why and
`reason: "yielded_without_result"`. Only collectors are settled this way: a child that declared a message wait
stays paused until a continuation reaches it, however long that takes.

The registry also continues a yielded sub-agent when its announced children
settle, including an orchestrator spawned by cron. That internal settlement
wake preserves the original requester and delivers the orchestrator's completion
there. Other follow-ups through routes not tracked as sub-agent runs neither
continue the paused run nor announce its requester. See
[Subagent yield handoff](/concepts/subagent-yield-handoff) for lifecycle ownership
and progress delivery after yield.

Among plugin runtime follow-ups, continuation applies to those that use default
delivery. A follow-up that supplies its own requester or completion-delivery
context is asking for its own audience, so it runs as a separate sibling and
delivers there instead. The paused run stays resumable, and a later default
follow-up still continues it.

When active children exist, OpenClaw injects a compact runtime-generated
`Active Subagents` prompt block into normal turns so the requester can see
the current child sessions, run ids, statuses, labels, tasks, and
`taskName` aliases without polling. The task and label fields in that
block are quoted as data, not instructions, because they can originate
from user/model-provided spawn arguments.

Later turns also include `Recently Completed Subagents`, capped at the eight
newest children that ended in the last 30 minutes. This lists execution metadata,
not an acknowledgment of result delivery. If a crash left a worker's execution
unknown, the heading is `Recent Subagents` rather than `Recently Completed Subagents`.

`Child results awaiting delivery` carries retained completion obligations for
the requester or controller session, even when the child ended more than 30
minutes ago, a newer execution exists, or the current turn cannot spawn. It
includes at most eight results, oldest first, with each result limited to 2,000
characters. Omitted entries and truncated results are marked. Result text is
quoted as data. Reading this context does not acknowledge or retry delivery.
The block omits a dispatching batch only from the exact requester continuation
turn whose input already carries those results. Other turns and scheduled
replays or retries still see the results as outstanding.

## Tool: `subagents`

Lists native subagent runs owned by the requester session tree. A child can
only inspect its controlled children. ACP, shell, media, and cron status remain
with their native owners.

Use `subagents` for on-demand status, debugging, and cancellation. It has no
wait action. To wait in this turn, spawn with `collect: true` and call
[`agents_wait`](/tools/swarm) with the returned `runId` values in `ids`. For
announced children, use `sessions_yield`. A `subagents` call with
`action: "wait"` fails schema validation, and the error names `agents_wait`.

List entries include the native `runId`, child `sessionKey`, status, outcome,
and delivery status. A yielded child remains `waiting` until its continuation.
For an external wait, its controlling parent can send a continuation with
`sessions_send`; yielding itself does not schedule external work.

A yielded child that only an external continuation can resume also reports
`pausedForMs`, the milliseconds since it yielded, in list entries. The list text appends it, for example
`waiting for external continuation, paused 1d 18h`. The age comes from the
recorded yield time (`endedAt`). It is absent for running or finished runs,
parents waiting on children, and collectors. It is read-only: it does not expire
the wait, change when anything settles, or say whether a continuation was sent
or received.

Use `action: "cancel"` with a returned `runId` to stop that native run and its
descendants. Cancellation requires current controller authority; read access to
history or completion results does not grant control. ACP session controls,
not this tool, own ACP cancellation.

If the Gateway no longer has a live controller for the selected worker,
cancellation can return `killed: true` with `reason: "no_controller_record"`.
Local cancellation succeeded. The worker may still finish remotely.
Check the original worker and its effects before retrying. If you requested
`cleanup: "delete"`, cancellation can remove the local child session.

### Shared working directory advisory

`action: "list"` reports a bounded `sharedCwdGroups` summary when two or more
**live** sub-agent runs were spawned into the same working directory. Rows refer
to a reported group by its small numeric id:

```json
{
  "sharedCwdGroupTotal": 1,
  "sharedCwdGroups": [
    {
      "id": 1,
      "path": "/abs/path/to/directory",
      "runCount": 5,
      "runIds": ["…", "…", "…"]
    }
  ],
  "active": [{ "runId": "…", "sharedCwdGroupId": 1 }]
}
```

`path` is the resolved directory, shortened to 72 characters with a leading
`...` when it is longer — grouping always uses the full path, so two sibling
checkouts that differ only in their final segment stay separate groups.
`runCount` is the exact number of live runs sharing the directory. `runIds` is
a **bounded sample** of at most three runs, not a complete list; read
`runCount` for the real total. At most eight groups are emitted, while
`sharedCwdGroupTotal` reports the exact total. Only the sampled runs carry a
group id; rows outside the sample or in omitted groups carry none. The
selection is deterministic: groups are ordered by descending `runCount` and
then by directory, so the cap keeps the most contended directories, and each
sample is ordered by run id. Identical live state yields identical ids,
samples, and reported directories regardless of the order the runs started or
were listed in. The
human-readable view emits each reported path once in a matching
`shared working directories` section; sampled rows carry only
`[shared cwd group N]`.

The group, sample, and path caps bound this advisory across the complete
response. Earlier shapes repeated the directory and peers on every row, which
reached roughly 7.5K tokens for 20 sharing children and roughly 33K tokens for
the default 50-child swarm group.

The field is **advisory only** — it never blocks or refuses a spawn. Two
agents editing one checkout can overwrite each other's work, so treat it as
a prompt to re-check before writing, or to give one of the runs its own
directory.

It is reported only when a caller passed an explicit `cwd`
([tool parameters](/tools/subagents#tool-parameters)) to `sessions_spawn`.
Runs that inherited the target agent workspace share it by
design — the default for `collect` swarms — and are never flagged. Ended runs
are excluded: the advisory covers concurrent writers, so a settled run leaves
the directory to the survivor.

Both spawn runtimes are covered: native children and `runtime: "acp"` children
persist an explicit `cwd` through the same contract, so a native run and an ACP
run in one directory are reported as peers of each other.
An ACP run is grouped by the effective working directory its runtime reported,
which can differ from the `cwd` that was requested.

A helper started by a sender-restricted requester is always placed in the
requester's root. It counts as a live run of that directory, but a group made up
only of such helpers is not reported: none of them could have been placed
elsewhere.

Directories are matched by their canonical on-disk identity, so two runs still
group together when one was spawned through a symlink to the other's path, or
through a different letter case on a case-insensitive volume. `path` reports
that canonical directory rather than whichever alias was named first. If a
directory can no longer be resolved — deleted or unreadable while the run is
still live — its rows fall back to lexical comparison, which can only split a
group; the advisory under-reports in that case rather than inventing a
collision.

Messages and control have distinct effects. `sessions_send` with
`mode: "steer"` injects guidance into an active supported run and rejects an
idle target. `mode: "followup"` starts or queues another turn without steering.
`mode: "notify"` only queues context for the target's next turn, returning
`status: "queued"`, `durability: "process"`, and `runStarted: false`; it neither
wakes the target nor proves the message was read. This uses the existing
bounded system-event queue: notifications do not survive a Gateway restart,
and older queued events can be evicted when the queue fills. Exact-incarnation
access grants cannot enqueue notifications beyond their lifetime. Omitting
`mode` preserves automatic routing. Its
`targetDisposition` describes admission, while its `delivery.status` describes
the later reply delivery. Neither proves completion. At the Gateway,
`chat.send` with `queueMode: "steer"` gives guidance at the supported runtime
boundary; `queueMode: "interrupt"` replaces active execution. The deprecated
`sessions.steer` RPC retains its documented interrupt behavior. An operator's
`sessions.send` to a paused native child resumes its existing task and original
completion audience. Use cancellation when the task itself should stop.
