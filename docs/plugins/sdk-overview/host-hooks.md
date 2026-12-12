---
summary: "Session extensions, trusted tool policies, Control UI descriptors, and runtime lifecycle"
title: "Plugin SDK host hooks for workflow plugins"
sidebarTitle: "Host hooks"
read_when:
  - You are building a workflow, approval, or policy plugin that participates in the host lifecycle
  - You are registering a Control UI descriptor or session action
  - You need trusted tool policy or tool-result middleware
---

The SDK hooks for plugins that participate in the host lifecycle rather than
only adding a provider, channel, or tool. Part of the
[Plugin SDK overview](/plugins/sdk-overview).

## Host hooks for workflow plugins

Host hooks are the SDK interfaces for plugins that need to participate in the host
lifecycle rather than only adding a provider, channel, or tool. They are
generic contracts; Plan Mode can use them, but so can approval workflows,
workspace policy gates, background monitors, setup wizards, and UI companion
plugins.

| Method                                                                               | Contract it owns                                                                                                                                     |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api.session.state.registerSessionExtension(...)`                                    | Plugin-owned, JSON-compatible session state projected through Gateway sessions                                                                       |
| `api.session.workflow.enqueueNextTurnInjection(...)`                                 | Durable exactly-once context injected into the next agent turn for one session                                                                       |
| `api.registerTrustedToolPolicy(...)`                                                 | Manifest-gated trusted pre-plugin tool policy that can block or rewrite tool params                                                                  |
| `api.registerToolMetadata(...)`                                                      | Tool catalog display metadata without changing the tool implementation                                                                               |
| `api.registerCommand(...)`                                                           | Scoped plugin commands; results set `continueAgent` (`true` or `{ prompt }`) or `suppressReply`; Discord native commands: `descriptionLocalizations` |
| `api.session.controls.registerControlUiDescriptor(...)`                              | Control UI contribution descriptors; the `tab`, `widget`, and `link-reader` surfaces are rendered                                                    |
| `api.lifecycle.registerRuntimeLifecycle(...)`                                        | Cleanup callbacks for plugin-owned runtime resources on reset/delete/reload paths                                                                    |
| `api.agent.events.registerAgentEventSubscription(...)`                               | Sanitized event subscriptions for workflow state and monitors                                                                                        |
| `api.runContext.setRunContext(...)` / `getRunContext(...)` / `clearRunContext(...)`  | Per-run plugin scratch state cleared on terminal run lifecycle                                                                                       |
| `api.session.workflow.registerSessionSchedulerJob(...)`                              | Cleanup metadata for plugin-owned scheduler jobs; does not schedule work or create task records                                                      |
| `api.session.workflow.sendSessionAttachment(...)`                                    | Bundled-only host-mediated file attachment delivery to the active direct-outbound session route                                                      |
| `api.session.workflow.scheduleSessionTurn(...)` / `unscheduleSessionTurnsByTag(...)` | Bundled-only Cron-backed scheduled session turns plus tag-based cleanup                                                                              |
| `api.session.controls.registerSessionAction(...)`                                    | Typed session actions clients can dispatch through the Gateway                                                                                       |

Runtime lifecycle registrations can also supply `dispose()` for resources captured
by that registration. Explicitly owned, uncached plugin inspections invoke it on
rollback or release and await cleanup, including invalid asynchronous registration
work. Doctor uses this ownership when loading a context engine for discovery; it
still does not invoke a discovery-only engine factory. `dispose()` must not delete
durable state or disable another registration. Existing raw loader and Gateway
lifetimes do not gain automatic disposal: keep their `cleanup(ctx)` behavior.

Prepared model runtimes for agent runs also own fresh model-selected registrations.
They use the same discovery registration mode and plugin selection, but fresh
registrations bypass the global registry cache. Warm callers share their prepared
generation. Registration resources remain held through admitted work and cleanup;
`dispose()` runs after the final claim releases, including any bounded idle
retention between runs.

Use `api.runContext` to share JSON-compatible, per-run data between a plugin's
admitted agent hooks and its Gateway service registrations. Values are keyed by
run ID, plugin ID, and namespace, so separate prepared-runtime registrations of
the same plugin can exchange admission metadata without sharing closure state.
Scoped hooks can access this data while their invocation is admitted; merely
loading a plugin for inspection does not grant access, and retired registrations
cannot read or write it. Terminal agent-event handlers can still read the data;
the host clears it after those handlers settle. This does not grant scoped hooks
permission to steer runs, inject prompts, or emit process-global events.

Creating a configured or standalone publication does not enable this ownership.
Existing root registries and raw SDK host registrations keep their original owner;
borrowing an already managed generation preserves that source's ownership.
The shared database behind `api.runtime.state` keyed and blob stores remains
process-owned. A registration's disposer must not close that database or delete
its durable rows.

Image and music generation also own fresh registrations acquired by
`api.runtime.imageGeneration.generate(...)` and
`api.runtime.musicGeneration.generate(...)`. They wait for the provider's complete
image or audio buffers and tracked operation cleanup, then await registration disposal
before resolving or rejecting. Existing managed registrations are retained for
the operation; raw host registrations and caller-supplied providers retain their
existing owner. Provider listing still returns caller-owned callbacks and does
not acquire a generation lifetime. Return asynchronous provider work and have
`dispose()` stop and join any additional background work it owns.

Video generation uses the same ownership for
`api.runtime.videoGeneration.generate(...)`, from model-capability lookup through
completed video assets and result metadata. Video assets may contain buffers or
provider-hosted URLs. Downloads after the call returns belong to the caller;
registration disposal must not invalidate those completed artifacts.

`api.runtime.tts.textToSpeechTelephony(...)`, buffered TTS, and host Talk speech
also own fresh provider registrations through configuration, persona preparation,
synthesis, result metadata, and tracked provider cleanup.
These operations retain managed registrations and preserve raw host ownership.
Configured fallback catalogs stay separate from direct preference and override
lookups. Returned audio buffers outlive registration disposal; standard TTS
transcodes and saves those completed buffers after releasing the provider. The
separate synchronous speech lookup and directive-parsing APIs keep their
existing caller lifetime; streaming speech is not part of this finite operation.

Streaming speech owns its provider registrations until stream cleanup finishes.
`api.runtime.tts.textToSpeechStream(...)` preserves an explicit provider
`release()` callback's lifetime after EOF or a read error: callers must still
invoke and await the returned `release()`. Without a provider release callback,
EOF or a read error releases registrations automatically. Stream cancellation
and explicit release start source cancellation and provider cleanup before
joining both, including tracked producer work. Release also handles an unopened
stream. Existing raw host registrations keep their host lifetime.

`api.runtime.tts.prepareTtsRequest(...)` can return opaque provider overrides for
later synthesis. Preparation retains borrowed managed registrations
until the SDK host closes, even if the original inspection is released first.
Repeated preparation from the same source shares the host claim. Raw loader and
Gateway registrations keep their existing lifetime and cache reuse; preparation
does not create a fresh registration for each utterance. The host joins tracked
preparation work before releasing its claims, including work started by a failed
projection.

For `image_generate`, `music_generate`, and `video_generate` tools prepared from an owned inspection,
resources remain held through preflight and, once accepted, through generation, media saving, and
any rollback. A `started` result acknowledges acceptance; it does not mean the
work or cleanup has finished. If the original inspection retires during
preflight, new task admission is rejected. Prepare tools from the current provider
setup before retrying.
An already accepted task keeps its captured resources until its work settles.
When the prepared view copies callbacks from another managed registration, that
source remains available through the task and the prepared view's final disposers,
including cleanup already started by rollback. Final resource release awaits the
borrowed source's cleanup and reports disposal failures. These physical holds do
not restore a retired registration's authority to accept new work.
Raw prepared registries retain their existing host lifetime; this does not enable
automatic physical disposal for all prepared runtimes.

When model-backed image understanding reports request timeout or cancellation,
its prepared runtime borrow stays held until the actual provider operation and
tracked transport cleanup settle.
Supplied managed snapshots retain their original prepared resources, including
adopted donors; raw snapshots keep their caller-owned lifetime. A timeout reports
an unfinished request, not completed resource cleanup.

Executable CLI command registration also uses an owned, uncached registry. Its
resources remain available through asynchronous registration, command actions,
and their tracked cleanup, then `dispose()` runs. Closing command preparation
before parsing does not release those resources. Return asynchronous work from
registrars and actions; a plugin's disposer must also stop and join any background
work it owns before closing resources that work uses. The CLI's bounded cleanup
grace can report pending work without treating that work as completed.
Standalone programmatic CLI calls and caller-owned Commander programs retain
their existing lifecycle. `cli-metadata` remains inert and accepts CLI descriptors
only; keep its `machineOutput` resolver pure and synchronous.

A `surface: "tab"` descriptor adds a sidebar tab to the Control UI. Active
plugins' tab descriptors are advertised to dashboard clients in the gateway
hello (`controlUiTabs`), so the tab appears only while the plugin is enabled.
Bundled plugins may ship a first-class dashboard view for their tab; other
plugins can set `path` to a plugin HTTP route (see
`api.registerHttpRoute(...)`) that the dashboard renders in a sandboxed frame.
`icon` is a dashboard icon name hint, `group` picks the sidebar section
(`control` or `agent`), `order` sorts among plugin tabs, and `requiredScopes`
hides the tab from connections lacking those operator scopes:

For access management and other settings pages, set `placement: "settings"`. The
page appears in the Settings navigation and search instead of Pages, and direct
links open it with the Settings shell. Its URL, plugin renderer, and required
scopes stay unchanged.

Bundled plugins whose page already has a matching native Control UI route can set
`placement: "route:<pluginId>"`. The host rejects native-route claims from external
plugins or from bundled plugins whose ID does not own that route. The sidebar opens
the native route while the descriptor is present instead of mounting the generic
plugin-tab page.

An optional `slug` gives a tab a Control UI address such as `/reports`, prefixed
by `gateway.controlUi.basePath`. It must be one segment of at most 64 characters
matching `^[a-z0-9]+(?:-[a-z0-9]+)*$`. Only `surface: "tab"` accepts it, and it
cannot be combined with `placement: "route:<pluginId>"`. Registration rejects
duplicate slugs from another active plugin (the first registration wins) and
Gateway-owned names: `api`, `plugins`, `plugin`, `focus`, `approve`, `ask`, `share`,
`j`, `v1`, `ui`, `mcp-app-sandbox`, `__openclaw__`, `__openclaw`, `sessions`,
`agent`, `agents`, and check names `health`, `healthz`, `ready`, `readyz`, `startup`,
and `startupz`.

The Control UI ignores slugs matching the first segment of any native route or
alias. If any plugin's exact or prefix HTTP route would match the mounted slug
path, the Gateway omits that slug from the hello and logs a diagnostic. In either
case the tab uses `/plugin?plugin=<pluginId>&id=<tabId>` instead. Generic links to
a tab with an available slug are replaced once in browser history with its slug
path, preserving `p.*` parameters and the fragment. A slug changes only the
Control UI address; it never changes HTTP routing or authentication.

For a gateway-protected external tab, register the descriptor `path` under a
same-plugin `auth: "gateway"` HTTP route. After authenticated bootstrap, the browser gets a
short-lived, HttpOnly grant scoped to that plugin and route root so the
sandboxed frame can load without copying the Gateway bearer token into its URL
or JavaScript. The authenticated parent renews the grant while the external tab
is active and before mounting it after navigation or browser resume. It also
checks the grant from the same opaque sandbox before mounting, so browser
privacy modes that block the cookie leave the panel unavailable.
The frame grant accepts only `GET` and `HEAD` and always carries
`operator.read`; `requiredScopes` controls tab visibility but never widens the
cookie grant. Mutations remain on explicit Gateway-authenticated parent or
bearer surfaces. External tabs require HTTPS/Tailscale Serve or a
browser-trusted loopback origin; plain HTTP on a LAN host shows the
secure-context error instead of mounting a panel that cannot authenticate.
Full third-party-cookie blocking also makes gateway-protected tabs unavailable.
As with all native plugin surfaces, the frame remains inside the installed
plugin trust boundary; OpenClaw does not treat installed plugins as mutually
isolated browser security principals.
Cookie grants use the browser's hostname boundary, not its port boundary. Do
not cohost mutually untrusted services on the Gateway hostname, even on other
ports.
Tabs backed by plugin-managed auth keep their direct iframe behavior and do not
request or require this Gateway grant.

Authenticated, same-origin plugin tabs can request session navigation without
loosening the iframe sandbox. Send this session-only message to the parent
after a user click:

```typescript
window.parent.postMessage(
  { type: "openclaw-plugin-session-open", sessionKey: "agent:writer:project-review" },
  window.location.origin,
);
```

Only `type`, `sessionKey`, and an optional `agentId` are accepted. Omit absent
fields. The key must be routable, at most 512 UTF-16 code units, and contain no
control characters or surrounding whitespace. An explicit agent must match the
agent in a qualified key. The host checks the currently mounted frame,
authenticated descriptor, connection, and frame-grant lifetime before using
normal session navigation. This message grants no session access, accepts no
arbitrary URL, and returns no credentials or session content. Standalone pages
should retain an ordinary Control UI link as their non-embedded path. Use
`buildControlUiSessionPath` from `openclaw/plugin-sdk/session-discussion` to build
that path. For stored sessions, await `prepareStoredSessionControlUiPathResolver()`
once, then use its synchronous resolver with the current config at disclosure. It
returns a path only when normal read routing preserves the stored agent and key.
`parseControlUiSessionPath` validates a received path without choosing an origin.

```typescript
api.session.controls.registerControlUiDescriptor({
  surface: "tab",
  id: "logbook",
  label: "Logbook",
  description: "Your day as a timeline, built from screen snapshots.",
  icon: "sun",
  group: "control",
  requiredScopes: ["operator.write"],
});
```

Use the grouped namespaces for new plugin code:

- `api.session.state.registerSessionExtension(...)`
- `api.session.workflow.enqueueNextTurnInjection(...)`
- `api.session.workflow.steerActiveRun(...)`
- `api.session.workflow.registerSessionSchedulerJob(...)`
- `api.session.workflow.sendSessionAttachment(...)`
- `api.session.workflow.scheduleSessionTurn(...)`
- `api.session.workflow.unscheduleSessionTurnsByTag(...)`
- `api.session.controls.registerSessionAction(...)`
- `api.session.controls.registerControlUiDescriptor(...)`
- `api.agent.events.registerAgentEventSubscription(...)`
- `api.agent.events.emitAgentEvent(...)`
- `api.runContext.setRunContext(...)` / `getRunContext(...)` / `clearRunContext(...)`
- `api.lifecycle.registerRuntimeLifecycle(...)`

The flat aliases `api.emitAgentEvent`, `api.setRunContext`, `api.getRunContext`,
`api.clearRunContext`, `api.registerSessionAction`, `api.sendSessionAttachment`,
`api.scheduleSessionTurn`, and `api.unscheduleSessionTurnsByTag` have been removed.
Use their grouped replacements above. These aliases were deprecated on
2026-07-25 with a `removeAfter` date of 2026-10-01; see the
[removal timeline](/plugins/sdk-migration/removal-timeline).

The other equivalent flat methods remain deprecated compatibility aliases for
existing plugins. New plugin code should use the grouped namespaces. Steering
is exposed only through `api.session.workflow.steerActiveRun(...)`.

`api.agent.events.registerAgentEventSubscription(...)` accepts optional `streams`
and `phases` filters:

```typescript
api.agent.events.registerAgentEventSubscription({
  id: "tool-starts",
  streams: ["tool"],
  phases: ["start"],
  handle(event, ctx) {
    ctx.setRunContext("lastToolStart", { timestamp: event.ts });
  },
});
```

Both filters must match for delivery. Omit a filter or pass an empty array to
receive all public streams or all phases, respectively. To receive private
[tool attempt and review events](/plugins/hooks/tool-policy#tool-attempts-and-automatic-reviews),
include `exec_audit` in `streams`. `phases` must be an array of non-empty
strings; registration trims each string. A non-empty phase filter matches only
events whose `data` is an object with a string `phase` in that list. Events with
no phase or a non-string phase are excluded.
Set `payload: "metadata"` to retain only own enumerable top-level `data` fields
containing strings of at most 256 UTF-16 code units, numbers, booleans, or `null`,
without reading accessors. On `exec_audit` events with no own `data.pluginId` field,
`data.toolCallId` follows the worker limit of 256 Unicode code points. Omitted
`payload` or `"full"` preserves the full cloned payload.

When a Gateway exec call waits in place for a decision, the `lifecycle` event
with `data.phase: "waiting-approval"` includes `data.approval.command` and
`data.approval.host` in the full payload. These are the command and host sent
for approval. A plugin can show them without observing the tool start. Treat the
command as sensitive. Metadata subscriptions and Gateway chat clients receive
only the phase, `approvalId`, and `toolCallId` when present.

Clear the pending card on `approval-resolved` with the same `approvalId`, even
if the run was cancelled. This phase ends the wait and does not indicate consent.
In-place waits do not emit a second request on the `approval` stream. For a
handoff, use the existing `approval` event with `data.phase: "requested"`.

Subscribe narrowly: event payloads are cloned per matching subscription. The
host applies stream and phase filters before cloning payloads or allocating
handler context. Filtering out terminal lifecycle events does not prevent
host-owned terminal bookkeeping or run-context cleanup; cleanup still waits
for pending subscription handlers within the host's bounded grace period.

`scheduleSessionTurn(...)` is a session-scoped convenience over the Gateway
Cron scheduler. Cron owns timing and run history; the Plugin SDK only constrains
the target session, plugin-owned naming, and cleanup.

Within session extensions, `openclaw/plugin-sdk/agent-sessions` provides the host's
model-selection helpers. Exact provider/model IDs take precedence over case-insensitive
matches; ambiguous references need exact provider and model IDs. Pass the provider
separately when distinct identities share a combined reference. Human-name
matching, alias/date version selection, and case-insensitive glob scopes remain
available.

`ModelRegistry.fork(authStorage, publishedModels?)` creates an isolated registry.
`authStorage` supplies that caller's credentials. The optional `publishedModels`
is a read-only map from provider ID to complete validated runtime model rows;
an empty array withdraws that provider's rows. Omitted providers keep the captured
catalog. Forks retain the current source's authored request settings and runtime
registrations, and later `refresh()` calls retain the captured model publication.
Published model metadata does not supply credentials or authorize an account.
The optional argument requires a host release containing executable catalog
publication; the v2026.9.4 host supports only `fork(authStorage)`.
This session-extension subpath is runtime-only and does not publish TypeScript
declarations.

Session extension SDK and supported TypeBox imports share the host's modules.

The contracts intentionally split authority:

- External plugins can own session extensions, UI descriptors, commands, tool
  metadata, next-turn injections, and normal hooks.
- Trusted tool policies run before ordinary `before_tool_call` hooks and are
  host-trusted. Bundled policies run first; installed-plugin policies require
  explicit enablement plus their local ids in
  `contracts.trustedToolPolicies`, and run next in plugin-load order. Policy ids
  are scoped to the registering plugin.
- Reserved command ownership is bundled-only. External plugins should use their
  own command names or aliases.
- `allowPromptModification=false` disables prompt-mutating hooks including
  `agent_turn_prepare`, `before_prompt_build`, `heartbeat_prompt_contribution`,
  and `enqueueNextTurnInjection`.

Examples of non-Plan consumers:

| Plugin archetype             | Hooks used                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Approval workflow            | Session extension, command continuation, next-turn injection, UI descriptor                                                            |
| Budget/workspace policy gate | Trusted tool policy, tool metadata, session projection                                                                                 |
| Background lifecycle monitor | Runtime lifecycle cleanup, agent event subscription, session scheduler ownership/cleanup, heartbeat prompt contribution, UI descriptor |
| Setup or onboarding wizard   | Session extension, scoped commands, Control UI descriptor                                                                              |

<Note>
  Reserved core admin namespaces (`config.*`, `exec.approvals.*`, `wizard.*`,
  `update.*`) always stay `operator.admin`, even if a plugin tries to assign a
  narrower gateway method scope. Prefer plugin-specific prefixes for
  plugin-owned methods.
</Note>

<Accordion title="When to use tool-result middleware">
  Bundled plugins and explicitly enabled installed plugins with matching
  manifest contracts can use `api.registerAgentToolResultMiddleware(...)` when
  they need to rewrite a tool result after execution and before the runtime
  feeds that result back into the model. This is the trusted runtime-neutral
  interface for async output reducers such as tokenjuice.

Plugins must declare `contracts.agentToolResultMiddleware` for each targeted
runtime. Supported ids are `agentsapi`, `codex`, and `openclaw`; for example,
`["agentsapi", "codex", "openclaw"]`. Omitting registration `runtimes` uses
all supported runtimes declared in the manifest. An explicit registration scope
can select a subset of those declared runtimes.

Installed plugins without that contract, or without explicit enablement, cannot
register this middleware; keep
normal OpenClaw plugin hooks for work that does not need pre-model tool-result
timing. The old
embedded-runner-only extension factory registration path has been removed.
</Accordion>

## Sandbox backends

`openclaw/plugin-sdk/sandbox` owns backend registration, remote filesystem bridges,
and remote-shell execution. Register a backend with
`registerSandboxBackend(id, { factory, manager, resolveWorkdir })` and dispose the
registration with the plugin lifecycle.

A backend that allocates external resources can provide `reserveRuntimeId(params)`
to generate a fresh candidate ID without contacting its provider. Core reserves
one generation per backend/scope in the sandbox registry before calling the
factory. Replays receive the original reserved `workspaceDir`, including shared
scopes reached from a different caller workspace. The
`ReservedSandboxBackendFactoryV1` contract requires `runtimeId` and
`assertRuntimeCurrent` through `CreateReservedSandboxBackendParamsV1`. The
authority check is synchronous: provision that exact ID and recheck after awaited
work before side effects. Prepared exec specifications carry this check as
`assertCurrent`, which the process supervisor retains through queued admission
and native process construction. Recreate rejects work still awaiting admission;
already-admitted commands follow the backend's normal shutdown lifecycle. Unknown
provisioning failures retain the ID for replay. Throw
`SandboxRuntimeRetiredError(runtimeId)` only after the provider confirms that exact
generation is permanently released. Core replaces it at most once per request.
Recreate and prune keep failed cleanup recorded and prevent late publication.

Use `createRemoteShellSandboxBackend(params, options)` to reuse the shared
workspace bootstrap, skills refresh, workdir validation, and filesystem bridge.
`options.createSession` returns a `RemoteShellSandboxSession`. For a reserved
backend, set `options.runtimeId` to `params.runtimeId`; `backendId` defaults to
`params.cfg.backend`. `configLabel` and `configLabelKind` describe the runtime.
By default, paths still derive from `params.cfg.ssh.workspaceRoot` and the sandbox
scope. `preprovisionedWorkdir: { runtimeId, remoteWorkspaceDir }` adopts an existing
placement-owned worktree without seeding or refreshing its files.

Before seeding or adopting a remote runtime, the shared backend verifies custody
of the runtime root and every ancestor. A concurrent publication winner must pass
the same runtime-root check. See [SSH workspace ownership](/gateway/sandboxing/ssh-backend).
Preprovisioned worktrees remain under their placement lifecycle's ownership.

Initial seeding stages all required workspace trees beside the final runtime root
and atomically publishes the complete directory without replacement. Concurrent
publication preserves the first workspace, even if a caller later empties its
root. Existing roots remain
authoritative without a new completion marker. Normal failures and lost publish
races remove only their exact temporary directory, restoring owner access to
read-only staged directories without following symlinks. Abrupt process loss or an
unreachable provider can leave a `<runtime-root>.bootstrap-<uuid>` sibling; it is
never treated as a completed workspace. Remove only a known orphan after
initialization has stopped. Releasing a Crabbox lease removes these artifacts with
the machine; static SSH does not glob-delete siblings during runtime cleanup.

`createRemoteShellSandboxSession({ buildCommand, assertCurrent, dispose })` derives
command execution, guarded tar uploads, and private exec-script staging from one
transport adapter. `buildCommand({ remoteCommand, tty })` returns local `argv`,
`env`, and optional `cwd`. The local environment belongs to the transport process;
the requested remote environment is staged separately. `cwd` must identify the
provider's owning workspace when repository admission depends on it. It also
travels in `SandboxBackendExecSpec` to the process supervisor, independently of the
remote workdir. The returned session exposes `runCommand`, `uploadDirectory`,
`prepareExec`, and `dispose`. Optional `dispose` releases local session resources
after completion or failure; optional `formatFailure(stderr, exitCode)` customizes
command failure messages. Remote PTY requests affect the command built by the
adapter; the local transport still runs with piped input.

Pass the reserved `assertRuntimeCurrent` as the session's `assertCurrent`. Optional
`prepareCurrent` performs asynchronous physical selection checks before the final
synchronous assertion; supply it on both the session and returned
`SandboxBackendExecSpec` when deferred execution needs that preparation. Core
exec consumers await it at process admission, after approval and transport setup.
The assertion still owns immediate in-process revocation. The
shared owner checks it around asynchronous preparation, and uploads recheck after
local traversal immediately before spawning. Provider authority remains with the
transport command: preparing local argv or retaining connection credentials does
not authorize a later effect. Staging, execution, uploads, and cleanup must all
cross that provider boundary. Cleanup retains the same provider admission even
when it follows a failed or revoked core operation.

The Crabbox adapter uses `crabbox exec --id <lease-id> [--pty] -- /bin/sh -c ...`
and `stop --current-repo --id <lease-id>` from the original owning workspace. Its
pre-allocation `exec --check` check requires `execution` and `currentRepoStop` to
both be true; initial support is for direct Daytona leases. Static SSH continues
to use its existing settings through an adapter into the same workspace owner.

## Docked link readers

A link reader lets an enabled plugin claim supported HTTPS links and render a
passive document beside chat. Core owns the dock, browser-style tabs, history,
keyboard behavior, and safe Markdown rendering. The plugin owns URL policy,
service requests, caching, and the document data. This is not a plugin JavaScript
loader or a framed external website.

Register read-scoped Gateway methods and a contribution descriptor:

```typescript
import type { ControlUiLinkReaderDocument } from "openclaw/plugin-sdk/control-ui-link-reader";

