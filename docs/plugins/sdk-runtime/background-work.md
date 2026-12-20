---
doc-schema-version: 1
summary: "Hook agent turns and subagent runs"
read_when:
  - You are dispatching an agent turn for untrusted external content
  - You are launching or waiting on a background subagent run
title: "Plugin runtime background work"
sidebarTitle: "Background work"
---

Start agent work in the background: hook-dispatched turns for external content and subagent runs. Part of the [Plugin runtime helpers](/plugins/sdk-runtime) reference.

## Requester-bound native children

Use optional `api.runtime.subagent.native` inside an eligible `reply_dispatch` handler when a plugin controller needs the same native children as `sessions_spawn`, rather than a separate agent turn. The Gateway supplies the actual current request; plugins cannot choose a parent session, requester, credentials, or permission scope.

`spawn` returns the accepted child IDs. Reusing a nonempty `requestId` within the same plugin and parent turn replays the same request; reusing it with different arguments fails. Tool hooks still run, but a hook that changes the runtime, run mode, collector completion, or replay identity is rejected before the child starts.

`collect({ ids, timeoutSeconds: 0 })` reads current status. A bounded wait returns when a result is available or the timeout expires. `collect({ ids, awaitResults: true })` waits for all requested results; add `timeoutSeconds` to bound it. Pending IDs are not failures. Completion states are `done`, `failed`, `killed`, or `timeout`, with result, structured output, and error fields when available. `result` is the child's complete final answer up to 100 KB, not the 4,096-character lifecycle preview; `resultTruncated: true` marks a result that exceeded that limit or is no longer fully available. Native children accept no follow-up input; spawn another child to continue the work.

`model`, `thinking`, and `fastMode` override the child's settings, subject to model and requester policy. `context` selects `fork` or `isolated`; native defaults apply when omitted. This facade does not expose ACP.

```typescript
const native = api.runtime.subagent.native;
if (!native) throw new Error("Native children are unavailable in this runtime");

const child = await native.spawn({
  requestId: "review-implementation",
  task: "Review the implementation and report actionable findings.",
  context: "isolated",
  thinking: "high",
  fastMode: "auto",
});
const results = await native.collect({ ids: [child.runId], awaitResults: true });
// The claiming handler decides how to present results and completes its reply.
```

It works only on the Gateway's normal reply-dispatch path, with an existing requester session and current operator authority. The host records the turn's input before spawning. Direct embedded or CLI `before_agent_reply` hooks, direct ACP dispatch, services, timers, and detached callbacks cannot use it. Custom runtimes may omit `native`; an unsupported call fails explicitly.

The requester's tool policy must allow `sessions_spawn` and `agents_wait` for spawn, and `agents_wait` for collection. Denied tools, disabled collector support, or revoked authority never fall back to an administrator or system actor. Collection works only for the same parent session; a reset or unrelated parent cannot read a result.

A handler can use these calls only until it settles or times out. Accepted children keep running and do not send a chat reply. Await results while the handler is active, or store the accepted IDs in the plugin's own store and collect in a later eligible invocation for the same parent session. The facade is not a task engine or scheduler.

## Blind native children

Hosts advertising `native-subagent-blind-v1` in `api.runtime.capabilities` accept optional `blind: true` on `spawn`; the model-facing `sessions_spawn` tool accepts the same field. Use it for evaluation trials whose instructions must not tell the child which model runs it or where it runs.

A blind child's prompt omits:

- the current model identity line;
- the Runtime line's `model`, `default_model`, `agent`, `name`, `session`, `sessionUrl`, and `repo` fields;
- the agent workspace path, which appears as `<workspace>` everywhere it would be printed, including workspace file headings;
- the requester and child session keys in the task's session context.

Model selection, tools, file containment, `selection` receipts, and the parent's session list still use and report the real model. The setting is stored on the child session, so its later turns and its own native children stay blind.

`blind` requires `context: "isolated"`; `context: "fork"` is refused, including for children of a blind child. `sessions_spawn` also refuses it with `runtime: "acp"` or `visible: true`. A tool hook cannot remove it.

Blinding covers prompts OpenClaw renders: the built-in runtime, CLI backends, and compaction. It does not change a CLI's own instructions or a plugin harness that writes its own. A child can still learn its model from tools such as `session_status`. Host, OS, Node, and shell facts remain, and provider-specific prompt guidance or tool schemas can hint at a model family.

