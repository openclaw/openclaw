---
summary: "In-process Gateway requests, paired node invocation, and Gateway service events"
read_when:
  - You are calling another Gateway method from a trusted plugin
  - You are invoking or streaming to a command on a paired node
  - You are registering a long-lived Gateway service
title: "Plugin runtime Gateway and nodes"
sidebarTitle: "Gateway and nodes"
---

Reach the Gateway and paired nodes from plugin code, and the events a long-lived Gateway service receives. Part of the [Plugin runtime helpers](/plugins/sdk-runtime) reference.

## Service scheduling

Register a service with `apiVersion: 2` to require the host-owned
`PluginServiceSchedulerV1` capability in its start and stop context:

```typescript
api.registerService({
  id: "catalog-refresh",
  apiVersion: 2,
  start({ scheduler }) {
    scheduler.schedule({
      id: "refresh",
      delayMs: 0,
      everyMs: 60_000,
      run: () => refreshCatalog({ signal: scheduler.signal }),
    });
  },
});
```

Import `OpenClawPluginServiceV2`, `OpenClawPluginServiceContextV2`, and
`PluginServiceSchedulerV1` from `openclaw/plugin-sdk/plugin-entry`.
`OpenClawPluginService` and `OpenClawPluginServiceContext` still work; their
scheduler field is optional.

`schedule` accepts an absolute `atMs` or a relative `delayMs`:

- Scheduling an existing ID in the same scope replaces its pending run. `mode: "earliest"` keeps the earlier pending deadline.
- `everyMs` schedules the next run after the callback settles and skips missed periods. Jobs are not persisted.
- Return the callback's async work so shutdown can wait for it.
- The returned handle's `cancel()` stops future runs; `stop()` also waits for a running callback.

Use `scheduler.scope()` for a shorter lifetime, such as a connection or watcher.
`beginClose()` aborts its signal and cancels pending work; `await stop()` also
waits for running work and nested scopes. `schedule` and `scope` throw after
closure. Do not await a scope's `stop()` from its own callback.

On shutdown, the host stops scheduling, aborts the signal, calls the service's
stop hook, and waits for both. The plugin still owns reconnection, sockets,
watchers, and flushing pending writes: stop transports and flush first, then await
the child scope's `stop()` before closing resources it uses.

Service startup, including config-only restarts, has a five-second budget. Past
it, the host reports a health failure and stops scheduling; reload the plugin to
retry.

**Channel adapters** opt in with `apiVersion: 2`. Their `startAccount` and
`stopAccount` callbacks receive `ChannelGatewayContextV2` with a required account
scheduler. Import that context and `ChannelGatewayAdapterV2` from
`openclaw/plugin-sdk/channel-contract`. `ChannelPlugin<Account, Probe, Audit>` and
`createChatChannelPlugin` default to version 1; use
`ChannelPlugin<Account, Probe, Audit, 2>` or the fourth `createChatChannelPlugin`
type argument for version 2.

Published factories whose older signatures did not accept a scheduler can call
`resolvePluginServiceScheduler` from `openclaw/plugin-sdk/runtime` in their
version 1 adapter. It accepts an explicit handle or uses the current service,
account, or CLI lifetime, and rejects when none is active.

CLI callbacks use the scheduler of the plugin instance that registered the
command, without the initiating request's authority. A command that serves a
runtime must stay pending until that runtime closes.

## Gateway and node namespaces

### Request authority

A Gateway-authenticated HTTP route or registered operator RPC handler can call
`getGatewayRequestAuthorityV1()` from `openclaw/plugin-sdk/gateway-request-authority`.
It returns the request's scopes, an optional client IP, and the plugin ID of any
access grant the caller's role requires. `personProfileId` identifies an
authenticated individual; use `attributionProfileId` for display.

- `authority.assertCurrent()` checks that the handler and caller are still current.
- `authority.assertCurrent(pluginId)` checks an operation tied to a grant, including right before a synchronous commit. `await authority.revalidate(pluginId)` also waits for the transport's check. A mismatched or ended grant rejects.

Credential rotation and policy edits apply from the next HTTP request. Outside a
handler the getter returns `undefined`, and retained guards expire when the
handler settles.