api.registerGatewayMethod(
  "notes.read",
  async ({ params, respond }) => {
    // Validate params.url against your service and bound the response before returning it.
    const document: ControlUiLinkReaderDocument = await readNotesDocument(params);
    respond(true, document, undefined);
  },
  { scope: "operator.read" },
);

api.session.controls.registerControlUiDescriptor({
  surface: "link-reader",
  id: "notes",
  label: "Notes",
  icon: "book",
  requiredScopes: ["operator.read"],
  linkReader: {
    hosts: ["notes.example"],
    pathPattern: "^/documents/[a-z0-9-]+$",
    detailMethod: "notes.read",
  },
});
```

The descriptor is advertised in `hello.controlUiLinkReaders` and live plugin capability snapshots only when its
plugin is loaded, the caller has the required scopes, and every referenced
method belongs to that same plugin with `operator.read` scope. Hidden and control-plane write methods do not advertise a reader. Registration can happen
before or after method registration; projection checks the completed registry.
Plugin enablement and reload update contributions through the existing `plugins.changed` capability-refresh flow.
The UI clears removed contributions and ignores stale request results.

The `linkReader` fields are:

| Field           | Contract                                                                                                                                                                                            |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hosts`         | One to sixteen exact lowercase DNS hostnames; no scheme, wildcard, or port.                                                                                                                         |
| `pathPattern`   | An anchored JavaScript Unicode regular expression, at most 1,024 characters, matched against the URL pathname. Installed plugin code owns the pattern; keep it simple and predictable.              |
| `detailMethod`  | Same-plugin read method receiving `{ url, agentId?, refresh?, section? }` and returning a `ControlUiLinkReaderDocument`.                                                                            |
| `previewMethod` | Optional same-plugin read method receiving `{ url, agentId?, refresh? }` and returning a `ControlUiLinkReaderPreview` for hover or keyboard focus. Omit it for URLs that should not fetch previews. |
| `imageMethod`   | Optional same-plugin read method receiving `{ url }` and returning `{ url, dataUrl }` for inline images.                                                                                            |

