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
accessories, or replace the workspace, session list, composer, transcript, and
tool results.

All plugin APIs are [experimental](/plugins/sdk-overview#api-stability). Pin and
test your OpenClaw host version.

<Warning>
Native UI runs trusted JavaScript in the Control UI origin with the signed-in
operator's Gateway authority: `host.request` can call any method that
connection's scopes allow, including administrative methods. Install it only from
authors you trust. Use sandboxed dashboard widgets or MCP Apps when content should
be isolated.
</Warning>

Native plugin assets load only from the Control UI served by the connected
Gateway, over HTTPS or a browser-trusted loopback URL such as
`http://127.0.0.1:18789/`. Over plain HTTP on a LAN address, plugin pages explain
how to switch; backend operations remain available.

## Enable custom plugin UI

Native browser UI is on by default for enabled plugins, including user-installed
and local development plugins. Any viewer with `operator.sessions.read` (included in
`operator.read`, `operator.write`, and `operator.sessions.write`) loads the plugin's
browser code. Contributions that declare `requiredScopes` stay hidden from viewers
without those scopes. Tabs served by Gateway-authenticated plugin routes require
`operator.read`. Each plugin method checks its own scope. Plugin details list UI contributions under **Extensions**.

To disable native browser code from user-installed plugins, set:

```json5
{
  gateway: {
    controlUi: {
      experimental: { customPlugins: false },
    },
  },
}
```

`true` and an omitted key allow native UI. Changes apply without restarting the
Gateway, and connected pages refresh automatically. Reload browser tabs to clear
JavaScript that already ran. This does not uninstall plugins or disable their
backend operations, tools, or services. UI from bundled plugins, sandboxed
dashboard widgets, and MCP Apps are unaffected.

## Create a feature plugin

```bash
openclaw plugins init draft-review --name "Draft Review" --type feature
cd draft-review
npm install
npm run build
npm run validate
openclaw plugins install .
```

The starter includes a draft-analysis operation, an agent tool, a native page,
and a composer replacement. Open Draft Review from the Control UI sidebar, or
open **Plugins → Advanced → Customize UI** and choose Draft composer. Choose
Built-in to restore a view. A selection lasts for the current browser runtime
unless you [keep it](#remember-a-page-and-view).

If a workspace replacement hides navigation, open
`/settings/plugins?tab=advanced` under your Control UI base URL to choose
Built-in. Plugin settings, first-run model setup, and Custodian onboarding always
use the built-in workspace.

| Import                                 | Purpose                                                                                          |
| -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `openclaw/plugin-sdk/feature-contract` | Shared operation schemas, typed clients, and event subscriptions; browser safe.                  |
| `openclaw/plugin-sdk/feature-plugin`   | Register backend implementations as session actions, optional agent tools, and command adapters. |
| `openclaw/plugin-sdk/control-ui`       | Native browser activation, host capabilities, contribution types, and component mounts.          |

Browser code owns its DOM and bundles its framework dependencies. It cannot
import Control UI internals.

For plugin-owned messages, `translateControlUiMessage(messages, locale, key, params?)`
from `openclaw/plugin-sdk/control-ui` does synchronous dotted-key lookup and
`{name}` interpolation. `messages` returns the nested string dictionary for a
locale, or `undefined`. Missing keys fall back to `en`, and non-string results
return the key. Your plugin loads catalogs and selects the locale.

## Define operations once

`defineFeatureContract` declares named queries and actions with TypeBox input
and output schemas. `defineFeaturePlugin` implements them through
`setup(api, events)` and registers each operation as a plugin session action.
Queries require `operator.read`; actions require `operator.write`. Payloads are
validated as bounded JSON; set meaningful limits in the schemas too.

An operation with a `tool` declaration also registers an agent tool. Returning
`false` from `isToolAvailable(operation, toolContext)` withholds it. Optional
command adapters parse the command context and format the result. The handler's
invocation context has `source` set to `session-action`, `tool`, or `command`, with
the original context for that surface.

To present several operations as one tool, set `toolRoutes[operation]` in the backend definition. Each route maps the presented input to the target's input, or returns `undefined` when it does not match. Routes are tried in order among the admitted operations. Use `direct.input` for the original operation's narrower input when its tool schema includes selectors. Keep targets in the same plugin and of the same kind (queries or actions).

Declare the additional operation IDs in `toolMetadata.<tool>.policyOperations`. For example, `["revision"]` on `knowledge_history` keeps `knowledge_revision` as an independent policy name, so allowing one does not grant the other.

Thrown session-action errors return `ok: false` with code `OPERATION_FAILED` and
the error's message, limited to 2,000 UTF-16 code units; blank messages use
`Feature operation failed`. Validation failures use `INVALID_INPUT` or
`INVALID_OUTPUT`. `createFeatureClient.invoke` rejects with the returned message, so
keep error messages safe for callers.

Use `createFeatureClient(contract, context.host)` inside a browser view:

```typescript
const feature = createFeatureClient(contract, context.host);
const report = await feature.invoke("analyze", { text: "A draft to inspect" });
context.signal.throwIfAborted();
output.textContent = `${report.words} words`;
```

For a large contract, keep schemas out of the browser bundle with a small
descriptor that includes `pluginId` and every operation's `kind`:

```typescript
import type { FeatureClientContract } from "openclaw/plugin-sdk/feature-contract";
import type { contract } from "./contract.js";

const browserContract = {
  pluginId: "writing",
  operations: { analyze: { kind: "query" } },
} satisfies FeatureClientContract<typeof contract>;

const feature = createFeatureClient<typeof contract>(browserContract, context.host);
```

For changing data, declare events in the contract and emit them through the
`events` argument after the plugin service has started. Clients subscribe with
`feature.on(...)`, or use `feature.watch(query, input, options)` for a fresh
result initially, after named events, and after reconnect. `watch` requires
`onChange` and `onError` and returns a disposer.

## Contribute and replace views

Export `defineControlUiPlugin({ id, activate(host) })` from the browser entry.
Its id must match the plugin manifest. Register contributions through `host.ui`;
each registration returns a disposer.

| Registration                            | Host placement                                                                                                                                      |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `registerPage` and `registerNavigation` | Plugin-owned routes and sidebar destinations.                                                                                                       |
| `registerAction`                        | Composer, header, memory, session, or message actions. An optional `resolve` function supplies the current label, hidden state, and disabled state. |
| `registerPanel`                         | Session panels.                                                                                                                                     |
| `registerAccessory`                     | Session header content.                                                                                                                             |
| `registerInlineView`                    | Data-populated native views in the chat transcript.                                                                                                 |
| `registerWidget`                        | Native dashboard widget views.                                                                                                                      |
| `registerReplacement`                   | `workspace`, `session-list`, `composer`, `transcript`, `tool-result`, or `run-failure-feedback`.                                                    |

The `memory` action placement lets Memory settings start the Knowledge import
for all agents after a switch. It adds no chat menu item.

Namespace custom elements and CSS with the plugin id. Call `host.ui.invalidate()`
when plugin-owned state changes how a contribution looks.

**View lifetime.** A view mounts into an `HTMLElement` and receives `context.host`,
`props`, `signal`, `presented`, and `mountDefault`. Return `update`, `focus`, and
`dispose` as needed. Props and presentation changes arrive through `update`; use
`context.host.subscribe(...)` for host snapshot changes. Pause visual work while
`presented` is false. Removing the view aborts its signal and retires its host
handles, so check the signal after asynchronous work.

**Session identity.** Session-bound views and actions receive `sessionKey` and
`agentId`. Carry both in every session request: the application's selected agent
can differ. Changing either retires the old view's handles. Header and composer
actions also retire when their pane stops being presented.

**Toasts.** `host.ui.showToast({ message, severity, placement })` shows a transient
plain-text outcome. Use `severity: "error"` or `"info"`, and `placement: "action"`
for a user action or `"background"` for an unsolicited notice. An optional `signal`
removes the notice on recovery. Report each outcome once.

**Panels.** An optional `icon` takes a fixed host icon name such as
`bookOpenText`, `barChart`, `activity`, or `terminal`; unknown names, URLs, raw SVG,
and emoji fall back to `plug`. A
[manifest SVG](/plugins/manifest/surfaces#controlui-reference) takes precedence.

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

`host.ui.openPanel("editor", { sessionKey, agentId })` opens one of your own
registered panels beside a session, or beside the selected session when omitted.
For a document link, use `host.navigation.pageHref(...)` to link to a registered
plugin page, which can then call `openPanel`.

**Navigation.**

- An item's `icon` takes a built-in icon name or an emoji. For your own artwork, omit it and declare a manifest navigation SVG.
- Set `parent` to another navigation ID in the same plugin to group children. `defaultVisible` does not pin a destination; users pin from **Pages**.
- Check a shortcut with `host.ui.isNavigationPinned(id)`. Call `host.ui.pinNavigation(id)` or `host.ui.unpinNavigation(id)` only in response to a user action. Pinning on every refresh would undo the user's choice.
- `actions` with an `id`, `label`, optional `icon` and `destructive` flag, and a `run` callback open on right-click, **Shift+F10**, or the context-menu key. You own confirmation for destructive actions.

**Dashboard widgets** also need a backend
`api.session.controls.registerControlUiDescriptor` with `surface: "widget"`, the
same widget `id`, and its `requiredScopes`. The view renders only when that
descriptor is advertised.

**Run failure feedback.** The `run-failure-feedback` replacement occupies only the
feedback action beside a terminal run failure. Its props are `{ sessionKey, agentId,
runId, repeatCount }`. There is no built-in default, so
`context.mountDefault(container)` mounts nothing. Do privacy checks and submission in
the plugin's backend.

**Replacements** can compose the built-in view with
`context.mountDefault(container)`. A workspace replacement should use it to keep
built-in chat state; there is no separate headless chat service. A composer
replacement receives the draft, admission state, disabled reason, and `setDraft`,
`send`, and optional `abort`. Use these instead of a raw chat RPC. `send()` resolves
`true` when admitted, `false` when rejected, or `undefined` for a local command or
no submission. Show rejected submissions rather than clearing the draft, and use
the fresh operations from `update` when the view is presented again.

### Composer actions

A composer action's `run` context also receives `composer`, bound to the pane
that invoked it. `composer.draft` returns the draft and `composer.setDraft(text)`
replaces it; both throw once the action's `signal` aborts. Header and session
actions receive no `composer`.

An action with a host `icon` renders as a toolbar button; on mobile it is under
**+** and the plugin's name, with the [plugin icon](/plugins/manifest/surfaces#plugin-icon).
Without an icon it is a text button above the composer. `resolve` receives the
pane's current `draft`, so an action that needs text can return
`{ disabled: !draft.trim() }`.

For work that produces a draft, call `composer.startTask({ title })`. The host
shows one card above the input:

- **Working:** the title, an elapsed clock, **Cancel**, and the steps you report
  with `task.update({ steps, summary })`. Cancel, a chat switch, or the action
  retiring aborts `task.signal`; stop your work when it aborts.
- **Proposal:** `task.propose(text, { title })` shows the text with **Use** (Tab)
  and **Dismiss** (Escape) and resolves `"accepted"` or `"dismissed"`. Accepting
  replaces the draft as one undo step. `insert: true` replaces the draft at once
  with an **Undo** receipt, or waits for **Use** while the editor is locked.
  `send: true` inserts and then sends as if the user pressed Enter; if the
  composer cannot send yet, the draft stays unsent.
- **Failure:** `task.fail(message)` shows **Dismiss** and **Try again**, which
  runs the action again.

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

Use `placement: "message"` for actions on saved assistant answers. Both `resolve`
and `run` receive the persisted `messageId` alongside `sessionKey`. Use that pair,
not the latest message, when fetching content through authorized methods. No
message text or additional permissions are provided. Keep `resolve` cheap: it
can run for every visible answer.

Register the action in your plugin's `activate(host)`. Here, `saveBookmark`
is your plugin's storage function, not an SDK method:

```typescript
host.ui.registerAction({
  id: "bookmark",
  placement: "message",
  label: "Bookmark",
  icon: "star",
  async run({ sessionKey, messageId, signal }) {
    if (!sessionKey || !messageId || signal.aborted) return;
    await saveBookmark({ sessionKey, messageId }, { signal });
  },
});
```

Choose a key from the Control UI's [built-in icon library](https://github.com/openclaw/openclaw/blob/main/ui/src/components/icon-data.ts)
for your target OpenClaw version. Pass the exact name, such as `star` for Bookmark
or `globe` for Translate. No import or SVG is needed. A missing or unknown name
uses `plug`.

With only Bookmark visible, the footer shows a star with the tooltip **Bookmark**.
If a translation plugin also registers a visible action, one menu lists both
labels and icons. With no visible actions the footer stays unchanged. Streaming
previews and entries without a persisted ID do not offer these actions.

`composer.propose(text, { title })` offers a draft without a working phase. In a
replacement composer, `startTask` throws and `propose` rejects; fall back to
`setDraft` or report the error.

For work that outlives the card, such as a Gateway run, give the action an
`attach` handler. The host calls it with the same context as `run` each time a
built-in composer shows the chat. Start a task again there (pass `startedAt` to
keep the clock), or return when there is none. Leaving the chat aborts the action's
`signal`; keep the work going then, and stop it only when the task's own signal
aborts while `signal` has not, which is the user pressing **Cancel**.

### Host capabilities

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

**Recovery storage.** Use `host.recoveryStorage` for private retry drafts that
must survive a view remount. It provides `getItem`, `setItem`, `removeItem`, and
`assertCurrent`, and is absent or null until the Gateway resolves the authenticated
owner. Include the agent and session identity in your key. Storage errors throw.
Handles stop working when the account, connection, plugin activation, or view
changes; acquire a new one and reauthorize the server resource before restoring
private content. Do not fall back to an account-independent browser storage key.

**Messages.** `onEvent("session.message", listener)` receives complete messages,
`custom` included ([roster bodies](/gateway/protocol/rpc-bootstrap-and-events#message-bodies-in-roster-events)),
once the Gateway confirms full-body delivery for the connection.

**Session queries.** `host.sessions.rows` is the current filtered, paginated
navigation list and can stay empty on mobile until the drawer opens;
`host.sessions.refresh()` keeps its filters. For your own
data, use `host.sessions.observe(query, onChange)`. The query accepts `agentId`,
`search`, `archived` (`true`, `false`, or `"all"`), `limit`, `configuredAgentsOnly`,
`includeGlobal`, `includeUnknown`, `excludeDock`, `includeDerivedTitles`, and
`includeLastMessage`. The callback receives `{ result, loading, error }`; `result`
is null until data is available, then contains `sessions`, `hasMore`, `nextOffset`,
and `totalCount`. `observe` returns `{ refresh, dispose }`. Session and agent
`refresh()` calls reject on failure, so you can offer Retry.

A missing row does not prove that a session was deleted. Pass
`{ sessionKey: row.key, agentId: row.agentId }` from the returned row to
`host.sessions.open`, `host.sessions.patch`, and a dashboard's `session` prop; a raw
`global` key belongs to its queried agent. An absent `session.hasActiveRun` means
activity is not yet known.

**Creating sessions.** `host.sessions.create({ agentId, displayName?, label?,
surface? })`: `displayName` is a reusable title; `label` is unique. For a
conversation owned by a plugin page's dock, pass `surface: "plugin-dock"`, which
hides it from ordinary lists without changing access. Rows expose `isDock` and
`createdSurface`. Session queries exclude dock conversations unless you pass
`excludeDock: false`.

**Components.** `host.components` mounts host-owned dialogs, agent pickers,
searchable select pickers, and session dashboards. Each returns `update` and
`dispose`. `mountSelectPicker` takes `{ value, label, description? }` options, a
selected `value`, an `accessibleLabel`, and `onSelect`. With `searchable: true`,
lists longer than eight options show a search field.

### Dock a conversation

Check `host.dock` before offering a dock action. From a mounted view, call
`context.host.dock.openSession({ sessionKey, agentId, label, context })`. `label` is
the dock tab title. The optional `context` is `{ page, title?, detail? }`, shown in
the composer as a removable attachment chip for the next message. Use
`host.subscribe(...)` to refresh your action when `host.dock.openSessionKey` changes.
See the [dock contract](/plugins/sdk-subpaths#control-ui-conversation-dock) for
replacement, visibility, access, and context limits.

## Disclosures from transcript notices

A plugin can make its own transcript-only receipt expandable in Control UI
without running a tool or model. Include `"inline"` in the manifest's
`uiCapabilities`. Set the descriptor ID to your notice type and choose an exact
interface version (an integer from 1 to 65535):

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
`host.ui.registerNoticeView?.({ id: "checkpoint-saved", version: 1, mount })`. The
host calls `mount(element, context)` only after the viewer expands that row.
`context.props` has `agentId`, `sessionKey`, transcript `messageId`, `noticeType`,
and the notice's `data`. Fetch the record through `context.host.request`, and on
the server authorize the current viewer against the session and record. A record or
message ID is not a grant. Do not prefetch during activation or keep the body after
close.

Without a matching renderer, only the text receipt is shown. Keep `text` and `data`
safe for every transcript reader: store only non-secret references in `data`. Omit
both `deliver` and `systemEvent` to keep the receipt in the transcript only.

## Inline views from tools

A native plugin can register a predefined inline component and return **data** for
it from a tool. The agent selects the tool and its arguments; it does not author
HTML or JavaScript. This is native plugin UI, not a sandboxed widget or MCP App.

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

The result is the summary as text content plus
`details: { pluginInlineView: { pluginId, viewId, version, payload, summary } }`.

| Input     | Limit                                                                                               |
| --------- | --------------------------------------------------------------------------------------------------- |
| Payload   | Plain JSON, at most **16 KiB of serialized UTF-8**. Store larger data in the plugin and pass an id. |
| Summary   | Required and nonblank, at most **4 KiB of serialized UTF-8 JSON**.                                  |
| `version` | Required integer from **1 to 65535**.                                                               |

In the browser entry, register the matching component:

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

The host supplies `payload`, `toolCallId`, `toolName`, `sessionKey`, and `agentId`.

- **Live:** each tool call owns an independent view, shown as soon as its
  successful result arrives. If it cannot mount, the summary appears as text.
- **History:** reload rebuilds the display from the stored descriptor, never by
  rerunning the agent or tool. Offscreen views are disposed and may mount again.
- **Availability:** the backend descriptor, browser registration, viewer scopes,
  plugin enablement, and the native UI opt-out must all permit the view.
  Otherwise the saved summary is shown.
- **Errors:** a thrown mount/update error or `context.reportError?.(error)`
  retires the view and offers **Retry plugin view**. Handle ordinary action errors
  inside your component.
- **Versioning:** plugin id, view id, and interface version must match exactly.
  Register versions 1 and 2 alongside each other to keep both histories
  displayable. Payloads are not migrated.

### Persistence and transfer

Native transcript storage and the native HTML session export keep the full
record, but the HTML export does not mount plugin views. Control UI Markdown export
and the native session-catalog/Beam mirror emit only the saved summary.

Choose a data policy: save a resource id and read fresh data when mounted, or save
self-contained bounded data as a snapshot.

### Inline plugin author responsibilities

- Mounting must be repeatable read work. Put mutations behind an explicit click or the original authorized tool.
- Release subscriptions, observers, and framework roots in `dispose`, and honor `context.signal`.
- Core does not sandbox the view or sanitize payload strings. Prefer `textContent` or framework text interpolation, and sanitize anything you pass to an HTML, URL, or script sink.
- Never persist credentials, secrets, or bearer-capability references in a payload or summary.
- On every backend request, authorize the **current viewer**; a saved resource id is not authorization.

See the runnable [incident example](https://github.com/openclaw/openclaw/tree/main/examples/inline-incident).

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

`openclaw plugins build` bundles that source with the plugin's `esbuild` dev
dependency. It writes JavaScript and CSS under `dist/control-ui/<content-hash>/` and
their paths in `openclaw.plugin.json.controlUi`. A failed build leaves the previous
build usable. `plugins validate` and `plugins build --check` detect stale output.

After browser-only edits, rebuild and open **Plugins → Advanced → Customize UI →
Reload plugin UI** as an administrator. Loading or activation failures appear there,
and the previous working activation is kept when possible. Select Built-in to
recover a replaced view. If a plugin changes an existing custom element class,
reload the browser tab or use a new versioned tag name.

Backend changes use [plugin update or Reload](/cli/plugins/uninstall-and-update)
to replace the running plugin without restarting the Gateway. Browser reload does
not replace backend services or change a running agent's tool catalog.

The Gateway keeps at most 256 asset revisions and 64 MiB across all native plugins.
When that fills, reload refuses the new build; restart the Gateway, then retry.

### Solid views

Solid 2 is supported for native plugin views:

1. Use a `.tsx` browser entry and declare matching versions of `solid-js` and `@solidjs/web` as runtime dependencies.
2. Add `@solidjs/compiler` and `esbuild` to development dependencies.
3. Put `/** @jsxImportSource @solidjs/web */` before the imports in each Solid `.tsx` file.
4. For typechecking, set `jsx: "preserve"` and `jsxImportSource: "@solidjs/web"`.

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
when the view ends.

### Packaged Settings presentations

A bundled presentation can render a host-owned Settings placement without
activating the plugin's runtime UI. Memory Core uses this for its overview and
indexed-search panel, including when memory is off or the Gateway is offline.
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

A channel plugin can instead declare
`{ "section": "channels", "panel": "detail", "channelId": "<owned-channel>" }` for a
channel in its manifest's `channels`. These placements do not register arbitrary
Settings routes.

#### Setting IDs

Each Settings view lists, in `settings`, every setting it draws: the setting ID and the
row's English title. A view that draws no setting may omit `settings`. A link to
`/settings/<page>#<setting-id>` opens the page, scrolls to the row, and marks it. Memory views live
on `/settings/memory` and `/settings/memory/memories`; a channel detail opens from
`/settings/channels?channel=<channel-id>`, for example
`/settings/channels?channel=whatsapp#plugin.whatsapp.linkedPhone`.

A setting ID continues a namespace the plugin owns:

- `channels.<channel-id>.` for a channel listed in the manifest's `channels`
- `plugins.entries.<plugin-id>.` for the plugin's own config
- `plugin.<plugin-id>.` for a UI-only name, such as a profile field

Use a config path when the row edits that config value and no other Settings row draws it.
A key ending in `.*` names one row per item: `plugin.nostr.profile.*` covers
`plugin.nostr.profile.about`. Labels are plain ASCII, at most 80 characters. An ID may
belong to only one view. Manifest loading rejects any other ID.

Rows drawn with the host components take the ID as a prop:
`context.components.mountRow(container, { setting: "plugin.nostr.profile.about", title })`.
Rows that show a fact, a status, or an action pass `info: true` instead. `mountNavigation`
takes the same two props. The host throws when a row names an undeclared ID. Rows drawn with
your own markup carry the ID as the row element's `id`, or the `data-settings-info` attribute for an information row.

#### Settings view module

The browser module exports `pluginId` and a `settingsViews` array of
`ControlUiSettingsView` (or `ControlUiChannelSettingsView` for a channel) from
`openclaw/plugin-sdk/control-ui`. Each view declares its `placement` and a
`mount(container, context)` that returns `update(snapshot)` and `dispose()`.

The host supplies the selected agent, engine ID, availability, connection state,
advertised Gateway methods, locale, shared Settings components, and navigation. Use `context.navigate("overview")` for the Memory overview; the deprecated
`context.navigate("dreams")` redirects there.

**Memory views** stay mounted through a same-client reconnect: `connected` and
`connectionEpoch` arrive through `update(snapshot)`, and a reply to a request sent in
an earlier epoch rejects. Agent, engine, route, method catalog, client, account, and
access changes end the view. An absent method catalog means the method is
unavailable. Search memory or probe embedding readiness only on an explicit user
action.

**Channel views** receive status and account metadata, locale, connection state, and
a `presented` flag. Closing the detail detaches its DOM without disposing the view,
so stop rendering until it is presented again. Reconnects keep the draft but retire
in-flight requests.

| Channel context                  | Use                                                                                                                                                                                                                                                        |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `context.mountConfig(container)` | Mount the host-owned channel schema editor; returns a disposer.                                                                                                                                                                                            |
| `context.refresh(probe)`         | Refresh channel status.                                                                                                                                                                                                                                    |
| `request`                        | Takes an account ID, relative path segments, `PUT` or `POST`, a JSON body, and a cancellation signal, under `/api/channels/<owned-channel>/<account>/`. Requires administrator authority. Returns parsed JSON, HTTP status, and a sanitized error message. |
| `login` (optional)               | The login flow shared with setup: message, QR image, connected state, and busy state, plus `start(force)`, `wait()`, and `captureLogout()`.                                                                                                                |

Capture `captureLogout()` before awaiting the host's `confirm` dialog. Account,
linked-state, access, or connection changes invalidate its callback.

### Bundle boundaries

- The build emits a JavaScript entry, optional CSS, and JavaScript chunks for lazy imports. CSS stays attached to the entry. Embed other static assets in the bundle.
- Imports must be analyzable by esbuild: literal paths and supported glob imports work. Unresolved dynamic imports, indirect `require` calls, and `require.resolve` are rejected.
- Each asset is limited to 4 MiB, with an 8 MiB and 128-asset limit for the whole plugin browser build.

Plugins with prebuilt browser bundles can omit `package.json.openclaw.controlUi`
and declare the built entry and styles in `openclaw.plugin.json.controlUi`. Keep all
browser dependencies inside the entry's directory; traversal is limited to eight
nested levels and 128 entries, counting files and directories. TypeScript sources,
source maps, and hidden files are excluded.

### Remember a page and view

**Customize UI → Keep on reload** confirms the current selection. Explicit choices
override plugin defaults.

Save plugin defaults in your plugin, not in browser storage. In the backend, open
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

During activation, `replace: true` suggests a page only for a fresh bare root;
links, setup, and user navigation win. After activation, `openPage` navigates
normally. A plugin can recover its own surface with
`host.ui.selectReplacement(surface, null)`.

## Approve an agent-built artifact

After building and validating, produce an import archive:

```bash
openclaw plugins pack --root . --out ./draft-review.tgz --json
```

The receipt contains the absolute archive path, SHA-256 digest, plugin id, and
`plugin_activate_artifact` request. Packing includes bundled backend dependencies,
compiled UI, the manifest, and [declared skills](/cli/plugins/authoring#feature-scaffold-and-artifacts). Host `openclaw` imports stay external.

Packing limits; use the normal package-install flow when they do not fit:

- One backend entry, with no install scripts or runtime package dependencies.
- No `import.meta`, `__dirname`, `__filename`, or `require.resolve`, including in bundled dependencies. Import JSON or embed resources in the backend build.
- Backend imports must be analyzable by esbuild. Direct CommonJS imports work; unresolved dynamic imports, indirect `require` calls, and opaque runtime loaders are rejected.

The system agent can propose activation with that path and digest. The approval shows
the plugin's declared capabilities and native UI, and OpenClaw does not run the plugin
before you approve. It installs exactly the archive you reviewed, even if the file
changes later. Approval lets the plugin run trusted backend code and native UI.

Pending imports expire after one hour. OpenClaw keeps at most eight pending
archives of up to 32 MiB each. An expired or evicted review requires a fresh
proposal.

Run `openclaw plugins install <archive>` from a trusted shell instead when:

- The `plugins` config section contains only `$include: "plugins.json5"` (a single file under the config directory with no nested includes). Root-level, nested, and external include layouts are rejected by both routes; adjust them first.
- The artifact replaces the plugin backing OpenClaw's active inference route. Stop OpenClaw first.

After activation, `plugins.controlUi.status` shows `activated` or `failed` reports
from connected Control UI clients. Without a running Gateway, the install is saved but
the plugin is not running yet.

For the underlying manifest fields, see [Plugin manifest](/plugins/manifest).
For install, update, and removal, see [Manage plugins](/plugins/manage-plugins).
