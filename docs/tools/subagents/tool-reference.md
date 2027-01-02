---
summary: "Context modes and the sessions_spawn, sessions_yield, and subagents tool contracts"
title: "Sub-agent tool reference"
read_when:
  - You are calling sessions_spawn and need its parameters
  - You need to choose between isolated and forked child context
  - You are waiting for child results with sessions_yield
---

## Context modes

| Mode       | When to use it                                                                                   | Behavior                                                                                |
| ---------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `isolated` | Fresh research, independent implementation, or anything you can brief in the task text           | Creates a clean child transcript. Default for non-thread spawns; keeps token use lower. |
| `fork`     | Work that depends on the current conversation, prior tool results, or instructions already in it | Branches the requester transcript into the child session before the child starts.       |

Thread-bound spawns follow `threadBindings.defaultSpawnContext`, which defaults
to `fork`. Pass `context: "isolated"` when the child must start clean. Use `fork`
sparingly; it does not replace a clear task prompt.

With `context: "fork"`, a child of a compacted or reset conversation usually starts
from the latest summary or reset and the messages kept with it. Earlier messages
stay in the requester session. Some children still get the whole conversation, for
example with `visible: true`; see [forks](/reference/session-management-compaction/schema#forks).

<a id="tool-sessions-spawn" />

## Tool: `sessions_spawn`

Starts a sub-agent run, subject to the
[concurrency limits](/tools/subagents/operations#concurrency). See
[how results come back](/tools/subagents/slash-command#spawn-behavior).

The built-in `coding` and `messaging` profiles include `sessions_spawn`,
`sessions_yield`, and `subagents`; `minimal` does not; `full` allows every tool.
On a narrower custom profile, add them with `tools.alsoAllow`. Channel/group,
provider, sandbox, and per-agent policies can still remove them. Run `/tools` in
the same session to see the effective list.

Senders restricted by a channel, group, or per-sender tool policy may start only
hidden helpers of the same agent, with the same restricted tools and workspace.
`visible: true`, another `agentId`, and another `cwd`, project, or managed worktree
are refused. If ACP refuses such a spawn, use `runtime: "subagent"`.

Guests with `operator.sessions.write` can launch hidden native children for their
own sandboxed work, under their own permissions and model restrictions. See [Operator scopes](/gateway/operator-scopes#scope-levels).

**Defaults.** An explicit `sessions_spawn` value wins over each default.

| Setting     | Native sub-agents                                                                                                                                                                          | ACP spawns                                                                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model       | `agents.entries.*.subagents.model` or `agents.defaults.subagents.model`, else the caller's active model (same agent, ID kept exactly) or the target agent's configured model (cross-agent) | The same configured sub-agent model when present, else the ACP harness default                                                                                            |
| Thinking    | Hidden children use [spawn precedence](/gateway/config-agents/entries-and-multi-agent#sub-agents-and-other-agents). For `visible: true`, set `thinking` explicitly.                        | Also the target agent's `thinkingDefault`, then `agents.entries.*.models["provider/model"].params.thinking` or `agents.defaults.models["provider/model"].params.thinking` |
| Run timeout | `agents.defaults.subagents.runTimeoutSeconds`, else `0` (no timeout)                                                                                                                       | Same, but `0` uses `agents.defaults.timeoutSeconds` for ACP turns.                                                                                                        |

- **Account:** native children do not inherit the caller's selected account (a `/model ...@profile` pin or personal account), including with `context="fork"`. An `@<profile>` suffix on the resolved child model pins a shared auth profile; without one, the child uses its target agent's [auth order](/tools/subagents/nesting#authentication). Personal accounts cannot be selected this way, and `visible: true` creation rejects them. Pin fallback follows the [pin rules](/concepts/multi-user#pin-and-default-rules). ACP spawns reject an `@<profile>` suffix on `model`.
- **Fast mode:** with swarm enabled, `sessions_spawn.fastMode` (`true`, `false`, `"auto"`, or `"ultrafast"`) applies to native children from their first turn. When omitted, hidden children inherit the requester's setting only if the resolved provider and model match.
- **Drafts:** a child spawned from a Draft session starts as Draft, and publishing the parent later does not change the child. `visible: true` controls navigation and persistence, not sharing. While Draft creation is disabled, spawning from a Draft is refused; continue in the existing Draft or ask an administrator to enable it.

Accepted spawns report:

| Field                 | Meaning                                                                                                                                                        |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `context`             | Actual initialized context. A fork that exceeds the parent-context size cap starts `isolated` with a note.                                                     |
| `resolvedModel`       | Applied model ref.                                                                                                                                             |
| `resolvedProvider`    | Provider prefix, when the ref has one.                                                                                                                         |
| `resolvedRuntime`     | Child runtime, for example `openclaw` or `claude-cli` (native and visible spawns).                                                                             |
| `resolvedAuth`        | Credential kind: `api-key`, `oauth`, `token`, `native` (a CLI runtime's own login), `unavailable`, or `unknown` (also before the Gateway has prepared models). |
| `resolvedAuthProfile` | Auth profile that supplies the credential (`personal account` for personal accounts).                                                                          |

The run can still use a configured fallback model. Cloud-placed visible sessions omit the auth fields.

### Cloud placement

Omit `placement`, or pass `{ "kind": "local" }`, to run locally. An existing local
worktree needs only `cwd`, not `worktree: true`, when the session's filesystem
policy permits that location.

Cloud and device placement need `visible: true` and `worktree: true`. Invalid
placement, mixed local/cloud selectors, and failed cloud placement never fall back
to local execution.

Discover cloud profiles with `sessions({ action: "cloud_profiles" })`. It returns at
most 32 summaries; pass `nextOffset` as `offset` for the next page. Add
`profileId: "build"` for that profile's operating systems, availability, defaults,
and per-OS machine classes. Then start the child:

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

To use one paired device instead, pass
`"placement": { "kind": "device", "deviceId": "<paired-device-id>" }` with the
`nodeId` the `nodes` tool reports. The device must be paired, connected, and support
the child's runtime and execution mode. Otherwise the spawn returns an error naming
the device and reason, and runs nothing elsewhere. See
[Placement and machine selection](/gateway/cloud-workers/placement-and-machine-selection).

To run on a GitHub repository, add `projectGitUrl` and optionally `worktreeBaseRef`
(branch, tag, or commit). The remote worker checks it out after dispatch;
`worktreeName` is unavailable. A cloud-profile child of a same-agent
repository-only parent gets its own copy of the parent's repository, ref, HEAD, and
working files (not the staging index); omit `worktreeName` and `worktreeBaseRef`.

The spawn returns after placement; the task may still be running. An error with
`childSessionKey` means the child was kept. `initialTaskStatus: "not-sent"` means the
task was not submitted, and `"unknown"` means it may have been. Inspect the child
before you retry, even after a timeout.

Only Gateway-side visible spawns can select a cloud profile or device. Spawns from
inside a cloud worker inherit the parent's profile.

### Delegation prompt mode

`agents.defaults.subagents.delegationMode` changes prompt guidance only, not tool
policy. Override it per agent with `agents.entries.*.subagents.delegationMode`.
Without a setting, each agent's main session uses `prefer` and every other session
uses `suggest`.

- `suggest`: work directly; use sub-agents only when asked, for independent parallel work, or when the agent lacks the tool.
- `prefer`: adds a **Delegation** section that tells the agent to stay responsive and delegate through `sessions_spawn` in those same cases, and otherwise run its own builds and tests.

### Tool parameters

<ParamField path="task" type="string" required>
  The task description for the sub-agent.
</ParamField>
<ParamField path="taskName" type="string">
  Stable handle for [targeting](#task-names-and-targeting) a child later. Must match `[a-z][a-z0-9_-]{0,63}` and cannot be `last` or `all`.
</ParamField>
<ParamField path="label" type="string">
  Short task title shown in transcripts, and in the sidebar for visible sessions. Name the work, not the agent.
</ParamField>
<ParamField path="agentId" type="string">
  Spawn under another configured agent id when allowed by `subagents.allowAgents`.
</ParamField>
<ParamField path="user" type="string">
  An admitted participant's verified `requester_profile.id`. Runs a new child under that person's authority; omit it to keep the original requester. Selecting a person does not establish that they requested or approved the work.
</ParamField>
<ParamField path="cwd" type="string">
  Working directory for the child run. Runtime tools, CLI harnesses, and file tools use it; bootstrap files still load from the target agent workspace. For manually created worktrees outside the agent workspace, pass the repository as `cwd` at each spawn level. Codex-native edits require a worktree as the turn cwd, including through `worktree: true`. For visible sessions, paths outside configured agent workspaces require `operator.admin`, and a sandboxed target restricts `cwd` to its workspace.
</ParamField>
<ParamField path="projectId" type="string">
  Select a registered project. Native sub-agents only; hidden children ignore it unless `worktree: true`. Mutually exclusive with `projectGitUrl` and `cwd`. Does not grant arbitrary host-path access or bypass sandbox containment.
</ParamField>
<ParamField path="projectGitUrl" type="string">
  Select a GitHub HTTPS or `git@github.com` repository URL for a managed clone. Requires `visible: true`; mutually exclusive with `projectId` and `cwd`. Local paths, file URLs, and non-GitHub hosts are rejected. Existing Gateway GitHub credentials and sandbox checks apply. Without `operator.write`, only the URL of a registered project you can open works. With profile or device `placement`, see [Cloud placement](#cloud-placement).
</ParamField>
<ParamField path="runtime" type='"subagent" | "acp"' default="subagent">
  `acp` is only for external ACP harnesses (`claude`, `droid`, `gemini`, `opencode`, or explicitly requested Codex ACP/acpx) and for `agents.entries.*` entries whose `runtime.type` is `acp`.
</ParamField>
<ParamField path="resumeSessionId" type="string">
  ACP-only. Resumes an existing ACP harness session; ignored for native spawns.
</ParamField>
<ParamField path="streamTo" type='"parent"'>
  ACP-only. Streams ACP run output to the parent session; omit for native spawns.
</ParamField>
<ParamField path="model" type="string">
  Override the sub-agent model. Invalid values are skipped and the sub-agent runs on the default model with a warning in the tool result.
</ParamField>
<ParamField path="runTimeoutSeconds" type="integer">
  Workers see the initial limit and can return partial work. `0` disables the native timeout.
</ParamField>
<ParamField path="thinking" type="string">
  Override the thinking level, from the first turn.
</ParamField>
<ParamField path="cyberAccessProgram" type='"standard" | "daybreak_blue" | "daybreak_red"'>
  Select the child's OpenAI [cyber Access](/providers/openai/models#chat-access-control): `daybreak_blue` is Blue and `daybreak_red` is Red. When omitted, a same-agent child on the requester's model keeps the requester's Access; other children start at their model default. An unavailable program fails the run instead of downgrading. Rejected with `runtime: "acp"`. Code Mode `agents.run()` and plugin `runtime.subagent.native.spawn()` accept the same option.
</ParamField>
<ParamField path="thread" type="boolean" default="false">
  Request channel thread binding for this sub-agent session.
</ParamField>
<ParamField path="mode" type='"run" | "session"' default="run">
  Defaults to `session` when `thread: true`. `mode: "session"` requires `thread: true` and is unavailable with `visible: true`. If thread binding is unavailable for the requester channel, use `mode: "run"`.
</ParamField>
<ParamField path="cleanup" type='"delete" | "keep"' default="keep">
  `"delete"` archives the session right after announce and removes its managed worktree after taking a snapshot. `"keep"` leaves both to normal cleanup.
</ParamField>
<ParamField path="expectsCompletionMessage" type="boolean" default="true">
  Set `false` for fire-and-forget children. The requester gets no completion. Inspect them with `subagents` or `sessions_history`. `collect: true` always uses `false`.
</ParamField>
<ParamField path="completionTarget" type='"parent"'>
  Return the result in a private requester turn with no automatic channel delivery. Hidden native `mode: "run"` children only; unavailable with ACP, `collect`, `visible`, `thread`, session mode, or `expectsCompletionMessage: false`. See [Private parent completion](/tools/subagents/announce#private-parent-completion).
</ParamField>
<ParamField path="sandbox" type='"inherit" | "require"' default="inherit">
  `require` rejects the spawn unless the target child runtime is sandboxed.
</ParamField>
<ParamField path="context" type='"isolated" | "fork"'>
  See [Context modes](#context-modes). `fork` includes the in-progress turn and completed tool results. Native sub-agents only, same agent as the requester. Tool output copied to a Codex-backed fork is not masked, so secrets in it stay readable.
</ParamField>
<ParamField path="blind" type="boolean" default="false">
  Blind trial: the child's prompt omits its model identity, the default model, its agent and session identities, and the agent workspace path, which appears as `<workspace>`. The requester still sees the real model. Hidden `runtime: "subagent"` children with `context: "isolated"` only; hidden native descendants stay blind. See [Blind native children](/plugins/sdk-runtime/background-work#blind-native-children).
</ParamField>
<ParamField path="visible" type="boolean" default="false">
  For [sub-threads](#visible-sessions), set `visible: true`, use `label` for the title and omit `group` and `thread`. Home children appear at the top level. `runtime: "subagent"` only.
</ParamField>
<ParamField path="placement" type="object">
  Omit for local execution, or pass `{ kind: "local" }`, `{ kind: "profile", profileId, os?, machineClass? }`, or `{ kind: "device", deviceId }`. Omitted selectors use the profile defaults. See [Cloud placement](#cloud-placement).
</ParamField>
<ParamField path="group" type="string">
  In Custom groups, a name places the child at that group's top level. Requires `visible: true`. Blank means omitted.
</ParamField>
<ParamField path="worktree" type="boolean" default="false">
  Provision a managed git worktree for a hidden or visible native sub-agent. The spawn returns before checkout finishes; the first turn waits for the workspace. [Repository setup](/concepts/managed-worktrees#run-repository-setup) is skipped. Without `cwd`, `projectId`, or `projectGitUrl`, the child inherits the same-agent parent's managed repository or registered project, otherwise the target agent workspace.
</ParamField>
<ParamField path="worktreeName" type="string">
  Managed-worktree name matching `[a-z0-9][a-z0-9-]{0,63}`. Pass a slug, not a branch name; OpenClaw adds the `openclaw/` branch prefix. Used with `worktree: true`.
</ParamField>
<ParamField path="worktreeBaseRef" type="string">
  Git base ref for the managed worktree. Defaults to the default branch from `origin`, or the primary checkout's `HEAD` when there is no `origin`. An unreachable `origin` never falls back to `HEAD`. Used with `worktree: true`.
</ParamField>

ACP does not support managed-worktree parameters.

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

### Visible sessions

With `visible: true`, `group`, `model`, `thinking`, `cwd`, `projectId`,
`projectGitUrl`, and a same-agent `context: "fork"` are supported. Thread binding, `mode: "session"`,
`lightContext`, and attachment staging are unavailable. Do not replace a rejected
visible spawn with the synchronous `openclaw agent` CLI (default deadline 600
seconds).

The spawn returns `childSessionKey`, `runId`, a Control UI `sessionUrl` (omitted when
the Control UI is disabled), and an `owner` record. See [Multi-user mode](/concepts/multi-user#agent-spawned-sessions).

If a call fails with `Parameters require visible=true`, omit the named `group` or
`projectGitUrl` to stay hidden, or add `visible: true` if you want a separate
persistent session.

The child cannot use tools the requester lacks, except through a
[target delegation grant](/tools/subagents/tool-policy#delegate-tools-to-a-coding-agent).
Session listing and addressing follow `tools.sessions.visibility`:

| Value   | Scope                                                                                                             |
| ------- | ----------------------------------------------------------------------------------------------------------------- |
| `all`   | Default. Sessions across agents on the Gateway, for unsandboxed callers.                                          |
| `agent` | Same agent only.                                                                                                  |
| `tree`  | Current session plus spawned children, including cross-agent owned children. Main keeps its same-agent exception. |
| `self`  | Current session only.                                                                                             |

Cross-agent access is on by default and governed by `tools.agentToAgent`: use `allow`
to restrict agent pairs or `enabled: false` to block it (requester-owned children stay
reachable under `tree` or `all`). Sandbox spawned-only limits still apply. See
[Session tools](/concepts/session-tool#visibility) and
[Managed worktrees](/concepts/managed-worktrees).

### Task names and targeting

`taskName` is a model-facing handle such as `review_subagents`, `linux_validation`,
or `docs_update`, not a session key. Targets accept exact `taskName` matches and
unambiguous prefixes among active and recent children. If two share a `taskName`, use the list index, session key, or
run id.

## Tool: `sessions_yield`

Ends the current model turn and waits for announced child completions to arrive as
the next message. Use it when the requester needs those results before answering. For
Swarm collectors use `agents_wait`, or an awaited `agents.run()` in Code Mode.

Do not poll with `subagents`, `sessions_list`, `sessions_history`, shell `sleep`, or
`process` instead, even when `sessions_yield` is not in the tool list. On native Codex
harness turns, `wait_agent` keeps the turn active for an intentional same-turn wait;
use `sessions_yield` when the result should resume the parent in a later turn.

- **Background commands:** yield also waits for wake-armed background commands the current run started (the exec result says so). The first exit resumes the run, bounded by the command's `timeoutSeconds`. A command that is not wake-armed cannot wake a yielded sub-agent: collect it with `process` first. Yield is rejected while that process runs or its result is uncollected.
- **Automation turns,** including cron jobs: yield ends the turn, and child output is delivered under the job's delivery policy. If the job itself needs the results, spawn with `collect: true` and call `agents_wait` in the same turn.
- **Nothing to wait for:** yield returns `status: "nothing_pending"` (guidance, not a failure). Detached `image_generate`, `video_generate`, and `music_generate` runs deliver their result as a later turn.

`sessions_yield` is not a final result: return completed work as the normal final
response.

`message` is optional private context for the resumed turn; it is not sent to another
session. `acknowledgment` sends its text as a waiting reply. If a person steered the
turn and has no reply yet, yield can return `acknowledgment_required`. Reply with the
message tool, or yield again with a short `acknowledgment`.

### Waiting for an external message

A sub-agent can set `waitFor: "message"` to wait for a continuation about external
work, such as a remote job. An operator or integration must send it. Root sessions,
collectors, and stopped tasks cannot use it. Pending child completions override it.

While background commands run, a sub-agent can put a question for its requester in
`acknowledgment`. The answer or next command exit resumes it. An unread question comes
with the final result. Scheduled runs and sub-agents cannot receive questions.

The requester gets one notice per pause with the child's session key, run ID, label,
and `acknowledgment`. Resume it with:

- `sessions_send` to the child session. An ordinary message continues the original task; `mode: "followup"` starts a separate turn.
- The `sessions.send` Gateway method.
- `api.runtime.subagent.run` on the paused `sessionKey` from a plugin.

### Pending children from earlier turns

For earlier children, `status: "already_pending"` lists each child's state and whether
a wake is registered. End the turn normally without re-spawning or polling. A wake
does not confirm a parent turn; a result may be [saved to history](/tools/subagents/announce)
instead. A paused child waits for a continuation from its owner. A non-subagent
requester with nothing to report may end the turn with exactly `NO_REPLY`.

## Tool: `subagents`

Lists native subagent runs owned by the requester session tree; a child sees only its
own children. ACP, shell, media, and cron status stay with their own tools. Use it for
status, debugging, and cancellation. It has no wait action. To wait in this turn, spawn with `collect: true` and call
[`agents_wait`](/tools/swarm) with the returned `runId` values in `ids`.

List entries include `runId`, child `sessionKey`, status, outcome, and delivery status.
A settled [private parent completion](/tools/subagents/announce#private-parent-completion)
reports `consumed_privately` or `delivered`; the linked section explains the difference.
A yielded child stays `waiting` until its continuation. A child waiting on an external
message also reports `pausedForMs`.

`action: "cancel"` with a `runId` stops that run and its descendants. It requires
permission to control the run, not just read access. `killed: true` with
`reason: "no_controller_record"` means local cancellation succeeded but the worker may
still finish remotely; check it before retrying. With `cleanup: "delete"`, cancellation
can remove the child session.

To message a child instead, use `sessions_send`:

| Mode        | Effect                                                                                                                                        |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `steer`     | Injects guidance into an active supported run; rejects an idle target.                                                                        |
| `followup`  | Starts or queues another turn without steering.                                                                                               |
| `notify`    | Queues context for the target's next turn. Returns `status: "queued"`, `durability: "process"`, `runStarted: false`. Lost on Gateway restart. |
| _(omitted)_ | Automatic routing.                                                                                                                            |

Neither `targetDisposition` nor `delivery.status` proves that the work is complete. At the Gateway, `chat.send` with `queueMode: "steer"` steers
and `queueMode: "interrupt"` replaces active execution. The deprecated `sessions.steer`
RPC interrupts. `sessions.send` to a paused native child resumes its task.
