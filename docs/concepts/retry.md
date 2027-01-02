---
summary: "How OpenClaw retries model requests, channel sends, and Git network operations"
read_when:
  - Debugging provider errors, rate limits, or failed sends
  - Changing model retry limits
title: "Retry policy"
---

OpenClaw retries temporary failures on its own. It avoids retries that could send a
message twice or repeat a completed action. This page covers what is retried, for
how long, and what you can change.

<a id="defaults" />

## Channel sends

| Setting       | Default   | Applies to                                     |
| ------------- | --------- | ---------------------------------------------- |
| Attempts      | 3         | All channel sends below                        |
| Jitter        | 0.1 (10%) | All channel sends below                        |
| Min delay     | 400 ms    | Telegram and any channel without its own value |
| Min delay     | 500 ms    | Discord sends and Discord REST calls           |
| Max delay cap | 30000 ms  | Shared channel sends and Discord sends         |
| Max delay cap | 300000 ms | Discord REST calls                             |

These values are built in and cannot be changed in `openclaw.json`. When a server
states a minimum wait, OpenClaw honors it. If that wait is longer than the cap,
OpenClaw stops retrying and reports the failure.

Each request (send, upload, reaction, poll, or sticker) is retried on its own.
Completed steps of a longer flow are not repeated.

The Discord Gateway WebSocket reconnects separately: up to 50 attempts, from 2000 ms
up to 30000 ms between them.

### Discord

- Retries HTTP 429, timeouts, HTTP 5xx, and temporary network failures.
- Uses Discord's `retry_after` when present, otherwise exponential backoff.
- Does not retry `401`, `403`, or `404`.
- Edit, delete, pin, and unpin retry the same way.

### Telegram

