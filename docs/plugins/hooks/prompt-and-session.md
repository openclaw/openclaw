---
summary: "Override the model, shape the prompt, and persist plugin-owned session state"
read_when:
  - You are overriding the provider or model for an agent turn
  - You are adding prompt context or narrowing the tool surface for a turn
  - You need authorized post-policy prompt enrichment
  - You are persisting session extensions or queuing next-turn injections
title: "Prompt and session hooks"
sidebarTitle: "Prompt and session"
---

Model resolution, prompt construction, finalization, and durable
plugin-owned session state. Part of the [Plugin hooks](/plugins/hooks) guide.

## Debug runtime hooks

Use `before_model_resolve` to switch provider or model for a turn. `llm_output`
describes one attempt's output: `assistantTexts` can be empty and `lastAssistant`
absent, so the event does not prove a successful final answer.

To confirm the effective session model, inspect runtime registrations, then use
`openclaw sessions` or the Gateway session/status surfaces. To debug provider
payloads, start the Gateway with `--raw-stream` and `--raw-stream-path <path>`,
which write raw model stream events to a jsonl file.

## Prompt and model hooks

| Hook                                               | Receives                                                                                                                        | May return                                                                                                     |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `before_model_resolve`                             | Current prompt and attachment metadata only                                                                                     | `providerOverride`, `modelOverride`, `fallbacksOverride`                                                       |
| `agent_turn_prepare`                               | Current prompt, prepared session messages, and queued injections consumed for this session                                      | `prependContext`, `appendContext`                                                                              |
| `before_prompt_build`                              | Prepared prompt and session messages, plus optional `currentUserMessage` and `currentUserMessageId`                             | `prependContext`, `appendContext`, `systemPrompt`, `prependSystemContext`, `appendSystemContext`, `toolsAllow` |
| `before_prompt_build` with `requiresToolAuthority` | The same, plus `ctx.toolAuthority` after tool policy settles; see [Authorized prompt enrichment](#authorized-prompt-enrichment) | `prependContext`, `appendContext`                                                                              |
| `heartbeat_prompt_contribution`                    | Receipt-owned proactive automation jobs only, never user-initiated turns                                                        | `prependContext`, `appendContext`                                                                              |

On embedded, CLI, and harness runtimes (including ACPX, Agents API, Codex, and
Copilot) the order is: drain queued injections → `agent_turn_prepare` → ordinary
`before_prompt_build` → finalized tool policy → authorized prompt enrichment.

With several registrations, the first defined provider, model, or fallback
override and the first `systemPrompt` win. Context additions concatenate in
priority order, and tool restrictions intersect. A `before_prompt_build` handler
must not dispatch itself on the same runner.

**Request identity.** `currentUserMessage` is the current request before history
or context is added, and `currentUserMessageId` identifies its admission: it stays
stable across rebuilds and retries and differs between admissions. Use them for
intent detection instead of `prompt`, which may contain reconstructed history. Do
not parse envelope markers. An empty string means there is no textual request,
such as image-only input; do not fall back to history. Either field can be
omitted. Equal text or a run ID does not identify an admission.

**`toolsAllow`.** Limits which optional tools can run this turn. `[]` allows none;
omitting it adds no restriction; multiple hooks can only narrow the list.

| Runtime                                              | Effect of `toolsAllow`                                                                                                      |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Embedded                                             | [Tool definitions stay stable between turns](/reference/prompt-caching#stable-tools-between-turns); denied calls do not run |
| Copilot                                              | Filters the tool definitions submitted for the turn                                                                         |
| Codex app-server                                     | Rejects restrictive lists because tools are set for the thread                                                              |
| [Agents API](/plugins/agentsapi#current-limitations) | Not enforced                                                                                                                |

**System context limit.** Each hook's `prependSystemContext` and
`appendSystemContext` is separately limited to 25% of the resolved model context
window (or the default window when none is resolved). Oversized blocks keep their
prefix and end with
`[Plugin system context truncated to fit the model budget.]`, and the host warns
once per plugin and session. This is a per-contribution limit, not a total prompt
budget. Keep system context small and stable; put turn-specific material in
`prependContext` or `appendContext`.

**History is read-only.** `before_prompt_build` and `agent_turn_prepare` receive
a model-context view with fresh arrays and envelopes per dispatch. Nested payloads
can be shared and frozen, and writing to them throws a `TypeError` in strict mode.
In-place history edits never reach core history; return result fields instead. See
the [migration note](/plugins/sdk-migration#prompt-hook-history-is-read-only).

### Restrict a run to local models

Provider and model overrides alone leave configured fallbacks available. Return an
explicit fallback list when the routing decision must survive a model failure:

```typescript
api.on("before_model_resolve", () => ({
  providerOverride: "ollama",
  modelOverride: "qwen3:8b",
  fallbacksOverride: ["ollama/qwen3:4b"],
}));
```

- `fallbacksOverride` replaces the fallback chain for this run. Lists are never
  concatenated. `[]` allows only the selected primary, so a failed primary fails
  the run. A value that is not an array of strings is treated as `[]`.
- Hooks run in descending priority order, then registration order. The first
  defined list wins, including an empty one; provider and model overrides are
  selected independently by the same rule.
- The list stays fixed across attempts, and each candidate keeps its configured
  attempt timeout. Session model locks and operator model restrictions still apply.
- Overrides apply to this run only and do not change saved configuration or the
  session's selected model. Installation repair keeps its own model list.

### Handler lifetime

Each `before_prompt_build` handler receives `ctx.hookInvocation.assertActive()`.
It throws once the runner stops awaiting that handler, whether by timeout, return,
or error. Call it after awaited work and immediately before a synchronous side
effect that depends on this invocation.

It checks only whether the handler's result can still be accepted. It grants no
tool authorization, does not cancel underlying work, and does not guarantee that a
later model call uses the context. The field is optional: a plugin that requires
it must handle an unsupported host explicitly, not copy the timeout budget.

### Authorized prompt enrichment

Register `before_prompt_build` with `requiresToolAuthority: true` when the plugin
reads data through a tool-backed capability and the same turn must be allowed to
call that tool:

```typescript
api.on(
  "before_prompt_build",
  async (event, ctx) => {
    const authority = ctx.toolAuthority;
    if (!authority?.allows("memory_search")) {
      return;
    }

    const recalledContext = await recallForPrompt(event.prompt);
    authority.assertActive();
    return { prependContext: recalledContext };
  },
  { requiresToolAuthority: true },
);
```

This handler runs after ordinary hooks and tool restrictions settle, not in the
ordinary phase. Embedded, CLI, Copilot, and Codex runtimes support it. A runtime
that cannot prove the authority skips the handler.

Use `{ requiresToolAuthority: "after-prefilter" }` for optional enrichment: the
Decision tool prefilter can narrow the tools before the hook runs. Before reading
plugin-private data for a tool, check
`ctx.toolAuthority?.routeForPluginTool?.(pluginId, toolName)` and return early if
the route is absent.

`toolAuthority` is valid only during this dispatch:

| Member             | Use                                                                                                                                                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allows(toolName)` | Checks a standard tool id against the finalized tools and that the authority is still active.                                                                                                                                                     |
| `list()`           | Frozen, normalized, sorted tool names, without descriptions, schemas, or execution rights. Optional on older hosts: check `typeof authority.list === "function"` and fail closed if you need it. Returned names are data, not live authorization. |
| `assertActive()`   | Throws after abort, cancellation, run replacement, lifecycle rotation, or dispatch completion. Call it after awaited work and before plugin-owned side effects.                                                                                   |
| `fingerprint`      | Opaque cache-partitioning input. Never persist, transmit, or compare it as authority.                                                                                                                                                             |

Return only `prependContext` or `appendContext`. This phase cannot replace the
system prompt or change `toolsAllow`. The host discards enrichment that is stale
when the handler finishes.

Published plugins that use this option must set `package.json`
`openclaw.compat.pluginApi` to a range beginning with the first OpenClaw version
they build against for this contract. Otherwise an older host may run the handler
as an ordinary pre-policy hook.

#### Session continuity

In this phase, `event.continuity` reports what happened to the runtime's session
for this request:

| Field               | Values                                                                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `state`             | `fresh`: no prior native session. `resumed`: continues an existing session. `invalidated`: the stored native binding was discarded, so the model starts a replacement session. |
| `invalidatedReason` | Optional. CLI runtimes report reasons such as `prompt-tools`, `system-prompt`, `auth-profile`, `auth-epoch`, `mcp`, `cwd`, `missing-transcript`, and `orphaned-tool-use`.      |
| `history`           | `included`: prior conversation is in this request. `withheld`: only a notice that earlier messages exist. `none`: otherwise.                                                   |

Use it to restore plugin-owned context only when needed:

```typescript
api.on(
  "before_prompt_build",
  async (event) =>
    event.continuity?.state === "invalidated"
      ? { prependContext: await loadPluginSummary() }
      : undefined,
  { requiresToolAuthority: true },
);
```

CLI runtimes report all three states. Codex reports `invalidated` when its thread
binding is discarded before the turn, by the token limit or a failed resume. The
embedded runtime reports only `fresh` or `resumed`. Other runtimes omit the field;
omission means unknown. The field grants no authority, and does not allow replaying
history across an account or authentication boundary.

The phase runs on every attempt, including each model fallback candidate, with that
attempt's continuity, model, context budget, and tool authority. If you cache work
across candidates, key the cache on every input that changes the answer.

### Block a run before the model

On the embedded and CLI runners, `before_agent_run` runs after prompt construction
and before model submission. It receives the current user input as `prompt`, session
history in `messages`, the active system prompt, and current-turn `images`.

- `images: []` means no current-turn images; an absent field means an older host.
- The event is a copy, so edits do not change model input.
- Legacy worker turns do not expose a worker-local system prompt. Paired-node CLI
  sessions do not support images.

Return `{ outcome: "block", reason, message? }` to stop the run. `reason` is
internal and `message` is the user-facing replacement. Only `pass` and `block`
outcomes are supported; other shapes are rejected.

When a run is blocked, OpenClaw stores only the replacement text and non-sensitive
metadata such as the blocking plugin id and timestamp. The original user text is
not kept in the transcript or future context. Block reasons are kept out of
transcript, history, broadcast, log, and diagnostics payloads, so report a safe
category instead.

If `before_agent_reply` answers instead of the model, input deferred for the model
gate is saved in chat history but excluded from model context.

### Identify the run and sender

| Context field                                                | Meaning                                                                                                                                                                   |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.runId`                                                  | Active run id when known. Also on `event.runId` for hooks such as `agent_end` and `before_agent_finalize`; prompt hooks do not all have it.                               |
| `ctx.jobId`                                                  | Originating cron job id when the emitter supplies it. Not part of the `before_tool_call` tool context.                                                                    |
| `ctx.inputProvenance`                                        | Host-classified origin of the turn's input; see below.                                                                                                                    |
| `ctx.channel`, `ctx.messageProvider`                         | Provider surface, such as `discord` or `telegram`.                                                                                                                        |
| `ctx.channelId`                                              | Conversation target identifier when OpenClaw can derive one.                                                                                                              |
| `ctx.senderId`                                               | Channel-scoped sender ID, such as a Feishu `open_id` or Discord user ID.                                                                                                  |
| `ctx.chatId`                                                 | Transport-native conversation ID, such as a Feishu or Telegram `chat_id`.                                                                                                 |
| `ctx.channelContext.sender.id`, `ctx.channelContext.chat.id` | The same IDs, in channel-owned objects that plugins can extend.                                                                                                           |
| `ctx.requesterDeviceId`                                      | Paired device whose signature the Gateway verified for this turn. Absent for runs not started from a device connection, or once another source steers input into the run. |

Sender and chat fields are absent for system-originated runs (heartbeat, cron,
exec-event). `ctx.senderExternalId` is deprecated and core does not populate it; put
new sender identities under `ctx.channelContext.sender`.

For `before_prompt_build` on the embedded, CLI, Codex, and Copilot paths,
`ctx.inputProvenance.kind` is `external_user`, `inter_session`, or
`internal_system`, with optional `originSessionId`, `sourceSessionKey`,
`sourceChannel`, and `sourceTool`. The field can be absent, including on ordinary
human turns, and absence does not prove human origin.

`ctx.trigger === "user"` is a run trigger, not an origin: inter-session deliveries
such as `sessions_send`, `subagent_settle`, and `subagent_announce` can keep it. Use
provenance to tell them apart, not prompt prefixes. Provenance grants no authority
to use tools or access another session.

Core defines only the nested `id` fields. Channel plugins can augment
`PluginHookChannelSenderContext` or `PluginHookChannelChatContext` and pass the
fields through the inbound helper:

```ts
declare module "openclaw/plugin-sdk/channel-inbound" {
  interface PluginHookChannelSenderContext {
    unionId?: string;
    userId?: string;
  }
}
```

Channel plugins pass those fields through the inbound SDK helper:

```ts
buildChannelInboundEventContext({
  // ...
  channelContext: {
    sender: { id: senderOpenId, unionId, userId },
    chat: { id: chatId },
  },
});
```

### Observe finished turns

`agent_end` reports what the finished run did:

| Field                   | Meaning                                                                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `event.skillsUsed`      | Skills invoked by command or read from disk, each with `name`, `source` (`bundled`, `workspace`, or `unknown`), and `activation` (`command` or `read`).                   |
| `event.modelIterations` | Number of model calls, when reported. Otherwise count assistant messages in `event.messages`.                                                                             |
| `ctx.toolNames`         | OpenClaw tools the model could call after policy. Excludes runtime-native tools such as the Codex shell. Absent for runtimes that cannot report it.                       |
| `ctx.completedTurn`     | `{ sessionId, entryId }` of the final transcript entry, when recorded. Pass it as `through` to `api.runtime.subagent.runForkedTurn` to review the turn in the background. |
| `ctx.turnTainted`       | `true`: a network-marked tool result or inherited taint was observed. `false`: tracked, none so far. `"unknown"` or missing: not measured.                                |

`ctx.turnTainted` is also available on `before_agent_finalize`,
`before_prompt_build`, `llm_input`, `llm_output`, `before_compaction`, and
`after_compaction`. Compare explicitly (`ctx.turnTainted === true`) because
`"unknown"` is truthy. No value means the content is safe: unmarked tool results and
the user's message can still contain untrusted text.

`agent_end` only observes. Channel-backed paths usually do not wait for it; local
one-shot paths can, so plugins can flush state. Each handler has a 30 second default
timeout. A timeout is logged and does not cancel the plugin's own network work.

### Provider-call telemetry

Use `model_call_started` and `model_call_ended` for telemetry without raw prompts,
history, responses, headers, request bodies, or provider request IDs. Fields include
`runId`, `callId`, `provider`, `model`, optional `api`/`transport`, terminal
`durationMs`/`outcome`, and `upstreamRequestIdHash`. When context-window metadata is
resolved, they also include `contextTokenBudget`, plus `contextWindowSource` and
`contextWindowReferenceTokens` when a lower cap applied.

On `model_call_ended`, `errorCategory` is a JavaScript error category such as `Error`
or `TypeError`; HTTP 401, 429, and 500 all report `Error`. Optional `failureKind` is
`aborted`, `connection_closed`, `connection_reset`, `terminated`, or `timeout`.
Neither is enough to decide whether to retry or disable a credential.

Only the embedded model-call path emits these hooks. In external harnesses,
`llm_input` and `llm_output` describe adapter-visible input and output, not
necessarily the raw provider request or complete history.

### Revise or finalize an answer

`before_agent_finalize` runs when a harness is about to accept a natural final
answer. It does not run on `/stop` or a user abort.

| Return                            | Effect                                                       |
| --------------------------------- | ------------------------------------------------------------ |
| `{ action: "revise", reason }`    | Requests one more model pass. Multiple reasons are combined. |
| `{ action: "finalize", reason? }` | Forces finalization and overrides revision requests.         |
| Nothing                           | Continues normally.                                          |

Handlers have a 15s default budget; a timeout is logged and other handlers' decisions
are kept. The embedded runner supports this hook, and Codex native `Stop` hooks are
relayed into it. The Copilot harness does not dispatch it.

Add `retry` to bound repeated revision requests within a run:

```typescript
type BeforeAgentFinalizeRetry = {
  instruction: string;
  idempotencyKey?: string;
  maxAttempts?: number;
};
```

`instruction` is appended to the revision reason. `idempotencyKey` counts retries
across equivalent decisions; without it, the host hashes the instruction. Use a
plugin-specific key so you do not share a budget with another plugin. `maxAttempts`
defaults to one extra pass for that key. A harness can apply a tighter overall limit;
the embedded runner allows at most three.

#### Presentation on an accepted final

When `event.supportsFinalPresentation === true`, a handler can return
`{ finalPresentation: MessagePresentation }` with or without an action. OpenClaw
attaches it to the accepted final reply; it does not send a message or force
finalization. Compute it from this invocation's candidate answer, and do not use a
session-keyed or run-keyed map, because a run can contain several attempts.

- The first presentation in hook priority order wins.
- A revision decision discards the candidate's presentation. An explicit `finalize`
  that follows a revision can carry only its own presentation.
- Only natural final answers in the embedded runner support this. It does not apply
  to empty, silent, failed, canceled, or incomplete turns, explicit tool or approval
  output, the native Codex relay, Copilot, or settled-tool finalization.
- The flag does not say whether the destination renders cards.
  `reply_payload_sending` hooks still apply before delivery.

Conversation access and prompt mutation have separate permission gates; see
[Permissions and scope](/plugins/hooks#permissions-and-scope) before enabling these hooks.

### Final model request policy

`before_model_request` is an awaited policy hook on the last step before a model sees
a request. Its returned payload is what OpenClaw sends.

| Where it runs                                                                  | When                                                                                                                 |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Embedded turns                                                                 | Once per provider request, including each call in a tool loop and each transport retry, after `onPayload` transforms |
| Embedded compaction                                                            | Once per summary or server-side compaction request over older history                                                |
| Background completions OpenClaw sends itself                                   | Once per provider request, such as spoken-reply summaries, exec auto-review, PDF text and plugin `llm.complete`      |
| Side questions (`/btw`) and session forks (`api.runtime.subagent.forkSession`) | Once per provider request, on embedded and CLI runtimes. A thrown error fails the side question                      |
| CLI-backed runtimes such as `claude-cli`                                       | Once per CLI turn dispatch (including recovery retries) and once per steered input, before image paths are attached  |

Not intercepted:

- External harnesses such as Codex, including their side questions and background work.
- Background work that runs on a CLI such as `claude-cli`, and compaction a CLI runs itself.
- Cloud-worker turns.
- Image, audio, and video understanding, and PDFs sent natively to a provider.
- Speech synthesis, image and video generation, embeddings, and decision model evaluations.
- Tool results a CLI reads inside its own loop, and provider-hosted tool results that
  never return to the client.
- Plugins that call a provider directly, and custom provider transports that bypass both
  `onPayload` and host encoding.
- Other control operations.

A replacement applies only to the request it was made for. If that request then fails for
another reason, a fallback model on one of these routes gets the original text.

The event is `{ runtime, requestKind, payload, provider, model, messages, contextSpans? }`:

| Field          | Meaning                                                                                                                                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime`      | `"embedded"` or `"cli"`.                                                                                                                                                                                                           |
| `requestKind`  | `"turn"` (including steered CLI input), `"compaction"`, `"side_question"` (side question or session fork), or `"background"`. Treat an unknown kind like `"turn"`.                                                                 |
| `payload`      | Embedded: the provider-specific request body. CLI: `{ prompt, prependContext?, appendContext? }`, plus `images` (image content blocks with optional `displayName`) on native harnesses that accept inline images.                  |
| `messages`     | Detached copy of the model-facing history with host metadata such as `__openclaw.senderIsOwner` and input `provenance`. On CLI runs the current user message is last. Use this metadata, not message text, to decide sender trust. |
| `contextSpans` | Optional ranges of quoted conversation data in embedded system updates and serialized compaction history. Each has `containerText` and UTF-16 `start` (inclusive) and `end` (exclusive) offsets.                                   |

Return `{ payload }` to replace the request, or nothing to send it unchanged. In-place
edits are sent too. Handlers run in priority order and see the previous replacement.

- A CLI replacement must keep the payload shape with string values; anything else fails
  the dispatch. Text-only CLI requests do not accept added images. The CLI's system
  prompt and its own tool loop are not in the payload.
- An embedded replacement may rewrite content only. Changing `tools`, `tool_choice`,
  `toolConfig`, `functions`, `function_call`, `model`, or `access_programs` (top level
  or under `config`), Mistral's `toolChoice`, or Google Interactions'
  `generation_config.tool_choice` fails the request.
- Match `contextSpans` against the final payload before screening. A rewrite can make a
  span unavailable, and missing spans do not mean the text is trusted.
- For history serialized as text, use `contextSpans` instead of assuming one message per
  sender. A CLI `"side_question"` carries history in `payload.prompt`; use `messages` to
  locate it.

The context carries the usual agent fields (`agentId`, `sessionKey`, `sessionId`,
`runId`, channel and sender fields when known) plus `modelProviderId` and `modelId`.
A `"background"` request carries only `agentId` (when known), `modelProviderId`, and
`modelId`. Background completions a handler starts, such as `llm.complete`, are not
screened again. Do not start agent runs from a handler: their requests are screened and
call it again.

Some background requests run in a separate instance of the plugin whose services are not
started. Set up what the handler needs in `register`, not in a service or a startup hook. A handler
that returns nothing because it is not set up lets the request through.

A thrown error or a timeout (10 seconds by default) fails the model request, and the
original payload is never sent. For a `"background"` request, OpenClaw also stops
there and does not try a fallback model. On CLI runs the turn does not start, or the steered
input is refused. A scanner that should pass traffic through during an outage must catch
its own failures and return nothing.

The hook is off by default, including for bundled plugins. Without
`plugins.entries.<id>.hooks.allowModelRequest: true` the registration is ignored, and
Gateway startup logs and `openclaw plugins inspect <id> --runtime --json` name the
missing key:

```json5
{
  plugins: {
    entries: {
      "my-scanner": {
        hooks: {
          allowModelRequest: true,
          allowConversationAccess: true,
        },
      },
    },
  },
}
```

The hook also needs conversation access and prompt modification, like
`before_prompt_build`. It still runs for incognito sessions, where `llm_input` and
`llm_output` observations stay suppressed.

<Warning>
This hook changes only the outgoing request. A value redacted in `payload` stays in the
transcript and reaches every later request that is not gated. To keep it out of history,
redact it on write with `tool_result_persist` or `before_message_write`.
</Warning>

### Session extensions and next-turn injections

| API                                                                                        | Use                                                                                                                                                                |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `api.session.state.registerSessionExtension(...)`                                          | Persist small JSON-compatible session state. Update it through the Gateway `sessions.pluginPatch` method; session rows expose it to clients as `pluginExtensions`. |
| `api.session.workflow.enqueueNextTurnInjection(...)`                                       | Queue durable context for the next prompt build, such as approval resumes, policy summaries, or monitor deltas.                                                    |
| `api.session.workflow.steerActiveRun({ sessionKey, text, displayText?, idempotencyKey? })` | Send guidance to the active run without starting a new turn.                                                                                                       |

The top-level aliases `api.registerSessionExtension(...)` and
`api.enqueueNextTurnInjection(...)` still work but are deprecated.

**Next-turn injections.** OpenClaw drains them before prompt hooks on embedded, CLI, and
harness runtimes. It drops expired entries and entries whose plugin is inactive or has
prompt injection disabled. `idempotencyKey` deduplicates unexpired pending entries for the
same plugin and session and can be reused after consumption. Consumption is not proof that
the model saw the text: a later failure can prevent submission. Pass `agentId` with an
unscoped `sessionKey`, such as `global`, when multiple agents are configured.

**Steering an active run.** The call returns `{ steered: true, runId? }`, or
`{ steered: false, reason }` when no run is active or the runtime rejects the text.

- Acceptance does not wait for the transcript write.
- Repeating an `idempotencyKey` in the same run returns the original result. A key already
  stored in the session returns the original `runId`, or
  `{ steered: false, reason: "duplicate" }`. Treat a duplicate as done; do not enqueue
  fallback guidance. A rejected attempt does not reserve the key.
- It requires a guarded (V2) runtime, such as the built-in OpenClaw runtime or Codex.
  Copilot and other V1 runtimes return
  `{ steered: false, reason: "active runtime does not support guarded steering" }`.
- It requires `plugins.entries.<id>.hooks.allowPromptModification` (on unless set to
  `false`) and a live plugin instance. Disabling the plugin while guidance is pending
  rejects the steer.
- The text is hidden internal context with provenance
  `{ kind: "internal_system", sourceTool: "plugin:<id>" }`. It carries no sender or owner
  authority and never answers a pending user question.
- Only the Control UI shows it, as a collapsed **Plugin name guidance** notice. Set
  `displayText` when `text` includes model-only instructions. The notice confirms recorded
  guidance, not delivery.

To keep guidance for a later turn when steering is unavailable, fall back to the queue:

```typescript
const guidance = { sessionKey, text, idempotencyKey: "review-1" };
const result = await api.session.workflow.steerActiveRun(guidance);
if (!result.steered && result.reason !== "duplicate") {
  await api.session.workflow.enqueueNextTurnInjection({
    ...guidance,
    ttlMs: 24 * 60 * 60 * 1000,
  });
}
```

**Cleanup.** Session extension and runtime lifecycle cleanup callbacks receive `reset`,
`delete`, `disable`, or `restart`. Reset, delete, and disable remove the plugin's session
extension state and pending injections; disable keeps model-locked sessions owned by the
plugin's harness. Restart keeps that state, but can clear stale promoted top-level session
fields. Use the callbacks to release scheduler jobs, run context, and other resources.
