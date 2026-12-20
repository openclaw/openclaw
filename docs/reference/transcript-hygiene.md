---
summary: "Reference: provider-specific transcript sanitization and repair rules"
read_when:
  - You are debugging provider request rejections tied to transcript shape
  - You are changing transcript sanitization or tool-call repair logic
  - You are investigating tool-call id mismatches across providers
title: "Transcript hygiene"
---

OpenClaw applies **provider-specific fixes** to transcripts before a run
(building model context). These are **in-memory** adjustments used to satisfy
strict provider requirements. Runtime transcript state stays in SQLite;
provider-specific
assistant-prefill stripping happens only while constructing outbound
payloads.

Scope includes:

- Runtime-only prompt context staying out of user-visible transcript turns
- Tool call id sanitization
- Tool call input validation
- Tool result pairing repair
- Turn validation / ordering
- Thought signature cleanup
- Thinking signature cleanup
- Image payload sanitization
- Blank text-block cleanup before provider replay
- Incomplete reasoning-only length-turn cleanup before provider replay
- User-input provenance tagging (for inter-session routed prompts)
- Empty assistant error/aborted-turn removal before both live requests and provider replay
- Speech-only assistant turn replay as its spoken text

If you need transcript storage details, see
[Session management deep dive](/reference/session-management-compaction).

---

Tool arguments, results, and conversation text are not secret-masked in model
context or persisted transcripts. Reads of `.env` files also preserve their text.
Logging and diagnostic exports retain secret masking; history size limits,
media handling, and provider replay normalization described below still apply.

Previously masked history stays as stored; removed text cannot be reconstructed.
An interrupted private completion from an older release can fail exact-input
retry validation if its committed input was masked. The retry remains rejected
rather than treating different secret values as the same input. Start a new
request after checking the previous attempt's outcome; do not blindly repeat
actions with side effects.

## Delivered command exchanges

Slash commands and their delivered replies from the shared dispatcher are ordinary
conversation messages, not runtime-only prompt context. Native command menus,
button selections, and acknowledgements on Discord and Telegram, Slack
argument menus, and Mattermost model pickers are also retained after delivery.
Login device codes, pairing codes, login URLs, and sensitive `/config set` or `/debug set` values
(including nested object assignments) are redacted before appending the exchange.
These rows remain available to later provider requests and chat history without rewriting earlier
rows. `/btw` and `/side` remain ephemeral.

## Delivered automation results

Canonical `openclaw` / `automation-result` rows stay assistant rows in the
transcript and in chat history. Model context gets each one as a labelled user
message instead: an `[OpenClaw background result]` line says the agent sent the
text to the user from a separate background run, the user saw it, and it is a
record, not a new request. The original text follows the label. When the row
records its source, the label names it as quoted data: the scheduled job id, a
subagent, or the session whose turn sent the message (for example a `message`
tool send from an isolated session). Rows without a recorded source keep the
generic label. The label uses only facts stored on the row, so the projection is
the same for a row on every request.

The model never produced these rows in this conversation, and nothing in the
conversation prompted them. Replayed as assistant turns, a run of consecutive
hourly automation results looked like the model's own spontaneous habit, and the
model continued it with fabricated future reports. The same projection runs
before history assembly, at provider dispatch, and in exact-replay facts, and it
runs before turn merging, so a result can never merge into an assistant turn on
any route. Sessions that already hold results get one prompt-cache miss when
this projection first applies.

The historical duplicate filter still removes marker-free delivery mirrors. It
never removes an automation result, even when its text matches the preceding
assistant reply.

## Failed attempts and recovery

Failed attempts keep their original content, error, and usage in the append-only
transcript. Recovery can hide failed streamed output without rewriting those rows.

Model projection drops empty error/aborted turns and failed tool-call frames with
no completed result before both live requests and cold replay. When a failed frame
has completed tool work, projection retains the completed calls and their signed
thinking, omits unfinished calls and partial text, and uses a replayable stop reason.
The stored failure and billing facts remain unchanged. This uses existing
assistant-row shapes and requires no database migration.

Responses item-conflict recovery receipts survive discarded failed or silent
assistant content as empty replay rows. The transport consumes their metadata
without sending an empty assistant message, preserving the repaired identity
boundary after a failed retry or session reopen.

Direct Anthropic Messages append-only replay also keeps failed and recovered
assistant frames separate, along with consecutive user turns. Strict routes
retain their role-merging behavior.

