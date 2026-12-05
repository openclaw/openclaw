---
summary: "How OpenClaw summarizes long conversations to stay within model limits"
read_when:
  - You want to understand auto-compaction and /compact
  - You are debugging long sessions hitting context limits
title: "Compaction"
---

As a conversation nears the model’s token limit (its context window), OpenClaw **compacts** older messages so the chat can continue.

## How it works

1. Older conversation turns are summarized into a compact entry.
2. The summary is saved in the session transcript.
3. Recent messages are kept intact.

The Control UI shows **Compacting**, then **Compacted context**, alongside nearby tool activity. Collapsed summaries omit operation counts. Expand **Worked** to find compactions; manual compaction while idle appears on its own. Expand a row for tokens saved and percentage reduction when both counts are available.

Compaction moves splits outside tool blocks to keep assistant calls with their matching `toolResult` entries and preserve the recent unsummarized messages.

Compaction and branch summaries omit an edit or write from modified-file metadata when its matching tool result explicitly reports `changed: false`. An earlier change to the same path remains recorded. Missing results and errors without that explicit outcome remain conservative: an error alone does not prove that no file changed.

Built-in compaction summarizes the older history in one model request, whatever the size of the session or the context window. A split turn adds one request for the turn prefix, and a failed safeguard quality audit adds one request per corrective attempt. Each request's conversation input is capped at 160,000 characters (about 40,000 tokens), or less when the summarizer's own context window is smaller. A larger history is filled in this order: the newest messages verbatim, in half of that budget; your older messages, which carry the asks, decisions and corrections, in a quarter, each trimmed to at most 2,000 characters and spread evenly across the history when they do not all fit; the oldest messages, in a tenth; and evenly spaced runs of the remaining messages, trimmed to 6,000 characters each. Each gap is marked with the number of messages left out, and the summarizer is told not to guess their content and to keep the previous summary's facts. Chinese, Japanese, and Korean (CJK) characters count by their approximate token weight. The bound applies to the summarizer input only; the transcript keeps every message.

Ordinary long tool results use a 2,000-character summary-input projection, including an explicit truncation marker. It keeps the beginning and end so terminal result codes survive. When a history exceeds the summary input cap, tool results older than the newest messages use a 500-character projection instead, which leaves room for more of your messages and the assistant's replies. Existing diagnostic-preservation rules stay in place, and short results pass through unchanged. Text in the omitted middle can still be lost; the full result remains in the transcript.

The full conversation history stays on disk. Compaction only changes what the model sees on the next turn.

Compaction loads the complete current context: the latest reset or compaction boundary, its retained messages and previous summary, and the following history. Obsolete history before that window stays on disk without being loaded again, even when daily resets or `/new` keep the same session ID. The history hydration byte limit for ordinary turns does not clip compaction input; the summarizer's existing input budget still applies.

Recovery keeps a bounded copy of the active human request in the summary, including across repeated compactions after its original message leaves the current context. Internal updates retain their source labels without replacing that request; newer human steering can update it. An independent internal run does not revive completed human work. An admitted input that has not been processed must remain intact.

