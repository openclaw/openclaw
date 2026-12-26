---
summary: "The general entry helper, its fields, and the session catalog provider contract"
title: "Plugin SDK definePluginEntry helper"
sidebarTitle: "definePluginEntry"
read_when:
  - You are writing a provider, hook, or advanced tool plugin
  - You are registering an external session catalog provider
  - You need the definePluginEntry field table
---

Part of the [Plugin entry points](/plugins/sdk-entrypoints) reference.

## `definePluginEntry`

**Import:** `openclaw/plugin-sdk/plugin-entry`

For provider plugins, advanced tool plugins, hook plugins, and anything that
is **not** a messaging channel.

```typescript
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

export default definePluginEntry({
  id: "my-plugin",
  name: "My Plugin",
  description: "Short summary",
  register(api) {
    api.registerProvider({/* ... */});
    api.registerTool({/* ... */});
  },
});
```

| Field                     | Type                                                             | Required | Default             |
| ------------------------- | ---------------------------------------------------------------- | -------- | ------------------- |
| `id`                      | `string`                                                         | Yes      | -                   |
| `name`                    | `string`                                                         | Yes      | -                   |
| `description`             | `string`                                                         | Yes      | -                   |
| `kind`                    | `string` (deprecated, see below)                                 | No       | -                   |
| `configSchema`            | `OpenClawPluginConfigSchema \| () => OpenClawPluginConfigSchema` | No       | Empty object schema |
| `reload`                  | `OpenClawPluginReloadRegistration`                               | No       | -                   |
| `nodeHostCommands`        | `OpenClawPluginNodeHostCommand[]`                                | No       | -                   |
| `securityAuditCollectors` | `OpenClawPluginSecurityAuditCollector[]`                         | No       | -                   |
| `register`                | `(api: OpenClawPluginApi) => void`                               | Yes      | -                   |

- `id` must match your `openclaw.plugin.json` manifest.
- `kind` is deprecated. Declare an exclusive slot (`"memory"` or
  `"context-engine"`) in the manifest `kind` field instead. The entry field
  still works for older plugins.
- `configSchema` can be a function. It runs once, on first access.
- A `nodeHostCommands` descriptor can define `isAvailable({ config, env })`.
  Returning `false` hides that command and its capability from the Gateway. The
  check uses the node's startup config, so validate availability again when the
  command runs.

## Session catalog providers

**Import:** `openclaw/plugin-sdk/session-catalog`

An external session catalog registers a `SessionCatalogProvider` with
`api.registerSessionCatalog(...)`. Core owns the `sessions.catalog.*` Gateway
methods; do not register your own RPCs for them.

