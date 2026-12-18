---
summary: "Host-owned completions, model-selection policy, and provider auth resolution"
read_when:
  - You need a host-owned text completion without importing provider internals
  - You are resolving a model reference against an agent allowlist
  - You are resolving provider credentials or auth profiles
title: "Plugin runtime model helpers"
sidebarTitle: "Model helpers"
---

Call a model, resolve model-selection policy, and resolve provider auth without importing host internals. Part of the [Plugin runtime helpers](/plugins/sdk-runtime) reference.

## Requester-admitted model catalog

Feature-detect `api.runtime.capabilities?.includes("requester-model-catalog-v1")` before using the
requester-bound `runtimeContext.models?.list()` reader. Command registrations
opt in with `runtimeCapabilities: ["models"]`; tool factories receive the reader
in their version-2 context. Older hosts, unauthorized commands, and invocations
without a requester session leave it `undefined`.

```typescript
api.registerCommand({
  name: "model-catalog",
  description: "Show models admitted for this requester",
  ...(api.runtime.capabilities?.includes("requester-model-catalog-v1")
    ? { runtimeCapabilities: ["models"] as const }
    : {}),
  async handler(ctx) {
    const catalog = await ctx.runtimeContext?.models?.list();
    if (!catalog || catalog.state === "pending") {
      return { text: "The requester model catalog is not prepared yet." };
    }
    return { text: catalog.models.map((model) => `${model.provider}/${model.id}`).join("\n") };
  },
});
```

The result contains an opaque `revision`, `state: "prepared" | "pending"`, and
`models` with `id`, `provider`, `name`, optional `family`, optional `thinkingLevels`
(level IDs), and optional `fastModes` (`false`, `true`, or `"auto"`). Restricted requesters also
receive `selectionPolicy: { restricted: true, defaultModel: string | null }`.
For a prepared result, a null default means there is no allowed default; while
pending, it can also mean the default is not known yet. `fastModes` covers the
boolean/`"auto"` fast toggle, not service tiers or `"ultrafast"`; absence makes
no claim.