- New messages retry only on flood control (429), or when the request provably never started. After a reset, timeout, or lost response, OpenClaw does not resend, because that could post a duplicate.
- Edits and other repeatable operations also retry network failures and HTTP 5xx.
- Flood waits have a five-minute budget per reply, delete, or reaction. A final reply that is still blocked stays in the delivery queue and is sent later. A reply split into several messages stops at the blocked part.
- HTML or Markdown parse errors are not retried; the message is sent as plain text.
- After a restart, an unconfirmed final reply can be resent once (see [Durable outbound delivery](#durable-outbound-delivery)). If that is also unconfirmed, or retries run out, the Gateway stops without a warning. Your next message starts a normal turn.

### Durable outbound delivery

Unfinished replies are saved and retried after a Gateway restart. Each channel
account recovers separately, so a slow account does not block the others.

Delivery normally stops after five attempts. When every failure so far proves that
nothing was sent, as in a platform outage, OpenClaw makes extra attempts about every 10 minutes
until the message is 3 hours old. After that, a message that has used its five attempts is
dropped and the Gateway logs `expired unsent`. One with attempts left, such as after a long
Gateway shutdown, can still be sent.

During the extra attempts, newer messages to the same chat no longer wait, so the delayed
message can arrive after them. If part of a message arrived, it gets no extra attempts.

If a send was interrupted and the channel can tell OpenClaw whether it arrived,
OpenClaw resends only what did not arrive. Otherwise it resends only plain final
text, and only once.

<Warning>
That single resend can post a duplicate message. OpenClaw accepts that risk rather
than lose the reply. Media, buttons, and messages sent by tools are not resent when
their delivery is unknown.
</Warning>

<a id="model-providers" />

## Model requests

OpenClaw waits and retries temporary failures, then moves to another auth profile or
fallback model. See [Model failover](/concepts/model-failover).

| Failure                                                  | With a usable fallback model                                         | Without one                                             |
| -------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------- |
| Temporary rate limit                                     | Up to 15 retries                                                     | Up to 15 retries                                        |
| Shared organization tokens-per-minute limit              | Two retries within 15 seconds, then fallback                         | Up to 15 retries                                        |
| Other temporary failures                                 | Up to 8 retries within 90 seconds by default, including request time | Up to 8 retries within 90 seconds of waiting by default |
| Connection refused, host missing, or network unreachable | Up to 2 retries, then fallback                                       | Same as other temporary failures                        |
| Model stops responding                                   | Up to 1 retry, then fallback                                         | Keeps trying until it answers (see below)               |
| Subscription, daily, weekly, or monthly quota exhausted  | Next auth profile or model at once                                   | Next auth profile, or the error                         |
| Billing, authentication, or refusal                      | No retry on the same account and model                               | No retry on the same account and model                  |
| HTTP `400` or `422` with an empty body                   | Not retried                                                          | Not retried                                             |

- The limits apply to one outage. A completed model response resets them.
- If a server returns HTTP `503` while loading a model, set `retry.provider.maxRetryWindowMs` to `180000` for a three-minute window. This does not raise the retry count or extend request, run, or cron timeouts. A refused local Ollama connection still goes straight to fallback or error.
- Waits start around one second and grow, up to 60 seconds for rate limits and 30 seconds for other failures.
- A rate-limit wait above `retry.provider.maxRetryDelayMs` moves to another profile or model. If none is left, you see the rate-limit error.
- For other temporary failures, a `Retry-After` wait within the cap does not count against the window when there is no usable fallback. Provider-scheduled retries use their exact delays and count against the window. A wait above the cap can still fit in the first 90 seconds and counts against the window. A shorter window applies, but a longer one does not extend this allowance.
- With a fallback available, no new retry starts once half of the run timeout is used, so the fallback has time to run. A request already in progress is not cut off. This limit does not apply if you set `retry.provider.maxRetries` or a provider request timeout.
- The run shows one retry indicator while it waits. You can cancel it.

### When the model stops responding

Without a usable fallback model, the run keeps asking the same model from the saved
transcript. Pauses grow from one second to five minutes, and other runs can use its place
in the meantime. A new message from you ends the current pause. After about 15 minutes with
the default timeouts, the chat says once that the AI service isn't answering and that the
run is still trying.

Another account for the same provider is tried before the long wait. If your new message
becomes its own turn, it takes over: the waiting reply ends without an error, and the new
turn sees your earlier question and any finished tool results.

Stop ends the wait. It also ends once the model has been silent for as long as the run time
limit (`agents.defaults.timeoutSeconds`, or the limit of a scheduled job). If you set
`retry.provider.maxRetries` or `retry.provider.maxRetryWindowMs`, those limits apply instead.
A local `openclaw agent` run tries twice more and then exits with an error.

### When the computer goes offline

If the computer running OpenClaw cannot reach the internet, a run tries its fallback
models first, because one of them may be local. If none can answer, the run pauses and the
chat shows **Waiting for network**. This includes Wi-Fi that stays connected while the
internet behind it is gone. The run continues from the saved transcript when the
connection returns. Other runs can use its place in the meantime.

This wait uses no retries and has no time limit of its own. Stop ends it, and so does the
time limit of a scheduled job. With `retry.provider.maxRetries` set to `0`, the run does not wait.

To tell this apart from a provider that is down, OpenClaw checks after a failed model
request whether the provider, `docs.openclaw.ai` or `github.com` answers. It sends them
no data from your chat. If any of them answers, the limits above apply. On a network that
allows only the provider, a provider outage also looks like being offline.

This wait covers model requests. A finished reply that cannot be sent follows
[Durable outbound delivery](#durable-outbound-delivery) instead.

These keep the limits above and do not wait:

- Models on this computer or your local network.
- Providers with an `http://` address, because a sign-in page could answer in their place.
- Certificate errors, including a sign-in page that answers in place of an `https://` provider.
- Providers reached through their own `request.proxy` or `request.tls` settings, or through the debug proxy.
- Runtimes that make their own model requests, such as Codex and CLI backends.

### What happens to finished work

A retry continues from the saved transcript. Completed tool calls are not run again,
and an unfinished tool call never runs. The agent is told to check any action whose
outcome is unknown before it repeats it.

This also covers a model that goes silent after tool activity, a dropped stream, and
an output limit reached during a tool call.

If a model repeats whitespace endlessly inside a tool call, OpenClaw stops it and may
retry once. If that fails, the turn ends with `degenerate_output`. Earlier actions in
that turn may have completed, so check before you repeat the request.

## Managed Git operations

OpenClaw retries a failed Git `fetch`, `ls-remote`, or project clone once, after one
second, when the cause is a temporary network error. Each retry logs a `git/network`
warning.

Authentication failures, missing repositories or refs, local storage failures, and
timeouts are not retried. `push` and `pull` are never retried, because the remote
may have accepted the first attempt. Git commands that agents or setup scripts run
themselves are not covered.

## Configuration

These keys go in `settings.json`, not `openclaw.json`. Agent-wide settings, enabled
bundles, and trusted project settings are merged. A running session keeps the values
it started with.

| Key                               | Default              | Meaning                                                                                                                                                                                                                                                                                                      |
| --------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `retry.provider.maxRetries`       | See the limits above | Retries for temporary model failures. `0` turns them off. Rate limits stay capped at 15. Also applies to local Codex, Copilot, and Muse.                                                                                                                                                                     |
| `retry.provider.maxRetryDelayMs`  | `60000`              | Cap on provider-requested waits, with the [non-rate-limit exception](#model-requests) above. `0` removes the cap. Built-in runtime only.                                                                                                                                                                     |
| `retry.provider.maxRetryWindowMs` | `90000`              | Same-model retry window for temporary failures other than rate limits. Use whole milliseconds from `1` to `2147000000`. Invalid values use the default. Built-in runtime only.                                                                                                                               |
| `retry.provider.timeoutMs`        | -                    | Wait for the model to start responding (response headers), per request in the built-in runtime. Applies to the OpenAI Chat and Responses, Anthropic, and Google Gemini APIs, but not Vertex AI or ChatGPT subscription models. Streaming stalls use the [model idle timeout](/concepts/agent-loop#timeouts). |

`OPENCLAW_SDK_RETRY_MAX_WAIT_SECONDS=<seconds>` caps how long the Anthropic and
OpenAI SDKs wait internally on `Retry-After` (default `60`). Set it to `0`, `false`,
`off`, `none`, or `disabled` to remove the cap.

Remote and container runs, ACP, Agents API, and external harnesses use their own
retry settings.

## Related

- [Model failover](/concepts/model-failover)
- [Command queue](/concepts/queue)
- [Streaming and chunking](/concepts/streaming)