User-row merging happens at submission, after the current input is resolved.
Runtime-context carriers and operator updates remain separate from user input,
preserving their authority and cache boundaries. Bedrock Converse still merges
all adjacent user rows to satisfy its alternation requirement, including `/btw`
requests. History limits count adjacent input rows as one turn on merging routes.

## Global rule: runtime context is not user transcript

Runtime/system context can be added to the model prompt for a turn, but it is
not end-user-authored content. OpenClaw keeps a separate transcript-facing
prompt body for Gateway replies, queued followups, ACP, CLI, and embedded
OpenClaw runs. Stored visible user turns use that transcript body instead of
the runtime-enriched prompt.

For a runtime-only turn with no user text, the embedded runner marks its synthetic
continuation as hidden internal-system input. It remains in model history so cold
replay preserves the original request prefix, but it is not human-authored text or
visible chat history. The next real user input persists normally even if prompt
submission fails before the runtime-only turn starts. Existing stored markers are
not rewritten.

Compaction and saved CLI session notes exclude the reserved
`openclaw.runtime-context` custom message type, including older entries without
carrier metadata and entries that opt out of provider replay. Provider carrier
metadata controls replay authority; it does not make private context eligible
for summaries or saved notes. Existing transcripts receive this filtering when
read, without rewriting stored history.

For legacy sessions that already persisted runtime wrappers, Gateway history
surfaces apply a display projection before returning messages to WebChat,
TUI, REST, or SSE clients.

---

## Where this runs

The embedded runner selects and applies transcript policy:

- Policy selection: `src/agents/transcript-policy.ts`
  (`resolveTranscriptPolicy`, keyed on `provider`, `modelApi`, and `modelId`)
- Sanitization/repair application: `sanitizeSessionHistory` in
  `src/agents/embedded-agent-runner/replay-history.ts`

Legacy JSONL validation and import belong to `openclaw doctor --fix`; the
embedded runner does not repair or reopen file-backed runtime transcripts.

---

## Global rule: image sanitization

Image payloads are always sanitized to prevent provider-side rejection due to
size limits (downscale/recompress oversized base64 images). When an image backend
is available, replay also checks that each retained image can be decoded. A
corrupt image becomes an `omitted image payload` note; valid images, surrounding
text, and tool errors remain intact. A successful reply does not repair the
original stored image bytes, so failed checks are never remembered and a corrupt
image stays omitted on every replay. Successful outcomes (verified as-is, or the
downscaled replacement) are cached in process by content digest and limits,
bounded to 16 MiB, so later turns reuse them instead of decoding the same bytes
again.
Image-free content from immutable transcript publications reuses its cleanup
result for the same replay policy. New or mutable content is still inspected;
image-bearing content always goes through the image sanitizer, so unavailable
backends and failed checks remain retryable. These weakly keyed results expire
with their source content and do not change stored transcript bytes.
This also helps
control image-driven token pressure for vision-capable models: lower max
dimensions reduce token usage, higher dimensions preserve detail.

Implementation:

- `sanitizeSessionMessagesImages` in
  `src/agents/embedded-agent-helpers/images.ts`
- `sanitizeContentBlocksImages` in `src/agents/tool-images.ts`
- Max image side is configurable via `agents.defaults.imageMaxDimensionPx`
  (default: `1200`)
- Unsigned blank user and assistant text blocks are removed during replay.
  Blank assistant text with a provider replay signature is retained byte-for-byte,
  including whitespace-only messages, so later reasoning keeps its
  original request prefix and item order.
  Assistant turns that become empty are dropped unless they own opaque
  provider replay state; user turns that become empty receive a non-empty
  omitted-content placeholder. Tool-result text, including blank blocks, is
  preserved for each provider's transport to encode consistently across turns.

---

## Global rule: malformed tool calls

Assistant tool-call blocks missing both `input` and `arguments` are dropped
before model context is built. This prevents provider rejections from
partially persisted tool calls (for example, after a rate limit failure).

Completed call/result pairs remain history when their tool is disabled, removed,
or unavailable in the current catalog. Their names still require valid syntax;
malformed calls, ambiguous pairing, and synthetic missing-result repairs do not
grant this exception. Replaying a completed pair does not advertise or authorize
the tool for a new call.

Implementation:

