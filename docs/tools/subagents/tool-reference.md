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

Starts a sub-agent run on the spawning session's sub-agent queue, with
[per-session concurrency](/tools/subagents/operations#concurrency). Ordinary one-shot runs
return through completion delivery to the requester; collectors, quiet runs, and
direct thread replies use the
[completion paths](/tools/subagents/slash-command#spawn-behavior).

Pass optional `user` (an admitted participant's verified `requester_profile.id`)
to run a new child under that person's authority. Omit it to keep the original
requester. The child does not inherit the parent's participant roster. Selecting
a person does not establish that they requested or approved the work.

The built-in `coding` and `messaging` profiles include `sessions_spawn`,
`sessions_yield`, and `subagents`; `minimal` does not; `full` allows every tool.
On a narrower custom profile, add them with `tools.alsoAllow`. Channel/group,
provider, sandbox, and per-agent policies can still remove them. Run `/tools` in
the same session to see the effective list.

Senders restricted by a channel, group, or per-sender tool policy may start only
hidden helpers of the same agent: `visible: true` and another `agentId` are
refused, including for ACP. Hidden helpers inherit the restricted tools,
workspace, and session root, and cannot select another `cwd`, project, or managed
worktree. ACP refuses a spawn when it cannot enforce those restrictions; use
`runtime: "subagent"` instead. Global, agent, and profile tool policies alone do
not impose this rule.

**Defaults:**

- **Model:** same-agent native sub-agents inherit the caller's active model, including session and one-shot overrides, unless you set `agents.defaults.subagents.model` (or per-agent `agents.entries.*.subagents.model`). The inherited model ID is preserved exactly, even when it contains a provider prefix. Cross-agent spawns use the target agent's configured model. ACP runtime spawns use the same configured subagent model when present; otherwise the ACP harness keeps its own default. An explicit `sessions_spawn.model` still wins.
- **Account:** native children do not inherit the caller's selected account (a `/model ...@profile` pin or personal account), including with `context="fork"`. An `@<profile>` suffix on the resolved child model (explicit, configured subagent model, or cross-agent primary) pins a shared auth profile; without one, the child uses its target agent's [auth order](/tools/subagents/nesting#authentication). Personal accounts cannot be selected this way, and `visible: true` creation rejects them. Pin fallback follows the [pin rules](/concepts/multi-user#pin-and-default-rules). ACP runtime spawns reject an `@<profile>` suffix on an explicit `sessions_spawn.model`.
- **Thinking:** native sub-agents inherit the caller's explicitly selected thinking level, including one-shot overrides, unless you set `agents.defaults.subagents.thinking` (or per-agent `agents.entries.*.subagents.thinking`). Otherwise they use their model default. ACP runtime spawns also apply the target agent's `thinkingDefault`, then `agents.entries.*.models["provider/model"].params.thinking` or `agents.defaults.models["provider/model"].params.thinking`. An explicit `sessions_spawn.thinking` still wins.
- **Fast mode:** with swarm enabled, an explicit `sessions_spawn.fastMode` (`true`, `false`, `"auto"`, or `"ultrafast"`) applies to hidden and visible native children from their first turn. When omitted, hidden children inherit the requester's setting only if the resolved provider and model match, including through aliases. A different child model uses its own defaults.
- **Run timeout:** pass `runTimeoutSeconds` to set a timeout for a specific native, ACP, or visible sub-agent run. When omitted, OpenClaw uses `agents.defaults.subagents.runTimeoutSeconds` if configured; otherwise it falls back to `0` (no timeout). An explicit `0` disables the timeout for that run.
- **Process lifetime:** a detached OpenClaw sub-agent has its own run lifecycle. A background task created inside an external CLI backend is different: it shares the parent CLI subprocess and stops if that parent reaches `agents.defaults.timeoutSeconds`.
- **Task delivery:** native sub-agents receive their task in a user message after any forked history; inherited conversation is background context. Hidden sub-agents also receive child and requester session identities (omitted for `blind` children), their label, and the requester channel.
- **Parent provenance:** visible children receive a verified parent marker on their opening task and on `sessions_send` follow-ups from their spawning parent. Parent messages remain agent-authored: they grant no extra tool permissions and do not override your instructions.
- **Audience:** when Draft sessions are enabled, a child spawned from a Draft session (hidden, visible, or ACP) starts as Draft. `visible: true` controls navigation and persistence, not sharing. Publishing the parent later does not change the child's audience.
- **Disabled Draft creation:** spawning a new child from a Draft is refused while Draft creation is disabled. Continue in the existing Draft or ask an administrator to enable Draft creation.

Guests with `operator.sessions.write` can launch hidden native children for their
own sandboxed work and receive private parent completions. The child keeps the
initiating person's authority and model restrictions. See [Operator scopes](/gateway/operator-scopes#scope-levels).

Continuations after descendant completion or a `sessions_send` follow-up keep
the child's recorded run timeout, including `0`. A replaced session uses the
ordinary agent timeout. Completion, give-up, and pause wakes use the requester's
own timeout: its sub-agent budget if registered, otherwise
`agents.defaults.timeoutSeconds` (default: 48 hours).

Accepted spawns report:

| Field                 | Meaning                                                                                                                                                        |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `context`             | Actual initialized context. A fork that exceeds the parent-context size cap starts `isolated` with a note.                                                     |
| `resolvedModel`       | Applied model ref.                                                                                                                                             |
| `resolvedProvider`    | Provider prefix, when the ref has one.                                                                                                                         |
| `resolvedRuntime`     | Child runtime, for example `openclaw` or `claude-cli` (native and visible spawns).                                                                             |
| `resolvedAuth`        | Credential kind: `api-key`, `oauth`, `token`, `native` (a CLI runtime's own login), `unavailable`, or `unknown` (also before the Gateway has prepared models). |
| `resolvedAuthProfile` | Auth profile that supplies the credential (`personal account` for personal accounts).                                                                          |

These describe the primary model at spawn time; the run can still use a
configured fallback. `native` does not show whether a Claude CLI login is an API
key or a subscription. Cloud-placed visible sessions omit the auth fields.

### Cloud placement

`placement` is optional. Omit it to default to local execution, or select local
execution explicitly with `{ "kind": "local" }`. Both forms support native
subagents (including hidden review and test workers), visible sessions, and ACP
runs under their existing runtime and visibility rules. Local placement does not
accept cloud selectors. An existing local worktree needs only `cwd`, not
`worktree: true`, when the session's filesystem policy permits that location.
Changing a hidden child's `cwd` does not widen its recorded session root. For
example:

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

For cloud execution, use `visible: true`, `worktree: true`, and a configured
profile. Invalid placement, mixed local/cloud selectors, and failed cloud
placement never fall back to local execution.

Discover profiles with `sessions({ action: "cloud_profiles" })`. It returns at most 32 summaries; pass `nextOffset` as `offset` for the next page. `sessions({ action: "cloud_profiles", profileId: "build" })` returns that profile's operating systems, availability, defaults, and per-OS machine classes.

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

Cloud placement requires a live hosted Gateway session. The spawn returns after placement, with the resolved placement and the child session and run identifiers; the task may still be running.

To run the child on a GitHub repository, add `projectGitUrl` (and optionally `worktreeBaseRef` for a branch, tag, or commit). The remote worker checks the repository out after dispatch; `worktreeName` is unavailable.

An error with `childSessionKey` means the child was kept for inspection. `initialTaskStatus: "not-sent"` means the task was not submitted; `"unknown"` means submission was not confirmed. Inspect the child before retrying, and do not repeat the spawn only because provisioning or the first reply timed out.

To run the child on one paired device instead, pass that device's node ID (the `nodeId` the `nodes` tool reports):

```json
{
  "task": "Run the macOS UI tests and report failures",
  "visible": true,
  "worktree": true,
  "placement": { "kind": "device", "deviceId": "<paired-device-id>" }
}
```

The device must be paired, connected, and support the child's runtime and execution mode. Otherwise the spawn returns an error naming the device and reason, keeps the child with `initialTaskStatus: "not-sent"`, and runs nothing elsewhere. See [Placement and machine selection](/gateway/cloud-workers/placement-and-machine-selection).

Only Gateway-side visible spawns can select a cloud profile or device. Spawns from inside a cloud worker inherit the parent's profile and cannot pick another profile, OS, or size.

### Delegation prompt mode

`agents.defaults.subagents.delegationMode` controls prompt guidance only; it does not change tool policy or enforce delegation. With no explicit setting, OpenClaw uses `prefer` in each agent's main session and `suggest` in every other session.

- `suggest`: keep the standard prompt nudge: work directly, and use sub-agents only when asked, for independent parallel work, or when the agent lacks the tool.
- `prefer`: add a **Delegation** section that tells the agent to stay responsive, delegate through `sessions_spawn` when asked, for independent parallel work, or when it lacks the tool, and otherwise run its own builds and tests, collecting long ones in the parent.

An explicit default or per-agent setting always wins, including `suggest` in a main session and `prefer` elsewhere. Per-agent overrides use `agents.entries.*.subagents.delegationMode`.

In either mode, the parent checks delegated results itself. Use `visible: true` only when the user requests a separate session or needs to revisit and steer the work; a PR, report, long runtime, or isolated worktree alone does not justify one.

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
  Optional short task title shown in session transcripts, and in the sidebar for visible sessions. Name the work, not the agent. Progress cards shorten it to 120 UTF-16 code units.
</ParamField>
<ParamField path="agentId" type="string">
  Spawn under another configured agent id when allowed by `subagents.allowAgents`.
</ParamField>
<ParamField path="cwd" type="string">
  Optional working directory for the child run. Bootstrap files still load from the target agent workspace; `cwd` changes where runtime tools and CLI harnesses work, and file tools resolve paths against it. An explicit permission mode keeps the recorded session root. On the host, file tools also accept registered linked worktrees of the bound repository. Codex-native edits require a worktree as the turn cwd, including through `worktree: true`. For visible sessions, paths outside configured agent workspaces require `operator.admin`. With `worktree: true` and no `cwd`, `projectId`, or `projectGitUrl`, the child inherits the same-agent parent's managed repository or registered project; otherwise it uses the target agent workspace. For manually created worktrees outside the agent workspace, pass the repository as `cwd` at each spawn level. A path in `task` or an `exec` `workdir` does not bind file tools. A recorded-root rejection needs an operator-authorized session whose root includes the target.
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
  Select the child's OpenAI [cyber Access](/providers/openai/models#chat-access-control): `daybreak_blue` is Blue and `daybreak_red` is Red. When omitted, a same-agent child on the requester's model keeps the requester's Access; other children start at their model default. It is checked against the child's account and model before every request, so an unavailable program fails the run instead of downgrading. Native sub-agents only; rejected with `runtime: "acp"`. Code-mode `agents.run(prompt, { cyberAccessProgram })` and plugin `runtime.subagent.native.spawn({ ..., cyberAccessProgram })` accept the same value.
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
  `"delete"` archives the session right after announce and snapshots then removes its managed worktree. `"keep"` retains both under normal idle and archive cleanup. The Control UI **Tasks** inspector can preview the transcript under the [post-cleanup access rules](/tools/subagents/announce#announce).
</ParamField>
<ParamField path="expectsCompletionMessage" type="boolean" default="true">
  Set `false` for fire-and-forget children: no announce or steer turn reaches the requester, but child cleanup still runs. Inspect them with `subagents` or `sessions_history`. `collect: true` always uses `false`.
</ParamField>
<ParamField path="completionTarget" type='"parent"'>
  Return the result in a private requester turn with no automatic channel delivery. A yielded parent resumes and answers under normal reply rules. Hidden native `mode: "run"` children only; unavailable with ACP, `collect`, `visible`, `thread`, session mode, or `expectsCompletionMessage: false`. See [Private parent completion](/tools/subagents/announce#private-parent-completion).
</ParamField>
<ParamField path="sandbox" type='"inherit" | "require"' default="inherit">
  `require` rejects the spawn unless the target child runtime is sandboxed.
</ParamField>
<ParamField path="context" type='"isolated" | "fork"'>
  `fork` branches the requester's current transcript, including the in-progress turn and completed tool results, into the child. Native sub-agents only, same agent as the requester. Non-thread spawns default to `isolated`; thread-bound spawns follow `threadBindings.defaultSpawnContext` (default `fork`).
  Codex-backed forked children receive completed tool output without secret masking, with historical tool inputs summarized.
</ParamField>
<ParamField path="blind" type="boolean" default="false">
  Blind trial: the child's prompt omits its model identity, the default model, its agent and session identities, and the agent workspace path, which appears as `<workspace>`. Model selection, tools, working directory, and receipts are unchanged, and the requester still sees the real model. Hidden `runtime: "subagent"` children with `context: "isolated"` only; later turns and hidden native descendants stay blind. See [Blind native children](/plugins/sdk-runtime/background-work#blind-native-children).
</ParamField>
<ParamField path="visible" type="boolean" default="false">
  Create a persistent dashboard session only when the user requests a separate session or needs to return to and steer the work independently. Omit this flag or use `false` for internal QA, research, coding, review, and test workers supporting the parent task. Visible spawns support only `runtime: "subagent"` and always keep the created session.
</ParamField>
<ParamField path="placement" type="object">
  Omit for local execution, or pass `{ kind: "local" }`. For a cloud profile, use `{ kind: "profile", profileId, os?, machineClass? }`; omitted selectors use the profile defaults. For a paired device, use `{ kind: "device", deviceId }`. Both need `visible: true` and `worktree: true`. Failed cloud starts never fall back to local execution. See [Cloud placement](#cloud-placement).
</ParamField>
<ParamField path="group" type="string">
  Optional custom sidebar group for a visible session; a new name creates the group. Omitted, empty, and whitespace-only values mean ungrouped and are also accepted for hidden or ACP runs. A nonempty group requires `visible: true`.
</ParamField>
<ParamField path="worktree" type="boolean" default="false">
  Provision a managed git worktree for a hidden or visible native sub-agent. The spawn returns before checkout finishes. The first turn waits for the workspace. Both modes skip [repository setup](/concepts/managed-worktrees#run-repository-setup). ACP does not support this option.
</ParamField>
A cloud-profile child of a same-agent repository-only parent gets its own copy of
the parent's repository, ref, HEAD, and working files (not the staging index).
Omit `worktreeName` and `worktreeBaseRef` in that case.

<ParamField path="worktreeName" type="string">
  Optional managed-worktree name matching `[a-z0-9][a-z0-9-]{0,63}`. Pass a slug, not a branch name; OpenClaw adds the `openclaw/` branch prefix. Used with `worktree: true` and `runtime: "subagent"`.
</ParamField>
<ParamField path="worktreeBaseRef" type="string">
  Optional git base ref for the managed worktree. Defaults to the default branch from `origin`, or the primary checkout's `HEAD` when there is no `origin`. An unreachable `origin` never falls back to `HEAD`. Used with `worktree: true` and `runtime: "subagent"`.
</ParamField>

<Warning>
`sessions_spawn` does **not** accept channel-delivery params (`target`,
`channel`, `to`, `threadId`, `replyTo`, `transport`). Native sub-agents report
their latest assistant turn back to the requester; external delivery stays with
the parent/requester agent.
</Warning>

### Host-managed multimodal attachments

`image_generate` can return an `attachmentRef` for a generated image. Pass
the complete reference (`id`, `name`, `mimeType`, `sizeBytes`, and lowercase
`sha256`) in the `attachmentRefs` array of `sessions_spawn` from the same
session within 15 minutes. References are held in memory and expire on
restart. A staged-media alias alone is not a complete reference.

The Gateway resolves the image without putting its bytes in the tool call.
The completion text may still include
the generated media path, as it does for existing generated-media results; that
path is not an authorization handle and is not used by `sessions_spawn`.

References are rejected when they are stale, unauthorized, non-image, larger
than the configured attachment limit, or when the resolved bytes do not match
the declared size, MIME metadata, or digest. Existing inline `attachments`
remain supported and use the same limits and staging path. Resolved references
are staged as private child attachments and are forwarded as native ACP image
attachments when the ACP runtime is selected.

```json
{
  "task": "Inspect the image and summarize the visible damage",
  "attachmentRefs": [
    {
      "id": "tool-image-7f3d",
      "name": "match-photo.jpg",
      "mimeType": "image/jpeg",
      "sizeBytes": 183421,
      "sha256": "<64-character sha256>"
    }
  ]
}
```

**Visible sessions.** With `visible: true`, `group`, `model`, `thinking`, `cwd`, `projectId`, `projectGitUrl`, and a same-agent `context: "fork"` are supported. Keep internal QA, coding, review, and test lanes as hidden subagents even when they produce a PR or need a worktree; hidden workers can use `worktree: true` too. `group` places the session in that sidebar group; blank leaves it ungrouped. A sandboxed target restricts `cwd` to its workspace, and non-admin callers may use `cwd` only inside a configured agent workspace. For another repository, omit `cwd` and pass exactly one of `projectId` or `projectGitUrl`, plus `worktree: true` for a separate worktree. Project selection does not bypass the sandbox or grant permission to run worktree setup scripts. Thread binding, `mode: "session"`, `lightContext`, and attachment staging are unavailable; the default `mode: "run"`, empty `attachments`, and an empty `attachAs.mountPath` are accepted. Do not replace a rejected visible spawn with the synchronous `openclaw agent` CLI (default deadline 600 seconds).

The child inherits the requester's effective tool-policy ceiling, except for an operator-configured [target delegation grant](/tools/subagents/tool-policy#delegate-tools-to-a-coding-agent). Session listing and addressing follow `tools.sessions.visibility`:

| Value   | Scope                                                                                                             |
| ------- | ----------------------------------------------------------------------------------------------------------------- |
| `all`   | Default. Sessions across agents on the Gateway, for unsandboxed callers.                                          |
| `agent` | Same agent only.                                                                                                  |
| `tree`  | Current session plus spawned children, including cross-agent owned children. Main keeps its same-agent exception. |
| `self`  | Current session only.                                                                                             |

Cross-agent access is on by default and governed by `tools.agentToAgent`: use `allow` to restrict agent pairs or `enabled: false` to block it (requester-owned children stay reachable under `tree` or `all`). Sandbox spawned-only limits still apply. See [Session tools](/concepts/session-tool#visibility) and [Managed worktrees](/concepts/managed-worktrees).

Hidden native children accept `projectId`, `worktree: true`, `worktreeName`, and `worktreeBaseRef`, including with `completionTarget: "parent"`, and keep normal completion routing and `cleanup`.

If a call fails with `Parameters require visible=true`, omit the named `group` or `projectGitUrl` to stay hidden. The error includes the corrected visible call; use it only when a separate persistent session is intended. ACP cannot use managed-worktree parameters.

The accepted visible spawn returns `childSessionKey`, `runId`, a Control UI `sessionUrl` (omitted when the Control UI is disabled), and an `owner` record. The owner is the active human requester when they own the parent session, otherwise the requesting agent. When acknowledging in a channel, put the session URL on the first line and `Owner: <label>` on the second. See [Multi-user mode](/concepts/multi-user#agent-spawned-sessions).

### Task names and targeting

`taskName` is a model-facing handle for orchestration, not a session key.
Use it for stable child names such as `review_subagents`,
`linux_validation`, or `docs_update` when a coordinator may need to inspect
that child later.

Targets accept exact `taskName` matches and unambiguous prefixes among active
and recent children (the same window as numbered `/subagents` targets). If two
share a `taskName`, use the list index, session key, or run id instead.

The reserved targets `last` and `all` are not valid `taskName` values
because they already have control meanings.

## Tool: `sessions_yield`

Ends the current model turn and waits for announced child completions to arrive
as the next message. Use it when the requester needs results from announcing
children before answering. It does not collect Swarm results: collectors use
`agents_wait`, or an awaited `agents.run()` in Code Mode.

`sessions_yield` also waits for wake-armed background commands the current run
started (the exec result says so). The first exit resumes the run, bounded by
the command's `timeoutSeconds`. Hidden subagents and isolated cron runs wait for
commands this way. A background `exec` command that is not wake-armed cannot
wake a yielded sub-agent: collect it with `process` before yielding. Yield is
rejected while that process runs or its result is uncollected.

In automation turns, including cron jobs, `sessions_yield` returns
`status: "yielded"` and ends the turn. The scheduler delivers child output under
the job's delivery policy, even with `waitFor: "message"`. If the job still
needs child results, spawn with `collect: true` and call `agents_wait` in the
same turn.

Do not replace `sessions_yield` with polling loops over `subagents`,
`sessions_list`, `sessions_history`, shell `sleep`, or process polling. If the
effective tool list lacks `sessions_yield`, do not invent a polling loop either.
On native Codex harness turns, `wait_agent` keeps the turn active for an
intentional same-turn wait; use `sessions_yield` when the child's result should
resume the parent in a later turn.

With Astra async tools, a yield waits until the model has received results of
earlier async calls in the same response; it yields again only if work still
remains.

Use the optional `message` field for private context for the resumed turn; it is
not sent to another session (use `sessions_send` for that). An interactive yield
with an `acknowledgment` sends that text as a waiting reply. When a user message
was steered into the running turn and has no reply yet:

- The first `sessions_yield` without `acknowledgment` returns
  `acknowledgment_required`. This is guidance, not an error. Reply with the
  message tool, or call `sessions_yield` again with a short `acknowledgment`.
- If the turn still ends with no reply, OpenClaw sends one generic waiting status.

Sub-agent and cron turns never get this check. Progress-card edits and
progress-only (`final: false`) sends do not count as a reply.

### Waiting for an external message

A sub-agent can set `waitFor: "message"` to wait for a continuation about
external work, such as a remote job. This does not schedule that message; an
operator or integration must send it. Root sessions, collectors, and stopped
tasks cannot use it. If the turn has pending child or runtime completions,
`waitFor: "message"` is ignored and the `yielded` result carries a `note`; omit
it when yielding for your own children.

Without a pending child or runtime completion, an awaited background command,
or `waitFor: "message"`, yield is rejected. `sessions_yield` is not a final
result: return completed work as the normal final response.

For a child with announced completion, `waitFor: "message"` wakes its requester
once per pause with a continuation-needed notice: the child's session key, run
ID, label, and `acknowledgment` text (up to 12,000 UTF-16 code units), or
"Paused awaiting continuation.". The notice is not a completion and does not
resume the child. Resume it with `sessions_send` to the child session from an
authorized caller (an ordinary continuation keeps the original task and
completion recipient; `mode: "followup"` starts a separate turn), with the
`sessions.send` Gateway method, or from a plugin with `api.runtime.subagent.run`
on the paused `sessionKey`. A plugin follow-up with its own requester or
delivery context runs as a separate sibling instead.

### Pending children from earlier turns

When a later turn calls `sessions_yield` while children from an earlier turn
are still running, it returns `status: "already_pending"` with those children
(session key, label, start time, `running`/`completing`/`paused` state, and
whether a wake is armed). End the turn normally; their completions arrive later.
Do not re-spawn, re-send, or poll. A `paused` child waits for a continuation;
send one with `sessions_send` if this session owns it.

A requester woken by part of a batch is told which siblings remain. A
non-subagent requester with nothing for the user yet may end the turn with
exactly `NO_REPLY`; each remaining result wakes it again.

With nothing to wait for, `sessions_yield` returns `status: "nothing_pending"`
(guidance, not a failure). Detached `image_generate`, `video_generate`, and
`music_generate` runs deliver their result as a later turn; on Telegram and
Discord the visible progress card is replaced by the result.

Collector results are collected explicitly, so collectors should not yield; a
collector that yields is settled at its own terminal so `agents_wait` still returns it. A yielded orchestrator,
including one spawned by cron, continues when its announced children settle and
delivers to its original requester. See
[Subagent yield handoff](https://github.com/openclaw/openclaw/blob/main/contributing/concepts/subagent-yield-handoff.md).

### Prompt context

While children are active, normal turns include an `Active Subagents` block
(session, run id, status, label, task, `taskName`), quoted as data. Later turns
include `Recently Completed Subagents`: the eight newest children that ended in
the last 30 minutes (`Recent Subagents` if a crash left a worker's state
unknown). `Child results awaiting delivery` lists up to eight undelivered
results, oldest first, each capped at 2,000 characters. Reading it does not
acknowledge delivery.

## Tool: `subagents`

Lists native subagent runs owned by the requester session tree; a child sees only
its own children. ACP, shell, media, and cron status stay with their own tools.

Use it for status, debugging, and cancellation. It has no wait action
(`action: "wait"` fails validation and names `agents_wait`). To wait in this
turn, spawn with `collect: true` and call [`agents_wait`](/tools/swarm) with the
returned `runId` values in `ids`. For announced children, use `sessions_yield`.

List entries include `runId`, child `sessionKey`, status, outcome, and delivery
status. A yielded child stays `waiting` until its continuation. A child waiting
on an external continuation also reports `pausedForMs` since it yielded (the
text shows `waiting for external continuation, paused 1d 18h`); it does not
expire the wait.

Use `action: "cancel"` with a `runId` to stop that run and its descendants. This
requires controller authority, not just read access. ACP session controls own ACP
cancellation. `killed: true` with `reason: "no_controller_record"` means local
cancellation succeeded but the worker may still finish remotely; check it before
retrying. With `cleanup: "delete"`, cancellation can remove the child session.

Messages differ from control. `sessions_send` modes:

| Mode        | Effect                                                                                                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `steer`     | Injects guidance into an active supported run; rejects an idle target.                                                                                                    |
| `followup`  | Starts or queues another turn without steering.                                                                                                                           |
| `notify`    | Queues context for the target's next turn. Returns `status: "queued"`, `durability: "process"`, `runStarted: false`. Lost on Gateway restart; old entries can be evicted. |
| _(omitted)_ | Automatic routing.                                                                                                                                                        |

`targetDisposition` describes admission and `delivery.status` describes reply
delivery; neither proves completion. At the Gateway, `chat.send` with
`queueMode: "steer"` steers and `queueMode: "interrupt"` replaces active
execution. The deprecated `sessions.steer` RPC interrupts. `sessions.send` to a
paused native child resumes its task. Use cancellation when the task should stop.
