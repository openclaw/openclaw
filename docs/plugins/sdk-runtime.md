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

Reference for the live `api.runtime` object available during `"full"`, `"discovery"`, `"tool-discovery"`, and `"setup-runtime"` registration. During `"cli-metadata"` and `"setup-only"` registration, runtime capabilities are intentionally unavailable: accessing one throws an error naming the plugin and mode. Defer runtime access out of `register()` or, for root CLI commands, declare `cliCommands` in the plugin manifest. Use runtime helpers instead of importing host internals directly.

<CardGroup cols={2}>
  <Card title="Channel plugins" href="/plugins/sdk-channel-plugins">
    Step-by-step guide that uses these helpers in context for channel plugins.
  </Card>
  <Card title="Provider plugins" href="/plugins/sdk-provider-plugins">
    Step-by-step guide that uses these helpers in context for provider plugins.
  </Card>
</CardGroup>

```typescript
register(api) {
  const runtime = api.runtime;
}
```

`api.runtime.version` is the current OpenClaw product version, sourced from the shared version resolver so plugins see the same value the CLI reports.

`api.runtime.capabilities` is an optional, read-only list of host behavior
guarantees. Older hosts may omit it. Check a documented capability ID before
enabling behavior that depends on it; equal product versions and tool names do
not establish support. These process-stable facts do not grant caller authority,
and they remain unavailable during metadata-only registration.

