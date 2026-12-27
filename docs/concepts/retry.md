---
summary: "Retry policy for outbound provider calls"
read_when:
  - Updating provider retry behavior or defaults
  - Debugging provider send errors or rate limits
title: "Retry policy"
---

## Goals

- Retry per HTTP request, not per multi-step flow.
- Preserve ordering by retrying only the current step.
- Avoid repeating operations that could create duplicate effects.

## Defaults

These defaults apply to channel sends. Model requests use the recovery policy below.

| Setting       | Default   | Applies to                                                             |
| ------------- | --------- | ---------------------------------------------------------------------- |
| Attempts      | 3         | Every envelope below                                                   |
| Jitter        | 0.1 (10%) | Every envelope below                                                   |
| Min delay     | 400 ms    | The shared channel envelope: Telegram and any channel with no override |
| Min delay     | 500 ms    | Discord sends and Discord REST calls                                   |
| Max delay cap | 30000 ms  | The shared channel envelope and Discord sends                          |
| Max delay cap | 300000 ms | Discord REST API calls                                                 |

These are per-request envelopes. The Discord Gateway WebSocket reconnect loop is
separate and does not use them: it allows up to 50 reconnect attempts and backs
off exponentially from 2000 ms to a 30000 ms cap, with no jitter.

Reconnect loops that use the shared numeric backoff helper add jitter to the
nominal delay. As the upper end of that range reaches the cap, the range stops
growing rather than all draws landing on the cap. For example, a Slack relay
that repeatedly fails to connect waits between 24 and 30 seconds at its
30-second cap. A fixed initial delay equal to the cap leaves no room for jitter.
Server-provided retry minimums are handled separately, as described below.

## Behavior

### Shared request retries

The shared `retryAsync` runner does not shorten a finite server-provided retry
minimum to fit its effective allowed wait. The allowance comes from normalized
`retryAfterMaxDelayMs`, or `maxDelayMs` when no separate allowance is supplied.
An explicit allowance is at least the resolved minimum delay; a zero
`maxDelayMs` without a separate allowance leaves the wait uncapped. If the server
minimum exceeds that effective allowance, the runner stops retrying and returns
the failure through its existing error path. Equality remains eligible.

With numeric jitter, the runner samples inside the allowed range rather than
moving out-of-range waits to the nearest limit. For example, Discord's first
500 ms retry with 10% jitter spreads across 500–550 ms. An explicit delay is
also a nominal delay: the wait can be shorter or longer, rounded to the nearest
millisecond. A server minimum is different: jitter only adds time and rounds up.
With a 29.5-second server minimum and a 30-second allowance, the wait spreads
across 29.5–30 seconds; a minimum equal to the allowance leaves no room to vary.

With `jitter: "full"`, exponential backoff samples between the resolved minimum
and the capped exponential delay, then rounds to the nearest millisecond. The
first retry waits exactly the minimum. An explicit `delayMs` or an eligible
server hint instead spreads the wait upward from its bounded base, up to twice
that base or the applicable cap, whichever is lower. The runner samples within
that range and rounds up so it never undercuts a fractional server minimum.
A server hint takes precedence over an explicit delay.

This is the shared runner's contract, not a new configuration setting or a change
to native harness retry policies. Callers must pass the original minimum rather
than truncate it first. Any whole-operation deadline remains the caller's
responsibility.

### Model providers

When another configured model can be tried, a refused connection, missing host, or unreachable network gets up to two same-model retries before OpenClaw tries the next permitted backup. Short jittered waits allow brief outages to recover without spending the full window on a stopped endpoint. This applies only before any model output or tool work, with default retry settings and OpenClaw-owned transport. It does not rotate accounts or put the primary account on cooldown: the next turn can try the primary again. A configured backup is not a guarantee that it will answer.