- `sanitizeToolCallInputs` in `src/agents/session-transcript-repair.ts`
- Applied in `sanitizeSessionHistory`
  (`src/agents/embedded-agent-runner/replay-history.ts`)

---

## Global rule: oversized saved tool arguments

OpenClaw bounds each saved tool call's replayed arguments to 1,048,576 Unicode characters across model providers.
This changes only the outbound model context. Saved chat history and call/result pairing stay intact.

Responses replay first compacts oversized JSON formatting and string escapes, preserving number literals and whitespace inside strings.
If the arguments still exceed the limit, OpenClaw replaces them with a visible `[Saved tool arguments omitted ...]` marker.
The marker tells the model to use the paired tool result and avoid repeating completed actions.
You can continue the same chat without resetting it. The original arguments remain in saved chat history.
Rewritten Responses calls omit their immutable provider item ID while retaining the call ID and its result.

Implementation: `packages/ai/src/tool-arguments-replay.ts`, shared by the library and host replay projections.

---

## Global rule: tool result pairing

The live runner rewrites a provider ID that repeats an earlier call, keeping IDs
unique across responses within an embedded run attempt, including after compaction.
Persisted older transcripts still use occurrence-based pairing.

Tool results are paired to tool-call occurrences within each assistant turn before
provider-specific call IDs are rewritten. Provider-generated IDs may repeat on later
turns, so a result adjacent to a repeated call stays with that occurrence. A displaced
result is moved only when exactly one unresolved occurrence can own it; ambiguous
extras are dropped and missing occurrences receive synthetic error results.

Synthetic missing results tell the model that the outcome is unknown: retry only
read-only operations or operations safe to repeat, and verify current state before repeating an
operation that may have had side effects. Responses-family transports retain
their `aborted` placeholder. Neither placeholder proves that the tool did not run.

Implementation: `sanitizeToolUseResultPairing` in
`src/agents/session-transcript-repair.ts`

When switching models, provider replay moves delayed asynchronous tool results
next to their originating call before removing the source model's async metadata.
Call and result IDs are trimmed before matching, so surrounding whitespace does
not turn a real result into a synthetic missing-result error. This projection
runs in `packages/ai/src/transcript-transform.ts` and leaves stored history intact.

Chat Completions replay represents unavailable historical calls as assistant text
without adding those tools to the current catalog. Non-native results are sent
as a separate user-role data message, explicitly labeled as tool output rather
than human instructions or approvals. Results use JSON lines to retain call IDs,
names, and output boundaries, including outputs containing newlines or quotes.
Native results stay contiguous before that message, and result images share its
input carrier when present. This preserves the results without ending a tool
continuation on assistant prefill. Stored history is not changed.

---

## Global rule: incomplete or silent reasoning-only turns

Assistant turns are omitted from the in-memory replay copy when they contain
only thinking or redacted-thinking content after either of these events:

- The provider output limit ends the turn with incomplete reasoning state.
- Silent-reply cleanup removes the turn's only visible `NO_REPLY` text.

The silent-reply cleanup prevents hidden reasoning from merging into a later
assistant tool-use turn when strict providers rebuild the conversation.

Empty length turns remain unchanged, as do length turns with visible text,
tool calls, or unknown content blocks. Silent-reply turns with tool calls or
unknown content blocks also remain unchanged. Stored transcripts are not
rewritten.

An assistant turn with no visible text or tool calls but recorded speech
(`openclawDelivery.tts.text`) replays that speech as its text, so later turns
still see the answer. Stored transcripts are not rewritten.

Implementation: `normalizeAssistantReplayContent` in
`src/agents/embedded-agent-runner/replay-history.ts`

---

## Global rule: inter-session input provenance

When an agent sends a prompt into another session via `sessions_send`
(including a delayed reply delivered to the requester), OpenClaw persists the
created user turn with `message.provenance.kind = "inter_session"`.

OpenClaw also prepends a same-turn `[Inter-session message] ... isUser=false`
marker before the routed prompt text so the active model call can
distinguish foreign session output from external end-user instructions. This
marker includes the source session, channel, and tool when available. The
transcript still uses `role: "user"` for provider compatibility, but the
visible text and provenance metadata both mark the turn as inter-session
data.

During context rebuild, OpenClaw applies the same marker to older persisted
inter-session user turns that only have provenance metadata.

---

## Provider matrix (current behavior)

**OpenAI / OpenAI Codex**