A reader may opt into progressive detail loading with `progressive: true`.
The host requests `section: "overview"` first; that response is a normal document
with its title and Markdown body, an opaque `revision`, and `deferredSections`
containing any of `"checks"`, `"files"`, and `"discussion"`. Deferred sections
are intentional omissions, not partial upstream failures. The host can request
checks and discussion independently and files on demand, using the same detail
method and `section` field. Every section response still includes `url`, `title`,
and `body` plus the selected section's fields and the same source `revision`.
The host merges only that section's fields and rejects mismatched revisions;
plugins must not label current mutable content with an older cached revision.
Checks own `checks`; files own `files` and their total/truncation fields;
discussion owns `comments` and their total/truncation fields. Each request must
independently authorize source access and current caller lifetime. Do not retain
caller-bound authority for another section or start work beyond the request.
Omitting `section` retains the full-document response, including for older hosts
and tools. Readers without `progressive: true` receive the existing full-document
request. The existing `ControlUiLinkReaderDetailParams` and
`ControlUiLinkReaderDocument` exports describe these fields without extra SDK aliases.

A reader may set `sessionScoped: true` to receive the foreground pane's `sessionKey`
on preview and detail requests. This is a context hint, never authority: its Gateway
method must authorize the current operator and exact session before reading private
data. Hovercard caches and seeds retire when that pane changes sessions. Readers
without this flag retain the public request shape.

