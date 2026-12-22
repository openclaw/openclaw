---
summary: "How OpenClaw rotates auth profiles and falls back across models"
read_when:
  - Diagnosing auth-profile rotation, cooldowns, or model fallback behavior
  - Updating failover rules for auth profiles or models
  - Understanding how session model overrides interact with fallback retries
title: "Model failover"
sidebarTitle: "Model failover"
---

OpenClaw handles model failures in this order:

1. **Same-model retries** for temporary rate limits and provider failures. The agent keeps completed work, and you can cancel.
2. **Auth-profile rotation** within the current provider.
3. **Model fallback** to the next model in `agents.defaults.model.fallbacks`.

To set a fallback chain:

```json5
{
  agents: {
    defaults: {
      model: {
        primary: "openai/gpt-6-astra",
        fallbacks: ["anthropic/claude-sonnet-4-6"],
      },
    },
  },
}
```

`/status` shows the selected model and, when different, the model that answered. Fallback never changes the selected model.

Some failures skip steps:

| Failure                                                 | What happens                                                                                                                                                                                           |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Unknown, missing, or retired model                      | Goes straight to the fallback. Without one, shows the error.                                                                                                                                           |
| Model server without enough memory                      | No retry and no cooldown. Uses a fallback, or asks you to choose a smaller model or free memory.                                                                                                       |
| Output-token limit                                      | Continues once, then shows the unfinished result. For Responses, the limit (`max_output_tokens`) includes reasoning; set it with `maxTokens`. Raw model runs and `promptMode: "none"` do not continue. |
| Local worker, transcript, session, or MCP cleanup error | No fallback, because another provider cannot fix it. Check for completed work before trying again.                                                                                                     |

Usage totals include every model that completed a call during the turn. If one of their prices is unknown, the total cost is unknown.

## Runtime flow

