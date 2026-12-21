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
these contracts. Existing `OpenClawPluginService` and
`OpenClawPluginServiceContext` types remain source-compatible; their scheduler
field is optional. The Gateway supplies a scheduler to both service versions.

`schedule` accepts either an absolute `atMs` or a relative `delayMs`. Job IDs
belong to one scope: scheduling the same ID replaces its pending dispatch,
while other services and child scopes can use the same ID independently.
`mode: "earliest"` retains the earlier pending deadline. `everyMs` schedules
the next run after the callback settles and coalesces missed periods; callbacks
must return their asynchronous work so retirement can join it. Errors are
reported by the host scheduler. The returned handle's `cancel()` prevents
future dispatch, and `stop()` also waits for that job's running callback.

Use `scheduler.scope()` for a shorter connection or watcher lifetime. Its
`beginClose()` closes admission, aborts its signal, and cancels pending work;
`await stop()` also joins running work and all descendants. Closing a child
does not stop its parent or siblings. Closing the service closes all its child
scopes. Retained `schedule` and `scope` functions throw after closure. Do not
await a scope's `stop()` from one of its own running callbacks.

The host first closes scheduling admission and signals cancellation, then invokes
the service's stop hook. Retirement waits for both that hook and scheduled work.
For managed plugins, service startup, scheduled callbacks, and cleanup use the
instance's background readers, so a startup or reload caller ending does not retire them.
Plugins retain ownership of reconnection policy, sockets, watchers, durable flush
ordering, and delivery custody. Stop transports and flush pending delivery in the
owner's required order, then join its child scope before closing resources used
by that work. Pass the lifetime signal to operations that support cancellation,
and finish admitted writes before returning. Scheduling creates no durable jobs
and changes no stored config or state; an update requires no state migration.

Config-only service restarts share plugin replacement's five-second startup
observation budget. Service startup and cleanup observation budgets measure elapsed
time, so system-clock changes cannot shorten or extend them. If startup exceeds its
budget, the host reports a service health
failure and closes scheduling and managed capability admission. Raw startup
remains owned until it settles, then the service's final stop runs exactly once.
This does not forcibly terminate native plugin work: shutdown still waits for
physical cleanup. After cleanup, reload the plugin to retry a timed-out service.
This changes no stored config or state and requires no migration on update.

Channel Gateway adapters opt in with `apiVersion: 2`. Their `startAccount` and
`stopAccount` callbacks receive `ChannelGatewayContextV2`, including the required
account scheduler. Import that context and `ChannelGatewayAdapterV2` from
`openclaw/plugin-sdk/channel-contract`. Existing version 1 adapters keep an
optional scheduler field and continue to work unchanged. The host supplies the
same capability to both versions and joins scheduled work before retiring an
account. Bundled plugin timer migrations can adopt it independently.

`ChannelPlugin<Account, Probe, Audit>` and `createChatChannelPlugin` default to
the version 1 Gateway adapter, preserving existing declarations and manual calls.
Use `ChannelPlugin<Account, Probe, Audit, 2>` or the fourth `createChatChannelPlugin`
type argument for a version 2 adapter. Inline `api.registerChannel` registrations
infer the callback context from the adapter's `apiVersion`.

Published factories whose older parameter contracts did not accept a scheduler
use `resolvePluginServiceScheduler` from `openclaw/plugin-sdk/runtime` in their
version 1 adapter, then delegate to their version 2 implementation. The resolver
accepts an explicit handle or borrows the currently bound service, account, or
executable CLI lifetime. It rejects missing or closed owners and never creates a
root scheduler. New factories require the handle explicitly.

CLI callbacks retain the scheduling owner captured when their command is
registered. Timed callbacks run in the same plugin instance without inheriting
the initiating request or operator authority. A command that serves a runtime
must remain pending until that runtime closes; returning from the action lets
the executable retire and join its scheduler before releasing the plugin.

One-shot diagnostics exporters borrow the existing CLI SDK host scheduler. When
export is enabled without that host, startup reports a clear error; the agent
command reports the diagnostic failure and continues. Exporter shutdown retires
only its service scope, leaving the CLI scheduler available to other work.

## Gateway and node namespaces

### Request authority

A Gateway-authenticated HTTP route or registered operator RPC handler can call
`getGatewayRequestAuthorityV1()` from `openclaw/plugin-sdk/gateway-request-authority`.
It returns the scopes admitted for that request, an optional client IP, and the
plugin ID of any access grant explicitly required by the caller's role.
`personProfileId` identifies an authenticated individual. Use `attributionProfileId`
for display. Shared credentials can carry Gateway owner attribution.

The Gateway authenticates the request once. `authority.assertCurrent()` checks
the admitted handler's lifetime and identity. Credential rotation and ordinary
policy edits apply to the next HTTP request. A grant-owned operation can require
its original grant with `authority.assertCurrent(pluginId)`, including at a
synchronous commit. `await authority.revalidate(pluginId)` also waits for the
transport's check. A mismatch or ended grant rejects the operation.
A nested plugin RPC inherits the exact HTTP caller and its lifetime. Outside an
admitted handler the getter returns `undefined`. Retained guards expire at settlement.