Timeouts, connection resets, HTTP responses such as 5xx, partial or completed work, explicit retry counts or schedules, explicit request timeouts, and native-owned retries keep their existing recovery. With no backup, or on the final candidate, connection failures also keep the existing recovery budget.

With a replay-safe model fallback available, default embedded provider retries stop admitting retries once half the bounded run timeout is spent, including the initial request. Existing consecutive-outage retry windows still apply. This leaves an opportunity for fallback before a cron or run deadline. An in-flight request keeps its own timeout, so the remaining fallback time is not guaranteed. Explicit `retry.provider.maxRetries`, provider or session request timeouts, native harnesses, final fallback candidates, and runs without a fallback retain their existing policy; output-limit continuations are unchanged.

Temporary rate limits normally allow 16 total attempts (15 retries) per consecutive outage. Shared organization TPM exhaustion with a replay-safe backup allows two retries within 15 seconds before fallback; without one, the longer budget remains. Other transient failures normally allow eight retries within 90 seconds. With a replay-safe backup, failed-request time counts toward that window; without one, only retry waits count, so a stalled request costs one retry rather than ending recovery.

A completed successful model response resets the retry count, backoff, outage window, and outer recovery-loop guard. Partial streams, failed responses, and tool activity do not. Per-attempt timeouts, cancellation, and independent deadlines remain authoritative; a progressing turn can exceed one attempt budget in aggregate.

Backoff starts around one second with exponential jitter, capped at 60 seconds for rate limits and 30 seconds otherwise. Provider timing sets the minimum wait, subject to `retry.provider.maxRetryDelayMs`. For non-rate-limit failures without a replay-safe backup, positive stated waits within that cap (or any finite wait when the cap is `0`) do not consume the 90-second window for subsequent unstated failures. With a backup, stated waits exceeding the window escalate to fallback. Timing includes `retry-after`, `retry-after-ms`, “Please try again in …”, “retry in …”, and Google `RetryInfo.retryDelay`.

On HTTP 429 responses without an explicit retry time, an exhausted bucket's reset time applies. This covers OpenAI token, project-token, and request buckets (`x-ratelimit-reset-*`) and Anthropic request and token buckets (`anthropic-ratelimit-*-reset`). An explicit `Retry-After` or `retry-after-ms` header, a retry hint in the error text, or Google `RetryInfo` outranks those full-refill times. Cloud workers preserve this timing separately from shortened error text; available quota and non-429 responses do not introduce a quota-reset wait. This does not change native harness transport or add shared quota admission.

The same provider timing is the only source of cross-turn auth-profile rate-limit cooldowns. Separately, the shared TPM admission gate remembers saturation per endpoint, account, and model until one minute after its latest retry floor. New fallback chains route around saturated models when another eligible candidate is available; when all are saturated, the candidate with the earliest retry time waits in its shared gate. See [Model failover](/concepts/model-failover).

Recovery continues the existing transcript with an instruction to preserve completed work and the original request's constraints. Recorded tool results determine what completed; only actions with unknown outcomes need inspection before retrying. If the recorded results satisfy the remaining request, the agent reports them without more tool calls. Recovery does not override an instruction to stop or not retry. It can recover a throttle after tool activity or partial output without resubmitting the original user request. The run shows one transient retry indicator while waiting and remains cancellable. Recovered attempts do not leave persisted assistant errors; only terminal failure retains one error. Billing failures, authentication errors, and provider refusals do not use this transient retry budget.

An empty error body does not make a permanent HTTP client error retryable. Bodyless `400` and `422` responses surface without silent-error resubmission; client errors with recognized transient retry evidence still follow the existing recovery policy. Empty successful responses retain their separate response-repair retries.

In the embedded runtime, a model idle timeout after tool activity also uses this recovery when every tool in the latest batch has a recorded result and all tool execution has settled. The next attempt keeps tools available to finish the task, including handling a recorded tool failure. Pending approval, asynchronous tool activity, intentional tool termination, cancellation, and the run deadline still prevent this continuation. Completed actions are not resubmitted.