### Session control

Gateway handler context does not expose `chatAbortControllers` or
`chatQueuedTurns`; reading either fails with code `PLUGIN_CAPABILITY_REMOVED`.

An authenticated plugin handler can call existing Gateway methods through
`dispatchGatewayMethod` from `openclaw/plugin-sdk/gateway-method-runtime` when its manifest declares
`contracts: { gatewayMethodDispatch: ["authenticated-request"] }`. The call keeps
the current client and its scopes:

| Method                                           | Use              |
| ------------------------------------------------ | ---------------- |
| `chat.send`                                      | Send input       |
| `chat.abort` `{ sessionKey, runId? }`            | Cancel chat      |
| `sessions.abort` `{ key, runId?, clearQueued? }` | Cancel a session |
| `agent.wait`                                     | Await a run      |
| `sessions.list`                                  | Status displays  |

After `sessions.catalog.resolve` returns a destination, use
`sendToResolvedSession({ target, message, idempotencyKey })` from the same subpath
with the returned `{ sessionKey, sessionId }` as `target`. It returns `accepted`
when the request started or is already in flight, `forbidden` when the caller
lacks permission, and `unconfirmed` when the outcome is unknown. Retry an
unconfirmed send with the same idempotency key.

Consumers of `context.createAgentTurnFacade` receive a start owner through
`onStartOwner`. Its optional nullable `startDeadlineAtMs` (which replaces
`expiresAtMs`) is the execution-start deadline; `null` means no finite deadline,
and absent means none is known yet. An absent observation means the owner is no
longer current. Once `executionStarted` is true, stop watching. See the
[migration details](/plugins/sdk-migration#agent-turn-start-observation).

### Owning a child follow-up completion

A trusted plugin that already durably owns its own child's follow-up notice can
pass `{ completionOwner: "caller" }` to
`api.runtime.gateway.request("tools.invoke", params, options)`, with
`params.name: "sessions_send"`, the canonical requester `params.sessionKey`, and
the canonical child `params.args.sessionKey`. Anything else throws before
dispatch.

The child session must be recorded as created by this plugin; otherwise native
delivery is used, so check the returned delivery status. Keep the obligation
across restarts and submit the notice through `system.enqueueSessionEvent` with a
stable `idempotencyKey`. That receipt does not acknowledge the child's result.

### Session resource methods

A plugin can declare `sessionAccess` when registering an additive Gateway method:

```typescript
api.registerGatewayMethod("my-plugin.session.open", handleOpen, {
  scope: "operator.write",
  sessionAccess: { mode: "write", allowOwnSessionScope: true, requiredTool: "my_tool" },
});
```

This requires an authenticated profile, an existing top-level `sessionKey`, and a
matching `agentId` when supplied. Session sharing rules apply.
`allowOwnSessionScope` also admits `operator.sessions.write` for the caller's own
session only. `requiredTool` checks the session's tool policy and an agent run's
tool limits; agent callers are limited to their own conversation, and sessions
with locked model selection are not supported.

The handler receives `sessionAccessAuthority`, which closes when the handler
finishes:

- `assertCurrent()`: call around awaited work and right before effects.
- `retain()`: a longer-lived borrow tied to the original person, with `signal`, `assertCurrent()`, and `release()`, for example for an interactive viewer.
- `retainSession()`: for a resource shared by separately authorized collaborators. It checks only that the session was not reset, deleted, or replaced, and authorizes nothing.
- `sandboxRequired`: whether the session or role requires a sandbox. Provide a compliant backend or report that yours is unsupported.

Release every borrow on failed startup, replacement, and service cleanup.

For tool presentation, `readGatewayToolOperatorScopes()` from
`openclaw/plugin-sdk/agent-harness-runtime` returns a copy of the current
operator's scopes, or `undefined` for system and local calls. It grants nothing.

### Person access lifetimes

`api.registerGatewayAccessPolicy({ authorize })` adds a plugin-owned check to
authenticated person access. The callback receives the current config and the
primary profile's ID, email aliases, optional verified `githubAccountIds`, the
assigned role, and `requiredByRole` (whether the person's effective role binds
this plugin). Display logins and public email do not count as verified accounts.

Return `undefined` when the policy does not apply, otherwise
`{ assertCurrent, signal }`. For an explicit role binding, return `undefined` when
the required grant is absent, or deny with an already-aborted signal. Throw only
when the policy cannot be evaluated.

A named Gateway role can set `accessPolicyPlugin` to your plugin ID. That role
then requires a current authority from your policy, even when the plugin cannot
load. Other roles, the Gateway owner, explicitly configured command owners, and
shared-secret system authority are unaffected.

`assertCurrent` must check the access source right before an action. Abort the
returned native `AbortSignal` when the source expires or is revoked, including on
service shutdown. An ended source stays ended even if a new grant is created; a
renewal may extend an uninterrupted one. Initialize the source before accepting
person access.

When the policy cannot be evaluated, the Gateway returns `UNAVAILABLE` with
`details.code: "OPERATOR_ACCESS_UNAVAILABLE"` (HTTP 503). It is retryable before
dispatch; after dispatch the action may have completed and is not retried
automatically.

The authority applies to the person's WebSocket and HTTP requests and to commands
from a linked channel sender, including linked administrators. Revoking a grant
ends authority for commands already admitted. A transport disconnect is not a
revocation. Do not infer a person's authority from a session's creator, display
name, or sandbox state.

### Durable person access grants

A policy that supports deferred shared publication returns a stable UUID as
`grantId` on its authority and implements
`resume({ config, profile, requiredByRole, grantId })`. The Gateway stores only
the plugin ID and grant ID with the request.

`resume` must check that exact grant, even when the person's current role would
be exempt. Return the current authority while it is active, and `undefined` only
when it has definitely ended, is absent, or was replaced. Throw while the service
is starting or state is unavailable, so the request stays pending. A renewal can
keep the UUID only if it commits before the old grant expires; reinviting after
expiry or revocation needs a new UUID. Moving one of the person's original email
aliases to another profile ends the authority.

Policies without `grantId` still control live access but cannot back a
restartable shared publication request. Shared publication supports one governing
grant.

<AccordionGroup>
  <Accordion title="api.runtime.gateway">
    Call another Gateway method in process as the current plugin, without a loopback WebSocket
    connection. Available to bundled and trusted official plugins.

    ```typescript
    if (await api.runtime.gateway.isAvailable()) {
      const result = await api.runtime.gateway.request<{ callId: string }>(
        "voicecall.start",
        { to: "+15550001234", mode: "conversation" },
        { timeoutMs: 60_000 },
      );
    }
    ```

    Requests default to `operator.write` scope. The third argument can request a method-specific
    scope, such as `operator.approvals` for `plugin.approval.request`; it never exceeds an
    authenticated caller's scopes. Failed methods throw a `GatewayClientRequestError` with structured
    `details`, retry metadata, and the Gateway error code. Call `isAvailable()` first from tools that
    can also run in standalone agent processes. Pass `signal` to cancel the request and handler work;
    committed effects are not undone.

    **`openPluginPanel({ panelId, sessionKey, agentId })`** opens this plugin's
    registered native session panel in the Control UI browser that requested the
    current action or agent turn. User-installed plugins can also call it. It uses
    the caller's `operator.write` authority. `{ ok: true }` confirms delivery of
    the command, not that the panel loaded. Native UI must be enabled.

    **`readSessionFacts({ sessionKeys })`** reads at most 40 sessions and returns
    `{ sessions, warnings? }`: key, identity, agent, title, message preview (up to
    400 characters, not secret-masked), run state (`active`, `idle`, or `failed`),
    optional observer digest, pull requests, archive state, and last activity
    time. `pullRequestsUnavailable` distinguishes unknown PR state from an empty
    list. Caller authority and session visibility apply, and incognito sessions
    are omitted. An omitted key does not prove absence; with
    `confirmAbsence: true`, callers with unrestricted visibility receive
    `confirmedAbsentSessionKeys`. Previews and PR snapshots can arrive later.

    **`subscribeSessionChanges`** tells you when to reread a `sessionKey`. Call
    the returned unsubscribe function when finished. Changes with
    `factsInvalidated: "category"` affect only session categories.

    **`appendAgentMessage({ sessionKey, agentId?, text, mentions?, idempotencyKey })`**
    adds one agent-authored message to an existing session without running the
    model. Bundled or trusted official plugins can call it only while handling an
    authenticated person's Gateway request, for a session that person can write.
    `mentions` select `@label` spans; each mentioned person gets an Inbox entry
    with the caller as sender. A retry with the same `idempotencyKey` returns the
    original message with `replayed: true`.

    **`notifyPage`** mentions someone in a signed-in user's request and links the
    Inbox **Open** action to your plugin's page. Bundled and user-installed
    plugins can call it.

    ```typescript
    await api.runtime.gateway.notifyPage({
      sessionKey,
      profileId,
      page: { id: "report", params: { reportId } },
      idempotencyKey: requestId,
    });
    ```

    The caller needs write access to the conversation; mention someone who can
    already read it. If the message posts but the Inbox entry fails, `notifyPage`
    rejects; retry with the same key, recipient, and page. Use your registered
    Control UI page ID and short string parameters. Recipients can see the
    parameters in the Inbox and URL, so pass references only and check access
    when the page loads its content.

    **`withSessionFacts(select, async (snapshot) => result)`** selects session
    facts with the session list's filters (agent, archive, automation, subagent,
    activity, person), without pagination. Filters combine. Also available:

    | Selector        | Matches                                                        |
    | --------------- | -------------------------------------------------------------- |
    | `sessionKeys`   | An exact selection; an empty array selects nothing             |
    | `group`         | A sidebar group; empty string for ungrouped sessions           |
    | `projectId`     | A linked project                                               |
    | `titleContains` | Case-insensitive title text                                    |

    Use the results only inside the callback. `revision` changes when content,
    activity, or a retry deadline changes. Human readers receive an opaque
    `scope` for their query and access; it is not authority. Rows include
    `isMain`. Rows whose facts failed to load carry an `unavailable` reason, and
    `missingSessionKeys` lists missing or hidden sessions so you can drop cached
    facts. PR facts retry from 60 seconds up to 15 minutes and keep the last
    confirmed list with `pullRequestsStale: true`. `activityExpiresAt` and
    `retryAt` give the next deadlines. Text is not secret-masked. Remove these
    selection-only fields before returning facts in another public response.

    **`resolveGitHubAccount({ login, signal? })`** resolves a public GitHub login
    to `{ accountId, login }` with the Gateway's configured GitHub API
    credential, never anonymously. Bundled and trusted official plugins need
    `users.list` / `operator.read` permission. Failures return `{ error }` with
    GitHub `statusCode` (404 not found, 429 rate limited, 502 upstream or network
    failure), a safe `message`, optional absolute `retryAtMs`, and
    `credentialConfigured`. Older hosts lack this method.

    **`withUserProfileIdentity({ profileId, emails, githubAccountIds }, run)`**
    checks up to 500 email aliases and up to 500 positive numeric GitHub account
    IDs against the profile, with `users.list` / `operator.read` permission. The
    callback receives a synchronous `assertCurrent()`; call it with your own
    authorization check in the final commit guard and right before an external
    mutation. Moving a selected alias away and back, merging the profile, an
    unsettled profile change, or a selected account ID leaving the profile
    invalidates the check. This checks identity only and grants no permission.

  </Accordion>
  <Accordion title="api.runtime.nodes">
    List connected nodes and invoke a node-host command from Gateway-loaded plugin code or from plugin CLI commands. Use this when a plugin owns local work on a paired device, for example a browser or audio bridge on another Mac.

    ```typescript
    const controller = new AbortController();
    const { nodes } = await api.runtime.nodes.list({ connected: true });

    const result = await api.runtime.nodes.invoke({
      nodeId: "mac-studio",
      command: "my-plugin.command",
      params: { action: "start" },
      timeoutMs: 30000,
      signal: controller.signal,
    });
    ```

    Cancellation through `signal` reaches the node-host command handler as
    `context.signal`. `nodes.list(...)` includes each connected node's
    `nodePluginTools` descriptors; a node can replace them with
    `node.pluginTools.update`. In plugin CLI commands this runtime calls the
    configured Gateway over RPC. Normal node pairing, command allowlists, plugin
    node-invoke policies, and node-local handling still apply.

    <Warning>
    The optional `scopes` field requests Gateway operator scopes for the invocation, such as `operator.admin`. Only bundled and trusted official plugins can use it. Inside an authenticated Gateway request, `openDuplex` never exceeds the caller's scopes.
    </Warning>

    **Binary channels.** Trusted plugins running inside the Gateway can open a
    connection-scoped binary channel with `nodes.openDuplex(...)`. Plugin CLI
    runtimes reject it. It uses the same checks as `nodes.invoke`.

    ```typescript
    const controller = new AbortController();
    const channel = await api.runtime.nodes.openDuplex({
      nodeId: "paired-node",
      command: "my-plugin.image-bridge",
      params: { format: "png" },
      timeoutMs: 30000,
      maxMessageBytes: 4 * 1024 * 1024,
      signal: controller.signal,
    });

    const unsubscribe = channel.onMessage((message: Uint8Array) => {
      console.log("Received one complete binary message:", message.byteLength);
    });

    try {
      await channel.send(Uint8Array.of(1, 2, 3));
      const result = await channel.closed;
    } finally {
      unsubscribe();
      channel.close();
    }
    ```

    `openDuplex` accepts the same inputs as `nodes.invoke`, plus:

    | Option                        | Default           | Limit                                                                                                      |
    | ----------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------- |
    | `maxMessageBytes`             | 100 MiB           | Can be reduced, never above 100 MiB.                                                                       |
    | `maxOutstandingDeliveryBytes` | `maxMessageBytes` | Total size of messages whose async listeners have not settled. At least `maxMessageBytes`, at most 100 MiB. |

    - Register the single message listener right after `openDuplex` resolves. Until then, OpenClaw buffers at most eight messages and 1 MiB total; exceeding either closes the invocation.
    - A listener error, caller abort, `close()`, node disconnect, pairing change, plugin reload, or Gateway shutdown closes the channel and cancels node work. Channels do not reconnect.
    - `channel.closed` resolves with the command result or rejects with the node, authorization, transport, or cancellation error.

    The node plugin declares `duplex: true`, or `duplex: "optional"` when the
    command also supports unary calls. Choose binary behavior from an explicit
    request parameter, not from the presence of I/O:

    ```typescript
    api.registerNodeHostCommand({
      command: "my-plugin.image-bridge",
      duplex: true,
      async handle(_paramsJSON, io) {
        if (!io?.frames) {
          throw new Error("Framed node command I/O is unavailable.");
        }

        const frames = io.frames;
        return await new Promise<string>((resolve, reject) => {
          frames.onMessage((message) => {
            void frames.send(message).then(() => resolve('{"ok":true}'), reject);
          });
          io.signal.addEventListener(
            "abort",
            () => reject(new Error("Node command was canceled.")),
            { once: true },
          );
        });
      },
    });
    ```

    Register `frames.onMessage(...)` before sending; `openDuplex` resolves only
    after the node's listener exists. Terminal-style commands can still use the
    raw `emitChunk` and `onInput` helpers. Interactive commands using
    `runNodePtyCommand` from `openclaw/plugin-sdk/node-host` can pass an
    `assertCurrent` callback, checked right before spawning.

    **Node-invoke policies.** Set `agentTool.defaultPlatforms` for non-dangerous
    node-hosted agent tools that should be allowlisted by default; omit it when
    operators must opt in with `gateway.nodes.commands.allow`. Dangerous commands
    should register a policy with `api.registerNodeInvokePolicy(...)`. It runs in
    the Gateway after allowlist checks and before forwarding, for every call path.

    - The policy receives the node's advertised `commands` and optional `caps`. Check them, then dispatch through the supplied `invokeNode` callback.
    - Context can include `runId` and `toolCallId`. Neither grants permission. Never read the call ID from the idempotency key or tool arguments.
    - `ctx.approvals.request(...)` returns the approval ID and decision, plus `reviewerId` when an authenticated person decided. After escaping, a `title` over 80 characters or a `description` over 512 is shortened in the middle with a `…[N chars hidden]…` marker.
    - A policy for `mcp.tools.call.v1` can provide `allowLocalMcpTool({ nodeId, server, tool, pluginConfig })`. Returning `true` lets that tool run on the same node without the Gateway handler.
    - `allow-always` is a single decision unless the policy declares `standingApproval: { kind: "placement", scope: "<capability>" }`. That allows later launches of a high-risk command on the same managed placement, node pairing, environment owner, workspace, and capability scope, for at most 30 days and never across a Gateway restart. Use a stable scope that contains no request content. Do not opt in when the target or arguments must match exactly.

    **Node startup.** A node command may declare `prepare(context)` for async
    native startup, awaited once before connecting to the Gateway. On an expected
    failure, keep an unavailable state and let `isAvailable` hide the commands;
    throwing aborts node startup. Use `watchAvailability` for later changes (its
    cleanup callback may return a promise) and `onDisconnect` for cleanup.

  </Accordion>
