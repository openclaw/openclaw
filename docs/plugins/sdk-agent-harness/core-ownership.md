---
summary: "What OpenClaw core prepares and owns before a harness runs an attempt, and the contracts a harness can declare to take some of it back"
read_when:
  - You need to know which attempt inputs core prepares for a harness
  - You are declaring native tool-policy, auth bootstrap, or session ownership
  - You are reading the prepared request-transport facts in `supports(ctx)`
title: "Agent harness core ownership"
sidebarTitle: "Core ownership"
---

What OpenClaw prepares before it calls `runAttempt`, and the narrow contracts a harness declares to own tool policy, auth bootstrap, a bound native session, or its own request transport. Part of the [Agent harness plugins](/plugins/sdk-agent-harness) reference.

## What core still owns

For ordinary concrete-model turns, OpenClaw prepares these inputs before calling `runAttempt`:

- provider and model, including discovery and concrete request parameters
- runtime auth state, unless the harness declares that it owns auth bootstrap
- thinking level and context budget
- the OpenClaw transcript/session file
- workspace, sandbox, and tool policy
- channel reply callbacks and streaming callbacks
- model fallback and live model switching policy

A harness runs a prepared attempt. It does not pick providers, replace channel delivery, or silently switch models. An explicit `pluginOwnerId` owns session control; a later `agentHarnessId` is an observation, not a native ownership claim. Bound native sessions use the [ownership contract](#bound-native-session-ownership) below.

### Tool surface

`await params.hostCapabilities.createToolSurfaceAsync(options)` builds the OpenClaw tools with fresh exec policy. Ordinary exec-approval read errors use conservative deny defaults. Migration errors or loss of host authority reject construction. The host applies publication availability itself, and plugin-supplied options cannot replace it.

`params.hostCapabilities.openToolLoopback(options)` serves the turn's OpenClaw tools to an MCP-capable native agent:

| Result field      | Contains                                                                                                                        | Use it for                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `toolNames`       | Names the agent can call on that server. With [Tool Search](/tools/tool-search) on, the Tool Search controls plus direct tools. | Matching native permission titles                                             |
| `targetToolNames` | Optional. The authorized tools that the controls reach.                                                                         | Checking tool restrictions and availability, such as whether `message` exists |

### Prepared web search policy

Attempts and V2 side questions can receive `params.preparedWebSearchPolicy` with `allowed`, `persistentAllowed`, the `modelRef` provider/model tuple, and `requesterFacts`. Use it instead of reading session policy synchronously. Apply turn-specific tool restrictions separately; the snapshot grants no execution authority and does not replace live checks. Side-question builders must forward it unchanged. Existing harnesses may ignore it.

- With an independent `sandboxSessionKey`, the policy uses that session's agent owner. Set `sandboxAgentId` when an unscoped key belongs to another policy owner. The execution agent still owns credentials and transcript.
- Codex enables hosted search only from prepared policy. Missing data disables it, and a changed tuple or requester is rejected; retry the turn to prepare current policy.
- `captureSessionEntryCurrentCheckAsync` accepts an optional `sessionId` selector in place of `sessionKey`. If you pass both, the ID selects the row.

### Prepared local execution environment

`hostCapabilities.preparedEnvironment()` returns identity and execution facts for the admitted attempt. Its optional `localGitConfigParameters` is a fragment to append, not a replacement for `GIT_CONFIG_PARAMETERS`.

- Apply it only to local child processes that the harness owns, not to remote, sandbox, or externally started peers.
- Keep unrelated Git parameters and the runtime's environment filters. An explicit native value, including an empty string, replaces the inherited base before you append.
- Keep inherited credentials in the child environment. Do not copy them into tool request overrides or persisted native thread configuration.

### Current input files for local execution

After a harness confirms unsandboxed execution on the Gateway host, it can call `hostCapabilities.prepareInputAttachments({ placement: "local-host", maxChars, assertCurrent, signal })`. The host returns an execution-only note with verified readable document paths. Append it to the native input without rewriting OpenClaw's original prompt, transcript, or media references. For steering, pass the current `turn: { media, userTurnTranscriptRecorder }`.

- If the complete note does not fit `maxChars`, the host omits it and keeps the inline attachment context.
- Older hosts omit this method. Keep ordinary inline attachment context when it is absent.
- Do not use it for remote transports, remote workspace roots, registered workspace adapters, sandboxes, or workspace-only/no-read policies. Confirm placement from the effective connection, not from a missing workspace adapter.
- Prepared paths do not replace execution and tool-policy admission on later turns. Codex keeps the note in its native conversation history.

### Workspace files on the harness host

A trusted host plugin can serve `agents.files.list/get/set` and the `agents.update` identity form from a provisioned remote workspace. Use `AgentWorkspaceAccess` from `openclaw/plugin-sdk/agent-workspace-runtime`, which takes the `stat`, `readFile`, and `writeFile` methods of an existing `SandboxFsBridge`.

| Host lifecycle      | Action                                                                                    |
| ------------------- | ----------------------------------------------------------------------------------------- |
| Plugin registration | Call `declareAgentWorkspaceAccess(workspaceDir)` before file requests can arrive.         |
| Service start       | Call `registerAgentWorkspaceAccess(workspaceDir, { bridge })` after host access is ready. |
| Service stop        | Call the returned release function. Requests fail instead of using a stale local copy.    |

The binding lasts across harness turns. The host provisions the workspace and authenticates the remote target. Gateway keeps its document allowlist and authorization. `expectedHash` is a best-effort conflict check: native shell writers bypass the Gateway save queue, and a transport failure can leave the write outcome unknown.

| Optional capability             | Needed for                                                                                                                                                                              |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readFileWithSource`            | Bootstrap loading. Returns bytes plus the resolved path pinned by that read, so filters recognize aliases of protected root Memory files. A separate path lookup is not enough.         |
| `readDirectory`                 | Configured extra-file globs.                                                                                                                                                            |
| `{ version: 1, id }` descriptor | Lets `memory forget` read retained write history. Pass the same stable, provider-qualified ID to `declareAgentWorkspaceAccess` and `registerAgentWorkspaceAccess`. It grants no access. |
| `loadSkills`                    | Reading workspace-owned Skill roots on the Harness. Returns discovery facts and platform/binary availability. Bundled and Gateway-installed plugin roots stay on Gateway.               |

Missing capabilities and an unavailable host fail explicitly and never select a stale local copy. Without `loadSkills`, Skill discovery stays local. See [memory SDK migration](/concepts/memory-provenance#memory-sdk-migration) for retired callbacks and adapters.

This binding covers remote documents and bootstrap. It does not move the agent loop. Memory search and maintenance, skills, attachments, and host provisioning need separate integration.

### Input attachments for a remote workspace

A trusted Gateway plugin can supply `prepareTurnAttachments` on its `AgentWorkspaceAccess` binding. Before a harness attempt or Codex steering, core calls `prepareAgentWorkspaceAttachments` from `openclaw/plugin-sdk/agent-workspace-runtime` and appends the returned Harness-path note to execution input only. Original media references and transcript text stay on Gateway.

`createWorkspaceAttachmentPreparer` implements the callback over a filesystem bridge with `createFileExclusive`. It reads only Gateway's media store, does not replace existing Harness copies, and keeps the 50 MiB staging allowance and higher configured limits. Supply `createBridge(assertCurrent, signal)` over your backend, and check that authority and signal before each transport command.

| Case                                                         | Result                                                                                                                                                                                                                        |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| File already over the staging allowance                      | Not transferred. The note carries a `[media unavailable: ...]` line with the file, size, limit, and `agents.defaults.mediaMaxMb`, and the turn runs.                                                                          |
| Any other failed transfer                                    | Dispatch stops.                                                                                                                                                                                                               |
| `requirePreparation: true`                                   | Every file with a path or URL needs an execution-path note. One failure, including an oversized file, fails dispatch. Files are prepared one at a time under one total timeout. Text-only input needs no attachment provider. |
| `requirePreparation` omitted and no `prepareTurnAttachments` | Existing input handling, including inline images. No automatic file transfer.                                                                                                                                                 |

### Host-only execution

A harness that launches an unsandboxed local application declares `executionEnvironment: "host-only"`. Core rejects sandbox-required, sandboxed, workspace-only, and unsupported session-permission contexts before it invokes the harness. Do not treat a working directory as confinement. For optional sandboxing, the Control UI may offer an administrator a per-chat recovery action. The declaration never grants permission to remove a required sandbox.

### Native tool-policy enforcement

| Declaration                              | Meaning                                                                                                                                                                                                                                                                                                                        | If omitted                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `conversationToolPolicySupport: "exact"` | `runAttempt` enforces every explicit OpenClaw tool-policy layer across native, built-in, and OpenClaw tools, requester, configured, and plugin bundle MCP servers, apps, delegation, and resumed threads. Core passes `params.pluginHarnessToolPolicyRestricted` when the native surface must be isolated.                     | Explicitly restricted turns are visibly rejected before the harness runs. Omit it when any native capability can bypass those layers. |
| `conversationToolPolicyNativeTools`      | Standard tool names that the native surface exposes together. A name missing from the effective tool or provider profile (including agent overrides and `alsoAllow`) sets the restriction flag. Codex declares shell and filesystem tools, so `messaging` and `minimal` disable native code mode; `coding` and `full` keep it. | Existing profile handling applies.                                                                                                    |
| `conversationToolPolicySafeDenyTools`    | Standard tool names whose denial does not require isolating the native surface. Core passes matches in `params.pluginHarnessToolPolicySafeDeniedTools`; the harness must disable native equivalents.                                                                                                                           | Every explicit restriction isolates the native surface.                                                                               |

These declarations never relax allowlists, denylists, sandbox policy, or runtime caps. Finite allowlists, unknown or undeclared tool names, wildcards, and groups with an undeclared member always restrict the native surface.

When a restricted turn is rejected, switch the session to the embedded runtime or upgrade the harness. Core also rejects channel `/btw` side questions with a restrictive direct policy. Other `/btw` forks run only the read-only tools that the chat's policy allows.

To resolve hosted `web_search` availability yourself, await `resolveWebSearchToolPolicyAsync(...)` from `openclaw/plugin-sdk/agent-harness`. The synchronous `resolveWebSearchToolPolicy` reads only prepared facts and can throw `Session capability metadata requires worker preparation`.

### User-facing refusals

`AgentHarnessPreflightError` accepts an optional `userMessage` for a known, actionable refusal. Core shows it across chat surfaces without generic retry advice. Keep technical context in `message` and `cause`, and omit `userMessage` for diagnostic failures. Set `summaryAsTitle: true` as well when the text should be the durable failure title, and include a safe next step.

### Harness-owned auth bootstrap

By default, core resolves provider credentials before it calls a harness. A trusted harness that authenticates through its own native runtime can set `authBootstrap: "harness"` on its static `AgentHarness` registration. Core then delegates bootstrap instead of rejecting a route because generic credentials are absent. Prepared route and explicit profile requirements still apply.

Core still forwards a compatible, explicitly selected or ordered OpenClaw auth profile and its scoped store. The harness must resolve that profile or its native credentials before model requests, keep secrets scoped to the attempt, and report actionable authentication failures. Do not set this on a harness that only sometimes owns authentication.

### Native setup verification

For profileless Models activation, a harness with `authBootstrap: "harness"` can implement `verifySetup(ctx): Promise<void>`. The context has `config`, `provider`, `modelId`, `workspaceDir`, `signal`, and `assertCurrent()`. Import its type from `openclaw/plugin-sdk/agent-harness`.

Confirm live access to the selected model without running a turn; a cached or bundled catalog is not enough. Recheck `assertCurrent()` before native I/O and after awaits, and close connections in `finally`. Credential-backed routes and harnesses without the hook use the normal inference probe.

### Bound native session ownership

The optional `resolveSessionRuntimeOwnership({ config, agentId, sessionId, sessionKey, storePath, readPreviousSessionId, assertCurrent })` callback reports who owns a private native binding. `sessionId` and `assertCurrent` are required. Core calls it only on the exact pinned harness. Return synchronously:

| Return                                | Meaning                                                                                                                                                              |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ model: "native", auth: "native" }` | The binding owns model selection and authentication.                                                                                                                 |
| `{ model: "native", auth: "host" }`   | The binding owns model selection and needs host auth. `modelRef` is required.                                                                                        |
| `undefined`                           | No matching binding. For a validated native pin this is a visible error, with no fallback and no fresh thread. Reattach the original native session before retrying. |

- Include `modelRef: { provider, model }` only when both values come from that binding. Do not infer one from configuration, credentials, or usage.
- Read the existing binding synchronously, and call `assertCurrent()` before and after. Do not discover models, start a client, authenticate, or change the binding in this callback.
- On a binding miss only, `readPreviousSessionId?.()` returns the latest predecessor of this physical session, or `undefined`. It identifies a binding to inspect; it is not permission to use it.
- Omitting the callback keeps normal model and auth preparation. Concrete plugin-owned chats never call it.

Core passes optional `expectedSessionRuntimeOwnership` into attempts and V2 side questions, with the captured `auth` owner and `modelRef`. Compare it when you acquire the binding, during preflight, and after resume before inference. A changed auth owner rejects a side question, and a changed host-auth tuple rejects prepared credentials. Never start a replacement thread for missing or changed ownership.

For host-auth bindings, the native tuple controls model, auth, and transport preparation, and explicit profile locks stay strict. For native-auth bindings, Codex rejects explicit per-run provider stream parameters; use a concrete model chat to apply them.

An attempt can report `runtimeModelSelection: { provider, model }` from its ready native thread. Core records it separately from billing attribution, and only for native-owned runs.

#### Prompt projection

Declare `promptProjection: "captures"` only when the harness calls `userTurnTranscriptRecorder.captureModelPromptProjection(text, assertCurrent)` before every provider dispatch of the user turn, then `markSentToProvider()`. A later capture on the same turn is an error. Omit the field (default `"external"`) when the native runtime builds its own prompt.

#### Native model policy

Declare `nativeModelPolicySupport: "exact"` only when the harness binds the actual native selection before every inference dispatch, including after resume. Without it, native-owned inference is rejected when the operator has a model policy.

1. While the host is active, acquire `hostCapabilities.bindModelExecution({ provider, model })`. It returns `undefined` when the run has no operator source.
2. Observe the returned cancellation signal. Recheck its assertion after awaited preparation and immediately before transport writes and result settlement.
3. Release it after execution cleanup.

For work that can select models after the foreground turn completes, acquire `hostCapabilities.retainSourceAuthority()` and use its `bindModelExecution(...)`. Release each binding after dispatch and the retained authority when its work settles. Its live `modelPolicyRequired` fact supports connection preflight (absent means unknown, not unrestricted). `sourceIdentity` is an opaque equality token and grants no authority.

### Verified setup runtime artifacts

A local harness that supplies inference for first-run setup must attest the implementation that completed the check:

- When `params.captureRuntimeArtifact` is true, return an opaque `result.runtimeArtifact` with a stable id and content fingerprint.
- Register a matching `runtimeArtifact.validate(...)` that rechecks it without loading another harness.
- When `params.expectedRuntimeArtifact` is present, compare it with the native process you acquired and fail before starting or resuming a thread if they differ.

Ordinary turns omit both fields. Remote/WebSocket harnesses need a server attestation contract before they can participate; a version string alone is not an artifact identity.

### Runtime plan

The attempt includes `params.runtimePlan`, a host-owned policy bundle. Do not mutate it or use it to switch providers or models inside a turn.

- `runtimePlan.tools.normalize(...)` and `runtimePlan.tools.logDiagnostics(...)`
  for provider-aware tool schema policy
- `runtimePlan.transcript.resolvePolicy(...)` for transcript sanitization and
  tool-call repair policy
- `runtimePlan.outcome.classifyRunResult(...)` for model fallback
  classification
- `runtimePlan.observability` for resolved provider/model/harness metadata

### Terminal replies

Call `prepareAgentRunTerminalReply({ rawText })` once per terminal reply. It returns `{ text, terminalReply }`. Publish `terminalReply` as `meta.terminalReply` and deliver `text`.

- A whole final that trims to uppercase `NO_REPLY` is silent.
- One leading `NO_REPLY\n`, or a standalone `NO_REPLY` on the last non-empty line, is removed and the rest is delivered.
- Wrapped, lowercase, punctuated, inline, and mid-text forms stay visible.
- To combine several visible answers, combine their prepared snapshots. Do not parse the joined text again.

### Prompt and session helpers

All are exported from `openclaw/plugin-sdk/agent-harness-runtime` unless noted.

| Helper                                                                 | Use                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `buildHarnessVisibleReplyGuidance`                                     | Model-visible reply policy. Pass the delivery mode, message-tool availability, and resolved `requireExplicitMessageTarget` for each turn. Use its `buildUiPresentationPrompt` for stable UI guidance in a separate static prompt.                               |
| `resolveSessionModelRef` (`openclaw/plugin-sdk/model-session-runtime`) | Current model selection for auxiliary session control calls.                                                                                                                                                                                                    |
| `prepareAgentRuntimeAuth`                                              | Auth route and ordered credential attempts. When the model has no concrete transport, pass the published catalog's routes as `observedRoutes`. Keep the selected attempt's profile, API, and fallback restrictions so control calls use the same billing route. |
| `hasGatewayToolRoutingContext()`                                       | Whether the caller or process owns Gateway routing. It does not check credentials or availability, and local embedded RPC contexts do not count.                                                                                                                |

### Request-transport contract

`supports(ctx)` receives the resolved model transport in `ctx.modelProvider`, with two secret-free facts:

- `runtimePolicy.compatibleIds` lists the runtime ids the provider declares compatible with that route. An absent policy is not permission to assume support.
- `requestTransportOverrides: "none"` means there is no authored request override to reproduce. `"present"` means authored headers, auth transport, proxy, TLS, local-service, private-network behavior, or request parameters exist. The values are not exposed.

Harnesses with declarative rules can publish `routeSupport` during registration, including current executable or connection availability. `resolveAgentHarnessRouteRejection` from `openclaw/plugin-sdk/agent-harness-registration` applies the same rules inside `supports(ctx)`.

Return `{ supported: false, reason }` when the harness cannot reproduce the prepared transport. Add `fallbackRuntime: "openclaw"` only when the built-in runtime can reproduce the exact request without dropping authored behavior. Omit it for provider, route, or authentication failures that must block execution.

When auth preparation yields several retry routes, one harness must support all of them. Otherwise implicit selection uses OpenClaw, and an explicit or persisted selection blocks unless the plugin declares that fallback.

### Compact skill catalogs

`compactCatalogForSkillRead` from `openclaw/plugin-sdk/agent-harness-runtime` keeps skill descriptions by default. Pass `false` as the second argument to show only skill names and location notes, for example when the harness also offers `skills_search`.

### Per-turn temporal context

`buildTemporalContextText` from `openclaw/plugin-sdk/agent-harness-runtime` renders the local date and time zone, using `agents.defaults.userTimezone` or the host zone. Call it each turn after the final tool surface is known, and pass `sessionStatusAvailable: true` only when that surface includes `session_status`. Put the result in per-turn context, not in stable thread instructions.
