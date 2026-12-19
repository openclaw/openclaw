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
`PluginServiceSchedulerV1` from `openclaw/plugin-sdk/plugin-entry` when naming
these contracts. `OpenClawPluginService` and `OpenClawPluginServiceContext`
still work; their scheduler field is optional. The Gateway supplies a scheduler
to both versions.

`schedule` accepts an absolute `atMs` or a relative `delayMs`. Scheduling an
existing ID in the same scope replaces its pending run; other services and child
scopes can reuse the ID. `mode: "earliest"` keeps the earlier pending deadline.
`everyMs` schedules the next run after the callback settles and skips missed
periods. Return the callback's async work so shutdown can wait for it. The host
reports callback errors. The returned handle's `cancel()` stops future runs, and
`stop()` also waits for a running callback.

Use `scheduler.scope()` for a shorter lifetime, such as a connection or watcher.
`beginClose()` aborts its signal and cancels pending work; `await stop()` also
waits for running work and nested scopes. Closing a child does not affect its
parent or siblings; closing the service closes all child scopes. `schedule` and
`scope` throw after closure. Do not await a scope's `stop()` from its own
callback.

On shutdown, the host stops scheduling, aborts the signal, then calls the
service's stop hook, and waits for both the hook and scheduled work. The plugin
still owns reconnection, sockets, watchers, and flushing pending writes: stop
transports and flush in the order you need, then await the child scope's
`stop()` before closing resources it uses. Pass the signal to cancellable
operations. Scheduled jobs are not persisted.

Service startup, including config-only restarts, has a five-second budget. If
startup exceeds it, the host reports a health failure and stops scheduling; the
service's stop hook runs once after startup finally settles. Native work is not
force-killed. Reload the plugin to retry a timed-out service.

Channel Gateway adapters opt in with `apiVersion: 2`. Their `startAccount` and
`stopAccount` callbacks receive `ChannelGatewayContextV2`, including the
required account scheduler. Import that context and `ChannelGatewayAdapterV2`
from `openclaw/plugin-sdk/channel-contract`. Version 1 adapters get an optional
scheduler. Scheduled work finishes before an account stops.

`ChannelPlugin<Account, Probe, Audit>` and `createChatChannelPlugin` default to
the version 1 adapter. Use `ChannelPlugin<Account, Probe, Audit, 2>` or the
fourth `createChatChannelPlugin` type argument for version 2. Inline
`api.registerChannel` registrations infer the context from `apiVersion`.

Published factories whose older signatures did not accept a scheduler can call
`resolvePluginServiceScheduler` from `openclaw/plugin-sdk/runtime` in their
version 1 adapter and delegate to the version 2 implementation. It accepts an
explicit handle or uses the current service, account, or CLI lifetime, and
rejects when none is active. New factories should require the handle.

CLI callbacks use the scheduler of the plugin instance that registered the
command, without the initiating request's authority. A command that serves a
runtime must stay pending until that runtime closes.

One-shot diagnostics exporters use the CLI host scheduler. When export is
enabled without it, startup reports an error and the agent command continues.

## Gateway and node namespaces

### Request authority

A Gateway-authenticated HTTP route or registered operator RPC handler can call
`getGatewayRequestAuthorityV1()` from `openclaw/plugin-sdk/gateway-request-authority`.
It returns the request's scopes, an optional client IP, and the plugin ID of any
access grant the caller's role requires. `personProfileId` identifies an
authenticated individual; use `attributionProfileId` for display. Shared
credentials can carry Gateway owner attribution.

`authority.assertCurrent()` checks that the handler and caller are still
current. Credential rotation and policy edits apply from the next HTTP request.
An operation tied to a grant can call `authority.assertCurrent(pluginId)`,
including right before a synchronous commit; `await authority.revalidate(pluginId)`
also waits for the transport's check. A mismatched or ended grant rejects. A
nested plugin RPC inherits the HTTP caller. Outside a handler the getter returns
`undefined`, and retained guards expire when the handler settles.

### Session control

