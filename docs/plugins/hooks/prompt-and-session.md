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

Use `before_model_resolve` to switch provider or model for an agent turn - it
runs before model resolution. `llm_output` describes an attempt's output when
the runtime emits it; `assistantTexts` can be empty and `lastAssistant` absent,
so the event alone does not prove a successful final answer.

For proof of the effective session model, inspect runtime registrations, then
use `openclaw sessions` or the Gateway session/status surfaces. To debug
provider payloads, start the Gateway with `--raw-stream` and
`--raw-stream-path <path>` to write raw model stream events to a jsonl file.

## Prompt and model hooks

Use the phase-specific hooks for new plugins:

- `before_model_resolve`: receives only the current prompt and optional
  attachment metadata (currently populated for prompt images as
  `{ kind: "image", mimeType }`, and omitted when none are attached). Return
  `providerOverride`, `modelOverride`, or `fallbacksOverride`.
  When provided, `fallbacksOverride` replaces the fallback chain for this run;
  `[]` disables model fallback, so a failed primary fails the run. A value that
  is not an array of strings is treated as `[]`. Omit it to preserve configured
  fallback behavior. If the source run is canceled or superseded while routing
  runs, OpenClaw discards the hook result and aborts preflight before model
  preparation.
- `agent_turn_prepare`: receives the current prompt, prepared session
  messages, and queued injections consumed for this session.
  Return `prependContext` or `appendContext`.
