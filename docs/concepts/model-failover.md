---
summary: "How OpenClaw rotates auth profiles and falls back across models"
read_when:
  - Diagnosing auth-profile rotation, cooldowns, or model fallback behavior
  - Updating failover rules for auth profiles or models
  - Understanding how session model overrides interact with fallback retries
title: "Model failover"
sidebarTitle: "Model failover"
---

OpenClaw handles failures in two stages:

1. **Auth-profile rotation** within the current provider.
2. **Model fallback** to the next model in `agents.defaults.model.fallbacks`.

When a failure explicitly identifies an unknown, missing, or retired model,
OpenClaw skips other credentials and moves to the configured fallback. Without a
fallback, it shows the error. Account-access and plan restrictions, authentication
failures, quota errors, and ambiguous not-found responses still allow profile
rotation.

Turn usage includes completed model candidates even when their answer is
discarded during fallback. If any completed candidate's price is unknown, the
total cost is unknown. The final model and its last call determine the reported
model and context-window usage.

Before rotating profiles or changing models, OpenClaw retries the same model a
bounded number of times for temporary rate limits and provider failures. It
continues the existing transcript, keeping partial output and completed work, and
the agent checks interrupted actions before repeating them. A retry status shows
the wait and attempt count, and you can cancel. No configuration is required.

A model server that reports too little memory to load or run the model is not
retried and does not put the login on cooldown. OpenClaw tries a configured
fallback when safe; otherwise it asks you to choose a smaller model or free memory
on the model server. Generic HTTP 500 errors keep their normal retries.

Organization tokens-per-minute (TPM) exhaustion is tracked per model. Requests to
the same provider endpoint, account, and model wait for the provider's retry
floor before being sent, including after streamed rate-limit errors. `Retry-After`
and exhausted-quota reset headers are honored. A full-refill reset is not a
minimum wait when the bucket still has tokens and the provider gives a shorter
retry hint.

A 429 with a retry delay over one minute uses the same per-route wait. When the
remaining wait exceeds `retry.provider.maxRetryDelayMs`, later turns fail
immediately. The notice names the limited model, gives the reset time as a
relative wait and an absolute date (using the UI locale and
`agents.defaults.userTimezone` when available), and points to the model picker or
`agents.defaults.model.fallbacks` in Settings. These waits are in memory and reset
when the Gateway restarts; saved auth-profile cooldowns persist.

While waiting, interactive turns go before subagents and background work such as
reviews and titles. The status reads **Waiting for rate limit**. Cancellation,
run deadlines, retry budgets, and delay caps still apply. A fallback model on the
same account waits separately. Accounts share a wait when their organization
header or provider error identifies the same organization. Other Gateway processes
and native harness transports such as the Codex app-server use their own retry
policies.

When an embedded turn can safely move to a fallback, shared TPM exhaustion allows
at most two same-model retries within 15 seconds before moving on. Without a
fallback, the longer rate-limit retry budget applies. New turns skip a model that
is waiting when a later candidate is available. If every candidate is waiting, the
one with the earliest retry time is used.

An output-token limit is separate from a provider outage. The embedded runtime
continues once after a truncated Responses tool call or an empty length stop,
keeping completed actions. A second output limit shows the unfinished result. Raw
model runs and `promptMode: "none"` show the output limit without retrying.