Gateway handler context does not expose `chatAbortControllers` or
`chatQueuedTurns`; reading either fails with code `PLUGIN_CAPABILITY_REMOVED`.

An authenticated plugin handler can compose existing Gateway methods through
`dispatchGatewayMethod` from `openclaw/plugin-sdk/gateway-method-runtime` when its manifest declares
`contracts: { gatewayMethodDispatch: ["authenticated-request"] }`. The call
keeps the current client and its scopes. Use `chat.send` for input, `chat.abort` with `{ sessionKey, runId? }`
for chat cancellation, `sessions.abort` with `{ key, runId?, clearQueued? }` for
session cancellation, and `agent.wait` to await a run. There is no public
controller mutation API.

After `sessions.catalog.resolve` returns a destination, use
`sendToResolvedSession({ target, message, idempotencyKey })` from the same SDK
subpath. Pass the returned `{ sessionKey, sessionId }` as `target`; the Gateway
checks that the key still belongs to that session. The helper returns
`accepted` when the request started or is already in flight, `forbidden` when
the caller lacks permission, and `unconfirmed` when the outcome is unknown. Use
the same idempotency key when retrying an unconfirmed send.

For status displays, use `sessions.list`. Bundled or trusted official plugins can
also use `api.runtime.gateway.request(...)`, `readSessionFacts(...)`, and
`subscribeSessionChanges(...)`, described below. A run ID is not permission to
change or cancel work.