- `before_prompt_build`: receives the prepared prompt and session messages.
  Harnesses may also supply `currentUserMessage`, the current request before
  history/context projection, and `currentUserMessageId`, its native admission
  identity. The ID stays stable across rebuilds and retries of one admitted
  request and differs between admissions. Use the explicit request for intent
  detection when available; `prompt` may contain reconstructed history. Do not
  parse envelope markers to recover request boundaries. An explicit empty string
  means no textual request, including image-only input or a continuation without
  a retained request. It must not fall back to history. Codex runtime refresh
  retains the original recorder's text and identity. Without a recorder, Codex
  supplies current text but no admission ID; equal text and a correlation run ID
  alone do not identify an admission. Omitted fields preserve existing harness
  behavior.
  Return `prependContext`, `appendContext`, `systemPrompt`,
  `prependSystemContext`, `appendSystemContext`, or `toolsAllow`. `toolsAllow`
  limits which optional tools can run on supported runtimes. `[]` allows none
  on this turn; omitting the field adds no restriction. Multiple hooks can
  only narrow the list. The embedded runner and worker turns apply it; the
  embedded runner [keeps tool definitions stable between turns](/reference/prompt-caching#stable-tools-between-turns),
  so tools already shown to the model stay visible, but denied calls do not run.
  Copilot filters the tool definitions it submits for the turn. The CLI runner
  filters the OpenClaw tools it exposes and rejects a restrictive list when the
  backend's native tools cannot be limited exactly (`always-on`, or `selectable`
  without exact tool-availability enforcement). The Codex app-server harness
  rejects any list without `"*"` because its tools are set for the thread. ACPX
  rejects the run when a returned list cannot be enforced, which includes every
  run without a contained launch. [Agents API](/plugins/agentsapi#current-limitations)
  does not enforce this hook restriction. Use a runtime that enforces
  turn-scoped tool restrictions when a plugin requires this policy.
- `before_prompt_build` with `{ requiresToolAuthority: true }`: runs in a
  second, post-policy phase. Use it when prompt enrichment reads data through
  a tool-backed capability and the same turn must be allowed to call that
  tool. See [Authorized prompt
  enrichment](/plugins/hooks/prompt-and-session#authorized-prompt-enrichment).
  Use `{ requiresToolAuthority: "after-prefilter" }` for optional enrichment.
  The Decision tool prefilter can then narrow the available tools before the hook runs.
  Before reading plugin-private data for a tool, check
  `ctx.toolAuthority?.routeForPluginTool?.(pluginId, toolName)`. Return early if
  the route is absent. The embedded runner
  verifies a direct, Tool Search or Code Mode binding. When a harness cannot
  attest the final route, the hook skips that lookup.
- `heartbeat_prompt_contribution`: retains its public name for receipt-owned
  proactive automation jobs, receives `{ sessionKey?, agentId?, heartbeatName? }`,
  and returns `prependContext` or `appendContext`. Contributions from all
  handlers are joined in priority order, then the combined `prependContext` and
  `appendContext` are each truncated to a 1,000-character budget measured with
  OpenClaw's CJK-weighted estimate, so lower-priority text is cut first. It adds
  monitoring context without changing user-initiated turns.
  It does not run as a generic prompt-preparation hook or create a separate
  heartbeat turn.

On embedded, CLI, worker-turn, and harness runtime prompt-preparation paths
(including ACPX, Agents API, Codex, and Copilot), ordering is: drain queued
injections → `agent_turn_prepare` → ordinary `before_prompt_build` → finalized
tool policy → authorized prompt enrichment (skipped on runtimes such as ACPX
that do not supply `toolAuthority`).
On CLI runtimes, authorized enrichment also runs after the native session
reuse decision, transcript checks, and history selection, so it can report and
respond to that decision on the same turn.

For multiple registrations, the first defined provider/model/fallback override and
`systemPrompt` win. Context additions concatenate in priority order, and tool
restrictions intersect. Recursive `before_prompt_build` contributions on the
same runner are unsupported; handlers must avoid dispatching themselves.

Each plugin hook's `prependSystemContext` and `appendSystemContext` is separately
limited to 25% of the resolved model context window, using the shared character
token estimate (including CJK weighting). When a runtime has no resolved window,
the default context window is used. Oversized blocks retain their prefix and end
with `[Plugin system context truncated to fit the model budget.]`; smaller blocks
are unchanged. The host warns once per plugin and session in its bounded
process-local warning cache, naming the plugin and original/kept character counts.
This is a per-contribution limit, not a total prompt budget: multiple plugins,
workspace instructions, and tool definitions still share the model's window.
Keep system context small and stable; put turn-specific material in `prependContext`
or `appendContext` instead.

`before_prompt_build` and `agent_turn_prepare` receive a model-context view with
fresh message arrays and envelopes per dispatch. Proven immutable payload leaves
(such as content blocks and tool arguments) are shared and deeply frozen. Treat
nested history as read-only: writing a frozen leaf throws a `TypeError` in strict
mode. Return the hook's result fields to contribute context or change the prompt;
in-place history edits do not update core history or become hook results.

Registrations within one dispatch share its array and envelopes in priority order.
Replacing an envelope field or editing the array remains local to that dispatch.
Prepare, ordinary prompt-build, authorized enrichment, and later prompt rebuilds
receive separate arrays and envelopes. Other values are deep-cloned and retain
the shared-memory isolation checks. Storage-only native prompt text and tool-result
details are excluded. See the [migration note](/plugins/sdk-migration#prompt-hook-history-is-read-only)
if your plugin previously mutated nested content.

### Restrict a run to local models

Return an explicit fallback list when the routing decision must survive a model
failure. Provider and model overrides alone leave configured fallbacks available.

```typescript
api.on("before_model_resolve", () => ({
  providerOverride: "ollama",
  modelOverride: "qwen3:8b",
  fallbacksOverride: ["ollama/qwen3:4b"],
}));
```

Use `fallbacksOverride: []` to allow only the selected primary. Lists replace each
other; they are never concatenated. Hooks run in descending priority order, with
registration order breaking ties. The first defined list wins, including an empty
list; provider and model overrides are selected independently by the same rule.

The initial routing hook runs before the logical run selects its candidate chain.
An explicit list stays fixed across attempts, so later candidates are not redirected
back to the primary by another invocation of the same hook. Each eligible candidate
keeps its own configured attempt timeout. Session model locks and operator model
restrictions still apply. These overrides are run-scoped and do not change saved
configuration or the session's selected model.
Installation repair retains its separately admitted model list.

### Handler lifetime

Each `before_prompt_build` handler receives a read-only
`ctx.hookInvocation.assertActive()` capability in both ordinary and authorized
prompt phases. It throws after the runner stops awaiting that individual
handler, including timeout, return, or error, before the next handler starts.
Call it after awaited work and immediately before a synchronous side effect
whose result must still be eligible for this hook invocation. Other handlers
have independent capabilities, even within the same prompt dispatch.

This capability checks only the handler's result-acceptance lifetime. It grants
no tool authorization, does not cancel underlying work, and does not guarantee
that a later model call consumes the context. The field is optional for SDK
compatibility; a plugin that requires it must handle an unsupported host
explicitly instead of substituting its own copy of the timeout budget.

### Authorized prompt enrichment

Register `before_prompt_build` with `requiresToolAuthority: true` when a plugin
must verify the finalized per-turn tool policy before retrieving context:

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

The host excludes this handler from the ordinary prompt-build phase. After all
ordinary hooks and tool restrictions settle, a supported runtime invokes it
with `ctx.toolAuthority` bound to that exact active turn and finalized tool
surface. Embedded, CLI, worker-turn, Agents API, Copilot, and Codex runtimes
support this phase. If a runtime cannot prove the authority (for example, ACPX),
it skips the handler.

Treat `toolAuthority` as an ephemeral capability:

- `allows(toolName)` checks a standard tool id against the finalized surface
  and also verifies that the capability is still active.
- `list()` returns the same surface as frozen, normalized, deduplicated, sorted
  tool names. For example, a policy plugin can select tool-specific prompt
  guidance without maintaining its own catalog. It exposes no descriptions,
  schemas, arguments, or tool handles, and grants no execution authority.
  Like `allows()`, it verifies the host and dispatch are still active. The method
  is optional for older-host compatibility: feature-detect with
  `typeof authority.list === "function"` and fail closed if enumeration is required
  but unavailable. Previously returned names are data, not live authorization.
- `assertActive()` rejects after abort, cancellation, run replacement,
  lifecycle rotation, or hook dispatch completion. Call it after awaited work
  and before committing plugin-owned side effects.
- `fingerprint` is opaque cache-partitioning input. It is not a bearer token or
  authorization proof; never persist, transmit, or compare it as authority.
- Return only `prependContext` or `appendContext` from this phase. It cannot
  replace the system prompt or change `toolsAllow` after policy has settled.

The host revalidates authority after each awaited handler and discards stale
enrichment. A retained `toolAuthority` object rejects use after dispatch.

#### Session continuity

In this phase, `event.continuity` reports what the runtime's session owner
decided for this request:

- `state`: `fresh` (no prior native session), `resumed` (the request continues
  an existing session), or `invalidated` (a stored native session binding was
  discarded for this turn, so the model starts a replacement session).
- `invalidatedReason`: optional runtime reason when `state` is `invalidated`.
  CLI runtimes use their session-reuse reasons, such as `prompt-tools`,
  `system-prompt`, `auth-profile`, `auth-epoch`, `mcp`, `cwd`,
  `missing-transcript`, and `orphaned-tool-use`.
- `history`: `included` when the host placed prior conversation in this
  request (replayed history or a resume handoff), `withheld` when it sent only
  a notice that earlier messages exist without their contents, and `none`
  otherwise.

The field contains no transcript content and grants no authority; it does not
allow replaying history across an account or authentication boundary. Use it to
restore plugin-owned context only when a turn needs it, for example:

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

CLI runtimes report all three states. Codex reports `fresh` or `resumed` from
its native thread binding and `invalidated` when that binding is discarded
before the turn starts: rotated away by the token limit, or replaced by a new
thread when resuming fails. The embedded runtime owns its transcript and has no
native binding, so it reports `fresh` or `resumed`. Other runtimes omit the
field; omission means unknown. The ordinary prompt-build phase never receives
it, because its tool restrictions are inputs to the reuse decision.

The phase runs on every attempt, including each model fallback candidate. Each
run reports that attempt's own continuity and receives that attempt's model,
context budget, and tool authority, so handlers repeat their own model- and
authority-keyed checks. A handler that wants to avoid repeated work across
fallback candidates owns that cache and keys it on every input that changes its
answer.

This option requires a host that implements the post-policy phase. Published
plugins must set `package.json` `openclaw.compat.pluginApi` to a range beginning
with the first OpenClaw version they build against for this contract. Older
hosts skip incompatible packages during discovery and reject incompatible
installs or updates. Do not publish a package that uses this option while
claiming compatibility with an older plugin API; an older host may otherwise
treat an unknown option as an ordinary pre-policy hook.

On the embedded and CLI runners, `before_agent_run` runs after prompt
construction and before model submission, including `llm_input` observation.
On the embedded path, image preparation, including prompt-local image paths,
completes before this gate, and the runner submits the same prepared image bytes
after approval. OpenClaw worker turns run the gate at Gateway admission instead
(see [Choose a hook](/plugins/hooks#choose-a-hook)). The hook receives the
current turn's model-bound prompt as `prompt` (the user input plus any context
that prompt hooks or the runtime added), loaded session history in `messages`,
prepared current-turn images in `images`, optional `systemPrompt`, and optional
`accountId`, `channelId`, `senderId`, and `senderIsOwner`. The event is a copy,
so mutating its images does not rewrite model input. `images: []` means no
current-turn images; an absent field means an older host without this contract.
Gateway worker turns expose Gateway-prepared images too; legacy worker turns do
not expose a worker-local system prompt. Their history preparation reads the
selected conversation branch, leaving inactive branches unloaded. Recorder-owned
user input is persisted only after policy approval. Paired-node CLI sessions do
not support images. This hook remains limited to runners that implement it.

Return `void` or `{ outcome: "pass" }` to allow the run, or
`{ outcome: "block", reason, message?, category?, metadata? }` to stop it before
the model reads the prompt. `reason` is internal; `message` is the user-facing
replacement detail. Handlers have a 15s default timeout and fail closed:
thrown errors, timeouts, or unsupported decision shapes block the run.

If `before_agent_reply` answers instead of running the model, input deferred
for the model gate is saved in chat history but excluded from model context.

When a run is blocked, OpenClaw stores only the formatted user-facing block
notice (`Your message could not be sent: ...`) in `message.content` plus
non-sensitive block metadata such as the blocking plugin id and timestamp. The
original user text is not retained in transcript or future context. Internal
block reasons are treated as sensitive and excluded from transcript, history,
broadcast, log, and diagnostics payloads. Observability should use sanitized
fields such as blocker id, outcome, timestamp, or a safe `category`.

Hooks that expose `event.runId`, such as `agent_end` and
`before_agent_finalize`, receive it when OpenClaw can identify the active run;
the same value is also on `ctx.runId`. Prompt hooks do not all have an event
`runId` field, so use their typed context for correlation. Cron-driven
runs can also expose `ctx.jobId` (the originating cron job id) when supplied
by the emitter, so hooks can scope metrics, side effects, or state to a specific
scheduled job. Do not assume every agent event carries it. `ctx.jobId` is not
part of the `before_tool_call` tool context.

For `before_prompt_build`, `ctx.inputProvenance` carries the host-classified
origin of the turn's user-role input on the embedded, CLI, Agents API, Codex,
and Copilot prompt paths. Its `kind` is `external_user`, `inter_session`, or
`internal_system`. Optional source fields are `originSessionId`,
`sourceSessionKey`, `sourceChannel`, `sourceTool`, `sourceRole`,
`sourcePromptPrefix`, `jobId`, and `runId`.

The field is optional. It is absent when the producer does not supply a
classification, including ordinary human turns on some paths. Absence does
not prove human origin. Other hook events may omit it even when prompt hooks
receive it.

`ctx.trigger === "user"` is a run trigger, not an origin classification.
Inter-session deliveries such as `sessions_send`, `subagent_settle`, and
`subagent_announce` can retain that trigger. Use typed provenance to
distinguish those inputs; do not parse prompt prefixes. Provenance describes
origin and does not grant authority to use tools or access another session.

For admitted session turns where the host resolves a memory audience, agent hook
contexts may also include `ctx.memoryAudience` and
`ctx.assertMemoryAudienceCurrent()`. `ctx.memoryAudience` is the host-resolved
[`MemoryAudience`](/plugins/sdk-overview/memory-and-context#memory-audience)
object, either `{ kind: "owner-private", agentId }` or
`{ kind: "conversation", agentId, sessionKey, sessionId }`; branch on
`ctx.memoryAudience.kind`, not on the field itself. Revalidate with
`ctx.assertMemoryAudienceCurrent?.()` after awaited work and before releasing
memory data or performing an effect; do not infer memory authority from
`senderIsOwner` or session-key patterns.

For channel-originated runs, `ctx.channel` and `ctx.messageProvider` identify
the provider surface such as `discord` or `telegram`, while `ctx.channelId` is
the conversation target identifier when OpenClaw can derive one from the
session key or delivery metadata.

When sender identity is available, agent hook contexts also include:

- `ctx.senderId` - channel-scoped sender ID (e.g. Feishu `open_id`, Discord
  user ID). Populated when the run originates from a user message with known
  sender metadata.
- `ctx.chatId` - conversation identifier. On user-triggered runs, embedded hooks
  and CLI hooks other than `agent_turn_prepare` and `before_prompt_build`
  receive the transport-native ID (e.g. Feishu `chat_id`, Telegram `chat_id`)
  when the originating channel provides one. Elsewhere, including those two CLI
  preparation hooks and the Codex, Copilot, and Agents API harnesses, it can
  mirror `ctx.channelId` as a compatibility fallback, so do not assume it is
  native.
- `ctx.channelContext.sender.id` - the same sender ID as `ctx.senderId`, under
  a channel-owned object plugins can extend with channel-specific fields.
- `ctx.channelContext.chat.id` - the conversation ID under a channel-owned
  object plugins can extend with channel-specific fields. When the host sets a
  transport-native `ctx.chatId` for a user-triggered run, it sets this to the
  same value. CLI `agent_turn_prepare` and `before_prompt_build` contexts omit
  `ctx.channelContext` entirely.
- `ctx.requesterDeviceId` - the paired device id of the Gateway connection
  that sent the turn, set only after the Gateway verified that device's
  signature. It never comes from request params or the client's declared
  name, and it is absent for runs that did not start from a device
  connection. It is also absent once another device or a device-less
  source steers input into the run, so it always names the device that
  wrote the input, or nothing.

Core only defines the nested `id` fields. Channel plugins that pass richer
sender or chat metadata through the inbound helper can augment
`PluginHookChannelSenderContext` or `PluginHookChannelChatContext` from
`openclaw/plugin-sdk/channel-inbound`:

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

`ctx.channelContext` and native sender/chat identity fields are optional and
absent for system-originated runs (heartbeat, cron, exec-event), though
`ctx.chatId` can still mirror `ctx.channelId` when a channel target is present.

`ctx.senderExternalId` remains as a deprecated source-compatibility field for
older plugins. Core does not populate it; new channel-specific sender
identities should live under `ctx.channelContext.sender` through module
augmentation.

`agent_end` reports what the finished run did:

- `event.skillsUsed`: skills the run invoked by command or read from disk, each
  with `name`, `source` (`bundled`, `workspace` or `unknown`) and `activation`
  (`command` or `read`).
- `event.modelIterations`: the number of model calls, when the runtime reports
  it. Count assistant messages in `event.messages` when it is absent.
- `ctx.toolNames`: the OpenClaw tools the model could call this turn, after
  policy. Runtime-native tools, such as the Codex shell, are not listed. It is
  absent for runtimes that cannot report it, such as CLI backends.
- `ctx.completedTurn`: `{ sessionId, entryId }` of the transcript entry that
  ended the turn. Pass it as `through` to `api.runtime.subagent.runForkedTurn`
  to review the finished turn in the background. It is absent when the runtime
  recorded no final entry, such as a turn superseded before it finished.
- `ctx.turnTainted` reports turn provenance on `agent_end`, `before_agent_finalize`,
  `before_prompt_build`, `llm_input`, `llm_output`, `before_compaction`, and `after_compaction`.
  `true` means the runtime observed a network-marked tool result or inherited taint;
  `false` means it tracked the turn and observed none so far. `"unknown"` means the
  runtime cannot report a measurement, including when compaction has no turn tracker.
  A missing field on an older host also means `"unknown"`.
  Compare values explicitly (`ctx.turnTainted === true`); `"unknown"` is a truthy string.
  None of the states means the content is safe. Unmarked tool results and the user's
  message can still contain untrusted text. Memory-flush runs inherit taint when
  the source turn was tainted or the sender wasn't the owner. See [memory provenance](/concepts/memory-provenance#freeform-edits-and-quarantine).

`agent_end` is an observation hook. Channel-backed paths generally run
it fire-and-forget after the turn, while local one-shot paths can wait
for the hook promise before process cleanup so trusted plugins can flush
terminal observability or capture state. The hook runner applies a 30 second
default per-handler timeout so a wedged plugin or embedding endpoint cannot
leave the hook promise pending forever. A timeout is logged and OpenClaw continues; it does not
cancel plugin-owned network work unless the plugin also uses its own abort
signal.

Use `model_call_started` and `model_call_ended` for provider-call telemetry
that should not receive raw prompts, history, responses, headers, request
bodies, or provider request IDs. These hooks include stable metadata such as
`runId`, `callId`, `provider`, `model`, optional `api`/`transport`, terminal
`durationMs`/`outcome`, and `upstreamRequestIdHash` when OpenClaw can derive a
bounded provider request-id hash. When the runtime has resolved
context-window metadata, the hook event and context also include
`contextTokenBudget`, the effective token budget after model configuration,
fixed model contracts, and runtime discovery, plus `contextWindowSource` and
`contextWindowReferenceTokens` when a lower cap was applied.

On `model_call_ended`, `errorCategory` is a bounded JavaScript error category
(such as `Error` or `TypeError`), not a provider failure reason. An ordinary
`Error` carrying HTTP 401, 429, or 500 still reports `Error`. Optional
`failureKind` classifies transport-style failures as `aborted`,
`connection_closed`, `connection_reset`, `terminated`, or `timeout`; it does
not provide an HTTP failure classification. The event includes neither HTTP
status nor raw error text, so these fields alone cannot determine whether to
retry or disable a credential.

These provider-call hooks are emitted only by the embedded model-call
path. A harness exposing `llm_input` / `llm_output` does not automatically
expose the same provider-call telemetry. In external harnesses, LLM events
describe adapter-visible input and output, not necessarily the raw provider
request or complete native history.

`before_agent_finalize` runs only when a harness is about to accept a natural
final assistant answer. It is not the `/stop` cancellation path and does not
run when the user aborts a turn. Return `{ action: "revise", reason }` to ask
the harness for one more model pass before finalization, `{ action:
"finalize", reason? }` to force finalization, or `{ action: "continue", reason? }`
(or `void`) to continue.
Handlers have a 15s default budget; on timeout, OpenClaw logs the failure and
keeps decisions from other handlers. With no revision decision (or a `revise`
with neither `reason` nor `retry`), normal finalization continues. Multiple
`revise` reasons are combined; any `finalize` decision overrides revision
requests. This hook requires a finalization integration: the embedded runner
and native hook relay provide it, but the Copilot harness does not dispatch it.
Codex native `Stop` hook invocations are relayed into `before_agent_finalize`,
and the resulting OpenClaw decision is translated back into the native Codex
`Stop` response.

#### Presentation on an accepted final

When `event.supportsFinalPresentation === true`, a handler can return
`{ finalPresentation: MessagePresentation }` with or without an action. Compute
the presentation from this invocation's candidate answer; returning it does not
send a message or force finalization. OpenClaw normalizes it through the existing
presentation model and carries it only with the selected ordinary final reply.
Adapters retain rendering, text fallback, routing and delivery ownership.

The first presentation in hook priority order wins. A revision decision discards
the candidate's presentation, even when the revision budget is exhausted. An
explicit `finalize` decision still overrides revisions under the existing rules;
if it follows a revision, only its own presentation can accompany that decision.
Later handlers cannot change an already-forced finalization. Timeout or failure
does not accept a late handler result.

Support currently covers natural final answers in the embedded runner. It does
not create an answer for an empty, silent, failed, canceled or incomplete turn,
or decorate explicit tool/approval output. The native Codex relay, Copilot and
settled-tool finalization do not advertise this capability. Missing support must
not be treated as successful preparation. The flag describes the finalization
path, not whether the destination renders cards or other structured content.

This contract has no cross-hook staging or preparation tool. Do not use a
session-keyed or run-keyed map to infer the accepted candidate: a run can contain
multiple attempts. A tool-prepared presentation needs a separately supported
execution/attempt association. Existing `reply_payload_sending` hooks still apply
their sequential transformations and cancellation before delivery.

When returning `action: "revise"`, plugins can include a `retry` object to
bound repeated revision requests within a run. The SDK types it through
`api.on("before_agent_finalize", ...)`; its shape is:

```typescript
// Shape of the `retry` field on a before_agent_finalize result.
type FinalizeRetry = {
  instruction: string;
  idempotencyKey?: string;
  maxAttempts?: number;
};
```

`instruction` is appended to the revision reason sent to the harness.
`idempotencyKey` lets the host count retries across equivalent finalize
decisions within a run; without a key, it hashes the instruction.
`maxAttempts` defaults to one extra pass for that key. Use a plugin-specific
key to avoid sharing a budget with another plugin. A harness can apply a
tighter overall revision limit; the embedded runner allows at most three.

Conversation access and prompt mutation have separate permission gates; see
[Permissions and scope](/plugins/hooks#permissions-and-scope) before enabling these hooks.

### Final model request policy

`before_model_request` is an awaited, modifying policy hook on the last step
before a model sees a request. On the embedded runner it sits on the provider
transport and runs once per provider request, including each model call inside
a tool loop and each encode-only transport retry, after provider and config
`onPayload` transforms. For transports that use host request encoding it runs
at final encoding instead. On supported Google video routes, ordinary provider transforms still see placeholders; only the opted-in final policy sees the outgoing video content after media preparation. The returned payload is what the transport hashes,
records for context-retry admission, and sends.

On CLI-backed runtimes such as `claude-cli`, the CLI owns its provider
requests, so the hook runs where OpenClaw hands text to the CLI: once per CLI
turn dispatch (including each recovery retry), and once per input steered into
a live CLI turn. It runs after history reseeding, resume context, and plugin
input text transforms, before image paths are attached.

Embedded compaction runs the same gate. Summary requests and server-side compaction
requests over older history pass through it with `requestKind: "compaction"`, after the
same provider and config `onPayload` transforms as a turn.

Side questions run it too. A `/btw` side question and a plugin session fork
(`api.runtime.subagent.forkSession`) resend the conversation, so each of their provider
requests passes through it with `requestKind: "side_question"`, on embedded and CLI
runtimes. A fork replays the parent's last request before the gate, so a handler that
rewrites the same input the same way keeps the parent's cached prefix. A thrown error
fails the side question.

The event is `{ runtime, requestKind, payload, provider, model, messages, contextSpans? }`:

- `runtime` is `"embedded"` or `"cli"`.
- `requestKind` is `"turn"` for an agent turn (including steered CLI input),
  `"compaction"` for an embedded compaction request, or `"side_question"` for a side
  question or session fork. More kinds may be added; treat an unknown kind like `"turn"`.
- On embedded runs, `payload` is the provider-specific request body. Return
  `{ payload }` to replace it, or return nothing to send it unchanged. Handlers
  run in priority order and each one sees the previous replacement.
- On CLI runs, `payload` is `{ prompt, prependContext?, appendContext? }`: the
  turn or steered prompt text and the runtime context OpenClaw adds around it.
  A replacement must keep that shape with string values; anything else fails
  the dispatch. In-place edits to `payload` are sent too. The system prompt
  and what the CLI does inside its own tool loop are not part of the payload.
  Native harnesses that accept inline images, including Copilot side questions,
  also supply `images`: image content blocks with optional `displayName` values.
  Hooks can replace or remove those images. Text-only CLI requests do not accept
  added images.
- An embedded replacement may rewrite content but not the tool surface, model, or
  Access program. The hook protects `tools`, `tool_choice`, `toolConfig`,
  `functions`, `function_call`, `model`, and `access_programs` at the top level or
  under `config`. It also protects Mistral's `toolChoice` and Google Interactions'
  `generation_config.tool_choice`. Changing a protected field fails the request.
  The check also covers in-place edits to `payload` when a handler returns
  nothing. Tool, model, and Access-program authorization is settled before this
  hook, and provider-hosted tools have no later local gate.
- `messages` is a detached copy of the model-facing history, including
  host-owned metadata such as `__openclaw.senderIsOwner` and input `provenance`
  (for example `kind: "inter_session"` with `sourceSessionKey` on a subagent
  completion). On CLI runs it is the session transcript view with the current
  turn's (or steered input's) user message last. Editing it does not change the
  request. Use that metadata, not text inside a message, to decide sender
  trust.
- `contextSpans`, when present, labels quoted conversation data in embedded
  in-history system updates and serialized compaction history. In a summary
  request, tool results and messages from a recorded non-owner sender are
  labelled as they are rendered. Slicing a span returns the selected summary
  text, including any role label or truncation marker in that entry. Each entry has `containerText` and UTF-16 `start`
  (inclusive) and `end` (exclusive) offsets. Match the carrier against the final
  payload before screening. OpenClaw records the ranges while rendering the
  data, so adjacent runtime instructions are outside the spans. Ordinary
  provider text replacements move the offsets with the quote. A rewrite that
  crosses a quote boundary or copies other text can leave a span unavailable.
  Older updates have no spans. Missing spans do not mean the text is trusted;
  the plugin still receives the full payload.
- Some requests resend history as text, so `messages` does not map one to one
  onto `payload`. A `"compaction"` summary request is the summary call itself:
  the older history is serialized into one user message inside `payload`, and
  `messages` holds only that request, with no per-message sender metadata. A CLI
  `"side_question"` carries the conversation as text inside `payload.prompt`;
  `messages` holds that history with its metadata, followed by the side question.
  Match the host-labelled `contextSpans` against the embedded summary payload.
  For a CLI side question, locate the text in the prompt using the transcript
  metadata.

The hook context carries the usual agent fields (`agentId`, `sessionKey`,
`sessionId`, `runId`, channel and sender fields when known) plus
`modelProviderId` and `modelId`.

A thrown error or a timeout (10 seconds by default) fails the model request;
the original payload is never sent. On CLI runs the CLI is not started for that
turn, and a steered input is refused. A scanner that wants outage passthrough
must catch its own failures and return nothing. If the turn is aborted while a
handler runs, the request is not sent.

The hook is off by default. Enable it per plugin with
`plugins.entries.<id>.hooks.allowModelRequest: true`; bundled plugins need the
same opt-in. Without it the registration is ignored, and Gateway startup logs
and `openclaw plugins inspect <id> --runtime --json` show a diagnostic naming
the key:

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

The opt-in does not replace the other gates: the hook still needs conversation
access and prompt modification, like `before_prompt_build`. It still runs for incognito sessions, as other policy
hooks do; `llm_input` and `llm_output` observations stay suppressed there. With
no handler registered, messages are not copied and nothing is awaited.

This hook changes only the outgoing request. It does not rewrite stored history:
`messages` is a copy, and a value redacted in `payload` stays in the transcript, so it
reaches every later request that is not gated. To keep a value out of history, redact it
when it is written with `tool_result_persist` or `before_message_write`, and use this hook
as the last gate on what leaves.

Scope: embedded agent attempts, embedded compaction, side questions and session forks,
and CLI-backed agent turns. External harnesses such as Codex (including their side
questions), turns that run on cloud workers, compaction a CLI runtime runs itself,
isolated completions, other control operations, tool results a CLI reads inside its own
loop, custom provider transports that bypass both `onPayload` and host encoding, and
provider-hosted tool results that never return to the client are not intercepted.

### Session extensions and next-turn injections

Workflow plugins can persist small JSON-compatible session state with
`api.session.state.registerSessionExtension(...)` and update it through the
Gateway `sessions.pluginPatch` method. Session rows project registered
extension state through `pluginExtensions`, letting Control UI and other
clients render plugin-owned status without learning plugin internals.
`api.registerSessionExtension(...)` still works but is deprecated in favor of
the `api.session.state` namespace.

Use `api.session.workflow.enqueueNextTurnInjection(...)` when a plugin needs
durable context queued for the next prompt build (the top-level
`api.enqueueNextTurnInjection(...)` is a deprecated alias with the same
behavior). OpenClaw drains queued injections before prompt hooks on embedded,
CLI, and harness runtime paths, even when no prompt hooks are registered.
It drops expired entries and entries
whose plugin is inactive or has prompt modification disabled. `idempotencyKey`
deduplicates unexpired pending entries for the same plugin and session; the
key can be reused after consumption. Drained entries are reused across retries
within the active run, but consuming an entry is not a receipt that the model
saw it: a later failure can prevent submission. This is the right hook for
approval resumes, policy summaries, background monitor
deltas, and command continuations that should be visible to the model on the
next turn but should not become permanent system prompt text.

Pass `agentId` with an unscoped `sessionKey`, such as `global`, when multiple
agents are configured. Enqueueing, consumption, and plugin session state stay in
that agent's store; the owner selector is not part of the persisted injection.

Consumption stays bound to the selected stored session. A reset or a conflicting
legacy and qualified identity prevents the drain from consuming another
conversation's queue. Reading or consuming a legacy alias does not rename its
stored session key.

Use `api.session.workflow.steerActiveRun({ sessionKey, text, displayText?, idempotencyKey? })`
to deliver guidance to the session's active run without starting a new turn.
It returns `{ steered: true, runId? }` when the run accepts the text, or
`{ steered: false, reason }` when no run is active, the run is not accepting
steering, or the runtime rejects it. Acceptance does not wait for transcript
commitment. Repeating an `idempotencyKey` within the same active run reuses the
original accepted result without queueing another model input, including when
calls overlap. A key already stored in the session also prevents delivery to a
later run: the host returns `{ steered: true, runId }` when the original
steering receipt is available, or `{ steered: false, reason: "duplicate" }`
otherwise. A duplicate is
a terminal no-op; do not enqueue fallback guidance for it. A rejected attempt
does not reserve the key, so it can be retried.
Internal Codex guidance is appended to the transcript only after native
acceptance. A pre-dispatch rejection leaves no guidance in later model context
and does not prevent retrying the key.

Active steering requires a runtime that exposes guarded steering
(`messageInjectionV2`), such as the built-in OpenClaw runtime or Codex. Runtimes
that expose only unguarded V1 `messageInjection` handles, including the Copilot
harness, return
`{ steered: false, reason: "active runtime does not support guarded steering" }`
without queueing the guidance. The API does not automatically enqueue a later
turn; use the explicit fallback below when needed.

Steering requires `plugins.entries.<id>.hooks.allowPromptModification` (enabled
unless explicitly set to `false`) and a live plugin instance. Disabled prompt
modification returns `steered: false`. Calling `steerActiveRun` from an already
unloaded plugin instance, or disabling or disposing the plugin while the host is
still preparing the steer, rejects the returned promise with an error. Once the
host hands the guidance to the active run, the guarded runtime rechecks the
plugin instance before dispatch, including after transcript persistence, and an
unload detected there returns `steered: false`. Neither path silently drops the
guidance, so handle both the rejection and `result.steered`.
The input remains hidden, plugin-authored internal context, with provenance
`{ kind: "internal_system", sourceTool: "plugin:<id>" }`. It carries no sender or
owner authority and never answers a pending user question. The Control UI alone
shows it as a collapsed **Plugin name guidance** notice with its timestamp;
expanding the notice reveals the guidance without starting a new chat turn.
The notice confirms recorded guidance, not delivery: a runtime can reject steering
after its transcript row has been persisted.
Steering notes are not sent to chat channels or shown in native clients or the TUI.

Use optional `displayText` for an operator-facing note when `text` includes
model-only delivery instructions. The model still receives the original `text`;
only the Control UI notice uses `displayText`. Omit it to display `text` unchanged.
The host records the plugin's display name with the note. Next-turn injections
remain part of the next user message's model prompt, not separate steering notices.
Their captured `modelPromptProjection` is private replay state and is omitted from
all display history and message events; the visible user message stays unchanged.

If the guidance should survive until another turn, fall back to the durable
injection queue when steering is unavailable:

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

Cleanup semantics are part of the contract. Session extension cleanup and
runtime lifecycle cleanup callbacks receive `reset`, `delete`, `disable`, or
`restart`. The host removes the owning plugin's persistent session extension
state and pending next-turn injections for reset/delete/disable; restart
keeps durable session state while cleanup callbacks let plugins release
scheduler jobs, run context, and other out-of-band resources for the old
runtime generation.

Disable cleanup preserves model-locked sessions owned by that plugin's
harness. Restart preserves extension state and pending injections, but can
clear stale promoted top-level session fields.