OpenAI Responses native compaction and checkpoint replay follow
[context-engine compaction ownership](/concepts/context-engine#provider-compaction-ownership),
including legacy defaults, explicit opt-in, and handling of preexisting checkpoints
when switching engines.

For direct OpenAI API-key sessions, the `/responses/compact` endpoint can return
a canonical window of retained messages followed by an encrypted checkpoint.
OpenClaw preserves that entire window, including retained assistant messages,
for the next request and after a restart. The provider chooses which messages
remain; it does not have to retain every original user message. See
[OpenAI server-side compaction](/providers/openai/advanced).

Built-in summarization rejects responses cut short by the model's output token limit,
even when they contain summary text. In `mode: "default"`, automatic compaction
retries invalid summary output once; manual compaction reports the failure without
retrying. If no valid summary is produced, the original history remains in context
and no compaction entry is written. Branch navigation also rejects truncated
summaries and leaves the current branch unchanged.

If the summary output budget is exhausted without visible text, a reasoning model may have spent the allowance on thinking. Set `agents.defaults.compaction.thinkingLevel` to `"off"` if the model supports it, or use `agents.defaults.compaction.model` to select a model that can summarize within the available output budget. The error identifies the selected model, the summary allowance, and the model's configured `maxTokens`. The summary allowance is also limited by compaction's reserved budget, so increasing `maxTokens` alone may not raise it.

Built-in summarization receives text, not image pixels. Omitted images and other non-text input receive markers such as `[image data omitted from summary input]`, without claiming that a model processed the data. The first eight affected messages receive at most two fixed markers each; further omissions receive one aggregate statement. These additions, including newly retained role labels and separators, total at most 847 UTF-8 bytes per summarizer request and count toward token estimates. Existing text is not capped by this omission budget. Custom compaction providers still receive the original message content.

<Note>
New configs default `agents.defaults.compaction.mode` to `"safeguard"` (stricter guardrails, summary quality audits). Set `mode: "default"` explicitly to opt out.
</Note>

With the built-in safeguard quality guard enabled, OpenClaw budgets the final
summary using a CJK-aware token estimate, then checks its structure, pending asks,
and exact identifiers. Failed checks get only the configured number of corrective
attempts. If those attempts are exhausted, or required facts cannot fit, OpenClaw
stores the best available generated summary so the session can continue. A failed
corrective generation can also reuse an earlier summary.

When a checkpoint only needs to copy recent turns, the safeguard skips the model
call if those turns fit. If the checkpoint budget would cut that copy, it asks
the model to summarize the source messages instead.

This fallback is deliberately lossy. It keeps generated facts in a structured body
and tries to retain the latest request context, exact identifiers, split-turn
progress, and recent turns. If they cannot fit, it drops the longest identifiers
first, then relaxes required-fact retention. Older details, identifiers, and pending
requests may therefore leave the model context. The compaction entry records
`details.qualityDegraded`, `/status` shows the degraded state, and a visible warning
suggests `/new` or a larger model. This warning appears even when `notifyUser` is
`false`.

If no summary was generated, a generation, model-resolution, or credentials failure
keeps the original history. Caller-initiated cancellation is always respected.
A configured compaction provider that fails or returns an empty result, including
a provider-local timeout without caller cancellation, falls back to the built-in
summarizer. Automatic compaction also has a separate timeout fallback that can
commit without a generated summary; see [Auto-compaction](#auto-compaction).

## Auto-compaction

Auto-compaction is on by default. It runs when the session nears the context limit, or when the model returns a context-overflow error (in which case OpenClaw compacts and retries).

Built-in client maintenance starts at the smaller of 85% of the active window
and the window minus its compaction reserve. A 1,000,000-token window therefore
starts maintenance at 850,000 tokens, while the summary reserve stays 20,000.
During tool loops, completed provider usage triggers this maintenance before the
next request. The request boundary also checks projected occupancy, including
new tool results, against the full window even when proactive compaction is
disabled. It stops an over-window submission and uses the existing safe recovery
path. Native Codex and Claude CLI keep their own compaction policies.

If tool-result trimming cannot change the saved context, recovery falls through
to compaction instead of retrying the same oversized request. Same-turn retries
reuse the recorded keyed input and its runtime context, preserving completed tool
results without appending another continuation prompt. Recovery estimates count
only tool-result text the transcript owner can trim; context-engine projections
that are absent from the saved transcript require compaction.

Scheduled turns in an existing session use the same built-in request checks.
Their context totals update during requests and after completion even when the
automation preserves the conversation's displayed model and billing snapshot.

Preflight uses published context totals, falling back to a bounded recent usage
tail or the same bounded context view used by the runtime. Missing usage does not
trigger a second accounting pass over the entire conversation history.

In the built-in runtime, automatic compaction runs at normal request boundaries,
including between completed tool rounds. It starts when the known or projected
request occupancy reaches the smaller of the reserve-based prompt budget and 85%
of the context window (rounded down), the same trigger as client maintenance.
For a 500,000-token window with a 20,000-token reserve, that means 425,000
tokens, not 480,000. The remaining headroom holds new tool results and the
summary request itself. Native ChatGPT
sign-in uses V2 compaction there; every other route sends a
[warm request](#warm-request-compaction). The complete outgoing request must
still fit the model window: a single large pending message or tool result can
consume the remaining headroom before a safe boundary, in which case OpenClaw
keeps the existing client-side fallback rather than dropping pending content.
Manual `/compact` and overflow recovery keep their existing behavior.

After a tool batch has fully settled, the request boundary can defer soft
compaction for one ordinary model call so the agent can answer from the intact
history. This requires the larger of the outgoing and maintenance input estimates
plus the full output allowance to fit within the effective context window. There
is at most one such deferral per turn, including retries. If the model requests
more tools, compaction is reevaluated at the next boundary. Unfinished tool work,
hard overflow, and insufficient output headroom do not qualify.

If the provider rejects a request after tool calls have completed, the built-in runtime can compact and continue from their recorded results. It keeps the current model and account, preserves the original request, and does not replay completed actions. This recovery requires settled tool results; pending tools, approvals, cancellation, and a tool that intentionally ended the turn retain their normal handling. If a Gateway restart later interrupts that continuing run, recovery preserves the accepted input even when compaction has summarized it.

For OpenAI-compatible Chat Completions, an automatically context-capped response that ends with `length` also enters this recovery. OpenClaw withholds the incomplete candidate and its tool calls until the finish reason is known. This buffering is bounded; an oversized response resumes ordinary streaming and retains its normal `length` result. Explicit output limits retain their normal behavior.

Before automatically reducing the output budget for an OpenAI-compatible tool request, OpenClaw uses a minimum output budget equal to one eighth of the model’s declared maximum output, bounded between 16 and 2,048 tokens. If that minimum cannot fit, compaction runs before the request is sent. Requests without active tools keep the 16-token floor, and explicit output limits that fit remain valid.

Overflow recovery trims tool results within the current model-context window. Older messages and reset boundaries remain in retained history without being copied into new transcript entries.

Before using the Responses compact endpoint, OpenClaw checks that its input fits
the model and request window. Oversized input goes directly to the bounded client
summarizer. If the endpoint still reports context overflow during automatic
compaction, OpenClaw logs the reason and commits a deterministic reduction without
another model request. Recent turns and the pending request stay in context;
older messages remain in saved history. Manual `/compact` keeps trying the bounded
client summarizer after an endpoint failure.

If overflow recovery cannot make the prompt fit, the failed reply suggests `/reset`, `/new`, or a larger-context model. If the recovery compaction itself fails, for example because the summary model errors or times out, the reply says so and suggests trying again or running `/compact`. The Control UI shows this guidance in Details and keeps it in saved chat history. For a single oversized prompt, shorten the prompt before resending it in a new session.

Stopping or timing out a run also stops its overflow or timeout recovery. The built-in OpenClaw runtime does not start further recovery hooks, maintenance, transcript truncation, or retries after cancellation. Cancellation is not rollback: a compaction that already completed remains in the transcript and is still counted, without sending a late reply. The context estimate follows the latest model or compaction observation; billing totals remain separate.

If an automatic compaction's summary times out while the turn is still active (the summary deadline expires, or the provider answers HTTP 408 or 504) and no earlier summary can be reused, OpenClaw commits that compaction without a summary instead of ending the turn. It keeps the same recent messages verbatim, including complete tool calls and results, the pending request, and a split turn's original request, carries the previous summary forward, and notes how many older messages were removed. The reply then continues, and the next turn does not wait for the same summary again. Gateway logs record `[compaction-diag] fallback ... reason=timeout summary=deterministic`; no chat notice is added. A timed-out summary does not move to the model fallback chain, because each extra model could add another full timeout window to the wait. Stop and run timeouts always cancel recovery. Manual `/compact` and other summarizer errors keep reporting the failure when no earlier summary can be reused.

This applies in safeguard mode too: older facts that were never summarized leave the model context, and later compactions do not bring them back, because each one starts from the previous compaction boundary. The transcript still keeps every message for history and explicit retrieval. Without this exception, every following turn would wait out the same timeout and the session would stay unusable.

The built-in OpenClaw runtime performs required checkpointing and compaction before inference. This includes helper-completion and approval-follow-up turns; their user-facing model selection remains unchanged. In persistent Gateway sessions, optional memory flushing and compaction wait until reply delivery has settled and its foreground owner has closed. That work uses a separate session owner and the turn's remaining time. A new message cancels and settles optional work before reading the session for its own inference.

One-shot `openclaw agent --local` commands skip optional post-turn work; the next command performs required maintenance before inference. Generic CLI backends keep their existing synchronous host compaction, and native runtimes retain their own compaction policy. Optional maintenance failures are logged without replacing an already completed reply. Cancellation, restart, or a replaced session still fences active writers.

Set `agents.defaults.compaction.enabled: false` to disable proactive threshold compaction and optional maintenance in the built-in runtime. Overflow-recovery compaction and manual `/compact` remain available.

You will see:

- `embedded run auto-compaction start` / `complete` in normal Gateway logs.
- `🧹 Auto-compaction complete` in verbose mode.
- `/status` showing `🧹 Compactions: <count>`.

<Info>
Before compacting, OpenClaw automatically reminds the agent to save important notes to [memory](/concepts/memory) files. This helps preserve durable context.
</Info>

<AccordionGroup>
  <Accordion title="Overflow error patterns OpenClaw recognizes">
    OpenClaw matches dozens of provider-specific overflow error strings (Anthropic, OpenAI, Bedrock, Gemini, Ollama, OpenRouter, and more). Common examples:

    - `request_too_large`
    - `context length exceeded`
    - `input exceeds the maximum number of tokens`
    - `input token count exceeds the maximum number of input tokens` (Bedrock)
    - `input is too long for the model`
    - `` `inputs` must have less than N tokens `` and `` `inputs` tokens + `max_new_tokens` must be <= N `` (Hugging Face TGI; output-only `max_new_tokens` limits do not trigger compaction)
    - `ollama error: context length exceeded`

  </Accordion>
</AccordionGroup>

### Warm request compaction

On routes other than native ChatGPT sign-in, the boundary sends the summary
request as the session's next normal request: the same system prompt, tools,
request parameters, cache markers and every earlier message, plus one appended
user item with the summary instructions. The provider reads its warm prompt
cache, so compaction costs about as much as one cached turn instead of a
separate summarizer request, and the model summarizes the full history rather
than a bounded sample. In safeguard mode this summary is the first attempt; the
quality audit still applies and its corrective attempts use the bounded
summarizer. The summary is saved with the usual cut point and retained recent
messages, then the turn continues from the compacted history. A split turn is
summarized in the same single request. On a later turn that restores a text
checkpoint, the boundary estimates the current request without counting the
previous turn’s system prompt a second time.

If the reply calls a tool, stops at the output limit, or has no text, nothing is
saved and the client compactor runs once instead. Sessions whose compaction
belongs to a context engine, a registered compaction provider, or a separate
`agents.defaults.compaction.model`, and memory-flush turns, do not use the
warm request.

## Manual compaction

Type `/compact` in a chat to force compaction when its runtime supports manual
compaction. In the built-in OpenClaw runtime, add instructions to guide the
summary, as in the example below. When manual compaction is available in native
Codex sessions with Codex login or an API key, use bare `/compact`; focus
instructions are not passed to Codex. Native Codex sessions using
[Sign in with ChatGPT](/providers/openai/authentication) support automatic
compaction, but cannot run manual `/compact`.

```text
/compact Focus on the API design decisions
```

If a turn is active, `/compact` gives it up to 60 seconds to finish before
cancelling it and waiting up to 15 more seconds for it to stop. When cancellation
succeeds, the command's reply asks you to resend the interrupted request, including
when the run is still stopping and compaction cannot proceed.

On channels such as Telegram, `/compact` acknowledges the incoming command before
interrupting an active run or starting compaction, so the channel's five-minute
adoption watchdog does not abort and replay it. Compaction uses `agents.defaults.compaction.timeoutSeconds`
and reports its result in a reply; cancellation still stops the work.

Client-side compaction in the built-in OpenClaw runtime passes focus to both older-history and split-turn-prefix summaries. The host limits operator-provided focus to 800 Unicode code points and escapes it as prompt data before adding it to model requests.

Automatic session title generation runs in the background and does not block manual compaction. Gateway compaction requests promptly refuse admitted turns and accepted queued work. Once foreground admission has ended, a completed reply that is still saving or cleaning up can take up to 15 seconds to settle before the request rechecks the session. In-band commands exclude their own execution from this wait, but still wait for other completed writers.

Client-side manual compaction uses `agents.defaults.compaction.keepRecentTokens` (default: 20,000) as its cut-point budget and keeps that recent tail in rebuilt context.

The session's per-model `contextTokens` cap does not shrink the summarization
model's native `contextWindow`. A small active-input budget still applies to
normal turns, while the summarizer uses its own window to read older history.

When the built-in OpenClaw runtime has prepared the foreground request,
client-side automatic compaction also accounts for its system prompt, tool
schemas, pending input, and output reserve when choosing the retained tail.
It may retain fewer recent messages so the summary and conversation fit together.
Choosing a larger summarization model does not increase the foreground model's
context window. The reserve is a preferred target, not a provider token limit.
If the preferred headroom cannot fit a complete recent message or tool exchange
beside the summary, recovery can spend the output reserve. It must shrink the history and fit the
summary, retained messages, and pending input beside the fixed prompt in the
estimated input window. Recovery preserves the pending user message and keeps
each tool call with its result.
Early required preflight runs before those request facts are available and still
uses history-based sizing; it does not guarantee this preferred headroom.

If fixed instructions and tools alone exceed the model window,
or no further history can be compacted while the prepared request is still too
large, OpenClaw reports the estimated budget components instead of treating the
result as a harmless skip. Use `/context detail` to identify large contributors,
shorten the request, or choose a larger-context model. `/new` clears conversation
history but keeps fixed instructions and tools.

## Configuration

Configure compaction under `agents.defaults.compaction` in your `openclaw.json`. The most common knobs are listed below; for the full reference, see [Session management deep dive](/reference/session-management-compaction).

### Using a different model

The built-in OpenClaw runtime starts compaction with the active session model. Set `agents.defaults.compaction.model` to select a different summarization model. The override accepts a `provider/model-id` string or a bare alias configured under `agents.defaults.models`:

```json
{
  "agents": {
    "defaults": {
      "compaction": {
        "model": "openrouter/anthropic/claude-sonnet-4-6"
      }
    }
  }
}
```

Bare configured aliases resolve to their normalized provider and model before compaction starts. If a bare value matches both an alias and a configured literal model ID, the literal model ID wins. An unmatched bare value remains a model ID on the active provider.

If Gateway configuration reloads while compaction is waiting to start, compaction uses the newly loaded context engine and model settings together. Its requested workspace and transcript stay the same.

This works with local models too, for example a second Ollama model dedicated to summarization:

```json
{
  "agents": {
    "defaults": {
      "compaction": {
        "model": "ollama/llama3.1:8b"
      }
    }
  }
}
```

When unset, compaction starts with the active session model. If summarization fails with a model-fallback-eligible provider error, OpenClaw retries that compaction attempt through the session's existing model fallback chain. The fallback choice is temporary and is not written back to session state. An explicit `agents.defaults.compaction.model` override remains exact and does not inherit the session fallback chain.

If the summarizer refuses the request and that chain has another distinct model,
OpenClaw requests the summary once more from the next model in the chain, with that
model's own credentials. A summary from that model is committed normally, and its
compaction details record that model's `provider/model` as `summaryRoute`; Gateway
logs record `[compaction] summary refused by ...; retrying the summary once on ...`.
The refusing model is never asked again, and the retry never walks further down the
chain.

If there is no other model, or the retry also refuses or fails, built-in compaction
keeps the prepared recent history without another summary request. This applies to
automatic maintenance and `/compact`. A persisted marker records that older messages
were omitted without a new summary; saved history remains intact. A warning always
explains the trim and asks you to resend essential older details, even when ordinary
compaction notices are disabled. If the current request cannot fit, reduce it or use
`/new` and resend the context needed to continue. An explicit
`agents.defaults.compaction.model` has no chain, so its refusals go straight to this
trim.

Preflight compaction also uses that chain when the primary auth profile is already in cooldown. Each candidate must pass auth admission before summarization; a healthy fallback can compact the session without waiting for the primary cooldown to expire.

In safeguard mode, provider timeouts and rate limits from built-in summarization remain eligible for that chain when no earlier summary can be reused. A summary deadline or an HTTP 408 or 504 instead uses the automatic timeout fallback (see [Auto-compaction](#auto-compaction)). Caller cancellation and failed safeguard quality checks do not trigger a model switch.

When a safeguard summary fails for any reason other than a refusal (a timeout,
overload, network error or malformed output), compaction is cancelled and history is
kept. The exception is a compaction that the next request requires, such as a
required preflight compaction before a turn that no longer fits. That compaction
instead keeps the prepared recent history without a summary, as after a refusal,
and the reply continues. It commits on the route that failed rather than trying the
model fallback chain. Channels show the degraded-compaction warning, and the
session status reports degraded history. Without this, every turn in that session
fails with `Preflight compaction required but failed` until the summarizer recovers.

Each failed or cancelled safeguard attempt is saved in the session transcript as an
`openclaw.compaction-attempt` entry with its failure class, whether the compaction
was required, tokens before and outcome. These entries never enter model context.

### Summary size

Client-side compaction keeps at most 16,000 characters in its persisted summary
by default, including preserved recent turns and other summary sections. Set
`agents.defaults.compaction.maxSummaryChars` to change that ceiling, or
`agents.entries.<id>.compaction.maxSummaryChars` to override it for one agent:

```json5
{
  agents: {
    defaults: { compaction: { maxSummaryChars: 48000 } },
    entries: {
      research: { compaction: { maxSummaryChars: 64000 } },
    },
  },
}
```

Both settings accept integers from 1,000 to 200,000. An omitted per-agent setting
inherits the default. This is a ceiling, not a target: the summary still has to
fit the active model's token budget beside instructions, tools, and retained
history. Larger summaries increase context usage and replay cost on subsequent
requests. They do not increase the summarizer's input or output allowance, recover
facts already lost from earlier summaries, or change provider-native compaction.

After the capped summary, client-side compaction appends a deterministic record of
the compacted region, built without a model: recent user-role messages quoted with
their recorded origin, the most-referenced identifiers, and the last assistant
replies, with credential shapes redacted. It has its own budget of up to 6,000
characters (never more than `maxSummaryChars`) outside the summary ceiling. It
shrinks or is dropped when the active model's token budget has no room for it.
Each compaction replaces the previous record instead of summarizing it again.
The same credential redaction applies to every text the summary quotes from the
conversation: preserved recent turns, split-turn context, the latest request, and
extracted identifiers. The stored transcript keeps the original text.

### Identifier preservation

Compaction summarization requests exact opaque identifier retention by default (`agents.defaults.compaction.identifierPolicy: "strict"`). Degraded summaries may omit identifiers that cannot fit. Set `agents.defaults.compaction.identifierPolicy: "off"` to disable the retention guidance. Custom guidance belongs in a compaction provider's `summarize()` implementation.

When a quality audit finds missing identifiers, corrective feedback names only complete values that fit its bounded request and reports how many were omitted. It does not send a cut-off identifier as if it were an exact value.

### Active transcript byte guard

When `agents.defaults.compaction.maxActiveTranscriptBytes` is set, the built-in
runtime triggers local compaction before a run if transcript history reaches
that size. Set a positive byte count or size string such as `"20mb"` to opt
in; `0` or an unset value disables the guard. It does not split raw bytes; it
asks the normal compaction pipeline to create a semantic summary. If compaction
is declined or leaves history over the limit, the turn continues with a bounded
view of recent history. OpenClaw omits the oldest whole turns, keeps tool calls
with their results, and preserves the system instructions and current request.
An oversized historical turn may be omitted in full. This fallback does not
rewrite saved messages or count a failed attempt as successful compaction.
It shows a notice even with compaction notifications disabled; resend any
essential details from omitted history. The bound applies to selected history,
not the fixed instructions, tool definitions, or current request.

For direct Anthropic API-key routes, cleared turn-scoped runtime-context contents
do not contribute to compaction pressure or the fallback window. Saved replay
remains append-only. Event envelopes and history outside the bounded accounting
read still count conservatively. The separate history hydration limit continues
to count raw serialized bytes.

Manual compaction also reports `transcript_bytes` pressure to the context engine
when the configured positive threshold is reached and automatic compaction is
enabled. This lets an owning engine apply the same byte-pressure policy during
manual recovery as during preflight.

The built-in runtime suppresses repeated unsuccessful byte compaction until
the session or limit changes, history shrinks below the limit, or it grows by
another full threshold. Retained history remains available; this is not a
storage-retention limit.

For Codex app-server, see [fresh-thread seed compaction](/plugins/codex-harness-runtime/compaction#compaction-and-transcript-mirror); native compaction remains separate.

<Warning>
The byte guard applies to the active SQLite transcript history. Legacy JSONL
checkpoint artifacts are not the active compaction target.
</Warning>

### History hydration byte limit

The embedded runtime loads all history since the latest compaction for each model
request, so the history the model sees only grows between compactions and the
provider's prompt cache keeps matching. Token-based compaction is the only step
that shortens it. The loader also has a guard of 16 MiB of serialized model-context
events (private transcript metadata and tool-result details excluded) or 10,000
events. It bounds memory and keeps requests below provider body limits, and it does
not depend on the model's token budget.

Only a session that passes this guard before it compacts (for example, a long run of
screenshots, which count about 2,000 tokens each) loads a shorter view. The loader then
advances the omitted prefix in quarter-cap steps. It prefers complete turns, keeps
tool calls with their results, and reserves the latest compaction summary. Its
existing prefix stays unchanged between steps, including across worker or process
restarts. If the previous turn exceeds the guard, the loader keeps its newest
affordable atomic frames rather than starting the next turn with only the new
prompt. When a retry reloads history in the middle of a turn whose tool results
exceed the guard, the loader keeps the request that opened the turn in front of
those frames, so the retry still sees its task.

The summary request that recovers a cut-off tool turn is the one exception. It answers
for that turn alone under its own cache key, so it stays within eight bytes per context
token. When screenshots fill that bound, it replaces the largest tool-result bodies with
short notices before it drops the turn's request.

Set `agents.defaults.compaction.toolResultOverflow: "omit"` to apply that bound to every
model request instead. Large tool results such as screenshots then stop riding along in
each later request: when they fill eight bytes per context token, the largest result
bodies become short notices naming the tool, call and original size, and older messages
drop only if the notices still do not fit. A background replay of the session, such as a
Skill Workshop review, reads the same way sized to its own model, so the notices replace
those bodies before the replay decides whether to compact. Omitting a body changes the
history from that message on, so the provider's prompt cache misses there, and byte
pressure that does not come from tool results (such as encrypted reasoning) can drop
older messages before compaction. Saved transcripts keep every body. The default,
`"keep"`, loads history whole until compaction as described above.

This selection does not delete saved history, create a summary, run a memory
flush, or trigger compaction notifications. Use `/compact` when you want semantic
summarization. The normal compaction triggers and the opt-in active-transcript byte
guard are unchanged.

### Compaction notices

Routine compaction runs silently by default. A degraded summary always produces a
warning that older details, identifiers, or pending requests may be lost, and that
`/new` or a larger model can help. Set `notifyUser` to also show brief status messages
when compaction starts and completes, and when a pre-compaction memory flush is
exhausted but the reply still continues:

```json5
{
  agents: {
    defaults: {
      compaction: {
        notifyUser: true,
      },
    },
  },
}
```

### Memory flush

Before compaction, OpenClaw can run a **silent memory flush** turn to save durable context. Memory Core appends to a workspace memory file; another selected memory plugin can persist through its own tools and use declared read-only lookup tools to check existing memory first. The tools retain the source conversation's memory audience and sandbox restrictions. Missing lookup tools produce a warning but do not block persistence. If policy removes every declared persistence tool, OpenClaw skips the flush and continues compaction.

The flush uses the active session model and its normal fallback chain. To keep memory extraction local, use a local model for the session and configure local fallbacks.

Memory flush is optional maintenance: a failure, including exhausted retries, does not reset the session or discard conversation history. If compaction is unnecessary or succeeds, OpenClaw continues the reply; with `notifyUser` enabled, exhausted flush retries also produce a degraded notice. If required compaction fails, OpenClaw reports that failure and keeps the conversation intact instead of starting over automatically.

See [Memory](/concepts/memory) for details and config.

## Provider and engine behavior

### Provider checkpoints

When an embedded Responses provider returns a compacted window, OpenClaw preserves the complete returned context alongside the checkpoint. Recent-turn history limits do not discard an eligible checkpoint, and the retained context still counts toward the model's prompt budget. The saved checkpoint is limited to 16 MiB; oversized or incompatible endpoint output uses the normal client-side compaction path instead of being truncated.

After a successful continuation, OpenClaw uses the provider's measured context usage when the saved request prefix still matches the current checkpoint, conversation, and provider identity. New content and current request overhead still receive a local estimate. Edited or incompatible history falls back to estimation without changing the saved conversation.

The native ChatGPT sign-in route uses streamed Codex V2 compaction at the next normal model-request boundary, including between settled tool rounds. It preserves the normal request surface and saves retained user messages plus an opaque checkpoint through the existing session owner. Failed or cancelled streams do not install a checkpoint. On this route, manual `/compact` (with or without focus instructions) and provider-confirmed overflow use client-side compaction, not V2. See [OpenAI advanced configuration](/providers/openai/advanced#server-side-compaction-responses-api) for controls and fallback behavior.

Reply-level token maintenance and the optional mid-turn precheck defer local recovery to the request boundary (the V2 checkpoint above, or a [warm request](#warm-request-compaction) on other routes) so they cannot preempt it. Memory flushing and transcript-byte maintenance still run. Sessions whose compaction belongs to a configured context engine keep the provider-bound precheck, including saved checkpoint pressure when no matching current-run usage is available.

When the warm request cannot produce a summary, the client compactor runs. The public OpenAI Responses API and native xAI use their compact endpoint by default for that fallback and for `/compact` without focus instructions. `params.responsesCompactEndpoint: false` disables that endpoint for a model. `/compact <focus>` keeps client-side summarization so the instructions apply. A provider-confirmed overflow keeps the client recovery path because compact endpoints also require their input to fit. Endpoint failures fall back to client-side summarization.

Once the foreground request budget is prepared, a returned endpoint window must
also fit beside its fixed instructions, tools, pending input, and reserve before
OpenClaw saves it. If retained user messages still exceed that budget,
client-side compaction selects a smaller recent tail instead of retrying the
same oversized window.

A returned window keeps recent user messages verbatim, and on xAI the system
prompt too (the public OpenAI endpoint receives it as `instructions` instead).
Transcript preparation does not secret-mask that content. A discarded endpoint
result or an endpoint failure is logged as a warning with the reason.

If the pending input alone fills the model's context window, recovery asks for a
smaller message or a larger-context model without repeatedly compacting history.
Later messages retain their normal recovery budget.

If an older version left the complete window needed for replay unavailable, OpenClaw asks you to run `/compact`. That command rebuilds context from the saved conversation through client-side compaction. It does not guess the missing provider context or delete the transcript.

Direct Anthropic API-key requests on models that Anthropic documents for threshold compaction ask the API to compact inside an ordinary request once input reaches the threshold, and OpenClaw replays the returned summary on later requests. `params.anthropicServerCompaction: false` disables it for a model. If Anthropic returns an empty summary, OpenClaw keeps sending the existing history and its client-side compaction remains the fallback. See [Anthropic server-side compaction](/providers/anthropic#advanced-configuration).

Memory flush turns disable provider server-side compaction, including Anthropic threshold compaction and OpenAI inline compaction, so memory extraction sees the unsummarized history.

### Successor transcripts

A context engine may return an explicit compacted successor session identity within the same agent, session key, and store. OpenClaw publishes the accepted successor before maintenance, hooks, or retries use it, while retaining the current writer's ownership. Cancelling afterward does not roll that completed transition back. The active reply follows the accepted identity for its remaining session-state reads; unrelated resets and cancellation still stop stale work. Tool-policy classification retains its independently captured session identity. The built-in SQLite compactor keeps the current session identity and does not create a second runtime transcript.

A [worker placement](/gateway/cloud-workers) cannot transfer ownership to a different session identity during compaction. Custom engines must keep the current identity while the placement owns the session, or the operator must move the session back to the Gateway before retrying. A rejected transition leaves the original session and worker claim intact.

OpenClaw does not create compaction checkpoint records or snapshot copies.
Existing historical transcript references remain protected by normal session
cleanup; removing checkpoint controls does not delete stored conversation history.

## Pluggable compaction providers

Plugins can register a custom compaction provider via `registerCompactionProvider()` on the plugin API. When a provider is registered and configured, OpenClaw delegates summarization to it instead of the built-in LLM pipeline.

Surrounding whitespace in a registered ID is ignored for lookup and duplicate
checks; matching remains case-sensitive. The plugin-owned descriptor is not rewritten.

To use a registered provider, set its id in your config:

```json
{
  "agents": {
    "defaults": {
      "compaction": {
        "provider": "my-provider"
      }
    }
  }
}
```

Setting a `provider` automatically forces `mode: "safeguard"`. Providers receive the same compaction instructions and identifier-preservation policy as the built-in path, and OpenClaw still preserves recent-turn and split-turn suffix context after provider output.

The built-in quality audit and its corrective retries apply only to built-in
summarization. Configured provider output keeps the provider's existing
validation semantics.

<Note>
If the provider fails or returns an empty result, OpenClaw falls back through the built-in safeguard summarizer and its configured quality checks. Provider-local timeouts do not bypass those checks; cancellation of the compaction request is still respected.
</Note>

## Compaction vs pruning

|                  | Compaction                    | Pruning                          |
| ---------------- | ----------------------------- | -------------------------------- |
| **What it does** | Summarizes older conversation | Trims old tool results           |
| **Saved?**       | Yes (in session transcript)   | No (in-memory only, per request) |
| **Scope**        | Entire conversation           | Tool results only                |

[Session pruning](/concepts/session-pruning) is a lighter-weight complement that trims tool output without summarizing.

## Troubleshooting

**Compacting too often?** The model's context window may be small, or tool outputs may be large. Try enabling [session pruning](/concepts/session-pruning).

**Local server reports a smaller context limit?** OpenClaw uses it to compact history or truncate tool results. The same provider, model, API, and endpoint can reuse the limit for five minutes. A newer discovery can replace it sooner. Config stays unchanged. If a request still won’t fit, set `models.providers.<id>.models[].contextWindow` or `contextTokens` to the server’s limit.

**Context feels stale after compaction?** Use `/compact Focus on <topic>` to guide the summary, or enable the [memory flush](/concepts/memory) so notes survive.

**Need a clean slate?** `/new` starts a fresh session without compacting.

For advanced configuration (reserve tokens, identifier preservation, custom context engines, OpenAI server-side compaction), see the [Session management deep dive](/reference/session-management-compaction).

## Related

- [Agent loop](/concepts/agent-loop): the turn lifecycle that triggers auto-compaction.
- [Session](/concepts/session): session management and lifecycle.
- [Session pruning](/concepts/session-pruning): trimming tool results.
- [Context](/concepts/context): how context is built for agent turns.
- [Context engines](/concepts/context-engine): pluggable context assembly.
- [Hooks](/automation/hooks/event-types): internal compaction events (`session:compact:before`, `session:compact:after`).
- [Plugin hooks](/plugins/hooks/reference#hook-catalog): typed compaction hooks (`before_compaction`, `after_compaction`).
- [Goal](/tools/goal) — durable per-session objectives and the `/goal` controls