</AccordionGroup>

## Gateway service events

Gateway-hosted services receive these optional context members. Non-Gateway
hosts and older hosts omit them, so feature-detect each one.

| Member                                                             | Use                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.invokeNode?.()`                                               | Invoke the service's own registered node commands with the service's authority, so a read-only request need not hold `operator.write`. Authorize the public operation first. Node pairing, command grants, and path policies still apply. `api.runtime.nodes.invoke` keeps the caller's authority. |
| `ctx.openNodeDuplex?.()`                                           | The same framed channel for the service's own `duplex` commands. An optional `assertCurrent` callback runs before dispatch and each frame.                                                                                                                                                         |
| `ctx.getCron?.()`                                                  | Cron handle; see below.                                                                                                                                                                                                                                                                            |
| `ctx.mcpEvents?.prepareSource(...)`                                | MCP-backed event sources; see below.                                                                                                                                                                                                                                                               |
| `ctx.gatewayEvents?.onSessionsChanged(...)`                        | React after the Gateway broadcasts `sessions.changed`.                                                                                                                                                                                                                                             |
| `ctx.serviceHealth?.reportFailure(error)` and `clearFailure()`     | Report later failure and recovery of background work.                                                                                                                                                                                                                                              |
| `ctx.internalDiagnostics` (trusted official diagnostics exporters) | `getRuntimeIdentity?.()` returns `processInstanceId` and optional `buildId`. `onEvent(listener, filter?, options?)` delivers events, trust metadata, and a frozen private-data object; pass `{ includePrivateData: false }` to receive an empty one.                                               |

**Cron.** The handle has `list`, `add`, `update`, `remove`,
`removeStaleJobFamily`, and:

- `enqueueRun(id, mode)` for service-owned work through the normal cron queue. Use `"if-enabled"` to run immediately without overriding a disabled job.
- `await cron.isEnabled()` returns whether automatic scheduling is enabled, including the `OPENCLAW_SKIP_CRON` override. Job CRUD still works when it is disabled.
- `readEventSources()` returns `jobId`, `sourceIdentity`, `enabled`, and source `options` for the plugin's own Automation event sources.
- `runEvent(id, input)` takes the event envelope and an ingress claim token, and returns `transferred` with a run receipt, `pending` when busy, paused, or stopped, or `invalidated` for a retired source. Do not mark a pending event complete.

Operations that need an agent owner reject with code `AGENT_SELECTION_REQUIRED`
when none resolves. Pass an explicit `agentId` or configure
`agents.defaults.systemAgent.agentId`. A handle is valid for one service lifetime
and one scheduler; call `ctx.getCron()` again after a replacement.

**MCP-backed sources.** `ctx.mcpEvents?.prepareSource({ jobId, sourceIdentity,
serverName })` resolves the job creator and configured MCP account. The job must
belong to the calling plugin and reference that server in `options.server`.
External plugins can use it; callers cannot supply a principal or credentials.

Keep one prepared handle per webhook binding. It exposes opaque account and
principal IDs, `revalidate()`, `assertCurrent()`, bounded profile requests,
`unsubscribe(signal)`, and `dispose()`. Await `revalidate()` before accepting a
callback or dispatching a queued event, then pass `assertCurrent` to ingress and
`runEvent`. Logout, authorization loss, replacement, or a changed server URL
retires the handle. The first subscribe fixes the webhook identity; renewals must
use it. `unsubscribe(signal)` removes only that webhook and cannot be restored
after a restart. Use [service scheduling](#service-scheduling) for renewal and
backoff.

Requester connection resolvers receive `requireLiveAuthority: true` for these
consumers. Return an `authority` object with `url` and `headers`: a non-secret
`authorizationId`, `assertCurrent()`, async `revalidate()`, and `dispose()`. The
ID must survive refresh and restart but change after disconnect or replacement.
Use error code `MCP_AUTHORIZATION_RETIRED` for permanent loss and
`MCP_AUTHORIZATION_UNAVAILABLE` for a temporary failure, which keeps pending work
waiting. Credential-only resolvers cannot authorize durable Events.

**Start, stop, and reload.** Release in `stop()` exactly what each start acquired;
see [Plugin lifecycle and cleanup](/plugins/sdk-runtime#plugin-lifecycle-and-cleanup).
`stop()` runs at most once per start, and a cleanup failure is recorded, not
retried. If a replacement fails, the Gateway may call `start()` again on the
previous service, so recreate released resources and reset per-start flags. Full
plugin replacement also runs `gateway_stop` and `gateway_start`; a service-only
config reload does not.

Declare `reload: { configPrefixes: ["myConfig.service"] }` to restart a service
with the new `ctx.config` after a matching change. Equal or narrower restart or
no-op policies take precedence. Failed cleanup or startup triggers Gateway
recovery.

```typescript
let unsubscribeSessionsChanged: (() => void) | undefined;

