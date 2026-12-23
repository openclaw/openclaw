---
summary: "api.runtime -- the injected runtime helpers available to plugins"
title: "Plugin runtime helpers"
sidebarTitle: "Runtime helpers"
read_when:
  - You need to call core helpers from a plugin (TTS, STT, image gen, web search, Gateway, subagent, nodes)
  - You want to understand what api.runtime exposes
  - You are accessing config, agent, or media helpers from plugin code
  - You are implementing model-picker persistence in a channel plugin
---

`api.runtime` is available during `"full"`, `"discovery"`, `"tool-discovery"`, and `"setup-runtime"` registration. During `"cli-metadata"` and `"setup-only"` registration, accessing a capability throws an error naming the plugin and mode. Defer runtime access out of `register()` or, for root CLI commands, declare `cliCommands` in the plugin manifest. Use runtime helpers instead of importing host internals.

For step-by-step guides, see [Channel plugins](/plugins/sdk-channel-plugins) and [Provider plugins](/plugins/sdk-provider-plugins).

```typescript
register(api) {
  const runtime = api.runtime;
}
```

`api.runtime.version` is the OpenClaw product version, the same value the CLI reports.

`api.runtime.capabilities` is an optional, read-only list of host capability IDs (absent on older hosts and during metadata-only registration). Check for a documented ID before relying on the behavior; an absent ID means unsupported, whatever the product version.

| Capability ID                         | Guarantee                                                                                                                                                                                                                 |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requester-model-catalog-v1`          | The [requester-admitted model catalog](/plugins/sdk-runtime/models#requester-admitted-model-catalog) is available.                                                                                                        |
| `sender-restricted-hidden-helpers-v1` | Sender-restricted requesters can start only hidden helpers of the same agent, with the same restricted tools and session root, so channels can offer them helper tools. Also in Gateway `hello-ok.features.capabilities`. |

<a id="what-each-page-covers" />
<a id="where-each-section-moved" />
<a id="config-loading-and-writes" />
<a id="reusable-runtime-utilities" />
<a id="stage-timing-diagnostics" />
<a id="plugin-command-runtime-helpers" />
<a id="gateway-service-events" />
<a id="api-runtime-agent" />
<a id="api-runtime-agent-defaults" />
<a id="api-runtime-llm" />
<a id="api-runtime-gateway" />
<a id="api-runtime-hooks" />
<a id="api-runtime-subagent" />
<a id="api-runtime-sandbox" />
<a id="api-runtime-nodes" />
<a id="api-runtime-tts" />
<a id="api-runtime-mediaunderstanding" />
<a id="api-runtime-imagegeneration" />
<a id="api-runtime-videogeneration" />
<a id="api-runtime-musicgeneration" />
<a id="api-runtime-websearch" />
<a id="api-runtime-media" />
<a id="api-runtime-config" />
<a id="api-runtime-system" />
<a id="api-runtime-events" />
<a id="api-runtime-logging" />
<a id="api-runtime-modelconfig" />
<a id="api-runtime-modelauth" />
<a id="api-runtime-state" />
<a id="api-runtime-channel" />

## Runtime namespaces

| Page                                                        | Namespaces                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Agent and sessions](/plugins/sdk-runtime/agent)            | [`api.runtime.agent`](/plugins/sdk-runtime/agent#api-runtime-agent), [`api.runtime.agent.defaults`](/plugins/sdk-runtime/agent#api-runtime-agent-defaults), [`api.runtime.sandbox`](/plugins/sdk-runtime/agent#api-runtime-sandbox)                                                                                                                                                                                                                                                                                                                                                         |
| [Model helpers](/plugins/sdk-runtime/models)                | [`api.runtime.llm`](/plugins/sdk-runtime/models#api-runtime-llm), [`api.runtime.modelConfig`](/plugins/sdk-runtime/models#api-runtime-modelconfig), [`api.runtime.modelAuth`](/plugins/sdk-runtime/models#api-runtime-modelauth)                                                                                                                                                                                                                                                                                                                                                            |
| [Gateway and nodes](/plugins/sdk-runtime/gateway-and-nodes) | [`api.runtime.gateway`](/plugins/sdk-runtime/gateway-and-nodes#api-runtime-gateway), [`api.runtime.nodes`](/plugins/sdk-runtime/gateway-and-nodes#api-runtime-nodes)                                                                                                                                                                                                                                                                                                                                                                                                                        |
| [Background work](/plugins/sdk-runtime/background-work)     | [`api.runtime.hooks`](/plugins/sdk-runtime/background-work#api-runtime-hooks), [`api.runtime.subagent`](/plugins/sdk-runtime/background-work#api-runtime-subagent)                                                                                                                                                                                                                                                                                                                                                                                                                          |
| [Media helpers](/plugins/sdk-runtime/media)                 | [`api.runtime.tts`](/plugins/sdk-runtime/media#api-runtime-tts), [`api.runtime.mediaUnderstanding`](/plugins/sdk-runtime/media#api-runtime-mediaunderstanding), [`api.runtime.imageGeneration`](/plugins/sdk-runtime/media#api-runtime-imagegeneration), [`api.runtime.videoGeneration`](/plugins/sdk-runtime/media#api-runtime-videogeneration), [`api.runtime.musicGeneration`](/plugins/sdk-runtime/media#api-runtime-musicgeneration), [`api.runtime.webSearch`](/plugins/sdk-runtime/media#api-runtime-websearch), [`api.runtime.media`](/plugins/sdk-runtime/media#api-runtime-media) |
| [State and system](/plugins/sdk-runtime/state-and-system)   | [`api.runtime.config`](/plugins/sdk-runtime/state-and-system#api-runtime-config), [`api.runtime.system`](/plugins/sdk-runtime/state-and-system#api-runtime-system), [`api.runtime.events`](/plugins/sdk-runtime/state-and-system#api-runtime-events), [`api.runtime.logging`](/plugins/sdk-runtime/state-and-system#api-runtime-logging), [`api.runtime.state`](/plugins/sdk-runtime/state-and-system#api-runtime-state)                                                                                                                                                                    |
| [Channel helpers](/plugins/sdk-runtime/channel)             | [`api.runtime.channel`](/plugins/sdk-runtime/channel#api-runtime-channel)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| This page                                                   | [`api.runtime.skills`](#skill-usage), [`api.runtime.decisions`](#decision-model-runtime)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Other topics:

- [Config loading and writes](/plugins/sdk-runtime/config-and-utilities#config-loading-and-writes)
- [Reusable runtime utilities](/plugins/sdk-runtime/config-and-utilities#reusable-runtime-utilities)
- [Stage timing diagnostics](/plugins/sdk-runtime/config-and-utilities#stage-timing-diagnostics)
- [Plugin command runtime helpers](/plugins/sdk-runtime/agent#plugin-command-runtime-helpers)
- [Gateway service events](/plugins/sdk-runtime/gateway-and-nodes#gateway-service-events)

## Resource profile

`openclaw/plugin-sdk/resource-profile` exposes the host's read-only resource policy as `ResourceProfile` (`"standard" | "lean"`):

```typescript
import { getResourceProfile, onResourceProfileChange } from "openclaw/plugin-sdk/resource-profile";