- Image sanitization and the global saved-argument bound above.
- Drop orphaned reasoning signatures (standalone reasoning items without a
  following content block) for OpenAI Responses/Codex transcripts, and drop
  replayable OpenAI reasoning after a model route switch.
- Preserve replayable OpenAI Responses reasoning item payloads, including
  encrypted empty-summary items, so manual/WebSocket replay keeps required
  `rs_*` state paired with assistant output items.
- SDK Responses replay uses the storage privacy shape and a fixed field order:
  summaries are empty, cleartext reasoning content is omitted, and completed
  ciphertext remains unchanged across live continuation and transcript reload.
  A provider's empty `content: []` reasoning container is preserved across
  transcript reload so reopening a session does not change its cached prefix;
  an absent container stays absent.
  Native ChatGPT Responses retains its upstream Codex payload semantics.
- SDK Responses streams normalize fresh reasoning signatures before returning the
  completed assistant message, so live continuation and transcript storage use
  the same terminal response item's signature bytes, even if `output_item.done`
  carried different ciphertext. Async tool prefixes wait for terminal reasoning
  settlement before persistence. If the stream errors, aborts, or ends without a
  terminal response, already-completed async calls are still delivered, using the
  `output_item.done` reasoning snapshot when no terminal snapshot was received.
  Encrypted reasoning bytes, executable tool arguments, and previously approved
  history remain unchanged.
- Successful SDK Responses completions omit absent error fields. The session
  owner attaches run metadata to fresh assistant and tool-result history before
  persistence, so the next tool step and transcript reload retain the same run
  envelope. This internal metadata is not sent in Responses tool outputs.
- Native ChatGPT Codex Responses follows Codex wire parity by replaying
  prior Responses reasoning/message/function payloads without prior item
  IDs while preserving session `prompt_cache_key`.
- OpenAI Responses-family replay preserves a valid `call_*` ID on both the tool
  call and its result, even when its function-call item ID needs normalization.
  Malformed call IDs are derived from the full pair to keep repeated calls distinct.
  When an assistant turn lacks preceding reasoning with an `rs_*` ID, the transport
  omits its `fc_*` item IDs from the outbound payload without changing the
  transcript's tool-call or tool-result IDs.
- Tool result pairing repair may move real matched outputs and synthesize
  Codex-style `aborted` outputs for missing tool calls.
- No turn validation or reordering; no thought signature stripping.

**OpenAI-compatible Chat Completions**

- Historical calls to tools absent from the outgoing catalog, including tools whose
  schemas were rejected, replay as assistant text together with their results.
  The model still sees errors such as `Tool session_status not found`. Declared
  calls, and calls to Tool Search directory tools that a direct call hydrates,
  retain native tool protocol, with their results kept together in mixed
  batches. This deterministic request projection leaves stored history unchanged.
- Historical assistant thinking/reasoning blocks are stripped before replay
  so local and proxy-style OpenAI-compatible servers do not receive
  prior-turn reasoning fields such as `reasoning` or `reasoning_content`.
- Current same-turn tool-call continuations keep the assistant reasoning
  block attached to the tool call until the tool result has been replayed.
- Custom/self-hosted model entries with `reasoning: true` preserve replayed
  reasoning metadata.
- Custom Completions model entries that omit `reasoning` also keep streamed
  reasoning and replay it under its streamed field name to the same provider
  and model; model switches convert it like `reasoning: true` history. Entries with explicit `reasoning: false` strip it as above.
- Provider-owned exceptions can opt out when their wire protocol requires
  replayed reasoning metadata.

**Google (Generative AI / Gemini CLI / Antigravity)**

- Tool call id sanitization: strict alphanumeric.
- Tool result pairing repair and synthetic tool results.
- Turn validation (Gemini-style turn alternation).
- Google turn ordering fixup (prepend a tiny user bootstrap if history
  starts with assistant).
- Antigravity Claude: normalize thinking signatures; drop unsigned thinking
  blocks.

**Anthropic / Minimax (Anthropic-compatible)**