api.registerService({
  id: "session-index",
  start(ctx) {
    unsubscribeSessionsChanged = ctx.gatewayEvents?.onSessionsChanged((event) => {
      // event: { sessionKey, agentId?, label?, displayName?, reason?, phase? }
      // refreshSession is your plugin's own handler, not an SDK export.
      refreshSession(event.sessionKey);
    });
  },
  stop() {
    unsubscribeSessionsChanged?.();
    unsubscribeSessionsChanged = undefined;
  },
});
```

The payload is a change notice; await `api.runtime.agent.session.getSessionEntryAsync(...)`
for the full entry. The synchronous `getSessionEntry` is deprecated through 2026-12-31; see the
[session reader migration](/plugins/sdk-migration/sqlite-async#session-reads-and-inbound-envelopes).

Startup failures from a returned promise are recorded automatically. Return the startup promise when
the service is unusable until it settles. A service that starts required work in the background must
report through its health reporter:

```typescript
// startIndexWorker and stopIndexWorker are your plugin's own background-work
// helpers, not SDK exports.
api.registerService({
  id: "index-worker",
  start(ctx) {
    void startIndexWorker().then(
      () => ctx.serviceHealth?.clearFailure(),
      (error) => ctx.serviceHealth?.reportFailure(error),
    );
  },
  stop() {
    stopIndexWorker();
  },
});
```

## Publication-reader device admission

`openclaw/plugin-sdk/gateway-runtime` exports
`prepareGatewayPublicationReaderV1(request)` for a registered publication reader.
It returns the authenticated `deviceId` and an `assertCurrent()` guard, not a
person profile or reusable credential. Call the guard after awaited source reads
and right before returning data.

The host admits the connection only with a signed paired-device handshake and an
existing operator token whose stored and requested scopes are both exactly
`["operator.session-share.read"]`. These connections can call only registered
methods with that exact scope and `profileAccess: "independent"`. The scope alone
publishes nothing: the source plugin must authorize the device against its own
publication grant and apply its group and person selection before each disclosure.

### Existing named reader identity

`loadGatewayReaderIdentityV1(identityKey)` from
`openclaw/plugin-sdk/gateway-runtime` reads a preprovisioned signing identity from
host credential storage. Empty, whitespace-padded, and `primary` keys are
rejected, and missing identities throw; it never creates a device. Pass the
identity to `GatewayClient` with an explicit device token. It is signing
material, not authorization; never expose its private key.
