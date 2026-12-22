---
summary: "Reference for defineToolPlugin, definePluginEntry, defineChannelPluginEntry, and defineSetupPluginEntry"
title: "Plugin entry points"
sidebarTitle: "Entry Points"
read_when:
  - You need the exact type signature of defineToolPlugin, definePluginEntry, or defineChannelPluginEntry
  - You want to understand registration mode (full vs setup vs CLI metadata)
  - You are looking up entry point options
---

Every plugin exports a default entry object. The SDK provides a helper for each entry shape: `defineToolPlugin`, `definePluginEntry`, `defineChannelPluginEntry`, and `defineSetupPluginEntry`.

All plugin APIs are [experimental](/plugins/sdk-overview#api-stability), including these helpers. Pin and test the OpenClaw host versions your plugin supports.

`openclaw/plugin-sdk/plugin-entry` also exports these types:

| Types                                                                                        | For                                                                                 |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `PluginHookBeforeModelRequestEvent`, `PluginHookBeforeModelRequestResult`                    | [Model request hooks](/plugins/hooks/prompt-and-session#final-model-request-policy) |
| `PluginMetricFamilyDeclaration`, `PluginMetricLabels`, `PluginMetrics`, `PluginMetricFamily` | [Plugin metrics](/gateway/prometheus#plugin-metric-families)                        |

`gateway-config-runtime.resolveLocalHostIdentityV1()` returns the durable non-secret identity of the local credential owner. It uses the existing device-identity owner and does not expose key material. Versioned browser CDP discovery returns this identity so clients can retain protocol requirements across relay-key rotation.

Gateway adapters publish to GitHub through `GatewayRequestHandlerOptions.context.githubPublicationService` (`core` or `gateway-runtime`). Prepare capabilities with `prepareGitHubPublicationRequesterV2` or `preparePersonalGitHubSessionActionV2` from `gateway-runtime`, and release them when the operation settles. See the [GitHub publication method mapping](/plugins/sdk-migration/how-to-migrate#await-github-publication-operations).

<Tip>
  **Looking for a walkthrough?** See [Tool Plugins](/plugins/tool-plugins),
  [Channel Plugins](/plugins/sdk-channel-plugins), or
  [Provider Plugins](/plugins/sdk-provider-plugins) for step-by-step guides.
</Tip>

## Where each section moved

- <a id="tool-policy-vocabulary" />[Tool policy vocabulary](/plugins/sdk-entrypoints/tool-policy-and-sandbox#tool-policy-vocabulary)
- <a id="sandbox-bind-parsing" />[Sandbox bind parsing](/plugins/sdk-entrypoints/tool-policy-and-sandbox#sandbox-bind-parsing)
- <a id="package-entries" />[Package entries](/plugins/sdk-entrypoints/package-entries#package-entries)
- <a id="definetoolplugin" />[defineToolPlugin](/plugins/sdk-entrypoints/define-tool-plugin#definetoolplugin)
- <a id="definepluginentry" />[definePluginEntry](/plugins/sdk-entrypoints/define-plugin-entry#definepluginentry)
- <a id="native-provider-factories" />[Native provider factories](/plugins/sdk-entrypoints/native-providers#native-provider-factories)
- <a id="computer-use-providers" />[Computer Use providers](/plugins/sdk-entrypoints/native-providers#computer-use-providers)
- <a id="definechannelpluginentry" />[defineChannelPluginEntry](/plugins/sdk-entrypoints/define-channel-plugin-entry#definechannelpluginentry)
- <a id="definesetuppluginentry" />[defineSetupPluginEntry](/plugins/sdk-entrypoints/define-setup-plugin-entry#definesetuppluginentry)
- <a id="registration-mode" />[Registration mode](/plugins/sdk-entrypoints/registration-mode#registration-mode)

## Plugin shapes

OpenClaw classifies loaded plugins as `plain-capability`, `hybrid-capability`, `hook-only`, or `non-capability`. See [Plugin shapes](/plugins/architecture#plugin-shapes), or run `openclaw plugins inspect <id>`.

Managed agent-database schema extension belongs to private worker backends, not the typed public SDK. Bundled backend authors follow the [private worker schema-extension contract](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/worker-access.md#private-worker-schema-extensions).

## Offline worker runtime artifacts

Image-preparation tools can import `openclaw/runtime-artifacts` to export the node runtime and worker archives from a built OpenClaw installation:

```ts
import {
  prepareWorkerRuntimeArtifacts,
  qualifyWorkerRuntimePlugins,
  resolveNodeBootstrapPlugins,
  workerBundleArchiveRelativePath,
} from "openclaw/runtime-artifacts";

const selection = await qualifyWorkerRuntimePlugins({ packageRoot, config });
const artifacts = await prepareWorkerRuntimeArtifacts({
  packageRoot,
  runningBuildId,
  plugins: resolveNodeBootstrapPlugins(selection),
  outputDirectory,
});
const workerPath = workerBundleArchiveRelativePath(artifacts.workerBundle.tarballSha256);
```

Qualification inspects only this installation's bundled plugins. It does not load configured external plugin paths or change the configuration.

The output directory must not exist, its parent must exist, and it must be outside the installed package. The result records the build, plugins, platform, architecture, archive paths, sizes, and SHA-256 digests. A failed export removes its output. Keep a successful export until the transfer finishes. This API always exports a preassembled dependency bundle, not an npm-install archive.

The Crabbox plugin's lazy `cli-runtime-api` artifact installs and checks transferred archives:

| Function                                                            | Use                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `createCrabboxOfflineRuntimeSetup`                                  | Takes absolute archive paths, sizes, digests, build and manifest identity, and `workerPath` as the worker archive's `packageRelativePath`. Returns a credential-free command. Run it as the intended runtime user on a matching platform with Node and archive extraction tools installed. |
| `createCrabboxRuntimeCacheVerification`                             | Takes the same identity without local paths. Returns a command that rejects missing or corrupt caches without installing. It does not hash every installed file.                                                                                                                           |
| `readCrabboxRuntimeInstallation`, `parseCrabboxRuntimeInstallation` | Validate the command's stdout, or a decoded result, against the expected identity. Stdout must have exactly one `openclaw.runtime-installed:` line of at most 16 KiB. The receipt records `installed` or `existing-verified`.                                                              |

These commands do not allocate a machine, enroll a node, or grant execution authority. Verify again before later use.

## Code Mode executor runtime

Use `openclaw/plugin-sdk/code-mode-executor-runtime` to implement the `quickjs` executor. Code Mode has two selectable IDs: `node`, owned by core, and `quickjs`, supplied by a plugin. Declare `quickjs` in `contracts.codeModeExecutors` and export `codeModeExecutor` from the plugin's top-level `code-mode-executor-api` artifact. The host loads it only when QuickJS is selected.

Selected bundled executors work despite global plugin disablement or a restrictive allowlist, but explicit denies and disabled entries still apply. External executors follow the full plugin policy. A missing or disabled executor fails; the host never substitutes a less isolated one.

`CodeModeExecutor.execute(input, options)` receives guest source, tool declarations, namespace descriptors, resource limits, and a scoped host bridge. Return a bounded completion or failure, or a waiting result with a `CodeModeExecutorContinuation`:

- `resume` transfers custody once.
- `retainedBytes` reports a size estimate.
- `dispose` joins cleanup, keeps failed cleanup retryable, and has no effect on a consumed continuation.

Executors own their engine and suspended state. Core owns permissions, approvals, tool dispatch, delivery, expiry, and cancellation.

The controller's `__openclaw*` hook protocol is experimental. Before you evaluate `CODE_MODE_CONTROLLER_SOURCE`, register `__openclawHostTakeBridgeReply` next to `__openclawHostRequest`. To settle, stage replies host-side and call `__openclawSettleBridge()` with no arguments; the controller pulls replies until the callback returns `undefined`. Return each reply as an object with own data properties `id`, `ok`, and `json`, never through property assignment on a guest object. Executors that called `__openclawSettleBridge(id, ok, payload)` must move to this form.

## Native MCP App adapters

A harness that owns MCP connections can implement `acquireMcpAppRuntime` alongside `loadMcpToolCatalog`. It receives the session identity, configured server names, session tool overrides, requester identity, and an `assertCurrent` guard. Return a `SessionMcpRuntimeLease` over the existing connection; do not create a second client to launch an App.

- For a cold session, call the optional `prepareSession` callback. Its envelope (`version: 1`, `purpose: "mcp-app"`) has `params` with host capabilities, credentials, environment, and session facts. Run the native session lifecycle inside its `run` callback, then borrow the resulting connection. Do not submit a model turn. Return `undefined` only when no preparation or existing binding is available.
- Implement `assertOwnerCurrent` to revalidate the exact thread and client. `callTool` accepts optional `_meta` and `assertCurrent`; run the guard immediately before upstream I/O. Metadata does not grant permission.
- Publish entrypoints, structured settings, and mention discovery in `McpToolCatalog` without adding model tools.
- `canReadLocalFiles(serverName)` is only for a transport that can read host-local files. Remote transports do not receive host `file:` URIs.

Codex app-server `mcpServer/resource/read` does not accept `_meta`, so native remote MCP reads cannot request metadata-selected representations. Managed MCP clients still forward resource `_meta`.

Bundled adapters also use the private `codex-mcp-projection` facade and `createHarnessMcpFormResourceContext` with `AgentHarnessMcpFormResourceParamsV1` (`version: 1`). These are not public SDK exports.

## MCP subprocess runtime

Load `mcpStdioRuntime` with a dynamic `import()` when you open a connection, not during plugin registration:

```ts
const { mcpStdioRuntime } = await import("openclaw/plugin-sdk/agent-harness-runtime");
const { createMcpStdioClient } = await mcpStdioRuntime.load();
```

`createMcpStdioClient(params)` starts a caller-owned MCP proxy subprocess. OpenClaw owns the process and its descendants, framing, JSON-RPC validation, initialization, deadlines, and shutdown.

| Parameter                                                                 | Meaning                                                                                                                                                                                      |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`, optional `args`, `env`                                         | The process. `env` is exact; the child inherits nothing else.                                                                                                                                |
| `clientInfo`, `protocolVersion`                                           | `clientInfo` has `name` and `version`. The server must return exactly the requested protocol version.                                                                                        |
| `startupTimeoutMs`, `maxPendingRequests`, `maxFrameBytes`                 | Limits. `maxFrameBytes` applies to each message, including its newline. Response IDs must be safe integers.                                                                                  |
| `errors.unavailable(message, cause?)`, `errors.protocol(message, cause?)` | Each returns an `Error`. The first covers process, lifecycle, admission, deadline, and cancellation failures. The second covers malformed frames, JSON-RPC errors, and handshake violations. |

The client exposes:

- `isAvailable()`: whether initialization completed and the connection is usable.
- `request(method, params, { timeoutMs, signal? })`: waits for startup and returns the object result. An already-aborted signal, a full pending limit, or a non-timeout JSON-RPC error rejects only that call. Cancellation or timeout after admission retires the whole connection.
- `stop()`: rejects pending requests and waits for process cleanup. It rejects with `proxy cleanup could not be confirmed` if cleanup is uncertain. It never stops a separate service behind the proxy's socket.

Malformed frames, incompatible initialization, write failures, and unexpected exit also retire the connection. Create a new client to reconnect. Unexpected-exit errors include up to 32 KiB of stderr.

After a successful `stop()`, optional `cleanupResult` describes a forced shutdown: `reason: "forced-relay-exit"`, `signalRequested`, `exit`, `durationMs`, `escalationAfterMs`, and `signalError` when signal delivery failed but exit was confirmed. It is absent for ordinary cleanup.

## Workspace access

Use `openclaw/plugin-sdk/agent-workspace-runtime` to declare, register, and acquire `AgentWorkspaceAccess`. Declare a remote workspace during registration so callers cannot fall back to local files, register its bridge when ready, and release it when the service stops. Provide the optional version-1 `memoryResource` identity to find retained write history. See [workspace files on the harness host](/plugins/sdk-agent-harness/core-ownership#workspace-files-on-the-harness-host) and [memory SDK migration](/concepts/memory-provenance#memory-sdk-migration).

Access that has not started or has stopped throws `WorkspaceAccessUnavailableError` with code `WORKSPACE_ACCESS_UNAVAILABLE`. Check it with `isWorkspaceAccessUnavailableError(error)`, not by message text.

| API                                                             | Use                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AgentHarnessHostCapabilities.prepareLocalExecScratch({ cwd })` | Prepares the local workspace's `.openclaw/tmp/` and returns `TMPDIR`, `TMP`, and `TEMP` for the session's child shells. Do not apply them to a shared server process, or to remote or sandbox processes.                                                               |
| `createFileExclusive` (optional bridge operation)               | Creates a complete file only if the path does not exist. Returns `"created"` or `"exists"`. Must be an atomic exclusive create. Without it, `agents.files.set` with `expectedMissing: true` refuses; update the provider or create the file on its host and reload it. |
| `createWorkspaceBootstrapFilePolicy({ workspaceDir, config })`  | Restricts the bridge to bootstrap documents and configured `bootstrap-extra-files` patterns. Check `canList` for directory metadata, `canRead` for file bytes, and `canWrite` for the four owner-editable documents.                                                   |
| `resolveWorkspaceWorkerArgv("memory" \| "skills")`              | Worker launcher arguments; append the operation arguments. Worker-thread callers use `resolveWorkspaceWorkerUrl` and `resolveWorkspaceWorkerExecArgv`. Use the same OpenClaw version on Gateway and node.                                                              |

### Remote memory files

The optional `memoryFiles` provider keeps workspace Memory files on the host while the index, embedding providers, and sessions stay on Gateway. It supplies discovery, inspection, reads, and change notifications for indexing and `memory_get`. Stopping the binding revokes access and subscriptions.

- The Memory file worker supports `--files <workspace>` and receives no embedding credentials.
- `createWorkspaceMemoryFileClient` maps Gateway and host paths. Supply `request` for one JSON exchange, `subscribe` for the `--watch-files` JSON-line stream, and the binding's abort signal.
- `memoryFiles.maintenance` routes historical corpus and forget operations to the host. Without it, a remote binding fails instead of using Gateway files.
- Requester-scoped `commitContent` calls carry `assertCurrent` separately from the request. Recheck it immediately before the remote write.

### Remote Skills

Task-time Skill preparation uses remote discovery. Workspace-owned sources use the remote provider; bundled, plugin, Library, Workshop, and user-level sources stay on Gateway. Channel-native menus use Gateway-owned Skills only; remote menu support is tracked in [Enterprise #241](https://github.com/openclaw/openclaw-enterprise/issues/241).

| API                                      | Use                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `skillResources`                         | Optional provider for Skill reads. `readInstructions` reads the selected instruction file; `readSkillFiles` supplies a bundle for worker delivery. `readWorkspaceSkillResources` reads a bounded bundle. Check each file's requested and resolved path; admitting the Skill directory does not admit every child.              |
| `installSkillDependencies`               | Installs dependencies on the host through the worker's `installDependencies` operation. Gateway selects the recipe and runs install policy. Missing host support fails without installing on Gateway.                                                                                                                          |
| `watchSkills(request, onChange, signal)` | Reports Skill source changes until aborted. Send `change` after the initial scan and later edits, `unavailable` if watching stops, and `available` only after coverage is restored and missed edits are reconciled. Without it, or after `unavailable`, Skills refresh on each call. `skills.load.watch: false` disables both. |

The paired-node file-transfer adapter connects discovery, resource reads, watching, and dependency installation through `workspace.skills`. It does not implement remote Skill install, update, or remove, or ClawHub operations; see [Enterprise #242](https://github.com/openclaw/openclaw-enterprise/issues/242).

## Agent tool execution availability

A listed tool can keep its definition while its executor refuses a call, and some owner-restricted executors still serve scoped reads. Do not infer permission from tool presence, and do not remove refused definitions from the model's tool list. Trusted result receipts determine each outcome.

| Surface                   | Refusal                                                |
| ------------------------- | ------------------------------------------------------ |
| MCP HTTP bridge           | Guidance with `isError: true`; observers see `blocked` |
| Codex bridge              | `success: false`                                       |
| Standalone `tools.invoke` | `ok: false` with a forbidden error                     |

## Agent workspace context

`prepareAgentWorkspaceContext` from `openclaw/plugin-sdk/agent-harness-runtime` prepares bounded workspace context with the bootstrap hooks, privacy filters, and character budgets.

- `scope: "full"` separates the agent instruction snapshot, persona, remaining project context, and tool-routed memory references.
- `scope: "instructions-only"` selects the workspace's root `AGENTS.md` without persona or memory guidance.
- Optional `projectPath` maps file paths after budgeting. It does not transfer or mount files.

`buildAgentWorkspaceInstructionSnapshot(contextFiles, workspaceDir)` renders the root instruction document from already-bounded context. An empty string is a successful capture; keep preparation failures distinguishable and retryable.

Provider adapters own native project-document discovery, memory tools, path projection, context order, and instruction carriers. Agents API can use the instruction-only snapshot at session creation. It does not support per-turn developer instructions, persona refresh, turn-scoped memory guidance, native forks, or hosted path projection.

## Subagent progress references

`formatSubagentProgressReference(id)` from `openclaw/plugin-sdk/agent-harness-runtime` returns a display-only four-character UUID suffix, or `undefined`. References can collide. Never use them for routing, authorization, deduplication, or lifecycle keys. Pass the actual worker or thread ID.

## Subagent depth policy

`resolveSubagentCapabilities({ depth, maxSpawnDepth })` from `openclaw/plugin-sdk/agent-harness-runtime` returns the normalized depth, role (`main`, `orchestrator`, or `leaf`), and control scope (`children` or `none`). Pass the session's spawn depth and the current `agents.defaults.subagents.maxSpawnDepth`, or omit it for the host default. Do not substitute a stored role or scope.

## Tool failure diagnostics

`readToolOperatorHint(error)` from `openclaw/plugin-sdk/agent-harness-runtime` reads optional operator advice from a tool failure, or returns `undefined`. Write it only to the operator log, never to model responses, tool-result callbacks, or transcripts, and keep the original error message.

## ACP harness turns

Pass optional `currentInboundContext` to `resolveAgentHarnessBeforePromptBuildResult` from `openclaw/plugin-sdk/agent-harness-runtime` to combine the prompt with its inbound context before prompt hooks run. Frame ordinary chat with prose section labels so a leading file path cannot become a native slash command.

| Result field                  | Contains                                                                                        |
| ----------------------------- | ----------------------------------------------------------------------------------------------- |
| `developerInstructions`       | Policy plus plugin system context                                                               |
| `threadDeveloperInstructions` | Policy without that context, when context is present. Includes hook `systemPrompt` replacements |
| `turnDeveloperInstructions`   | The wrapped context, when present                                                               |

Host `requestApproval` returns an ID. Call `waitForApproval` with it, then recheck the turn's signal and authority before you allow the native operation. Use the plugin approval timeout, not the agent-run timeout. Put complete action evidence in optional `reviewEvidence`. Control UI reviewers read it through `approval.get` with the exact ID and `includeReviewEvidence: true`; it never appears in events, lists, history, channels, or push notifications. Optional `detail` is limited to 16,384 characters.

## Session persistence

| Need                                       | API                                                                                                                                                                                                                     |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SessionManager and extension changes       | Awaited methods in `agent-sessions`                                                                                                                                                                                     |
| Change a session entry                     | `prepareSessionEntryPatch`, or `applySessionEntryPatch` for prepared data (`session-store-runtime`). See [session entry migration](/plugins/sdk-migration/how-to-migrate#prepare-session-entry-changes)                 |
| Read raw transcript events                 | `await loadTranscriptEvents` (`session-store-runtime`)                                                                                                                                                                  |
| Post a background notice                   | Capture the session generation first, then `await api.runtime.system.postSessionNotice`. Omit `deliver` for a transcript-only notice. See [background session notices](/plugins/sdk-runtime#background-session-notices) |
| Prepare session facts                      | `getSessionEntryAsync`, `readSessionUpdatedAtAsync`, `getConversationSessionAsync`, `readAmbientTranscriptWatermarkAsync` (`session-store-runtime`)                                                                     |
| Prepare native commands                    | `resolveStoredModelOverrideAsync`, `resolveCommandArgMenuAsync` (`command-auth-native`; the menu helper is also in `native-command-registry`)                                                                           |
| List descriptive metadata                  | `listSessionEntriesAsync`                                                                                                                                                                                               |
| List sessions by persisted key             | `listSessionEntriesByKeyAsync` (`session-store-runtime` or `runtime.agent.session`)                                                                                                                                     |
| Disclose entries after awaited preparation | `runtime.agent.session.withSessionEntriesAsync` (also `session-store-runtime`)                                                                                                                                          |

Bundled integrations use the private-local `session-transcript-runtime` subpath, which has no public TypeScript declarations, for `appendAssistantMirrorMessageByIdentity` and `withSessionTranscriptWrite`. See [transcript migration](/plugins/sdk-migration/how-to-migrate#await-locked-transcript-preparation). Synchronous SQLite helpers stay available through 2026-12-31; see the [compatibility timeline](/plugins/sdk-migration/removal-timeline) and [session and command preparation](/plugins/sdk-migration#session-and-command-preparation).

`listSessionEntriesByKeyAsync` takes one `keySelection`:

- `{ kind: "exact", keys }` matches persisted keys by equality.
- `{ kind: "segment", segment }` matches a complete colon-delimited segment after
  the first colon, ignoring case.
- `{ kind: "agent-rest", rests }` matches exact strings after the agent prefix
  across the store's agent namespaces.
- `{ kind: "agent-namespace", namespace }` matches an agent-key prefix followed
  by a colon across the store's agent namespaces.

`withSessionEntriesAsync` takes `stores: [{ agentId, storePath, sessionKeys }]` and runs a synchronous callback over the selected entries. Optional `involvingProfileId` matches exact canonical owners or direct participants. Optional `profileRelation` takes a numeric GitHub account target and `owned` or `involving` (which adds recorded mentions). The two intersect. Recheck configuration, session IDs, and your own policy inside the callback, then serialize without awaiting; a returned Promise is rejected.

`readSessionTranscriptCatalogPage` takes an optional second argument that captures an actor-currentness assertion. Call it at final serialization if you await after the read.

## Skill authoring

`skill-authoring-runtime` is a private runtime for official plugins that keep learned skills in the per-agent folder named by `agentSkillsDir` in their manifest. Calls take `{ config, agentId }` and a skill name, never a path.

- `resolveSkillsRoot({ config, agentId })` returns the calling plugin's folder for
  one agent, for listing its skills.
- `readSkillFile({ config, agentId, skillName, filePath })` and `listSkillFiles`
  read with byte limits and refuse links.
- `normalizeSkillFilePath(path)` accepts `SKILL.md` or a relative path below
  `assets/`, `examples/`, `references/`, `scripts/`, or `templates/`.
- `parseSkillFrontmatter` parses strictly; `splitSkillFrontmatter` returns the
  frontmatter record and body and never throws.
- `validateSkillFile({ skillName, filePath, content, maxSkillBytes })` checks
  the support path, the `SKILL.md` frontmatter (`name` must match the folder,
  `description` must be 1 to 1,024 bytes), the size limits, and the skill security
  scan. It returns the description.
- `writeSkillFile` and `removeSkillFile` validate, then change one file of one skill. They refuse a skill name that is not one plain folder name and a folder that a link moves outside the root.
- `commitSkillChange({ config, agentId, skillName, apply })` runs `apply`, refreshes skill discovery, and dispatches one `skill_changed` hook with `source: "plugin"`, the `pluginId`, and the before and after artifacts. A failed `apply` dispatches nothing. Serialize overlapping changes to one skill.

Call these inside a plugin call (a tool, hook, command, service, or `api.lifecycle.runInBackgroundContext` work). If the plugin is disabled, replaced, or unloaded, they throw `PluginInstanceUnavailableError` and commit nothing.

Refusals throw `SkillAuthoringError` with a message that says what to change and a `code`: `invalid_path`, `path_escape`, `too_large`, `invalid_frontmatter`, `unsafe_content`, or `no_skills_root`. Versioning, drafts, and naming rules stay with the plugin.

## Stateful CLI commands

`runWithLocalStateOwner` from `openclaw/plugin-sdk/cli-state-owner` routes a command to the local Gateway, or takes exclusive offline ownership. It never replays an uncertain Gateway mutation locally.

| Option                         | Use                                                                                                                                                                                       |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `method`, `params`, `target`   | Gateway method, serializable params, and diagnostic target.                                                                                                                               |
| `runLocal`                     | Offline work. Open databases and mutation-capable state only here, with the admitted config, environment, abort signal, and owner assertion. Close plugin-owned stores before it returns. |
| `databaseEngine: "configured"` | Use the configured database engines. Commands routed to a running Gateway do not need PostgreSQL credentials in the CLI process.                                                          |
| `onForeignOwner: "refuse"`     | For commands that require an offline Gateway.                                                                                                                                             |
| `scopes`                       | Authorization scopes. Defaults to `operator.admin`.                                                                                                                                       |

After a multi-request operation has started on the Gateway, reject `runLocal` before any local work if a later request loses its owner.

From `openclaw/plugin-sdk/gateway-runtime`: `captureLocalStateMutationGuard` binds the expected owner and request authority in a Gateway handler, `runWithLocalStateMutationOwner` adds channel authority scope for transport effects, and `isImplicitLocalGatewayTargetFromCli` keeps explicit and configured remote targets. Pass the returned assertion to your writer and publication boundaries. Use versioned RPC names, because an updated Gateway does not mean an updated plugin.

## Prepared Decision HTTP runtime

`openclaw/plugin-sdk/decisions-http-runtime` executes provider-owned JSON Decision protocols. Import it lazily. `evaluateDecisionHttp(context, route)` takes the prepared V2 context; `executeDecisionHttp(execution)` takes the same facts explicitly.

The route supplies the base URL, relative endpoint path, serialized body (omit it for a GET), and a decoder. Optional fields: `authHeaders` replaces the default `Authorization: Bearer` header, `statusReason` maps a provider status, and `maxResponseBytes` changes the 1 MiB read bound.

The executor makes one request with the deadline, guarded fetch, no redirects, and credential-reflection rejection. It never discovers credentials or retries.

| Status        | Classified as                  |
| ------------- | ------------------------------ |
| 401, 403      | Authentication                 |
| 429           | Rate-limited, with Retry-After |
| 400, 413, 422 | Unsupported input              |
| Other         | Transport                      |

A decoder that throws returns an invalid response. Cancellation and admission errors pass through. The provider owns eligibility, retention controls, retries, and validation of decoded results.

## OpenAI-compatible Decisions runtime

`openclaw/plugin-sdk/decisions-openai-runtime` supplies the native Decisions codec used by OpenAI, Celeris, Nace, and ClawRouter. Import it only from a lazy decision runtime.

- `evaluateOpenAICompatibleDecision(batch, context, route)` takes a prepared V2 context and a `{ provider, baseUrl, modelId? }` route. `baseUrl` is the API prefix before `/decisions`; `modelId` changes only the wire model. It never discovers credentials or builds conversation history. Check endpoint eligibility first.
- `supportsOpenAIDecisionBatch(batch, reasoning)` checks protocol kinds, image and question bounds, and automatic reasoning. Malformed contracts throw; valid but unsupported requests return `false`.

Results keep Boolean, choice, and score distributions, token usage, and per-question refusals. `ModelInferenceCapabilitiesSchema` from the `decisions` subpath is the canonical schema for catalog augmentation. Declaring a capability does not grant account entitlement.

## Resource profile

`openclaw/plugin-sdk/resource-profile` exports `getResourceProfile`, `onResourceProfileChange`, and the `ResourceProfile` type. See [Resource profile](/plugins/sdk-runtime#resource-profile).

## Runtime request headers

`openclaw/plugin-sdk/provider-request-headers` exports the `ModelRequestHeaders` type and `omitNullRequestHeaders`. Runtime headers can contain `null` deletion markers. Preserve them through merges and OpenAI SDK calls, and use the helper after the final merge when an HTTP client needs a string-only map.

### Node workspace process environment

A node-host workspace lease may expose `processEnvironment`. Call `prepare` after generic environment sanitization, `assertCurrent` immediately before a process effect, and `redactOutput` for diagnostics. Saved copies expire with the lease. It is host-local and never a wire environment override.

From `process-runtime`:

| Export                        | Use                                                                                                                         |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `AGENT_GIT_CONFIG_PARAMETERS` | Host-owned agent Git maintenance defaults. Append after resolving inherited Git configuration.                              |
| `createBoundedLineFramer`     | Bounded LF-delimited byte streams. Keeps incomplete lines and leaves CR handling to the caller.                             |
| `stripGatewayAllocatorEnv`    | Removes `MALLOC_CONF` and jemalloc `LD_PRELOAD` entries in place from a copied child environment. Never pass `process.env`. |

Node duplex calls may supply `assertCurrent` to add caller-owned liveness.

### Session Share catalog commands

| Command                                                                                | Accepts                                                     |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `openclaw.sessions.catalog.list.v1` (node)                                             | `profileRelation`, `includeOriginalPath`                    |
| `openclaw.sessions.catalog.read.v1` (node)                                             | `profileRelation`                                           |
| `session-share.catalog.list/read` (outbound Gateway, advertised in `features.methods`) | List accepts `profileRelation`, never `includeOriginalPath` |

Allow node commands on the receiver, and advertise and approve them on the source. The only source target is `{ type: "github-account", id: "123" }`, with `owned` or `involving`. Receivers use the legacy list/read pair only when the catalog pair is absent. These selectors narrow publication, not reader authority. See [Session Share](/plugins/session-share).

## Native embedding wire codecs

`openclaw/plugin-sdk/embedding-native-runtime` supplies native wire builders and vector readers for Google, Bedrock, and Voyage. It does not resolve credentials, fetch URLs, retry, or set billing rates. Validate the selected offer, enforce request and response limits, and reject unsupported input before dispatch. Stage native synchronous batch results until every vector is validated.

## Related

- [Plugin SDK overview](/plugins/sdk-overview) - registration API and subpath reference
- [Plugin runtime helpers](/plugins/sdk-runtime) - `api.runtime` and `createPluginRuntimeStore`
- [Plugin setup and config](/plugins/sdk-setup) - manifest and setup entry loading
- [Building channel plugins](/plugins/sdk-channel-plugins) - building the `ChannelPlugin` object
- [Building provider plugins](/plugins/sdk-provider-plugins) - provider registration and hooks
- [Decision models](/plugins/sdk-overview/capabilities#decision-models-contract-version-1) - `openclaw/plugin-sdk/decisions` and the typed decision provider contract