An OpenAI SDK stream that fails with malformed server-sent event JSON also qualifies for bounded transient recovery; arbitrary JSON parsing and request-schema failures do not. Recovery continues from recorded tool results rather than rerunning completed actions.

A Responses stream that ends before its terminal event also qualifies for transient recovery, including when a tool call is still unfinished. Partial tool arguments are never executed. A completed response with inconsistent tool-call identities does not qualify as a disconnected stream. A Gemini or Vertex AI stream that ends inside an event frame qualifies the same way; a whole frame of malformed JSON does not.

A streamed tool call whose arguments accumulate 1,024 consecutive trailing whitespace characters is stopped early, with every provider. This limit applies to the whitespace run, not the total argument size; newlines and tabs inside argument strings are escaped and do not count. The embedded runner can retry once on the same model from the recorded tool results when earlier tools have settled and no answer has been composed or delivered. Progress commentary does not count as a final answer, and neither does other completed work in the turn: sub-agents that were started or collected, a progress message, a message to another conversation, or a scheduled job. A sub-agent that will announce its result back, a pending client tool call, and a yielded turn also stop this continuation, because they resume the turn themselves. It never executes the incomplete call or resubmits completed tool actions. Disabling provider retries also disables this continuation. If retry is unavailable or the runaway repeats, the turn ends with `degenerate_output` and a hint that earlier actions may have completed; no fallback model is tried for that error. A subagent or task that ends this way reports a failure to its parent. Session watchdog recovery is labeled `session_watchdog`.

Completed Responses replies are delivered immediately, even if the provider has not closed the HTTP response yet. OpenClaw discards up to 64 KiB of trailing bytes for at most 250 ms in the background so a finished connection can be reused. Trailing events never add output or tool calls. Cancellation and Gateway shutdown stop the drain.

If the model stops responding, the embedded runner retries up to once before fallback, or up to twice without a fallback. If every model stays silent, the chat asks you to check any completed work before you continue.

If a Responses request reaches its output-token limit while generating a tool call, the embedded runner also continues automatically from recorded results after admitted tools settle. It keeps the same model and account, preserves completed actions, and never executes partial arguments. This continuation shares the retry-count budget and existing timeout controls, but not the 90-second outage window: generating a full response can take longer than that. Its separate one-continuation limit applies to the whole run and is not reset by successful model responses. Cancellation, pending approval, active asynchronous work, and intentional tool termination still stop continuation. Provider refusals and unknown incomplete-response reasons do not qualify.

Exhausted subscription, daily, weekly, or monthly usage windows go directly to eligible auth-profile or model fallback. A `Retry-After` value alone does not establish usage-window exhaustion: temporary throttles still honor the provider's minimum wait up to the saved `retry.provider.maxRetryDelayMs` (default 60 seconds). For replay-safe attempts, a rate-limit floor longer than that cap stops same-profile retries and follows the existing auth-profile rotation and model-fallback policy, even when no model fallback is configured. If no eligible profile or model remains, OpenClaw surfaces the rate-limit error instead of waiting out the floor. Profile pins still restrict credential selection. Replay-unsafe attempts also stop waiting when the floor exceeds the cap. They keep recorded tool effects and skip same-model profile rotation. When the turn’s tools have settled, a configured backup model can continue from the recorded results instead of resending the request. This also applies when a same-model retry hits another rate limit before running any more tools; CLI and native-harness candidates that cannot continue a transcript stop the fallback chain. Otherwise the existing rate-limit error is surfaced. `maxRetryDelayMs: 0` disables the cap.