Preview and detail requests include the selected `agentId` when available and
accept `refresh: true` to wait for fresh metadata. An explicitly `stale` preview
gets one refresh attempt; a still-stale or failed refresh retains a labeled cached
preview with short backoff. Fresh reader details update matching hovercards in
the same connection, agent, and pane session without waiting for their browser cache
to expire. The receiving owner must authorize identity
selection rather than treating this hint as access authority.

Method names are bounded to 128 characters. Credentials in URLs and non-HTTPS
URLs are never intercepted. A descriptor is a routing hint, not authorization
or input validation: each plugin method still validates its URL, source access,
and request parameters. Ordinary modified clicks, downloads, unsupported links,
and explicit external actions keep their native destination.

The exported passive models include a source `url`, `title`, optional subtitle,
author, dates, badge, and label/value metadata. A badge can include an optional
`timestamp` for its status event (for example, a merge or closure). The reader
displays that timestamp beside the badge in the browser's local time, falling
back to `createdAt` when it is absent. Keep `createdAt` as the original creation
time; the plugin owns selecting the event timestamp. A document adds Markdown `body`,
optional comments and changed-file patches, totals, and explicit partial or
truncated flags. Comment IDs and source links, review context labels, and badge
text come from the plugin rather than service-specific conditions in core.
`filesExpanded` optionally selects the initial file-diff view. Badge tones are
`neutral`, `positive`, `negative`, `attention`, and `accent`. Metadata entries may
include `tone: "positive" | "negative"` to emphasize their values with the theme’s
green/red colors in previews and the reader. Omit `tone` for neutral values; the
host does not infer it from labels or signed numbers. Use an empty metadata label
for a compact value-only preview, and return a fuller metadata list in the detail
document when needed.