### Session control

The session controller owns turn admission, queued input, and Stop. Gateway
handler context does not expose writable `chatAbortControllers` or
`chatQueuedTurns` maps. Reading either removed property fails with code
`PLUGIN_CAPABILITY_REMOVED` and migration guidance.

An authenticated plugin handler can compose existing Gateway methods through
`dispatchGatewayMethod` from `openclaw/plugin-sdk/gateway-method-runtime` when its manifest declares
`contracts: { gatewayMethodDispatch: ["authenticated-request"] }`. The call
retains the current client and its scopes; the declaration grants no additional
authority. Use `chat.send` for input, `chat.abort` with `{ sessionKey, runId? }`
for chat cancellation, `sessions.abort` with `{ key, runId?, clearQueued? }` for
session cancellation, and `agent.wait` to await a run. There is no public
controller mutation API.

After `sessions.catalog.resolve` returns a destination, use
`sendToResolvedSession({ target, message, idempotencyKey })` from the same SDK
subpath. Pass the returned `{ sessionKey, sessionId }` as `target`. The Gateway
checks that the same session still owns the key. The helper returns `accepted`
when the Gateway acknowledges that request as started or already in flight,
`forbidden` when the caller lacks permission, and `unconfirmed` when it cannot
establish admission. Keep the original request key when reconciling an
unconfirmed send.

For status displays, use `sessions.list` to observe aggregate activity. Bundled
or trusted official plugins can also use `api.runtime.gateway.request(...)`,
`readSessionFacts(...)`, and `subscribeSessionChanges(...)` as described below.
These runtime capabilities retain their existing trust restriction. A projection
or run ID is an observation, not permission to mutate or cancel work.