- Prefix-binding Claude models persist runtime-context carriers
  as hidden custom messages immediately after their user turn and replay them in
  place. Inline inbound metadata on older user turns is also retained. This
  model-scoped append-only policy includes Bedrock, Vertex, and Foundry routes.
  Agent core marks carriers with typed runtime-context metadata on a user-role
  compatibility message. Provider adapters project the message at the strongest
  authority their protocol supports; Anthropic-family and external plugin adapters
  retain the labeled user representation, while OpenAI-compatible adapters use
  system or developer authority.
  Every Claude model binds the prefix except a closed list of older generations
  (Claude 3, Claude 4.x, Opus 5, Sonnet 5, Fable 5, Mythos 5, Mythos Preview), so
  newly released Claude models, such as Fable 5.2, are prefix-binding without an
  OpenClaw update.
  Carriers are excluded from chat history and compaction summarization. Those
  older Claude models and Anthropic-compatible models keep transient carriers, avoiding
  repeated cache-read charges and context use for old carriers when nothing binds
  the prefix.
- Tool result pairing repair and synthetic tool results.
- Turn validation (merge consecutive turns to satisfy strict
  alternation). For prefix-binding models on the Messages API, append-only replay keeps
  consecutive user and assistant turns separate, preserving per-turn timestamps
  and failed/recovered boundaries; Bedrock Converse still merges them.
- Trailing assistant prefill turns are stripped from outgoing Anthropic
  Messages payloads when thinking is enabled, including Cloudflare AI
  Gateway routes.
- Pre-compaction assistant thinking is dropped before provider replay when a
  session has been compacted, including the in-flight tool turn a mid-turn
  compaction keeps. On prefix-binding models, compaction changes the signed
  prefix (summarized content replaces the original), so replaying the original
  signatures can cause Anthropic to reject the request with "Invalid signature
  in thinking block". Every later request replays those turns the same way.
- Thinking blocks with missing, empty, or blank replay signatures are
  stripped before provider conversion. If that empties an assistant turn,
  OpenClaw keeps turn shape with non-empty omitted-reasoning text.
- Older thinking-only assistant turns that must be stripped are replaced
  with non-empty omitted-reasoning text so provider adapters do not drop
  the replay turn.

**Amazon Bedrock (Converse API)**

- Empty assistant stream-error turns and legacy fallback placeholders are dropped
  from the in-memory replay copy. This avoids invalid empty ContentBlocks and
  synthetic assistant prefill without rewriting the stored transcript.
- Zero-usage empty stop turns are dropped too; billed silent replies and errors
  with real assistant content retain their existing replay handling.
- Pre-compaction assistant thinking is dropped before Converse replay when a
  session has been compacted, for the same reason as Anthropic above.
- Claude thinking blocks with missing, empty, or blank replay signatures
  are stripped before Converse replay. If that empties an assistant turn,
  OpenClaw keeps turn shape with non-empty omitted-reasoning text.
- Older thinking-only assistant turns that must be stripped are replaced
  with non-empty omitted-reasoning text so the Converse replay keeps
  strict turn shape.
- Replay filters OpenClaw delivery-mirror and gateway-injected assistant
  turns.
- Image sanitization applies through the global rule.

**Mistral (including model-id based detection)**

- Tool call id sanitization: strict9 (alphanumeric, length 9).

**OpenRouter Gemini**

- Thought signature cleanup: strip non-base64 `thought_signature` values
  (keep base64), except serialized `reasoning.encrypted` details on tool calls,
  which replay as `reasoning_details` so stored history matches the request
  that first sent them.

**OpenRouter Anthropic**

- Trailing assistant prefill turns are stripped from verified OpenRouter
  OpenAI-compatible Anthropic model payloads when reasoning is enabled,
  matching direct Anthropic and Cloudflare Anthropic replay behavior.

**Everything else**

- Image sanitization and the global saved-argument bound above.

---

## Historical behavior (pre-2026.1.22)

Before the 2026.1.22 release, OpenClaw applied multiple layers of transcript
hygiene:

- A **transcript-sanitize extension** ran on every context build and could:
  - Repair tool use/result pairing.
  - Sanitize tool call ids (including a non-strict mode that preserved
    `_`/`-`).
- The runner also performed provider-specific sanitization, which
  duplicated work.
- Additional mutations occurred outside the provider policy, including
  stripping `<final>` tags from assistant text before persistence, dropping
  empty assistant error turns, and trimming assistant content after tool
  calls.

This complexity caused cross-provider regressions (notably
`openai-responses` `call_id|fc_id` pairing). The 2026.1.22 cleanup removed
the extension, centralized logic in the runner, and made OpenAI **no-touch**
beyond image sanitization.

## Related

- [Session management](/concepts/session)
- [Session pruning](/concepts/session-pruning)
