---
summary: "Build plugins with typed operations, native pages, and replaceable Control UI views"
title: "Feature plugins"
read_when:
  - You want a plugin to add a native Control UI page or customize the workspace
  - You want the same feature operation available to UI and agent tools
  - You want an agent to build and propose a local plugin artifact
---

A feature plugin can own its backend operations and its Control UI. It can add
pages, navigation, session actions, panels, dashboard widgets, and header
accessories, or provide replacements for the workspace, session list, composer,
transcript, and tool results.

All plugin APIs are [experimental](/plugins/sdk-overview#api-stability),
including the backend and browser contracts on this page. Pin and test your
OpenClaw host version.

Native UI runs trusted JavaScript in the Control UI origin. Install it only from
authors you trust. Native modules share the signed-in operator's Gateway
authority: `host.request` can call any method that connection's scopes allow,
including administrative methods for administrators. Use the existing sandboxed dashboard widget or MCP App
surfaces when the content should be isolated from the host application.

Open the Control UI served by the connected Gateway. Native plugin assets
require that same origin; a separately hosted UI connected to another Gateway
cannot load them and explains which Control UI to open.

Authenticated native UI also requires HTTPS or a browser-trusted loopback URL
such as `http://127.0.0.1:18789/`. Plain HTTP on a LAN address can pair and use
the dashboard, but cannot send the secure cookies used for native assets.
Plugin pages explain how to switch to HTTPS/Tailscale Serve or localhost;
backend operations remain available.

## Enable custom plugin UI

Native browser UI is available by default for enabled plugins, including
user-installed and local development plugins. There is no Custom plugin UI
Labs switch. Install and enable only plugins you trust: their browser code runs
inside the Control UI with each signed-in viewer's Gateway permissions.
The browser catalog and assets load for any viewer with session access
(`operator.sessions.read`, which `operator.read`, `operator.write`, and
`operator.sessions.write` include), so a guest limited to session scopes also
gets plugin composer actions and pages. Contributions that declare
`requiredScopes` stay hidden from viewers without those scopes, tabs served by
Gateway-authenticated plugin routes still require `operator.read`, and each
plugin method still checks its own scope.
Plugin details list declared UI contributions under **Extensions**, with a short
description of what each adds and where it appears. Existing enable reviews
disclose a native UI entry when the inspected manifest declares one. Catalog
install surfaces explain that plugin code may include native UI when that
metadata is not available yet.

The existing config key remains an advanced opt-out. To disable native browser
code from user-installed plugins, set:

```json5
{
  gateway: {
    controlUi: {
      experimental: { customPlugins: false },
    },
  },
}
```

The historical `experimental` path is retained for configuration compatibility,
not as a Labs requirement. On upgrade, an existing explicit `false` stays off;
`true` and an omitted key allow native UI. No migration or config rewrite is
required. Remove the explicit `false` or set `true` to restore the default.

Changes apply without restarting the Gateway, and connected Control UI pages
refresh their plugin views automatically. Disabling native UI prevents new
loading and removes its views. Reload browser tabs to clear JavaScript that
already ran. This does not uninstall plugins or disable their backend
operations, tools, or services. Ordinary plugin APIs, sandboxed dashboard
widgets, and MCP Apps are unaffected.

Native UI shipped with OpenClaw remains available for enabled bundled plugins,
including Workboard, even with the advanced opt-out. OpenClaw determines bundled
status from the loaded plugin's origin, not its name or a manifest claim. A
separately installed copy follows the user-installed plugin policy.

## Create a feature plugin

The generated plugin’s native browser views are available once it is installed
and enabled; no Labs opt-in is needed.

```bash
openclaw plugins init draft-review --name "Draft Review" --type feature
cd draft-review
npm install
npm run build
npm run validate
openclaw plugins install .
```

The starter plugin includes a draft-analysis operation, an agent tool, a native page,
and a composer replacement. Open Draft Review from the Control UI sidebar, or
open **Plugins → Advanced → Customize UI** and choose Draft composer. Choose Built-in to
restore a view. Replacement selection belongs to the current browser runtime;
it is not a persistent configuration setting.

Customization controls are the first section in **Plugins → Advanced**. If a
workspace replacement hides navigation, open
`/settings/plugins?tab=advanced` under your Control UI base URL to choose Built-in.
Plugin settings, first-run model setup, and Custodian onboarding always use the
built-in workspace. Leaving setup restores the selected workspace.

The project has three public SDK imports:

| Import                                 | Purpose                                                                                          |
| -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `openclaw/plugin-sdk/feature-contract` | Shared operation schemas, typed clients, and event subscriptions; browser safe.                  |
| `openclaw/plugin-sdk/feature-plugin`   | Register backend implementations as session actions, optional agent tools, and command adapters. |
| `openclaw/plugin-sdk/control-ui`       | Native browser activation, host capabilities, contribution types, and component mounts.          |

Browser code owns its DOM and bundles its framework dependencies. It does not
import Control UI internals or return the host framework's templates.

For plugin-owned messages, `translateControlUiMessage(messages, locale, key, params?)`
from `openclaw/plugin-sdk/control-ui` performs synchronous dotted-key lookup and
string interpolation. The `messages` callback returns the plugin's nested string
dictionary for a locale, or `undefined`. Missing keys fall back to `en`; empty
strings stay empty, and non-string results return the key. Word placeholders such
as `{name}` use the optional string parameters; unresolved placeholders stay intact.
The helper does not load catalogs, select a locale, or retain state. Keep those
responsibilities, including reactive reads and lazy translation assets, in the plugin.

## Define operations once

`defineFeatureContract` declares named queries and actions with TypeBox input
and output schemas. `defineFeaturePlugin` implements them through
`setup(api, events)` and registers each operation on the existing plugin session
action transport. Queries require `operator.read`; actions require
`operator.write`.

An operation with a `tool` declaration also registers an agent tool. Returning `false`
from `isToolAvailable(operation, toolContext)` prevents the factory from building it.
A session can still show a previously pinned definition until its tool list is refreshed;
the pinned definition cannot execute an unavailable tool. Session actions and grants do not change.
Optional command adapters parse the actual command context and format the result. The
handler receives a discriminated invocation context: `source` is
`session-action`, `tool`, or `command`, with the original context for that
surface. Tool policy, authenticated command handling, and Gateway scope checks
remain owned by their existing execution paths.

To present several existing operations as one tool, set `toolRoutes[operation]` in the backend definition. Each route maps the presented input to the target's input, or returns `undefined` when it does not match. Routes are tried in order **among the admitted operations**. Use `direct.input` for the original operation's narrower input when its tool schema includes selectors. Every selected target still validates its canonical input. Keep targets in the same plugin and of the same kind (queries or actions). Tools with an `action` field use the existing Gateway action policy rather than grouping.

Declare the additional operation IDs in `toolMetadata.<tool>.policyOperations`. For example, `["revision"]` on `knowledge_history` keeps `knowledge_revision` as an independent policy name. An exact allow of `knowledge_history` does not grant revision reads, and a revision-only allow can use the same tool presentation without gaining the list operation. Plugin groups still cover their admitted operations. No saved policy or job needs rewriting.

Operation count is not tool count: a custom UI can use many typed session
actions without exposing them to the agent. Contracts have no operation-count,
tool-count, or declared event-type cap. Operation and event IDs, schemas, bounded
JSON payloads, and authorization checks still apply.

OpenClaw logs advisory warnings when plugin registration or an embedded turn's
tool preparation takes more than five seconds, and when a session's effective tool
catalog exceeds 64 tools. These are diagnostic thresholds, not capacity limits.
Catalog warnings are deduplicated by session and catalog; Code Mode and deferred
discovery can expose fewer tool definitions to the model than the catalog holds.

For session actions, thrown handler errors return `ok: false` with code
`OPERATION_FAILED` and the error's message (or stringified thrown value), limited
to 2,000 UTF-16 code units without splitting surrogate pairs. Blank messages use
`Feature operation failed`. Validation failures retain `INVALID_INPUT` or
`INVALID_OUTPUT`. `createFeatureClient.invoke` rejects with the returned message.
Use caller-safe error messages: stacks, causes, and other error fields are not
included. Tools and commands retain their existing error handling; the Gateway
still masks uncaught errors from directly registered session actions.

Use `createFeatureClient(contract, context.host)` inside a browser view:

```typescript
const feature = createFeatureClient(contract, context.host);
const report = await feature.invoke("analyze", { text: "A draft to inspect" });
context.signal.throwIfAborted();
output.textContent = `${report.words} words`;
```

For a large contract, keep schemas out of the browser bundle with a small
descriptor checked against `FeatureClientContract<typeof contract>`. Import the
canonical contract as a type, include its `pluginId` and every operation's
`kind`, and pass the canonical type explicitly:

```typescript
import type { FeatureClientContract } from "openclaw/plugin-sdk/feature-contract";
import type { contract } from "./contract.js";

const browserContract = {
  pluginId: "writing",
  operations: { analyze: { kind: "query" } },
} satisfies FeatureClientContract<typeof contract>;

const feature = createFeatureClient<typeof contract>(browserContract, context.host);
```

The canonical contract still supplies input, output, and event types. The
backend continues validating schemas and authorizing operations; the browser
descriptor only supplies routing and query-watch metadata.

Backend inputs, outputs, and events are validated as bounded JSON. Define
meaningful limits in the schemas as well. Use the plugin's existing runtime
and storage APIs for durable state and services.

For changing data, declare events in the contract and emit them through the
`events` argument after the plugin service has started. A client can subscribe
with `feature.on(...)` or use `feature.watch(query, input, options)` to request
a fresh snapshot initially, after named events, and after reconnect. `watch`
requires `onChange` and `onError`, returns a disposer, and rejects stale results
after a newer refresh or view disposal. It does not poll.

## Contribute and replace views

Export `defineControlUiPlugin({ id, activate(host) })` from the browser entry.
Its id must match the plugin manifest. Register contributions through
`host.ui`; each registration returns a disposer.

Use `host.ui.showToast({ message, severity, placement })` for a transient
plain-text outcome. Choose `severity: "error"` for failures or `"info"` for
informational results, and `placement: "action"` for a user action or
`"background"` for an unsolicited notice. The host owns placement (including
inside host dialogs), announcements, dismissal, and timing. Report each outcome
once; don't report it again when a view redraws or a dialog closes. Supply an
optional `signal` to remove a notice on recovery. Keep field validation and
recovery for unusable views in the view itself.

| Registration                            | Host placement                                                                                                                          |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `registerPage` and `registerNavigation` | Plugin-owned routes and sidebar destinations.                                                                                           |
| `registerAction`                        | Composer, header, or session menu actions. An optional `resolve` function supplies the current label, hidden state, and disabled state. |
| `registerPanel`                         | Session panels.                                                                                                                         |
| `registerAccessory`                     | Session header content.                                                                                                                 |
| `registerInlineView`                    | Data-populated native views in the chat transcript.                                                                                     |
| `registerWidget`                        | Native dashboard widget views.                                                                                                          |
| `registerReplacement`                   | `workspace`, `session-list`, `composer`, `transcript`, `tool-result`, or `run-failure-feedback`.                                        |

The `memory` action placement lets Memory settings start the Knowledge import
for all agents after a switch. It adds no chat menu item.

The `run-failure-feedback` replacement occupies only the feedback action beside
an existing terminal run failure. Its props are `{ sessionKey, agentId, runId,
repeatCount }`; `runId` identifies the displayed failed run, not the currently
running reply. The host preserves the original error details, copying, and
recovery controls. The built-in failure row has no feedback action, so no
replacement, a disabled plugin, or a failed mount shows nothing there, and
`context.mountDefault(container)` mounts nothing.

Plugins can render their own feedback actions and status receipts in this slot
without appending a transcript message or starting a model turn. Rendering the
slot does not establish reporting eligibility or authorize a report: keep
classification, privacy checks, durable idempotency, delivery state, and any
report submission in the plugin's backend. Changing the agent, session, or
failed run retires the view and its host handles. Check `context.signal` before
publishing an asynchronous result, and retain only verified report identifiers
and links.

Panels can supply an optional `icon` with a fixed host icon-registry name, such as
`bookOpenText`, `barChart`, `activity`, or `terminal`:

```typescript
host.ui.registerPanel({
  id: "activity",
  label: "Activity",
  icon: "activity",
  mount(container) {
    // Mount the plugin's panel content.
  },
});
```

The same icon appears in panel pickers and tabs, including mobile launchers.
Omitted or unknown names fall back to `plug`; URLs, raw SVG, and emoji are not
accepted as registry names. A plugin's [manifest-provided SVG](/plugins/manifest/surfaces#controlui-reference)
takes precedence over this per-panel choice. If that artwork cannot render, the
host uses the registered icon, or `plug` when no known icon was selected.

A navigation item's `icon` takes a built-in icon name or an emoji. For a plugin's
own artwork, omit `icon` and declare a
[manifest navigation SVG](/plugins/manifest/surfaces#controlui-reference); it
replaces the `plug` fallback for every entry without a built-in name or emoji.

Users can pin top-level destinations to the rail from **Pages**.
Set `parent` to another navigation ID in the same plugin to group child destinations.
Opening the parent or a child shows the group in the sidebar.
To pin a child on desktop, hover over it in that section and choose **Pin**.
`defaultVisible` doesn’t pin a destination.

After registration, call `host.ui.pinNavigation(id)` in response to a user action.
The call ignores unknown or already pinned IDs. Pinning on every catalog refresh
would undo a user’s decision to unpin a shortcut.

Navigation items can supply `actions` with an `id`, `label`, optional `icon` and
`destructive` flag, and a `run` callback. The sidebar opens these actions on
right-click, **Shift+F10**, or the context-menu key on the focused link, including
nested and pinned entries. Selecting an action closes the menu; **Escape** or an
outside click dismisses it. Use `host.ui.isNavigationPinned(id)` to read a saved
pin and `host.ui.unpinNavigation(id)` to remove it; repeated calls have no additional effect. Plugins choose
which actions to offer and own confirmation for destructive actions.

For a dashboard widget, also register a backend
`api.session.controls.registerControlUiDescriptor` with `surface: "widget"`,
the same widget `id`, and its `requiredScopes`. The Gateway advertises widget
kinds for the current connection's scopes; a native view renders only when its
matching backend descriptor is advertised.

Use `host.ui.openPanel("editor", { sessionKey, agentId })` to open one of your
registered panels beside a session. Omitting the session uses the currently
selected session. The host owns navigation and sidebar presentation, including
opening from a plugin page before the session pane has mounted. Only the same
plugin's registered panels can be opened; retained handles expire with their
view or activation.

For a document link, use `host.navigation.pageHref(...)` to build a link to a
registered plugin page. That page can resolve its document and call `openPanel`
with the target session. This does not intercept ordinary file links or change
the Files plugin's ownership.

Use `host.ui.invalidate()` when plugin-owned state changes the presentation of
an action or another contribution. Namespace custom elements and CSS with the
plugin id so independently bundled plugins can coexist.

A view mounts into an `HTMLElement` and receives `context.host`, `props`,
`signal`, `presented`, and `mountDefault`. Return an object with `update`,
`focus`, and `dispose` as needed. Surface props and presentation changes arrive
through `update`; use `context.host.subscribe(...)` to observe host snapshot
changes. A view that remains mounted retains its host lifetime when `presented`
is false; use it to pause visual work while preserving state. Removing or disposing
the view aborts its signal and retires its host handles. Check the signal after
asynchronous work and release plugin resources in `dispose`.

Session-bound views and actions receive `sessionKey` and `agentId`. Carry both
when making a session request: the application's selected agent can differ from
the view's agent. Changing either part of that identity retires the old view's
handles, including retained composer operations. Header and composer actions also
retire when their pane stops being presented. A later return to that pane allows
new actions; it does not revive handles from an earlier invocation.

A composer action's `run` context also receives `composer`, bound to the pane
that invoked it. `composer.draft` returns that pane's draft when read, and
`composer.setDraft(text)` replaces it. Both throw once the action's `signal`
aborts, so a retained handle never reads or edits the draft of a later session.
Header and session actions receive no `composer`.

```typescript
host.ui.registerAction({
  id: "shout",
  label: "Uppercase draft",
  placement: "composer",
  run({ composer }) {
    composer?.setDraft(composer.draft.toUpperCase());
  },
});
```

A composer action with a host icon-registry `icon` renders as a compact button in
the composer toolbar, after the attachment menu, with `label` as its accessible
name and tooltip. On mobile, open **+** and choose the plugin by name to see
its icon actions. The menu shows the [plugin icon](/plugins/manifest/surfaces#plugin-icon)
beside its name, or a plug if the artwork is unavailable. Composer actions
without an icon keep the text button above
the composer, as do icon actions beside a replacement composer. A composer
action's `resolve` receives the pane's current `draft`, so an action that needs
text can return `{ disabled: !draft.trim() }`; the host re-resolves as the user
types.

For work that produces a draft, such as rewriting, translating or shortening it,
call `composer.startTask({ title })`. The host shows one card above the input
that changes in place, so the composer never moves:

- **Working:** the title, an elapsed clock, **Cancel**, and the steps you report
  with `task.update({ steps, summary })`. The invoking action shows as pressed;
  clicking it again cancels. Cancel, a chat switch, or the action retiring aborts
  `task.signal`; stop your work when it aborts.
- **Proposal:** `task.propose(text, { title })` shows the text with **Use** (Tab)
  and **Dismiss** (Escape). Nothing changes and nothing is sent until the user
  accepts. Accepting replaces the draft as one editor step, so undo, or the
  receipt's **Undo**, restores the previous draft with its mentions. The promise
  resolves `"accepted"` or `"dismissed"`. Pass `insert: true` to replace the draft
  at once instead, with the same single undo step and **Undo** receipt; while
  dictation or a pending goal locks the editor, the proposal waits for **Use**.
  Pass `send: true` to insert and then send it as if the user pressed Enter, with
  the same admission and follow-up queueing; when the composer cannot send yet,
  the inserted draft stays unsent with its **Undo** receipt.
- **Failure:** `task.fail(message)` shows the message with **Dismiss** and **Try
  again**, which runs the action again.

`composer.propose(text, { title })` offers a draft without a working phase. A
replacement composer has no task card, so `startTask` throws and `propose`
rejects there; fall back to `setDraft` or report the error.

Work that outlives the card, such as a Gateway run, can show itself again when
the user returns to the chat. Give the action an `attach` handler: the host
calls it, with the same context as `run`, each time a built-in composer shows the
chat. Start a task again there (pass `startedAt` to keep the clock) and follow
the work, or return at once when there is none. Leaving the chat aborts the
action's `signal` and retires the card; keep the work going then, and stop it
only when the task's own signal aborts while `signal` has not, which is the user
pressing **Cancel**.

```typescript
host.ui.registerAction({
  id: "rewrite",
  label: "Rewrite",
  icon: "pencilSparkles",
  placement: "composer",
  async run({ composer }) {
    if (!composer) return;
    const task = composer.startTask({ title: "Rewriting your draft" });
    try {
      const text = await rewrite(composer.draft, task.signal, (steps) => task.update({ steps }));
      await task.propose(text, { title: "Rewritten draft" });
    } catch (error) {
      if (!task.signal.aborted) task.fail(error instanceof Error ? error.message : String(error));
    }
  },
});
```

Replacements can compose the built-in view by calling
`context.mountDefault(container)`. A workspace replacement should use this
when it wants to retain the built-in chat state and session owners. The SDK
does not expose a separate headless chat service for a completely independent
workspace.

A composer replacement receives the current draft, admission state, disabled
reason, and standard `setDraft`, `send`, and optional `abort` operations. Use
these operations instead of issuing a raw chat RPC. `send()` resolves `true`
when admitted, `false` when rejected, or `undefined` for a local command or no
submission. Show rejected submissions rather than clearing the draft. Composer
operations retire when the view stops being presented, even while its DOM and
host lifetime survive. Use the fresh operations supplied by `update` when the
view is presented again; previously captured operations remain retired.

### Host capabilities

Use the host for shared application behavior:

| Capability                   | Purpose                                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `agents`                     | Agent snapshots, selection, scope, and refresh.                                                               |
| `components`                 | Host-owned dialogs, pickers, and session dashboards.                                                          |
| `connection`                 | Current connection and operator capabilities.                                                                 |
| `dock` (optional)            | Open a conversation beside the current page with `openSession`, close the dock, and observe `openSessionKey`. |
| `navigation`                 | Open plugin pages and build their URLs.                                                                       |
| `request` and `onEvent`      | Authenticated Gateway requests and event subscriptions.                                                       |
| `recoveryStorage` (optional) | Account-bound, tab-local recovery data for this plugin.                                                       |
| `sessions`                   | Session snapshots, independent queries, navigation, creation, and updates.                                    |
| `subscribe`                  | Observe host snapshot changes, including the docked session key.                                              |
| `ui`                         | Register, select, and invalidate plugin contributions.                                                        |

Use `host.recoveryStorage` for private retry drafts that must survive a view
remount. Version 1 provides `getItem`, `setItem`, `removeItem`, and
`assertCurrent`. It is absent or null until the Gateway resolves the authenticated
recovery owner. Include the agent and session identity in your local key. Storage
errors throw; an unavailable read does not mean no previous operation exists.
Captured handles stop working when the account, connection, plugin activation,
or view changes. Credential replacement, rejection, or forgetting an account
retires its stored data. Reconnect, acquire a new handle, and reauthorize the
server resource before restoring private content. Do not fall back to an
account-independent browser storage key.

`onEvent("session.message", listener)` listeners receive complete messages;
delivery begins once the Gateway confirms full-body delivery for this connection.
The host requests complete roster bodies when the first such listener registers
and releases that preference when the last listener is removed. Listeners
registered before connect include the preference in the initial handshake.
During runtime registration, bodyless roster frames already in flight still
update core UI consumers but are never delivered to plugin listeners. Other
event subscriptions are unchanged, and no reconnect is required.

Session and agent `refresh()` operations fetch new snapshots and reject on failure, so a plugin
can display an error and offer Retry. `host.sessions.rows` is the current
filtered, paginated session list. On mobile, it can stay empty until the user
opens the navigation drawer, even when a chat is open. A missing row does not
mean the session is unavailable. `host.sessions.refresh()` preserves the list's
filters.

If your view needs session data, use `host.sessions.observe(query, onChange)`
to maintain an independent query without replacing the navigation list.
The query accepts `agentId`,
`search`, `archived` (`true`, `false`, or `"all"`), `limit`, `configuredAgentsOnly`,
`includeGlobal`, `includeUnknown`, `excludeDock`, `includeDerivedTitles`, and
`includeLastMessage`. The callback receives `{ result, loading, error }`,
starting with the current snapshot; `result` is null until data is available.
Results contain `sessions` and the Gateway's `hasMore`, `nextOffset`, and
`totalCount` pagination metadata.

Create a conversation with `host.sessions.create({ agentId, displayName?, label?,
surface? })`. `displayName` is a reusable display title; `label` is a unique
session label. For a conversation owned by a plugin page's dock, pass
`surface: "plugin-dock"`. This immutable creation-surface marker hides the
conversation from ordinary session lists without changing its human creator,
access, sharing, or sandbox rules. Rows expose `isDock` and `createdSurface`;
`createdVia` retains its ordinary operator provenance.
Independent host list queries exclude dock conversations by default; pass
`excludeDock: false` when deliberately including them.
The session key remains usable with `host.dock.openSession` and direct reads.

The host fetches the query and keeps it current through session events,
observer recovery, and its normal deletion handling. `observe` returns
`{ refresh, dispose }`: call `refresh()` for an explicit retry and `dispose()`
when the query is no longer needed. Errors appear in the snapshot, and an
explicit refresh rejects on failure. View disposal also releases its queries;
retained handles and unfinished refreshes reject after that lifetime ends.

A missing row in a filtered or incomplete list does not prove that a session
was deleted. Pending deletions can also hide rows before pagination metadata
changes. Pass `{ sessionKey: row.key, agentId: row.agentId }` to
`host.sessions.open`, `host.sessions.patch`, and a dashboard's `session` prop.
Carry the identity from the returned row: a raw `global` key belongs to its
queried agent, not the current selection or a card's assigned agent. Treat an
unresolved or ambiguous search as unknown. Session action presentation updates
when the roster changes, and actions check the current row again when invoked.
Actions can inspect `session.hasActiveRun`; an absent value means activity is
not yet known.
`host.components`
mounts host-owned dialogs, agent pickers, searchable select pickers, and session
dashboards from plain props and DOM content. Each component returns `update` and `dispose` methods;
the host retains permission checks, focus handling, and dashboard provider
ownership. Use `mountSelectPicker` for a list of `{ value, label, description? }`
options, a selected `value`, an `accessibleLabel`, and an `onSelect` callback.
With `searchable: true`, lists longer than eight options show a search field.
The picker matches option labels, values, and descriptions.

### Dock a conversation

Check `host.dock` before offering a dock action. From a mounted view, use
`context.host.dock.openSession({ sessionKey, agentId, label, context })` to open
the named conversation alongside your plugin page. `label` supplies the dock
tab title; the optional `context` is `{ page, title?, detail? }`, where `page`
can be your plugin page id, `title` labels it, and `detail` contains string
reference fields. The composer shows the reference as a removable attachment
chip for the next message.

The host reuses the Home dock's placement controls, chat pane, drafts, and
attachments. Page navigation keeps the conversation dock open; ending the
plugin activation closes a dock that activation still owns. Use
`host.subscribe(...)` to refresh your action when `host.dock.openSessionKey`
changes. See the [dock contract](/plugins/sdk-subpaths#control-ui-conversation-dock)
for replacement, visibility, access, and context limits.

## Disclosures from transcript notices

A plugin can make its own transcript-only receipt expandable in Control UI
without running a tool or model. Include `"inline"` in the manifest's
`uiCapabilities` and use the same backend descriptor as a tool view. Set its ID to your notice
type and choose an exact interface version (an integer from 1 to 65535):

```typescript
api.session.controls.registerControlUiDescriptor({
  id: "checkpoint-saved",
  surface: "inline",
  label: "Checkpoint saved",
  requiredScopes: ["operator.read"],
  version: 1,
});

await api.runtime.system.postSessionNotice({
  generation,
  idempotencyKey: `checkpoint:${recordId}`,
  notice: {
    type: "checkpoint-saved",
    text: "Checkpoint saved.",
    viewVersion: 1,
    data: { recordId },
  },
});
```

In your browser entry's `activate(host)`, call
`host.ui.registerNoticeView?.({ id: "checkpoint-saved", version: 1, mount })`.
The host matches the installed plugin's own notice type and version. It calls
`mount(element, context)` only after the viewer expands that row. Use
`context.props` for the host-selected `agentId`, `sessionKey`, transcript
`messageId`, `noticeType`, and the notice's `data`. Fetch only that record
through `context.host.request`. On the server, authorize the current viewer
against the target session and record and check that the reference belongs to
the receipt. A record or message ID is not a grant. Render responses as data,
honor `context.signal`, and dispose subscriptions and DOM on teardown. Do not
prefetch during activation or retain the body after close.

Both the Gateway and Control UI need a build with notice views. With no matching
admitted renderer, including older hosts and clients, only the text receipt is
shown. Previously saved notices that did not record `viewVersion` remain text
receipts. History reload starts closed. Keep `text` and `data` safe for every
transcript reader: store only non-secret references in `data`, never details,
credentials, or file access grants. Omit both `deliver` and `systemEvent` to keep
the receipt in the transcript only.

## Inline views from tools

A native plugin can register a predefined inline component and return **data** for
it from a tool. The agent selects the tool and its arguments; it does not author
HTML, JavaScript, templates, or a component. This is native plugin UI, not a
sandboxed widget or MCP App.

Register the backend display contract and return its descriptor:

```typescript
api.session.controls.registerControlUiDescriptor({
  id: "incident-dashboard",
  surface: "inline",
  label: "Incident dashboard",
  requiredScopes: ["operator.read"],
  version: 1,
});

api.registerTool({
  name: "show_incident",
  label: "Show incident",
  description: "Show an incident dashboard.",
  parameters: {
    type: "object",
    properties: { incidentId: { type: "string" } },
    required: ["incidentId"],
  },
  async execute(_toolCallId, args: { incidentId: string }) {
    return api.inlineView(
      "incident-dashboard",
      { incidentId: args.incidentId },
      {
        version: 1,
        summary: `Showing incident ${args.incidentId}.`,
      },
    );
  },
});
```

The helper binds the canonical manifest plugin id (not the display name). It
returns ordinary text content containing the required nonblank summary, plus
`details: { pluginInlineView: { pluginId, viewId, version, payload, summary } }`.

Payloads must be plain JSON, at most **16 KiB of serialized UTF-8**. Summaries
are at most **4 KiB of serialized UTF-8 JSON**, keeping the complete result within nested tool
history limits. Store larger data in the plugin and pass an ordinary resource
id. The helper requires an explicit integer interface version from **1 to 65535**.
The native tool host binds the record to its originating invocation; model text,
arbitrary MCP results, and imported external JSON cannot claim that association.
Core checks bounded JSON, not plugin data semantics. Plugin code owns semantic
validation, and HTML-looking strings are not inspected or blocked by core.

In the browser entry, register the matching installed component:

```typescript
export default defineControlUiPlugin({
  id: "incident-tools",
  activate(host) {
    host.ui.registerInlineView({
      id: "incident-dashboard",
      version: 1,
      mount(element, context) {
        const heading = document.createElement("h3");
        heading.textContent = "Incident dashboard";
        element.append(heading);
        // Read context.props.payload and fetch the resource through context.host.
        return { dispose: () => heading.remove() };
      },
    });
  },
});
```

The host supplies `payload`, `toolCallId`, `toolName`, `sessionKey`, and
`agentId`. Payload fields cannot override that context. Each tool call owns
an independent view, keyed by its owning run and tool-call id; repeated receipt of the same
result does not add another instance. There is no in-place tool-driven update
protocol in this version. Use plugin-owned state and `host.ui.invalidate()`
for interactive state shared with another view.

- **Live:** the view appears as soon as its successful tool result arrives,
  without waiting for the agent final reply or expanding tool details. A mounted
  view uses its summary as an accessible label, not a second line in the chat.
  If the view cannot mount, the summary appears as text instead. When tool calls
  are visible, each view follows the call that produced it. Direct and nested
  Tool Search calls use their actual call identity.
- **History:** a mounted view keeps its local state when its saved tool result
  replaces the live one. Reload reconstructs the display from the stored descriptor,
  never by rerunning the agent or tool. Only rows near the scroll viewport mount
  components. Offscreen instances are disposed/aborted; a measured-height
  placeholder preserves scrolling while the row remains present. Virtualization
  can remove the entire row, and scrolling back may mount a new instance.
- **Availability:** the backend descriptor, browser registration, current viewer
  scopes, plugin enablement, and Custom plugin UI lab must still permit the view.
  Missing plugins/views, unsupported interface versions, loading, and activation
  failures preserve the saved summary. Availability is derived at presentation
  time; it is not stored or transferred in the record and never discards payload.
  Reinstalling a compatible renderer can display the same saved data without
  rerunning tools. No original caller privilege is inherited by a later viewer.
- **Errors:** a thrown mount/update error or `context.reportError?.(error)`
  retires that instance and offers **Retry plugin view**. A stale instance cannot
  report an error against its replacement. Handle ordinary action errors inside
  your component when a full remount is not appropriate.
- **Versioning:** the backend declaration, browser registration, and saved record
  must match exactly on plugin id, view id, and interface version. This version is
  independent of the plugin package version. Register versions 1 and 2 alongside
  each other to keep both histories displayable; each can reuse or adapt plugin
  code. Core never guesses the newest renderer from a schema, archives renderer
  bundles, or migrates payloads. Unversioned records do not mount native views.
- **Other surfaces:** text-only clients/model context receive the tool normal
  summary content; this feature does not force channel tool-progress delivery.
  Inline views are not dashboard pins or hosted/embed dispatch targets.

### Persistence and transfer

The canonical durable record is { pluginId, viewId, version, payload, summary }.
Native transcript storage and the native HTML session export retain it and its
host-bound invocation metadata, including when the plugin is absent. The HTML
export embeds the full session data, not executable plugin renderer bundles; it
does not mount native plugins itself or provide a general rich-session importer.

Control UI Markdown export and the native session-catalog/Beam mirror are
**minimal text exports**: they deliberately emit the saved summary, without the
component payload or mounting authority. Beam's current closed text protocol
and catalog text imports do **not** implement full-fidelity inline-view transfer.
External imports remain untrusted text and do not become authorized native views.

Both historical data policies are valid and plugin-owned:

- **Dynamic reference:** save an ordinary resource id and read fresh data when
  mounted. The incident example follows this policy. Historical loss, deleted
  resources, and changed server state are the plugin's responsibility.
- **Snapshot:** save self-contained bounded data for a historical display.

Core restores the saved reference/data with an explicitly compatible installed
renderer; it does not promise identical historical pixels or prohibit network
reads. Mounting may hydrate through plugin Gateway methods, but never reruns the
original tool or model.

### Inline plugin author responsibilities

Mounting must be repeatable display/read work. Do not acknowledge an incident,
submit a payment, or mutate a resource just because history was scrolled into
view. Mutations belong to an explicit click or the original authorized tool.
Release subscriptions, observers, and framework roots in `dispose`, and honor
`context.signal` after asynchronous work.

Native plugins run with the existing installation trust boundary and current
connection authority. The host does not add a sandbox, per-plugin RPC allowlist,
or generic HTML policing. Plugin authors own safe rendering: prefer
`textContent`/framework text interpolation for data. If your component uses
HTML, URL, script, or other executable sinks, validate/sanitize for that sink.
Never persist credentials, secrets, or bearer-capability references in a payload
or summary. On every backend request, authorize the **current viewer** against
resource/session ACLs; a saved resource id is not authorization.

See the runnable [incident example](https://github.com/openclaw/openclaw/tree/main/examples/inline-incident):
it reads current status, acknowledges through a scope-checked plugin Gateway
method on an explicit button click, and shares plugin state with a session panel
opened using both `sessionKey` and `agentId`.

## Build and reload

`package.json` names the browser **source**:

```json
{
  "openclaw": {
    "extensions": ["./dist/index.js"],
    "controlUi": "./src/control-ui.ts"
  }
}
```

`openclaw plugins build` bundles that source and its browser dependencies with
the plugin's `esbuild` dev dependency. It writes immutable JavaScript and CSS
under `dist/control-ui/<content-hash>/`, then publishes their paths in
`openclaw.plugin.json.controlUi`. A failed build leaves the previous manifest
and assets usable. `plugins validate` and `plugins build --check` detect stale
source, assets, or generated metadata.

Host runtime builds keep the authored root manifest unchanged and publish their
browser declaration in `dist/openclaw.plugin.json`. That generated declaration
replaces only `controlUi`; config schemas and activation still come from the root
manifest. Explicit `plugins build` publishes the root declaration and retires
the previous generated pointer. Both layouts keep asset paths relative to the
plugin root.

### Solid views

Solid 2 is supported for native plugin views. Use a `.tsx` browser entry and
declare `solid-js` and `@solidjs/web` as your plugin's runtime dependencies,
with matching versions. Add `@solidjs/compiler` and `esbuild` to its development
dependencies. Put `/** @jsxImportSource @solidjs/web */` before the imports in
each Solid `.tsx` file. This standard JSX pragma selects the plugin's own Solid
compiler; other JSX files retain esbuild's existing renderer semantics. The
builder bundles the renderer, and the host does not supply a shared runtime.
For typechecking, set `jsx: "preserve"` and `jsxImportSource: "@solidjs/web"`.

The framework-neutral view contract stays the same:

```tsx
import { render } from "@solidjs/web";
import type { ControlUiView } from "openclaw/plugin-sdk/control-ui";
/** @jsxImportSource @solidjs/web */
import { createSignal } from "solid-js";

const mount: ControlUiView = (container, context) => {
  const [label, setLabel] = createSignal(context.props.label ?? "Ready");
  const dispose = render(() => <p>{label()}</p>, container);
  return {
    update(next) {
      setLabel(next.props.label ?? "Ready");
    },
    dispose,
  };
};
```

Keep one renderer responsible for each container's children and dispose its root
when the view ends. Solid 2 batches reactive writes; keep synchronous request
authority and mutation guards with their existing owners.

### Packaged Settings presentations

A bundled presentation can render a host-owned Settings placement without
activating the plugin's runtime UI. Memory Core uses this for the Memory overview and indexed-search panel,
including when memory is off, another engine is selected, or the Gateway is offline.
Declare the placement alongside the built entry:

```json
{
  "controlUi": {
    "entry": "dist/control-ui/<content-hash>/index.js",
    "activation": "settings-only",
    "settingsViews": [
      { "section": "memory", "panel": "overview", "settings": {} },
      { "section": "memory", "panel": "memories", "settings": {} }
    ]
  }
}
```

#### Setting IDs

Each Settings view lists, in `settings`, every setting it draws: the setting ID and the
row's English title. A view that draws no setting may omit `settings`. A link to
`/settings/<page>#<setting-id>` then opens the page, scrolls to the row, and marks it, as it
does for core settings. Memory views live on `/settings/memory` and
`/settings/memory/memories`; a channel detail opens from
`/settings/channels?channel=<channel-id>`, for example
`/settings/channels?channel=whatsapp#plugin.whatsapp.linkedPhone`.

A setting ID continues a namespace the plugin owns:

- `channels.<channel-id>.` for a channel listed in the manifest's `channels`
- `plugins.entries.<plugin-id>.` for the plugin's own config
- `plugin.<plugin-id>.` for a UI-only name, such as a profile field

Use a config path when the row edits that config value and no other Settings row draws it.
A key ending in `.*` names one row per item: `plugin.nostr.profile.*` covers
`plugin.nostr.profile.about`. Labels are plain ASCII, at most 80 characters. An ID may
belong to only one view. Manifest loading rejects any other ID with an error that names it.

Rows drawn with the host components take the ID as a prop:
`context.components.mountRow(container, { setting: "plugin.nostr.profile.about", title })`.
Rows that show a fact, a status, or an action instead pass `info: true`. `mountNavigation`
takes the same two props. The host throws when a row names a setting ID the manifest does
not declare for that view, so a plugin cannot draw another owner's setting. Rows drawn
with the plugin's own markup carry the ID as the row element's `id` and the
`data-settings-info` attribute for an information row. For bundled plugins,
`pnpm check:control-ui-setting-ids` requires every row to do one of the two and every
declared ID to be drawn exactly once.

The browser module exports `pluginId` and a `settingsViews` array of
`ControlUiSettingsView` from `openclaw/plugin-sdk/control-ui`. Each view declares
its `placement` and a `mount(container, context)` that returns `update(snapshot)`
and `dispose()`. Memory views support the overview and Memories panel. A channel plugin can instead declare
`{ "section": "channels", "panel": "detail", "channelId": "<owned-channel>" }` and export a
`ControlUiChannelSettingsView`. The channel must appear in the declaring manifest's `channels`.
These placements do not register arbitrary Settings routes.

Use `context.navigate("overview")` for the Memory overview. The deprecated
`context.navigate("dreams")` argument redirects there for existing plugins.

The host supplies the selected Settings agent, engine ID, availability, optional installed-engine display label, connection
state, advertised Gateway methods, locale, shared Settings components, and bounded navigation. Authenticated
operator RPC remains trusted native UI authority, bound to the mounted view's
lifetime. A memory view stays mounted through a same-client reconnect: `connected` and
`connectionEpoch` arrive through `update(snapshot)`, and a reply to a request sent in an earlier
epoch rejects. Agent, engine, route, advertised method catalog, Gateway client, account or
recovery identity, and operator-access changes end the view; retained callbacks then reject.
An absent method catalog means the method is unavailable. The host keeps
routing, agent selection, engine decisions, and config writes; the plugin owns
its presentation, status requests, and indexed-memory search. Search and full-file
reads remain agent-scoped through the existing Gateway methods. Only an explicit
user action searches memory or probes embedding readiness.

A channel view receives status/account metadata, locale, connection state, and a
`presented` flag. Its draft belongs to the Channels page: closing or switching the
detail modal detaches its DOM without disposing the view. Same-client reconnects
retain the draft but retire in-flight requests. Gateway/client, channel owner,
plugin runtime, config owner, or administrator-access replacement ends the view.
Keep pending-operation identity synchronous and stop rendering hidden updates
until the view is presented again.

`context.mountConfig(container)` mounts the real host-owned channel schema editor;
its returned disposer releases that slot. `context.refresh(probe)` refreshes channel
status. The channel context's `request` accepts an account ID, relative path
segments, `PUT` or `POST`, a JSON body, and a caller cancellation signal. The host
encodes the path once under `/api/channels/<owned-channel>/<account>/`, retains
credentials, and checks connected administrator authority before dispatch, before
credential retry, and after consuming the response body. Plugins never receive
arbitrary credentialed URLs, headers, or tokens. A plugin may add its own operation
deadline, which also covers retries and response-body consumption. The context
returns parsed JSON plus HTTP status and a sanitized error message; backend route
validation and mutation authority remain unchanged.

The optional `login` capability connects a channel presentation to an existing
application-owned login flow shared with setup. Its snapshot exposes the current
message, QR image, connected state, and busy state; opaque login session keys stay
with the host. `start(force)` and `wait()` retain the setup account selection.
`captureLogout()` returns the selected account and a guarded logout callback;
capture it before awaiting the host's `confirm` dialog. Account or linked-state
changes, lost administrator access, replaced owners, and ended connection epochs
invalidate that callback. Closing the detail does not reset the shared login flow.
The host confirmation retains normal dialog admission and cancels when its view
or transport lifetime ends. Optional phone and duration formatters preserve the
host's locale conventions.

The normal plugin builder preserves this declaration. The Control UI build
loads it from the completed bundled distribution with the same package identity,
asset revision, and immutable JavaScript/CSS generation. A Settings-only entry
is excluded from runtime UI activation; existing `defineControlUiPlugin` entries
keep their required `activate(host)` contract.

Source-checkout `pnpm ui:build` and `pnpm ui:dev` prepare declared Settings
presentations through the same plugin builder before reading that distribution.
The dev server serves the validated generated JavaScript and CSS without runtime
plugin activation. Restart the dev server after editing plugin presentation
sources to rebuild their immutable generation.

### Bundle boundaries

The build emits a JavaScript entry, optional CSS, and JavaScript chunks for lazy
imports. The content hash covers the complete generation, including its chunks.
CSS remains attached to the entry; loading a JavaScript chunk does not attach
stylesheets. Authenticated bootstrap advertises the entry, stylesheets, and static
JavaScript dependencies so the browser can preload them together before the
Gateway connection completes. Activation still waits for the current catalog,
asset grants, and all stylesheets; dynamic imports remain lazy.
Embed other static assets in the bundle; arbitrary files are
outside this build contract. Imports must be analyzable by esbuild: literal
paths and supported glob imports work; unresolved dynamic imports, indirect
`require` calls, and `require.resolve` are rejected. Import validation checks the
emitted chunks after tree-shaking: unused dependency loaders may be removed, but
every retained browser import must resolve to a bundled chunk. Each asset is limited to
4 MiB, with an 8 MiB and 128-asset limit for the whole plugin browser build.

Plugins with prebuilt browser bundles can omit `package.json.openclaw.controlUi`
and declare the built entry and styles in `openclaw.plugin.json.controlUi`.
Packing and serving include JavaScript and CSS dependencies under that entry's
directory, including nested chunks and imported stylesheets, with the same byte
limits. TypeScript sources, source maps, and hidden files are excluded. Keep all browser
dependencies inside that directory; traversal is limited to eight nested directory
levels and 128 entries, counting both files and directories.

After browser-only edits, rebuild the installed plugin and open **Plugins → Advanced →
Customize UI → Reload plugin UI** as an administrator. The Gateway captures a fresh asset revision and
notifies connected browsers. Asset loading or activation failures are reported
in the UI customization controls; the previous working activation is retained
when possible. Retry after correcting the plugin, or select Built-in to
recover a replaced view.

Advertised asset revisions remain available for the lifetime of their backend
plugin, including imports needed by an older tab or a retained working view.
The shared cache holds at most 256 revisions and 64 MiB across all native
plugins. When it fills, reload refuses the new build and preserves advertised
assets. Restart the Gateway, then retry the reload.

On first activation, plugin pages and dashboard widgets show a loading state
while the catalog, asset authorization, and initializer complete. Each plugin
becomes available independently of other plugins that are still loading. A
disconnected view waits for the Gateway connection before checking availability.
Widgets show initialization failures with a Retry action.

### Remember a page and view

Save defaults in your plugin, not in browser storage. In the backend, open
`api.runtime.state.openKeyedStoreV2({ namespace: "ui-choices", retention: "retained" })`.
The [store](/plugins/sdk-runtime/state-and-system) belongs to this plugin and Gateway.

Register `fixture.preferences.get` and `fixture.preferences.save` with
`profileAccess: "required"` and `operator.read` and `operator.write` respectively.
Use only `client.authenticatedUserProfile.profileId` as the key. Return
`(await store.lookup(key)) ?? {}` on read. On explicit save, validate both IDs
against your contributions and call `await store.register(key, { page, composer },
{ assertCurrent: assertHandlerCurrent })`. Delete the key on reset. Never accept
a profile ID, URL, or another plugin's view from the browser.

After registering your page and replacement in `activate(host)`:

```ts
const saved = await host.request<{ page?: string; composer?: string }>("fixture.preferences.get");
if (saved.composer === "compact") {
  host.ui.selectReplacement("composer", "compact");
}
if (saved.page === "proof") {
  host.navigation.openPage({ id: "proof" }, { replace: true });
}
```

During activation, `replace: true` suggests a registered plugin page only for
a fresh bare root. Links, setup and user navigation win. After activation,
`openPage` navigates normally. Failed initialization publishes nothing.

**Customize UI → Keep on reload** confirms the current selection. Explicit
choices override plugin defaults. Selecting **Built-in** survives reconnects
within the same verified account in this tab. Reconnecting otherwise clears
choices and runs `activate` again. To stop restoring a default on future visits,
clear it in the plugin.

A plugin can recover its own surface with `host.ui.selectReplacement(surface, null)`.
This confirms **Built-in** only if the user confirmed the plugin view. Changes
to the registered view, source, asset access or account can clear a choice.

Custom element definitions belong to the browser document. If a plugin changes
an existing custom element class, reload the browser tab as well, or use a new
versioned tag name.

Backend changes use [plugin update or Reload](/cli/plugins/uninstall-and-update)
to replace the running plugin without restarting the Gateway. Browser
reload does not replace backend services or change an already running agent's
tool catalog.

## Approve an agent-built artifact

After building and validating, produce an import archive:

```bash
openclaw plugins pack --root . --out ./draft-review.tgz --json
```

The receipt contains the absolute archive path, SHA-256 digest, plugin id, and
`plugin_activate_artifact` request. Packing includes bundled backend dependencies,
compiled UI, the manifest, and [declared skills](/cli/plugins/authoring#feature-scaffold-and-artifacts). Host `openclaw` imports stay external.
There are no install scripts or runtime package dependencies. One backend entry
is required; separate backend runtime files need the normal reviewed package-install
flow. Packing rejects backend references to
`import.meta`, `__dirname`, `__filename`, and `require.resolve`, including those
in bundled dependencies, because their original files and locations do not
travel with the artifact. Import JSON or embed other resources in the backend
build instead.

Backend imports must also be analyzable by esbuild. Direct CommonJS imports
work, including Node builtins and the host SDK. Unresolved dynamic imports,
indirect `require` calls, and prebundles with opaque runtime loaders are rejected.
Provide an entry compiled without those loaders so packing can bundle its
dependencies, or use the normal package-install flow.

The system agent can propose activation with that path and digest. Before
approval, OpenClaw verifies and retains the exact archive and inspects its
declared capabilities and native UI presence without executing the plugin.
Approved application uses those retained bytes through the managed plugin
installer. Changing the source file while approval is pending cannot change
what is installed. Existing install policy and capability checks still apply.

Artifact approval includes trusted backend code and native UI. Browser views
are available by default after the plugin is enabled, unless the Gateway’s
advanced native UI opt-out is explicitly false. Backend activation and observed
browser activation remain separate outcomes.

Pending imports expire after one hour. OpenClaw keeps at most eight pending
archives of up to 32 MiB each and prunes expired or oldest imports when another
proposal is prepared. An expired or evicted review requires a fresh proposal.
Approved archives are retained separately as the install source, including when
an installer error leaves the final installation outcome uncertain.

Artifact activation currently requires plugin configuration in the root config
file without a root-level `$include`. For a `plugins` section containing only
`$include: "plugins.json5"` (a single file under the config directory with no
nested includes), use `openclaw plugins install <archive>` from a trusted shell.
The regular installer also rejects root-level, nested, and external include
layouts; adjust those layouts before installation.

Artifact activation also refuses to replace the plugin backing OpenClaw's active
inference route. Stop OpenClaw and install that artifact from a trusted shell.

Gateway-hosted artifact activation waits for backend runtime application. Terminal
or other hosts without a live Gateway lifecycle callback save the install and
report the writer's follow-up; that result is not a runtime application receipt.
Once the Gateway has applied the plugin, inspect `plugins.controlUi.status` to see
activation reports from currently connected Control UI clients. A report names the plugin
revision and either `activated` or `failed`; it is a browser activation receipt,
not proof that every feature operation has been exercised. No connected browser
means no browser activation receipt yet.
Each catalog refresh sends its activation receipts together after the plugins
finish initializing or reach their activation deadline. Healthy plugins become
available immediately while other plugins are still initializing.

For the underlying manifest fields, see [Plugin manifest](/plugins/manifest).
For install, update, and removal, see [Manage plugins](/plugins/manage-plugins).