const profile = getResourceProfile();
const unsubscribe = onResourceProfileChange((nextProfile) => {
  applyResourcePolicy(nextProfile);
});
api.lifecycle.onDispose(unsubscribe);
```

Changing `gateway.resources.profile` needs a Gateway restart. Under `lean`, defer optional startup and release idle resources. Keep watches, accepted operations and durable maintenance.

## Settled agent lifecycle events

Subscribe through `api.agent.events.registerAgentEventSubscription` with `streams: ["lifecycle"]` and `phases: ["end", "error"]`. Each attempt emits `agent_end`. `data.executionSettled === true` marks the final outcome across fallbacks. Delivery can still fail.

From `openclaw/plugin-sdk/agent-lifecycle`, `isAgentLifecycleYieldedWaiting(data)` identifies a parent still waiting, and `resolveAgentRunLifecycleTerminalFacts({ phase, data })` classifies success, failure, cancellation, and timeout. Match the session and run identity before updating plugin state.

## Exec approval waits

When a Gateway-host exec waits for approval, the `lifecycle` stream publishes `phase: "waiting-approval"` with `approvalId`, `toolCallId`, `command`, and `host`, then `phase: "approval-resolved"` with `approvalId` and `toolCallId`. With `payload: "metadata"`, strings longer than 256 characters are dropped. Narration-mode subscribers receive no `command`.

## Reply session initialization conflicts

Detect exhausted conflicts with `isReplySessionInitConflictError(error)` from `openclaw/plugin-sdk/reply-runtime`. Before completing the inbound event, record suppression or send a busy notice. If delivery fails, keep the inbound event retryable.

## Module loading and host identity

Declare plugin entries in `package.json` under `openclaw.extensions`, import documented `openclaw/plugin-sdk/*` subpaths, and declare `openclaw` as a peer dependency. Do not bundle a second SDK copy. Loading never installs dependencies. Replacing bundled modules in [standalone builds](/install/standalone) requires a restart.

Use `api.logger` for logs, `createStreamFn`/`wrapStreamFn` or your own fetch wrapper for transport, and `onDiagnosticEvent` from `openclaw/plugin-sdk/diagnostic-runtime` for observability. Do not patch process-wide `console`, `fetch`, process methods, or prototypes.

## Session forks

`forkSession` and `runForkedTurn` run a prompt against a hidden copy of a conversation. They reuse the system prompt, tools, thinking setting and history, so providers can often reuse the prompt cache.

- Every session tool stays listed, but the fork runs only the client tools it was given. Other calls return a result such as `exec is not available in this background run.`
- A tool-free fork whose request carries a provider-hosted tool fails before sending, except on OpenAI Responses, Chat Completions, and Anthropic Messages.
- The model is locked: no fallbacks and no transient retries. The one exception is described under [forked turns](#forked-turns-with-plugin-tools).
- It stops on your signal or timeout, a Gateway restart, or a reset, replacement, or deletion of the source session. It never writes the source transcript, appears in the Control UI, or delivers a reply.

Require conversation access through reviewed `contracts.conversationAccess: ["read"]` or `plugins.entries.<id>.hooks.allowConversationAccess` (default only for bundled plugins). Require caller `sessions.get` access. Check tool policy as the anchored requester, taking owner status from the caller.

A session on a CLI backend's subscription login (for example `claude-cli`) forks through that CLI when supported. Otherwise it runs in a fresh CLI session on the same account without prompt-cache reuse, subject to the [history account boundary](/gateway/cli-backends#history-account-boundaries) and [CLI image limits](/gateway/cli-backends#images). A fork that grants plugin tools or sets `maxTokens` uses the direct provider route.

### Tool-free forks

`api.runtime.subagent.forkSession({ sessionKey, message, signal?, timeoutMs? })` asks a question against a session's conversation and returns `{ text, usage? }` (`inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `totalTokens`, `costUsd`). The timeout defaults to 30 seconds. On the Codex harness it needs the native hook relay, or it fails closed. Forks share the `agents.defaults.subagents.maxConcurrent` cap with `subagent.complete`.

### Forked turns with plugin tools

`api.runtime.subagent.runForkedTurn(...)` runs background work with tools against a session. Without `through`, it reads the session's current context. With `through`, it reads up to that entry and stays anchored even if later messages arrive. In an `agent_end` hook, `ctx.sessionKey` and `ctx.completedTurn` name the finished turn.

```typescript
const result = await api.runtime.subagent.runForkedTurn({
  sessionKey,
  through: { sessionId, entryId }, // optional; the current context when omitted
  prompt: "Review this conversation and record one reusable note.",
  tools: ["my_plugin_note", "read"], // this plugin's tools, plus read, ls or exec
  runId: `my-plugin-review:${reviewId}`, // optional; unique per run
  timeoutMs: 120_000, // optional; defaults to 120 seconds, no upper bound
  maxTokens: 4_096, // optional; defaults to the session's output limit
  signal, // optional cancellation
  onSettled: async (outcome) => {
    // A graceful Gateway restart waits for this callback.
    if (!outcome.ok && outcome.cancelled) return "cancelled";
    return outcome.ok ? outcome.text : "failed";
  },
});
if (result.status === "refused") {
  // The session's tool policy does not allow every requested tool; nothing ran.
}
```

- `tools` accepts tools the plugin uniquely registered, plus `read`, `ls`, and `exec` (as `subagent.run({ toolsAlsoAllow })`). Pass `[]` for a tool-free fork. `contracts.tools` can claim a core id only when the catalog marks it plugin-built, such as `browser` or `skill_workshop`.
- The session's tool policy still applies: a denied tool returns `{ status: "refused", reason: "tool_policy" }` before any model call. `read`, `ls`, and `exec` are never added to that policy; the session must already allow them.
- `exec` also requires the `operator.admin` scope at fork start. Forks never ask for approval; commands that need approval are denied.
- From a Gateway method that declares [`sessionAccess`](/plugins/sdk-runtime/gateway-and-nodes#session-resource-methods), `operator.sessions.write` is enough and `sessionKey` must name that session. Otherwise the caller needs permission to run the agent.
- `through.sessionId` must be the current session id. `outcome.source` reports the `sessionId` and `lifecycleRevision` the fork read.
- The fork uses the anchored turn's model; another `provider`/`model` follows the subagent override policy. Forks of one plugin run one at a time on the `plugin:<id>` lane.
- When the chat's model runs only in a plugin agent runtime (for example an ACP agent's own models) and no `provider`/`model` was passed, `runForkedTurn` runs on the agent's default model instead. If there is no default model, or it also runs only in a plugin agent runtime, the call rejects before any model call with an error naming both models.
- A model that is unusable or not allowed makes the call reject before any model call; `onSettled` does not run. Failures during the run, including provider errors, reach `onSettled`.
- `onSettled` receives `{ runId, source?, model, fallback?, ok: true, text? }` or `{ runId, source?, model, fallback?, ok: false, error, cancelled }`. `model` is the `{ provider, model }` the fork ran on; `fallback` is `"runtime-only-chat-model"` when it ran on the agent's default model for that reason; its return value becomes `value` in `{ status: "settled", runId, value }`. If the plugin unloads first, the call rejects and `onSettled` does not run. A plugin reload waits for in-flight forks.
- Tools inside the fork see `toolContext.backgroundRun` (`{ sourceSessionKey, ownerPluginId }`).

## Skill usage

`api.runtime.skills` reads core's per-skill use counters, keyed by `SKILL.md` path, and lets a plugin tool report a read core cannot see.

```ts
const { tracked, usage } = await api.runtime.skills.readUsage({
  skillFiles: ["/home/me/.openclaw/workspace/skills/deploy/SKILL.md"],
});
const deploy = usage.get("/home/me/.openclaw/workspace/skills/deploy/SKILL.md");
// deploy?.useCount, deploy?.lastUsedAtMs
```

- A file without recorded use has no entry.
- `tracked` is `false` when this process does not persist skill use (for example, outside the Gateway); treat a missing entry as unknown.
- `recordUsed({ skillFile, skillName, skillSource? })` records one read of an absolute `SKILL.md` path from inside a tool's `execute`. It returns `false` outside a live tool execution and throws for a relative or non-`SKILL.md` path.

## Storing runtime references

Use `createPluginRuntimeStore` to keep the runtime reference for use outside `register`:

<Steps>
  <Step title="Create the store">
    ```typescript
    import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
    import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";

    const store = createPluginRuntimeStore<PluginRuntime>({
      pluginId: "my-plugin",
      errorMessage: "my-plugin runtime not initialized",
    });
    ```

  </Step>
  <Step title="Wire into the entry point">
    ```typescript
    import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";

    // `myPlugin` is your own `ChannelPlugin` object and `store` is the store
    // created in the previous step; neither is an SDK export.
    export default defineChannelPluginEntry({
      id: "my-plugin",
      name: "My Plugin",
      description: "Example",
      plugin: myPlugin,
      setRuntime: store.setRuntime,
    });
    ```

  </Step>
  <Step title="Access from other files">
    ```typescript
    export function getRuntime() {
      return store.getRuntime(); // throws if not initialized
    }

    export function tryGetRuntime() {
      return store.tryGetRuntime(); // returns null if not initialized
    }
    ```

  </Step>
</Steps>

Use `pluginId` unless you need multiple slots per plugin (`key`).

The deprecated opaque-requester and synchronous GitHub publication methods are replaced by [V2 methods](/plugins/sdk-migration/how-to-migrate#await-github-publication-operations).

## Plugin lifecycle and cleanup

Native plugins run unsandboxed in the Gateway. `plugins.allow` permits loading without verifying provenance.

| Field                                         | Purpose                                                                                                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `api.lifecycle.signal`                        | Aborts when disposal starts cleanup.                                                                                                                         |
| `api.lifecycle.onDispose(cleanup)`            | Register a sync or async cleanup; returns an unregister function. Callbacks run once, in reverse order, within a shared budget. Failures do not stop others. |
| `api.lifecycle.runInBackgroundContext(run)`   | See [Instance-bound background context](#instance-bound-background-context).                                                                                 |
| `api.lifecycle.registerRuntimeLifecycle(...)` | Register cleanup for plugin-owned host state.                                                                                                                |

Feature-detect these optional fields. OpenClaw removes `onDiagnosticEvent` and `onInternalDiagnosticEvent` subscriptions automatically.

In `onDispose` or service `stop()`, release your timers, listeners, sockets, watchers and child processes, and set their handles to `undefined`.

Gateway stops and restarts preserve plugin session state and call cleanup hooks with `restart`. Disabling or removing a plugin deletes its state.

### Reload-safe plugins

By default, `openclaw plugins reload` waits for turns using the plugin. Long turns can trigger timeout and rollback. Set `reload.turnHandover` in `openclaw.plugin.json` to pause each turn at its next model step and resume on the new version.

```json
{
  "id": "my-plugin",
  "reload": { "turnHandover": true },
  "configSchema": { "type": "object" }
}
```

Declare it for new plugins and any plugin that meets these rules:

- **No in-memory state that a later call in the same turn depends on.** Keep cross-call state in `api.runtime.state` or the plugin's own database.
- **Disposal releases everything the plugin started.** Register cleanup with `api.lifecycle.onDispose` and wait for your own workers and timers there.
- **A context engine keeps turn state durable.** The new version's engine finishes the turn: it receives `commitTurn` for the whole turn and runs maintenance once.

A long tool call still delays handover, and a turn hands over only when every replaced plugin it uses declares the field. If the new version drops the turn's context engine, the turn ends with an error. Reload status names the plugins that kept a turn waiting.

If a reload times out, the old version keeps running. If the new version fails to register, OpenClaw restores the previous code and config. A plugin cannot reload itself from one of its own calls. Cleanup hooks receive `reason: "restart"`.

To let old and new versions run side by side during a reload, declare [`generationOverlap: true`](/plugins/manifest#generation-overlap) in both. Each version must own its registrations, services, state and cleanup. Avoid shared module globals and exclusive ports.

If versions share a resource, omit `generationOverlap` and register `retireBuild({ packageVersion })` through `api.lifecycle.registerRuntimeLifecycle`. The new version uses it to close the previous version's resources. It does not run for same-version reloads. After a timeout, retry when cleanup finishes. Restart the Gateway if cleanup fails or the host or the new version lacks support.

### Plugin value boundary

The host receives hook and tool results, stream events and SessionManager append payloads by reference. Never mutate them afterward, including nested objects and byte buffers. Tool arguments, results and transcript text can expose secrets.

- `before_tool_call` inputs and approval parameters are detached snapshots.
- `before_prompt_build` and `agent_turn_prepare` receive frozen transcript payloads. Return contribution fields instead; see the [prompt-hook migration](/plugins/sdk-migration#prompt-hook-history-is-read-only).
- Post-turn hooks and deferred deliveries are refused once the instance is replaced or retired.

### Handle native client errors

Before connecting long-lived error emitters such as `pg.Client` and `pg.Pool`, attach an `error` listener. Query `try`/`catch` misses idle errors, which can terminate the Gateway.

Log without throwing, disable affected tools and replace the client. Services can call `ctx.serviceHealth?.reportFailure(error)` and [`clearFailure()` after recovery](/plugins/sdk-runtime/gateway-and-nodes#gateway-service-events). Release clients in `api.lifecycle.onDispose(...)` or `stop()`.

### Instance-bound background context

`api.lifecycle.runInBackgroundContext<T>(run: () => T): T` runs immediately under the plugin instance, detached from the turn. Use it to set up timers, watchers and listeners, and inside each callback. Return async work so OpenClaw can wait for it. New calls fail once the instance is closing, unless `generationOverlap: true` applies.

### Background session notices

A plugin that finishes background work can post a notice into the session that started it:

```ts
const generation = await api.runtime.system.captureSessionGeneration({ agentId, sessionKey });
// ... background work ...
const result = await api.runtime.system.postSessionNotice({
  generation,
  notice: { type: "job-done", text: "Report ready.", data: { jobId }, presentation },
  idempotencyKey: `my-plugin:${jobId}`,
  systemEvent: "The report job finished; the file is in reports/.",
  deliver: {},
});
```

- `captureSessionGeneration` returns plain data `{ agentId, storePath, sessionKey, sessionId, lifecycleRevision }`, or `undefined` when the session has no active conversation.
- If the session was reset or replaced since capture, the result is `{ status: "skipped", reason: "session-changed" }`.
- Otherwise the host appends a transcript-only row marked `{ kind: "plugin-notice", pluginId, type, data }` that the model never sees. `systemEvent` is optional context for the next turn. Exception: [scheduler `system-notice` rows](/automation/cron-jobs/delivery#scheduler-notices-in-model-context).
- `deliver` also sends the text and `presentation` to the session's channel; `deliver.skipChannels` excludes channels.
- The result is `{ status: "posted", delivered }` or `{ status: "failed", stage: "delivery" | "transcript", error }`. A failed send writes no row; retry with the same `idempotencyKey`.
- The call throws if the plugin unloads. A send queued across a Gateway restart goes out only if the plugin is still enabled.

`await api.runtime.agent.session.createSessionEntryListReader({ agentId, storePath, env? })` returns a function that reads `{ entries, assertCurrent }` from a session store. Entries are immutable. `assertCurrent` checks the source, not access.

### Memory runtime replacement

Memory runtimes can expose `prepareReload({ retireRuntime, retiringEmbeddingProviders })` returning `drain()` (optionally `{ errors }`) and `resume()`. Do not create managers or fill caches from the retiring embedding adapters. Without this hook OpenClaw calls `closeAllMemorySearchManagers` if available.

## Storage helpers

| Helper                                                                                                               | Subpath                          | Use                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `withSqliteReadOnlyInspection(path, inspect)`                                                                        | `sqlite-runtime`                 | Doctor migrations: synchronous read-only snapshot. Do not retain or close the connection.                             |
| `isSqliteSnapshotCapacityError(error)`                                                                               | `sqlite-runtime`                 | Detect snapshot storage running out of space. Does not indicate corruption.                                           |
| `readSqliteDatabaseWriteTokenForPath(path)`                                                                          | `sqlite-runtime`                 | Reuse cached rows only when the token is defined and unchanged across the read. Does not see other processes' writes. |
| `readSqliteDatabaseScopedWriteTokenForPath(path, scope)`                                                             | `sqlite-runtime`                 | Same, ignoring writes to other scopes.                                                                                |
| `retireSqliteDatabaseAdmissionForPath(path)`                                                                         | `sqlite-runtime`                 | Call before deleting a private database file you created, after its connections close, so its disk space is freed.    |
| `openSqliteWorkerStore({ ..., isolation: "external" })`                                                              | `sqlite-runtime`                 | Open external databases such as Messages `chat.db` on a separate worker pool.                                         |
| `setSqliteBusyTimeout`                                                                                               | `sqlite-worker-runtime`          | Set lock-wait policy instead of raw timeout PRAGMAs.                                                                  |
| `bindSqliteWorkerDatabase(db, backend)`                                                                              | `sqlite-worker-runtime`          | Bind a connection-bound backend; it never closes the borrowed database.                                               |
| `withSqliteDatabaseWriteScope(db, scopes, write)`                                                                    | `sqlite-worker-runtime`          | Wrap synchronous DML and name affected scopes; `[]` marks derived writes.                                             |
| `readSqliteDatabaseScopedWriteToken`, `readSqliteDatabasePendingScopedWriteToken`, `readSqliteDatabaseWriteRevision` | `sqlite-worker-runtime`          | Read scope tokens and the write revision inside a worker.                                                             |
| `getDatabaseEngineInput(family)`                                                                                     | `database-engine-runtime`        | Built-in stores read their boot-selected engine; see [PostgreSQL operator guide](/gateway/postgresql).                |
| `resolveDatabaseEngineInput(config)`                                                                                 | `database-engine-runtime`        | External stores follow `database.engine`.                                                                             |
| `openEngineStore`                                                                                                    | `database-engine-worker-runtime` | Open PostgreSQL connections.                                                                                          |

Unscoped writes and schema changes invalidate all write tokens. Tokens grant no permission.

The deprecated `withOpenClawAgentDatabaseRuntime` and `withOpenClawAgentDatabaseAsync` work through 2026-12-31 and are removed in the first January 2027 stable release; see the [SQLite migration guide](/plugins/sdk-migration/sqlite-async#debug-proxy-capture-and-raw-sqlite).

`openclaw database port` and the built-in backup and restore cover only the families in the [PostgreSQL support matrix](/gateway/postgresql#support-matrix); private PostgreSQL stores need their own. See [Database engine adapters](/plugins/sdk-overview/infrastructure#database-engine-adapters-experimental). A worker you create yourself, such as with `createCpuTrackedWorker`, opens its own connection pool.

<a id="browser-meeting-transport-builders" />
<a id="browser-meeting-configuration" />
<a id="browser-meeting-status-ownership" />

## Browser meeting plugins

| Export                                               | Use                                                                                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `MeetingPlatformAdapter.defineBrowserMeetingPlugin`  | Define a browser-only meeting plugin.                                                                                                 |
| `MeetingSessionRuntime`                              | Extend for dial-in support; delegate `releaseBrowserTab` to the protected `releaseTrackedBrowserTab`.                                 |
| `MeetingPlatformAdapter.createBrowserAdapterOptions` | Build `browser` and `parsing` options from page scripts, permission origins, display names, manual-action prefixes, and retry policy. |
| `MeetingPlatformAdapter.createPageScripts`           | Assemble status, transcript, audio capture, and leave scripts.                                                                        |
| `createStatusPreludeSource`                          | `lifecycleSource` and `manualActionSource` accept strings or callbacks that receive shared fragments.                                 |
| `MeetingPlatformAdapter.createStatusCallSource`      | Optional `liveOwnershipSource` boolean expression; when false, routing stops and output is reported as unrouted and retryable.        |

All come from `openclaw/plugin-sdk/meeting-runtime`. Supply the platform's leave operation and operator messages.

### Browser meeting participation

For the optional participation methods on `MeetingSessionRuntime`, supply `participation` options with an SQLite plugin keyed store, capabilities, action validation, and a provider executor. Read source identity through `observeParticipationSource`, never from model arguments; `inspectParticipationSource` returns a snapshot and a live guard. Types: `MeetingBrowserParticipationAdapter`, `MeetingParticipationRequest`, `MeetingParticipationSource`, and `MeetingParticipationAttempt`.

- Each session keeps at most 1,024 live sources for two minutes.
- Transcript rows carry a `provenance` envelope in `metadata.meetingObservationProvenance` with `self`, `other`, or `unknown` attribution. Speaker labels are not identities.
- Browser adapters dispatch through `runMeetingParticipationWithBrowser`. A preparation script may open controls but must not act. The final script checks the page session and URL, then performs its effect before its first await. Set `correctable: true` only when a rejection proves no effect occurred.
- Cancellation after dispatch is reported as `uncertain`; do not retry it with a new request ID.

<a id="worker-provider-allocation-authority" />

## Worker providers

See [worker providers](/plugins/sdk-overview/capabilities#worker-providers) for the full contract.

- In `provision` and `prepareProvision`, call the supplied `assertCurrent()` after awaited preparation and right before an allocation, checkpoint fork, or adoption. When preparing a project, also call `project.assertCurrent()`. Never store it.
- Teardown must still settle an owned lease after the run ends.
- Grants may include `nodeBootstrap.linuxToolchainSetup`, a credential-free POSIX script that prepares Node. Run it only for Linux targets; macOS and Windows use the image's Node.
- Project preparation can return `recipePreparation` diagnostics (up to 16 KiB of output); `recordRecipePreparation` records them before a recipe rejects. A `captureSkipped` reason means setup failed: continue enrollment but skip checkpoint capture.

### Worker provisioning status

Publish snapshot or cold-start facts as `startStatus` through `options.reportStartStatus`. As each phase starts, set `startupPhase` to `allocating`, `booting`, `preparing-repository`, `enrolling`, `starting` or `saving`. Keep `mode`, `reason` and `phase` for older clients.

## Setup secret egress

Worker providers can run repository setup commands over their own connection through `runSetupCommand`. Recheck authority after awaits and before launch. Return `undefined` to use the normal node tunnel, and reject on transport errors.

The private official-plugin entrypoint `openclaw/plugin-sdk/secret-egress-runtime` exports `withSetupSecretEgress(options, run)` and `withConfiguredModelEgress`. Setup options need a job-owned `AbortSignal` and a map of environment names to shared-store SecretRefs:

```ts
const { withSetupSecretEgress } = await import("openclaw/plugin-sdk/secret-egress-runtime");
await withSetupSecretEgress(
  {
    signal: job.signal,
    secrets: {
      REGISTRY_TOKEN: { source: "store", provider: "default", id: "REGISTRY_TOKEN" },
    },
  },
  async ({ remoteEnv, caBundle, hostEnv, revoke }) => {
    await bridge.run({ remoteEnv, caBundle, hostEnv, revoke });
  },
);
```

- Keep `hostEnv` (authenticated proxy URLs and CA paths) on the host. Only `remoteEnv` (sealed sentinels) and `caBundle` may reach the remote job.
- Missing and agent-readable store entries fail before the callback runs.
- Abort the job signal or call `revoke()` before terminating processes. Credentials stop working after cancellation, revocation, or callback settlement.
- Finish process and bridge cleanup before returning.

<a id="harness-request-policy-denials" />
<a id="harness-runtime-updates" />
<a id="harness-execution-identity" />

## Agent harness errors

Both errors come from `openclaw/plugin-sdk/agent-harness-runtime`. Return them as the prompt error and keep the Error object intact through terminal emission.

| Error                                    | When to return it                                                                                                                                                                                                                                                                       |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AgentHarnessModelRequestPolicyError`    | The harness confirmed a deployment model-request gate refusal. Stops credential and model fallback and shows fixed operator guidance. Not for ordinary upstream 401/403 or an unverified code.                                                                                          |
| `AgentHarnessRuntimeUpdateRequiredError` | The harness runtime is too old for the requested model. The message must name the update. The failure notice records `harness_update_required`, and Control UI offers **Start a new session** on the OpenClaw harness to perform the update. OpenClaw never updates the runtime itself. |

The harness host's `preparedEnvironment()` returns non-secret execution facts. When `hostExecutionRequired` is true, use the execution tools from the host's `createToolSurfaceAsync()` instead of a native shell. Tool overrides cannot replace the credentials the host selects.

## Other helpers

<a id="local-embeddings" />

**Local embeddings.** With **Settings → Labs → Local embeddings** on, the host can rank text across languages locally.
Pass only documents the caller can read. Check access again before showing a result.

```ts
const result = await api.runtime.embeddings?.search({
  query,
  documents: pages.map(({ title, body }) => ({ title, text: body })),
  limit: 5,
  signal,
});
```

Each hit has an `index` into the supplied array and a cosine `score`. Choose
`minScore` for your own data. The call waits for the supplied documents to be indexed.
Keep keyword results if the capability is absent or returns `null`.

For a single vector use `api.runtime.embeddings?.embed(text, { signal })`.
Compare only vectors with the same returned model identity. Split long pages into
short passages. This implementation keeps the first 511 tokens and the last one
when an input exceeds 512 tokens. The service shares a local worker across
callers and never reads a plugin's data on its own.

<a id="decision-model-runtime" />

**Decision model runtime.** `api.runtime.decisions` is an optional capability for small typed Choice, ordered Score, and Boolean-probability batches. See [decision models](/plugins/sdk-overview/capabilities#decision-models-contract-version-1).

<a id="bounded-stale-reads" />

**Bounded stale reads.** `createStaleWhileRevalidateCache` from `openclaw/plugin-sdk/collection-runtime` returns `{ value, stale }` and shares refreshes between callers. The load callback receives the previous value or `undefined`. `allowStale: false` waits for a fresh value, `refresh: true` replaces an older load, and `clear()` drops pending results. Include the owner in cache keys and check each caller's access before returning a result.

<a id="runtime-schema-validation" />

**Runtime profile and schema validation.** `getRuntimeExecutionProfile()` and `RuntimeExecutionProfile` from `openclaw/plugin-sdk/runtime-profile` describe the host build for choosing an implementation. `createJsonSchemaValidatorProvider({ dialect, formats, validateSchema?, duplicateIds? })` from `openclaw/plugin-sdk/json-schema-validator` provides codegen-free JSON Schema checks. `formats` defines assertion formats (an empty map keeps them as annotations). Set `validateSchema: true` to require metaschema validation and `duplicateIds: "reject"` to refuse a reused root ID. Keep one provider per reference namespace.

<a id="api-runtime-tasks" />

**Tasks.** The Tasks runtime was removed. See [removed Tasks and TaskFlow APIs](/plugins/sdk-migration/removed-surfaces#tasks-and-taskflow-apis-removed).

## Other top-level `api` fields

<ParamField path="api.id" type="string">
  Plugin id.
</ParamField>
<ParamField path="api.name" type="string">
  Plugin display name.
</ParamField>
<ParamField path="api.config" type="OpenClawConfig">
  Read-only config snapshot from registration. In long-lived callbacks, prefer the supplied `cfg` or `api.runtime.config.current()`.
</ParamField>
<ParamField path="api.pluginConfig" type="Record<string, unknown>">
  Plugin config from `plugins.entries.<id>.config`, captured at registration. In hybrid reload mode, edits to `plugins.entries.<id>` replace the instance unless a narrower reload policy applies. Source or manifest edits need [plugin Reload](/cli/plugins#reload).
</ParamField>
<ParamField path="api.logger" type="PluginLogger">
  Scoped logger (`debug`, `info`, `warn`, `error`).
</ParamField>
<ParamField path="api.registrationMode" type="PluginRegistrationMode">
  Current load mode: `"full"` (live activation), `"discovery"` / `"tool-discovery"` (read-only capability discovery), `"setup-only"` (lightweight setup entry), `"setup-runtime"` (setup flow that also needs the runtime channel entry), `"cli-metadata"` (CLI command metadata collection), or `"memory-backend"` (passive memory backend for the slot owner).
</ParamField>
<ParamField path="api.resolvePath(input)" type="(string) => string">
  Resolve a path relative to the plugin root.
</ParamField>

## Related

- [Plugin internals](/plugins/architecture) — capability model and registry
- [SDK entry points](/plugins/sdk-entrypoints) — `definePluginEntry` options
- [SDK overview](/plugins/sdk-overview) — subpath reference
