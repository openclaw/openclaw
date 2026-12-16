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

When an assistant failure explicitly identifies an unknown, missing, or retired
model, OpenClaw skips other credentials and advances to the configured fallback.
Without a fallback, it surfaces the error. Account-access and plan restrictions,
authentication failures, quota errors, and ambiguous not-found responses still
allow profile rotation.

Turn usage includes completed model candidates even when their answer is discarded
during fallback. Costs retain each candidate's price; if any completed candidate's
price is unavailable, the total cost stays unknown. The final selected model and
its last-call usage still determine the reported model and context-window usage.

Before rotating profiles or changing models, the runner attempts bounded
same-model recovery for temporary rate limits and provider failures. It continues
the existing transcript, preserving partial output and completed work. The agent
is instructed to inspect interrupted actions before deciding whether to repeat
them. A retry status shows the wait and attempt count. Cancellation remains
available. No additional configuration is required.

A model server that explicitly reports too little memory to load or run the model
is not retried with the same model or another saved login, and does not put the
login on cooldown. OpenClaw tries a configured fallback when safe; otherwise it
asks you to choose a smaller model or free memory on the model server. Generic
HTTP 500 errors keep their normal bounded retries.

Explicit organization tokens-per-minute (TPM) exhaustion is tracked per model.
Embedded model calls and direct completions share a process-local admission gate:
requests using the affected provider endpoint, account, and model wait for
the provider's retry floor before being sent. This includes streamed rate-limit
errors. `Retry-After` and exhausted quota reset headers are honored by the provider
error parser. A full-refill reset is not a minimum wait when the bucket still has
tokens and the provider supplies a shorter retry hint.

A timed 429 with a retry delay longer than one minute also uses this shared
route/account gate, even without organization-TPM wording. When the remaining
wait exceeds `retry.provider.maxRetryDelayMs`, later turns fail fast without
sending another request to that route. The terminal notice names the limited
model, gives the provider's reset time as a relative wait and an absolute date,
and points to the model picker or `agents.defaults.model.fallbacks` in Settings.
Dates use the configured UI locale and `agents.defaults.userTimezone` when
available, otherwise the host's locale and timezone. Short or unknown waits
retain the brief retry notice. These in-memory gates do not survive a Gateway
restart; saved auth-profile cooldowns retain their existing persistence.

During recovery, interactive turns take priority over subagents and background
work such as reviews and titles. Queued requests resume one at a time with
100–250 ms of jitter between admissions. The status reads **Waiting for rate
limit**; cancellation, run deadlines, retry budgets, and configured delay caps
still apply. The gate does not retry requests itself. A different fallback model
using the same account has its own gate.

Accounts share a gate when their explicit organization header or observed provider
error identifies the same organization. Until then, credentials are scoped
separately; requests without an account identity cannot be coordinated. State is
in memory and expires one minute after the latest retry floor. Successful traffic
does not extend recovery pacing. This does not coordinate other Gateway
processes or native harness transports such as the Codex app-server, which retain
their own transport and retry policies.

When a replay-safe embedded turn has an eligible model fallback, shared TPM
exhaustion allows at most two same-model retries within a 15-second recovery
window before advancing to that fallback. Without a fallback, the longer
rate-limit retry budget remains available. New turns route around a model with
an active gate when a later eligible candidate is available. If every eligible
candidate is saturated, the candidate with the earliest retry time enters its
shared gate. These switches use the existing rate-limit fallback notices,
status, and session stickiness. Once the gate expires, new sessions can start on
the primary again; sessions already using a sticky fallback keep that preference.

An output-token limit is separate from a transient provider outage. The embedded
runtime permits at most one continuation for a truncated Responses tool call or
an empty length stop that still needs an answer. It records an output-limit
notice and continues the saved transcript, preserving completed actions. A
second output limit surfaces the unfinished result. Raw model runs and
`promptMode: "none"` cannot carry that history, so they surface the output limit
without replaying the original request. Visible partial answers remain visible.