The [model failover controller](/concepts/model-failover#model-fallback) owns this recovery budget. Once it is exhausted, OpenClaw follows eligible auth-profile or model fallback paths, or surfaces the final failure. Terminal rate-limit errors explain how many automatic retries were exhausted without a completed model response rather than showing only the provider's last retry-delay hint. Native harnesses may retry individual requests internally before returning a terminal failure to OpenClaw; those internal retries are separate from OpenClaw's continuation budget.

ChatGPT SSE errors preserve HTTP status and `Retry-After` together, so a transient HTTP response remains retryable even when its message or provider code is unfamiliar. The ChatGPT transport separately reconnects once for `websocket_connection_limit_reached` before streaming; this is not an SSE HTTP-response retry.

For SDK calls that retain internal retries, Stainless-based SDKs such as Anthropic and OpenAI can receive `retry-after-ms` or `retry-after` on retryable responses (`408`, `409`, `429`, and `5xx`). When that wait is longer than 60 seconds, OpenClaw injects `x-should-retry: false` so the SDK returns control promptly. Override this SDK-only cap with `OPENCLAW_SDK_RETRY_MAX_WAIT_SECONDS=<seconds>`. Set it to `0`, `false`, `off`, `none`, or `disabled` to let those SDK calls honor long `Retry-After` sleeps internally.

When a fallback chain fails, bounded provider reset guidance is extracted from the error message without displaying the surrounding response metadata.

Chinese exhausted-quota messages follow the same policy, including MiniMax Token Plan's `已达到 Token Plan 用量上限`, z.ai's `已达到每周/每月使用上限`, and `额度已用尽` / `配额已用尽`. Temporary `请求过于频繁` throttles keep the same-model retry budget.

### Managed Git operations

The shared Git runner retries transient `fetch` and `ls-remote` failures once,
after a one-second delay within the command's original timeout. This includes
incomplete object transfers, connection resets, temporary DNS failures, and
transient HTTP errors. Managed project clones use the same policy and remove
their failed partial checkout before retrying. Cancellation stops the retry,
and workspace or publication authority is checked again before another attempt.
Each scheduled retry writes a `git/network` warning with the operation, attempt
count, delay, and exit code. It omits command arguments, repository URLs, and raw
Git output.

Authentication failures, missing repositories or refs, local storage failures,
process termination, and exhausted command timeouts are not retried. `push` and
`pull` are not replayed by this runner: a failed connection can follow an accepted
write, so publication keeps its existing remote-outcome reconciliation. This
policy does not wrap arbitrary Git commands run by agents or setup scripts.

### Discord

- Retries on rate-limit errors (HTTP 429), request timeouts, HTTP 5xx responses, and transient transport failures such as DNS lookup failures, connection resets, socket closes, and fetch failures.
- Uses Discord `retry_after` when available, otherwise exponential backoff.
- If an error response body cannot be read, the received HTTP status and rate-limit headers still govern retries. Permanent `401`, `403`, and `404` refusals are not retried.
- Message edit, delete, pin, and unpin retry the same way. A delete that finds the message already gone counts as done only after an earlier attempt failed with a lost response.

### Telegram

- With the built-in transport, new text messages and rich-text messages use fresh HTTP connections, avoiding stale keep-alive sockets for initial previews, replies, and terminal errors. Polling, edits, and control requests retain connection pooling. This adds a connection handshake to each new text message.
- These text sends could create duplicates, so they retry only when Telegram rejects the request with flood control (429) or the transport proves the request did not start. A reset, timeout, or lost response after sending remains ambiguous and is not replayed.
- Operations safe to repeat, including preview edits, can retry transient network failures and HTTP 5xx responses without replacing the existing message.
- Uses `retry_after` when available, otherwise exponential backoff.
- A reply, delete, or reaction held by flood control has a five-minute retry budget, counted from its first attempt and including time spent queued or waiting on Telegram's response. Once another flood wait would pass that budget, it stops waiting; an attempt already in flight can still finish after the five minutes. A final reply that Telegram refused this way is not dropped: it stays in the delivery queue and is sent again later, up to the queue's retry limit. A reply split into several messages stops at the refused part.
- HTML/Markdown parse errors are not retried; they fall back to plain text on the first attempt.
- When durable final-reply recovery stops after an unconfirmed resend or exhausted retries, the Gateway does not send the reply again and sends no separate warning message. The next incoming message starts a normal turn.

## Configuration

Discord and Telegram channel retry timings are built in and are not configurable in `openclaw.json`.

The existing session setting `retry.provider.maxRetries` overrides OpenClaw's continuation retry count for the embedded runtime and participating local native harnesses: Codex, Copilot, and Muse. `0` disables these retries; rate limits remain capped at 16 total attempts (15 retries) per consecutive outage. Without an explicit setting, the harness's existing retry count or OpenClaw's default applies.

This is a `settings.json` setting, not an `openclaw.json` key. OpenClaw merges agent-global settings, enabled bundle settings, and project settings from the effective workspace, subject to the existing project-settings trust policy. Prepared sessions retain that snapshot until a new session or explicit invalidation.

Native harnesses prepare this count from their admitted Gateway-local execution directory before tools or inference. Remote/container execution, ACP, Agents API, and external harnesses that do not report a local settings scope retain their existing retry count/default; OpenClaw does not read remote paths as local settings directories.

Only the retry count is shared. `retry.provider.maxRetryDelayMs` and `timeoutMs` retain their embedded-runtime scope; native harness request retries, delays, and timeouts remain native-owned. Disabling continuation retries does not disable the separate tool-free finalizer for completed work. Automatic recovery requires no new configuration.

## Notes

- Retries apply per request (message send, media upload, reaction, poll, sticker).
- Composite flows do not retry completed steps.

### Durable outbound delivery

The Gateway checks for unfinished outbound deliveries once at startup. New
durable enqueues wake recovery after their database transaction commits. Recovery
keeps retrying while unfinished deliveries remain and stops waking when the queue
is empty; an idle Gateway does not poll an empty outbound queue.

Background recovery runs up to four independent channel/account groups at once,
so a slow account does not block every healthy account. Attempts within each
group remain sequential, including startup and reconnect recovery. Recovery
shares the existing replay pacing and leaves normal foreground sends independent.

Delivery normally stops after five attempts. When every failure so far proves that
nothing was sent, as in a platform outage, OpenClaw makes extra attempts about every 10 minutes
until the message is 3 hours old. After that, a message that has used its five attempts is
dropped and the Gateway logs `expired unsent`. One with attempts left, such as after a long
Gateway shutdown, can still be sent.

During the extra attempts, newer messages to the same chat no longer wait, so the delayed
message can arrive after them. If part of a message arrived, it gets no extra attempts.

The durable outbound queue has a separate delivery-attempt budget. When a
delivery uses a producer claim, reservation checks the exact owner and its lease
before charging an attempt. An expired or replaced claim does not spend the
remaining budget; recovery can acquire a fresh claim before retrying.

Producer leases last 60 seconds and renew every 20 seconds while the owner is
active. This tolerates brief Gateway stalls; recovery of a vanished producer
waits until its last lease expires.

Lease expiry does not erase evidence that a send already started. When the
channel can reconcile such an entry, its answer decides: an already-sent message
is settled and a proven unsent one is replayed. A retryable reconciliation failure
keeps the saved reply queued for another lookup within the existing recovery budget;
it does not authorize a new send. Otherwise, only an ordinary agent final text
(no media, interactive controls, or tool-initiated
action) is resent, once per entry, accepting a rare duplicate over a lost reply.
If that resend is also interrupted, recovery stops without another send. An
unreplaced owner can record a late result without authorizing another send.
The same rule applies when heartbeat renewal fails: new sends stop, but a concrete
receipt from an already-started send can settle its unchanged claim. A replacement
claim still rejects the old producer, and a partial batch remains with recovery.

## Related

- [Model failover](/concepts/model-failover)
- [Command queue](/concepts/queue)
- [Streaming and chunking](/concepts/streaming)