Hosts advertising `requester-model-family-v1` add an optional `family`: the
model developer, named by that developer's provider ID, such as `anthropic`,
`openai`, or `google`. It is the same across routes, so
`anthropic/claude-opus-5-5`, `github-copilot/claude-opus-5.5`, and
`clawrouter/anthropic/claude-opus-5-5` all report `anthropic`. Compare it only
for equality. Absence means the family is unknown, not that two models differ.
Do not infer families from model names. See
[model family](/plugins/manifest/models#model-family).

The catalog matches session-scoped `models.list` without needing a Gateway
client. It includes only prepared, available, manually selectable models. It is
not a health check, and a pending catalog does not prove availability. The
reader does not trigger discovery or auth refresh, accept model, session, or
agent selectors, return credentials, or expose `apiKeySupported`. It cannot
change a model or authorize a later inference request.

Use the reader only within its command or tool invocation. `list()` can reject
when config, the catalog, or the saved session changes during the read; retry
once in the same invocation. It returns `pending` when no catalog is published
yet. Show a second rejection as temporarily unavailable instead of retrying in a
loop. Session reset, requester revocation, plugin unload, and invocation
completion invalidate the reader. Treat `revision` as an equality token only.

## Protected model egress for standalone commands

`withConfiguredModelEgress` from `openclaw/plugin-sdk/secret-egress-runtime`
runs a standalone command for an official plugin with a destination-bound
credential sentinel instead of the real key. It resolves the provider's
configured API-key SecretRef, including file-backed keys, and allows only the
provider's HTTPS endpoint on port 443. It supports OpenAI-compatible Responses
and Completions routes. OAuth, auth-profile references, custom request headers,
and custom transports are unsupported. This is a private host binding for
official plugins, not a third-party plugin API.

```typescript
const { withConfiguredModelEgress } = await import("openclaw/plugin-sdk/secret-egress-runtime");
await withConfiguredModelEgress({ config, provider, model, signal }, async (egress) => {
  // Keep hostEnv on the credential-owning host for the authenticated bridge.
  // Send only sentinel, baseUrl, model, and public caBundle to the remote app.
  await runRemoteAppThroughBridge(egress, signal);
});
```

The callback receives `sentinel`, `baseUrl`, `model`, `allowedHosts`, `hostEnv`,
and the public `caBundle` contents. Supply `onOutput(text, stream)` to receive
live output with credentials redacted; pass the callback's `onOutputChunk` to
the command runner. The caller must honor cancellation and finish its bridge and
remote process before the callback settles. Cancellation revokes proxy access
immediately; when the callback ends, the proxy stops and its private CA
directory is removed. The Gateway's persistent egress proxy is not required.
Import the module only in the command execution path.

## Prepared simple completions

The `openclaw/plugin-sdk/simple-completion-runtime` helpers support preparing a
model once and completing with it repeatedly. The host keeps the result's
resources alive, so there is nothing to dispose. Preparation loads only the
provider and inference plugins, not the agent's memory or context-engine
plugins.

```typescript
const result = await prepareSimpleCompletionModelForAgent({ cfg, agentId });
if ("error" in result) {
  throw new Error(result.error);
}
const prepared = result;
const response = await completeWithPreparedSimpleCompletionModel({
  model: prepared.model,
  auth: prepared.auth,
  cfg,
  context: { messages },
});
```

Preparation accepts an optional `signal`. Results stay usable until the host
shuts down, which waits for running completions first. A result from a closed
host cannot start another completion; prepare again.

## Low-level completions

`resolveApiKeyForProfile` from `openclaw/plugin-sdk/agent-runtime` returns a
non-enumerable `readCurrentCredential` capability for personal accounts and for
persisted shared or agent profiles using `chatgpt-token-sharing`. Keep it with
the resolved token and call it synchronously right before dispatch. Validate the
returned credential against the selected profile and expected identity; if it is
absent, do not dispatch. Reconnecting a personal account invalidates old
capabilities; an OAuth refresh returns the new credential. Other profiles return
`null`.

The `complete` and `completeSimple` helpers from `openclaw/plugin-sdk/llm` accept
an optional fourth `assertCurrent` callback, called right before provider
dispatch. A thrown error or an aborted `options.signal` prevents dispatch.

The `resolveOpenAIModelReasoningEfforts`, `resolveOpenAIReasoningEffortMap`, and
`resolveOpenAIReasoningEffortMapping` helpers from the same SDK subpath read the
OpenAI model's effort capabilities and configured native mappings.

Native harnesses can use `selectSupportedReasoningEffort` from
`openclaw/plugin-sdk/agent-harness-attempt-runtime` with their validated effort order and
supported efforts. It keeps a supported request, otherwise chooses the next
higher supported effort, or the highest available one.

## Model namespaces

<AccordionGroup>
  <Accordion title="api.runtime.llm">
    Run a host-owned text completion without importing provider internals or
    duplicating OpenClaw model/auth/base URL preparation.

    ```typescript
    const result = await api.runtime.llm.complete({
      messages: [{ role: "user", content: "Summarize this transcript." }],
      purpose: "my-plugin.summary",
      maxTokens: 512,
      temperature: 0.2,
      reasoning: "high",
    });
    ```

    In a write-authorized session action, pass the action's selected `agentId`
    to use that session agent without enabling general agent overrides. Start
    the completion before the handler returns; it may finish afterward, but a
    new call from a completed action is refused.

    Set `useUtilityModel: true` to use the agent's utility model (the configured
    one, or the provider's automatic utility model). If utility routing is
    disabled or unavailable, the primary model is used. It does not require
    `allowModelOverride`, but completion allowlists apply. Do not combine it with
    `model`. It does not add retries.

    Direct-provider completions handle credential failures like agent turns and
    try the next eligible auth profile, each at most once. `model@profile` pins
    and provider-bound credentials stay pinned. When all profiles fail, the
    result still resolves with `stopReason: "error"`; check it before using the
    text.

    `maxTokens` and `temperature` are hints. The provider, CLI, or harness
    applies them when it supports an equivalent control.

    To require fresh inference through the configured agent runtime, select
    isolated execution explicitly:

    ```typescript
    const result = await api.runtime.llm.complete({
      messages: [{ role: "user", content: "Return one JSON value." }],
      systemPrompt: "You are a JSON-only function.",
      outputSchema: {
        type: "object",
        properties: { answer: { type: "string" } },
        required: ["answer"],
        additionalProperties: false,
      },
      model: "openai/gpt-5.6-sol",
      execution: {
        mode: "isolated-agent-runtime",
        authProfileId: "openai:work",
        timeoutMs: 30_000,
      },
    });
    ```

    This mode accepts exactly one user message. It runs the configured CLI or
    harness in a fresh context with no model-callable tools and never falls back
    to direct provider transport. Unsupported runtimes fail before inference.
    `result.execution.owner` reports the runtime used; token usage is absent when
    a CLI cannot report it.

    `execution.nativeWebSearch: true` explicitly requests search-only discovery
    for the same agent and caller's admitted runtime/model/credential selection,
    without fallback. Unsupported selections fail before inference. Defaults remain
    tool-free; hidden managed tools stay unavailable. Claude enforces a fresh,
    non-persistent context, no MCP/user settings, and at most eight turns, not
    eight searches. Output is discovery text with usage, not fetched evidence.
    Managed profiles stay pinned; native login uses the CLI's current account.
    Backends receive `CliBackendPrepareExecutionContext.nativeWebSearch` (also in
    `resolveExecutionArgs`) and attest
    `CliBackendPreparedExecution.nativeWebSearchEnforced: true`. Ordinary zero-tool
    calls retain their separate attestation.

    On a rate limit, an isolated completion can use the agent's
    [configured fallbacks](/concepts/model-failover) within the original
    timeout. Each fallback must pass the same completion policy and support the
    requested reasoning level, and may charge a different price. Explicit model
    selections, pinned auth profiles, and utility routing do not fall back. A
    policy refusal, unsupported reasoning level, or rejected output stops the
    chain.

    Exception: Agents API restricted sessions may keep service-owned helpers
    that can act during inference. If you need zero tools, select a runtime that
    enforces it. See the
    [isolated-completion contract](/plugins/sdk-agent-harness/registration#isolated-completion).

    `outputSchema` is a best-effort constraint on the final output, forwarded
    only when its JSON encoding fits within 1 KiB. Do not mutate it after the
    call. Codex passes it to transports that support structured output and falls
    back to a prompt-level constraint if the transport rejects the schema; other
    runtimes may ignore it. Always parse and validate the result.

    Completion errors carry a stable `code` for authorization, invalid isolated
    input, unsupported or unavailable runtimes, aborts, timeouts, rejected
    output, and other failures.

    `LLM_RUNTIME_LIFECYCLE` means a plugin or model runtime is reloading and no
    inference ran. Retry from a fresh plugin operation after the reload; it is
    not a provider failure.

    Provider orchestration can also acquire the configured local-service
    lifecycle before issuing an HTTP request:

    ```typescript
    const lease = await api.runtime.llm.acquireLocalService(
      {
        providerId,
        baseUrl,
        headers,
      },
      signal,
    );
    try {
      // Send and fully consume the provider request.
    } finally {
      await lease?.release();
    }
    ```

    The host reads process configuration from
    `models.providers.<providerId>.localService`; callers cannot supply a
    command, arguments, environment, or lifecycle policy. The host handles
    startup, readiness checks, aborts, and idle shutdown.

    The optional target callback `onReadinessWait(waiting)` reports `true` when
    the host starts waiting for readiness and `false` when it stops, including on
    failure. Cancel with `signal`, and consume the request before releasing the
    lease.

    Pass the exact configured provider ID and the resolved request base URL. Do
    not replace aliases with an adapter ID: aliases can point at different local
    GPU hosts. The host rejects endpoints that do not match the configured base
    URL, apart from the `/v1` normalization used by Ollama and LM Studio.

    Context engines receive a session-bound `llm.complete`, so model calls use
    the active session's agent instead of the default agent. A foreground plugin
    tool defaults to its invocation's agent; cross-agent overrides require
    operator opt-in. The result includes provider, model, and agent attribution
    and normalized token, cache, and estimated cost usage when available.

    `usage.costUsd` is omitted when no recorded cost or catalog pricing is
    available. Explicit operator zero pricing and provider-billed zero totals
    report `0`.

    Direct completions can set `responseFormat` for provider-native constrained
    output. When the provider reports them, the result includes `responseModel`
    and `stopReason`. Set `requiredAuthMode: "oauth"` to reject a non-OAuth
    credential before dispatch. Isolated completions reject these
    direct-provider controls.

    OpenAI and Azure Responses accept a raw JSON Schema as `responseFormat` and
    wrap it in `text.format` with `type: "json_schema"` and the name
    `openclaw_response`. Native `json_schema`, `json_object`, and `text` formats
    are preserved; Chat Completions-style nested `json_schema` descriptors are
    flattened for Responses, including any supplied `strict` value.

    Set `reasoning` to request a reasoning effort for the selected model. The
    host accepts the standard thinking levels (`off`, `minimal`, `low`,
    `medium`, `high`, `xhigh`, `adaptive`, `max`, and `ultra`). Direct completions
    map `adaptive` to `medium` and `ultra` to `max`; the provider maps each
    level to its supported value. Whether `off` can disable thinking depends on
    the model and auth route. Codex isolated completions default to low effort
    when `reasoning` is omitted.

    <Warning>
    Model overrides require operator opt-in via `plugins.entries.<id>.llm.allowModelOverride: true` in config. `plugins.entries.<id>.llm.allowedModels` restricts those overrides; `plugins.entries.<id>.llm.allowedCompletionModels` separately restricts every completion, including host-resolved defaults. For direct completions, a `model@profile` override remains part of the authorized model override. Isolated `model@profile` overrides and `execution.authProfileId` require `plugins.entries.<id>.llm.allowAuthProfileOverride: true`. Cross-agent completions require `plugins.entries.<id>.llm.allowAgentIdOverride: true`.
    </Warning>

  </Accordion>
  <Accordion title="api.runtime.modelConfig">
    Synchronous model-selection policy, without preparing a model or starting a session.

    `resolveDefaultModelForAgent({ cfg, agentId })` resolves the agent's configured default. `resolveAllowedModelRef({ cfg, catalog, raw, defaultProvider, defaultModel, agentId })` resolves a model name or alias against the supplied catalog and agent allowlist, returning `{ ref, key }` or `{ error }`. It does not select or validate an agent runtime; callers that require a particular harness must apply that separate policy.

    `resolveModelRuntimePolicy({ config, provider, modelId, agentId?, sessionKey? })` reads the configured runtime policy, checking exact agent/default model entries, provider-model entries, provider-wildcard entries, and provider policy in that order. It returns `policy` and its `source` (`"model"` or `"provider"`), or an empty object when nothing matches. It does not pick an implicit default or check harness availability.

  </Accordion>
  <Accordion title="api.runtime.modelAuth">
    Model and provider auth resolution.

    Synchronous profile operations are also available: `resolveProviderIdForAuth`, `ensureAuthProfileStore`, `resolveAuthProfileOrder`, `listProfilesForProvider`, and `isProviderApiKeyConfigured`. Supply the agent directory when reading agent profiles, and use `readOnly: true` and `allowKeychainPrompt: false` for non-interactive inspection. Never log profile stores or credentials.

    Resolve credentials in the callbacks that need them, not while registering a provider.

    ```typescript
    const auth = await api.runtime.modelAuth.getApiKeyForModel({ model, cfg });

    // Request-ready auth, including provider runtime exchanges (e.g. OAuth refresh)
    const runtimeAuth = await api.runtime.modelAuth.getRuntimeAuthForModel({ model, cfg });

    const providerAuth = await api.runtime.modelAuth.resolveApiKeyForProvider({
      provider: "openai",
      cfg,
    });
    ```

  </Accordion>
</AccordionGroup>

## Prepared completion SDK compatibility

Prefer `api.runtime.llm.complete` for new plugin code. Existing callers of
`openclaw/plugin-sdk/simple-completion-runtime` can continue to prepare a model
with `prepareSimpleCompletionModelForAgent` and execute it with
`completeWithPreparedSimpleCompletionModel`.

The executor accepts optional `options.headers` and `options.sessionId`. For
HTTPS OpenCode endpoints, each standalone completion gets a fresh
`x-opencode-session` routing header unless the model or caller sets one (any
casing). Caller headers take precedence over model headers. A supplied
`sessionId` keeps its provider session and cache behavior and is used as the
OpenCode routing header unless a header overrides it. The executor adds no
retries.

Prepared results have no release method; the Gateway or CLI host keeps them
until shutdown, and standalone callers keep them for the process lifetime. A
closed host rejects new preparation and execution.