<Steps>
  <Step title="Build the candidate chain">
    Start from the session's selected model and its [fallback policy](#selection-source-policy).
  </Step>
  <Step title="Try the current provider">
    Retry temporary failures, then rotate auth profiles.
  </Step>
  <Step title="Move to the next model">
    Continue when the error [allows fallback](#which-errors-advance-fallback).
  </Step>
  <Step title="Answer or report">
    Use the first model that answers, for this turn. If all fail, show the error and the soonest cooldown expiry when known.
  </Step>
</Steps>

Rate-limit and safety-refusal fallbacks can stay first for later turns through [session stickiness](#session-fallback-stickiness).

Fallback is blocked when an action that is not safe to repeat has started or may have started. When a turn must resume from recorded tool results, OpenClaw skips CLI backends and native runtimes that can only start a new turn. A fallback that only relays a completed task result cannot start new delegated work.

Cloud worker sessions keep the OpenClaw runtime during automatic fallback. An explicit, incompatible runtime reports a placement error.

## Automatic cyber-policy escalation

When OpenAI refuses a request under its cyber policy and no fallback answers ([safety refusal failover](#safety-refusal-failover)), OpenClaw can retry once on the same model and account with `access_programs: { cyber: "daybreak_blue" }`. This **Access configuration retry** is not model failover, so an exact model pin stays in force.

It runs only when all of these are true:

- `cyberFailover.mode` is `"auto"`, the default.
- The turn had no side effects.
- The account advertises Blue for this model, runtime, and route.
- The turn is not already using Blue or Red.

The retry applies to one turn and saves no setting. If it fails, you see the original refusal. If authorization is denied, OpenClaw pauses Blue attempts for that session, model, and account for `cooloffMs`. Native Codex uses its [own retry](/plugins/codex-harness/runtime-behavior#automatic-daybreak-escalation).

To turn it off:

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

`"off"` also turns off [safety refusal failover](#safety-refusal-failover). `openclaw doctor --fix` removes the retired `cyberFailover.model` setting. For [deprecated Blue and Red aliases](/providers/openai/models#daybreak-alias-retirement), choose a specific model and Access program available to your account.

## Selection source policy

How a model was selected decides whether fallbacks apply:

| Selection                                                                                     | Fallbacks                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Default: `agents.defaults.model.primary`                                                      | `agents.defaults.model.fallbacks`.                                                                                                                                                                                                                       |
| Agent primary: `agents.entries.*.model`                                                       | None, unless that agent's model object has its own `fallbacks`.                                                                                                                                                                                          |
| Agent fallbacks only: `model: { fallbacks: [...] }`                                           | That list, with the shared primary. `[]` disables fallbacks.                                                                                                                                                                                             |
| ACP agent primary (`runtime.type: "acp"`)                                                     | The primary selects the external harness model. Native calls use `agents.defaults.model`, unless the agent sets `model.fallbacks`. Commands such as `/btw` run only their selected model.                                                                |
| API model chosen in chat: `/model`, the picker, `session_status(model=...)`, `sessions.patch` | The agent's configured fallbacks, which can route to another provider with different costs. The agent's primary is a backup only if it is in the list.                                                                                                   |
| CLI chosen in chat, such as Claude CLI or Gemini CLI                                          | None. Stays on that CLI.                                                                                                                                                                                                                                 |
| One-off CLI model override, or a model-selection lock                                         | None.                                                                                                                                                                                                                                                    |
| Cron `payload.model` / `--model`                                                              | Configured fallbacks, unless the job sets `payload.fallbacks`. `payload.fallbacks: []` disables them.                                                                                                                                                    |
| Model chosen when launching a hidden native subagent                                          | The first list set, in this order: child, default child, agent, then default model chain. An explicit list, including `[]`, is final. A choice saved by an older version has no fallbacks on system-started turns unless it matches the agent's primary. |

Choosing **Default** stores `modelOverrideSource: "default"`, so a child session does not inherit its parent's model. A `modelOverride` without `modelOverrideSource` counts as a user override. To clear an override, call `sessions.patch` with `model: null`. Older `modelOverrideSource: "auto"` entries are checked every 5 minutes and cleared once the original model recovers; `/new`, `/reset`, and `sessions.reset` also clear them.

With an empty chain, if a wildcard policy excludes the primary, the run fails instead of picking another model. In **Settings → Agents → Overview**, removing every fallback chip saves an empty chain.

## Auth storage (keys + OAuth)

OpenClaw uses **auth profiles** for API keys and OAuth tokens.

- Secrets and routing state live in `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`.
- Config `auth.profiles` and `auth.order` hold **metadata and routing only**, no secrets.
- `openclaw doctor --fix` imports legacy `credentials/oauth.json`, `auth-profiles.json`, `auth-state.json`, and per-agent `auth.json` files. An agent cannot run until its legacy credential files are migrated.

| Credential type   | Fields                                                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `type: "api_key"` | `{ provider, key }`                                                                                                             |
| `type: "oauth"`   | `{ provider, access, refresh, expires, email? }`, plus `projectId` or `enterpriseUrl` for some providers                        |
| `type: "token"`   | Static bearer-style token, which can expire. OpenClaw does not refresh it. Used for `aws-sdk` and other credential-chain modes. |

See [OAuth](/concepts/oauth).

## Profile IDs

Each OAuth login creates its own profile, so several accounts can coexist: `provider:<email>` (for example `openai:user@example.com`), or `provider:default` without an email.

## Rotation order

OpenClaw uses the first source that applies:

1. The per-agent order from `openclaw models auth order set --provider <id> <profileIds...>`.
2. `auth.order[provider]` in config.
3. `auth.profiles` for the provider.
4. Stored profiles for the provider.

Without an explicit order, profiles rotate:

1. By type: **OAuth, then static token, then API key**.
2. OAuth profiles with a usable access token come before expired ones, which can still refresh.
3. Least recently used first (`usageStats.lastUsed`).
4. Profiles in cooldown or disabled go last, soonest expiry first.

Signing in or saving an API key never changes an order you set, so add each new profile yourself. `openclaw models status --probe` reports one you left out as `excluded_by_auth_order`.

With several Codex subscriptions, **Settings → Models → Provider access → OpenAI** shows what is left on each account and its credits. Select a segment for its reset time. Drag it, or use the arrow keys, to change the agent's stored order.

### Session stickiness (cache-friendly)

OpenClaw keeps one auth profile per session so the provider's cache stays warm. An automatically chosen profile changes only when the session is reset or the profile is in cooldown or disabled.

To choose a profile yourself, use `/model …@<profileId> -s`. Your choice survives `/new`, `/reset`, compaction, and cooldowns. While it is unavailable, OpenClaw uses the next eligible profile from the same provider, then a configured fallback, and returns to your choice later. Removing the credential or changing provider clears it; a temporarily missing or expired credential does not. `/model default -s` clears the model override and keeps a compatible profile.

### OpenAI Codex subscription plus API-key backup

To use a Codex subscription first and an OpenAI API key as backup, list both in `auth.order.openai`:

```json5
{
  auth: {
    order: {
      openai: ["openai:user@example.com", "openai:api-key-backup"],
    },
  },
}
```

Both kinds of profile use `openai:*` IDs. When the subscription hits a usage limit, OpenClaw tries the next profile, stays in the Codex harness, and returns to the subscription after its reset. Purchased credits on the same ChatGPT account cover exhausted included usage.

Some providers, such as the [Google AI Ultra plan](/providers/google-ai-ultra-plan), do not switch automatic turns from plan billing to API-key billing. A plan limit or sign-in failure stops the turn. To allow the switch, list accounts of both kinds in an explicit order such as `auth.order.google`. Google AI Ultra plan models share one monthly token allowance, so changing plan models does not add quota.

## Cooldowns

A failed profile is put in cooldown, and OpenClaw tries the next one.

| Failure                             | Cooldown                                                                                                                                                    |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rate limit                          | The provider's own timing: `retry-after-ms`, `Retry-After`, retry text, or quota reset headers. Without any, the profile stays available for the next turn. |
| Usage window, such as a Codex limit | Until the provider's reset. A successful ChatGPT quota check updates the saved time.                                                                        |
| Billing or permanent auth failure   | [Disabled for ten minutes](#billing-disables).                                                                                                              |
| Other failures                      | 30 seconds, then 1 minute, then 5 minutes (cap). The count resets after the failure window passes.                                                          |

- A rate limit with a known model ID blocks only that model (`cooldownModel`). Other models on the profile still work. Billing blocks cover the whole profile.
- With an explicit `auth.order`, OpenClaw returns to an earlier profile as soon as it is usable.
- A timeout puts the profile in cooldown only when another profile or fallback is available.
- Saved cooldowns survive a Gateway restart.
- A provider plugin can set `managesOwnAvailability: true` in `openclaw.plugin.json` to skip `rate_limit` and `overloaded` cooldowns. ClawRouter, OpenRouter, and Kilo Gateway do. Billing, authentication, and subscription blocks still apply. There is no user setting.

Anthropic and OpenAI SDK waits (`retry-after-ms`, `retry-after`) are capped at 60 seconds so failover can run. Change or disable the cap with `OPENCLAW_SDK_RETRY_MAX_WAIT_SECONDS`. See [Retry behavior](/concepts/retry).

How errors are classified:

| Reason         | Examples                                                                                                                                                                                                                                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rate_limit`   | `429`, `Too many concurrent requests`, `ThrottlingException`, `concurrency limit reached`, `workers_ai ... quota limit exceeded`, `throttled`, `resource exhausted`, `weekly limit reached`, `monthly limit exhausted`, `You've hit your session limit · resets 3pm`                                     |
| `overloaded`   | `529`, `ModelNotReadyException`                                                                                                                                                                                                                                                                          |
| `server_error` | Other `5xx` such as `502` and `503`; `Unhandled stop reason: error`, `stop reason: error`, `reason: error`, `Provider finish_reason: error`                                                                                                                                                              |
| `timeout`      | `408`, `499`, `504`, `522`, `524`; `Provider finish_reason: abort`, `network_error`, `malformed_response`; `An unknown error occurred`; `api_error` payloads such as `internal server error`, `unknown error, 520`, `upstream error`, or `backend error`; for OpenRouter only, `Provider returned error` |

Invalid-request errors are usually shown instead of rotating profiles. HTTP 400/422 responses without details stay unclassified. `LLM request failed with an unknown error.` does not trigger failover by itself.

Cooldown state is in the per-agent database under `usageStats`:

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

Switching models discards the provider's prompt cache, so a session can stay on a successful fallback:

- **After a rate limit:** the fallback is tried first for 10 minutes after its last use, up to 30 minutes in total.
- **After a [safety refusal](#safety-refusal-failover):** the answering model stays first until `/new` or `/reset`.

A Gateway restart, a fallback failure, changing the selected model, or removing the fallback from the chain also ends this. It never applies to selections without fallbacks or turns rerouted by a `before_model_resolve` hook.

## Auth failure skip cache

Every new turn retries each fallback, including ones that recently failed with `auth` or `auth_permanent`. To skip those for a while, set a time in milliseconds:

```bash
OPENCLAW_FALLBACK_SKIP_TTL_MS=60000
```

`0` or unset turns this off. Positive values are limited to between 1 second and 10 minutes. The primary model is never skipped, so you still see its auth error. The cache clears on Gateway restart.

## Billing disables

Billing failures, such as "insufficient credits" or "credit balance too low", **disable** the credential for ten minutes, and OpenClaw moves to the next profile or provider. Another failure starts a new ten minutes. High-confidence permanent auth failures, such as revoked keys or deactivated workspaces, do the same.

Recharging does not end the window by itself. Stored profiles for the primary provider can recover early through periodic checks. Inline API keys in config must wait.

- Billing text counts as billing even with `401` or `403`. OpenRouter's `403 Key limit exceeded` counts too.
- A temporary `402` usage or spend limit counts as `rate_limit`, for example `weekly usage limit exhausted`, `daily limit reached, resets tomorrow`, or `organization spending limit exceeded`.
- If a request needs more credits or fewer `max_tokens`, lower the maximum output tokens. The account may not be empty. OpenClaw does not lower limits for you.

State is in the per-agent database:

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

## Model fallback

When `dispatch_action` calls the built-in `read` tool or the `list` action of `automations`, a verified completed read allows model fallback to continue. Dispatched writes, unfinished reads, plugin tools, and actions without completion evidence still block fallback.

Before a fallback, OpenClaw retries the same model:

| Failure                                            | Same-model retries                          | Longest single wait |
| -------------------------------------------------- | ------------------------------------------- | ------------------- |
| Rate limit                                         | 15 (**16 total attempts**)                  | 60 seconds          |
| Tokens-per-minute (TPM) limit with a safe fallback | 2, within 15 seconds                        |                     |
| Other temporary failure                            | 8, within 90 seconds                        | 30 seconds          |
| Temporary auth failure                             | One refresh, then the next account or model |                     |

A successful response resets the count. After retries, overloaded and rate-limit errors allow one profile rotation before the next model.

**Waiting for a limit.** Provider timing sets the minimum wait. When the wait is longer than `retry.provider.maxRetryDelayMs`, turns fail at once and show the model and reset time. Choose another model, or set `agents.defaults.model.fallbacks`. When a later model is available, new turns skip a model that is waiting. Interactive turns go before subagents and background work, and the status reads **Waiting for rate limit**. These waits are in memory and clear on Gateway restart.

**Change the retry count.** The session setting `retry.provider.maxRetries` applies to the embedded runtime and local Codex, Copilot, and Muse runs. `0` turns retries off; rate limits stay capped at 16 attempts. It is not an `openclaw.json` key. `retry.provider.maxRetryDelayMs` and `timeoutMs` apply to the embedded runtime only. See [Retry policy](/concepts/retry).

**Timeouts.** `agents.defaults.timeoutSeconds` and run-specific timeouts apply to each model separately, so the total time can be longer. Cancelling stops the whole chain, and outer deadlines such as cron's still apply. See [Agent timeouts](/concepts/agent-loop#timeouts).

**Error details.** `messages.providerErrorDetails` controls who sees the provider's `Error details:` line:

| Key            | Default | Audience                                              |
| -------------- | ------- | ----------------------------------------------------- |
| `direct`       | `true`  | Direct replies and live Control UI                    |
| `group`        | `false` | Groups and channels (first sentence, ≤200 characters) |
| `history`      | `true`  | Newly saved failure notices                           |
| `cronWebhooks` | `true`  | Cron completion and failure webhooks                  |

Credentials and recognizable emails, IDs, URLs, hosts, IP addresses, and file paths are removed for everyone. This is pattern-based, not a privacy guarantee. `messages.groupChat.providerErrorDetails` is an alias for `group`; the new key wins. `history: false` does not rewrite old notices, and `cronWebhooks: false` does not change local cron run history.

**Local format errors.** If the Gateway rejects the transcript, the error names the entry and the recovery steps. It does not cool down your credentials.

### Candidate chain rules

- The requested model is first, unless [session stickiness](#session-fallback-stickiness) puts a fallback ahead of it.
- Fallbacks are not filtered by the model allowlist. The same model on another named account, such as `anthropic/claude-sonnet-4-6@anthropic:backup`, counts as a separate fallback.
- When the default fallback policy applies, the configured primary is added at the end.
- A `fallbacksOverride`, including `[]`, replaces the chain. Plugins can return it from `before_model_resolve`. See [local model routing](/plugins/hooks/prompt-and-session#restrict-a-run-to-local-models).
- After a context overflow, models with a known larger context window (after `contextTokens` caps) are tried first.

### Which errors advance fallback

<Tabs>
  <Tab title="Continues on">
    - auth failures, rate limits, billing disables, overloaded providers, and timeouts
    - `model_not_found`, including HTTP 404, unless the body names another cause
    - context overflow that compaction and trimming cannot fix, if the turn is safe to repeat
    - a provider request-size limit in a plugin harness that owns its transport
    - a [safety refusal](#safety-refusal-failover) that is safe to repeat
    - other unrecognized errors, while candidates remain

  </Tab>
  <Tab title="Does not continue on">
    - cancellation
    - an incomplete reply that ended with a normal `stop`, unless the harness reports it as a failure
    - context overflow after tool effects or delivered replies that cannot be repeated
    - a provider request-size limit in an embedded run, for example Groq's `413 ... on tokens per minute (TPM): Limit 8000, Requested 8098`. Use `/new` or `/reset` to clear history. If the first turn is already too large, choose a model or provider with a higher limit
    - refusals excluded from [safety refusal failover](#safety-refusal-failover)

  </Tab>
</Tabs>

In logs and fallback state, `empty_response` means the provider returned no usable message, `no_error_details` means it returned `Unknown error (no error details in response)`, and `unclassified` means no rule matched.

### Safety refusal failover

When a provider's safety classifier refuses a request, such as Anthropic `bio` or `cyber` or an OpenAI cyber-policy refusal, OpenClaw tries the next configured fallback in the same turn ([Anthropic's guidance](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback)). This applies to the OpenClaw runtime, when nothing was delivered and no unrepeatable tool ran. The fallback gets the [context handoff](#history-after-a-switch) and the declined request, and stays first for the session. If no model answers, the refusal ends the turn.

These always end the turn: `reasoning_extraction`, misalignment precautions, a refusal the model wrote itself, and every refusal when `agents.defaults.embeddedAgent.cyberFailover.mode` is `"off"`. An unanswered OpenAI cyber refusal can still use [Access escalation](#automatic-cyber-policy-escalation). Direct Anthropic API-key requests first try Anthropic's [in-request fallback](/providers/anthropic#safety-refusal-fallback-claude-opus-5-and-fable-5).

### Misalignment precautions

An OpenAI `misalignment_policy_violation` stops further work in the conversation. The agent's reading of the task needs review; it does not mean you broke a policy. Queued messages, sends, and Talk are held. Completed actions are not undone.

1. In the Control UI, choose **Review findings**.
2. If the runtime offers a continuation, read its exact message, then choose **Acknowledge findings and continue**. It is sent once as the next user turn, for this session and these findings only. Review queued messages one by one.
3. To drop the task instead, choose **Reset chat**, or send `/reset` in a channel. This starts a fresh session and sends nothing to the provider.

Ordinary API-key Responses and incognito conversations do not offer continuation. See [OpenAI's misalignment monitoring guide](https://developers.openai.com/api/docs/guides/safety-checks/misalignment-monitoring).

<a id="cooldown-skip-vs-probe-behavior" />

### Cooldown skip vs check behavior

When every auth profile for a provider is in cooldown:

- Permanent auth failures skip the provider.
- Billing disables usually skip it, but the primary can still be checked now and then.
- The primary may be checked near cooldown expiry, at most once every 30 seconds per provider and agent.
- Other models from the same provider can be tried after a temporary failure (`rate_limit`, `overloaded`, or unknown), once per provider and fallback run.

## Session overrides and live model switching

You can change the model during a run with `/model`, `session_status(model=...)`, or `sessions.patch`. Your choice wins over fallback, can be a model outside the chain, and can complete the same turn. Fallback, heartbeats, and compaction never switch the selected model.

### History after a switch

When a direct API model takes over a conversation, by a switch or a fallback, OpenClaw sends it a shortened view of the history. The full transcript stays in the session, and nothing is compacted. History that fits the limits is sent whole. So is a return to a model whose prompt cache is still alive, when it fits; with `cacheRetention` set to `none`, there is no live cache.

| Key                                                   | Default                                                                                | Meaning                                                                                                     |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `agents.defaults.contextHandoff.windowShare`          | 8% of the new model's context window: 64,000 bytes at 200k tokens, 320,000 bytes at 1M | Share of the window to use (`0 < share <= 1`).                                                              |
| `agents.defaults.contextHandoff.maxBytes`             | Unset                                                                                  | Fixed ceiling such as `"256kb"`. `0` removes the ceiling, and with `windowShare` unset disables shortening. |
| `agents.defaults.compaction.maxActiveTranscriptBytes` |                                                                                        | A lower value narrows the view further.                                                                     |

The view keeps whole messages:

- It always includes the current request, the latest compaction summary, the first and latest user messages, the latest reply, and the latest tool call with its result. Newer conversation fills the rest, then older tool results if the view stays within 64,000 bytes.
- On a fallback, tool calls that already ran for the request stay in the view, so the new model does not repeat them.
- Tool results over 4,000 characters become a short stub.
- The first line tells the model what was left out and how to read it with `sessions_history` (`includeTools: true`) or `sessions_search`.
- An idle summary replaces the history it covers, unless `compaction.idle`, `compaction.enabled`, or `promptCacheKeepWarm` is off.

The Control UI marks the change with a **Context handoff** divider and, when known, both prompt sizes (for example `182.4k → 24.1k tokens`).

Claude CLI, the Codex app-server, and ACP agents get the same view when they start a new native session. A resumed Codex thread gets only the messages it missed. Other CLI backends and custom context engines handle history themselves.

The same view serves a large session that returns to a model after its prompt cache expired. See [Idle summary](/reference/prompt-caching#idle-summary).

## User-visible fallback notices

When a session moves to a fallback, OpenClaw sends a notice in direct chats with the Gateway owner:

| Key                             | Type                         | Default    | Meaning                                                                                                             |
| ------------------------------- | ---------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------- |
| `messages.modelFallbackNotices` | `"direct"`, `"all"`, `"off"` | `"direct"` | Use `"all"` to include groups, channels, and non-owner members; use `"off"` to hide fallback and Ultrafast notices. |

If `commands.ownerAllowFrom` names no owner, every direct chat gets the notice.

```text
↪️ Model Fallback: <fallback> (selected <primary>; <reason>)
↪️ Model Fallback cleared: <primary> (was <fallback>)
```

The second line appears when the session returns to the selected model. Notices are sent once per change and are not read aloud by text-to-speech. Scheduled turns and room events stay silent. Expired credentials show **&lt;provider&gt; sign-in expired**. Group notices include provider error text only with `messages.providerErrorDetails.group`.

The Control UI shows each fallback as a divider with both models and the reason. While recovering, it shows **Retrying…**, a countdown, or **Trying fallback model…**. Channels with progress drafts, such as Slack, Telegram, and Discord, show **Connection dropped, retrying…**, **Model busy, retrying…**, or **Still working. Retrying…**.

If the run fails, partial output stays visible. **Try again** continues and checks completed work before repeating actions. **Change model** opens the model picker.

## Observability and failure summaries

Look for `model_fallback_decision` events in the logs. When a candidate fails, is skipped, or a later one succeeds, they include `fallbackStepFromModel`, `fallbackStepToModel`, `fallbackStepFromFailureReason`, `fallbackStepFromFailureDetail`, and `fallbackStepFinalOutcome`. For a missing model, `reason` or `fallbackStepFromFailureReason` is `model_not_found`.

When fallback stops early, the `model-fallback/decision` logger records `model_fallback_chain_stopped` with a reason:

| Reason                         | Meaning                                                                                                                                     |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent_run_terminal_timeout`   | The run reached its final timeout.                                                                                                          |
| `idle_timeout_circuit_breaker` | The idle-timeout cost breaker fired.                                                                                                        |
| `caller_signal_aborted`        | The run was stopped. `abortCause`, when known, is `user-stop`, `rpc`, `watchdog`, `restart`, `superseded`, `timeout`, or `external_signal`. |
| `local_runtime_coordination`   | Session state changed.                                                                                                                      |
| `transcript_not_continuable`   | The transcript cannot continue.                                                                                                             |

When every account for a model is rate-limited, chat names the account that resets first and the one that resets last, for example "Retry with account 1 in 10 minutes. Account 2 resets in 60 minutes." Accounts are numbered in profile ID order, the order that `openclaw models auth list --provider <id>` shows. Chat never shows profile IDs, emails, or keys.

## Related config

See [Gateway configuration](/gateway/configuration) for:

- `auth.profiles` / `auth.order`
- `agents.defaults.model.primary` / `agents.defaults.model.fallbacks`
- `agents.defaults.imageModel` routing
- [`openclaw models`](/cli/models) — inspect resolved defaults and fallbacks

See [Models](/concepts/models) for the broader model selection and fallback overview.

See [Model providers](/concepts/model-providers) for provider setup, credentials, and per-provider model catalogs.