Consumers of `context.createAgentTurnFacade` receive a start owner through
`onStartOwner`. Its observation has an optional nullable `startDeadlineAtMs`
(which replaces `expiresAtMs`): a number is the execution-start deadline, `null`
means no finite deadline, and absent means none is known yet. An absent
observation means the owner is no longer current. Once `executionStarted` is
true, stop watching. See the
[migration details](/plugins/sdk-migration#agent-turn-start-observation).

### Owning a child follow-up completion

A trusted plugin that already durably owns its own child's follow-up notice can
pass `{ completionOwner: "caller" }` to
`api.runtime.gateway.request("tools.invoke", params, options)`, with
`params.name: "sessions_send"`, the canonical requester `params.sessionKey`, and
the canonical child `params.args.sessionKey`. Other methods, other tools, or an
invalid `completionOwner` value throw before dispatch.

The option applies only to that call, not nested requests. The child session
must be recorded as created by this plugin; send permission or a trusted install
does not count. Otherwise, including after the session is recreated at the same
key, native delivery is used. Check the returned delivery status. Keep the
obligation across restarts and submit the notice through
`system.enqueueSessionEvent` with a stable `idempotencyKey`; that receipt does
not acknowledge the child's result.

### Session resource methods

Require a Gateway version that supports read mode before registering this descriptor.
Older Gateways reject the declaration during method registration. For external
plugins that require read mode, set [`openclaw.install.minHostVersion`](/plugins/manifest/package-json)
to the first compatible release so older hosts skip the plugin. If you also
support older hosts, leave the viewer method disabled there. Never substitute
a write grant for a missing read grant.

For a viewer, register a read method and use the authenticated caller's existing
session access. The Gateway checks the role, agent and session visibility,
including invitation requirements.

```typescript
api.registerGatewayMethod("my-plugin.session.view", handleView, {
  scope: "operator.sessions.read",
  sessionAccess: { mode: "read" },
});
```

Use `retain()` for ongoing reads, check it before sending each update and
release it on disconnect. Read access cannot be detached with `retainSession()`
or used to start a fork. Keep edits on a separately authorized write method.
The plugin remains responsible for any external service permissions.

For a writer:

```typescript
api.registerGatewayMethod("my-plugin.session.open", handleOpen, {
  scope: "operator.write",
  sessionAccess: { mode: "write", allowOwnSessionScope: true, requiredTool: "my_tool" },
});
```

This requires an authenticated profile, an existing top-level `sessionKey`,
and a matching `agentId` when supplied. Session sharing rules apply.
`allowOwnSessionScope` also admits `operator.sessions.write` for the caller's
own session only. `requiredTool` checks the session's tool policy and an agent
run's tool limits; agent callers are limited to their own conversation. Sessions
with locked model selection are not supported with `requiredTool`.

The handler receives `sessionAccessAuthority`. Call `assertCurrent()` around
awaited work and right before effects. The handle closes when the handler
finishes.

Call `retain()` during the handler for a longer-lived borrow tied to the
original person, with `signal`, `assertCurrent()`, and `release()`, for example
for an interactive viewer. Call `retainSession()` for a resource shared by
separately authorized collaborators; it checks only that the session was not
reset, deleted, or replaced, and authorizes nothing. Release every borrow on
failed startup, replacement, and service cleanup.

`sandboxRequired` reports whether the session or role requires a sandbox.
Provide a compliant backend or report that yours is unsupported; this flag does
not sandbox a Gateway-hosted process.

For tool presentation, `readGatewayToolOperatorScopes()` from
`openclaw/plugin-sdk/agent-harness-runtime` returns a copy of the current
operator's scopes, or `undefined` for system and local calls. It grants nothing;
the Gateway method still authorizes the request.

### Person access lifetimes

`api.registerGatewayAccessPolicy({ authorize })` adds a plugin-owned check to
authenticated person access. The callback receives the current config and the
primary profile's ID, email aliases, optional verified `githubAccountIds`, the
assigned role, and `requiredByRole` (whether the person's effective role binds
this plugin). Display logins and public email do not count as verified accounts.
Return `undefined` when the policy does not apply to that person. Otherwise
return `{ assertCurrent, signal }`. For an explicit role binding, return
`undefined` when the required grant is absent, or deny with an already-aborted
signal. Throw only when the policy cannot be evaluated.

A named Gateway role can set `accessPolicyPlugin` to your plugin ID. That role
then requires a current authority from your policy, even when the plugin cannot
load; `undefined` does not satisfy it. Other roles and the Gateway owner are
unaffected.

`assertCurrent` must check the access source right before an action. Abort the
returned native `AbortSignal` when the source expires or is revoked, including
on plugin service shutdown. An ended source stays ended even if a new grant is
created; a renewal may extend an uninterrupted one. Initialize the source before
accepting person access. Plugin unload also ends captured access.

An error thrown by the assertion refuses the operation without revoking the
person or their runs. When the policy cannot be evaluated, the Gateway returns
`UNAVAILABLE` with `details.code: "OPERATOR_ACCESS_UNAVAILABLE"`, which is
retryable before dispatch; after dispatch the response warns that the action may
have completed and is not retried automatically. HTTP returns 503 in both cases,
and closes an already-started response instead of presenting partial data as
complete.

The Gateway applies the returned authority to the person's WebSocket and HTTP
requests, and to commands from a linked channel sender. Linked administrators
must satisfy the same policy. Revoking a grant ends authority for commands
already admitted; a replacement grant applies only to new ones. Explicitly
configured command owners are unaffected. A transport disconnect is not a
revocation. Do not infer a person's authority from a session's creator, display
name, or sandbox state. Shared-secret system authority is not subject to person
policies.

### Durable person access grants

A policy that supports deferred shared publication returns a stable UUID as
`grantId` on its authority and implements
`resume({ config, profile, requiredByRole, grantId })`. The Gateway stores only
the plugin ID and grant ID with the request, not the callback, signal,
credentials, or email aliases. Moving one of the person's original email aliases
to another profile ends that authority, even if the alias moves back.

`resume` must check that exact grant, even when the person's current role would
be exempt. Return the current authority while it is active, and `undefined` only
when it has definitely ended, is absent, or was replaced. Throw while the service
is starting or state is unavailable, so the request stays pending. A renewal can
keep the UUID only if it commits before the old grant expires; reinviting after
expiry or revocation needs a new UUID.

After resuming, the Gateway calls `assertCurrent` before effects instead of
resuming again; other policies are still checked on each assertion.

Policies without `grantId` support still control live access but cannot back a
restartable shared publication request. Shared publication supports one
governing grant. A policy that newly applies requires fresh publication
admission.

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

    Requests default to `operator.write` scope. Trusted plugins can request a method-specific scope,
    such as `operator.approvals` for `plugin.approval.request`, in the third argument; it never
    exceeds an authenticated caller's scopes. Calls from other plugins are rejected. Failed methods
    throw a `GatewayClientRequestError` with structured `details`, retry metadata, and the Gateway
    error code. Call `isAvailable()` first from tools that can also run in standalone agent processes.

    Pass `signal` in the request options, for example the signal from an agent tool's `execute`
    callback, to cancel the request and handler work. Cancellation does not undo committed effects.

    `await api.runtime.gateway.openPluginPanel({ panelId, sessionKey, agentId })`
    opens this plugin's registered native session panel in the Control UI
    browser that requested the current action or agent turn. User-installed
    plugins can also call it. It uses the caller's `operator.write` authority
    and rejects after plugin unload, caller revocation, or disconnect.
    `{ ok: true }` confirms the command was delivered, not that the panel
    finished loading. Native UI must be enabled and the panel registered.

    `await api.runtime.gateway.readSessionFacts({ sessionKeys })` reads at most
    40 sessions and returns `{ sessions, warnings? }`. Each session includes its
    key, identity, agent, title, message preview (up to 400 characters, not
    secret-masked), run state (`active`, `idle`, or `failed`), optional observer
    digest (health, headline, assessment, revision), pull-request numbers and
    states, archive state, and last activity time. `pullRequestsUnavailable`
    distinguishes unknown PR state from an empty list. Caller authority and
    session visibility apply, and incognito sessions are omitted. Pass
    `confirmAbsence: true` to check missing keys against the session store;
    only callers with unrestricted session visibility receive
    `confirmedAbsentSessionKeys`. Otherwise an omitted key does not prove
    absence. Facts return without waiting for Git or transcript enrichment, so
    previews can be missing at first and PR snapshots refresh in the background.
    Use `api.runtime.gateway.subscribeSessionChanges` to reread a `sessionKey`
    when its facts change, and call the returned unsubscribe function when
    finished. Changes with `factsInvalidated: "category"` affect only session
    categories.

    `await api.runtime.gateway.appendAgentMessage({ sessionKey, agentId?, text, mentions?, idempotencyKey })`
    adds one agent-authored message to an existing session without running the
    model. Bundled or trusted official plugins can call it only while handling
    an authenticated person's Gateway request, for a session that person can
    write. The text is normalized like typed chat input. `mentions` select
    `@label` spans; each mentioned person gets an Inbox entry with the caller as
    sender, as for a typed mention. A retry with the same `idempotencyKey`
    returns the original message with `replayed: true`.

    Use `api.runtime.gateway.notifyPage` in a signed-in user's request to
    mention someone and link the Inbox **Open** action to your plugin's page.
    Both bundled and user-installed plugins can call it.

    ```typescript
    await api.runtime.gateway.notifyPage({
      sessionKey,
      profileId,
      page: { id: "report", params: { reportId } },
      idempotencyKey: requestId,
    });
    ```

    The caller needs write access to the conversation; mention someone who can
    already read it. No model runs, and the caller is the Inbox sender. If the
    message posts but the Inbox entry fails, `notifyPage` rejects; retry with the
    same key, recipient, and page to finish delivery without a duplicate.

    Use your registered Control UI page ID and short string parameters.
    Recipients can see the parameters in the Inbox and URL, so pass references
    only and check access when the page loads its content.

    `api.runtime.gateway.withSessionFacts(select, async (snapshot) => result)`
    selects session facts with the same filters as the session list, without
    pagination: agent, archive, automation, subagent, activity, and person
    (including the people facet). Use `sessionKeys` for an exact selection
    (an empty array selects nothing), `group` for a sidebar group (empty string
    for ungrouped sessions), `projectId` for a linked project, and
    `titleContains` for case-insensitive title matching. Filters combine.
    Unchanged facts keep object identity across reads, and `revision` changes
    when content, activity, or a retry deadline changes. Human readers receive a
    stable opaque `scope` for their query and access; other callers receive
    `undefined`. The scope is not authority: the caller is rechecked after the
    callback settles. Use the results only inside the callback.

    Rows include `isMain`. Rows whose facts failed to load keep their roster
    fields with an `unavailable` reason, so you can show previous facts.
    Missing or hidden sessions are omitted, and `missingSessionKeys` lists them so
    you can drop cached facts. PR facts retry from 60 seconds up to 15 minutes
    and keep the last confirmed list with `pullRequestsStale: true`. Session and
    PR text is not secret-masked. `activityExpiresAt` and `retryAt` give the next
    deadlines; no polling timer is created. Remove these selection-only fields
    before returning facts in another public response.

    `await api.runtime.gateway.resolveGitHubAccount({ login, signal? })` resolves a
    public GitHub login to `{ accountId, login }` with the Gateway's configured
    GitHub API credential, never anonymously. Bundled and trusted official
    plugins need `users.list` / `operator.read` permission. Failures return
    `{ error }` with GitHub `statusCode` (404 not found, 429 rate limited, 502
    upstream or network failure), a safe `message`, optional absolute
    `retryAtMs`, and `credentialConfigured`. Cancellation and authority failures
    reject. Older hosts lack this method; require an update instead of
    implementing your own lookup.

    `await api.runtime.gateway.withUserProfileIdentity({ profileId, emails, githubAccountIds }, run)`
    checks up to 500 email aliases and up to 500 positive numeric GitHub account
    IDs against the profile, with `users.list` / `operator.read` permission. The
    callback receives a synchronous `assertCurrent()`; call it with your own
    authorization check in the final commit guard and right before an external
    mutation. Moving an alias away and back, merging the profile, an unsettled
    profile change, a selected account ID leaving the profile, or the caller
    closing invalidates the check. Unselected aliases can change freely.
    Assertions reject after the callback settles. This checks identity only; it
    grants no permission and cannot roll back an external mutation.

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

    Pass the agent tool or request `AbortSignal` as `signal` when the caller can
    be cancelled. Cancellation reaches the node-host command handler as
    `context.signal`.

    Gateway-loaded plugins can open a connection-scoped binary channel to a
    registered node-host command with `nodes.openDuplex(...)`:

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

    `openDuplex` accepts the same node, command, parameters, timeout,
    idempotency key, session key, caller signal, and requested scopes as
    `nodes.invoke`, plus optional `maxMessageBytes` and
    `maxOutstandingDeliveryBytes` limits:

    | Option                        | Default           | Limit                                                                                     |
    | ----------------------------- | ----------------- | ----------------------------------------------------------------------------------------- |
    | `maxMessageBytes`             | 100 MiB           | Can be reduced, never above 100 MiB.                                                      |
    | `maxOutstandingDeliveryBytes` | `maxMessageBytes` | Total size of messages whose async listeners have not settled. At least `maxMessageBytes`, at most 100 MiB. |

    Callers always send and receive complete `Uint8Array` messages, and
    concurrent sends keep message boundaries.

    Register the single message listener right after `openDuplex` resolves.
    Until then, OpenClaw buffers at most eight messages and 1 MiB total;
    exceeding either closes the invocation. The unsubscribe callback removes the
    listener. Listeners may return `Promise<void>`. A listener error, caller
    abort, `close()`, node disconnect, pairing change, plugin reload, or Gateway
    shutdown closes the channel and cancels node work. Command completion and
    `channel.closed` wait for listeners already running. `close()` can be called
    repeatedly; other methods reject after closure. `channel.closed` resolves
    with the command result or rejects with the node, authorization, transport,
    or cancellation error. Channels do not reconnect.

    The node plugin declares `duplex: true` and registers a message listener
    through framed command I/O. Use `duplex: "optional"` when the command also
    supports unary calls. Choose binary behavior from an explicit request
    parameter, not from the presence of I/O:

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
    raw `emitChunk` and `onInput` helpers.

    Interactive commands using `runNodePtyCommand` from `openclaw/plugin-sdk/node-host`
    can pass an `assertCurrent` callback, checked with the abort signal right
    before spawning.

    `openDuplex` is available only to trusted plugins running inside the
    Gateway; plugin CLI runtimes reject it. It uses the same pairing, command
    allowlist, plugin policy, approval, and authorization checks as
    `nodes.invoke`.

    `nodes.list(...)` includes each connected node's `nodePluginTools`
    descriptors when it exposes plugin or MCP-backed tools. They disappear when
    the node disconnects, and a node can replace them with
    `node.pluginTools.update`.

    Inside the Gateway this runtime is in-process. In plugin CLI commands it calls the configured Gateway over RPC, so commands such as `openclaw googlemeet recover-tab` can inspect paired nodes from the terminal. Node commands still go through normal Gateway node pairing, command allowlists, plugin node-invoke policies, and node-local command handling.

    With execution identity auditing enabled, these checks are recorded as
    enforced decisions. A policy that returns without calling `invokeNode` leaves
    the action unknown; a successful plugin result does not prove the node action
    happened.

    Plugins that expose node-hosted agent tools can set `agentTool.defaultPlatforms` for non-dangerous commands that should be allowlisted by default. Omit it when operators must opt in with `gateway.nodes.commands.allow`. Dangerous node-host commands should register a node-invoke policy with `api.registerNodeInvokePolicy(...)`; the policy runs in the Gateway after command allowlist checks and before the command is forwarded to the node, so direct `node.invoke` calls, node-hosted plugin tools, and higher-level plugin tools share the same enforcement path.

    A node-invoke policy receives the node's advertised `commands` and optional
    `caps`. Check them, then dispatch through the supplied `invokeNode`
    callback, which rechecks the connection and pairing.

    The policy context can include `runId` and `toolCallId` from the runtime;
    `toolCallId` is absent when only a turn credential is available. Never read
    the call ID from the idempotency key or tool arguments. Neither ID grants
    permission.

    `ctx.approvals.request(...)` returns the approval ID and decision, plus
    `reviewerId` when an authenticated person decided (not for a reused grant).
    After escaping, a `title` over 80 characters or a `description` over 512 is
    shortened in the middle with a `…[N chars hidden]…` marker. Escaped text over
    16 KiB is first cut to its start.

    A policy for `mcp.tools.call.v1` can provide
    `allowLocalMcpTool({ nodeId, server, tool, pluginConfig })`. Returning `true`
    lets that tool run on the same node without the Gateway handler.

    `allow-always` is a single decision unless the policy declares `standingApproval: { kind: "placement", scope: "<capability>" }`. That allows later launches of a high-risk command on the same managed placement, node pairing, environment owner, workspace, and capability scope, for at most 30 days and never across a Gateway restart. Use a stable scope that contains no request content. Do not opt in when the target or arguments must match exactly.

    A node command may declare `prepare(context)` for async native startup. The
    node host awaits it once, before connecting to the Gateway; plugin
    registration stays synchronous. On an expected failure, keep an unavailable
    state and let `isAvailable` hide the commands; throwing aborts node startup.
    Use `watchAvailability` for later changes and `onDisconnect` for cleanup.
    The cleanup callback returned by `watchAvailability` may return a promise,
    which node shutdown awaits.

    <Warning>
    The optional `scopes` field requests Gateway operator scopes for the invocation, such as `operator.admin`. Only bundled and trusted official plugins can use it. Inside an authenticated Gateway request, `openDuplex` never exceeds the caller's scopes.
    </Warning>

  </Accordion>
</AccordionGroup>

## Gateway service events

Gateway-hosted services can use `ctx.invokeNode?.()` for their own registered
node commands. It runs as the service, so a read-only document request can fetch
a remote file without granting its caller `operator.write`. Authorize the public
operation first. Node pairing, command grants, and plugin path policies still
apply. It accepts no caller-selected scopes and stops when the service stops.
`api.runtime.nodes.invoke` keeps the caller's authority.

`ctx.openNodeDuplex?.()` opens the same framed binary channel for the service's
own commands registered with `duplex: true` or `duplex: "optional"`, with the
same policy and lifetime as `invokeNode`. An optional `assertCurrent` callback
runs before dispatch and each frame. Stopping the service closes open channels.

Gateway-hosted services also receive `ctx.getCron?.()` with `list`, `add`,
`update`, `remove`, and `removeStaleJobFamily`. Non-Gateway hosts omit it.

Cron operations that need an agent owner reject with error code
`AGENT_SELECTION_REQUIRED` when none resolves. Pass an explicit `agentId` or
configure `agents.defaults.systemAgent.agentId`. Optional background services
can match this `code` (not the message) to defer creation.

Service cron handles also expose `enqueueRun(id, mode)` for service-owned work,
using the normal cron queue with the service's authority. Use `"if-enabled"` to
run immediately without overriding a disabled job. Calls reject when the
service stops or the scheduler is replaced. Older hosts lack this method.

Service cron handles also expose `readEventSources()` and `runEvent(id, input)`
for the plugin's own Automation event sources. Snapshots contain `jobId`,
`sourceIdentity`, `enabled`, and the source `options`, not credentials.
`runEvent` takes the event envelope and an ingress claim token, and returns
`transferred` with a run receipt, `pending` when busy, paused, or stopped, or
`invalidated` for a retired source. Do not mark a pending event complete or treat
a busy result as executed.

For MCP-backed sources, `ctx.mcpEvents?.prepareSource({ jobId, sourceIdentity,
serverName })` resolves the job creator and configured MCP account. The job must
belong to the calling plugin and reference that server in `options.server`.
External plugins can use it; callers cannot supply a principal or credentials.
Keep one prepared handle per webhook binding. It exposes opaque account and
principal IDs, `revalidate()`, `assertCurrent()`, bounded profile requests,
`unsubscribe(signal)`, and `dispose()`. Await `revalidate()` before accepting a
callback or dispatching a queued event, then pass `assertCurrent` to ingress and
`runEvent`. A credential refresh keeps the handle valid; logout, authorization
loss, replacement, or a changed server URL retires it.

The first subscribe fixes the webhook identity; renewals must use it.
`unsubscribe(signal)` stops new subscribes, waits for one in flight, and removes
only that webhook. It cannot be restored after a restart. Dispose the handle
after cleanup; otherwise the remote lease expires on its own.

Requester connection resolvers receive `requireLiveAuthority: true` for these
consumers. Return an `authority` object with `url` and `headers`: a non-secret
`authorizationId`, `assertCurrent()`, async `revalidate()`, and `dispose()`.
The ID must survive refresh and restart but change after disconnect or
replacement, even when the same requester reconnects. Use error code
`MCP_AUTHORIZATION_RETIRED` for permanent loss and
`MCP_AUTHORIZATION_UNAVAILABLE` for a temporary failure, which keeps pending work
waiting. Credential-only resolvers work for ordinary tools but cannot authorize
durable Events. Missing host support never falls back to operator or shared
credentials.

Use [version 2 service scheduling](/plugins/sdk-runtime/gateway-and-nodes#service-scheduling)
for subscription renewal and backoff, with deadlines derived from stored state.
Do not create a second scheduler or invoke a model for protocol maintenance.

Service cron handles also provide `await cron.isEnabled()`, which returns
whether automatic scheduling is enabled, including the `OPENCLAW_SKIP_CRON`
override. If the method is absent (older hosts), the state is unknown. Job CRUD
and plugin cleanup still work when scheduling is disabled.

Keep the resources and unsubscribe functions acquired by each start, and release
exactly those in `stop()`. A cleanup failure does not mean native resources were
terminated; see [Plugin lifecycle and cleanup](/plugins/sdk-runtime#plugin-lifecycle-and-cleanup).

Use `start()` and `stop()` for recurring reconciliation. They run on service or
plugin replacement as well as Gateway startup and shutdown; full plugin
replacement also runs `gateway_stop` and `gateway_start`, but a service-only
config reload does not. A cron handle is valid for one service lifetime and one
scheduler; call `ctx.getCron()` again for the replacement scheduler.

A service can declare `reload: { configPrefixes: ["myConfig.service"] }` with
its `id`, `start`, and `stop`. After a matching config change, the Gateway stops
the service and calls `start(ctx)` again with the new `ctx.config`. Every loaded
service with a matching prefix restarts; equal or narrower restart or no-op
policies take precedence. Each start gets a new capability lease and health
reporter. `stop` must release resources before resolving; failed cleanup or
startup triggers Gateway recovery. A full plugin replacement covers these
restarts.

Trusted official diagnostics exporter services can call
`ctx.internalDiagnostics.getRuntimeIdentity?.()` during startup. It returns the
process's `processInstanceId` and optional loaded `buildId`. A retained getter
throws after the service stops. It grants no authority.

Their `ctx.internalDiagnostics.onEvent(listener, filter?, options?)`
subscription delivers events, trust metadata, and a frozen private-data object.
Pass `{ includePrivateData: false }` as the third argument to receive an empty
object instead. Private data is included by default.

Long-lived services registered with `api.registerService(...)` receive a process-local
`ctx.gatewayEvents` facade when the process runs a Gateway broadcaster; in runtimes without one the
field is absent, so feature-detect it and keep a fallback (for example a coarse poll). Use
`onSessionsChanged(...)` to react after the Gateway broadcasts a `sessions.changed` notice:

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

The handler runs in the Gateway process. Call the returned unsubscribe function during service
cleanup. The payload is a change notice; await `api.runtime.agent.session.getSessionEntryAsync(...)`
for the full entry, and handle refresh failures in your handler. The synchronous `getSessionEntry`
is deprecated through 2026-12-31; see the [session reader migration](/plugins/sdk-migration/sqlite-async#session-reads-and-inbound-envelopes).

OpenClaw calls `stop()` at most once per start, including when a replacement times out; a cleanup
failure is recorded, not retried.

If a replacement fails, the Gateway may call `start()` again on the previous service. Recreate
resources released by `stop()` and reset per-start flags.

Startup failures from a returned promise are recorded automatically. A service that starts
required work in the background must report later failure and recovery through its health reporter:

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

The reporter stops working when the service stops or the plugin reloads, so late callbacks cannot
overwrite current health. Prefer returning the startup promise when the service is unusable until it
settles; use the reporter only for deliberately nonblocking work.

## Publication-reader device admission

`openclaw/plugin-sdk/gateway-runtime` exports
`prepareGatewayPublicationReaderV1(request)` for a registered publication reader.
It returns the authenticated `deviceId` and an `assertCurrent()` guard, not a
person profile or reusable credential. Call the guard after awaited source reads
and right before returning data. Request parameters cannot create this
admission.

The host admits the connection only with a signed paired-device handshake and an
existing operator token whose stored and requested scopes are both exactly
`["operator.session-share.read"]`. A broader token requesting that scope does
not qualify. Device-token approval, rotation, and revocation work as usual.

These connections have no human profile or owner role, and their hello contains
no session, health, presence, UI, or recovery data. Only registered methods with
that exact scope and `profileAccess: "independent"` are callable; all other
reads and writes are denied. The scope alone publishes nothing: the source plugin
must authorize the device against its own publication grant and apply its group
and person selection before each disclosure. It grants no steering authority.

### Existing named reader identity

`loadGatewayReaderIdentityV1(identityKey)` from
`openclaw/plugin-sdk/gateway-runtime` reads a preprovisioned signing identity from
host credential storage. Empty, whitespace-padded, and `primary` keys are
rejected, and missing identities throw; it never creates a device. Pass the
identity to `GatewayClient` with an explicit device token. It is signing
material, not authorization; never expose its private key.
