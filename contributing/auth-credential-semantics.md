# Auth credential semantics: provider OAuth refresh contract

Contributor notes for official provider plugins. User-facing rules live in [docs/auth-credential-semantics.md](../docs/auth-credential-semantics.md). `plugin-sdk/provider-oauth-runtime` is private-local, so this contract is not published.

## Provider-boundary OAuth outcomes

`openclaw/plugin-sdk/provider-oauth-runtime` exports `OAuthRefreshOutcome`,
`createOAuthRefreshError`, `createOAuthRefreshResponseError`, and
`isRecoverableOAuthRefreshFailure`. Existing `refreshOAuth` and registered
`OAuthProviderInterface.refreshToken` signatures are unchanged: return the
refreshed credential or throw. The versioned structural error facts work across
plugin module graphs; they contain no tokens, raw responses, or client secrets.

An adapter that knows dispatch did not begin can throw:

```ts
throw createOAuthRefreshError(
  "OAuth refresh did not start",
  {
    version: 1,
    phase: "before-dispatch",
    outcome: "not-attempted",
    recovery: { kind: "later", evidence: "dispatch-not-started" },
  },
  { cause },
);
```

Use that evidence only when the adapter actually knows no request began. Merely
catching a fetch rejection before headers is insufficient. Response-level
`unchanged` outcomes require a documented guarantee for that route and grant;
status alone is not evidence. `owner-accepted-provider-retry` is not a reuse
guarantee: claim it only after an explicit product decision by that provider's
owner, because the classifier cannot verify it. Nested terminal OAuth reasons override recovery
hints. Unknown versions, contradictory facts, malformed success, and errors
after successful exchange cannot authorize restoration. Legacy
`oauthRefreshFailure.retryable` booleans remain presentation metadata and do
not grant recovery permission by themselves.

The credential owner still controls exact-generation claims, current authority,
conditional commit, and cleanup. An adapter cannot manufacture a receipt that
those durable steps completed. Model profiles, serialized SDK storage, and
non-model account owners share the classification, not a universal HTTP client
or a second credential manager.

### Non-model and externally owned routes

GitHub shared/personal accounts, MCP client OAuth, Teams delegated accounts,
X user OAuth, managed Meet accounts, and refreshable Twitch accounts retain
their existing account/storage boundaries. Returned rotation must be persisted
conditionally before access is published. Caller cancellation ends observation,
not an already-dispatched owner's settlement.

Vertex `authorized_user` ADC remains read-only external input. Its selected file
and client/grant identity scope the access cache and in-process refresh coalescing.
OpenClaw does not persist a claim against that externally owned grant. An
unexpected replacement refresh token is an actionable unsupported-rotation
error, never silently discarded or written back to gcloud's file. Other ADC
kinds continue through GoogleAuth. One-shot Meet grants likewise cannot silently
discard returned rotation; managed Meet accounts have a conditional plugin-state
owner.

Copilot model credentials are a local projection, not a rotating refresh-token
HTTP route. Anthropic setup tokens, OpenRouter API-key provisioning, static
channel tokens, and tool-owned Claude/Codex/Muse/MiniMax homes are not native
refresh grants. Gemini CLI dispatch is tool-owned; historical Gemini profiles
lack a native OpenClaw refresh adapter with verified original client provenance.
That native route remains explicitly unsupported rather than borrowing a
different Google client or taking over a CLI home.