For Responses, `max_output_tokens` includes reasoning and visible output. The
request uses the configured `maxTokens` override or the model's output cap;
service tier does not independently change that cap. A long generation with
ongoing progress can exceed the stream's idle timeout. The separate run deadline
still applies; see [Agent loop timeouts](/concepts/agent-loop#timeouts).

ChatGPT Responses WebSocket connection expiry and a normal close before the
terminal event follow this recovery policy even after streaming starts. The failed socket is retired; recovery continues the
saved transcript instead of replaying the request inside the transport.

Anthropic streaming errors retain their structured error type, so rate limits,
overload, and authentication failures follow the same recovery policy even when
the provider's message is generic.

Local worker deadlines and capacity refusals stop model fallback because another
provider cannot repair local saturation. Capacity errors ask you to check for
completed work before trying again. Genuine provider HTTP errors keep the normal
fallback policy.

Local transcript write conflicts do not retry the model, rotate accounts, or
trigger model fallback. The transcript owner rereads the current revision and
retries an eligible append once. A repeated conflict is reported as a local
error; an older reply cannot overwrite or bypass a newer user turn.

Session-state changes before prompt admission also stop model fallback. If the
persisted user turn changes or the session reader is no longer current, OpenClaw
preserves the session-state error for the session's retry owner or reports it to
the caller. These errors do not produce an `unknown` provider-failure notice.
This includes a session entry changing during a read. Existing bounded recovery
stays with the reader; a read that still cannot be accepted surfaces the local
failure. Check the conversation for saved work before trying again with the
selected model.

Losing the canonical user turn during prompt projection also stops unchanged
retries and model fallback. If MCP cleanup cannot confirm closure, OpenClaw
preserves that cleanup failure instead of starting another model. Session and
cleanup recovery remain with their respective owners; changing providers cannot
repair these local faults.

Thinking-level recovery applies only when the provider identifies a reasoning or
thinking parameter. Model/account restrictions and unrelated unsupported options
keep their original failure classification and follow the configured fallback
policy. OpenClaw does not retry them with thinking disabled.

## Runtime flow

<Steps>
  <Step title="Resolve session state">
    Resolve the active session model and auth-profile preference.
  </Step>
  <Step title="Build candidate chain">
    Build the model candidate chain from the current model selection and the fallback policy for that selection source. Configured defaults, cron job primaries, and auto-selected fallback models can use configured fallbacks. A user selection that matches the configured primary keeps that chain; a different user-selected model is strict.
  </Step>
  <Step title="Try the current provider">
    Try the current provider with auth-profile rotation/cooldown rules. Runs apply bounded recovery to eligible transient failures before rotating profiles or advancing model fallback.
  </Step>
  <Step title="Advance on failover-worthy errors">
    If that provider is exhausted with a failover-worthy error, move to the next model candidate.
  </Step>
  <Step title="Use fallback for the current turn">
    Run the winning fallback candidate without changing the session's selected provider/model.
  </Step>
  <Step title="Report failure if exhausted">
    If every candidate fails, surface the terminal failure. Thrown exhaustion summaries include structured per-attempt details and the soonest cooldown expiry when one is known.
  </Step>
</Steps>

Fallback execution does not change the session's selected model. Most fallbacks apply only to the current turn; eligible rate-limit and safety-refusal fallbacks can stay first for later turns through in-memory [session stickiness](#session-fallback-stickiness). The reply runner persists only fallback notice state so `/status` and transition notices can distinguish the selected model from the model that answered. It does not persist the fallback as the next turn's model selection.

A fallback that only relays a completed task result cannot start new delegated work.
A verified requester continuation after its child tasks settle is different: on
the built-in and plugin harness paths, it retains the requester's authorized
session tools so unfinished work can continue. The live settlement owner and
persisted child lineage must still match; an active Goal or completion message
alone does not grant that exception. The exception is host-mediated: native
collaboration stays disabled because it does not carry the settlement owner’s
final-effect authority check. Existing tool restrictions and Stop still apply.
CLI backends that cannot enforce settlement authority keep the report-only restriction.

Sessions placed on an OpenClaw cloud worker keep the OpenClaw runtime when
automatic model selection advances to a fallback. The configured provider,
model, and auth-profile fallback rules still apply. Explicit session or
configured runtime choices remain strict: an incompatible runtime reports a
placement error and requires a compatible destination before retrying.

When a failed cloud-worker candidate has already committed output, its fallback
continues from that output, including completed tool results. The worker starts
from the matching transcript leaf. Unrelated transcript changes still retain the
admission fence and can reject the worker's commit rather than overwrite history.

When configured fallback stops because the agent run reaches a final timeout or
the idle-timeout cost-runaway breaker returns a terminal error, the
`model-fallback/decision` logger records `model_fallback_chain_stopped` with
reason `agent_run_terminal_timeout` or `idle_timeout_circuit_breaker`. These are
terminal stops, not provider failures or requests to try another model. The
existing run deadline and cost limits still apply.

For `caller_signal_aborted`, the same event includes `abortCause` when the
existing cancellation category can be read safely, such as `user-stop`, `rpc`,
`watchdog`, `restart`, `superseded`, `timeout`, or `external_signal`. This category does not include the
private cancellation reason text and does not identify the original fault by
itself. Correlate it with the run, session, and native-client diagnostics.
Recording it does not change cancellation or permit another fallback attempt.

Local session-coordination errors also stop fallback. For example, when prepared
session capability metadata changes, or another write changes the session entry
while a turn prepares its own write, OpenClaw surfaces that error without trying
another model. Changing providers cannot repair stale session state.
The `model-fallback/decision` logger records `local_runtime_coordination` for
these stops and `transcript_not_continuable` when the transcript cannot continue.

When a turn needs to resume from recorded tool results, OpenClaw skips CLI
backends and native runtimes that can only start a new turn. It tries the remaining
configured candidates in order and reports the runtime's continuation error if
the chain runs out without a successful continuation.

Fallback requests reuse the original user turn and its attachments exactly once.
Fresh plugin context for the fallback model is added separately, preserving the
user turn and the prompt prefix already sent to the primary model.

## Automatic cyber-policy escalation

A structured OpenAI cyber-policy refusal first goes through [safety refusal failover](#safety-refusal-failover), like any other safety-classifier refusal. When no configured fallback answers (none is configured, or every one declines or fails), it can trigger one **Access configuration retry**:
OpenClaw keeps the same model, provider, runtime, account, effort, and speed, and retries
with `access_programs: { cyber: "daybreak_blue" }`. This retry is not model failover and does
not require a different model or a nonempty model fallback list. An exact model pin
therefore remains in force.

The default `cyberFailover.mode: "auto"` applies only to a replay-safe refusal from the
current attempt. Generic refusal text, other policy categories, cancellation, and
attempts with committed side effects do not qualify. The selected account must advertise
Blue for this model and runtime on its current route; an unknown or missing grant does
not authorize a request. A turn already using Blue or Red is never retried or downgraded.
Model names and retiring aliases are not evidence of entitlement.

The embedded Responses transport recognizes structured cyber refusals from HTTP error
bodies, streamed `error` events, and `response.failed` events. Native Codex uses its
[plugin-owned retry](/plugins/codex-harness/runtime-behavior#automatic-daybreak-escalation)
and validates the same account's native capabilities before `turn/start`.

The retry is turn-local and does not save a new session model or Access setting. If it
fails without committing work, the original refusal is preserved. If the retry commits
work or is cancelled, its own result and receipts are retained. Recorded terminal stops
and unclassified errors are not swallowed. An authorization denial temporarily suppresses
further Blue attempts for that session/model/account without cooling down ordinary
Standard requests.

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

The retired `cyberFailover.model` setting is removed by `openclaw doctor --fix`,
which preserves `mode` and `cooloffMs`. Ordinary configured cross-model fallback remains
separate and unchanged. The Blue/Red model aliases retire on October 28, 2026; choose an
actual available model and let Access select the program rather than inventing an alias
successor.

## Selection source policy

The selection source controls whether the fallback chain is allowed:

- **Configured default**: `agents.defaults.model.primary` uses `agents.defaults.model.fallbacks`.
- **Native agent primary**: `agents.entries.*.model` is strict unless that agent's model object includes its own `fallbacks`. Use `fallbacks: []` to make the strict behavior explicit, or a non-empty list to opt that agent into model fallback.
- **ACP agent primary**: for `runtime.type: "acp"`, the agent primary selects its external harness model. Native OpenClaw calls inherit the primary and fallbacks from `agents.defaults.model`; an explicit agent `model.fallbacks` replaces the native fallback list, including `[]` to disable it. Explicit native session and subagent selections retain their normal precedence and strictness. This does not add fallback to commands such as `/btw` that run only their selected model.
- **Runtime fallback**: the next turn normally starts from the selected primary again. Eligible rate-limit fallbacks temporarily stay first through session stickiness without changing that selection. OpenClaw still recognizes `modelOverrideSource: "auto"` entries stored by v2026.4.26 through v2026.6.0. It checks their configured origin every 5 minutes, and clears them once the origin recovers. Automatic clearing shipped in v2026.6.1. `/new`, `/reset`, and `sessions.reset` also clear those entries.
- **Configured or inherited child selection**: a child can store an automatic selection whose provider/model match its own recorded origin. Ordinary replies preserve that selection; it is not legacy fallback residue.
- **User session override**: deliberately selecting a different model with `/model`, the model picker, `session_status(model=...)`, or `sessions.patch` creates a strict selection. If it fails before producing a reply, OpenClaw reports the failure instead of answering from an unrelated fallback. Selecting the agent's configured primary keeps its configured fallback chain. Explicit empty fallback lists and model-selection locks still disable fallback.
- **Explicit configured default**: choosing **Default** through the same surfaces writes `modelOverrideSource: "default"` without storing a provider/model override. This prevents a child session from inheriting a parent model pin while preserving the configured default's normal fallback policy.
- **Legacy session override**: session entries written before v2026.4.26 may have `modelOverride` without `modelOverrideSource`. OpenClaw treats those as user overrides so an explicit old selection is not silently converted into fallback behavior.
- **Cron payload model**: a cron job `payload.model` / `--model` is a job primary, not a user session override. It uses configured fallbacks unless the job provides `payload.fallbacks`. `payload.fallbacks: []` makes the cron run strict.

Creating a session with the agent's effective configured primary, including a
remembered new-session default, stores no provider/model override. A different
requested model remains an explicit selection.
Existing saved `user` overrides equal to the current configured primary also
keep the configured chain. They remain readable without a Doctor migration or
database rewrite. To clear an existing override explicitly, use `sessions.patch`
with `model: null`, rather than writing the displayed default back as a model.

An agent can override only its fallback chain with `model: { fallbacks: [...] }`
and keep inheriting the shared primary. Setting `fallbacks: []` explicitly disables
fallbacks without pinning that primary. An empty effective chain also prevents initial
selection from substituting a catalog model when a wildcard policy excludes the
primary; the run fails with the model and policy to repair before calling a provider.
In **Settings → Agents → Overview**, editing
fallback chips preserves primary inheritance. Removing every chip saves an empty
chain instead of restoring the shared fallbacks.

## Auth storage (keys + OAuth)

OpenClaw uses **auth profiles** for both API keys and OAuth tokens.

- Secrets and runtime auth-routing state live in `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`.
- Config `auth.profiles` / `auth.order` are **metadata + routing only** (no secrets).
- Legacy `credentials/oauth.json`, `auth-profiles.json`, `auth-state.json`, and
  per-agent `auth.json` files are imported only by `openclaw doctor --fix`.
  Runtime execution is blocked for the affected agent until credential-bearing legacy
  files are migrated. It never silently imports or falls back to them.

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

With multiple Codex subscriptions, **Settings → Models → Provider access → OpenAI** shows one bar per quota window. Each segment shows what is left on that account, not a share of a combined allowance. The Credits row shows each account’s reported balance separately: zero is a reported balance; a dash means no balance was reported. Select an account name for its plan and account actions, or a quota segment for its reset time. When the order is editable, drag a segment left or right (or focus it and use the arrow keys) to change the selected agent’s stored priority. This does not change a session’s explicitly selected account.

If no explicit order is configured, OpenClaw uses a round-robin order:

- **Primary key:** profile type (**OAuth, then static token, then API key**).
- **Secondary key for OAuth:** profiles with a currently usable access token before
  profiles whose access token is expired. Expired OAuth profiles stay eligible so
  the runtime can refresh them when no usable peer is available.
- **Next key:** `usageStats.lastUsed` (oldest first, within each type/state tier).
- **Cooldown/disabled profiles** are moved to the end, ordered by soonest expiry.

Signing in or saving an API key never writes an auth order. When you set an order for a provider, add each new profile to it yourself; `openclaw models status --probe` reports a profile left out as `excluded_by_auth_order`.

### Session stickiness (cache-friendly)

Clearing or rotating an auth pin affects only the selected agent’s session, including custom session stores and the reserved `global` and `unknown` session keys.

OpenClaw **pins the automatically chosen auth profile per session** to keep provider caches warm. It does **not** rotate on every request. An automatic pin may rotate or clear when:

- the session is reset (`/new` / `/reset`)
- the profile is in cooldown/disabled

Context compaction does not change the selected auth profile. A healthy profile remains pinned
across compaction; auth failures and unavailable profiles still use the normal fallback order.

Manual selection via `/model …@<profileId> -s` sets a **user override**. A valid user pin survives `/new`, `/reset`, session rollover, compaction, and cooldown windows. It remains the first preference when eligible. While that exact profile is in cooldown or disabled, OpenClaw tries the next eligible same-provider profile without replacing the stored pin. Explicitly removing a saved credential clears its affected agent model and conversation account selections while retaining the selected models. Other accounts, including independent credentials owned by another agent, keep their selections. A temporarily missing or expired credential does not clear a user pin; refresh can restore access. If an older configuration still names a deleted account, choose an available account in Models. OpenClaw also clears an incompatible pin when the selected provider changes, or replaces it when the user selects another account. `/model default -s` clears the model override while retaining a compatible auth pin and clearing an incompatible one.

<Note>
Auto-pinned and user-pinned auth profiles are both retry preferences. OpenClaw tries the selected profile first while it is eligible. It may then rotate to another same-provider profile on auth failures, rate limits, billing limits, or timeouts. A user pin stays persisted during that temporary rotation. New runs prefer it again after its cooldown expires, without changing the selected model or runtime. This auth rotation does not loosen model selection: a different explicit user provider/model selection remains strict and reports failure after its same-provider auth profiles are exhausted.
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

Use `openai:*` for both ChatGPT/Codex OAuth profiles and OpenAI API-key profiles. When the subscription hits a Codex usage limit, OpenClaw records the exact reset time when Codex provides one. It tries the next ordered auth profile, and keeps the run inside the Codex harness. Once the reset time passes, the subscription profile is eligible again and the next automatic selection can return to it. Purchased credits on the same ChatGPT account and user cover exhausted included usage. Separate quota limits and spending caps still apply.

Use a user-pinned profile to make one account/key the durable first preference for that session. If it becomes unavailable, OpenClaw temporarily rotates through the remaining eligible `auth.order.openai` profiles and returns to the pinned profile after recovery.

Some providers keep automatic turns on one billing class, such as the [Google AI Ultra plan](/providers/google-ai-ultra-plan) rather than API-key billing. A plan limit or sign-in failure stops the turn instead of silently switching classes. To allow crossing, configure an explicit auth order such as `auth.order.google` that lists accounts from both classes.

Google AI Ultra plan models share one monthly token allowance. Switching plan models doesn't give you another allowance. Monthly allowance exhaustion doesn't start a burst retry loop. Per-minute request limits keep their normal short backoff, and Gemini API-key rate-limit handling is unchanged.

## Cooldowns

When a profile fails due to auth or rate-limit errors, OpenClaw moves to the next profile. Auth failures put the profile in cooldown. A timeout that looks like rate limiting counts as a rate-limit failure.

OpenClaw does not invent rate-limit cooldowns. A rate-limited profile enters cooldown only when the provider says how long to wait, and the cooldown lasts exactly that long. Provider timing comes from `retry-after-ms`, `Retry-After` (seconds or an HTTP date), retry text such as OpenAI's `Please try again in 6s` or Gemini's `Please retry in 32s`, or Google `RetryInfo.retryDelay`, read from the full error body. When the provider sends no explicit retry instruction, the reset time of an exhausted bucket applies instead: OpenAI `x-ratelimit-reset-*` or Anthropic `anthropic-ratelimit-*-reset`. Without any provider timing, the profile stays available for the next turn; the current turn still rotates to another profile or model. Repeated or concurrent rate limits never lengthen a cooldown. A later provider deadline extends it, and an earlier one cannot shorten it. Provider-reported usage-window resets, such as Codex subscription limits, remain separate blocks. Rate-limit cooldowns left by older releases' local backoff are released on upgrade.

Same-model rate-limit retries also record the failed profile before waiting, using the same provider timing. Later runs see that cooldown through normal profile selection and status. A quota probe that finds capacity available adds no delay of its own. Model-scoped cooldowns still allow other models on the same profile. After a rate limit, an automatic session fallback returns to an earlier profile in an explicit `auth.order` as soon as that profile is usable again; a successful request clears its rate-limit record.

After bounded recovery, a model-silent or request timeout records profile cooldown only when an authorized replacement profile is selected or a model fallback is configured; otherwise the profile stays available for the next turn.

A provider plugin can declare `managesOwnAvailability: true` in `openclaw.plugin.json` when its upstream gateway owns capacity recovery. This applies to the plugin's declared providers and skips only rate-limit and overload cooldowns (`rate_limit` and `overloaded`). ClawRouter, OpenRouter, and Kilo Gateway use this declaration. Billing, authentication, permanent credential failures, and provider-reported subscription blocks remain enforced. Routing and auth status use the same policy, including before the provider runtime loads. A rate-limit or overload window stored before the declaration is ignored, and a later failure of another kind starts its own window. Its failure count restarts too, unless another active restriction, such as a billing disable or subscription block, keeps the count. There is no user configuration setting.

CLI-backed runtimes settle profile health only after their resume, fork, and fresh-session recovery attempts finish. A terminal credential failure cools down the exact selected profile before model fallback. A successful run clears stale failure state. Transcript, format, context, pre-provider timeout, and ambient CLI failures without a selected profile do not change shared profile health.

A successful authenticated ChatGPT quota check replaces the saved subscription reset with the provider's current reset, including an earlier one. The profile stays blocked until that reset; an unavailable or invalid quota response leaves the saved block intact. A delayed WHAM failure check cannot reinstate an exhaustion block after a newer successful request with the same credential.

<AccordionGroup>
  <Accordion title="What lands in the rate-limit / timeout bucket">
    That rate-limit bucket is broader than plain `429`: it also includes provider messages such as `Too many concurrent requests`, `ThrottlingException`, `concurrency limit reached`, `workers_ai ... quota limit exceeded`, `throttled`, `resource exhausted`, and periodic usage-window limits such as `weekly limit reached`, `monthly limit exhausted`, or Claude Code's `You've hit your session limit · resets 3pm`.

    Format/invalid-request errors are usually terminal because retrying the same payload would fail the same way, so OpenClaw surfaces them instead of rotating auth profiles. Known retry-repair paths can opt in explicitly: for example Cloud Code Assist tool call ID validation failures are sanitized and retried once through the `allowFormatRetry` policy.

    HTTP 400/422 responses with no body or only a whole-body redaction placeholder stay unclassified because they contain no surviving evidence of a format failure.

    OpenAI-compatible **provider-completed** stop/finish reasons such as `Unhandled stop reason: error`, `stop reason: error`, `reason: error`, and `Provider finish_reason: error` are classified as **`server_error`** (HTTP-like status 500), not timeout. They remain failover-worthy for model or auth-profile rotation, but diagnostics keep the provider finish-reason text instead of rewriting the user copy to "LLM request timed out." Transport-shaped finish reasons such as `Provider finish_reason: abort`, `network_error`, and `malformed_response` stay in the timeout/failover bucket (status 408).

    HTTP status mapping uses **`server_error`** for otherwise-unclassified non-timing `5xx` failures, including `502` and `503`. HTTP `529` retains **`overloaded`**. The timing statuses retain **`timeout`**: request timeout `408`, gateway timeouts `504`, `522`, and `524`, and nginx client-abort `499`. More-specific provider errors and context classifications keep their existing precedence.

    Text-only provider envelopes such as `Google Generative AI API error (503): ...` use the same status mapping, so configured fallback still advances without a separate numeric status. Explicit numeric status fields take precedence; unrelated text containing numbers does not supply an HTTP status.

    Generic server text can also land in that timeout bucket when the source matches a known transient pattern. For example, the bare model runtime stream-wrapper message `An unknown error occurred` is treated as failover-worthy for every provider. The shared model runtime emits it when provider streams end with `stopReason: "aborted"` or `stopReason: "error"` without specific details. JSON `api_error` payloads with transient server text such as `internal server error`, `unknown error, 520`, `upstream error`, or `backend error` are also treated as failover-worthy timeouts.

    OpenRouter-specific generic upstream text such as bare `Provider returned error` is treated as timeout only when the provider context is actually OpenRouter. Generic internal fallback text such as `LLM request failed with an unknown error.` stays conservative and does not trigger failover by itself.

  </Accordion>
  <Accordion title="SDK retry-after caps">
    Some provider SDKs may otherwise sleep for a long `Retry-After` window before returning control to OpenClaw. For Stainless-based SDKs such as Anthropic and OpenAI, OpenClaw caps SDK-internal `retry-after-ms` and `retry-after` waits at 60 seconds by default. It surfaces longer retryable responses immediately, so this failover path can run. Tune or disable the cap with `OPENCLAW_SDK_RETRY_MAX_WAIT_SECONDS`. See [Retry behavior](/concepts/retry).
  </Accordion>
  <Accordion title="Model-scoped cooldowns">
    Rate-limit cooldowns can also be model-scoped:

    - OpenClaw records `cooldownModel` for rate-limit failures when the failing model id is known.
    - If two models hit timed rate limits on the same profile, each keeps its own retry deadline. A third model can still reply without clearing either deadline.
    - Billing/disabled windows still block the whole profile across models.

  </Accordion>
</AccordionGroup>

Other cooldowns, apart from rate limits, billing and permanent auth failures, scale with the profile's recent error count:

- 1st failure: 30 seconds
- 2nd failure: 1 minute
- 3rd+ failure: 5 minutes (cap)

Counters reset once the profile's built-in failure window has passed.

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

Switching models mid-session discards the provider prompt cache, so bouncing between the selected model and its fallback on every turn re-sends the whole prompt uncached each time. After a normal agent turn falls back because the selected model hit a rate limit, that session's next turns try the successful fallback first. Each successful use extends a 10-minute idle window, up to a 30-minute cap from the first fallback; after that, turns start from the selected model again. After a [safety refusal failover](#safety-refusal-failover), the session tries the model that answered first without an idle window or cap, because the declined content stays in the conversation. `/new` or `/reset` starts from the selected model again. The selected model stays next in the chain, so a failing fallback still reaches it within the same turn.

This preference is per session and in memory. Restarting, a fallback failure, changing the selected model, or removing the fallback from the allowed chain clears it. It never applies to strict selections with no fallbacks, turns whose model a `before_model_resolve` hook rerouted, or other sessions, and it adds no auth-profile cooldown. Compaction and other internal model calls keep turn-local fallback. Sticky turns are still fallback turns: `/status` shows the active fallback, and completion reports on them follow the fallback delegation rule above.

## Auth failure skip cache

By default, every new turn keeps the existing fallback retry behavior. OpenClaw retries each configured fallback candidate again. This includes non-primary candidates that recently failed with `auth` or `auth_permanent`.

Opt in to suppress repeat auth failures with:

```bash
OPENCLAW_FALLBACK_SKIP_TTL_MS=60000
```

When enabled, OpenClaw records an in-memory, session-scoped skip marker for a non-primary fallback candidate after an auth-class failure. The key includes the session, provider, model, and selected automatic or explicit profile ID. Switching profiles does not inherit another profile's failure marker. Primary candidates are never skipped, so an explicit user model selection still surfaces the real auth error. The cache is process-local and clears on Gateway restart.

The value is a TTL in milliseconds. `0` or unset disables the cache. Positive values are clamped between 1 second and 10 minutes.

## Billing disables

Billing/credit failures (for example "insufficient credits" / "credit balance too low") are treated as failover-worthy. OpenClaw marks the credential as **disabled** for ten minutes initially and rotates to the next eligible profile/provider.

When a provider says a request requires more credits or fewer `max_tokens`, the
reply preserves the option to reduce the maximum output tokens. This means the
requested budget exceeds the available credit or spending allowance, not
necessarily that the account has no credit. Explicit key spending limits receive
key-limit guidance; other billing failures retain balance and usage-limit guidance.
These messages do not reduce token limits or add retries automatically.

Configured inline API keys cannot retry during an active disable window. After the window expires, they become eligible again. Another billing failure starts a new ten-minute window. Stored auth profiles can also recover through bounded primary-provider checks during a disable window. Recharging does not itself clear persisted state, and upgrading leaves an already-active window at its existing deadline.

<Note>
Not every billing-shaped response is `402`, and not every HTTP `402` lands here. OpenClaw keeps explicit billing text in the billing bucket, even when a provider returns `401` or `403` instead. Provider-specific matchers stay scoped to the provider that owns them, for example OpenRouter `403 Key limit exceeded`.

Meanwhile temporary `402` usage-window and organization/workspace spend-limit errors are classified as `rate_limit` when the message looks retryable (for example `weekly usage limit exhausted`, `daily limit reached, resets tomorrow`, or `organization spending limit exceeded`). Those stay on the short cooldown/failover path instead of the long billing-disable path.
</Note>

High-confidence permanent-auth failures (revoked/deactivated keys, deactivated workspaces) use the same ten-minute initial disable window because some providers surface auth-looking payloads transiently during incidents.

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

Overloaded and rate-limit errors allow one same-provider auth-profile rotation by default before advancing to the next configured model fallback. The active runtime first uses its eligible same-model recovery budget. After all tools have settled, the embedded runner can recover from a temporary authentication failure using their recorded results. It tries one refresh of the selected account when eligible, then the next authorized account or configured model. For a rate limit the same model cannot wait out, it goes directly to the next configured model. A runtime that would need to resend the original request stops the handoff.

Confirmed pre-execution tool rejections do not by themselves make an attempt
replay-unsafe. Non-replay-safe operations that started, or may have started,
still block replay. A completed Code Mode `exec` can qualify after file or skill
reads when every host call has a completed read receipt. A suspended cell, a
store write, or an action without that evidence still blocks fallback.

## Model fallback

If all profiles for a provider fail, OpenClaw moves to the next model in `agents.defaults.model.fallbacks` when the failure matches one of the failover reasons listed below. This includes `model_not_found` for HTTP 404 responses. It does not include a 404 whose response body identifies a more specific condition, such as context overflow, session expiry, billing, authentication, or request format. Provider errors that do not expose enough detail are still labeled precisely in fallback state. `empty_response` means the provider returned no usable message or status. `no_error_details` means the provider explicitly returned `Unknown error (no error details in response)`. `unclassified` means OpenClaw preserved the raw preview but no classifier matched it yet.

Provider-busy signals such as `ModelNotReadyException` land in the overloaded bucket and follow the same one-rotation-then-fallback policy as rate limits.

`agents.defaults.timeoutSeconds` and run-specific model timeouts apply to each model candidate attempt. When an attempt times out, the next configured fallback receives its own full budget, so total elapsed time can exceed the setting. Progress does not renew an attempt's budget. User cancellation stops the entire fallback chain, and an independent outer deadline, such as the cron scheduler's deadline, still applies. See [Agent timeouts](/concepts/agent-loop#timeouts).

The failover controller owns OpenClaw's transient recovery budget. Rate limits normally receive up to **16 total attempts (15 retries) per consecutive outage** before auth-profile rotation or model fallback. Shared TPM exhaustion with a replay-safe model fallback uses the shorter two-retry, 15-second window described above. Backoff starts around one second, grows exponentially with jitter, and caps at 60 seconds for rate limits and 30 seconds for other transient failures. Provider timing sets the minimum wait; a longer provider floor is still honored, subject to `retry.provider.maxRetryDelayMs`. Other transient failures retain eight retries and a 90-second window for consecutive outages. The window includes failed-request time only while a replay-safe fallback can take over; without one, it counts retry waits, and a stalled request costs one retry. A completed successful model response resets that window, the retry count, and backoff; partial output and tool activity alone do not. Existing per-attempt timeouts and any independent outer deadline remain authoritative. Once that budget or window is exhausted, recovery proceeds to eligible auth-profile rotation, configured model fallback, or a visible error. Continuations preserve the transcript instead of replaying the original user request. Recovery remains turn-local; an eligible rate-limit fallback winner can stay first through session stickiness.

The existing session setting `retry.provider.maxRetries` overrides OpenClaw's continuation retry count for the embedded runtime and participating local Codex, Copilot, and Muse runs. `0` disables these retries, and rate limits remain capped at 16 total attempts (15 retries) per consecutive outage. An omitted setting preserves the harness's existing retry count or OpenClaw's default. Remote/container execution and harnesses without an admitted local settings scope keep their existing budgets. This is not an `openclaw.json` key; it does not change native request retries, delays, or timeouts. The embedded-only `retry.provider.maxRetryDelayMs` and `timeoutMs` settings keep their existing scope. Native harnesses may finish their own request retries before OpenClaw starts continuation recovery. The reply runner does not add another whole-turn replay loop, and a zero retry count still permits tool-free finalization of completed work. See [Retry policy](/concepts/retry) for settings precedence, pacing, and exclusions.

While waiting, the Control UI shows one transient **Retrying… n/16** indicator for rate limits. Retried failures do not become persisted assistant messages. Terminal failure retains one error. History hides recovered empty or reasoning-only errors without rewriting stored transcripts.

Visible failure messages preserve the provider's HTTP status independently of retry classification. A provider HTTP 500 remains a server error in the final reply, and recovery classifies it as `server_error` rather than grouping it with timeout-shaped failures. Direct chats, the Control UI and cron add the provider's own error message as an `Error details:` line, with credentials redacted. Group and channel replies keep the generic copy unless `messages.groupChat.providerErrorDetails` is `true`; then they add only the first sentence of the provider message (up to 200 characters, with emails, IDs, URLs, hosts, IP addresses and file paths removed). Raw response bodies, timeouts and transport errors stay out of the reply.

Gateway transcript-validation failures are local format errors. They do not rotate or cool down healthy credentials, and both assistant errors and thrown run failures identify the rejected session transcript entry with recovery guidance. Genuine provider-session expiry keeps its existing credential-health behavior.

Provider overloads and HTTP 5xx failures use transient recovery guidance. A message saying only that a model is "not available" does not establish that it was retired or that your configuration needs to change. Configuration guidance requires a missing-model response or an explicit account/model restriction. Codex turn errors retain their overload and HTTP-status information even after Codex stops retrying the turn.

When a run starts from the configured default primary, a cron job primary, an agent primary with explicit fallbacks, or an auto-selected fallback override, OpenClaw can walk the matching configured fallback chain. Agent primaries without explicit fallbacks are strict. Explicit user selections of a different model are also strict: `/model ollama/qwen3.5:27b`, the model picker, `sessions.patch`, and one-off CLI provider/model overrides. Selecting the configured primary retains its configured chain. If that provider or model is unreachable, or fails before producing a reply, OpenClaw reports the failure instead of answering from an unrelated fallback.

### Candidate chain rules

OpenClaw builds the candidate list from the currently requested `provider/model` plus configured fallbacks.

<AccordionGroup>
  <Accordion title="Rules">
    - The requested model is first unless rate-limit session stickiness temporarily tries a fallback ahead of it.
    - Explicit configured fallbacks are deduplicated by provider, model, and named account, but not filtered by the model allowlist. They are treated as explicit operator intent. A same-model fallback such as `anthropic/claude-sonnet-4-6@anthropic:backup` remains separate from a primary without a named account.
    - If the current run is already on a configured fallback in the same provider family, OpenClaw keeps using the full configured chain.
    - When no explicit fallback override is supplied, configured fallbacks are tried before the configured primary even if the requested model uses a different provider.
    - When no explicit fallback override is supplied to the fallback runner, the configured primary is appended at the end. The chain can then settle back onto the normal default once earlier candidates are exhausted.
    - When a caller supplies `fallbacksOverride`, the runner uses exactly the requested model plus that override list. An empty list disables model fallback and prevents the configured primary from being appended as a hidden retry target.
    - Plugins can return `fallbacksOverride` from `before_model_resolve` to select a run-scoped chain, including `[]` to fail on the selected model instead of trying configured fallbacks. See [local model routing](/plugins/hooks/prompt-and-session#restrict-a-run-to-local-models).
    - After context overflow recovery is exhausted, remaining candidates with known sufficient context are preferred, preserving configured order within each group. Effective `contextTokens` caps apply. If the provider supplies no token count, a larger known window is preferred; metadata is a hint, and each candidate still performs its own context checks. Unknown or smaller-window candidates remain eligible afterward.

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
    - model context overflow after active-model compaction and oversized-tool-result recovery cannot make the request fit, including a single message that compaction cannot shrink. The turn must still be safe to replay. Existing model locks, explicit empty fallback overrides, and operator restrictions continue to apply
    - `LiveSessionModelSwitchError` for a stale current or earlier candidate. Later configured targets redirect directly, while targets outside the chain return to the bounded session-model retry owner
    - a provider request-size ceiling reaching the fallback boundary, which happens when a transport-owning plugin harness bypasses embedded recovery. The ceiling belongs to the refusing provider's quota rather than to any model's context window, so a differently provisioned candidate may still admit the request
    - a replay-safe safety-classifier refusal (for example Anthropic `stop_reason: "refusal"` with category `bio`), described in [safety refusal failover](#safety-refusal-failover)
    - other unrecognized errors when there are still remaining candidates

  </Tab>
  <Tab title="Does not continue on">
    - explicit aborts that are not timeout/failover-shaped
    - an incomplete embedded reply ending with a normal `stop` after bounded same-model recovery, unless the harness explicitly classifies the result as a fallback failure. If the host requires an answer, OpenClaw surfaces the incomplete-turn error; optional internal turns may finish silently. Replay safety does not establish that a different model would answer
    - context overflow after committed tool effects or delivered replies that cannot safely be replayed
    - a provider request-size ceiling inside an embedded run (for example Groq's `413 ... on tokens per minute (TPM): Limit 8000, Requested 8098`), which remains terminal rather than compacting. Chat shows how many tokens the request needs and how many the provider allows. In an established chat, `/new` or `/reset` clears the accumulated conversation from the next request. If the first turn already exceeds the limit, choose a model or provider with a higher limit instead
    - a final unknown error when there are no candidates left
    - provider refusals that are not replay-safe or are excluded from [safety refusal failover](#safety-refusal-failover): `reasoning_extraction`, misalignment precautions, and a refusal the model wrote itself

  </Tab>
</Tabs>

Successful context-overflow fallback records the answering model and the overflow reason in fallback diagnostics and emits a visible warning. If no candidate succeeds, the original overflow guidance is preserved.

### Safety refusal failover

A provider safety classifier can decline a benign request, for example pharmaceutical work tripping an Anthropic `bio` refusal, or defensive security work tripping a `cyber` refusal. The declined content stays in the conversation, so retrying the same model declines again. Anthropic's [refusals and fallback guide](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback) recommends retrying on another model and staying there for the conversation.

When a provider reports a structured safety refusal, including `bio` and `cyber` from Anthropic and OpenAI cyber-policy refusals, OpenClaw tries the next configured fallback model in the same turn. This is the project owner's policy: a configured fallback exists to answer when the selected model will not. This applies to any provider whose transport records the refusal category, including Anthropic Messages through proxies and Bedrock. The turn must be replay-safe: it ran on the OpenClaw runtime, made no non-replayable tool call, and delivered no reply or partial output. The fallback receives the same bounded [context handoff](#history-after-a-switch) as any other model switch rather than the whole transcript, and the declined request itself is sent whole. The user sees the fallback's reply with a notice such as `↪️ Model Fallback: openai/gpt-5.5 (selected anthropic/claude-opus-5-5; provider safety filter declined)` in private chats. The transcript records the same switch.

The session then keeps starting on the model that answered (see [session stickiness](#session-fallback-stickiness)). If every fallback declines, or none is configured, the refusal is shown as before. These do not fail over:

- `reasoning_extraction`, which needs a different prompt rather than a different model
- misalignment precautions (see below)
- a refusal the model wrote itself, such as an OpenAI Responses `refusal` part
- a turn already using Blue or Red Access, which is never retried or downgraded

This policy belongs to the embedded runner. The `classifyEmbeddedAgentRunResultForModelFallback` export from `openclaw/plugin-sdk/agent-harness-runtime` keeps its existing contract: it classifies only the OpenAI cyber-policy refusal, as `OPENAI_CYBER_POLICY_REFUSAL`.

An OpenAI cyber-policy refusal that no configured fallback answers can still use [Access escalation](#automatic-cyber-policy-escalation) on the selected model.

`agents.defaults.embeddedAgent.cyberFailover.mode: "off"` keeps every provider refusal terminal. For Anthropic direct API-key requests, Anthropic first tries its own [in-request refusal fallback](/providers/anthropic#safety-refusal-fallback-claude-opus-5-and-fable-5). A refusal that remains after that step continues to the configured chain.

A final provider refusal ends the current turn without automatic recovery turns or compaction retries. Except for a misalignment precaution, a queued or later user message still starts its own turn.

### Misalignment precautions

An OpenAI `misalignment_policy_violation` stops further work in the affected
conversation. It means the agent's interpretation of the task needs review; it
does not establish that the user violated a policy. OpenClaw preserves available
provider findings and holds queued messages instead of retrying the conversation.
Already-accepted results can still finish recording.

Older saved errors that retain the policy code also display a safety precaution,
even without the newer refusal diagnostics. Displaying that historical error does
not create review findings or authorize continuation.

In the Control UI, choose **Review findings**. When a supported Codex or ChatGPT
Responses runtime supplies a continuation, the dialog shows its exact message
before offering **Acknowledge findings and continue**. Confirmation applies only
to the displayed session and findings. It preserves the runtime, model, sandbox,
and approval settings; a changed review requires another decision. The precaution
clears only after the provider accepts the continuation. Previously queued
messages remain held for individual review and retry.

Continuation sends the acknowledged message exactly once as the next user turn.
Runtime context stays separate, and existing transcript messages remain unchanged.

To drop a pending review instead, reset the chat: choose **Reset chat** in the
review dialog in the Control UI, or send `/reset` in a channel conversation. A
reset starts a fresh session lifecycle, like a new chat: it sends nothing to the
provider, discards the pending review and its findings, and does not continue
the reviewed turn. Ordinary sends, Talk, and queued input stay paused until the
review is continued or the chat is reset.

Ordinary API-key Responses and incognito conversations do not offer continuation.
Missing or incomplete findings also cannot authorize one. A stopped conversation
does not undo actions already completed. See [OpenAI's misalignment monitoring
guide](https://developers.openai.com/api/docs/guides/safety-checks/misalignment-monitoring).

<a id="cooldown-skip-vs-probe-behavior" />

### Cooldown skip vs check behavior

When every auth profile for a provider is already in cooldown, OpenClaw does not automatically skip that provider forever. It makes a per-candidate decision:

<AccordionGroup>
  <Accordion title="Per-candidate decisions">
    - Persistent auth failures skip the whole provider immediately.
    - Billing disables usually skip, but the primary candidate can still be checked on a throttle so recovery is possible without restarting.
    - The primary candidate may be checked near cooldown expiry, at most once every 30 seconds per provider and agent directory. If local admission stops the check before dispatch, the next turn can check immediately. Once the request may have reached the provider, the 30-second interval applies.
    - Same-provider fallback siblings can be attempted despite cooldown when the failure looks transient (`rate_limit`, `overloaded`, or unknown). This is especially relevant when a rate limit is model-scoped and a sibling model may still recover immediately.
    - Transient cooldown checks are limited to one per provider per fallback run so a single provider does not stall cross-provider fallback.

  </Accordion>
</AccordionGroup>

## Session overrides and live model switching

Session model changes are shared state. The active runner, `/model` command, compaction/session updates, and live-session reconciliation all read or write parts of the same session entry. Fallback execution does not write model-selection fields, so it cannot replace a newer manual selection while retrying.

Live model switching follows these rules:

- Only explicit user-driven model changes mark a pending live switch. That includes `/model`, `session_status(model=...)`, and `sessions.patch`.
- System-driven model changes such as fallback rotation, heartbeat overrides, or compaction never mark a pending live switch on their own.
- User-driven model overrides are treated as exact selections for fallback policy. An unreachable selected provider therefore surfaces as a failure, instead of being masked by `agents.defaults.model.fallbacks`.
- Runtime fallback candidates do not change the selected model. The next turn starts from the current selection unless rate-limit session stickiness temporarily tries a fallback first. A manual selection that arrived during the previous run takes precedence.
- Previously stored auto fallback overrides remain supported: OpenClaw periodically checks their configured origin and clears the override when it recovers. `/new`, `/reset`, and `sessions.reset` clear auto-sourced overrides immediately.
- Outside group and channel conversations, user replies announce fallback transitions and fallback-cleared recovery once per state change. Repeated turns with the same selected/active pair do not repeat the notice. Group and channel conversations retain the same fallback state and lifecycle events without posting it.
- `/status` shows the selected model and, when fallback state differs, the active fallback model and reason.
- Live-session reconciliation prefers persisted session overrides over stale runtime model fields.
- If a live-switch error points at a later candidate in the active fallback chain, OpenClaw jumps directly to that selected model. It does not walk unrelated candidates first.
- A live switch can select a model outside the active fallback chain. OpenClaw then returns the original switch to the agent, reply, or isolated-cron retry owner. The selected model can complete the same turn.

The active run carries its chosen candidate directly. Live reconciliation changes that candidate only for an explicit pending user switch, so no temporary fallback override or rollback is needed.

When a recorded fallback notice belongs to a different selected model, status and session lists skip its optional transcript lookup. That stale-notice path no longer surfaces transcript-only errors or starts projection reconciliation. Matching notices use a read-only transcript lookup that neither creates storage nor starts projection reconciliation. If optional storage or projections are unavailable, the lookup omits transcript-derived details. Unexpected read errors still propagate.

### History after a switch

When a direct API model (the embedded runner) takes over a conversation, by an explicit switch or an automatic fallback, OpenClaw sends it one bounded view of the conversation as the history of its request. It is chosen without a model call, and nothing is compacted or rewritten:

- A short history is sent whole. So is a history the new model already read, plus the turns it missed, when they fit the cap and its prompt cache is still alive when the request is sent (a warm return). The lifetime follows the route's cache policy: none when `cacheRetention` is `none`, the configured OpenAI lifetime, or else the tier its latest replies wrote (5 minutes, or 1 hour when only a 1-hour cache was written), counted from its last own reply in the conversation; a keep-warm ping does not extend it, because the view must stay the same on later turns and only the latest ping is recorded. An unknown lifetime counts as cold. A cold return gets the bounded view, so it never replays a very long transcript at full input price. A fallback back to the previous model after the new one already ran tools for the current request is a return too: it replays whole only while that model's cache is alive, and its later turns keep the same view.
- Otherwise the view is bounded, even when the new model's window has room for more, so a cold switch or fallback never pays for the full history: at most 8% of the new model's context window (window tokens × 4 bytes × 0.08), and never more than 64,000 bytes (about 16,000 tokens). `agents.defaults.compaction.maxActiveTranscriptBytes`, when set lower, narrows it further. That limit's later cut measures stored messages (with signatures and usage), so a limit far below the view's stored size can still drop its oldest rows, including the pointer.
- It keeps whole messages only, and a tool result always stays with its call, even when other messages came between them: the latest compaction summary (always, even over the cap, unless it alone exceeds the configured active-transcript limit; then it is left out whole, and named), the first user message (the original goal), the latest user message and assistant reply, then as many of the newest messages as fit. A long turn can therefore be cut between its messages; the pointer says that earlier messages were left out.
- When keep-warm holds a ready idle summary for the previous model, the view uses that summary and the turns it kept instead of the history it covers. The summary is only read; it is still applied only by its own model under the usual idle compaction checks. With `compaction.idle`, `compaction.enabled` or `promptCacheKeepWarm` turned off, a held summary is neither read nor kept.
- The current request is always sent whole and once. On a fallback, a tool call that already ran for it stays in the view with its result, so the new model does not repeat it. A message the user steered into that running turn stays part of it on later requests too; a new request after a finished run starts its own turn, including one whose only reply was silent (such as `NO_REPLY`). A conversation counts as switched only when a reply another model recorded is still in its history; if replay dropped them all (silent replies), the history is sent as usual.
- On the new model's later turns the view stays byte-identical, and new turns are appended after it, so its prompt cache keeps working. The replies to the request that was served the view record it, and later turns keep the view only when that record is there. A model whose first turns after the change read the whole history, including turns answered before an update to a build with switch views, keeps reading the whole history until the next compaction, and so does its warm return after another model's turns. Keep-warm pings rebuild the same view, with the same lookup guidance, so they warm that prefix. A copied chat (an operator fork) that another model answered is not pinged, because a ping cannot rebuild its working context. When a later turn reaches the compaction threshold, the summary is made from the full transcript in a separate request, not from the cached view, because the view omits messages the compaction replaces.
- A tool result longer than 4,000 characters stays in the view as a short stub. When `sessions_history` is available, the stub names its message id for lookup, and the pointer gives the call that reads it (`includeTools: true`), even when every message fits; otherwise it says to re-run the tool only if the run still has it and it is read-only, or else to ask the user.
- The first line is a pointer: the previous model, the session key, how many messages are included, the ids of up to 8 of the newest left-out messages, and how to look them up with `sessions_history`. When `sessions_history` is not available, the pointer suggests `sessions_search` if the run has it, and otherwise says that older turns cannot be read and to ask the user.
- The view adds no message to the transcript. The Control UI reads the record on the request's replies and labels that turn's model change or fallback divider **Context handoff** (previous model → new model). When both replies report usage, the divider also shows the prompt size before the change and on the new model's first reply (for example `182.4k → 24.1k tokens`; both are whole prompts, so the second also counts the current request). Without both sizes, hovering it shows **Context handoff done**. The full history stays saved. A switch that sent the whole history keeps the plain model-change or fallback wording. When the run has `sessions_history` or `sessions_search`, the model reads left-out messages itself; otherwise it may ask you for a detail it cannot retrieve.
- A switch or fallback into Claude CLI, the Codex app-server or an ACP agent uses the same selection, without a model call, for the history a new native session is seeded with (Codex fits it to its remaining history allowance). A resumed Codex thread gets a view of only the messages it missed, sent whole when they fit; a resumed ACP session or Claude CLI session keeps its usual handling of missed messages. A native seed has no warm return of its own, because the native session keeps its own context. The reply to the seeded request records the view like a direct API reply, so a later new native session in the same run (a lost Claude CLI session or a replaced Codex thread) gets the same view, and a run that was served the whole history keeps its usual seed. ACP agents receive history as conversation text, so their view and any attachment text restored for it are sized by that text. Codex skips its fresh-thread compaction attempt for this seed.
- Other CLI backends and custom context engines keep their own history handling. The Codex app-server and the direct API record the same route for the same provider and model, so changing only the runtime between them is not a switch.

The same view serves a large session that returns to the same model after its prompt cache expired, when no idle summary can be applied. Its replies record the view as an idle handoff, and later turns keep it as they do after a switch. See [Idle summary](/reference/prompt-caching#idle-summary).

The full transcript stays in the session.

## User-visible fallback notices

In direct chats with the Gateway owner, OpenClaw sends a status notice in the same reply surface when a session moves onto an auto-selected fallback. When `commands.ownerAllowFrom` names an owner, other people's direct chats get the reply without the notice; with no owner configured, every direct chat gets it:

```text
↪️ Model Fallback: <fallback> (selected <primary>; <reason>)
```

When a later check succeeds and the session returns to the selected primary, OpenClaw sends:

```text
↪️ Model Fallback cleared: <primary> (was <fallback>)
```

These notices are operational messages, not assistant content. They deliver once per state change, including side-effect-only turns when feasible, but repeated turn-local fallback transitions do not repeat them. Group and channel conversations, and non-owner direct chats, suppress the visible notices while retaining the same fallback state and lifecycle events. Delivery bypasses normal source-reply suppression, does not consume the first assistant reply slot for threaded channels, and is excluded from text-to-speech.

Persisted notice state prevents repeated notices when consecutive turns use the same selected/active pair, while model selection itself remains unchanged.

When a fallback or recovery transcript event was recorded for the active model, the Control UI uses its divider instead of an additional assistant status message. When unavailable profiles skip the selected model before runtime admission, a successful fallback records the transition after it obtains the same admitted writer authority. If no matching event can be persisted, the ordinary status notice is not suppressed. Channel and native-client status delivery remains unchanged. The Control UI records attempted fallback switches using the same presentation as compaction events. After an attempt reports which model it reached, the divider shows the previous model, the model it tried, and the reason for switching. If routing sends the attempt back to the same model instead of the configured backup, chat explains the retry instead of showing a switch. The event remains in history after reload and does not claim the fallback succeeded. When a later turn successfully returns to the selected model, a matching **Returned to selected model** divider records the fallback and selected model. Starting a new attempt or failing on the selected model does not record a successful return.

While recovery is in progress, the Control UI updates the working claw with **Retrying…**, a countdown when the runtime reports a retry deadline, or **Trying fallback model…**. Individual failed attempts do not become warning messages, including after a history reload. When the run recovers, the status returns to normal and the successful answer appears without a failure notice. Hidden internal continuation prompts do not start a new user turn for recovery matching.

Channels that show progress drafts (for example Slack, Telegram and Discord) show one fixed headline while a model request is retried: **Connection dropped, retrying…** after a dropped connection or timeout, **Model busy, retrying…** after a rate limit, overload or provider error, and **Still working. Retrying…** for other retries. The headline clears when the retried request starts producing output.

If the run ultimately fails after its available recovery attempts, the Control UI shows one terminal failure notice, not one warning per attempt. Partial output and media remain visible, and the raw transcript retains attempt diagnostics for troubleshooting. The latest failed run offers **Try again** to send a continuation that checks completed work before retrying actions, and **Change model** opens the existing model picker. Neither action silently replays the original prompt or clears an unsent draft.

## Observability and failure summaries

Each admitted retry or fallback request gets its own start-relative diagnostic recovery allowance. Earlier failed attempts remain in cumulative no-progress evidence, but that evidence cannot cancel a fresh request before its recorded allowance expires. User cancellation, retry limits, and overall run budgets still apply.

`runWithModelFallback(...)` records per-attempt details that feed logs and user-facing cooldown messaging:

- provider/model attempted
- reason (`rate_limit`, `overloaded`, `billing`, `auth`, `model_not_found`, and similar failover reasons)
- optional status/code
- human-readable error summary

Structured `model_fallback_decision` logs also include flat `fallbackStep*` fields when a candidate fails, is skipped, or a later fallback succeeds. These fields make the attempted transition explicit: `fallbackStepFromModel`, `fallbackStepToModel`, `fallbackStepFromFailureReason`, `fallbackStepFromFailureDetail`, and `fallbackStepFinalOutcome`. Log and diagnostic exporters can reconstruct the primary failure even when the terminal fallback also fails.

For a missing-model fallback, look for a `model_fallback_decision` event whose `reason` or `fallbackStepFromFailureReason` is `model_not_found`.

Exhaustion summaries preserve the structured attempt records. The fallback runner can return a classified exhausted result or throw a `FailoverError`. The outer reply runner can use those details to build a more specific message, such as "all models are temporarily rate-limited". It can include the soonest cooldown expiry when one is known.

That cooldown summary is model-aware:

- unrelated model-scoped rate limits are ignored for the attempted provider/model chain
- if the remaining block is a matching model-scoped rate limit, OpenClaw reports the last matching expiry that still blocks that model

When chat skips its only model, it shows a provider reset date if the stored
provider deadline matches the cooldown for that account and model. Older
cooldowns without a recorded provider deadline still enforce their saved wait.

A provider entry bound to one saved account reports only that account’s reset;
a different saved key becoming available does not make the bound route usable.
When every eligible account for that model is rate-limited and each has its own
provider reset, chat names the account that resets first and the one that
resets last, for example "Retry with account 1 in 10 minutes. Account 2 resets
in 60 minutes." To try sooner, choose another model or set up fallbacks in Settings.
Accounts are numbered in auth profile ID order among the
accounts OpenClaw could use for that model; `openclaw models auth list --provider <id>`
lists saved profiles in the same ID order. Chat never shows profile IDs, emails,
or keys. With a single account, a direct credential, a missing provider reset,
or another block such as billing, chat keeps the single model-wide reset above.

## Related config

See [Gateway configuration](/gateway/configuration) for:

- `auth.profiles` / `auth.order`
- `agents.defaults.model.primary` / `agents.defaults.model.fallbacks`
- `agents.defaults.imageModel` routing
- [`openclaw models`](/cli/models) — inspect resolved defaults and fallbacks

See [Models](/concepts/models) for the broader model selection and fallback overview.

See [Model providers](/concepts/model-providers) for provider setup, credentials, and per-provider model catalogs.
