---
summary: "Session extensions, trusted tool policies, Control UI descriptors, and runtime lifecycle"
title: "Plugin SDK host hooks for workflow plugins"
sidebarTitle: "Host hooks"
read_when:
  - You are building a workflow, approval, or policy plugin that participates in the host lifecycle
  - You are registering a Control UI descriptor or session action
  - You need trusted tool policy or tool-result middleware
---

For plugins that take part in the session and run lifecycle: approval workflows,
workspace policy gates, background monitors, setup wizards, and UI companions. Part
of the [Plugin SDK overview](/plugins/sdk-overview).

## Host hooks for workflow plugins

| Method                                                                               | What it does                                                                                                                                         |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api.session.state.registerSessionExtension(...)`                                    | Plugin-owned, JSON-compatible session state projected through Gateway sessions                                                                       |
| `api.session.workflow.enqueueNextTurnInjection(...)`                                 | Durable exactly-once context for the next agent turn in one session                                                                                  |
| `api.session.workflow.steerActiveRun(...)`                                           | Steer the active run                                                                                                                                 |
| `api.session.workflow.registerSessionSchedulerJob(...)`                              | Cleanup metadata for plugin-owned scheduler jobs; does not schedule work                                                                             |
| `api.session.workflow.sendSessionAttachment(...)`                                    | Bundled only. Send a file to the active direct-outbound session route                                                                                |
| `api.session.workflow.scheduleSessionTurn(...)` / `unscheduleSessionTurnsByTag(...)` | Bundled only. Session turns scheduled through Gateway cron, with cleanup by tag                                                                      |
| `api.session.controls.registerSessionAction(...)`                                    | Typed session actions that clients can dispatch through the Gateway                                                                                  |
| `api.session.controls.registerControlUiDescriptor(...)`                              | Control UI contributions; the `tab`, `widget`, and `link-reader` surfaces are rendered                                                               |
| `api.agent.events.registerAgentEventSubscription(...)`                               | Sanitized event subscriptions for workflow state and monitors                                                                                        |
| `api.agent.events.emitAgentEvent(...)`                                               | Emit an agent event                                                                                                                                  |
| `api.runContext.setRunContext(...)` / `getRunContext(...)` / `clearRunContext(...)`  | Per-run plugin data, cleared when the run ends                                                                                                       |
| `api.lifecycle.registerRuntimeLifecycle(...)`                                        | Cleanup callbacks for plugin-owned resources on reset, delete, and reload                                                                            |
| `api.registerTrustedToolPolicy(...)`                                                 | Trusted tool policy that can block or rewrite tool params before ordinary hooks                                                                      |
| `api.registerToolMetadata(...)`                                                      | Tool catalog display metadata                                                                                                                        |
| `api.registerCommand(...)`                                                           | Scoped plugin commands; results set `continueAgent` (`true` or `{ prompt }`) or `suppressReply`; Discord native commands: `descriptionLocalizations` |

### Permissions

- External plugins can own session extensions, UI descriptors, commands, tool
  metadata, next-turn injections, and normal hooks.
- Trusted tool policies from installed plugins need explicit enablement and their
  local ids in `contracts.trustedToolPolicies`. Bundled policies run first, then
  installed ones in plugin-load order.
- Reserved command names are bundled only. Use your own names or aliases.
- `allowPromptModification=false` disables prompt-mutating hooks, including
  `agent_turn_prepare`, `before_prompt_build`, `heartbeat_prompt_contribution`,
  and `enqueueNextTurnInjection`.

### Runtime cleanup

`registerRuntimeLifecycle` accepts `cleanup(ctx)` and `dispose()`. OpenClaw calls
`dispose()` when it releases a registration it created for one operation, such as
an inspection, an agent run, media generation, or a CLI command. It waits for that
work to settle first. Registrations that live as long as the Gateway use only
`cleanup(ctx)`.

- Return your asynchronous work so OpenClaw can wait for it. Stop any other
  background work in `dispose()`.
- Do not delete durable state, close the `api.runtime.state` database, or disable
  another registration in `dispose()`.
- After `api.runtime.tts.textToSpeechStream(...)`, call and await the returned
  `release()` when there is one, even after the stream ends or fails.
- A `started` result from `image_generate`, `music_generate`, or `video_generate`
  means the task was accepted, not finished.

### Run context

`api.runContext` shares JSON-compatible data between a plugin's agent hooks and its
Gateway services. Values are keyed by run ID, plugin ID, and namespace. Handlers for
the final agent event can still read them; the host clears them afterwards.

## Control UI tabs

A `surface: "tab"` descriptor adds a sidebar tab while the plugin is enabled.

| Field            | Use                                                                                                                                                                                                |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `path`           | A plugin HTTP route (see `api.registerHttpRoute(...)`) shown in a sandboxed frame                                                                                                                  |
| `icon`           | Dashboard icon name hint                                                                                                                                                                           |
| `group`          | Sidebar section: `control` or `agent`                                                                                                                                                              |
| `order`          | Sort order among plugin tabs                                                                                                                                                                       |
| `requiredScopes` | Hides the tab from connections without these operator scopes                                                                                                                                       |
| `placement`      | `"settings"` shows the page in Settings navigation and search instead of Pages. `"route:<pluginId>"` is for bundled plugins that have a matching native route                                      |
| `slug`           | Address such as `/reports`, under `gateway.controlUi.basePath`. One segment, at most 64 characters, matching `^[a-z0-9]+(?:-[a-z0-9]+)*$`. Cannot be combined with `placement: "route:<pluginId>"` |

Registration rejects a slug that another active plugin uses, and these names:
`api`, `plugins`, `plugin`, `focus`, `approve`, `ask`, `share`, `j`, `v1`, `ui`,
`mcp-app-sandbox`, `__openclaw__`, `__openclaw`, `sessions`, `agent`, `agents`,
`health`, `healthz`, `ready`, `readyz`, `startup`, and `startupz`. A slug that
matches a native Control UI route or a plugin HTTP route is not used. The tab then
opens at `/plugin?plugin=<pluginId>&id=<tabId>`.

To protect a tab, put its `path` under a same-plugin `auth: "gateway"` HTTP route.
The browser gets a short-lived, HttpOnly cookie for that route, so the frame loads
without the Gateway token.

- The cookie allows only `GET` and `HEAD`, with `operator.read`. `requiredScopes`
  hides the tab but does not change the cookie. Send changes through the parent
  page or an authenticated Gateway request.
- Protected tabs need HTTPS, Tailscale Serve, or a browser-trusted loopback origin.
  Plain HTTP on a LAN host shows a secure-context error.
- Browsers that block all third-party cookies cannot show these tabs.
- Tabs with plugin-managed auth do not use this cookie.

<Warning>
Cookies cover every port on a hostname. Do not run untrusted services on the
Gateway's hostname, even on other ports. Installed plugins are trusted code and are
not isolated from each other.
</Warning>

### Open a session from a tab

An authenticated, same-origin tab can ask the parent to open a session after a user
click:

```typescript
window.parent.postMessage(
  { type: "openclaw-plugin-session-open", sessionKey: "agent:writer:project-review" },
  window.location.origin,
);
```

Only `type`, `sessionKey`, and an optional `agentId` are accepted. Omit absent
fields. The key can have at most 512 UTF-16 code units and no control characters or
surrounding whitespace. An explicit agent must match the agent in a qualified key.
The message grants no session access and returns no data.

For a link outside the frame, build the path with `buildControlUiSessionPath` from
`openclaw/plugin-sdk/session-discussion`. For stored sessions, await
`prepareStoredSessionControlUiPathResolver()` once, then call its synchronous
resolver with the current config. `parseControlUiSessionPath` validates a received
path.

### Tab example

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

### Flat aliases

These flat aliases are removed: `api.emitAgentEvent`, `api.setRunContext`,
`api.getRunContext`, `api.clearRunContext`, `api.registerSessionAction`,
`api.sendSessionAttachment`, `api.scheduleSessionTurn`, and
`api.unscheduleSessionTurnsByTag`. Use the grouped methods above. The other flat
forms are deprecated.

## Agent event subscriptions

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

- Both filters must match. Omit a filter, or pass an empty array, to receive all
  public streams or all phases.
- `phases` must contain non-empty strings. A phase filter excludes events without a
  string `phase` in `data`.
- For private
  [tool attempt and review events](/plugins/hooks/tool-policy#tool-attempts-and-automatic-reviews),
  include `exec_audit` in `streams`.
- `payload: "metadata"` keeps only top-level `data` fields that are strings of at
  most 256 UTF-16 code units, numbers, booleans, or `null`. The default, `"full"`,
  keeps everything.

Subscribe narrowly, because each matching subscription gets its own copy of the
payload.

## Model registry in session extensions

Within session extensions, `openclaw/plugin-sdk/agent-sessions` provides the host's
model-selection helpers. This subpath has no TypeScript declarations. Exact
provider and model IDs take precedence over case-insensitive matches. Pass the
provider separately when different models share a combined reference.

`ModelRegistry.fork(authStorage, publishedModels?)` creates an isolated registry.
`authStorage` supplies the caller's credentials. `publishedModels` is a read-only
map from provider ID to complete model rows; an empty array removes that provider's
rows, and omitted providers keep the current catalog. It does not supply
credentials. The v2026.9.4 host supports only `fork(authStorage)`.

## Examples

| Plugin archetype             | Hooks used                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Approval workflow            | Session extension, command continuation, next-turn injection, UI descriptor                                                            |
| Budget/workspace policy gate | Trusted tool policy, tool metadata, session projection                                                                                 |
| Background lifecycle monitor | Runtime lifecycle cleanup, agent event subscription, session scheduler ownership/cleanup, heartbeat prompt contribution, UI descriptor |
| Setup or onboarding wizard   | Session extension, scoped commands, Control UI descriptor                                                                              |

<Note>
  The core namespaces `config.*`, `exec.approvals.*`, `wizard.*`, and `update.*`
  always require `operator.admin`. Use a plugin-specific prefix for your own Gateway
  methods.
</Note>

<Accordion title="When to use tool-result middleware">
  Use `api.registerAgentToolResultMiddleware(...)` to rewrite a tool result before
  the model sees it. Use normal plugin hooks for anything else.

Declare each targeted runtime in `contracts.agentToolResultMiddleware`. Supported
ids are `agentsapi`, `codex`, and `openclaw`. Registration `runtimes` can select a
subset; without it, all declared runtimes apply. Installed plugins need this
contract and explicit enablement.
</Accordion>

## Sandbox backends

`openclaw/plugin-sdk/sandbox` handles backend registration, remote filesystem
bridges, and remote-shell execution. Register a backend with
`registerSandboxBackend(id, { factory, manager, resolveWorkdir })`, and dispose the
registration when the plugin stops.

For discovery by a fresh `openclaw agent exec` process, register the backend under its plugin manifest ID.

Set `capabilities.runtimeLifetime` to `"command"` when factory creation allocates no durable runtime and each command releases its OS resources before it settles, including after errors and cancellation. This allows `openclaw agent exec` to use the backend with temporary state. Backends that keep a machine, container or provider lease use an explicit persistent `--state-dir` so the registry retains their runtime IDs.

### Expose a protected skill installation

A backend with identical host and guest paths can implement
`attestInstalledSkill({ sourceFile, sourceRoot, synchronizedSourceFile, materializedFile })`.
This hook applies to session- and agent-scoped backends with a custom `createFsBridge`.
Backends using the standard filesystem bridge or `readOnlyResourceMounts` use the Gateway's mount-based skill projection.
The Gateway calls it for a skill that matched the turn's trusted installation and completed synchronization.
Check the source directory against its recorded physical identity and the synchronized content against the source.
Return `{ assertCommand }` when the existing command policy protects both directories from writable aliases.
Return `null` when the backend cannot certify the synchronized directory.
The Gateway exposes the parent of `materializedFile` through `sandbox.installedSkillRoots`. Once a tool factory
reads that skill's directory, the Gateway calls `assertCommand(spec)` before executing commands issued through
that factory's sandbox. Reject the command if its policy, installation identity, or content has changed.
Attachment delivery still requires the separate
`readOnlyResourceMounts` capability.

### Reserve a runtime ID

A backend that allocates external resources can provide `reserveRuntimeId(params)`.
It returns a fresh ID without contacting the provider. The factory then follows
`ReservedSandboxBackendFactoryV1` and receives `runtimeId` and
`assertRuntimeCurrent` through `CreateReservedSandboxBackendParamsV1`.

- Provision that exact ID. Call the synchronous `assertRuntimeCurrent` after
  awaited work and before side effects.
- A retry receives the same ID and `workspaceDir`. An unknown provisioning failure
  keeps the ID.
- Throw `SandboxRuntimeRetiredError(runtimeId)` only after the provider confirms
  that it permanently released that runtime. Core then replaces it once per
  request.

### Remote shell backends

`createRemoteShellSandboxBackend(params, options)` provides workspace setup, skill
refresh, workdir validation, and the filesystem bridge.

| Option                           | Use                                                                                                   |
| -------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `createSession`                  | Returns a `RemoteShellSandboxSession`                                                                 |
| `runtimeId`                      | For a reserved backend, `params.runtimeId`                                                            |
| `backendId`                      | Defaults to `params.cfg.backend`                                                                      |
| `configLabel`, `configLabelKind` | Describe the runtime                                                                                  |
| `preprovisionedWorkdir`          | `{ runtimeId, remoteWorkspaceDir }` uses an existing worktree without copying or refreshing its files |

By default, remote paths come from `params.cfg.ssh.workspaceRoot` and the sandbox
scope. An existing remote workspace is never overwritten. If setup is interrupted, a
`<runtime-root>.bootstrap-<uuid>` directory can remain on the remote host. Remove it
only after setup has stopped. See
[SSH workspace ownership](/gateway/sandboxing/ssh-backend).

`createRemoteShellSandboxSession({ buildCommand, assertCurrent, dispose })` builds a
session from one transport adapter, with `runCommand`, `uploadDirectory`,
`prepareExec`, and `dispose`.

- `buildCommand({ remoteCommand, tty })` returns local `argv`, `env`, and optional
  `cwd`. `env` is for the transport process, not the remote command. Set `cwd` when
  the provider needs its own workspace directory.
- Pass the reserved `assertRuntimeCurrent` as `assertCurrent`.
- Optional `prepareCurrent` runs asynchronous checks before that assertion. Supply it
  on both the session and the returned `SandboxBackendExecSpec`.
- Optional `formatFailure(stderr, exitCode)` customizes command errors.
- Your transport command must enforce the provider's authorization for every
  command, upload, and cleanup.

## Docked link readers

A link reader lets an enabled plugin claim supported HTTPS links and show a
document beside chat. Core renders the dock, tabs, history, and safe Markdown. Your
plugin supplies the document data. It cannot load JavaScript or frame an external
website.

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

The reader is available only when its plugin is loaded, the caller has the required
scopes, and every method belongs to that plugin with `operator.read` scope.

The `linkReader` fields are:

| Field           | Contract                                                                                                                                                                                            |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hosts`         | One to sixteen exact lowercase DNS hostnames; no scheme, wildcard, or port.                                                                                                                         |
| `pathPattern`   | An anchored JavaScript Unicode regular expression, at most 1,024 characters, matched against the URL pathname. Installed plugin code owns the pattern; keep it simple and predictable.              |
| `detailMethod`  | Same-plugin read method receiving `{ url, agentId?, refresh?, section? }` and returning a `ControlUiLinkReaderDocument`.                                                                            |
| `previewMethod` | Optional same-plugin read method receiving `{ url, agentId?, refresh? }` and returning a `ControlUiLinkReaderPreview` for hover or keyboard focus. Omit it for URLs that should not fetch previews. |
| `imageMethod`   | Optional same-plugin read method receiving `{ url }` and returning `{ url, dataUrl }` for inline images.                                                                                            |
| `progressive`   | Optional. Load a document [in sections](#progressive-documents).                                                                                                                                    |
| `sessionScoped` | Optional. Adds the pane's `sessionKey` to preview and detail requests.                                                                                                                              |

- Method names can have at most 128 characters. URLs with credentials and non-HTTPS
  URLs are never intercepted.
- The descriptor, `agentId`, and `sessionKey` do not authorize anything. Each method
  must validate its URL, parameters, and source access, and authorize the operator
  and session before it reads private data.
- `refresh: true` asks for fresh metadata. A preview marked `stale` gets one refresh
  attempt.
- If content is unavailable, return an explicit error so the UI can offer a retry
  and the original URL.

### Progressive documents

With `progressive: true`, the host first requests `section: "overview"`. Return the
title and Markdown body, an opaque `revision`, and `deferredSections` with any of
`"checks"`, `"files"`, and `"discussion"`. The host requests those sections later
through the same detail method.

Each section response includes `url`, `title`, `body`, the same `revision`, and the
section's own fields. A different revision is rejected, so do not label current
content with an older revision. Authorize each request separately. When `section` is
absent, return the full document.

### Document fields

- Previews and documents have a source `url`, `title`, and optional subtitle, author,
  dates, badge, and label/value metadata. A document adds a Markdown `body`, and
  optional comments, changed-file patches, totals, and partial or truncated flags.
- `filesExpanded` selects the initial file-diff view.
- Badge tones are `neutral`, `positive`, `negative`, `attention`, and `accent`. A
  badge `timestamp` is the time of its status event; without it, the reader shows
  `createdAt`.
- Metadata entries can have `tone: "positive" | "negative"`. An empty label makes a
  value-only entry.
- `authorUrl` links the author to an HTTPS profile on the source origin. `coAuthors`
  lists `{ name, imageUrl? }`, and `coAuthorCount` is the total when some are left
  out. Hovercards show up to three portraits.

A document can also include `checks`:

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

Set `commit` to the exact source revision and `truncated` when the item list is
incomplete. Never report success from incomplete data. An empty complete list is
`neutral`. If checks cannot be read, still return the document body.

### Images

Content cannot run scripts, widgets, or file actions. Inline remote images load with
anonymous CORS and no referrer. If the source does not support browser CORS, declare
`imageMethod`:

- Validate the source and every redirect, and limit response size and time.
- Return the requested URL and a base64 PNG, JPEG, GIF, or WebP data URL. SVG and
  HTML are not supported.
- Do not forward browser cookies or service credentials to image hosts.

Limits: 2 MiB per image, 32 images and 8 MiB of encoded data per document. Images
over the limit load directly, or show as a link if that fails.