| Member                       | Required | Purpose                                                           |
| ---------------------------- | -------- | ----------------------------------------------------------------- |
| `id`, `label`                | Yes      | Catalog identity and display name                                 |
| `list`                       | Yes      | Return hosts and their session rows                               |
| `read`                       | Yes      | Return a transcript                                               |
| `createListOperation`        | No       | [List in several steps](#stepped-lists)                           |
| `resolveCreateSession`       | No       | Offer model-chat creation                                         |
| `continueSession`            | No       | Continue a source session                                         |
| `copyToGatewaySession`       | No       | Start an independent Gateway session from a source                |
| `resolveGatewayConversation` | No       | Find the Gateway session already bound to a source                |
| `checkUpstreamActivity`      | No       | Report new activity in the source session                         |
| `archive`                    | No       | Archive the source session                                        |
| `openTerminal`               | No       | Resume the source session in a terminal                           |
| `startTerminalSession`       | No       | [Start a new CLI session](#start-a-terminal-session)              |
| `automaticExportHosts`       | No       | Declare hosts that permit [background export](#background-export) |
| `requiresFreshList`          | No       | Reauthorize rows on every list                                    |
| `audience`                   | No       | [Who can view rows](#audience)                                    |
| `shareRoute`, `ownedRoute`   | No       | [Share links and routes](#share-routes)                           |

### Listing

`list(params)` returns every host. These parameters control progress and
cancellation. Keep them out of validated query objects and node payloads.

| Parameter             | Use                                                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `onHost(host)`        | Publish each host as it finishes. Each call replaces that host. A host missing from the final array is removed.                                                                            |
| `allowPartialResults` | When `true`, you may return a still-loading host with `pending: true` and publish it later. When absent or `false`, including for host lookups and pagination, return the complete result. |
| `waitUntil(promise)`  | Register work that finishes after `list` returns, including its `onHost` call. Call it before `list` settles; later calls are rejected.                                                    |
| `signal`              | Pass it to cancellable work, including `api.runtime.nodes.invoke(...)`. A client disconnect does not abort it.                                                                             |
| `sessionEntries`      | Local session entries for this request. Do not keep them after the list ends. Derived data can be cached by `sessionEntries.revision`; without a revision, read the entries again.         |
| `listNodes`           | Read paired nodes. Do not keep it after the list ends.                                                                                                                                     |

`publishSessionCatalogHost({ onHost, waitUntil }, pendingHost)` publishes a late
host and registers its completion. While a host is pending, keep its last known
rows. Clear `pending` when it finishes.

Set `requiresFreshList: true` when each row needs current authorization at the
source. Then every list, search, and page request must reauthorize its rows, and
pending hosts must be empty until that succeeds. Clients hide old rows while a
refresh is pending or has failed.

The Gateway runs one list at a time for each provider, with up to 32 queued, and
at most 16 across all providers.

### Stepped lists

For a list that needs several steps, implement `createListOperation(params)`. It
synchronously returns `{ next, close }` without starting source work.

- `next()` returns `{ done: false }` when a step ends and more work remains. Other
  requests can run between steps. The client receives no partial result.
- `next()` returns `{ done: true, hosts }` with the full result that `list` would
  return. Finish all foreground work before each `next()` settles.
- `close()` is synchronous and runs once, after completion, failure, or
  cancellation. Release only this operation's references, and do not cancel work
  shared with other requests. Later `next()` calls must fail before any I/O.

### Transcripts and titles

Transcript items may include a `sender` with a `SessionParticipant` identity and
an optional label or avatar. Supply only attribution the source knows. User items
without it display as **User**.

When you create a Gateway session from a source, pass the source title as
`displayName` to the [session creator](/plugins/sdk-runtime). Titles are not
unique, so do not identify a session by its title. Keep existing labels when you
reuse a session, and do not sync later renames.

### Audience

| `audience`            | Who can view rows                                                                                                       | Use it for                            |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `"gateway-operators"` | Every authenticated operator with `operator.read`                                                                       | A catalog hosted on this Gateway      |
| `"session-viewers"`   | Operators with `operator.read` whose role, if configured, sets `sessions.others` to `"view"`, `"suggest"`, or `"write"` | Sessions published by another Gateway |

- A `"gateway-operators"` provider may implement `copyToGatewaySession(...)`. It
  returns a bounded display name and an optional preferred model. Core creates
  the session and wraps the text from `read(...)` as untrusted content. Do not
  write the destination session yourself.
- A `"session-viewers"` provider must check that the source session is still
  published before it returns a transcript.
- With `resolveGatewayConversation`, `sessions.catalog.resolve` returns the bound
  `sessionKey` and current `sessionId`, or `null`. It starts no session and sends
  no message.

### Share routes

A provider may declare one readable transcript route with `shareRoute`. Only this
form is accepted:

```ts
const shareRoute = {
  kind: "thread-id-prefix",
  routeSegment: "my-sessions",
  hostId: "gateway",
  identifierAlphabet: "lowercase-hex",
  fullLength: 32,
  minPrefixLength: 12,
  lookup: "catalog-list-search-by-thread-id-prefix",
  ambiguity: "multiple-results-or-next-cursor",
} as const;
```

- Return `threadId` values of exactly 32 lowercase hexadecimal characters on that
  host.
- When `search` is a 12-32 character prefix, return only rows whose `threadId`
  starts with it. Set `nextCursor` when more may exist. The Control UI opens a
  link only when it finds one row and no next page.
- `routeSegment` must be unique across active catalogs and must not match the
  first segment of a built-in Control UI route. If it is rejected, sessions stay
  available at `/chat/<agent>?catalog=...&host=...&thread=...`.

Share links use `/<routeSegment>/<title-slug>-<id-prefix>`. Return the title in
the row's `name`. Only the id selects the transcript, so links with an old title
or no title still work.

Call `sessions.catalog.route` with `{ routeSegment }` or `{ catalogId }`. It
requires `operator.sessions.read` and returns
`{ catalogId, routeSegment, methods }` with the operations the caller can attempt,
or `null`. Call it again when the connection or plugin registration changes.

`ownedRoute.methods` can name your own `list`, `read`, `resolve`, and `continue`
methods. Register each on the same plugin with a required profile and a
session-scoped permission; `continue` requires `operator.sessions.write`. Set
`ownedRoute.requiredGrantPluginId` when a policy plugin must admit the caller. The
Gateway returns a route only to callers with both list and read access.

### Background export

Rows can declare an `exportPolicy`. Set it at the receiving Gateway.

| Field                      | Value                                                                                                                                                                      |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `origin`                   | `native-local` for a session on this Gateway, `imported` for a received copy, `federated` for a remote source. Unknown origins are exported only when selected explicitly. |
| `automatic`                | `true` only when the source permits background export                                                                                                                      |
| `stableHostThreadIdentity` | `true` only when the host ID and thread ID always identify the same session, across agents, source homes, and restarts                                                     |

Refuse ambiguous records and host aliases that could give an already published
session a new ID.

A background service declares
`catalogExports: { allowlistPath: ["mirror", "catalogs"] }`. The path points into
the plugin's own config. `ctx.catalogExports` then lists only the catalogs the
operator selected that also declare `automaticExportHosts`, and grants bounded
visible-text reads for each listed local source.

- Send the same host, thread, and optional source home with every page.
- To list the next page, pass a host's `nextCursor` as
  `catalog.list({ cursors: { [host.hostId]: host.nextCursor } })`. You can save
  the cursor and resume later. Omit hosts that start at their first page.
- To look up one session, pass its locator as `source` in a separate call.
  Providers receive it as `exportSource`.
- Finish reading the current page before you request the next one. Listing again,
  reloading config, or stopping the service ends the earlier read grants.
- Catalog times are Unix epoch milliseconds.

### CLI-backed catalogs

`createSessionCatalogFamily(...)` builds a catalog for a CLI with local and
paired-node sessions. Supply the local store reads, identifiers and commands,
error text, capability projection, continuation operations, upstream-activity
check, and terminal command. It has no defaults for continuation, capability
changes, or terminals. `createSessionCatalogNodeHostBindings(...)` builds the
matching node commands and invoke policy.

`sessionCatalogPaging` exports the list and read parameter parsers
(`parseListParams(...)`, `parseReadParams(...)`), the cursor codec, and a bounded
transcript pager. Pass your own identifier pattern and validation messages.

### Create a model chat

`resolveCreateSession({ agentId })` returns the model and runtime for a new chat.
OpenClaw offers creation only when it returns a target. Use
[`api.runtime.agent.resolveSessionCatalogCreateTarget(...)`](/plugins/sdk-runtime#api-runtime-agent)
to apply the host's runtime and model-allowlist policy.

### Start a terminal session

`startTerminalSession({ agentId, cwd, initialMessage?, nodeId?, hostId? })`
starts a fresh CLI session. It is independent of model-chat creation. Return one
of these plans:

| `kind`    | Required                                           | Optional                   |
| --------- | -------------------------------------------------- | -------------------------- |
| `"local"` | `argv`, the exact `cwd`                            | `env`, `pathEnv`, `title`  |
| `"node"`  | `nodeId`, `command`, `paramsJSON`, the exact `cwd` | `title`, `uploadPathStyle` |

- Set `canStartTerminal: true` on each eligible host in `list` and `onHost`
  results, including empty hosts. Set `false` when it stops being ready. A failed
  transcript listing does not make the CLI unavailable. A node host needs its own
  start command to be connected and invocable.
- `sessions.catalog.startTerminal` requires `operator.admin`,
  `gateway.cliAgents.enabled`, and `gateway.terminal.enabled`.
- `cwd` must be an existing absolute directory. The Gateway rejects a plan that
  changes the `cwd` or host.
- Limits: 16,384 characters for the initial prompt and 4,096 characters for `cwd`
  (4,096 UTF-8 bytes on nodes).
- Node commands use `decodeNodePtyStartParams` from `node-host` and
  `runNodePtyCommand({ ..., requiredCwd: true }, io)`. A node payload must not
  accept an executable, argv, environment, credentials, or a Gateway agent as the
  account selection.

Set `uploadPathStyle: "native"` on a node plan when the CLI accepts double-quoted
POSIX paths and Windows drive or UNC paths as file references. In
`createSessionCatalogFamily(...)`, use `terminal.uploadPathStyle`. Leave it out for
shells; clients then use the terminal's shell quoting.

### Session Share commands

| Where   | List                                | Read                                | Extra list parameters                    |
| ------- | ----------------------------------- | ----------------------------------- | ---------------------------------------- |
| Node    | `openclaw.sessions.catalog.list.v1` | `openclaw.sessions.catalog.read.v1` | `profileRelation`, `includeOriginalPath` |
| Gateway | `session-share.catalog.list`        | `session-share.catalog.read`        | `profileRelation`                        |

Allow the node commands on the receiver and approve them on the source. Read
accepts `profileRelation` in both cases. Its target is
`{ type: "github-account", id: "123" }`, with relationship `owned` or `involving`.
These selectors narrow what is shown; they do not grant access. See
[Session Share](/plugins/session-share) for setup.