```typescript
if (!api.runtime.capabilities?.includes("native-subagent-blind-v1")) {
  // Report blinding as unavailable rather than claiming a blind trial.
}
const trial = await native.spawn({
  requestId: "trial-a",
  task: "Apply the frozen rubric to the attached change.",
  model: "anthropic/claude-opus-5-5",
  context: "isolated",
  blind: true,
});
```

## Plugin-local subagent profiles

A profile adds package-owned instructions and can **only remove tools** from a
native child's inherited policy. It cannot select a model, identity, credentials,
authentication, or sandbox. Declare local profile IDs in the plugin manifest:

```json
{
  "contracts": {
    "subagentProfiles": ["reviewer"],
    "commandRuntimeCapabilities": ["subagents"]
  }
}
```

Check both the optional registration method and the capability string before
registering. Undeclared plugins receive neither.

```typescript
if (
  api.runtime.capabilities?.includes("native-subagent-profiles-v1") &&
  api.agent.registerSubagentProfile
) {
  api.agent.registerSubagentProfile({
    id: "reviewer",
    description: "Review a change without editing files",
    instructionsFile: "agents/reviewer.md",
    tools: { deny: ["group:fs", "group:runtime"] },
    outputSchema: {
      type: "object",
      properties: { findings: { type: "array", items: { type: "string" } } },
      required: ["findings"],
      additionalProperties: false,
    },
  });
}

// Inside an eligible command or reply_dispatch invocation:
const child = await native.spawn({
  requestId: "review-change",
  task: "Review the requested change.",
  profile: "reviewer",
});
```

The example denies file reads as well as writes; choose the denies your reviewer
needs. Tool names, aliases, and groups mean the same as in ordinary tool denies.
An empty deny list grants nothing: the requester's limits and host policy still
apply. A read-only reviewer should deny **every** write-capable tool it could
inherit, including plugin tools. A profile is not a sandbox for in-process
plugin code.