For Responses, `max_output_tokens` includes reasoning and visible output and uses
the configured `maxTokens` override or the model's output cap. A long generation
can exceed the stream's idle timeout; the run deadline still applies. See
[Agent loop timeouts](/concepts/agent-loop#timeouts).

ChatGPT Responses WebSocket expiry or a close before the final event follows the
same recovery policy, continuing the saved transcript.

Anthropic streaming errors keep their error type, so rate limits, overload, and
authentication failures are classified correctly even when the message is generic.

These local failures stop model fallback, because another provider cannot fix
them:

- Local worker deadlines and capacity refusals. Check for completed work before trying again.
- Local transcript write conflicts. A repeated conflict is reported as a local error.
- Session state that changed before the prompt was admitted. Check the conversation for saved work before trying again.
- Losing the user turn while building the prompt, or MCP cleanup that cannot confirm closure.

Thinking-level recovery applies only when the provider names a reasoning or
thinking parameter. Other unsupported options follow the normal fallback policy.

## Runtime flow

<Steps>
  <Step title="Resolve session state">
    Resolve the active session model and auth-profile preference.
  </Step>
  <Step title="Build candidate chain">
    Build the candidate chain from the selected model and its fallback policy. API models you select in chat use the same configured fallback list as the agent's primary model.
  </Step>
  <Step title="Try the current provider">
    Try the current provider with auth-profile rotation and cooldown rules, after bounded same-model recovery for transient failures.
  </Step>
  <Step title="Advance on failover-worthy errors">
    If that provider is exhausted with a failover-worthy error, move to the next model candidate.
  </Step>
  <Step title="Use fallback for the current turn">
    Run the winning fallback candidate without changing the session's selected provider/model.
  </Step>
  <Step title="Report failure if exhausted">
    If every candidate fails, surface the terminal failure, with per-attempt details and the soonest cooldown expiry when known.
  </Step>
</Steps>

Fallback does not change the session's selected model. Most fallbacks apply only to the current turn; rate-limit and safety-refusal fallbacks can stay first for later turns through [session stickiness](#session-fallback-stickiness). `/status` shows both the selected model and the model that answered.

A fallback that only relays a completed task result cannot start new delegated
work. A verified requester continuation after its child tasks finish keeps the
requester's session tools on the built-in and plugin harness paths. CLI backends
keep the report-only restriction.

Sessions on an OpenClaw cloud worker keep the OpenClaw runtime when automatic
selection moves to a fallback. Explicit runtime choices stay strict: an
incompatible runtime reports a placement error. A fallback after a failed cloud
candidate continues from that candidate's committed output.

When fallback stops because the run reached its final timeout or the idle-timeout
cost breaker fired, the `model-fallback/decision` logger records
`model_fallback_chain_stopped` with reason `agent_run_terminal_timeout` or
`idle_timeout_circuit_breaker`. For `caller_signal_aborted`, the event includes
`abortCause` when known: `user-stop`, `rpc`, `watchdog`, `restart`, `superseded`,
`timeout`, or `external_signal`. Session-state stops log
`local_runtime_coordination`, and `transcript_not_continuable` means the
transcript cannot continue.

When a turn must resume from recorded tool results, OpenClaw skips CLI backends
and native runtimes that can only start a new turn, and reports the continuation
error if no candidate can continue.

Fallback requests reuse the original user turn and attachments once.

## Automatic cyber-policy escalation

When no configured fallback answers a structured OpenAI cyber-policy refusal ([safety refusal failover](#safety-refusal-failover)), OpenClaw can make one **Access configuration retry** on the same model, provider, runtime, account, effort, and speed with `access_programs: { cyber: "daybreak_blue" }`. This is not model failover, so an exact model pin stays in force.

The default `cyberFailover.mode: "auto"` applies only to a replay-safe cyber refusal from the current attempt without side effects. The account must advertise Blue for this model, runtime, and route; an unknown grant, a model name, or an alias does not count. A turn already using Blue or Red is never retried, downgraded, or sent to a fallback.

The embedded Responses transport recognizes cyber refusals in HTTP error bodies,
streamed `error` events, and `response.failed` events. Native Codex uses its
[plugin-owned retry](/plugins/codex-harness/runtime-behavior#automatic-daybreak-escalation).

The retry applies to one turn and saves no new model or Access setting. If it fails
without doing work, the original refusal is shown. An authorization denial pauses
further Blue attempts for that session/model/account.

To disable automatic Access escalation:

```json5
{
  agents: {
    defaults: {
      embeddedAgent: {
        cyberFailover: {
          mode: "off", // "auto" is the default
          cooloffMs: 600000,
        },
      },
    },
  },
}
```

`openclaw doctor --fix` removes the retired `cyberFailover.model` setting and keeps
`mode` and `cooloffMs`. For [deprecated Blue and Red aliases](/providers/openai/models#daybreak-alias-retirement),
choose a specific model and Access program available to your account.

## Selection source policy

The selection source controls whether the fallback chain is allowed:

- **Configured default**: `agents.defaults.model.primary` uses `agents.defaults.model.fallbacks`.
- **Native agent primary**: `agents.entries.*.model` is strict unless that agent's model object includes its own `fallbacks`. Use `fallbacks: []` to make it explicitly strict, or a non-empty list to enable fallback.
- **ACP agent primary**: for `runtime.type: "acp"`, the agent primary selects its external harness model. Native OpenClaw calls inherit the primary and fallbacks from `agents.defaults.model`; an explicit agent `model.fallbacks` replaces the native list, including `[]` to disable it. Commands such as `/btw` run only their selected model.
- **Runtime fallback**: the next turn starts from the selected primary again, except for rate-limit session stickiness. Older `modelOverrideSource: "auto"` entries are checked every 5 minutes and cleared once their origin recovers; `/new`, `/reset`, and `sessions.reset` also clear them.
- **Configured or inherited child selection**: a child can store an automatic selection matching its own recorded origin. Replies keep it.
- **User session override**: an API model you choose in chat with `/model`, the model picker, `session_status(model=...)`, or `sessions.patch` can use the agent's configured fallbacks, which may route to another provider with different costs. Without fallbacks, the reply fails on the selected model. An explicitly chosen CLI such as Claude CLI or Gemini CLI stays on that CLI even when a paid API backup exists. Model-selection locks disable fallback.
- **Explicit configured default**: choosing **Default** writes `modelOverrideSource: "default"` without a model override. This stops a child session from inheriting a parent's model pin and keeps the default's fallback policy.
- **Legacy session override**: a `modelOverride` without `modelOverrideSource` is treated as a user override.
- **Cron payload model**: a cron job `payload.model` / `--model` is a job primary, not a user override. It uses configured fallbacks unless the job sets `payload.fallbacks`; `payload.fallbacks: []` makes the run strict.

Creating a session with the agent's configured primary stores no model override.
To clear an existing override, use `sessions.patch` with `model: null` rather than
writing the default model back.

An agent can override only its fallback chain with `model: { fallbacks: [...] }`
and keep inheriting the shared primary. `fallbacks: []` disables fallbacks without
pinning the primary. With an empty chain, if a wildcard policy excludes the
primary, the run fails before calling a provider instead of picking another
catalog model. In **Settings → Agents → Overview**, removing every fallback chip
saves an empty chain.

## Auth storage (keys + OAuth)

OpenClaw uses **auth profiles** for both API keys and OAuth tokens.

- Secrets and auth-routing state live in `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`.
- Config `auth.profiles` / `auth.order` are **metadata + routing only** (no secrets).
- Legacy `credentials/oauth.json`, `auth-profiles.json`, `auth-state.json`, and
  per-agent `auth.json` files are imported only by `openclaw doctor --fix`. The
  affected agent cannot run until credential-bearing legacy files are migrated.

More detail: [OAuth](/concepts/oauth)

Credential types:

- `type: "api_key"` → `{ provider, key }`
- `type: "oauth"` → `{ provider, access, refresh, expires, email? }` (+ `projectId`/`enterpriseUrl` for some providers)
- `type: "token"` → static bearer-style token, optionally expiring. OpenClaw does not refresh it (used for `aws-sdk` and other credential-chain auth modes)

## Profile IDs

OAuth logins create distinct profiles so multiple accounts can coexist.

- Default: `provider:default` when no email is available.
- OAuth with email: `provider:<email>` (for example `openai:user@example.com`).

Profiles live in the per-agent `openclaw-agent.sqlite` auth profile store.

## Rotation order

When a provider has multiple profiles, OpenClaw chooses an order like this:

<Steps>
  <Step title="Stored order override">
    The per-agent order set with `openclaw models auth order set --provider <id> <profileIds...>`.
  </Step>
  <Step title="Explicit config">
    `auth.order[provider]` (if set).
  </Step>
  <Step title="Configured profiles">
    `auth.profiles` filtered by provider.
  </Step>
  <Step title="Stored profiles">
    Per-agent SQLite auth profile entries for the provider.
  </Step>
</Steps>

With multiple Codex subscriptions, **Settings → Models → Provider access → OpenAI** shows one bar per quota window, with each segment showing what is left on that account. The Credits row shows each account's reported balance; a dash means none was reported. Select an account name for its plan and actions, or a segment for its reset time. When the order is editable, drag a segment (or use the arrow keys) to change the agent's stored priority. This does not change a session's explicitly selected account.

If no explicit order is configured, OpenClaw uses a round-robin order:

- **Primary key:** profile type (**OAuth, then static token, then API key**).
- **Secondary key for OAuth:** profiles with a usable access token before expired ones. Expired profiles stay eligible for refresh.
- **Next key:** `usageStats.lastUsed` (oldest first, within each type/state tier).
- **Cooldown/disabled profiles** are moved to the end, ordered by soonest expiry.

Signing in or saving an API key never writes an auth order. When you set an order for a provider, add each new profile to it yourself; `openclaw models status --probe` reports a profile left out as `excluded_by_auth_order`.

### Session stickiness (cache-friendly)

OpenClaw **pins the automatically chosen auth profile per session** to keep provider caches warm. It does **not** rotate on every request. An automatic pin may rotate or clear when:

- the session is reset (`/new` / `/reset`)
- the profile is in cooldown/disabled

Compaction does not change the selected auth profile.

Manual selection via `/model …@<profileId> -s` sets a **user override**. It survives `/new`, `/reset`, session rollover, compaction, and cooldowns. While that profile is in cooldown or disabled, OpenClaw uses the next eligible same-provider profile without replacing the pin. Removing a saved credential clears the selections that used it. A temporarily missing or expired credential does not. Changing provider clears an incompatible pin. `/model default -s` clears the model override and keeps a compatible auth pin.

<Note>
Auto-pinned and user-pinned profiles are both preferences. OpenClaw tries the selected profile first while eligible, then may rotate to another same-provider profile on auth failures, rate limits, billing limits, or timeouts. New runs prefer the pin again after its cooldown. After same-provider options run out, an API model can use a configured fallback.
</Note>

### OpenAI Codex subscription plus API-key backup

For OpenAI agent models, auth and runtime are separate. `openai/gpt-*` stays on the Codex harness while auth can rotate between a Codex subscription profile and an OpenAI API-key backup.

Use `auth.order.openai` for the user-facing order:

```json5
{
  auth: {
    order: {
      openai: ["openai:user@example.com", "openai:api-key-backup"],
    },
  },
}
```

Use `openai:*` for both ChatGPT/Codex OAuth profiles and OpenAI API-key profiles. When the subscription hits a Codex usage limit, OpenClaw records the reset time, tries the next ordered profile, and stays in the Codex harness. After the reset, the subscription profile is eligible again. Purchased credits on the same ChatGPT account cover exhausted included usage.

A user-pinned profile makes one account the durable first preference for that session. If it becomes unavailable, OpenClaw rotates through the remaining `auth.order.openai` profiles and returns to the pin after recovery.

Some providers keep automatic turns on one billing class, such as the [Google AI Ultra plan](/providers/google-ai-ultra-plan) rather than API-key billing. A plan limit or sign-in failure stops the turn instead of switching classes. To allow crossing, configure an explicit auth order such as `auth.order.google` that lists accounts from both classes.

Google AI Ultra plan models share one monthly token allowance; switching plan models does not give you another. Monthly exhaustion does not start a retry loop.

## Cooldowns

When a profile fails due to auth or rate-limit errors, OpenClaw moves to the next profile. Auth failures put the profile in cooldown. A timeout that looks like rate limiting counts as a rate limit.

A rate-limited profile enters cooldown only when the provider says how long to wait, and the cooldown lasts exactly that long. Timing comes from `retry-after-ms`, `Retry-After` (seconds or an HTTP date), retry text such as OpenAI's `Please try again in 6s` or Gemini's `Please retry in 32s`, or Google `RetryInfo.retryDelay`. Without a retry instruction, the reset time of an exhausted bucket applies: OpenAI `x-ratelimit-reset-*` or Anthropic `anthropic-ratelimit-*-reset`. Without any provider timing, the profile stays available for the next turn; the current turn still rotates. A later provider deadline extends a cooldown; repeated rate limits never lengthen it otherwise. Provider usage-window resets, such as Codex subscription limits, are separate blocks.

Model-scoped cooldowns still allow other models on the same profile. After a rate limit, an automatic fallback returns to an earlier profile in an explicit `auth.order` as soon as it is usable; a successful request clears its rate-limit record.

A model-silent or request timeout puts the profile in cooldown only when another profile or a model fallback is available.

A provider plugin can declare `managesOwnAvailability: true` in `openclaw.plugin.json` when its upstream gateway owns capacity recovery. This applies to the plugin's declared providers and skips only the stored rate-limit and overload cooldowns (`rate_limit` and `overloaded`). The separate in-memory shared rate-limit gate still applies, but a long `Retry-After` from one routed account holds later requests for 60 seconds at most. A limit the response names as organization, workspace, project, or provider-wide keeps the full retry time, as does every refusal from LiteLLM's own proxy limiter (`Rate limit exceeded for <descriptor>: ... Limit type: ...`, such as key or team quotas, and the legacy limiter's `LiteLLM Rate Limit Handler for rate limit type = ...` and `Max parallel request limit reached`), and every refusal from its model-capacity limiters, such as `Priority-based rate limit exceeded` or `Model capacity reached`. A LiteLLM refusal for a quota that follows the key (`api_key`, `user`, `team`, `team_member`, `organization`, or the legacy `key`, `user`, and `team` scopes) holds every model that sends the same credential to the same endpoint; other refusals hold only the model that received them. ClawRouter, LiteLLM, OpenRouter, and Kilo Gateway use this declaration. Billing, authentication, permanent credential failures, and provider-reported subscription blocks remain enforced. Routing and auth status use the same policy, including before the provider runtime loads. A rate-limit or overload window stored before the declaration is ignored, and a later failure of another kind starts its own window. Its failure count restarts too, unless another active restriction, such as a billing disable or subscription block, keeps the count. There is no user configuration setting.

For CLI-backed runtimes, a terminal credential failure cools down the selected profile before model fallback, and a successful run clears stale failures.

A successful ChatGPT quota check replaces the saved subscription reset with the provider's current one. The profile stays blocked until that reset.

<AccordionGroup>
  <Accordion title="What lands in the rate-limit / timeout bucket">
    The rate-limit bucket is broader than plain `429`: it also includes provider messages such as `Too many concurrent requests`, `ThrottlingException`, `concurrency limit reached`, `workers_ai ... quota limit exceeded`, `throttled`, `resource exhausted`, and periodic usage-window limits such as `weekly limit reached`, `monthly limit exhausted`, or Claude Code's `You've hit your session limit · resets 3pm`.

    Format/invalid-request errors are usually terminal, so OpenClaw shows them instead of rotating profiles. Known repair paths can opt in: for example, Cloud Code Assist tool call ID validation failures are sanitized and retried once through the `allowFormatRetry` policy.

    HTTP 400/422 responses with no body or only a redaction placeholder stay unclassified.

    OpenAI-compatible stop/finish reasons such as `Unhandled stop reason: error`, `stop reason: error`, `reason: error`, and `Provider finish_reason: error` are classified as **`server_error`** (status 500), not timeout. They still allow failover. Transport-shaped reasons such as `Provider finish_reason: abort`, `network_error`, and `malformed_response` are timeouts (status 408).

    Unclassified `5xx` failures, including `502` and `503`, are **`server_error`**. HTTP `529` is **`overloaded`**. `408`, `504`, `522`, `524`, and nginx `499` are **`timeout`**.

    Text-only envelopes such as `Google Generative AI API error (503): ...` use the same mapping. Explicit numeric status fields take precedence.

    Some generic server text is also a failover-worthy timeout: the stream-wrapper message `An unknown error occurred` (from streams ending with `stopReason: "aborted"` or `stopReason: "error"`), and JSON `api_error` payloads with text such as `internal server error`, `unknown error, 520`, `upstream error`, or `backend error`.

    OpenRouter's bare `Provider returned error` is a timeout only for OpenRouter. `LLM request failed with an unknown error.` does not trigger failover by itself.

  </Accordion>
  <Accordion title="SDK retry-after caps">
    For Stainless-based SDKs such as Anthropic and OpenAI, OpenClaw caps SDK-internal `retry-after-ms` and `retry-after` waits at 60 seconds by default and returns longer waits immediately so failover can run. Tune or disable the cap with `OPENCLAW_SDK_RETRY_MAX_WAIT_SECONDS`. See [Retry behavior](/concepts/retry).
  </Accordion>
  <Accordion title="Model-scoped cooldowns">
    Rate-limit cooldowns can also be model-scoped:

    - OpenClaw records `cooldownModel` for rate-limit failures when the failing model id is known.
    - If two models hit timed rate limits on the same profile, each keeps its own deadline. A third model can still reply.
    - Billing/disabled windows still block the whole profile across models.

  </Accordion>
</AccordionGroup>

Other cooldowns, apart from rate limits, billing and permanent auth failures, scale with the profile's recent error count:

- 1st failure: 30 seconds
- 2nd failure: 1 minute
- 3rd+ failure: 5 minutes (cap)

Counters reset after the profile's failure window passes.

State is stored in the per-agent SQLite auth state under `usageStats`:

```json
{
  "usageStats": {
    "provider:profile": {
      "lastUsed": 1736160000000,
      "cooldownUntil": 1736160600000,
      "errorCount": 2
    }
  }
}
```

<a id="rate-limit-fallback-stickiness" />

### Session fallback stickiness

Switching models mid-session discards the provider prompt cache. After a normal turn falls back because the selected model hit a rate limit, that session's next turns try the successful fallback first. Each successful use extends a 10-minute idle window, up to 30 minutes from the first fallback. After a [safety refusal failover](#safety-refusal-failover), the answering model stays first with no window or cap until `/new` or `/reset`. The selected model stays next in the chain.

This preference is per session and in memory. Restarting, a fallback failure, changing the selected model, or removing the fallback from the chain clears it. It never applies to strict selections, turns rerouted by a `before_model_resolve` hook, or other sessions. Internal model calls do not use it. `/status` shows the active fallback.

## Auth failure skip cache

By default, every new turn retries each fallback candidate, including ones that recently failed with `auth` or `auth_permanent`.

Opt in to skip repeat auth failures with:

```bash
OPENCLAW_FALLBACK_SKIP_TTL_MS=60000
```

When enabled, OpenClaw skips a non-primary fallback candidate for that session, provider, model, and profile after an auth failure. Primary candidates are never skipped, so an explicit user model selection still shows the real auth error. The cache is in memory and clears on Gateway restart.

The value is a TTL in milliseconds. `0` or unset disables the cache. Positive values are clamped between 1 second and 10 minutes.

## Billing disables

Billing/credit failures (for example "insufficient credits" / "credit balance too low") are failover-worthy. OpenClaw marks the credential as **disabled** for ten minutes and rotates to the next eligible profile/provider.

When a provider says a request needs more credits or fewer `max_tokens`, the reply
suggests lowering the maximum output tokens: the requested budget exceeds the
available credit, not necessarily that the account is empty. Key spending limits
get key-limit guidance. OpenClaw does not lower limits or retry automatically.

Configured inline API keys cannot retry during a disable window. Another billing failure starts a new ten-minute window. Stored auth profiles can recover early through periodic checks of the primary provider. Recharging does not clear the window by itself.

<Note>
Not every billing-shaped response is `402`, and not every HTTP `402` lands here. Explicit billing text stays in the billing bucket even with `401` or `403`. Provider-specific matchers apply only to their provider, for example OpenRouter `403 Key limit exceeded`.

Temporary `402` usage-window and organization/workspace spend-limit errors are classified as `rate_limit` when the message looks retryable (for example `weekly usage limit exhausted`, `daily limit reached, resets tomorrow`, or `organization spending limit exceeded`). They use the short cooldown path.
</Note>

High-confidence permanent-auth failures (revoked/deactivated keys, deactivated workspaces) use the same ten-minute disable window, because some providers return auth-looking errors during incidents.

State is stored in the per-agent SQLite auth state:

```json
{
  "usageStats": {
    "provider:profile": {
      "disabledUntil": 1736178000000,
      "disabledReason": "billing"
    }
  }
}
```

Overloaded and rate-limit errors allow one same-provider profile rotation by default before moving to the next model fallback, after same-model recovery. After a temporary authentication failure, the embedded runner tries one refresh of the selected account, then the next account or model. For a rate limit the same model cannot wait out, it goes directly to the next model.

Fallback is blocked when an action that is not safe to repeat started or may have started. A tool call rejected before it ran does not block fallback.

## Model fallback

If all profiles for a provider fail, OpenClaw moves to the next model in `agents.defaults.model.fallbacks` when the failure matches a failover reason below. This includes `model_not_found` for HTTP 404, but not a 404 whose body names a more specific cause such as context overflow, session expiry, billing, authentication, or request format. In fallback state, `empty_response` means the provider returned no usable message, `no_error_details` means it returned `Unknown error (no error details in response)`, and `unclassified` means no classifier matched.

Provider-busy signals such as `ModelNotReadyException` count as overloaded and follow the same one-rotation-then-fallback policy as rate limits.

`agents.defaults.timeoutSeconds` and run-specific model timeouts apply to each candidate. After a timeout, the next fallback gets its own full budget, so total time can exceed the setting. User cancellation stops the whole chain, and outer deadlines such as the cron scheduler's still apply. See [Agent timeouts](/concepts/agent-loop#timeouts).

Rate limits get up to **16 total attempts (15 retries) per consecutive outage** before profile rotation or model fallback (the shorter TPM window above applies when a fallback is available). Backoff starts near one second, grows with jitter, and caps at 60 seconds for rate limits and 30 seconds for other transient failures. Provider timing sets the minimum wait, subject to `retry.provider.maxRetryDelayMs`. Other transient failures get eight retries within 90 seconds. A successful response resets the count. When the budget runs out, OpenClaw rotates profiles, moves to a fallback, or shows an error.

The session setting `retry.provider.maxRetries` overrides this retry count for the embedded runtime and local Codex, Copilot, and Muse runs. `0` disables these retries; rate limits stay capped at 16 attempts. It is not an `openclaw.json` key and does not change native request retries. The embedded-only `retry.provider.maxRetryDelayMs` and `timeoutMs` settings keep their scope. See [Retry policy](/concepts/retry).

While waiting, the Control UI shows **Retrying… n/16** for rate limits. Failed retries are not saved as assistant messages; a final failure shows one error.

Failure messages keep the provider's HTTP status: a provider HTTP 500 stays a server error. `messages.providerErrorDetails` controls the provider's `Error details:` line per audience:

| Key            | Default | Audience                                              |
| -------------- | ------- | ----------------------------------------------------- |
| `direct`       | `true`  | Direct replies and live Control UI                    |
| `group`        | `false` | Groups and channels (first sentence, ≤200 characters) |
| `history`      | `true`  | Newly saved failure notices                           |
| `cronWebhooks` | `true`  | Cron completion and failure webhooks                  |

Credentials and recognizable emails, IDs, URLs, hosts, IP addresses, and file paths are stripped for every audience; this is pattern-based, not a privacy guarantee. `messages.groupChat.providerErrorDetails` is an alias for `group`; the new key wins. `history: false` keeps new saved notices generic without rewriting old ones, and disabling `cronWebhooks` leaves local cron run history unchanged. Timeout details include the reported stage, known limit, elapsed time, and retries when available. Connection failures stay transport errors. Raw response bodies and transport diagnostics stay out of the reply.

Gateway transcript-validation failures are local format errors. They do not cool down healthy credentials, and the error names the rejected transcript entry with recovery steps.

A message saying only that a model is "not available" does not mean it was retired. Configuration guidance appears only for a missing-model response or an explicit account/model restriction.

A chat reply can use the agent's configured fallbacks even when you pick a different API model, such as `/model ollama/qwen3.5:27b`. The agent's primary is tried as a backup only if it is in the fallback list. One-off CLI model overrides stay strict.

### Candidate chain rules

OpenClaw builds the candidate list from the currently requested `provider/model` plus configured fallbacks.

<AccordionGroup>
  <Accordion title="Rules">
    - The requested model is first unless rate-limit session stickiness tries a fallback ahead of it.
    - Configured fallbacks are deduplicated by provider, model, and named account, but not filtered by the model allowlist. A same-model fallback such as `anthropic/claude-sonnet-4-6@anthropic:backup` stays separate from a primary without a named account.
    - If the run is already on a configured fallback in the same provider family, OpenClaw keeps using the full chain.
    - Without an explicit fallback override, configured fallbacks are tried before the configured primary even if the requested model uses a different provider, and the configured primary is appended at the end.
    - When a caller supplies `fallbacksOverride`, the runner uses exactly the requested model plus that list. An empty list disables fallback and does not append the primary.
    - Plugins can return `fallbacksOverride` from `before_model_resolve` to select a run-scoped chain, including `[]`. See [local model routing](/plugins/hooks/prompt-and-session#restrict-a-run-to-local-models).
    - After context overflow recovery runs out, candidates with a known larger context window are tried first, keeping configured order within each group. Effective `contextTokens` caps apply. Unknown or smaller-window candidates stay eligible afterward.

  </Accordion>
</AccordionGroup>

### Which errors advance fallback

<Tabs>
  <Tab title="Continues on">
    - auth failures
    - rate limits and cooldown exhaustion
    - overloaded/provider-busy errors
    - timeout-shaped failover errors
    - billing disables
    - `model_not_found`, including eligible HTTP 404 responses
    - context overflow after compaction and tool-result trimming cannot make the request fit, if the turn is safe to replay. Model locks, empty fallback overrides, and operator restrictions still apply
    - `LiveSessionModelSwitchError` for a stale current or earlier candidate. A switch to a CLI starts a new attempt on that CLI without the previous model's backups
    - a provider request-size ceiling reaching the fallback boundary through a plugin harness that owns its transport; a differently provisioned candidate may accept the request
    - a replay-safe [safety refusal](#safety-refusal-failover)
    - other unrecognized errors when there are still remaining candidates

  </Tab>
  <Tab title="Does not continue on">
    - explicit aborts that are not timeout/failover-shaped
    - an incomplete embedded reply ending with a normal `stop` after same-model recovery, unless the harness classifies it as a fallback failure
    - context overflow after tool effects or delivered replies that cannot be replayed
    - a provider request-size ceiling inside an embedded run (for example Groq's `413 ... on tokens per minute (TPM): Limit 8000, Requested 8098`). Chat shows the tokens needed and allowed. In an established chat, `/new` or `/reset` clears the history from the next request. If the first turn already exceeds the limit, choose a model or provider with a higher limit
    - a final unknown error when there are no candidates left
    - provider refusals excluded from [safety refusal failover](#safety-refusal-failover)

  </Tab>
</Tabs>

A successful context-overflow fallback shows a warning. If no candidate succeeds, the original overflow guidance is shown.

### Safety refusal failover

By the project owner's decision, a structured provider safety-classifier refusal, such as Anthropic `bio` or `cyber` or an OpenAI cyber-policy refusal, moves to the next configured fallback in the same turn ([Anthropic's guidance](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback)). The turn must be replay-safe on the OpenClaw runtime: no non-replayable tool call and nothing delivered. The fallback gets the bounded [context handoff](#history-after-a-switch) plus the declined request, and the session then starts on the answering model ([stickiness](#session-fallback-stickiness)). If none answers, the refusal ends the turn.

These stay terminal: `reasoning_extraction`, misalignment precautions, a refusal the model wrote itself, and every refusal when `agents.defaults.embeddedAgent.cyberFailover.mode` is `"off"`. An unanswered OpenAI cyber refusal can still use [Access escalation](#automatic-cyber-policy-escalation). Anthropic direct API-key requests first try Anthropic's [in-request fallback](/providers/anthropic#safety-refusal-fallback-claude-opus-5-and-fable-5).

### Misalignment precautions

An OpenAI `misalignment_policy_violation` stops further work in the conversation.
It means the agent's reading of the task needs review, not that the user violated
a policy. OpenClaw keeps the provider findings and holds queued messages.

In the Control UI, choose **Review findings**. When a supported Codex or ChatGPT
Responses runtime supplies a continuation, the dialog shows its exact message
before offering **Acknowledge findings and continue**. Confirmation applies only to
that session and those findings, and keeps the runtime, model, sandbox, and
approval settings. The continuation is sent once as the next user turn. Queued
messages stay held for individual review.

To drop the review instead, choose **Reset chat** in the review dialog, or send
`/reset` in a channel conversation. This starts a fresh session and sends nothing
to the provider. Ordinary sends, Talk, and queued input stay paused until you
continue or reset.

Ordinary API-key Responses and incognito conversations do not offer continuation.
Stopping does not undo completed actions. See [OpenAI's misalignment monitoring
guide](https://developers.openai.com/api/docs/guides/safety-checks/misalignment-monitoring).

<a id="cooldown-skip-vs-probe-behavior" />

### Cooldown skip vs check behavior

When every auth profile for a provider is in cooldown, OpenClaw decides per candidate:

<AccordionGroup>
  <Accordion title="Per-candidate decisions">
    - Persistent auth failures skip the whole provider immediately.
    - Billing disables usually skip, but the primary candidate can still be checked on a throttle so it can recover without a restart.
    - The primary candidate may be checked near cooldown expiry, at most once every 30 seconds per provider and agent directory.
    - Same-provider fallback siblings can be tried despite cooldown when the failure looks transient (`rate_limit`, `overloaded`, or unknown), for example when a rate limit applies to one model only.
    - Transient cooldown checks are limited to one per provider per fallback run, so one provider does not stall cross-provider fallback.

  </Accordion>
</AccordionGroup>

## Session overrides and live model switching

Fallback never writes model-selection fields, so it cannot replace a newer manual selection.

Live model switching follows these rules:

- Only explicit user model changes mark a pending live switch: `/model`, `session_status(model=...)`, and `sessions.patch`.
- Fallback rotation, heartbeat overrides, and compaction never mark a live switch.
- The next turn starts from the current selection, unless rate-limit stickiness tries a fallback first. A manual selection made during the previous run wins.
- Stored auto fallback overrides are cleared when their origin recovers, or immediately by `/new`, `/reset`, and `sessions.reset`.
- Outside group and channel conversations, replies announce fallback transitions and recovery once per change.
- `/status` shows the selected model and, when different, the active fallback model and reason.
- If a live switch points at a later candidate in the fallback chain, OpenClaw jumps directly to it.
- A live switch can select a model outside the fallback chain; that model can complete the same turn.

### History after a switch

When a direct API model (the embedded runner) takes over a conversation, by an explicit switch or an automatic fallback, OpenClaw sends it a bounded view of the conversation as request history. The view is chosen without a model call, and nothing is compacted or rewritten:

- A history that fits both limits is sent whole. So is a return to a model whose prompt cache is still alive (a warm return), plus the turns it missed, when they fit. The cache lifetime follows the route's cache policy: none when `cacheRetention` is `none`, the configured OpenAI lifetime, or else 5 minutes (1 hour when only a 1-hour cache was written), counted from that model's last reply. An unknown lifetime counts as cold.
- Otherwise the view defaults to 8% of the destination model's context window (window tokens × 4 bytes × 0.08): 64,000 bytes at 200k tokens or 320,000 bytes at 1M. Tune it with `agents.defaults.contextHandoff.windowShare` (`0 < share <= 1`) and `agents.defaults.contextHandoff.maxBytes` (fixed ceiling such as `"256kb"`; `0` removes the ceiling, and with `windowShare` unset disables truncation). A lower `agents.defaults.compaction.maxActiveTranscriptBytes` narrows it further.
- It keeps whole messages, and a tool result always stays with its call: the latest compaction summary, the first user message, the latest user message and assistant reply, and the latest tool call with its result. It fills the remaining space with conversation, newest first. Older tool calls and results come last, newest first, only if the whole view stays within 64,000 bytes. The pointer says how many messages were left out.
- When keep-warm holds an idle summary for the previous model, the view uses it instead of the history it covers. With `compaction.idle`, `compaction.enabled`, or `promptCacheKeepWarm` off, no held summary is used.
- The current request is always sent whole and once. On a fallback, tool calls that already ran for it stay in the view with their results, so the new model does not repeat them.
- On the new model's later turns, the view stays identical and new turns are appended, so its prompt cache keeps working. When a later turn reaches the compaction threshold, the summary is made from the full transcript.
- A tool result longer than 4,000 characters becomes a short stub. When `sessions_history` is available, the stub names its message id and the pointer explains how to read it (`includeTools: true`).
- The first line is a pointer: the previous model, the session key, how many messages are included, the ids of up to 8 of the newest left-out messages, and how to look them up with `sessions_history`. Without `sessions_history`, the pointer suggests `sessions_search` if available, or says to ask the user.
- The view adds nothing to the transcript. The Control UI labels the model change or fallback divider **Context handoff** (previous model → new model) as soon as the request is sent (hover shows **Context handoff sent** while the turn runs), then keeps the label from the record on the replies. The record saves the prompt size of the last reply before the view. With it and the new model's first reply's own prompt size, the divider shows both (for example `182.4k → 24.1k tokens`); otherwise hovering shows **Context handoff done**. Replies saved before the record carried that size show no sizes.
- A switch or fallback into Claude CLI, the Codex app-server, or an ACP agent uses the same view to seed a new native session. A resumed Codex thread gets only the messages it missed.
- Other CLI backends and custom context engines keep their own history handling. Changing only the runtime between the Codex app-server and the direct API for the same provider and model is not a switch.

The same view serves a large session that returns to the same model after its prompt cache expired, when no idle summary applies. See [Idle summary](/reference/prompt-caching#idle-summary).

The full transcript stays in the session.

## User-visible fallback notices

By default, OpenClaw sends a status notice in direct chats with the Gateway owner when a session moves onto an auto-selected fallback. When `commands.ownerAllowFrom` names an owner, other people's direct chats do not get the notice; with no owner configured, every direct chat gets it:

| Key                             | Type                         | Default    | Meaning                                                                                                             |
| ------------------------------- | ---------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------- |
| `messages.modelFallbackNotices` | `"direct"`, `"all"`, `"off"` | `"direct"` | Use `"all"` to include groups, channels, and non-owner members; use `"off"` to hide fallback and Ultrafast notices. |

```text
↪️ Model Fallback: <fallback> (selected <primary>; <reason>)
```

When a later check succeeds and the session returns to the selected primary, OpenClaw sends:

```text
↪️ Model Fallback cleared: <primary> (was <fallback>)
```

These notices are operational messages, not assistant content. They are sent once per change of selected model, answering model, or displayed reason. Group and channel conversations and non-owner direct chats show them only with `"all"`; room events, synthetic turns, and scheduled turns stay silent. Authentication failures say **sign-in failed**, or **&lt;provider&gt; sign-in expired** when all selected credentials are expired. Group notices include provider error text only with `messages.providerErrorDetails.group`. They do not count as the first reply in threaded channels and are excluded from text-to-speech.

In the Control UI, fallback attempts appear as dividers showing the previous model, the model tried, and the reason. If routing retries the same model, chat says so. A **Returned to selected model** divider marks a successful return.

While recovering, the Control UI shows **Retrying…**, a countdown when a retry deadline is known, or **Trying fallback model…**. Failed attempts do not become warning messages.

Channels that show progress drafts (for example Slack, Telegram and Discord) show one headline while a request is retried: **Connection dropped, retrying…** after a dropped connection or timeout, **Model busy, retrying…** after a rate limit, overload or provider error, and **Still working. Retrying…** otherwise. The headline clears when output starts.

If the run finally fails, the Control UI shows one failure notice. Partial output stays visible. **Try again** sends a continuation that checks completed work before retrying actions, and **Change model** opens the model picker. Neither replays the original prompt or clears an unsent draft.

## Observability and failure summaries

`runWithModelFallback(...)` records per-attempt details that feed logs and user-facing cooldown messaging:

- provider/model attempted
- reason (`rate_limit`, `overloaded`, `billing`, `auth`, `model_not_found`, and similar failover reasons)
- optional status/code
- human-readable error summary

Structured `model_fallback_decision` logs also include `fallbackStepFromModel`, `fallbackStepToModel`, `fallbackStepFromFailureReason`, `fallbackStepFromFailureDetail`, and `fallbackStepFinalOutcome` when a candidate fails, is skipped, or a later fallback succeeds.

For a missing-model fallback, look for a `model_fallback_decision` event whose `reason` or `fallbackStepFromFailureReason` is `model_not_found`.

When every candidate fails, the runner returns or throws a `FailoverError` with the attempt records. The reply can then say something specific, such as "all models are temporarily rate-limited", with the soonest cooldown expiry when known. Unrelated model-scoped rate limits are ignored; a matching one reports the last expiry that still blocks that model.

When chat skips its only model, it shows the provider's reset date if known.

A provider entry bound to one saved account reports only that account's reset.
When every account for a model is rate-limited with its own reset, chat names the
account that resets first and the one that resets last, for example "Retry with
account 1 in 10 minutes. Account 2 resets in 60 minutes." To try sooner, choose
another model or set up fallbacks in Settings. Accounts are numbered in auth
profile ID order; `openclaw models auth list --provider <id>` lists profiles in
the same order. Chat never shows profile IDs, emails, or keys.

## Related config

See [Gateway configuration](/gateway/configuration) for:

- `auth.profiles` / `auth.order`
- `agents.defaults.model.primary` / `agents.defaults.model.fallbacks`
- `agents.defaults.imageModel` routing
- [`openclaw models`](/cli/models) — inspect resolved defaults and fallbacks

See [Models](/concepts/models) for the broader model selection and fallback overview.

See [Model providers](/concepts/model-providers) for provider setup, credentials, and per-provider model catalogs.