Consumers of `context.createAgentTurnFacade` receive a captured start owner
through `onStartOwner`. Its observation uses optional nullable
`startDeadlineAtMs`, replacing `expiresAtMs` without an alias. A finite value is
the execution-start deadline; `null` means a live controller wait has no finite
deadline, and an absent field means no deadline is available yet. An absent
observation means that owner is no longer current. Once `executionStarted` is
true, the start watch is complete. See the
[migration details](/plugins/sdk-migration#agent-turn-start-observation).

### Owning a child follow-up completion

A trusted plugin that already durably owns its own child's follow-up notice can
pass `{ completionOwner: "caller" }` to
`api.runtime.gateway.request("tools.invoke", params, options)`, with
`params.name: "sessions_send"`, the canonical requester `params.sessionKey`, and
the canonical child `params.args.sessionKey`. Other methods, other tools, or an
invalid `completionOwner` value throw before dispatch.

The declaration belongs only to that plugin's matching own-child invocation;
nested requests do not inherit it and the existing request lifetime still applies.
The current child row must carry this plugin's host-recorded ownership. Send
permission, a trusted installation, or provider/model selection is not ownership.
An absent or different owner keeps native delivery, including after a session is
recreated at the same key. Historical native-collector provenance does not grant
ownership of a later follow-up; registry-owned completions keep their existing path. The host reuses caller-owned completion, not
a routing hook or new result access. Nonmatching sends keep native delivery.
Inline, self-send, steering and registry-owned paths are unchanged; inspect the
returned delivery status. Retain the plugin's obligation across restart and
submit its notice through `system.enqueueSessionEvent` with a stable
`idempotencyKey`. That input receipt does not acknowledge the child's result.

### Session resource methods

Require a Gateway version that supports read mode before registering this descriptor.
Older Gateways reject the declaration during method registration. For external
plugins that require read mode, set [`openclaw.install.minHostVersion`](/plugins/manifest/package-json)
to the first compatible release so older hosts skip the plugin. If you also
support older hosts, leave the viewer method disabled there. Never substitute
a write grant for a missing read grant.

Register a read method for direct requests from authenticated viewers. Agent
turns and plugin service work cannot open a viewer. The Gateway checks the
viewer's role, agent access and session visibility, including invitations.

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

This requires a current authenticated profile, an existing normalized top-level
`sessionKey`, and, when supplied, its matching `agentId`. Broad writers retain
the session's sharing rules. `allowOwnSessionScope` additionally admits
`operator.sessions.write` only for the caller's own session. `requiredTool`
checks the shared effective session tool policy and an admitted agent run's
tool limits. Agent callers are bound to their own conversation. Currently,
resource tool-policy admission does not support locked model selection.

The handler receives `sessionAccessAuthority`. Call `assertCurrent()` before
and after awaited preparation and immediately before effects. The router closes
this invocation handle when the handler finishes; it cannot be reused to adopt
new resources afterward.

Use `retain()` during the handler to obtain an original-person access borrow
with `signal`, `assertCurrent()` and `release()`, for example for an interactive
viewer. Use `retainSession()` for a resource shared by independently authorized
collaborators. That second borrow checks only the exact session incarnation and
store generation; it does not authorize operations. Each operation still needs
its own person/run admission. Normal row progress preserves both lifetimes;
reset, deletion or physical-store replacement invalidates the session borrow.
Release every borrow on failed startup, replacement and service cleanup.

`sandboxRequired` describes the admitted session/role constraint. A consumer
must provide a compliant backend or report that its backend is unsupported.
This metadata does not turn a Gateway-hosted process into a sandbox.

For tool presentation, `readGatewayToolOperatorScopes()` from
`openclaw/plugin-sdk/agent-harness-runtime` returns a copy of the current admitted
operator's scopes after checking that authority. It returns `undefined` for
system/local calls without an operator capture. It does not grant permissions;
the selected Gateway method still authorizes the request.

### Person access lifetimes

`api.registerGatewayAccessPolicy({ authorize })` adds a plugin-owned access
requirement to authenticated person admission. The callback receives the current
configuration and the primary profile's ID, email aliases, optional verified
`githubAccountIds`, and assigned role. Account IDs come from the existing identity
owner; display logins and public email do not establish that binding.
The Gateway resolves `requiredByRole` from the person's effective role and this
plugin's ID; role-bound policies use that fact instead of inferring a binding
from the default role's name.
Return `undefined` when the policy does not govern that person. Otherwise return
`{ assertCurrent, signal }`. For an explicit role binding, return `undefined` when
the required grant is absent; otherwise deny access with an already-aborted signal.
Throw only when evaluation is unavailable, not to report a policy denial.

A named Gateway role can set `accessPolicyPlugin` to your plugin ID. That role
requires a current authority from your registered policy, including when the
plugin cannot load or its manifest is unavailable. Returning `undefined` does
not satisfy an explicit role binding. Roles without the binding retain their
existing policy behavior, and the Gateway owner remains independent.

The assertion must check the original access source immediately before an action.
Abort its signal when that source expires or is revoked, including plugin service
shutdown. An ended source must stay ended if a later grant is created. A renewal
may extend an uninterrupted source. Keep the source in its existing lifecycle
owner and initialize it before accepting person access.

Return a native `AbortSignal`. Registration preserves native cancellation and
cleanup while keeping the assertion and callable abort-reason values bound to
the plugin instance. Plugin retirement also ends captured access.

The registration owner records a closed diagnostic `failureCause` when the grant
or plugin lifetime ends. An internal assertion error, including a closed invocation
scope or a temporarily quiesced plugin, refuses the operation without revoking the
person or their admitted runs. The Gateway reevaluates the captured grant before
treating an unclassified exception as a denial. An unavailable evaluation returns
`UNAVAILABLE` with `details.code: "OPERATOR_ACCESS_UNAVAILABLE"`; before dispatch,
it is retryable and does not authorize the failed operation. After dispatch starts,
the response instead warns that execution may have completed and is not automatically
retryable. HTTP authentication returns a retryable 503 for policy unavailability.
Later HTTP revalidation failures return 503 with the uncertain-outcome warning;
an already-started response is closed without framing partial data as complete.
The log includes the redacted inner
error name and message. Successful responses remain subject to current authority,
and the next operation checks the policy again.

The Gateway binds the returned authority to the original person and carries it
through WebSocket and HTTP requests, and through commands admitted for a linked
channel sender. Linked administrators must satisfy the same role-bound person
policy, including after awaited command preparation. Revoking an admitted grant
ends that command's authority; a replacement grant applies only to new admission.
Explicitly configured command owners retain their independent authority.
Ordinary transport disconnect is distinct
from revocation. A policy must preserve independent staff access; it must not
infer the requesting person's authority from a session's creator, display name,
or sandbox state. Shared-secret system authority remains outside person policies.

### Durable person access grants

A policy that supports deferred shared publication returns a stable UUID as
`grantId` on its access authority and implements
`resume({ config, profile, requiredByRole, grantId })`. The Gateway records the plugin ID and this
original grant reference with the accepted requester and scope ceiling; it does
not persist the authority callback, signal, credentials, or email aliases.

The Gateway also retains opaque lifetime IDs for the person's original email
bindings. Moving an original alias to another profile ends that publication
authority, even if the alias is later restored. Display edits and changes to
aliases added after admission preserve the original binding. The plugin's grant
UUID remains independently checked; these identity facts cannot replace it.

`resume` must check that exact original grant, even when the person's current role
would otherwise be exempt. Return its current authority while it remains active,
and `undefined` only when the grant is definitively ended, absent, or replaced.
Throw while the service is starting or its state is unavailable, so recovery
retains the pending request instead of treating an unreadable grant as revoked.
A renewal can retain the UUID only if it commits before the old grant expires;
reinvitation after expiry or revocation must use a new UUID.

After resuming a grant, recovery retains its authority and calls `assertCurrent`
before effects instead of resuming it again. Other policies are still checked for
new applicability on each assertion, including changes to plugin-owned state.

Policies without durable grant support still govern live admission. Their
unclassified authority cannot be converted into a restartable shared publication
request. Shared publication currently supports one original governing grant;
multiple dependencies cannot be inferred from that single reference. A newly
applicable policy also requires fresh publication admission.

<AccordionGroup>
  <Accordion title="api.runtime.gateway">
    Call another Gateway method in process while preserving the current plugin's trusted runtime
    identity. This is intended for bundled or trusted official plugins that compose plugin-owned
    Gateway capabilities without opening a loopback WebSocket connection.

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
    such as `operator.approvals` for `plugin.approval.request`, through the third argument; this does
    not exceed an authenticated caller's scopes. Calls from arbitrary external plugins are rejected.
    Failed methods throw a `GatewayClientRequestError`, preserving structured
    `details`, retry metadata, and the Gateway error code for recovery flows. Use `isAvailable()`
    before choosing this path from tools that can also run in standalone agent processes.

    Pass `signal` in the request options to cancel the request and cooperating handler work,
    for example the signal supplied to an agent tool's `execute` callback. It composes with
    the current request/work lifetime; caller and plugin authority checks still apply.
    Omitting it preserves the existing request behavior. Cancellation does not undo effects
    that already committed.

    `await api.runtime.gateway.openPluginPanel({ panelId, sessionKey, agentId })`
    opens this plugin's registered native session panel in the requesting
    Control UI. Unlike arbitrary `request`, this narrow capability is also
    available to user-installed plugins. The host binds the plugin ID, keeps
    the caller's existing `operator.write` authority, and targets only the
    browser that requested the current action or agent turn. It rejects after
    plugin retirement, caller revocation, or requester disconnection; a session
    key never selects someone else's browser. `{ ok: true }` confirms command
    delivery, not completion of a plugin's asynchronous document load. Native
    UI must be enabled and the plugin must register the named panel.

    `await api.runtime.gateway.readSessionFacts({ sessionKeys })` reads at most
    40 sessions and returns typed `{ sessions, warnings? }` data. Each session
    includes its key, identity, agent, bounded title and message preview without secret masking,
    run state (`active`, `idle`, or `failed`), optional observer digest
    (health, headline, assessment, revision), pull-request numbers and states,
    archive state, and last activity time. The message preview is capped at
    400 characters. `pullRequestsUnavailable` distinguishes unknown PR state
    from a confirmed empty list. This lifecycle-bound read reuses the Gateway's
    session projection and context-bound PR snapshot owner, preserves current
    caller authority and session visibility, and omits incognito sessions.
    Pass `confirmAbsence: true` to confirm missing references against the
    session store. Only callers with unrestricted session visibility receive
    `confirmedAbsentSessionKeys`. A failed lookup rejects; an omitted key
    does not prove absence.
    It returns prepared facts without waiting for Git or transcript enrichment;
    previews can be absent while enrichment is pending. Missing PR snapshots
    refresh in the background. Use `api.runtime.gateway.subscribeSessionChanges`
    to reread the affected `sessionKey` when facts change, and call the returned
    unsubscribe function when finished. Category-only changes carry
    `factsInvalidated: "category"`; projections that do not use session categories
    can ignore them. Unchanged facts need no age-based retry.
    Retained handles reject after their owner closes; no new SDK barrel export
    is needed.

    `await api.runtime.gateway.appendAgentMessage({ sessionKey, agentId?, text, mentions?, idempotencyKey })`
    adds one agent-authored message to an existing session without running the
    model. Bundled or trusted official plugins can call it only while handling
    an authenticated person's Gateway request, and only for a session that
    person may write, such as their own session. The text is normalized like
    typed chat input. `mentions` select `@label` spans; each mentioned person
    gets the usual Inbox entry and involvement, with the caller named as the
    sender, under the same rules as a typed mention. A retry with the same
    `idempotencyKey` returns the original message with `replayed: true`
    instead of writing another.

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

    The caller needs write access to the existing conversation. Choose someone
    who can already read it. OpenClaw supplies the plugin identity, writes the
    mention without running a model, and uses the caller as the Inbox sender.
    If the message is posted but the Inbox cannot save the notification,
    `notifyPage` rejects. Retry with the same key, recipient, and page to
    finish delivery. The retry reuses the original message and mention,
    even if the recipient has changed their display name.

    Use your registered Control UI page ID and short string parameters.
    Recipients can see the parameters in the Inbox response and URL. Pass
    references only and check access when the page requests its content.
    Ordinary mentions continue to open chat.

    `api.runtime.gateway.withSessionFacts(select, async (snapshot) => result)`
    selects immutable facts through the same session-list filtering owner,
    without pagination. Selection supports agent, archive, automation, subagent,
    activity, and person filters, including the people facet. Use `sessionKeys` for an exact
    selection, `group` for a sidebar group (empty string for ungrouped sessions),
    `projectId` for a linked project, and `titleContains` for case-insensitive
    matching on session titles. These filters apply together before
    enrichment. An empty `sessionKeys` array selects no sessions. Unchanged session facts retain
    object identity across reads; `revision` changes with the selected content or
    its activity or retry deadline. Eligible human readers receive a stable opaque
    `scope` for their query and current viewer, profile, access, and configuration
    facts. Other callers receive `undefined`. The scope is not authority:
    the host rechecks the caller after the callback settles, including awaited
    plugin work. Consume reused results only inside this callback.

    Selected rows include `isMain`. Failed acquisition batches retain authorized
    roster fields with an `unavailable` reason; plugins can show their previous
    facts for the same session identity. Missing or no-longer-visible sessions are
    omitted; `missingSessionKeys` identifies selected roster entries whose current
    facts were omitted, so consumers can retire their fallback facts. Selected PR
    facts retry from 60 seconds up to 15 minutes, retain a
    last-confirmed list with `pullRequestsStale: true`, and reset on lifecycle
    replacement or a successful read. Session and PR text are not secret-masked.
    `activityExpiresAt` and `retryAt` describe the next relevant deadlines; no polling timer is created. Remove these
    selection-only fields when adapting facts to another public response contract.

    `await api.runtime.gateway.resolveGitHubAccount({ login, signal? })` resolves a
    public GitHub login to `{ accountId, login }` using the Gateway's configured
    GitHub API credential, with no anonymous retry. Bundled and trusted official
    plugins use the existing `users.list` / `operator.read` permission; the caller,
    plugin, and Gateway must stay active. Lookup failures return `{ error }` with
    the existing GitHub `statusCode` (404 not found, 429 rate limited, 502 upstream
    or network failure), a safe `message`, optional absolute `retryAtMs`, and
    `credentialConfigured`. Cancellation and authority failures reject. The
    optional capability is absent on older hosts; require an update rather than
    implementing a private lookup. The transport owns timeout and identity validation.

    `await api.runtime.gateway.withUserProfileIdentity({ profileId, emails, githubAccountIds }, run)`
    prepares the primary profile's original binding lifetimes for up to 500
    selected email aliases under the existing `users.list` / `operator.read`
    permission. Optional `githubAccountIds` binds up to 500 positive safe numeric
    account IDs to that same primary profile. The callback receives a synchronous `assertCurrent()` function.
    Compose it with the action's own authorization in the store's final commit
    guard and immediately before dispatching an external mutation. It reads
    current facts published by the profile owner without querying SQLite on the
    calling thread. Moving an alias away and back, merging the selected profile,
    an unsettled profile mutation, or closing the caller invalidates the check.
    Selected account IDs must remain verified members of that profile.
    Unselected email bindings can change independently. The preparation is
    released when the callback settles, and retained assertions then reject.
    This capability checks the selected identity; it does not grant permission
    to perform the action or roll back a mutation already accepted externally.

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
    be canceled. Gateway-loaded calls forward cancellation to the paired node;
    node-host command handlers receive it as `context.signal` so they can stop
    in-flight requests and release local resources. Existing calls that omit the
    signal retain their previous behavior.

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
    `maxOutstandingDeliveryBytes` limits. The per-message limit defaults to
    100 MiB and can be reduced, but never increased beyond 100 MiB.
    `maxOutstandingDeliveryBytes` bounds the combined size of complete messages
    whose asynchronous listener callbacks have not settled; it defaults to
    `maxMessageBytes`, cannot be smaller than that limit, and cannot exceed
    100 MiB. A protocol that can follow a maximum-sized response with a bounded
    asynchronous notification may request a larger outstanding-delivery budget
    without raising its per-message ceiling. OpenClaw splits each binary message
    into ordered 8 KiB payload fragments that fit the existing 16 KiB
    transport-frame limit; callers always send and receive complete
    `Uint8Array` messages. Concurrent sends preserve message boundaries.

    Register the channel's single message listener immediately after
    `openDuplex` resolves. Before a listener is registered, OpenClaw buffers at
    most eight complete messages and 1 MiB total; exceeding either limit closes
    the invocation. The unsubscribe callback removes that listener. Listeners
    may return `Promise<void>`; a thrown error or rejected promise, caller
    abort, `close()`, node disconnect, pairing change, plugin reload or
    retirement, or Gateway shutdown closes the channel and cancels outstanding
    node work. Successful node command completion and `channel.closed` wait
    for asynchronous message listeners already in progress. `close()` is
    safe to repeat, and retained channel methods reject after closure.
    `channel.closed` resolves with the successful command result or rejects
    with the node, authorization, transport, or cancellation error. Channels
    cannot reconnect or survive a node disconnection.

    The node plugin declares `duplex: true` and registers a message listener
    through the optional framed command I/O capability. Use `duplex: "optional"`
    when the same command also supports unary calls; it remains advertised on
    nodes without duplex support. Select binary behavior from an explicit request
    parameter, not from I/O presence alone:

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

    Register `frames.onMessage(...)` before sending: the node announces framed
    readiness only after the listener exists, and `openDuplex` resolves only
    after both command dispatch and framed readiness. This prevents input from
    arriving before the plugin can consume it. The existing raw `emitChunk`
    and `onInput` helpers remain available to terminal-style commands.

    Interactive commands using `runNodePtyCommand` from `openclaw/plugin-sdk/node-host`
    can pass an `assertCurrent` callback for prepared source authority. The PTY
    owner rechecks it and the invocation's abort signal after asynchronous native
    loading, immediately before spawning.

    `openDuplex` is available only to a current, trusted in-process Gateway
    plugin runtime. Plugin CLI runtimes reject it with an actionable error;
    there is no remote polling or local fallback. Every invocation uses the
    same pairing, declared-command allowlist, plugin policy, approval,
    authorization, and connection-ownership checks as `nodes.invoke`.

    `nodes.list(...)` includes each connected node's advertised
    `nodePluginTools` descriptors when that node exposes plugin or MCP-backed
    tools to the agent. Those descriptors are live connection state: the Gateway
    drops them when the node disconnects, and a node can replace them with
    `node.pluginTools.update` after local plugin/MCP inventory changes.

    Inside the Gateway this runtime is in-process. In plugin CLI commands it calls the configured Gateway over RPC, so commands such as `openclaw googlemeet recover-tab` can inspect paired nodes from the terminal. Node commands still go through normal Gateway node pairing, command allowlists, plugin node-invoke policies, and node-local command handling.

    When execution identity auditing is enabled for an admitted run, those
    Gateway gates appear as enforced decision receipts. A successful node
    result is attribution-only. A policy that returns without calling its
    supplied `invokeNode` callback leaves the action unknown; returning a
    successful plugin result does not prove that the node action occurred.

    Plugins that expose node-hosted agent tools can set `agentTool.defaultPlatforms` for non-dangerous commands that should be allowlisted by default. Omit it when operators must opt in with `gateway.nodes.commands.allow`. Dangerous node-host commands should register a node-invoke policy with `api.registerNodeInvokePolicy(...)`; the policy runs in the Gateway after command allowlist checks and before the command is forwarded to the node, so direct `node.invoke` calls, node-hosted plugin tools, and higher-level plugin tools share the same enforcement path.

    A node-invoke policy receives the selected node's advertised `commands` and
    optional `caps`. Use those facts to require supported command behavior, then
    dispatch through the supplied `invokeNode` callback, which revalidates the
    current connection and pairing before forwarding the command.

    The policy context can include `runId` and `toolCallId`. The Gateway takes
    these IDs from the admitted runtime. If it has only a turn credential,
    `toolCallId` is absent. Never read the call ID from the idempotency key or
    tool arguments. Neither ID grants permission to run the tool.

    `ctx.approvals.request(...)` returns the approval ID and decision. The
    result can also include `reviewerId` when an authenticated person decided.
    A reused grant does not identify a new reviewer. After display escaping, a
    `title` over 80 characters or a `description` over 512 is shortened in the
    middle with a `…[N chars hidden]…` marker, so its start and end stay
    visible. Escaped text over 16 KiB is first cut to its start.

    A policy for `mcp.tools.call.v1` can provide
    `allowLocalMcpTool({ nodeId, server, tool, pluginConfig })`. Returning
    `true` admits that exact tool to same-node execution without calling the
    Gateway handler. Other results, errors, and policies without this callback
    retain Gateway dispatch.

    `allow-always` remains one policy decision unless the node-invoke policy explicitly declares `standingApproval: { kind: "placement", scope: "<capability>" }`. That opt-in permits later launches only for a high-risk command on the same current managed placement, node pairing, environment owner, workspace, and semantic capability scope, for at most 30 days and never across Gateway restart. Use a stable, content-free scope for a capability whose approval deliberately covers later argument changes. Do not opt in when the approved target or other request arguments must remain exact.

    A node command may declare `prepare(context)` for asynchronous native startup.
    Node-host initialization awaits it before publishing the initial manifest or
    connecting to the Gateway; plugin registration itself stays synchronous.
    Shared preparation callbacks run once per node registry initialization, not
    per invocation or reconnect. Optional providers should retain a known
    unavailable state on expected preparation failure and let `isAvailable`
    withhold their commands; throwing aborts node startup. Use `watchAvailability`
    for later availability changes and `onDisconnect` for execution cleanup.
    The cleanup callback returned by `watchAvailability` may return a promise.
    Node shutdown awaits that callback and reports cleanup failures.

    <Warning>
    The optional `scopes` field requests Gateway operator scopes for the invocation. OpenClaw honors it only for bundled plugins and trusted official plugin installations; requests from other plugins do not elevate the call. When `openDuplex` runs inside an authenticated Gateway request, its effective scopes never exceed that authenticated caller's actual scopes, even if a trusted plugin requests stronger scopes. Without an authenticated incoming client, existing trusted-plugin scope behavior applies. Use requested scopes only when a trusted plugin must invoke a node command with a stricter Gateway scope, such as `operator.admin`.
    </Warning>

  </Accordion>
</AccordionGroup>

## Gateway service events

Gateway-hosted services can use `ctx.invokeNode?.()` for their own registered
node commands. This uses the service's identity, so a read-only document request
can fetch a remote file without granting its caller `operator.write`.
Authorize the public operation before using this capability. Node pairing,
command grants, and plugin path policies still apply. The capability accepts no
caller-selected scopes and stops accepting work when the service stops or its
Gateway closes. Ordinary `api.runtime.nodes.invoke` keeps its caller's authority.

`ctx.openNodeDuplex?.()` opens the same framed binary transport for the service's
own commands registered with `duplex: true` or `duplex: "optional"`. It uses the same node policy and
service lifetime as `invokeNode`; callers cannot select an identity or scopes.
An optional `assertCurrent` callback adds the current operation's liveness check
before dispatch and each frame. Closing the service cancels open channels.

Gateway-hosted services also receive `ctx.getCron?.()` for the scheduler operations
already available to Gateway hooks: `list`, `add`, `update`, `remove`, and
`removeStaleJobFamily`. Non-Gateway service hosts omit this getter.

Cron operations that require an agent owner reject with error code
`AGENT_SELECTION_REQUIRED` when no explicit or ambient owner resolves. The
in-process service handle preserves the error object and its `code` property.
Pass an explicit `agentId` or configure `agents.defaults.systemAgent.agentId`;
optional background services can handle this code to defer creation until an
owner is available. Match the code rather than the human-readable message.

Current service handles also expose `enqueueRun(id, mode)` for service-owned
work. It uses the normal cron admission queue with the service's live authority,
independently of a completed agent tool caller. Use `"if-enabled"` to request an
immediate run without overriding a disabled job. Retained handles still reject
when the service stops or the scheduler is replaced, including while waiting for
admission. This optional method is absent on older hosts; it has no caller-scoped
fallback.

Current service handles also expose `readEventSources()` and `runEvent(id, input)`
for plugin-owned Automation event sources. The source namespace is bound to the
service's plugin ID; a plugin cannot select another source owner. Snapshots contain
`jobId`, `sourceIdentity`, `enabled`, and the source `options`, not credentials or
creator authority. `runEvent` takes the immutable event envelope and an existing
ingress claim token. It returns `transferred` with a run receipt, `pending` when
busy/paused/stopped, or `invalidated` for a retired source. The host rechecks the
source generation during admission and atomically transfers the claim to the run.
Do not mark a pending event complete or turn a busy result into an acknowledgment
of execution. These optional capabilities have no direct-agent fallback.

For MCP-backed sources, `ctx.mcpEvents?.prepareSource({ jobId, sourceIdentity,
serverName })` resolves the persisted creator and configured MCP account. The job
must belong to the calling plugin's event-source namespace and reference that
server in `options.server`. This capability is available to external plugins as
well as the bundled adapter; callers cannot supply a principal or credentials.
Keep one prepared handle per webhook binding. It exposes opaque account/principal
IDs, `revalidate()`, `assertCurrent()`, bounded profile requests,
`unsubscribe(signal)`, and `dispose()`. Await `revalidate()` before accepting a
callback or dispatching a queued event, then pass its synchronous current-source
assertion into authorized ingress and `runEvent`. Revalidation reads the canonical
credential owner, including other-process changes, and refreshes benign
policy/session changes without replacing the handle. Successful credential refresh
preserves the authorization lifetime; logout, terminal authorization loss, and
replacement do not. Requests acquire fresh resolver credentials under that same
lifetime and pinned MCP endpoint. A changed resolved URL retires the binding rather
than redirecting renewals or cleanup, even if the resolver reuses its grant ID.

The first subscribe attempt captures one exact webhook identity and bounded cleanup
authority, even if its remote outcome is unknown. Renewals must use that identity.
`unsubscribe(signal)` closes subscribe admission, waits for its in-flight request,
and cleans up only the captured identity. Cleanup survives benign revalidation and
source removal, but cannot borrow a replacement credential lifetime or be restored
from persisted binding facts after restart. Dispose the handle after cleanup
settles; otherwise the finite remote lease must expire.

Requester connection resolvers receive `requireLiveAuthority: true` for these
consumers. Return an `authority` observation alongside `url` and `headers`, with
a non-secret `authorizationId`, `assertCurrent()`, async `revalidate()`, and
`dispose()`. The ID must survive refresh and restart but change after disconnect
or replacement, even when the same requester reconnects. Assertions must belong
to the credential owner, not a snapshot of resolved headers. Disposal releases
the observation, not the account. Use error code `MCP_AUTHORIZATION_RETIRED` for
known lifetime loss and `MCP_AUTHORIZATION_UNAVAILABLE` for a temporary inability
to establish authority. Temporary failures retain pending work without admitting
it. A retired binding must not reacquire a later authorization. Credential-only
resolvers remain supported for ordinary tools but cannot authorize durable Events. Missing host support is an explicit
capability gap, not permission to use operator or shared-credential fallbacks.

Use [version 2 service scheduling](/plugins/sdk-runtime/gateway-and-nodes#service-scheduling)
for subscription renewal and backoff. Keep deadlines reconstructible from the
owning durable state; protocol maintenance must not create a second scheduler
or invoke a model.

Current Gateway service handles also provide `await cron.isEnabled()` to observe
whether automatic scheduling is enabled, including the `OPENCLAW_SKIP_CRON`
override. It returns only a boolean, not storage metadata or permission to mutate
jobs. The method is optional in the public type for older host implementations;
its absence means unknown, not enabled or disabled. Consumers that support older
hosts can keep their previous reconciliation behavior when it is absent.
Disabled scheduling does not disable job CRUD or required plugin cleanup.

Service cleanup retains the owning plugin's cleanup context so `stop()` can
release resources after ordinary call admission closes. Keep the resources and
unsubscribe functions acquired by that startup attempt, and release those exact
handles. Cleanup failures do not imply that native resources were terminated;
see [Plugin lifecycle and cleanup](/plugins/sdk-runtime#plugin-lifecycle-and-cleanup).

Use the service's `start()` and `stop()` methods to own recurring reconciliation.
They run for service or plugin replacement as well as Gateway startup and shutdown;
full plugin replacement also runs `gateway_stop` and `gateway_start` for affected
plugins. A service-only config reload does not replay those hooks.
Each returned scheduler handle belongs to one service lifetime and one scheduler
instance. Calls, including queued writes, reject once service shutdown begins or
that scheduler is replaced. Call `ctx.getCron()` again to obtain the replacement
scheduler while the service remains active.

A service can declare `reload: { configPrefixes: ["myConfig.service"] }` alongside
its `id`, `start`, and `stop`. After a matching config change commits, the Gateway
stops that service and calls `start(ctx)` again with the new `ctx.config`. Only
loaded services declaring the matching prefix are replaced; overlapping owners
all refresh. Existing equal or narrower restart or no-op policies still take precedence.
Each start receives a new capability lease and health reporter. Stop must release
resources before resolving; failed replacement cleanup or startup triggers
Gateway recovery. A full plugin replacement subsumes these service restarts.
The stop hook runs after that attempt's original start settles. A replacement
deadline can end the caller's wait and revoke service capabilities while final
cleanup remains owned.

Trusted official diagnostics exporter services can also receive
`ctx.internalDiagnostics.getRuntimeIdentity?.()`. It returns the hosting
process's actual `processInstanceId` and optional loaded `buildId`, with no
filesystem lookup or RPC. Capture it during service startup; a retained getter
throws after the service lease is revoked. Hosts that do not provide this
optional capability leave runtime identity unavailable. This diagnostic fact
does not grant authority or identify a service-reload epoch.

Their `ctx.internalDiagnostics.onEvent(listener, filter?, options?)` subscription
delivers events, trust metadata, and a frozen private-data object. Exporters that
only need events and metadata can pass `{ includePrivateData: false }` as the
third registration argument to skip private payload copies and receive a frozen
empty object instead. This preserves event filters, trusted-only delivery, and
service lease cleanup. Private data remains enabled by default; older hosts
ignore the optional argument and retain their existing copying behavior.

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

The handler runs in the Gateway process and does not add a Gateway protocol subscription. Keep the
returned unsubscribe function and call it during service cleanup. The payload is a lightweight
change notice; await `api.runtime.agent.session.getSessionEntryAsync(...)` when the plugin needs
the full current session entry. Handle asynchronous refresh failures in the plugin's event handler.
The synchronous `getSessionEntry` compatibility method is deprecated through
2026-12-31; see the [session reader migration](/plugins/sdk-migration/sqlite-async#session-reads-and-inbound-envelopes).

OpenClaw calls a service's `stop()` at most once per startup attempt, including when a replacement
times out before startup fails. Failed-start rollback and shutdown share the same cleanup result;
a cleanup failure is recorded rather than retried within that attempt.

If a replacement fails, the Gateway may call `start()` again on the previous service to restore
it. Recreate resources released by `stop()` and reset per-start flags so tools and background
work remain usable after rollback.

Service startup failures from a returned or awaited promise are recorded automatically. A service
that intentionally starts required work in the background must report later failure and recovery
through its generation-bound health reporter:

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

The reporter is revoked when the service stops or its plugin registry generation is replaced, so a
late callback from an old generation cannot overwrite current health. Prefer returning the startup
promise when the service is not usable until that promise settles; use the reporter only for
deliberately nonblocking work that owns its own stop path.

## Publication-reader device admission

`openclaw/plugin-sdk/gateway-runtime` exports
`prepareGatewayPublicationReaderV1(request)` for a registered publication reader.
It returns the authenticated `deviceId` and an `assertCurrent()` guard, not a
person profile or a reusable credential. Call the guard after awaited source
reads and immediately before returning data. The guard checks the host's actual
request authority; wire parameters and a caller-supplied callback cannot create
this admission.

The host admits this connection only with a signed paired-device handshake and
an existing operator token whose stored and requested scopes are both exactly
`["operator.session-share.read"]`. Requesting that scope with a broader token is
not sufficient. Omitting it from a restricted token does not enter ordinary
operator admission. Existing device-token approval, rotation, and revocation
remain the credential owners.

These connections have no human profile or owner role. Their hello contains no
session, health, presence, UI, or recovery data. Only registered methods with the
exact scope and `profileAccess: "independent"` are callable. Ordinary reads,
preferences, scope upgrades, and writes are denied. The host scope alone does not
publish any session: the source plugin must separately authorize the exact
device against its live publication grant, and enforce its group and canonical
person selection before each disclosure. That source grant is not supplied by
this host capability. It grants no human steering authority.

### Existing named reader identity

`loadGatewayReaderIdentityV1(identityKey)` from
`openclaw/plugin-sdk/gateway-runtime` reads a preprovisioned signing identity from
the host credential owner. Empty, whitespace-padded and `primary` keys are
rejected. Missing identities throw; the helper never creates or enrolls a device.
Pass the returned identity explicitly to `GatewayClient` with an explicit device
token. The identity is signing material, not session authorization. Never expose
its private key in logs or responses.