| Field              | Rules                                                                                                                                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`               | Required. Lowercase, letter first, then letters, digits, `_` or `-`; at most 64 characters. Scoped to the registering plugin.                             |
| `description`      | Required.                                                                                                                                                 |
| `instructionsFile` | Required. Relative to the plugin package. Rejects missing files, traversal, symlink escapes, hard links, invalid UTF-8, and files larger than 256 KiB.    |
| `tools`            | Optional. Only `{ deny: string[] }`; `allow` and other widening fields are rejected.                                                                      |
| `outputSchema`     | Optional. Enforced on collection; a spawn `outputSchema` cannot replace it and a tool hook cannot remove it. Text alone is not a valid structured result. |

The instructions file is read once at registration; reload the plugin to pick up
edits. Each child run records `subagentProfile` with `pluginId`, `id`,
`instructionsFile`, and the hex SHA-256 `instructionsSha256` of the captured
bytes. Another plugin cannot select a profile by its ID.

Profiles are available only through the plugin's native runtime, including
command-scoped native children. The model-facing `sessions_spawn` tool does not
accept `profile`, so model arguments and tool hooks cannot forge one.

## Recover plugin-owned native children

Hosts advertising the string capability `native-subagent-list-v1` support optional
`native.list({ status? })` on eligible reply-dispatch and command runtimes.
Check for the optional method before calling it.

Use it to recover children when the plugin did not store their IDs. It returns
at most 200 entries, newest first, with no pagination:
`{ runId, childSessionKey, requestId, label?, status }`. The status filter
applies before the limit, and an unknown status is rejected. A collected
completion has status `done`, `failed`, `killed`, or `timeout`; otherwise the
status is `queued`, `running`, `interrupted`, or `terminal`. `terminal` is not a
result; use `collect` for result and error data.

Only children spawned through this facade by the same plugin, requester, and
parent session are returned. Listing requires the `agents_wait` tool policy. If
the runtime config changes during the call, listing rejects with a
policy-changed error; retry from the still-active invocation.

## Command-scoped native children

A registered slash command can request the same native spawn/collect runtime
without registering a `reply_dispatch` hook. Declare
`contracts.commandRuntimeCapabilities: ["subagents"]` in the manifest, then:

```typescript
api.registerCommand({
  name: "review-pr",
  description: "Launch a native review",
  requireAuth: true,
  runtimeCapabilities: ["subagents"],
  async handler(ctx) {
    const native = ctx.runtimeContext?.subagents;
    if (!native) return { text: "Native review is unavailable for this request." };
    const child = await native.spawn({
      requestId: "review",
      task: "Review the requested change and report actionable findings.",
    });
    const results = await native.collect({ ids: [child.runId], timeoutSeconds: 30 });
    // Persist pending IDs in the plugin store and offer a resume command.
    return {
      text: results.pending.length ? "Review started; resume to collect it." : "Review complete.",
    };
  },
});
```

The host advertises `command-native-subagents-v1` in the optional
`api.runtime.capabilities` array. Probe `ctx.runtimeContext?.subagents` at
invocation time: undeclared commands, unsupported hosts, denied tools, and
non-requester command paths see `undefined`. Both `sessions_spawn` and
`agents_wait` must be allowed; a later spawn denial throws an explicit error.

Only an authorized sender's real external command with current operator
authority is eligible. Quoted text, foreign commands, internal suggestions,
services, and timers cannot obtain the capability. The host records the command
text as a user turn under `auto-reply.plugin-command`, and children inherit the
requester's tool limits.

Gateway chat and channel text commands are both eligible. On Gateway chat, an
authorized operator who is not an owner can spend child-model budget only within
their own tool limits. A channel message carries operator authority only when
its verified sender has a
[channel identity link](/concepts/user-model#channel-identity-links) to a person
whose current role grants `operator.admin`, and the sender passes the channel's
command authorization. Unlinked, unverified, or demoted senders see `undefined`
even when the channel lets them run the command. Every native call rechecks the
link and role: demoting the person, removing their role, or unlinking the
identity fails a child still waiting for a Swarm slot with a visible error, and
other work refuses at its next check. The channel command text is recorded once
as the message's input. A native slash surface that targets a different
`CommandTargetSessionKey` than the current dispatch session gets no capability.
Only `api.registerCommand` with the manifest declaration can grant runtime
capabilities.

The facade expires when the command settles. `/stop` aborts in-flight calls.
Accepted children keep running; store their IDs and collect in a later eligible
invocation for the same parent session. After a reset, old children return
`not_owner`.

Acceptance and completed collection results may include
`selection: { requested, resolved?, observed? }`. `requested` lists explicit
spawn controls (it can be empty on later collection). `resolved` comes from the
child's session controls. `observed` is present only with independent execution
evidence. These receipts do not prove that a provider honored a control.

## Requester-admitted scheduled commands

An eligible external command can request bounded, unattended command turns using
optional `ctx.runtimeContext?.scheduledTurns`. This is not a timer or a general
Gateway capability: registration, services, and retained invocation references
cannot create these schedules.

Declare both manifest contracts:

```json
{
  "contracts": {
    "commandRuntimeCapabilities": ["subagents", "scheduledTurns"],
    "sessionScheduledTurns": ["requester-command"]
  }
}
```

The scheduling command must set `requireAuth: true` and
`runtimeCapabilities: ["subagents", "scheduledTurns"]`. The target command must
belong to the same plugin, require authentication, support the current channel,
and declare `subagents`.

Feature-detect twice. Before registering the command, check that
`api.runtime.capabilities` includes `command-scheduled-turns-v1`; hosts without
it reject a command that requests `scheduledTurns`, so register a variant
without it instead. At invocation time, probe `ctx.runtimeContext?.scheduledTurns`.
An absent capability must not fall back to a system or administrator schedule.

```typescript
const schedules = ctx.runtimeContext?.scheduledTurns;
if (!schedules) return { text: "Scheduled continuation is unavailable." };
const accepted = await schedules.schedule({
  requestId: "review-resume",
  command: "review-pr", // registered command name, without a slash
  args: "resume",
  schedule: { kind: "every", everyMs: 60_000 },
  deadlineAtMs: Date.now() + 30 * 60_000,
  maxRuns: 10,
});
return {
  text:
    "Continuation scheduled: " +
    accepted.jobId +
    (accepted.survivesRestart ? "" : " (ends if the Gateway restarts)"),
};
```

| Option         | Rules                                                                                                          |
| -------------- | -------------------------------------------------------------------------------------------------------------- |
| `schedule`     | `{ kind: "at", at: "<ISO time>" }` for one occurrence, or `{ kind: "every", everyMs }` with `everyMs >= 1000`. |
| `deadlineAtMs` | Every occurrence must come before it. At most seven days after the invocation.                                 |
| `maxRuns`      | Integer from 1 to 100.                                                                                         |
| `requestId`    | Identical calls with the same ID in one invocation return the same job; changed input is refused.              |

Each launched run spends an attempt, even if authorization later fails or the
run is interrupted. Queued or deferred runs do not, and restarts never refund
attempts. A schedule is retired (disabled, with no next run) when it launches its
last allowed attempt, passes its deadline, or finds no matching plugin after a
restart. A retired schedule never runs again and stays visible for inspection.

One invocation can create at most 4 schedules, and each plugin can keep at most
8 active schedules per parent session. Schedules bound to a replaced plugin
instance or to different plugin code do not count; each retires at its next
occurrence. The requester's tool surface is stored with the schedule, up to 256
tool names; a larger surface refuses scheduling with an explicit error.

Authorized cron management can disable or remove a schedule but cannot edit or
re-arm it. A disabled schedule also refuses manual force runs.

Each run restores the original requester and rechecks operator,
provider-account, session, plugin, and tool authority. Reset, deletion,
revocation, expired budgets, and unloaded plugins stop the run. No caller can
choose a different parent or delivery route.

Schedules are bound to the exact loaded plugin instance. After an in-process
plugin reload, the next occurrence that finds a different instance is refused
without running plugin code, spends one attempt, and retires the schedule.

Accepted schedules survive a Gateway restart on hosts that advertise
`command-scheduled-turns-restart-v1` in `api.runtime.capabilities`. The result's
`survivesRestart` reports this per schedule. When it is true, do not re-enroll
after a restart. When it is false or absent, the schedule ends with the Gateway
process; re-enroll from a later eligible command. After a restart, a schedule
keeps its deadline, `maxRuns`, and spent attempts, and resumes only if the
loaded plugin has the same ID, source, root, version, and code, and still
registers the target command. If the plugin is disabled, uninstalled, or its
code changed, the schedule retires without running plugin code or spending an
attempt, and restoring the plugin later does not revive it. An occurrence that
may have started before the restart is not replayed.

The code identity of an installed or configured plugin is a digest of its
source. A bundled plugin's identity is the OpenClaw build recorded in
`dist/build-info.json`, so upgrading, downgrading, or rebuilding OpenClaw ends
bundled-plugin schedules. A Gateway run from source, or a bundled plugin loaded
from a source checkout or override directory, has no identity: its schedules
report `survivesRestart: false`.

Schedules are stored as `pluginCommand` cron jobs. A Gateway that does not
support scheduled command turns treats them as invalid jobs and never runs them
as model prompts.

Scheduled invocations can spawn and collect native children but cannot create
further schedules. Direct command `llm.complete` and `continueAgent` are
refused. Text and media output is recorded only in the original parent
transcript, with no channel announcement. Late results cannot cause effects
after the invocation closes.

## Background work namespaces

<AccordionGroup>
  <Accordion title="api.runtime.hooks">
    Dispatch isolated agent turns for untrusted external-content triggers, such
    as an email watcher. Unlike `api.runtime.subagent.run(...)`, hook dispatch
    wraps external content, runs one turn at a time per session, and reports
    completion through the Gateway. Plugin turns share the cron concurrency
    limit; when HTTP hooks are enabled, one slot is reserved for HTTP work.

    ```typescript
    const result = await api.runtime.hooks.dispatchHookAgentTurn({
      name: "IMAP inbox",
      agentId: "mail",
      sessionKey: "hook:imap:account:123:456",
      message: "Summarize the new email and identify any requested actions.",
      externalContentSource: "email",
      deliver: true,
      thinking: "low", // optional
      timeoutSeconds: 60, // optional
      idempotencyKey: "account:123:456", // optional
    });

    if (!result.ok) {
      api.logger.warn(`Hook agent turn was rejected: ${result.reason}`);
    }
    ```

    `agentId` is required, and `sessionKey` must begin with `hook:` and contain
    no whitespace or control characters. `externalContentSource` currently
    accepts only `"email"`; external-content wrapping cannot be disabled. Set
    `deliver` to `false` to record completion without announcing it. Successful
    admission returns `{ ok: true, runId }`; rejected admission returns
    `{ ok: false, reason }`.

    This capability is available only to bundled plugins and trusted official
    plugin installations. It does not require enabling or configuring the HTTP
    hooks endpoint.

  </Accordion>
  <Accordion title="api.runtime.subagent">
    Launch and manage background subagent runs.

    For a tool-free completion that needs no retained session or reply delivery,
    use `complete(...)`:

    ```typescript
    const { text } = await api.runtime.subagent.complete({
      agentId: "research", // required configured agent that owns this work
      message: "Summarize these notes.",
      extraSystemPrompt: "Return a concise summary.", // optional
      timeoutMs: 30_000, // optional; defaults to 30 seconds
      // model: "openai/gpt-5.6-luna", // optional authorized override
      // signal: abortController.signal, // optional cancellation
    });
    ```

    `agentId` and `message` are required. Without `model`, the agent's
    configured default model and credentials are used. The result is
    `{ text: string }`; there is no session to create, poll, or delete. The
    configured runtime must support tool-free isolated inference; other
    runtimes fail before inference.

    Completions use the [subagent queue](/concepts/queue#background-work) at
    background priority and share `agents.defaults.subagents.maxConcurrent`
    across plugins and workspaces; set it to `1` to serialize them.
    Cancellation removes queued work immediately; running work rejects after
    cleanup, and late output is discarded. Calls require a running Gateway.
    Request-scoped calls keep the caller's operator scopes and agent access, and
    completions started inside an operator tool call are cancelled when that
    call ends. Model overrides follow the `allowedModels` policy below.

    Use `run(...)` when you need a session or an agent tool surface:

    ```typescript
    // Start a subagent run
    const { runId, sessionKey } = await api.runtime.subagent.run({
      sessionKey: "agent:main:subagent:search-helper",
      message: "Expand this query into focused follow-up searches.",
      toolsAlsoAllow: ["my_plugin_progress"],
      promptMode: "minimal", // optional bounded subagent prompt
      provider: "openai", // optional override
      model: "gpt-6-astra", // optional override
      deliver: false,
      completionDelivery: "current-requester", // optional, before_dispatch hooks only
    });

    // Wait for completion
    const result = await api.runtime.subagent.waitForRun({ runId, timeoutMs: 30000 });

    // Read session messages
    const { messages } = await api.runtime.subagent.getSessionMessages({
      sessionKey: "agent:main:subagent:search-helper",
      limit: 10,
    });

    // Delete a session
    await api.runtime.subagent.deleteSession({
      sessionKey: "agent:main:subagent:search-helper",
    });
    ```

    Gateway-backed runs return the accepted `sessionKey` with `runId`; custom runtimes may omit it.

    `getSessionMessages({ sessionKey, limit, inputRunIds })` also returns
    `inputReceipts` for 1–50 unique run IDs. Receipts cover only the current
    session (`sessionId`) and need the same read access as messages. A receipt
    has `runId` and either `state: "pending"` (with `cancelled: true` if the
    queued input was cancelled) or `state: "consumed"` with `consumedByEventId`.
    Receipts ignore the message limit and contain no input content. Omit
    `inputRunIds` for a messages-only response. Custom runtimes may omit
    `inputReceipts`; a missing receipt does not prove that a retry is safe.

    `waitForRun(...)` returns the standard Gateway wait result. `status` is `"ok"`, `"error"`, `"timeout"`, or `"pending"`; `"pending"` is normal, not an error. Optional `error`, `startedAt`, `endedAt`, `stopReason`, `livenessState`, `yielded`, `pendingError`, `timeoutPhase`, `providerStarted`, and `terminalReply` fields tell a wait timeout apart from a finished run. `timeoutMs` bounds the wait, not the run.

    `status: "ok"` with `yielded: true` does not mean the task finished.
    Resuming or steering a task can give it a new execution ID. Use
    `getCurrentExecution(...)` to find the newest execution of the same task:

    ```typescript
    const current = await api.runtime.subagent.getCurrentExecution?.({
      sessionKey,
      sessionId,
      lifecycleRevision,
      taskRunId: runId,
    });
    // undefined: this host or custom runtime does not provide the lookup.
    // null: no matching task in this plugin-owned session incarnation.
    // Otherwise: { runId, generation }.
    ```

    Pass the original launch's `runId` as `taskRunId`. Read `sessionId` and
    `lifecycleRevision` from `api.runtime.agent.session.getSessionEntryAsync(...)`;
    pass `null` when the revision is absent. Both must match the current
    session. Only the plugin that owns the session can resolve its tasks, and the
    caller needs session read access. Missing or hidden sessions, and sessions
    owned by another plugin, return `null`; storage and admission errors reject.

    The lookup includes retained finished executions after a Gateway restart.
    `generation` identifies the execution, not the Gateway process; older records
    return `0`. The result grants no execution or recovery authority.

    <Warning>
    Outside an authorized Gateway request, model overrides require operator opt-in via `plugins.entries.<id>.subagent.allowModelOverride: true` in config. Plugins without that opt-in can use the configured model, but override requests are rejected.
    </Warning>

    `plugins.entries.<id>.subagent.allowedModels` can restrict overrides to
    `provider/model` targets, checked against the destination agent's model
    configuration. The same policy applies to `complete`. Request-scoped calls
    keep their authenticated client's override authority. Configured defaults,
    model routing hooks, and automatic fallbacks follow their own policies.

    `toolsAlsoAllow` adds tools registered only by the calling plugin to the worker's tool surface. Core tools and names shared with another plugin are rejected. Profiles and operator tool policies, including allowlists and denies, still apply.

    Owner-authorized command launches can pass their captured assertion as
    `subagent.run({ ..., assertCurrent })`; the Gateway checks it when the run
    starts. Managed `worktrees.create({ ..., commitGuard })` accepts the same
    assertion. Revocation blocks pending launches and worktree writes.

    `promptMode: "minimal"` selects the shorter subagent prompt; the default is the full conversation prompt. Add `disableTools: true` when the run must have no tools.

    `completionDelivery: "current-requester"` is off by default and works only while a `before_dispatch` hook handles an authenticated inbound request. OpenClaw delivers the completion to the requester's session and route through the normal announce path. Plugins cannot set the requester or destination; calls outside that hook are rejected.

    `deleteSession(...)` can delete sessions created by the same plugin through `api.runtime.subagent.run(...)`. Deleting arbitrary user or operator sessions still requires an admin-scoped Gateway request.

  </Accordion>
</AccordionGroup>

## Native harness continuation retry settings

`AgentHarnessHostCapabilities.prepareContinuationRetryCount?.({ cwd })` returns
the host's continuation retry count for a **Gateway-local** execution directory.
Call it after permission and workspace resolution, before tools or inference. Do
not pass a remote or container path.

The host reads `retry.provider.maxRetries` once; an explicit value overrides the
harness result's `providerRetryMaxRetries`. Repeated calls with the same `cwd`
return the same value; a different `cwd` throws. Native request retries, delays,
and timeouts stay with the harness. The capability is optional; local Codex,
Copilot, and Muse harnesses use it.

## Native harness completion delivery

Bundled harnesses use `openclaw/plugin-sdk/agent-harness-completion` to deliver
native child results to the requester. `deliverAgentHarnessCompletion` requires a
host-issued `AgentHarnessCompletionScope` and an `isSourceSessionAdmissionAllowed`
callback bound to the native assignment and its current parent. The requester is
rechecked before delivery. The harness keeps its own history, cancellation, and
receipts.

Call `registerAgentHarnessCompletion` once per native assignment to report its
completion and consumed receipt. The returned handle's `complete`, `consume`,
and `release` operations handle deduplication and retries (six retry delays);
`waitForDelivery` waits for an accepted attempt, and `isConsumed` and
`isRetiring` report state. Registration grants no authority: its delivery
callback must still call `deliverAgentHarnessCompletion` with the scope and
custody.

Before publishing the parent registration or starting child work, await
`captureAgentHarnessCompletionCustody(scope)`. Capture rejects revoked or
replaced requesters. For each assignment, call `retain()`. Pass that hold as
`completionCustody` for delivery and `createAgentHarnessCompletionEventSink(...)`.
Bind `isSourceCurrent` to the assignment. Release each hold when its registration
or assignment ends. Holds preserve operator limits without granting general
tool access.

Keep the execution hold if a retry needs this process. Pause only if you can
recover the work after exit or safely abandon it. Only a hosted Gateway can
resume paused execution.

Between retries, call `completionCustody.pauseExecution?.()`. If it returns
`undefined`, nothing paused. Otherwise, the execution hold is released.
Progress stops, delivery stays available and new copies are delivery-only.
Call the returned function as `resume()` before retrying.

- `true` resumes execution once.
- `false` means stop. Embedded Gateways and offline commands always refuse.
- A function means admission is closed. Save it as `waiter`. Call
  `await waiter(signal)` with an optional abort signal, then retry `resume()`.
  Settlement wakes the waiter and `resume()` returns `false`. Stop on
  `AbortError`. Cancelling the signal rejects the wait. Even without a signal,
  Gateway drain, reset or release of the hold can reject it.

After saving the terminal result and settling the first handoff, call
`completionCustody.settleExecution()` before delivery retries. This permanently
ends execution. After restart, capture fresh custody from a live registration
and validate the requester. Stored history grants no authority.