Versioned APIs use string tokens in that list. For example,
`api.runtime.capabilities?.includes("requester-model-catalog-v1")` advertises the
[requester-admitted model catalog](/plugins/sdk-runtime/models#requester-admitted-model-catalog).
An absent token is unsupported; do not substitute a product-version check or
attach capability properties to the array.

`sender-restricted-hidden-helpers-v1` guarantees that sender-restricted requesters
can start only hidden helpers of the same agent, retaining their restricted tool
surface and session root. Channels may use this capability to enable helper
tools for restricted senders. Core remains responsible for authorization and
containment. The same ID is advertised in Gateway `hello-ok.features.capabilities`.

## Resource profile

`openclaw/plugin-sdk/resource-profile` exposes the host's read-only resource
policy as `ResourceProfile` (`"standard" | "lean"`):

```typescript
import { getResourceProfile, onResourceProfileChange } from "openclaw/plugin-sdk/resource-profile";

const profile = getResourceProfile();
const unsubscribe = onResourceProfileChange((nextProfile) => {
  // Update plugin-owned resource policy; let admitted work settle first.
  applyResourcePolicy(nextProfile);
});
api.lifecycle.onDispose(unsubscribe);
```

Reads return the Gateway owner's resolved decision, without inspecting config,
memory or CPUs again. Before Gateway initialization and in standalone commands,
the default is `standard`. The subscription observes future changes only; it
does not immediately call the listener. Listeners run synchronously after the
new value is visible, and one listener throwing does not stop the others.
Unsubscribe on plugin disposal; Gateway shutdown also clears subscriptions.

`gateway.resources.profile` still requires a Gateway restart. This signal does
not enable hot configuration changes or grant execution authority. Plugins own
their policy: lean can defer optional startup and retire idle resources, but
must preserve watches, accepted operations and durable maintenance obligations.

## Settled agent lifecycle events

Use `api.agent.events.registerAgentEventSubscription` with `streams: ["lifecycle"]`
and `phases: ["end", "error"]` to observe run outcomes. A publication with
`data.executionSettled === true` records the execution owner's final decision
across fallback attempts; `agent_end` is an attempt hook, not that guarantee.
This fact does not imply source-reply delivery or completion of a yielded parent.
Events without it can still require session-state reconciliation.

`openclaw/plugin-sdk/agent-lifecycle` exposes the same stateless classifiers used
by the host: `isAgentLifecycleYieldedWaiting(data)` identifies a parent still
waiting, and `resolveAgentRunLifecycleTerminalFacts({ phase, data })` classifies
success, failure, cancellation, and timeout. Match the event's session and run
identity before updating plugin state. These helpers grant no execution authority.

## Exec approval waits

When a Gateway-host exec waits for approval inside the run, the `lifecycle`
stream publishes `phase: "waiting-approval"` with `approvalId`, `toolCallId`,
`command` and `host`, matching the command and host fields of the `approval`
stream's `requested` event for handed-off approvals. Show that command rather
than rebuilding it from earlier `tool` events. The matching
`phase: "approval-resolved"` event carries only `approvalId` and `toolCallId`.
With `payload: "metadata"`, strings longer than 256 characters, including long
commands, are dropped. Gateway clients subscribed in narration mode receive the
wait and the `approval` stream's `requested` event without `command`, just as
they receive tool events without arguments.

## Reply session initialization conflicts

Use `isReplySessionInitConflictError(error)` from
`openclaw/plugin-sdk/reply-runtime` to recognize an exhausted reply-session
initialization conflict. Core owns classification, including errors serialized
across runtime boundaries; plugins should not match the error text themselves.
Channels can send a terminal busy notice or record intentional delivery-policy
suppression before completing the inbound event. If notice delivery fails, keep
the event retryable through the channel's durable ingress owner.

## Module loading and host identity

Declare plugin entries in `package.json` under `openclaw.extensions`, import
documented `openclaw/plugin-sdk/*` subpaths, and declare `openclaw` as a peer
dependency. The running host owns SDK classes, registries, and lifecycle state;
do not bundle a second SDK copy. Installation and Doctor repair the peer link.
Loading retains the existing peer-identity, captured-source, and instance
disposal checks and never installs dependencies.

[Standalone builds](/install/standalone) validate an explicit map of package SDK
runtime exports and bundled runtime/setup entries. Those modules execute from the
image and cannot be replaced through cache deletion or export mutation.
Replacing bundled code requires restarting its owner. JIT and bytecode standalone
builds, including a matched JIT companion, lazily load a host-owned Jiti package
when a plugin needs transformation. The host supplies its native SDK namespace
directly. This preserves SDK identity
without evaluating another SDK copy. Native JavaScript loading retains its
existing behavior.

Use `api.logger` for plugin logs, owned fetch wrappers and the declared provider
`createStreamFn`/`wrapStreamFn` hooks for transport behavior, and `onDiagnosticEvent` from
`openclaw/plugin-sdk/diagnostic-runtime` for observability. Local wrappers,
owned subclasses, and metadata on individual response objects avoid competing
process-wide `console`, `fetch`, process-method, or prototype patches. Loader
interception cannot observe every import in a compiled host. Qualify a plugin's
transitive dependencies and activation/shutdown behavior against the actual host
runtime; the compiled entry map is not a compatibility certificate.

## What each page covers

- [Config and utilities](/plugins/sdk-runtime/config-and-utilities) — runtime config reads and writes, plus the shared process, error, and model-picker utilities.
- [Agent and sessions](/plugins/sdk-runtime/agent) — agent identity, directories, session store, transcripts, and sandbox authority.
- [Model helpers](/plugins/sdk-runtime/models) — host-owned completions, model-selection policy, and provider auth resolution.
- [Background work](/plugins/sdk-runtime/background-work) — hook agent turns, subagent runs, and native harness completion delivery.
- [Gateway and nodes](/plugins/sdk-runtime/gateway-and-nodes) — in-process Gateway requests, bounded session facts through `gateway.readSessionFacts`, plugin-written agent messages through `gateway.appendAgentMessage`, paired node invocation, and Gateway service events.
- [Media helpers](/plugins/sdk-runtime/media) — speech, media understanding, image/video/music generation, web search, and media utilities.
- [State and system](/plugins/sdk-runtime/state-and-system) — config snapshot, shared plugin state, system utilities, events, and logging.
- [Channel helpers](/plugins/sdk-runtime/channel) — channel-specific runtime helper groups for chunking, routing, pairing, media, and mentions.

## Runtime namespaces

Every `api.runtime` namespace and the page that documents it.

| Namespace                        | Page                                                                            |
| -------------------------------- | ------------------------------------------------------------------------------- |
| `api.runtime.agent`              | [Agent and sessions](/plugins/sdk-runtime/agent#api-runtime-agent)              |
| `api.runtime.agent.defaults`     | [Agent and sessions](/plugins/sdk-runtime/agent#api-runtime-agent-defaults)     |
| `api.runtime.llm`                | [Model helpers](/plugins/sdk-runtime/models#api-runtime-llm)                    |
| `api.runtime.gateway`            | [Gateway and nodes](/plugins/sdk-runtime/gateway-and-nodes#api-runtime-gateway) |
| `api.runtime.hooks`              | [Background work](/plugins/sdk-runtime/background-work#api-runtime-hooks)       |
| `api.runtime.subagent`           | [Background work](/plugins/sdk-runtime/background-work#api-runtime-subagent)    |
| `api.runtime.sandbox`            | [Agent and sessions](/plugins/sdk-runtime/agent#api-runtime-sandbox)            |
| `api.runtime.nodes`              | [Gateway and nodes](/plugins/sdk-runtime/gateway-and-nodes#api-runtime-nodes)   |
| `api.runtime.tts`                | [Media helpers](/plugins/sdk-runtime/media#api-runtime-tts)                     |
| `api.runtime.mediaUnderstanding` | [Media helpers](/plugins/sdk-runtime/media#api-runtime-mediaunderstanding)      |
| `api.runtime.imageGeneration`    | [Media helpers](/plugins/sdk-runtime/media#api-runtime-imagegeneration)         |
| `api.runtime.videoGeneration`    | [Media helpers](/plugins/sdk-runtime/media#api-runtime-videogeneration)         |
| `api.runtime.musicGeneration`    | [Media helpers](/plugins/sdk-runtime/media#api-runtime-musicgeneration)         |
| `api.runtime.webSearch`          | [Media helpers](/plugins/sdk-runtime/media#api-runtime-websearch)               |
| `api.runtime.media`              | [Media helpers](/plugins/sdk-runtime/media#api-runtime-media)                   |
| `api.runtime.config`             | [State and system](/plugins/sdk-runtime/state-and-system#api-runtime-config)    |
| `api.runtime.system`             | [State and system](/plugins/sdk-runtime/state-and-system#api-runtime-system)    |
| `api.runtime.events`             | [State and system](/plugins/sdk-runtime/state-and-system#api-runtime-events)    |
| `api.runtime.logging`            | [State and system](/plugins/sdk-runtime/state-and-system#api-runtime-logging)   |
| `api.runtime.modelConfig`        | [Model helpers](/plugins/sdk-runtime/models#api-runtime-modelconfig)            |
| `api.runtime.modelAuth`          | [Model helpers](/plugins/sdk-runtime/models#api-runtime-modelauth)              |
| `api.runtime.state`              | [State and system](/plugins/sdk-runtime/state-and-system#api-runtime-state)     |
| `api.runtime.channel`            | [Channel helpers](/plugins/sdk-runtime/channel#api-runtime-channel)             |
| `api.runtime.skills`             | [Skill usage](#skill-usage)                                                     |

### Session forks

`forkSession` and `runForkedTurn` both run through one core owner. A fork is a
hidden agent run on a copy of a session's conversation. It sends the session's
own provider request (system prompt, tool definitions, prompt-cache key,
thinking setting and history) and appends its own prompt, so the provider serves
the session's cached prefix:

- While the session's run is live, the fork replays that run's last prepared
  request byte for byte, then appends its own items. Rebuilt history can differ
  from what the parent sent (runtime-context order, rewritten tool-call IDs);
  the replay keeps the fork on the parent's bytes.
- After the run settles, the fork rebuilds the request from the transcript with
  the session's pinned system prompt and tool definitions.
- The fork sends its rebuilt request instead of the replay when the parent sent
  an item the rebuilt context lacks, the parent request is a continuation that
  carries only its delta, or the fork may run a tool the parent request never
  listed.

Every tool the session lists stays in the request, including provider-hosted
tools such as web search, so the fork shares the session's cached tool list. The
fork runs only the client tools it was given; a call to any other client tool
returns a normal result such as `exec is not available in this background
run.` A fork that runs tools may also use the session's provider-hosted tools,
because the provider runs those before the fork's tool gate. A tool-free fork
sets tool choice to `none` on OpenAI Responses (including native ChatGPT), Chat
Completions and Anthropic Messages, so no tool runs. Other APIs keep the
parent's tool choice; a tool-free fork whose request carries a provider-hosted
tool on those APIs fails before it is sent.

A fork uses the session's full model context with the model's own context
window and compaction, not an excerpt. Thinking follows the session, because
Anthropic and OpenAI serve a cached prefix only at the same thinking setting.
Output tokens follow the session unless the caller sets its own limit. The model
is locked: no fallbacks and no transient retries. A fork stops when the caller's
signal or timeout fires, when a Gateway restart drains, or when the source
session is reset, replaced or deleted. Runs in other sessions, including cron
runs, do not stop it. A fork never writes the source transcript, never appears in
the Control UI and never delivers a reply. Cache reuse is not guaranteed:
compaction, images and one-shot payload hooks can still change bytes, so use the
returned cache-read usage to measure actual reuse.

Conversation access is required: approved through the plugin's capability review
when its manifest declares `contracts.conversationAccess: ["read"]`, or set with
`plugins.entries.<id>.hooks.allowConversationAccess` (enabled by default only for
bundled plugins). The caller must also have the target session's `sessions.get`
read access. That authority, the Gateway binding and conversation access remain
live through the run and its settlement. Tool policy is checked as the anchored
turn's requester: the sender, group and channel that the turn's stored user
message recorded. The owner flag is the caller's admitted authority, never the
turn's. Plugins cannot supply requester facts.

A session whose model runs on a subscription login that a CLI backend owns (for
example `claude-cli` with a Claude login or Claude subscription token) forks
through that CLI, so the fork stays within the plan. When the fork reads through
a reply of the session's own CLI session and the backend can branch a session
(`claude-cli` can), the fork resumes that native session as a branch at that
reply (`--resume <id> --fork-session --resume-session-at <reply>`) with the
session's own tool list, so it reads the session's prompt cache like a normal
turn. While the Gateway retains that reply’s prompt and window selection, a
local fork on the same model reuses both, including system instructions added
by prompt hooks. After a Gateway restart or cache eviction, the fork prepares
its own prompt and window settings. A plugin that selects a different model
also gets that model’s settings. Forking skips prompt hooks and leaves the
native source session untouched. As on the built-in
runtime, every session tool stays listed and only the fork's own tools run; a
call to any other tool, including the CLI's native tools, returns a normal
result such as `exec is not available in this background run.` If Claude cannot
find the native conversation or rejects the saved checkpoint, the fork can retry
in a fresh CLI session on the same account using its copy of the conversation
through the requested reply, within the original timeout.
When a native fork is unavailable at startup, the CLI starts a fresh session
with the conversation as context. On the Gateway host, a fresh fork through an
assistant reply or tool result can include screenshots from user messages in the
recovered history. A fork through a user message includes that message’s saved
images. Replay follows the source session’s
[history account boundary](/gateway/cli-backends#history-account-boundaries).
If the current account cannot read that history, the plugin receives the reason
in a failed `onSettled` outcome before Claude runs.
The usual [CLI image limits](/gateway/cli-backends#images) apply.
That session lists only the fork's own tools and does not reuse the session's
prompt cache. A fork
that grants the plugin's own tools or sets `maxTokens` cannot run on the CLI and
uses the direct provider route instead. API-key sessions keep the request
replay above.

Sandboxed managed-worktree forks prepare the same private workspace and selected
working directory as an ordinary turn of the source session. The durable project
workspace remains the transcript cwd. Host-executed forks retain their durable
workspace behavior.

#### Tool-free forks

Use `api.runtime.subagent.forkSession({ sessionKey, message, signal?, timeoutMs? })`
to ask a question against an existing session's current conversation. It
returns `{ text, usage? }`; usage uses the completion fields `inputTokens`,
`outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `totalTokens`, and
`costUsd`. The timeout defaults to 30 seconds. The fork uses the session's model,
with no model override, and runs no tools.

On the Codex harness, the fork is an ephemeral `thread/fork` that inherits the
conversation and tool definitions, denies local tool calls at dispatch and
disables provider-hosted web search. The native hook relay must be enabled and
available; otherwise the request fails closed. Requests share the subagent
command lane and the `agents.defaults.subagents.maxConcurrent` cap with
`subagent.complete`, and are cancelled when their runtime is retired.

#### Forked turns with plugin tools

Use `api.runtime.subagent.runForkedTurn(...)` when background work must act on a
stored session's conversation with tools, for example a reviewer that records
what it learned. Without `through`, the fork reads the session's current
context, the same conversation its next turn would send: after compaction, that
is the compaction summary plus the kept messages. With `through`, the fork
reads the transcript up to that entry, so it stays anchored to that turn even
if later messages arrive. In an `agent_end` hook, `ctx.sessionKey` and
`ctx.completedTurn` name the finished turn to fork.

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
    // Runs inside the fork's Gateway work admission: a graceful restart waits for it.
    if (!outcome.ok && outcome.cancelled) return "cancelled";
    return outcome.ok ? outcome.text : "failed";
  },
});
if (result.status === "refused") {
  // The session's tool policy does not allow every requested tool; nothing ran.
}
```

- `tools` names the tools the fork may run: exact tools the calling plugin
  uniquely registered, plus `read`, `ls` and `exec`. Other core tools and tools
  another plugin registered are rejected, the same rule as
  `subagent.run({ toolsAlsoAllow })`. Every tool the session lists stays in the
  request, so the provider serves its cached prefix; a call to any other tool
  returns "not available in this background run" as a normal tool result.
- The source session's tool policy is still checked, including explicit denies;
  a denied tool returns `{ status: "refused", reason: "tool_policy" }` before any
  model call. `read`, `ls` and `exec` are never added to that policy: the session
  must already allow them. Pass `[]` for a tool-free fork.
- Called from a Gateway method that declares
  [`sessionAccess`](/plugins/sdk-runtime/gateway-and-nodes#session-resource-methods),
  the fork runs as a run of the session that request admitted, so a caller
  with only `operator.sessions.write` can fork their own session. `sessionKey`
  must name that same session. Without `sessionAccess`, the fork needs the
  caller's permission to run the agent.
- A request for `exec` returns `{ status: "refused", reason: "tool_policy" }`
  unless the caller holds owner authority (the `operator.admin` scope), decided
  once when the fork starts. Who sent the anchored turn does not matter: an
  owner may fork a turn whose latest input is an internal wake, such as a
  subagent or exec completion. A fork with no admitted operator caller, such as
  background work no Gateway request started, never gets `exec`; request only
  `read` and `ls` there. A fork never asks for approval: a command the agent's
  exec approvals would ask about is denied, and nothing is queued for approval.
  Allowlist entries and full-permission exec apply as they do for the session's
  own turns.
- A manifest's `contracts.tools` may claim a core catalog id only when the
  catalog marks it plugin-built (as `browser` and `skill_workshop`); claiming
  `exec`, `read` or another core-built tool grants nothing.
- `through.sessionId` must still be the session's current id, and the entry must
  be on its active transcript; otherwise the call fails. A reset that keeps the
  session id does not refuse the fork. `outcome.source` reports the
  `sessionId` and `lifecycleRevision` the fork read, so a follow-up notice can
  target that same generation.
- The fork runs on the model the anchored turn ran on. An explicit `provider`
  and `model` that name the turn's or the session's own model need no extra
  trust; any other override uses the subagent override policy above.
- Lane, admission and diagnostics belong to the plugin (`plugin:<id>`); callers
  do not choose an owner label. Forks of the same plugin run one at a time.
- `onSettled` receives `{ runId, source?, ok: true, text? }` or
  `{ runId, source?, ok: false, error, cancelled }`. `cancelled` marks an
  expected stop: the caller's signal, a Gateway restart drain, or the source
  session changing during the fork. Its return value is the call's `value` in
  `{ status: "settled", runId, value }`.
- Tools running inside the fork see `toolContext.backgroundRun`
  (`{ sourceSessionKey, ownerPluginId }`); compare `ownerPluginId` with your own
  plugin id before applying fork-only behavior.
- The fork belongs to the plugin registration that started it. That
  registration is checked again before admission, before each tool runs, and
  before `onSettled`; once it is no longer live, the call rejects and
  `onSettled` does not run. A plugin reload waits for in-flight forks and their
  `onSettled` to finish before it replaces the registration.

## Skill usage

Core records one use per demonstrated skill read, keyed by the canonical
`SKILL.md` path. `api.runtime.skills` reads those counters and lets a plugin
tool report a skill read that core cannot see, such as a tool that shows a
skill's instructions itself.

```ts
const { tracked, usage } = await api.runtime.skills.readUsage({
  skillFiles: ["/home/me/.openclaw/workspace/skills/deploy/SKILL.md"],
});
const deploy = usage.get("/home/me/.openclaw/workspace/skills/deploy/SKILL.md");
// deploy?.useCount, deploy?.lastUsedAtMs
```

- `readUsage` keys results by the paths you pass; core canonicalizes them for
  the lookup. A file without recorded use has no entry.
- `tracked` is `false` when this process does not persist skill use (for
  example, outside the Gateway). Treat a missing entry as unknown, not unused.
- `recordUsed({ skillFile, skillName, skillSource? })` records one read of an
  absolute `SKILL.md` path from inside a tool's `execute`. Core takes run,
  session, and agent attribution from the executing tool call, so a plugin
  cannot attribute use to another run. It returns `false` outside a live tool
  execution, including from work that continues after the call settled, and
  throws for a relative or non-`SKILL.md` path.

## Storing runtime references

Synchronous storage compatibility calls retain their synchronous return contract.
Managed commits install their available facts before public change notifications;
a notification failure does not roll back the stored change. The private
[receipt/completeness contract](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/worker-access.md#committed-facts-and-completeness)
adds no public capability or deprecation. Plugins must still use the owning
runtime operation and its live authority checks: a prior receipt or cached row
does not certify raw-handle writers, foreign changes, or a later effect.

The Gateway context's GitHub publication service has V2 request methods with
required host-owned requester capabilities, plus awaited deferral and reporting
methods. Forward those capabilities intact and await committed results before
releasing request resources. Released opaque-requester and synchronous lifecycle
methods remain deprecated compatibility routes; actual use shares one warning
budget per plugin and publication family. See
[GitHub publication migration](/plugins/sdk-migration/how-to-migrate#await-github-publication-operations)
for the method mapping, callback ordering, and ordinary stable removal contract.

Use `createPluginRuntimeStore` to store the runtime reference for use outside the `register` callback:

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

<Note>
Prefer `pluginId` for the runtime-store identity. The lower-level `key` form is for uncommon cases where one plugin intentionally needs more than one runtime slot.
</Note>

## Plugin lifecycle and cleanup

A managed plugin instance owns its registered callables, runtime-store slots,
and loaded source generation. Retiring the instance stops new calls through
its managed handles. Already admitted calls and streams have a bounded chance
to finish before disposal; retaining an old function does not make it a current
runtime handle.

### Reload-safe plugins

By default, `openclaw plugins reload` waits for running turns that resolved or
invoked the plugin's capabilities. Loading a plugin with no used capability does
not retain it for every turn. A long retaining turn can make an explicit reload
wait out its drain budget and roll back.

Two capability classes retain their captured instance when a turn is admitted:
registered hooks, which may first run during finalization, and model providers,
which may first resolve during fallback. These callbacks cannot safely switch
generations between paired hooks or model attempts. Plugins declaring
`generationOverlap` also keep their existing admitted consumer custody, so their
old generation remains callable during replacement. Tool factories retain their
instance when the turn resolves the tool, before its execution callback runs.

A plugin that declares `reload.turnHandover` in `openclaw.plugin.json` lets
the reload hand those turns over instead: each running turn stops at its next
model step, the swap happens, and the same turn continues on the new plugin
version. The reload usually completes in seconds.

```json
{
  "id": "my-plugin",
  "reload": { "turnHandover": true },
  "configSchema": { "type": "object" }
}
```

We recommend declaring it for new plugins and for any plugin that already meets
these rules:

- **No in-memory state that a later call in the same turn depends on.** Keep
  cross-call state in `api.runtime.state` or the plugin's own database.
- **Disposal releases everything the plugin started.** Register cleanup with
  `api.lifecycle.onDispose` and wait for your own workers and timers there.
- **A context engine keeps turn state durable.** At handover OpenClaw disposes
  the old version's engine and creates one from the new version for the rest
  of the turn. The new engine finishes the turn: it receives `commitTurn` for
  the whole turn and runs its maintenance once.

In return, OpenClaw never runs calls on two versions of the plugin at once,
stops and disposes the old version only after its admitted calls finish, and
makes calls that arrive during the swap wait for the new version instead of
failing.

Handover happens only between model steps. A long-running tool call keeps the
reload waiting until it returns. A turn hands over only when every plugin the
reload replaces and the turn retains declares the field; one undeclared retained plugin keeps the whole turn
waiting. If the new version no longer registers the turn's context engine, the
turn ends with an error instead of switching engines mid-turn. Reload status and
logs name the plugins that kept a turn waiting.

### Plugin value boundary

OpenClaw admits native plugins when it loads and registers them, using the
existing [manifest validation](/plugins/manifest) and
[load policy](/plugins/architecture-internals/load-pipeline). Every loaded native
plugin uses the same value contract: hook results, tool results, and stream
events cross by reference. The plugin boundary does not copy, freeze,
deep-inspect, or attach lazy readers to these values.

Plugin authors must not mutate values after handing them to the host, including
nested objects and byte buffers. Produce a new value for a later update.
Registered callables retain their instance scope, receiver binding, and lifecycle
fencing. Plugin code runs inside a Gateway request scope established for its
invocation. When that scope is released, later calls into a registered instance,
such as post-turn hooks, Gateway access-policy checks, and deferred deliveries,
take ordinary counted admission on the instance: they run while it accepts
calls and are refused only while it is quiesced, replaced, or retired. Callbacks
explicitly bound to a closed consumer remain unavailable. A policy evaluation
error means unavailable access and never grants permission.

Tool factories and provider schema normalizers keep the same tool-object API.
The host separates their definition data from executable callbacks: schemas and
metadata retain their identities, while execution and preparation callbacks keep
the original receiver and the exact plugin invocation scope. Reusable descriptor
snapshots contain no run authority or cancellation signal. A retired plugin or
closed invocation still rejects retained callbacks, including callbacks reached
after rebuilding a tool's hooks. Definition accessors remain lazy and scoped, so
an unreadable schema can be quarantined without invoking the tool.
Callable tools and Proxy-backed objects retain their admitted callable and live
property contracts, including execution methods supplied by `get` traps.

Realtime voice bridge requests likewise keep configuration, provider options,
audio formats, and tools as plain data. Their callbacks retain the originating
transport plugin's invocation scope.

`before_tool_call` inputs and approval parameters retain detached snapshots so
plugin mutations cannot alter caller arguments or an approved request. These
snapshots reject shared memory in the cloned graph; properties omitted by
structured cloning do not cross this boundary.

`before_prompt_build` and `agent_turn_prepare` receive fresh message arrays and
envelopes with shared, frozen transcript payload leaves. Treat nested history as
read-only and return contribution fields instead of mutating message content.
Values without an immutability proof receive detached snapshots with shared-memory checks.
See the [prompt-hook migration](/plugins/sdk-migration#prompt-hook-history-is-read-only).

Host-created request scopes borrow their plugin registry. A direct registry-scope
callback keeps its registry until its returned operation settles; detached async
resources do not extend that lifetime. Access to a released registry fails instead
of silently selecting the current generation. Admitted turns and explicitly
retained consumers keep their selected generation until they settle.
Queued channel replies retain their delivery and run-observer callbacks until
source settlement, independently of the inbound turn's adoption lifecycle.
An internal delivery-recovery turn takes its own callback hold; completing the
original turn does not close the recovery's callbacks or reuse its cancellation identity.
Registry-dependent runtime APIs re-enter their live plugin owner after adoption
and preserve an explicitly prepared registry, including an empty selection.

Submitting a SessionManager append transfers its ordinary JSON payload to the
manager by reference. Treat the payload as immutable from submission, including
while an asynchronous append is pending; nested objects and arrays are frozen.
Append receipts and transcript views share that immutable payload. Create a new
value for a later update. Custom JSON representations are normalized before
persistence. Tool arguments, tool results, and transcript text are not
secret-masked; image and provider replay metadata still receive structural
normalization.

An admitted iterator owns its invocation scope and call lease for its lifetime.
Advancing or closing it executes plugin code in that scope without creating a
new scope for each event. Completion, cancellation, and stream cleanup settle
that same lease. If `return()` yields from a generator's `finally` block, a later
resumption acquires a new lease through the original owner and scope. A retained
iterator cannot acquire fresh authority after its owner closes.

Native plugins execute in the Gateway process and are not sandboxed. Provenance
diagnostics and capability-specific trust requirements, such as hook agent turns
and Gateway scope elevation, still apply. Every loaded plugin can
use its own [state and ingress queues](/plugins/sdk-runtime/state-and-system#api-runtime-state),
regardless of provenance. `plugins.allow` permits loading without verifying source provenance. These
load-time facts belong to the instance until the plugin owner replaces it through
restart or an explicit reload or installation operation.

Context engines selected by an admitted turn remain owned through that turn's
commit and engine disposal. Serialized replacement waits for those consumers
to close before registering its successor. Disabling or removing a plugin can
report their cleanup as deferred; starting engine disposal closes normal engine
callbacks while cleanup finishes.

Automatic config edits defer while a serialized plugin has retained work or calls,
without closing admission or making the Gateway unready. The saved edit reports
why application is deferred and retries after the work settles; restart also applies it.

An explicit reload validates metadata and configuration first, then closes admission to
the old instance and waits for in-flight work while its services and channels
keep running. If that work does not finish in time, the reload fails once and
resumes admission. Otherwise, replacement stops services and channels, drains
remaining admitted work, runs `gateway_stop`, and disposes the old instance
before invoking the new registration. Session-extension and runtime-lifecycle
`cleanup` callbacks receive `reason: "restart"` before the replacement registers,
so they can unsubscribe observers and release in-memory buffers. Persistent
session-state and scheduler reconciliation remain part of registry retirement.
Once services and channels begin stopping, a pre-publication failure triggers automatic
recovery by registering the captured previous code with its previous config;
a stopped instance is not assumed to be restartable. A plugin cannot synchronously
replace itself from its own active call: the operation rejects before shutdown
and can be retried after that call finishes. Cleanup that cannot finish within
its budget can prevent safe replacement or recovery. Unaffected instances remain
active, and the Gateway process stays running.

Native plugins can declare
[`generationOverlap: true`](/plugins/manifest#generation-overlap) when each
generation owns its registration, services, runtime state, and cleanup
independently. Both generations must opt in, and the Gateway keeps channel and
exclusive-resource replacements serialized. A declaration does not make shared
module globals, exclusive ports, or predecessor-affecting service startup safe.

For eligible overlap, successor preparation leaves the predecessor active. Once
preparation succeeds, publication selects the successor for new admissions.
Admitted old turns keep their original tools, hooks, end hooks, and services
until their last holder releases; only then does predecessor cleanup run. A
failed unpublished successor is cleaned up without switching the active
generation. Authors must ensure that this cleanup cannot affect the predecessor.
Rapid replacements may retain multiple predecessors while their admitted work
finishes. Process shutdown still closes every retained generation. Current
credential, approval, and external-effect checks remain in force throughout.

Managed instances expose `api.lifecycle.signal` and
`api.lifecycle.onDispose(cleanup)`. The signal aborts when disposal reaches
explicit cleanup. `onDispose` accepts a synchronous or asynchronous callback and
returns a function that unregisters it. Callbacks run once, in reverse registration
order, within a shared cleanup budget. A throwing or unfinished callback is
recorded as a cleanup failure while the remaining cleanup is attempted. These
fields are optional in the SDK type because an API host without a managed
instance may omit them; feature-detect them before relying on instance cleanup.
The existing `api.lifecycle.registerRuntimeLifecycle(...)` contract remains
available for plugin-owned host state.

Diagnostic subscriptions made while a managed plugin is loading, registering,
or running belong to that instance. OpenClaw automatically unsubscribes them
when the instance is disposed, including after a failed load or replacement.
The unsubscribe handle still releases a subscription early and removes its
cleanup registration. This covers `onDiagnosticEvent` and
`onInternalDiagnosticEvent` from `openclaw/plugin-sdk/diagnostic-runtime`, as well
as host-owned diagnostic subscriptions created on the plugin's behalf.

### Handle native client errors

Attach an `error` listener before connecting any long-lived native client that
emits error events, including `pg.Client` and `pg.Pool`. A `try`/`catch` around
queries does not handle an error emitted after the call returns or while the
connection is idle. An unhandled emitter error can become an uncaught exception
and terminate the Gateway.

Handle the event without throwing or leaving an unhandled recovery promise.
Log the failure and mark affected functionality unavailable so dependent tools
report a useful error. Replace unusable clients and invalidate cached
initialization as part of the plugin's recovery path. Registered services can
report the failure through `ctx.serviceHealth?.reportFailure(error)` and call
`clearFailure()` after successful recovery; see
[service health reporting](/plugins/sdk-runtime/gateway-and-nodes#gateway-service-events).

Keep the listener attached until the client has closed, and release the client
in `api.lifecycle.onDispose(...)` or the service's `stop()` method. A PostgreSQL
server disconnect can emit `57P01` followed by an uncoded connection-termination
error. Suppressing a SQLSTATE in a process-wide exception handler neither handles
all these events nor restores the failed connection. This guidance concerns
plugin-owned clients; OpenClaw's state database remains managed by its own owner.

Test idle disconnects against a disposable database by terminating only the
plugin client's own backend. Verify that the Gateway stays responsive, affected
tools report unavailability, and those tools work again after the plugin's
connection recovery succeeds.

### Instance-bound background context

Managed instances also expose the additive
`api.lifecycle.runInBackgroundContext<T>(run: () => T): T` capability. It runs
immediately and returns the callback's value or promise. It detaches the calling
turn, request, and unrelated async-local context while preserving the instance's
host resource bindings. Each call selects that exact instance's current adopted
registry, so a retained plugin sees replacement providers after a reload.
Background SQLite readers belong to the instance, independently of the temporary
scope that loaded it or invoked the callback. They stay available through admitted
work and cleanup, and close with the instance's module resources.

Use it when installing timers, watchers, and listeners, and again when delivering
each background callback. Keep the runner with the resource that owns it; an old
manager must not look up a replacement plugin instance. Return asynchronous work
from the callback so the instance retains it until it settles. Disposal does not
wait for this work before running `onDispose`, so cleanup can stop the work and
safely await it; module teardown still waits for it to settle, and work that
outlives the cleanup budget is force-retired like other calls. By default, new calls
reject after admission closes. With `generationOverlap: true`, the instance's
background owner remains callable during supersession, including callbacks needed
by an admitted turn that opens a resource for the first time. Terminal revocation
still rejects new background work; already admitted host cleanup retains its
teardown authority. The runner
does not schedule work or cancel native resources: release those in the existing
cleanup owner. Like the other instance lifecycle fields, it can be absent on an
API host without a managed instance.

Inspection release reports settled disposal failures without marking the managed
resources as still retained. It joins physical cleanup even when an earlier
bounded retirement report timed out, so that timeout does not poison later
Gateway closes. Prepared-model shutdown records callback failures and can finish
after cleanup settles. Unfinished disposal and failed host cleanup
prerequisites still prevent shutdown from reporting a completed resource release.

Stopping or restarting the Gateway preserves persistent plugin session state and
runs host cleanup hooks with reason `restart`. Disabling or removing a plugin owns
deleting that state. After admitted cleanup settles, plugin callback failures are
reported with the plugin and hook name as shutdown warnings; they do not turn a
normal stop into a failed process exit. Failed session-state cleanup and unfinished
write-capable work still prevent a clean shutdown.

Cleanup is best effort. Plugins must explicitly release their own timers,
listeners, sockets, watchers, and child processes in `onDispose` or their
service's `stop()` method. OpenClaw does not intercept those native resources or
prove that they have stopped when managed retirement completes. Native plugins
remain trusted, in-process code. Plain data and native byte buffers retain their
normal identities; lifecycle fencing applies to the managed callable surfaces,
not every object a plugin can retain.

Release the stored handle as well as canceling a timer. On Node, a canceled
timer object can still retain the async context in which it was created:

```ts
clearInterval(timer);
timer = undefined;
```

This matters for module-level state in native ESM plugins: Node can retain an
evaluated module after replacement. Removing the captured files and closing its
managed callbacks does not unload that native module or clear its variables.
Drop references to stopped resources and other disposable state in cleanup.

Opaque values returned by a plugin can be passed back directly or in data-only
records and arrays. Caller-owned objects with methods or accessors are passed
unchanged, including any handles inside them.

`createPluginRuntimeStore` resolves its slot from the invoking managed instance.
Preparing another instance does not overwrite that instance's runtime. Calls
outside managed instance scope retain the store's existing standalone behavior.
Gateway-hosted agent turns use the admitting Gateway's own instance for each
unchanged plugin: same source, install, manifest, activation, entry policy, and
configuration, in the Gateway's workspace and environment. The lender comes from
the admitting Gateway owner, never another Gateway that happens to be process-active.
Without an unambiguous live owner, preparation loads separate instances. Borrowing
turns run the Gateway's `registrationMode: "full"` registrations and share its
services and runtime store; only plugins the Gateway lacks or configures
differently load a separate discovery instance. After `openclaw plugins reload`,
later turns use the reloaded Gateway instance. Serialized reload waits for turns
that still hold the previous one; eligible generation overlap lets those turns
finish on their predecessor after publication. Borrowed channel methods and read-authority grants
expire with the borrowing runtime or invocation scope; retiring the borrower does
not retire the Gateway's instance.

Turns that load a plugin separately borrow its tool registrations from the
admitting Gateway's current registry, so factories and execution share the
instance whose services initialized the runtime. Adoption requires the same
plugin source, configuration, non-empty set of declared tool names, and
optionality. It preserves discovery's tool membership and order. Without an
unambiguous admitting Gateway owner, turns keep their discovery registrations.

SDK helpers that return bare results retain their resources until the owning
host closes. Callers do not need to dispose those results; see
[Prepared simple completions](/plugins/sdk-runtime/models#prepared-simple-completions).

First-party bounded persistence sequences retain their original agent executor
before asynchronous preparation and release it after publication cleanup. The
private `sqlite-runtime` facade exposes that existing owner and its recorded
native identity; each worker command keeps its own FIFO turn and live authority
checks. Native maintenance and private shadow stores keep their existing owners.

Doctor migrations can use `withSqliteReadOnlyInspection(path, inspect)` from
`openclaw/plugin-sdk/sqlite-runtime`. The synchronous callback borrows a read-only
connection in one transaction snapshot. For a shared-state path already admitted
by Doctor after backup, the maintenance scope owns the reader. Other sources use
an artifact-preserving private copy with the existing unstable-source refusal.
The helper owns cleanup; callbacks must not retain or close the connection.

Optional metadata checks can use `isSqliteSnapshotCapacityError(error)` from the
same facade to report an unavailable inspection when disposable snapshot storage
runs out of space or quota. This classification excludes source-open failures and
unsettled cleanup. It does not establish source corruption or authorize skipping
backup, migration, schema, or write-admission checks.

First-party imports of an external SQLite database can use
`startSqliteReadOnlyLocationAsync(path, { signal })` from the private
`sqlite-runtime` facade. Snapshot preparation, native flushes, and staging
retirement run outside the Gateway thread. Await `preparation.result` to read
its private `location`, and always await `preparation.startClose().result` in
`finally`, including when preparation fails. Keep readers closed before disposal;
cleanup failure rejects instead of reporting a successful import.

Use `openSqliteWorkerStore({ ..., isolation: "external" })` for externally managed
databases such as Messages `chat.db`. These opens share a separate admission queue
and worker pool, so a blocked external open or read cannot pin ordinary storage
workers. Physical database ownership and input budgets stay with the same broker;
the backend still determines read-only or writable access.

SQLite worker backends set connection lock-wait policy with
`setSqliteBusyTimeout` from `openclaw/plugin-sdk/sqlite-worker-runtime`, including
temporary changes. The connection owner retains the current timeout, skips
unchanged assignments, and discards it on close; raw timeout PRAGMAs on an owned
connection would bypass that policy.

Connection-bound backends use `bindSqliteWorkerDatabase(db, backend)` from the
same entrypoint for scope closure and synchronous transaction settlement checks.
The backend supplies its command implementation and optional preparation or
scope cleanup; it never closes the borrowed database. Transaction and commit
admission remain with the executor and the store's write operation.

Worker kernels that write derived data without changing any session facts wrap
their synchronous DML in `withSqliteDatabaseWriteScope(db, [], write)` from the
same subpath. This preserves resident session caches while the database-wide
write receipt still advances. Only certify the kernel's own writes; keep user
callbacks and authority admission outside the scope. Schema changes continue to
invalidate all scopes.

Built-in engine-aware stores consume their boot-selected family through
`getDatabaseEngineInput(family)` from
`openclaw/plugin-sdk/database-engine-runtime`. The host resolves the shared
PostgreSQL secret once; plugin openers and reopens use this immutable choice.
The experimental mixed-mode configuration is described in
[Database engines](/reference/database-engines).

External stores continue using `resolveDatabaseEngineInput(config)`, which follows
`database.engine` independently of the built-in family overrides.
For PostgreSQL stores, `openclaw database port` and the built-in backup and restore
commands cover only the registered database families listed in the
[PostgreSQL operator guide](/gateway/postgresql#support-matrix). Plugins using
private PostgreSQL stores need their own migration, backup, and restore procedures.

Engine-aware stores keep host secret resolution and operation settlement in
`openclaw/plugin-sdk/database-engine-runtime`, and physical opens and transaction
recipes in the worker/admission-only
`openclaw/plugin-sdk/database-engine-worker-runtime`. The existing
`sqlite-worker-runtime` entrypoint retains SQLite helpers; PostgreSQL connections
are opened through `openEngineStore`, without a public connection constructor.
See [Database engine adapters](/plugins/sdk-overview/infrastructure#database-engine-adapters-experimental)
for the contracts and boundary.

Core worker transports carry PostgreSQL I/O pool endpoints into their children.
An externally constructed worker, including one created with `createCpuTrackedWorker`,
can still open PostgreSQL without that private capability: on first use it starts
its own four I/O services through the same pool owner. This emits a once-per-thread
warning and `openclaw.postgres.pool.self-root` diagnostic (`threadId`, `owner`), and
increments `postgresPoolSelfRootCount` in worker diagnostics. The public worker
constructor and connection ownership contracts are unchanged. Prefer the existing
core worker transports when available to share the process pool.

`readSqliteDatabaseWriteTokenForPath` from `openclaw/plugin-sdk/sqlite-runtime`
reads the existing physical database identity and in-process writer receipt without
issuing SQL or a worker request. Retained row caches may reuse results only when
the token is defined and unchanged before and after reading. An undefined token
means cache reuse is unproven, including while a write is unsettled; it does not
deny an ordinary read or grant effect authority. A changed token invalidates every
derived cache that depends on that database, including caches in sibling plugin
instances. The helper does not observe writes by other processes.

For independent data owners in one database,
`readSqliteDatabaseScopedWriteTokenForPath(path, scope)` retains facts across
unrelated scoped writes. The worker exports `readSqliteDatabaseScopedWriteToken`
and `readSqliteDatabasePendingScopedWriteToken` from `sqlite-worker-runtime`;
use the latter to attach the committed scope receipt to a transaction result.
Each participating writer names its affected scopes with
`withSqliteDatabaseWriteScope`. Unscoped writes and schema changes invalidate
all scope receipts. These tokens describe committed data, never effect authority.

The process keeps one identity descriptor open per admitted database file, because
closing it can release SQLite's POSIX locks. An owner that deletes a private database
file it created calls `retireSqliteDatabaseAdmissionForPath(path)` from
`sqlite-runtime` first, after every connection and worker using that file has closed.
Otherwise the deleted file keeps its disk space until the process exits.

`readSqliteDatabaseWriteRevision` from `sqlite-worker-runtime` reads the in-process
write revision without SQL. PostgreSQL owners retaining a snapshot across their own
commit capture this revision under the writer lock and accept only that commit's
advance afterward. Another advance invalidates the snapshot, including during
post-commit reads. Read the scope token before the final revision check.

First-party runtime callers use `openOpenClawAgentSqliteWorkerStoreV2` from the
same subpath to admit cold agent storage without receiving a writable native
handle. Its required live authority runs inside worker grants and must not read
the same database or do blocking work. Put same-database predicates in the paired
worker transaction. Explicit `prepare()` owns creation; `executeExisting` keeps
missing storage absent. `terminalSignal` aborts with the terminal failure reason
after accepted publications settle. Retained consumers must stop reusing that
store and acquire through their normal admission owner. Idle retirement and
explicit `close()` do not abort the signal; an aborted signal never authorizes
replaying an acknowledged or unknown-outcome write.
The deprecated `withOpenClawAgentDatabaseRuntime` and
`withOpenClawAgentDatabaseAsync` retain their native callbacks and admission
ordering, including the latter's post-integrity, pre-repair checkpoint, through
2026-12-31. Removal ships in the first January 2027 stable release; see the
[SQLite migration guide](/plugins/sdk-migration/sqlite-async#debug-proxy-capture-and-raw-sqlite).
Awaiting those callbacks does not move SQL off-thread.

Transcript assertion composition preserves prepared source checks independently
of opaque SDK callbacks. Cold restoration can recheck those prepared components
and their stored predicates while retaining the full synchronous assertion for
native commit. Custom SDK assertion wrappers are not executed in restoration
worker grants; existing writer adapter selection remains unchanged.

`await api.runtime.agent.session.createSessionEntryListReader({ agentId, storePath, env? })`
creates a read-only metadata inventory reader for a durable session store.
Await the returned function to read `{ entries, assertCurrent }`. It reuses
entries while the worker's database incarnation, in-process writer receipts, and
session-row generation are unchanged. Writes through sibling handles and reopened
databases invalidate the snapshot; it does not poll for external writers.
External writers must use the Gateway or hold exclusive ownership while it is
stopped. Entries exclude saved prompt snapshots and derived participants. Treat
them as immutable. The returned
assertion checks physical source identity, not sharing permissions or row freshness;
revalidate access before publishing data after an await. Keep the reader within
its consumer's lifecycle and discard it when configuration changes.

### Background session notices

A plugin that finishes background work can post a notice into the session that
started it. Capture the session generation before the work starts, then post to
that generation when the work ends:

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

- `captureSessionGeneration` returns `{ agentId, storePath, sessionKey, sessionId, lifecycleRevision }`,
  or `undefined` when the session has no active conversation. It is plain data that
  you can keep with the job.
- `postSessionNotice` posts nothing when the session was reset or replaced after the
  capture and returns `{ status: "skipped", reason: "session-changed" }`.
- Otherwise it appends one transcript-only row with the
  `{ kind: "plugin-notice", pluginId, type, data }` marker. The host sets
  `pluginId` to the calling plugin. The model never sees the row; `systemEvent`
  is the optional context for the next turn. The scheduler's own `system-notice`
  rows are the one exception: see
  [scheduler notices in model context](/automation/cron-jobs/delivery#scheduler-notices-in-model-context).
- With `deliver`, the host also sends the text and `presentation` to the session's
  channel when that channel can deliver. `deliver.skipChannels` excludes channels
  where the notice is unwanted. Without `deliver`, the notice stays in the
  transcript.
- The result is `{ status: "posted", delivered }` or
  `{ status: "failed", stage: "delivery" | "transcript", error }`. A failed
  channel send does not write the transcript row. Reuse the same
  `idempotencyKey` to retry safely.
- The host checks that the calling plugin is still loaded before the system
  event, right before the channel send, and before the transcript commit. If the
  plugin was unloaded, the call throws and makes no further change. A channel
  message that was already sent stays sent.
- A channel send still queued when the Gateway restarts is sent after the restart
  only if the plugin is still loaded and enabled; otherwise it is dropped with a
  logged reason.

`cleanupSessionLifecycleArtifacts` from `openclaw/plugin-sdk/session-store-runtime`
joins the selected database owner's pending startup preparation before capturing
its physical identity. Prepared agents do not wait. Failed preparation still
surfaces through normal database admission checks; Gateway shutdown cancels the wait.

### Memory runtime replacement

Memory runtimes may implement `prepareReload({ retireRuntime, retiringEmbeddingProviders })`
and return `drain()` and `resume()`. Preparation synchronously fences affected
manager acquisition, including lazy and fallback work. Match the exact acquired
adapter objects rather than provider IDs. Managers whose lazy embedding
dependency is not known yet drain conservatively when any embedding adapter
retires; managers with known, unaffected adapters stay live. Drain removes
affected managers from reuse before attempting to close them. It may return `{ errors }` to report
cleanup failures. Resume reopens admission after cancellation, or after publication
when the runtime is retained, even if old cleanup remains unfinished. Retiring
managers must not publish late results into a replacement manager's caches.

Preparing an unused runtime must leave its manager engine unloaded. For runtimes
without this hook, OpenClaw calls the existing `closeAllMemorySearchManagers`
method, when provided, if the runtime or an embedding adapter retires. This closes
all of that runtime's managers as best-effort cleanup; it cannot identify dependent
managers or prevent concurrent manager acquisition.

## Browser meeting transport builders

Use `MeetingPlatformAdapter.defineBrowserMeetingPlugin` from
`openclaw/plugin-sdk/meeting-runtime` for browser-only meeting plugins. A plugin
that also supports dial-in can extend `MeetingSessionRuntime` and delegate its
`releaseBrowserTab` callback to the protected `releaseTrackedBrowserTab` method.
Supply the platform's leave operation and operator messages. The runtime checks
for another active session on the same tab. After a confirmed leave, status reports
the final audio state without searching for a replacement tab.

Official plugins with a custom meeting entry can use `registerMeetingPluginRuntime`
from `openclaw/plugin-sdk/meeting-plugin-entry`. Gateway handlers and the registered
live-caption source share one runtime and wait for its initial transcript policy.

`MeetingPlatformAdapter.createBrowserAdapterOptions` builds the `browser` and
`parsing` options for `MeetingPlatformAdapter.create` from platform page scripts,
permission origins, display names, manual-action prefixes, and retry policy.
`MeetingPlatformAdapter.createPageScripts` assembles status, transcript, audio
capture, and leave scripts while the plugin supplies identity and control sources.
Its `statusPrelude` and `statusCall` descriptors share the factory's `platform`
metadata, including page globals and audio/manual-action prefixes.

`createStatusPreludeSource` accepts either source strings or callbacks for
`lifecycleSource` and `manualActionSource`. Callbacks receive shared fragments for
guest names, preserved identity, virtual audio input, microphone control, and
manual actions. Existing string-based callers keep their generated source.

## Browser meeting configuration

Use `resolveMeetingChromeConfig` and `resolveMeetingRealtimeConfig` from
the production-private `openclaw/plugin-sdk/meeting-config` subpath when sharing browser-meeting settings.
This lightweight entry point parses common Chrome, audio, realtime, and provider-map
fields without loading meeting engines or transports. Pass object records for
each section; the adapter retains its format aliases, in-call timeout default,
realtime instructions, and transcription-provider default. The same subpath exposes
`buildMeetingConfigAudioCommands` for default audio command pairs; command construction
uses the shared audio backend owner without starting it.

## Browser meeting status ownership

`MeetingPlatformAdapter.createStatusCallSource` accepts an optional
`liveOwnershipSource`: a JavaScript boolean expression evaluated in the generated
status script's page scope. Use it when call ownership can change while device
enumeration, speaker routing, or playback is awaiting completion. A false result
stops that routing pass, restores matching sources through the session's audio
cleanup helpers, retires owned bridges, and reports output as unrouted and
retryable. Omitting the option leaves the generated status source unchanged.

## Browser meeting participation

The existing `openclaw/plugin-sdk/meeting-runtime` entry point exposes optional
participation methods on `MeetingSessionRuntime`. Supply its `participation`
options with an SQLite plugin keyed store, current capabilities, action
validation, and a provider executor. Providers observe resolved source identity,
epoch, revision, and finality through `observeParticipationSource`; never accept
these fields from model arguments. `inspectParticipationSource` returns a
snapshot and a live guard for work that crosses asynchronous boundaries.

The participation-specific named exports are `runMeetingParticipationWithBrowser`,
`MeetingBrowserParticipationAdapter`, `MeetingParticipationRequest`,
`MeetingParticipationSource`, and `MeetingParticipationAttempt`. Other payload
and option shapes remain part of the typed runtime and adapter signatures rather
than separate top-level SDK aliases.

Each session retains at most 1,024 live sources for two minutes from their first
observation. Capacity admission and eviction use original observation order, not
snapshot replay or correction time. Repeated snapshots preserve unchanged
retained references and guards; older replayed sources cannot displace newer
ones from a full live-source window.

Retained transcript rows carry a separate `provenance` envelope: observer, optional
observation/session/document identifiers and observation time, observed speaker
label, and native `self`, `other`, or `unknown` attribution. Speaker labels are not
participant identities. Missing or malformed attribution remains unknown; a
provenance record never grants participation authority. Interim, historical, own-echo,
and otherwise non-actionable rows retain provenance independently of `source`.

This is a retained-snapshot contract, not a revision journal. Unchanged polls keep
unchanged observation identifiers; intermediate states between polls need not be
retained. Existing transcript storage carries the envelope in
`metadata.meetingObservationProvenance` on the utterances it already stores, under
the existing retention policy. There is no separate observation archive. Removing
one DOM copy must not finalize a source that still has a live copy.

Browser adapters may implement `MeetingBrowserParticipationAdapter` and dispatch
through `runMeetingParticipationWithBrowser`. The helper uses the existing tab
lock, a pinned route, and the session guard. An optional preparation script may
open controls and await readiness, but must not perform the requested action.
After preparation the host revalidates authority. The final script checks the
page session and URL and performs its effect synchronously before its first
await; later waits may observe the result but must not produce another effect.
Only a rejected result that proves no requested effect occurred may set
`correctable: true`. Other meeting platforms need no adapter change and continue
to report unsupported participation.

Cancellation after browser dispatch is best effort: the effect may occur before
the host detects source expiry, correction, or session revocation. The runtime
reports that outcome as `uncertain`; it must not be treated as proof of cancellation
or permission to retry with a new request ID. Pre-dispatch authority checks and
the adapter's final page-session and URL checks remain required.

## Worker provider allocation authority

Worker runtime and enrollment grants may include `nodeBootstrap.linuxToolchainSetup`, a core-owned POSIX script that prepares a supported Node before invoking bootstrap JavaScript. Providers execute it only for Linux targets, using the same operation authority and command budget as bootstrap. It carries no credentials. macOS and Windows providers retain their image-provided Node contract.

The Gateway supplies `assertCurrent()` in the options passed to worker providers'
`provision` and `prepareProvision` methods. This required runtime callback binds
the operation to the live environment owner and any requesting run. Invoke it
after awaited preparation and immediately before an allocation, checkpoint fork,
or adoption. A non-aborted `signal` does not prove that the caller still has
authority. Providers with project preparation must compose this callback with
`project.assertCurrent()` so both owners remain current.

The callback belongs to the provision attempt. Carry it into a returned prepared
allocation closure, but never serialize it or retain it in a durable or reusable
preparation record. After the attempt closes, the callback rejects retained work.
Teardown keeps its existing cleanup authority and must still settle an owned
lease when the requesting run has ended.

Project preparation can return optional `recipePreparation` diagnostics with the
recipe source, ignored-property note, phase durations, and a failure reason plus
an output tail of at most 16 KiB. The optional transport callback
`recordRecipePreparation` records diagnostics before a declared recipe rejects.
These records contain neither command definitions nor environment values.
An optional `captureSkipped` reason means detected setup failed best effort:
continue enrollment, but suppress checkpoint capture for that allocation,
including later teardown. Keep these recorded facts under the same live
provisioning authority; they do not grant new allocation or execution authority.

The legacy optional parameter shape remains source-compatible until the next
declared breaking Plugin SDK revision. It is not a capability-free runtime path:
current hosts supply this assertion, and bundled providers reject missing
allocation authority before performing work. An older host must be updated to
use these providers.

## Harness request-policy denials

A native harness that confirms a deployment model-request gate refusal can return
`AgentHarnessModelRequestPolicyError` from `openclaw/plugin-sdk/agent-harness-runtime`
as its prompt error. This host-owned error stops credential and model fallback and
carries fixed operator guidance into lifecycle events and assistant history.
Preserve the Error object through terminal emission; do not replace it with its
message before the lifecycle owner receives it.

Do not use this error for an ordinary upstream 401/403 or an unverified diagnostic
code. Those remain provider failures. A code string alone does not establish a
deployment-policy denial.

## Harness runtime updates

A native harness whose own runtime is too old for the requested model can return
`AgentHarnessRuntimeUpdateRequiredError` from
`openclaw/plugin-sdk/agent-harness-runtime` as its prompt error. Its message must
name the update. The host records the code `harness_update_required` in the
run's failure notice, and Control UI then offers **Start a new session**, which
starts a session on the OpenClaw harness that asks the agent to perform the
update. OpenClaw never installs or updates the runtime itself. Preserve the
Error object through terminal emission, as for request-policy denials.

## Harness execution identity

The harness host's closure-bound `preparedEnvironment()` returns non-secret
execution facts. When `hostExecutionRequired` is true, use the host's
`createToolSurfaceAsync()` execution tools rather than a native runtime shell
environment overlay. The host captures credential selection before plugin
handoff and binds it privately at child launch. Tool construction overrides
cannot replace that selection. The tools retain the host's existing approvals,
source authority, process lifecycle, and failure handling; this fact grants no
credential export or remote delegation authority. Hosts without a managed
selection omit the optional fact and retain native execution defaults.

## Other top-level `api` fields

Beyond `api.runtime`, the API object also provides:

<ParamField path="api.id" type="string">
  Plugin id.
</ParamField>
<ParamField path="api.name" type="string">
  Plugin display name.
</ParamField>
<ParamField path="api.config" type="OpenClawConfig">
  Read-only config snapshot supplied when this instance registers. With the default hybrid
  reload mode, changes to this plugin's `plugins.entries.<id>` replace its instance
  by default and rerun registration. A retained instance keeps its snapshot across unrelated
  config changes. In long-lived callbacks, prefer the supplied `cfg`, or use
  `api.runtime.config.current()` when no config is passed.
</ParamField>
<ParamField path="api.pluginConfig" type="Record<string, unknown>">
  Plugin-specific config from `plugins.entries.<id>.config`, captured at registration.
  Ordinary edits to this config automatically replace the instance in hybrid mode,
  unless a narrower plugin reload policy applies. Source or manifest edits still
  need [plugin Reload](/cli/plugins#reload).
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

## Where each section moved

Every section heading and namespace anchor from the previous single-page version keeps its anchor here, so an existing link such as `/plugins/sdk-runtime#api-runtime-subagent` still resolves. Each entry points at the page that now holds the content.

- <a id="config-loading-and-writes" />[Config loading and writes](/plugins/sdk-runtime/config-and-utilities#config-loading-and-writes)
- <a id="reusable-runtime-utilities" />[Reusable runtime utilities](/plugins/sdk-runtime/config-and-utilities#reusable-runtime-utilities)
- <a id="stage-timing-diagnostics" />[Stage timing diagnostics](/plugins/sdk-runtime/config-and-utilities#stage-timing-diagnostics)
- <a id="plugin-command-runtime-helpers" />[Plugin command runtime helpers](/plugins/sdk-runtime/agent#plugin-command-runtime-helpers)
- <a id="gateway-service-events" />[Gateway service events](/plugins/sdk-runtime/gateway-and-nodes#gateway-service-events)
- <a id="api-runtime-agent" />[`api.runtime.agent`](/plugins/sdk-runtime/agent#api-runtime-agent)
- <a id="api-runtime-agent-defaults" />[`api.runtime.agent.defaults`](/plugins/sdk-runtime/agent#api-runtime-agent-defaults)
- <a id="api-runtime-llm" />[`api.runtime.llm`](/plugins/sdk-runtime/models#api-runtime-llm)
- <a id="api-runtime-gateway" />[`api.runtime.gateway`](/plugins/sdk-runtime/gateway-and-nodes#api-runtime-gateway)
- <a id="api-runtime-hooks" />[`api.runtime.hooks`](/plugins/sdk-runtime/background-work#api-runtime-hooks)
- <a id="api-runtime-subagent" />[`api.runtime.subagent`](/plugins/sdk-runtime/background-work#api-runtime-subagent)
- <a id="api-runtime-sandbox" />[`api.runtime.sandbox`](/plugins/sdk-runtime/agent#api-runtime-sandbox)
- <a id="api-runtime-nodes" />[`api.runtime.nodes`](/plugins/sdk-runtime/gateway-and-nodes#api-runtime-nodes)
- <a id="api-runtime-tts" />[`api.runtime.tts`](/plugins/sdk-runtime/media#api-runtime-tts)
- <a id="api-runtime-mediaunderstanding" />[`api.runtime.mediaUnderstanding`](/plugins/sdk-runtime/media#api-runtime-mediaunderstanding)
- <a id="api-runtime-imagegeneration" />[`api.runtime.imageGeneration`](/plugins/sdk-runtime/media#api-runtime-imagegeneration)
- <a id="api-runtime-videogeneration" />[`api.runtime.videoGeneration`](/plugins/sdk-runtime/media#api-runtime-videogeneration)
- <a id="api-runtime-musicgeneration" />[`api.runtime.musicGeneration`](/plugins/sdk-runtime/media#api-runtime-musicgeneration)
- <a id="api-runtime-websearch" />[`api.runtime.webSearch`](/plugins/sdk-runtime/media#api-runtime-websearch)
- <a id="api-runtime-media" />[`api.runtime.media`](/plugins/sdk-runtime/media#api-runtime-media)
- <a id="api-runtime-config" />[`api.runtime.config`](/plugins/sdk-runtime/state-and-system#api-runtime-config)
- <a id="api-runtime-system" />[`api.runtime.system`](/plugins/sdk-runtime/state-and-system#api-runtime-system)
- <a id="api-runtime-events" />[`api.runtime.events`](/plugins/sdk-runtime/state-and-system#api-runtime-events)
- <a id="api-runtime-logging" />[`api.runtime.logging`](/plugins/sdk-runtime/state-and-system#api-runtime-logging)
- <a id="api-runtime-modelconfig" />[`api.runtime.modelConfig`](/plugins/sdk-runtime/models#api-runtime-modelconfig)
- <a id="api-runtime-modelauth" />[`api.runtime.modelAuth`](/plugins/sdk-runtime/models#api-runtime-modelauth)
- <a id="api-runtime-state" />[`api.runtime.state`](/plugins/sdk-runtime/state-and-system#api-runtime-state)
- <a id="api-runtime-channel" />[`api.runtime.channel`](/plugins/sdk-runtime/channel#api-runtime-channel)

## Related

- [Plugin internals](/plugins/architecture) — capability model and registry
- [SDK entry points](/plugins/sdk-entrypoints) — `definePluginEntry` options
- [SDK overview](/plugins/sdk-overview) — subpath reference

## Decision model runtime

`api.runtime.decisions` is a closure-bound optional capability for small typed
Choice, ordered Score, and Boolean-probability batches. Retained handles reject
after consumer retirement. See [decision models](/plugins/sdk-overview/capabilities#decision-models-contract-version-1)
for provider selection, lifecycle, failure handling, limits, and diagnostics.

## Setup secret egress

Worker providers can optionally implement `runSetupCommand` to run repository
binding lifecycle commands over their owned lease transport. The host supplies
the prepared workspace and HOME, a script factory accepting only the bounded
remote environment, and a live attached-environment/repository authority guard.
The provider rechecks that guard after awaits and immediately before launch.
Returning `undefined` retains the normal node tunnel; a protected transport error
must reject instead of falling back. Project preparation's script factory accepts
the same bounded prepared environment. Secrets and host proxy credentials remain
owned by the setup-egress capability below.

The private official-plugin entrypoint `openclaw/plugin-sdk/secret-egress-runtime`
exports `withSetupSecretEgress(options, run)` alongside `withConfiguredModelEgress`.
Both use the same worker-owned, revocable job grant lifecycle. Setup options
require a job-owned `AbortSignal` and an explicit map of environment names to
shared-store SecretRefs:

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

The host bridge must keep `hostEnv` on the credential-owning host. It contains
authenticated upstream proxy URLs and local CA paths. Only `remoteEnv` (sealed
sentinels) and `caBundle` (public trust contents) may cross to the remote job;
the bridge installs remote proxy and CA settings itself. Store values and their
allowed hosts are selected together through the shared-state read worker, and
only selected protected secrets are registered. Missing and agent-readable
entries fail before the callback runs.

Register process termination listeners inside the callback, after the grant's
revocation listener is installed. Abort the job signal before termination, or
call `revoke()` synchronously first. Retained credentials stop authorizing egress
after cancellation, explicit revocation, callback settlement, or worker failure.
The callback must join its process and bridge cleanup before returning. The
helper then stops the worker and removes temporary CA files; it does not manage
remote processes itself. This capability adds no profile keys or stored-data
migration.

<a id="api-runtime-tasks" />

The former Tasks runtime is no longer available. See [removed Tasks and TaskFlow APIs](/plugins/sdk-migration/removed-surfaces#tasks-and-taskflow-apis-removed) for native-owner alternatives.

### Bounded stale reads

`openclaw/plugin-sdk/collection-runtime` exports `createStaleWhileRevalidateCache`
for metadata readers. It coalesces refreshes, bounds retained entries and active
loads, and returns `{ value, stale }`. Loads retain their credential and service authority checks before external requests.
Revalidate each caller before delivering any result.
`allowStale: false` waits for freshness; `refresh: true` replaces an older load.
`clear()` retires pending cache publications. Cache keys must include the owning
identity or revision; the cache never provides authorization.

`createStaleWhileRevalidateCache` from `openclaw/plugin-sdk/collection-runtime`
passes the previous successful value (or `undefined`) to its load callback,
including explicit refreshes. Keep HTTP validators with that value so eviction,
clear, and failed refreshes retire the representation and its validators together.
The loader must treat the previous value as immutable.

### Worker provisioning status

Worker providers can call `options.reportStartStatus` during provisioning to publish
attempt-scoped snapshot or cold-start facts. Environment status and session
placement expose these facts as `startStatus`; the host closes the callback when
the attempt finishes or loses authority. Report capture progress only when capture
is claimed. These display facts do not change allocation or enrollment ownership.

Use the optional `startupPhase` field for observed `allocating`, `booting`,
`preparing-repository`, `enrolling`, `starting`, or `saving` progress. Keep the
existing `mode`, cold-start `reason`, and `phase` values so clients without detailed
phase support can still display startup. Emit a phase when its lifecycle owner
starts that work or observes its provider state, rather than estimating progress.

## Runtime schema validation

`openclaw/plugin-sdk/runtime-profile` exports `getRuntimeExecutionProfile()` and
`RuntimeExecutionProfile` for choosing an implementation appropriate to the host.
The profile is a process-stable build fact, not execution authorization.

`openclaw/plugin-sdk/json-schema-validator` exports
`createJsonSchemaValidatorProvider({ dialect, formats, validateSchema?, duplicateIds? })`
for codegen-free JSON Schema checks. The provider owns schema preparation, reference
registration, and cached checks. `formats` defines assertion formats; an empty map
keeps formats as annotations. Set `validateSchema: true` when a consumer requires
metaschema admission, and `duplicateIds: "reject"` when a new schema cannot reuse a
registered root ID. The defaults preserve MCP's existing schema-admission behavior.
Keep one provider per reference namespace; use a new provider when schemas must not
retain references to previously registered IDs.

## Managed browser extension hosts

`openclaw/plugin-sdk/browser-extension-host` exposes the browser plugin's
`registerBrowserExtension`, `BrowserExtensionRequest`,
`BrowserExtensionRegistration`, and `ExtensionHostSession`. The facade activates
only the browser-owned public surface; plugins must not import browser internals.
This is trusted plugin code, not an agent tool or a way to load arbitrary
extensions from page content.

Register an operator-vetted unpacked Manifest V3 extension **before** launching
its dedicated local managed profile:

```ts
import { registerBrowserExtension } from "openclaw/plugin-sdk/browser-extension-host";

const registration = await registerBrowserExtension({
  profile: "openclaw",
  principal: "the-connected-person-id",
  extension: {
    id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    unpackedPath: "/operator-managed/vetted-extension",
    minimumVersion: "1.0.0",
  },
});
const session = await registration.openSession({ timeoutMs: 120_000 });
try {
  const tab = { targetId: "t1" }; // The browser tool's tab handle or raw target id.
  await session.withExclusiveTab(tab, async () => {
    const tabId = await session.resolveChromeTabId(tab);
    // Call the extension's documented API here. Functions must not capture
    // host closures. Pass tokens/keys in args, never in the function source.
    // The result is `unknown`: validate it before use.
    await session.callInServiceWorker((args: { tabId: number }) => ({ tabId: args.tabId }), {
      tabId,
    });
  });
} finally {
  await session.close();
}
// On plugin shutdown/disconnection, stop the profile before releasing ownership:
await registration.close();
```

The operator installs and updates the unpacked directory; OpenClaw does not
fetch, extract, or trust unsigned Web Store downloads. Preserve its manifest
`key` when the vendor requires a fixed extension ID. An unpacked extension
without a key gets a path-derived ID; a mismatched requested ID fails worker
readiness. Manifest version and minimum version are checked at registration;
this is not signature or byte-integrity verification. Do not mutate files under
an active declaration. No new browser configuration keys are required.

When an extension is requested, an unconfigured executable selects the full
Chromium/Chrome for Testing already in the Playwright cache instead of a
branded system Chrome. OpenClaw never downloads a browser during runtime.
Install full Playwright Chromium using the existing browser installation
instructions. Explicit executables must identify as Chromium or Chrome for
Testing; branded Google Chrome ignores `--load-extension`. Headless shell is
not a supported extension host. Launch sets both `--load-extension` and
`--disable-extensions-except`; conflicting `browser.extraArgs` extension flags
are rejected. Remote, attach-only, existing-session, extension-relay, and
non-Chromium profiles are unsupported.

A registration reserves the profile for one person and one extension. A second
registration or an already running browser is rejected, never restarted
silently. `close()` stops that browser before releasing the declaration; a new
person must use another profile. The consuming plugin owns the durable
person-to-profile association across restarts; the runtime reservation is not
an identity database. Runtime shutdown or
process replacement invalidates retained task capabilities.

A task session attaches to the manifest's service-worker target over raw CDP,
keeps that attachment alive until `close()`, and calls `Runtime.callFunctionOn`
with separate argument values. The transport does not log traffic and worker
exception details are not returned. Arguments and results must be
JSON-serializable. Returning a credential value would still expose it to the
caller: the consuming plugin must return only safe statuses and keep sensitive
results out of model context and logs.

Tab mapping resolves OpenClaw handles to a raw CDP tab, then requires exactly one
`chrome.tabs.query` result with the same URL. The extension needs the `tabs`
permission (or equivalent URL visibility). Duplicate-URL tabs fail closed;
active-tab guessing is deliberately unsupported. Resolve inside the exclusive
operation immediately before using the numeric ID, and do not retain it across
navigation or browser restarts.

`withExclusiveTab` currently excludes the **whole profile**, a conservative
superset of the requested tab, including profile aliases reaching the same local
CDP listener. Conflicting in-flight actions or extension
operations fail with HTTP 409 rather than queueing. Snapshot, screenshot,
evaluate, act, navigation, and other leased browser routes cannot overlap it.
Stop continuous screencasts and Playwright traces first; an active recording,
including a Control UI Browser panel live view, rejects the operation before the
callback runs with an `Error` whose `code` is `"tabObserved"`, so callers can tell
the user to close the view and retry. Pre-minted screencast tickets cannot attach while the
profile is locked. This is an in-process orchestrator boundary, not a fence for
external CDP clients, OS screenshots, or other untrusted extensions.

The timeout bounds worker calls and the exclusive callback (1–600000 ms).
A callback exception, worker disconnection, or timeout cannot prove transient
page secrets were cleared. The task lock releases, but the profile stays
quarantined: browser actions fail clearly until the browser is explicitly
stopped. Never release reads merely because a CDP request timed out. A consuming
plugin should check its vendor's response, initialization, and Agentic Mode
contracts inside this generic host; those policies are not browser concerns.

While a declaration exists, the profile refuses page scripts from browser
callers: `act:evaluate`, `wait --fn`, and batched steps that use either return
`ACT_EVALUATE_DISABLED` (HTTP 403), whatever `browser.evaluateEnabled` says. An
extension can leave filled values in a page after its exclusive operation ends,
and snapshots mask only credential and payment fields, so no caller may run
scripts that read form values on this profile. Snapshots, screenshots,
navigation, and other actions keep working.
