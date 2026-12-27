---
summary: "Plugin entry helpers, and reference for SDK runtimes that plugins load on demand"
title: "Plugin entry points"
sidebarTitle: "Entry Points"
read_when:
  - You need the exact type signature of defineToolPlugin, definePluginEntry, or defineChannelPluginEntry
  - You want to understand registration mode (full, setup, or CLI metadata)
  - You are looking up entry point options
---

Every plugin exports a default entry object. The SDK provides a helper for each entry shape: `defineToolPlugin`, `definePluginEntry`, `defineChannelPluginEntry`, and `defineSetupPluginEntry`.

All plugin APIs are [experimental](/plugins/sdk-overview#api-stability), including these helpers. Pin and test the OpenClaw host versions your plugin supports.

`openclaw/plugin-sdk/plugin-entry` also exports these types:

| Types                                                                                        | For                                                                                 |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `PluginHookBeforeModelRequestEvent`, `PluginHookBeforeModelRequestResult`                    | [Model request hooks](/plugins/hooks/prompt-and-session#final-model-request-policy) |
| `PluginMetricFamilyDeclaration`, `PluginMetricLabels`, `PluginMetrics`, `PluginMetricFamily` | [Plugin metrics](/gateway/prometheus#plugin-metric-families)                        |

Gateway adapters publish to GitHub through `GatewayRequestHandlerOptions.context.githubPublicationService`. See the [GitHub publication method mapping](/plugins/sdk-migration/how-to-migrate#await-github-publication-operations).

<Tip>
  **Looking for a walkthrough?** See [Tool Plugins](/plugins/tool-plugins),
  [Channel Plugins](/plugins/sdk-channel-plugins), or
  [Provider Plugins](/plugins/sdk-provider-plugins) for step-by-step guides.
</Tip>

<a id="where-each-section-moved" />

## Entry reference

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

Qualification covers only this installation's bundled plugins, not configured external plugin paths.

The output directory must not exist, its parent must exist, and it must be outside the installed package. The result records the build, plugins, platform, architecture, archive paths, sizes, and SHA-256 digests. Keep the export until the transfer finishes.

The Crabbox plugin's lazy `cli-runtime-api` artifact installs and checks transferred archives:

| Function                                                            | Use                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createCrabboxOfflineRuntimeSetup`                                  | Takes absolute archive paths, sizes, digests, build and manifest identity, and `workerPath` as the worker archive's `packageRelativePath`. Returns a credential-free command. Run it as the runtime user on a matching platform with Node and archive extraction tools installed. |
| `createCrabboxRuntimeCacheVerification`                             | Takes the same identity without local paths. Returns a command that rejects missing or corrupt caches without installing. It does not hash every installed file.                                                                                                                  |
| `readCrabboxRuntimeInstallation`, `parseCrabboxRuntimeInstallation` | Validate the command's stdout, or a decoded result, against the expected identity. The receipt records `installed` or `existing-verified`.                                                                                                                                        |

Verify again before later use.

## Code Mode executor runtime

Use `openclaw/plugin-sdk/code-mode-executor-runtime` to implement the `quickjs` executor. Declare `quickjs` in `contracts.codeModeExecutors` and export `codeModeExecutor` from the plugin's top-level `code-mode-executor-api` artifact. OpenClaw loads it only when QuickJS is selected. If the selected executor is missing or disabled, Code Mode fails; it never uses a less isolated one.

`CodeModeExecutor.execute(input, options)` receives guest source, tool declarations, namespace descriptors, resource limits, and a host bridge. Return a completion, a failure, or a waiting result with a `CodeModeExecutorContinuation`:

- `resume` continues the run. You can call it once.
- `retainedBytes` reports a size estimate.
- `dispose` cleans up. It can be retried after a failure and does nothing after `resume`.

The controller's `__openclaw*` hook protocol is experimental. Before you evaluate `CODE_MODE_CONTROLLER_SOURCE`, register `__openclawHostTakeBridgeReply` next to `__openclawHostRequest`. To settle, stage replies on the host and call `__openclawSettleBridge()` with no arguments; the controller pulls replies until the callback returns `undefined`. Return each reply as an object with own data properties `id`, `ok`, and `json`, never through property assignment on a guest object. The older `__openclawSettleBridge(id, ok, payload)` form is not supported.

## Native MCP App adapters

A harness that owns MCP connections can implement `acquireMcpAppRuntime` alongside `loadMcpToolCatalog`. It receives the session identity, configured server names, session tool overrides, requester identity, and an `assertCurrent` guard. Return a `SessionMcpRuntimeLease` over the existing connection; do not create a second client to launch an App.

- For a cold session, call the optional `prepareSession` callback. Its envelope has `version: 1`, `purpose: "mcp-app"`, and `params` with host capabilities, credentials, environment, and session facts. Start the native session inside its `run` callback, then use the resulting connection. Do not submit a model turn. Return `undefined` only when no preparation or existing binding is available.
- Implement `assertOwnerCurrent` to recheck the exact thread and client. `callTool` accepts optional `_meta` and `assertCurrent`; run the guard immediately before the request. Metadata does not grant permission.
- Publish entrypoints, structured settings, and mention discovery in `McpToolCatalog` without adding model tools.
- `canReadLocalFiles(serverName)` is only for a transport that can read files on the Gateway host.

Codex app-server `mcpServer/resource/read` does not accept `_meta`, so native remote MCP reads cannot request metadata-selected representations.

## MCP subprocess runtime

Load `mcpStdioRuntime` with a dynamic `import()` when you open a connection, not during plugin registration:

```ts
const { mcpStdioRuntime } = await import("openclaw/plugin-sdk/agent-harness-runtime");
const { createMcpStdioClient } = await mcpStdioRuntime.load();
```

`createMcpStdioClient(params)` starts an MCP proxy subprocess for your plugin. OpenClaw handles the process and its descendants, message framing, deadlines, and shutdown.

| Parameter                                                                 | Meaning                                                                                                                                                                                      |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`, optional `args`, `env`                                         | The process. `env` is exact; the child inherits nothing else.                                                                                                                                |
| `clientInfo`, `protocolVersion`                                           | `clientInfo` has `name` and `version`. The server must return exactly the requested protocol version.                                                                                        |
| `startupTimeoutMs`, `maxPendingRequests`, `maxFrameBytes`                 | Limits. `maxFrameBytes` applies to each message, including its newline. Response IDs must be safe integers.                                                                                  |
| `errors.unavailable(message, cause?)`, `errors.protocol(message, cause?)` | Each returns an `Error`. The first covers process, lifecycle, admission, deadline, and cancellation failures. The second covers malformed frames, JSON-RPC errors, and handshake violations. |

The client exposes:

- `isAvailable()`: whether initialization completed and the connection is usable.
- `request(method, params, { timeoutMs, signal? })`: waits for startup and returns the object result. An already-aborted signal, a full pending limit, or a JSON-RPC error rejects only that call. Cancelling or timing out a request in progress closes the whole connection.
- `stop()`: rejects pending requests and waits for process cleanup. It rejects with `proxy cleanup could not be confirmed` if cleanup is uncertain. It never stops a separate service behind the proxy's socket.

Malformed frames, failed initialization, write failures, and unexpected exit also close the connection. Create a new client to reconnect. Unexpected-exit errors include up to 32 KiB of stderr.

If `stop()` had to force the process to exit, `cleanupResult` describes it: `reason: "forced-relay-exit"`, `signalRequested`, `exit`, `durationMs`, `escalationAfterMs`, and `signalError`.

### Official Claude Agent SDK runtimes

Official providers sharing Claude Agent SDK execution use the private packaged
`claude-agent-sdk-runtime` facade. The Anthropic plugin remains the implementation
owner; registration loads its descriptor-only `cli-backend-api` artifact rather than
the full provider runtime. Separately installed providers do not depend on its private workspace
package. This facade is not a third-party SDK compatibility contract. Selected
bearer credentials reach auxiliary and isolated executions through the same native
process owner, preserving their restricted arguments and ephemeral sessions.

Prepared CLI backends may opt into `executeCompact` for native one-shot compaction.
It receives the ordinary command arguments (including the compact prompt and system-prompt
file), but no reusable live session. It must join its child cleanup and reject nonzero
exits; the host still requires `manualCompaction.validateOutput` acknowledgement and
retires warm history before dispatch. Backends without it retain generic process execution.

## Workspace access

Use `openclaw/plugin-sdk/agent-workspace-runtime` to serve a workspace that lives on another host. See [workspace files on the harness host](/plugins/sdk-agent-harness/core-ownership#workspace-files-on-the-harness-host) and [memory SDK migration](/concepts/memory-provenance#memory-sdk-migration).

Access that has not started or has stopped throws `WorkspaceAccessUnavailableError` with code `WORKSPACE_ACCESS_UNAVAILABLE`. Check it with `isWorkspaceAccessUnavailableError(error)`, not by message text.

| API                                                             | Use                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AgentHarnessHostCapabilities.prepareLocalExecScratch({ cwd })` | Prepares the local workspace's `.openclaw/tmp/` and returns `TMPDIR`, `TMP`, and `TEMP` for the session's child shells. Do not apply them to a shared server process, or to remote or sandbox processes.                                                               |
| `createFileExclusive` (optional bridge operation)               | Creates a complete file only if the path does not exist. Returns `"created"` or `"exists"`. Must be an atomic exclusive create. Without it, `agents.files.set` with `expectedMissing: true` refuses; update the provider or create the file on its host and reload it. |
| `createWorkspaceBootstrapFilePolicy({ workspaceDir, config })`  | Restricts the bridge to bootstrap documents and configured `bootstrap-extra-files` patterns. Check `canList` for directory metadata, `canRead` for file bytes, and `canWrite` for the four owner-editable documents.                                                   |
| `resolveWorkspaceWorkerArgv("memory" \| "skills")`              | Worker launcher arguments; append the operation arguments. Worker-thread callers use `resolveWorkspaceWorkerUrl` and `resolveWorkspaceWorkerExecArgv`. Use the same OpenClaw version on Gateway and node.                                                              |

### Remote memory files

The optional `memoryFiles` provider keeps workspace Memory files on the host while the index, embedding providers, and sessions stay on Gateway.

- The Memory file worker supports `--files <workspace>` and receives no embedding credentials.
- `createWorkspaceMemoryFileClient` maps Gateway and host paths. Supply `request` for one JSON exchange, `subscribe` for the `--watch-files` JSON-line stream, and the binding's abort signal.
- `memoryFiles.maintenance` routes historical corpus and forget operations to the host. Without it, a remote binding fails instead of using Gateway files.
- Requester-scoped `commitContent` calls carry `assertCurrent` separately from the request. Recheck it immediately before the remote write.

### Remote Skills

Workspace-owned Skills come from the remote provider. Bundled, plugin, Library, Workshop, and user-level Skills stay on Gateway. Channel-native menus list Gateway Skills only.

| API                                      | Use                                                                                                                                                                                                                                                            |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skillResources`                         | Optional provider for Skill reads. `readInstructions` reads the selected instruction file; `readSkillFiles` supplies a bundle for worker delivery. `readWorkspaceSkillResources` reads a bounded bundle. Check each file's requested and resolved path.        |
| `installSkillDependencies`               | Installs dependencies on the host. Without host support it fails; it does not install on Gateway.                                                                                                                                                              |
| `watchSkills(request, onChange, signal)` | Reports Skill source changes until aborted. Send `change` after the initial scan and later edits, `unavailable` if watching stops, and `available` once you have caught up. Without it, Skills refresh on each call. `skills.load.watch: false` disables both. |

The paired-node file-transfer adapter does not support remote Skill install, update, or remove, or ClawHub operations.

## Agent tool execution availability

A listed tool can still refuse a call. Do not infer permission from tool presence, and do not remove refused tools from the model's tool list.

| Surface                   | Refusal                                                |
| ------------------------- | ------------------------------------------------------ |
| MCP HTTP bridge           | Guidance with `isError: true`; observers see `blocked` |
| Codex bridge              | `success: false`                                       |
| Standalone `tools.invoke` | `ok: false` with a forbidden error                     |

## Agent workspace context

`prepareAgentWorkspaceContext` from `openclaw/plugin-sdk/agent-harness-runtime` prepares bounded workspace context with the bootstrap hooks, privacy filters, and character budgets.

- `scope: "full"` separates the agent instruction snapshot, persona, remaining project context, and tool-routed memory references.
- `scope: "instructions-only"` selects the workspace's root `AGENTS.md` without persona or memory guidance. When the agent sets [`sharedAgentsDir`](/gateway/config-agents/workspace-and-bootstrap), it also returns the shared `AGENTS.md`. That file has `sharedAgents: true`, and the workspace `AGENTS.md` wins where the two conflict.
- Optional `projectPath` maps file paths after budgeting. It does not transfer or mount files.

`buildAgentWorkspaceInstructionSnapshot(contextFiles, workspaceDir)` renders the root instruction document, and the shared `AGENTS.md` if present, from already-bounded context. An empty string is a successful capture; keep preparation failures distinguishable and retryable.

Agents API does not support per-turn developer instructions, persona refresh, or turn-scoped memory guidance.

## Subagent progress references

`formatSubagentProgressReference(id)` from `openclaw/plugin-sdk/agent-harness-runtime` returns a display-only four-character UUID suffix, or `undefined`. References can collide. Never use them for routing, authorization, deduplication, or lifecycle keys. Pass the actual worker or thread ID.

## Subagent depth policy

`resolveSubagentCapabilities({ depth, maxSpawnDepth })` from `openclaw/plugin-sdk/agent-harness-runtime` returns the normalized depth, role (`main`, `orchestrator`, or `leaf`), and control scope (`children` or `none`). Pass the session's spawn depth and the current `agents.defaults.subagents.maxSpawnDepth`, or omit it for the default.

## Tool failure diagnostics

`readToolOperatorHint(error)` from `openclaw/plugin-sdk/agent-harness-runtime` reads optional operator advice from a tool failure, or returns `undefined`. Write it only to the operator log, never to model responses, tool-result callbacks, or transcripts, and keep the original error message.

## ACP harness turns

Pass optional `currentInboundContext` to `resolveAgentHarnessBeforePromptBuildResult` from `openclaw/plugin-sdk/agent-harness-runtime` to combine the prompt with its inbound context before prompt hooks run. Label ordinary chat text so a leading file path cannot become a native slash command.

| Result field                  | Contains                                                                                        |
| ----------------------------- | ----------------------------------------------------------------------------------------------- |
| `developerInstructions`       | Policy plus plugin system context                                                               |
| `threadDeveloperInstructions` | Policy without that context, when context is present. Includes hook `systemPrompt` replacements |
| `turnDeveloperInstructions`   | The wrapped context, when present                                                               |

Host `requestApproval` returns an ID. Call `waitForApproval` with it, then recheck the turn's signal and authority before you allow the native operation. Use the plugin approval timeout, not the agent-run timeout. Put complete action evidence in optional `reviewEvidence`; Control UI reviewers read it, and it never appears in events, lists, history, channels, or push notifications. Optional `detail` is limited to 16,384 characters.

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

Synchronous SQLite helpers stay available through 2026-12-31; see the [compatibility timeline](/plugins/sdk-migration/removal-timeline), [session and command preparation](/plugins/sdk-migration#session-and-command-preparation), and [transcript migration](/plugins/sdk-migration/how-to-migrate#await-locked-transcript-preparation).

`listSessionEntriesByKeyAsync` takes one `keySelection`:

- `{ kind: "exact", keys }` matches persisted keys by equality.
- `{ kind: "segment", segment }` matches a complete colon-delimited segment after
  the first colon, ignoring case.
- `{ kind: "agent-rest", rests }` matches exact strings after the agent prefix
  across the store's agent namespaces.
- `{ kind: "agent-namespace", namespace }` matches an agent-key prefix followed
  by a colon across the store's agent namespaces.

`withSessionEntriesAsync` takes `stores: [{ agentId, storePath, sessionKeys }]` and runs a synchronous callback over the selected entries. Optional `involvingProfileId` matches owners or direct participants. Optional `profileRelation` takes a numeric GitHub account target and `owned` or `involving` (which adds recorded mentions). An entry must match both when you set both. Apply your own policy inside the callback and serialize there; a returned Promise is rejected.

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

Call these inside a plugin call (a tool, hook, command, service, or `api.lifecycle.runInBackgroundContext` work). If the plugin is disabled, replaced, or unloaded, they throw `PluginInstanceUnavailableError` and change nothing.

Refusals throw `SkillAuthoringError` with a message that says what to change and a `code`: `invalid_path`, `path_escape`, `too_large`, `invalid_frontmatter`, `unsafe_content`, or `no_skills_root`.

## Stateful CLI commands

`runWithLocalStateOwner` from `openclaw/plugin-sdk/cli-state-owner` sends a command to the running local Gateway, or runs it offline when no Gateway is running. If a Gateway change has an uncertain result, it is not repeated locally.

| Option                         | Use                                                                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `method`, `params`, `target`   | Gateway method, serializable params, and diagnostic target.                                                                      |
| `runLocal`                     | Offline work. Open databases and make changes only here. Close plugin-owned stores before it returns.                            |
| `databaseEngine: "configured"` | Use the configured database engines. Commands routed to a running Gateway do not need PostgreSQL credentials in the CLI process. |
| `onForeignOwner: "refuse"`     | For commands that require an offline Gateway.                                                                                    |
| `scopes`                       | Authorization scopes. Defaults to `operator.admin`.                                                                              |

If an operation needs several requests and has started on the Gateway, do not switch to `runLocal` when a later request fails.

In a Gateway handler, use `captureLocalStateMutationGuard` from `openclaw/plugin-sdk/gateway-runtime` and pass its assertion to your writer. For channel sends, use `runWithLocalStateMutationOwner`. `isImplicitLocalGatewayTargetFromCli` tells you whether the command targets the local Gateway by default. Use versioned RPC names, because an updated Gateway does not mean an updated plugin.

## Prepared Decision HTTP runtime

`openclaw/plugin-sdk/decisions-http-runtime` runs JSON Decision protocols for a provider. Import it lazily. `evaluateDecisionHttp(context, route)` takes the prepared V2 context; `executeDecisionHttp(execution)` takes the same facts explicitly.

The route supplies the base URL, relative endpoint path, serialized body (omit it for a GET), and a decoder. Optional fields: `authHeaders` replaces the default `Authorization: Bearer` header, `statusReason` maps a provider status, and `maxResponseBytes` changes the 1 MiB read bound.

It makes one request, follows no redirects, and never discovers credentials or retries.

| Status        | Classified as                  |
| ------------- | ------------------------------ |
| 401, 403      | Authentication                 |
| 429           | Rate-limited, with Retry-After |
| 400, 413, 422 | Unsupported input              |
| Other         | Transport                      |

A decoder that throws returns an invalid response. Your provider handles eligibility, retention controls, retries, and validation of decoded results.

## OpenAI-compatible Decisions runtime

`openclaw/plugin-sdk/decisions-openai-runtime` supplies the Decisions codec for OpenAI-compatible endpoints. Import it only from a lazy decision runtime.

- `evaluateOpenAICompatibleDecision(batch, context, route)` takes a prepared V2 context and a `{ provider, baseUrl, modelId? }` route. `baseUrl` is the API prefix before `/decisions`; `modelId` changes only the model name sent to the endpoint. Check that the endpoint supports Decisions first.
- `supportsOpenAIDecisionBatch(batch, reasoning)` checks whether a batch fits the protocol. Malformed contracts throw; valid but unsupported requests return `false`.

Results keep Boolean, choice, and score distributions, token usage, and per-question refusals. Use `ModelInferenceCapabilitiesSchema` from the `decisions` subpath to declare catalog capabilities.

## Resource profile

`openclaw/plugin-sdk/resource-profile` exports `getResourceProfile`, `onResourceProfileChange`, and the `ResourceProfile` type. See [Resource profile](/plugins/sdk-runtime#resource-profile).

## Runtime request headers

`openclaw/plugin-sdk/provider-request-headers` exports the `ModelRequestHeaders` type and `omitNullRequestHeaders`. Runtime headers can contain `null` deletion markers. Preserve them through merges and OpenAI SDK calls, and use the helper after the final merge when an HTTP client needs a string-only map.

### Node workspace process environment

A node-host workspace lease may expose `processEnvironment`. Call `prepare` after generic environment sanitization, `assertCurrent` immediately before you start a process, and `redactOutput` for diagnostics. Saved copies expire with the lease.

From `process-runtime`:

| Export                        | Use                                                                                                                         |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `AGENT_GIT_CONFIG_PARAMETERS` | Git maintenance defaults for agents. Append after inherited Git configuration.                                              |
| `createBoundedLineFramer`     | Bounded LF-delimited byte streams. Keeps incomplete lines and leaves CR handling to the caller.                             |
| `stripGatewayAllocatorEnv`    | Removes `MALLOC_CONF` and jemalloc `LD_PRELOAD` entries in place from a copied child environment. Never pass `process.env`. |

### Session Share catalog commands

| Command                                                                                | Accepts                                                     |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `openclaw.sessions.catalog.list.v1` (node)                                             | `profileRelation`, `includeOriginalPath`                    |
| `openclaw.sessions.catalog.read.v1` (node)                                             | `profileRelation`                                           |
| `session-share.catalog.list/read` (outbound Gateway, advertised in `features.methods`) | List accepts `profileRelation`, never `includeOriginalPath` |

Allow the node commands on the receiver, and advertise and approve them on the source. The only source target is `{ type: "github-account", id: "123" }`, with `owned` or `involving`. See [Session Share](/plugins/session-share).

## Native embedding wire codecs

`openclaw/plugin-sdk/embedding-native-runtime` builds requests and reads vectors for Google, Bedrock, and Voyage embeddings. It does not resolve credentials, fetch URLs, retry, or set billing rates. Enforce request and response limits, reject unsupported input before you send, and store batch results only after every vector is validated.

## Related

- [Plugin SDK overview](/plugins/sdk-overview) - registration API and subpath reference
- [Plugin runtime helpers](/plugins/sdk-runtime) - `api.runtime` and `createPluginRuntimeStore`
- [Plugin setup and config](/plugins/sdk-setup) - manifest and setup entry loading
- [Building channel plugins](/plugins/sdk-channel-plugins) - building the `ChannelPlugin` object
- [Building provider plugins](/plugins/sdk-provider-plugins) - provider registration and hooks
- [Decision models](/plugins/sdk-overview/capabilities#decision-models-contract-version-1) - `openclaw/plugin-sdk/decisions` and the typed decision provider contract
