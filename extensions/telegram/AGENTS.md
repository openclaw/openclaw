# Telegram Plugin Guide

## Reliability Invariants

- Core owns [claim, completion, retry and supersede](../../src/channels/AGENTS.md#durable-ingress). Keep transport and channel policy here.
- Hold albums and forwards while matching members remain in the lane backlog. Size quiet windows for Telegram delivery.
- Both transports wake `telegram-ingress-drain-factory.ts` after enqueue. No private claim loops. Advance polling offsets only after parent commit (`writeTelegramSpooledUpdate`). Webhooks return 200 only after spool success, otherwise non-200 for redelivery.
- `telegram-ingress-spool.ts` and sequential-key own `update_id` mapping and chat/topic lanes. `resolveTelegramAdoptionStallTimeoutMs` maps `OPENCLAW_TELEGRAM_SPOOLED_HANDLER_TIMEOUT_MS` to `adoptionStallTimeoutMs` (default 5 min).
- `telegram-ingress-non-retryable.ts` classifies missing harness and dispatch-dedupe rollback. `telegram-ingress-supersede.ts` permits authorized abort text, `/new` or `/reset` to supersede pending input before adoption only. Queue other commands. Entities alone never cancel. Keep `room_event` in-lane so later user turns can supersede it before adoption.
- Write SQLite per entry. Rewriting the entire sent-message cache on send or read stalls the event loop and can look like a polling failure.
- getUpdates retries 5xx and 429 locally honoring `parameters.retry_after`. Treat 401/404 as fatal. Pass 409 to parent webhook recovery. Read `error_code`, tolerating non-JSON failures.
- Share 400 recovery across `send.ts` and `bot/delivery.*` via `send-error-predicates.ts` and `reply-parameters.ts`: bad entities → plain text, caption parse → plain caption, missing quote → legacy reply.
- Check a single secret header first in constant time. Close on 401. Rate-limit only failed authentication.
- Close owned undici transports on every exit, including startup failure and probe eviction.

## Streaming

- Debounce the first preview and combine token deltas into cumulative text. Send once with `sendMessage`, edit and finalize with `editMessageText`. Resend only on failed final edit. Never use `sendMessageDraft`.
- Chain text beyond 4096 characters. Limit polls to 12 options.

## Telegram API Ownership

- Prefer grammY and native helpers to wrappers. Share disposable `getOrCreateAccountThrottler` per token with `apiThrottler()` defaults. Only it handles outbound 429s. Its group scheduler, not Bottleneck, owns the group budget: one rolling 60-second window of 20 calls shared by new messages, edits and other calls, counted from when each call settles. Replaceable previews may use 15 of the 20. Each group starts one preview every 4 seconds, timed from network dispatch, and gives the slot to the topic that has waited longest, keeping its place until its reported retry. A fallback call inside the same preview does not wait for another turn. Pause all calls for `retry_after` (default 1 second). Concurrent pauses only extend.
- Retry finals within `TELEGRAM_OUTBOUND_FLOOD_BUDGET_MS`. Skip replaceable previews and typing rather than queueing. A preview skipped by the scheduler retries its latest text after the reported wait; a real Telegram 429 never arms that retry. A real 429 also cancels a pending local retry. A stream releases its waiting turn when it stops, clears, is discarded or moves to a new message, and after a retry that does not wait again.
- Gateway hooks retire only unconfigured tokens on change, removal or `stopAccount`. Keep limiters across unchanged reloads and manual stops. CLI hooks release in the mutating process too.
- Recheck retirement at final DM/group dispatch. Before disconnecting, settle queued group sends and actions awaiting transport, including pacing and auth backoff. Let in-flight calls finish.
- Preserve topics on retry. Never interchange DM `direct_messages_topic_id` and forum `message_thread_id`.

## Context And Authorization

- Use observed replies (`reply_to_message`), not later lookup. Prioritize current chat over stale ancestry.
- Always roll group history within `historyLimit`. Select after the ambient watermark, the newest message the previous turn was given; without one, after the bot's last own message. Never destructive clears.
- Pair only in DMs. Groups and topics need explicit allowlists. Use numeric sender IDs, not usernames.
- Group/channel replies stay private unless `messages.groupChat.visibleReplies: "automatic"` or explicit `message.send`.

## Interactive Surfaces

- Keep all native callbacks structured and values exact, including delimiters (`env|prod`). Handle native slash commands before full workspace and turn setup.

## Review Standard

- Follow the [source-comment rule](../../AGENTS.md#design). Preserve Bot API payloads used as test fixtures.
- Spool, drain, retry, ack or offset changes need crash-window or restart-replay proof. Check independent outcomes and negative controls at the [owning boundary](../../contributing/help/testing/writing-tests.md#prove-behavior-at-the-owning-boundary).