`authorUrl` optionally links the primary author to an HTTPS profile on the source
origin. `coAuthors` carries a bounded list of `{ name, imageUrl? }` entries, with
`coAuthorCount` for the total when not all names are included. Hovercards show up
to three available portraits and a `+N` remainder; missing portraits remain in
that count. Failed images retain initials without dropping an author. Names are
also available to assistive technology and in the full reader. Author images
keep the preview’s anonymous-image rules; these are not Gateway user identities.

A document can also include passive `checks`:

```typescript
checks?: {
  state: "success" | "failure" | "pending" | "neutral" | "unavailable";
  summary: string;
  total: number;
  items: Array<{
    name: string;
    state: "success" | "failure" | "pending" | "neutral";
    detail?: string;
    url?: string;
  }>;
  truncated?: boolean;
  url?: string;
  commit?: string;
};
```

The plugin owns summaries, item details, bounded HTTPS source links, aggregation,
and exact source revision (`commit`). The host renders these facts, not service
rules or a mergeability decision. `total` is the known check-context count and
can be incomplete when `truncated` or `unavailable`. Set `truncated` when the
item list is incomplete, including when a source could not be read. Preserve
the document body if an optional checks request fails, and never report success
from incomplete data. An empty complete list is `neutral`.

The bundled GitHub reader reads check runs and legacy commit statuses with the
request's admitted read identity (or anonymously) for the pull request's exact
head SHA, not its base or test-merge commit. It reads
one page of at most 100 entries from each API and returns at most 100 items; it
does not follow pagination links. GitHub's `filter=latest` selects check runs;
the reader retains every distinct run ID rather than inferring workflow identity
from an app and job name. Identically named jobs from different workflows remain
separate, so a newer success cannot hide an independent failure. Legacy statuses
remain separate from check runs and use the latest case-insensitive context.
Known failures outrank pending work, which
outranks unavailable data; only complete data can produce success or neutral.
Canceled, timed-out, stale, and action-required runs count as failures; skipped
and neutral runs remain neutral. Partial results retain known items and an
explicit incomplete summary. PR snapshots share the existing document cache
for 30 seconds. Refreshing an overview retires its cached sections; a subsequent
checks request reads both CI sources for that overview's head. A full-document
refresh rereads the PR and both CI sources. On-demand PR files use a fresh head
and reject a diff if that head changes during the read. This surface neither
evaluates required-check rules nor claims that a PR can merge.

Return only bounded data appropriate for the caller. Rendered content cannot
activate embedded app widgets, script, file actions, or code execution. Inline
remote images use anonymous CORS and no referrer unless the reader declares
`imageMethod`. That method resolves images through the plugin when the source
does not support browser CORS. It must validate the source and every redirect,
bound response size and time, and return the requested URL with a normalized
base64 raster image data URL; SVG and HTML are not supported. Do not forward
browser cookies or service credentials to image hosts. The host displays the
validated image data without executing remote content. The host accepts PNG, JPEG, GIF, and WebP data up to
2 MiB per image, queues at most four concurrent requests, and limits each
document resolver to 32 unique images and 8 MiB of encoded image data. Images
the resolver cannot serve retain the original anonymous-CORS path. If that also
fails, they retain an external link. Use an explicit error response for unavailable content
so the UI can offer retry and the original URL.
