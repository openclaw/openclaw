---
summary: "The general entry helper, its fields, and the session catalog provider contract"
title: "Plugin SDK definePluginEntry helper"
sidebarTitle: "definePluginEntry"
read_when:
  - You are writing a provider, hook, or advanced tool plugin
  - You are registering an external session catalog provider
  - You need the definePluginEntry field table
---

The entry helper for provider plugins, advanced tool plugins, hook plugins,
and anything that is not a messaging channel. Part of the
[Plugin entry points](/plugins/sdk-entrypoints) reference.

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
- External session catalogs use
  `openclaw/plugin-sdk/session-catalog` and register a
  `SessionCatalogProvider` with `api.registerSessionCatalog(...)`. Required
  provider fields are `id`, `label`, `list`, and `read`; optional hooks are
  `createListOperation`, `resolveCreateSession`, `continueSession`, `copyToGatewaySession`,
  `checkUpstreamActivity`, `archive`, `openTerminal`, and `startTerminalSession`.
  Core owns the
  `sessions.catalog.*` Gateway methods; providers return host, session,
  transcript, and terminal-plan projections without registering RPCs. A list
  provider should call the optional
  `onHost(host)` callback as each host settles; the returned host array remains
  required as the final compatibility snapshot.

  A catalog row can declare its `exportPolicy`. Set `origin` to `native-local` for
  a native session on this Gateway, `imported` for a received copy, or `federated`
  for a remote source. Set `automatic: true` only when this source permits
  background export. An unknown origin requires explicit selection. Assign the
  policy at the receiving Gateway when projecting a peer's rows. Declare
  `stableHostThreadIdentity: true` only when the host ID and thread ID uniquely
  identify one historical publication across agents, source homes, and restarts.
  Bind each read to the selected source. Refuse ambiguous backing records and
  mutable host aliases that could address a previously released publication under a new ID.

  A background service can declare `catalogExports: { allowlistPath: ["mirror", "catalogs"] }`.
  The path resolves inside the service owner's plugin config. Its `ctx.catalogExports`
  lists only operator-selected catalogs with an `automaticExportHosts` declaration.
  Each listed local source grants bounded visible-text reads for the current service
  and agent. Preserve its exact host, thread and optional source home on every page.
  Passing that locator as `source` to the reader's list method requests an exact
  match. Providers receive `exportSource` and use their native membership checks.
  To list another page, pass a host's opaque `nextCursor` as
  `catalog.list({ cursors: { [host.hostId]: host.nextCursor } })`. Omit hosts
  that should start at their first page. A fresh catalog handle can resume from
  a saved cursor for the same catalog and host. Each list checks current access
  before granting reads on the returned rows. Use a separate call for an exact `source` lookup.
  Finish reading rows from the current page before requesting the next one.
  The reader returns catalog times as Unix epoch milliseconds.
  Listing again, reloading config, or stopping the service retires original grants.

  Providers whose rows require current source authorization declare
  `requiresFreshList: true`. Each list, search, and page request must reauthorize
  its rows at the source. The Gateway bypasses cached pages for these providers;
  clients withdraw previous rows while refresh is pending or failed. Expanded
  windows are rebuilt from fresh pages, and a failed expansion offers Retry from
  the current authorized head. This declaration adds no operator setting.

  The optional `allowPartialResults` flag is true only when a connected caller
  explicitly opts in while receiving host progress on a list without host selection
  or cursors. When true, a provider may return retained host snapshots or mark a
  still-loading host `pending: true`, then publish its completed snapshot through
  `onHost` and `waitUntil`. Unless `requiresFreshList` is true, pending hosts preserve
  existing client rows and cursors;
  omitted hosts are removed. Clear `pending` on a completed host.
  Each `onHost` publication must be authoritative for that host: the Gateway
  includes the latest publication for each retained host in the aggregate response
  even when another provider or visibility projection delays delivery. The final
  host set is authoritative: an omitted host is withdrawn, not restored from an
  earlier publication. Preserve the last known
  rows while refreshing unless `requiresFreshList` is true; fresh providers return
  empty pending hosts until authorization succeeds.
  When the flag is absent or false, return the complete compatibility snapshot.
  Targeted host lookups and pagination retain that complete-response contract.

  If a host can finish after `list` returns a fail-soft snapshot, register its
  bounded completion with the optional `waitUntil(completion: Promise<void>)`
  hook before `list` settles. Include host mapping and the `onHost` call in that
  promise. Use `publishSessionCatalogHost({ onHost, waitUntil }, pendingHost)`
  from the same SDK entry point to publish the host and register the complete
  callback chain. Registration after `list` settles is rejected. Providers that
  do not register completion work finish publishing when their `list` settles.

  The optional `signal: AbortSignal` belongs to the catalog operation or provider
  lifetime. Pass it to cancellable work, including the top-level `signal` field
  of `api.runtime.nodes.invoke(...)`. A requesting client disconnect only removes
  that client's subscription; it does not cancel shared discovery. The Gateway
  removes queued listings when their catalog owner retires. Providers that have
  started keep their admission slot until their returned promise settles. Retaining
  completion does not extend native invocation or fail-soft response deadlines,
  grant new authority, or permit starting work after the owner retires. Providers
  remain responsible for bounded work that settles after cancellation.

  The Gateway admits at most 16 foreground catalog lists or fill steps at once,
  with one active step and up to 32 queued steps per provider ID. Queued
  work keeps FIFO order within each provider; the oldest eligible step starts when
  capacity becomes available. A slow provider cannot occupy every slot. Lists for
  the same provider wait their turn, including calls from different clients.

  Keep `allowPartialResults`, `onHost`, `waitUntil`, and `signal` separate from validated catalog query
  objects and node command payloads. The request-owned `sessionEntries` snapshot
  and `listNodes` hook must be released when `list` settles, or when the optional
  list operation below closes. Prepare the facts needed by late host mapping
  before that boundary.

  `sessionEntries.revision`, when present, is an opaque token for immutable local
  entry facts, including configuration and selection scope. Providers may weakly
  cache derived metadata by that token, together with their own query and config
  inputs. A new token invalidates those facts; an absent token requires reading
  the entries again. Do not retain the snapshot or entry objects after listing,
  or use this token as current authorization or as a revision of native host data.

  Providers with a multi-step fill can implement the optional
  `SessionCatalogProvider.createListOperation(params)` hook. Its synchronous
  factory returns `{ next, close }` without starting source work. The Gateway
  calls the factory once inside the first admission and calls `next()` serially:

  - `{ done: false }` means the step has settled and only inert continuation
    state remains. The same request rejoins the existing provider FIFO behind
    waiting callers; no partial result is sent to the client.
  - `{ done: true, hosts }` supplies the complete filled result that `list`
    would return. Providers without this hook continue using `list` once.

  `sessions.catalog.list` checks its original Gateway and catalog registration
  owner before each step and after it settles. A stale owner ends the stepped
  list and closes its operation without starting further source work.

  Each `next()` returns a promise and must join all foreground work it starts
  before settling. A handoff cannot leave a source page, classification, or
  required projection running. Preserve the source's existing limits, shared
  producer ownership, ordering, and failure behavior. One logical request keeps
  the same `sessionEntries`, `listNodes`, `onHost`, `waitUntil`, and `signal`
  lifetime across every step. Register publication work before the logical list
  settles, using `publishSessionCatalogHost` as above; an asynchronous publication
  callback remains separately accounted work, not a foreground step.

  The Gateway calls synchronous `close()` once after completion, failure, or
  cancellation while queued. Active cancellation still waits for the actual
  `next()` promise before closing. Mark the operation closed first, reject any
  unfinished logical host results, and release only operation-owned references.
  Close starts no source work or asynchronous cleanup and must not cancel shared
  producers. Later `next()` calls must fail before I/O; repeated close is inert.
  Native-discovery consent is checked before factory construction and before
  and after each step. Initial disablement returns an empty result without
  constructing the source; later revocation rejects the logical list.

  Transcript items may include a `sender` with a qualified `SessionParticipant`
  identity and optional display label or avatar. Supply only source-known
  attribution; the viewer and the session adopter are not transcript authors.
  Core resolves profile identities against current profile data, including merges.
  User items without attribution display as **User**.

  A Gateway-hosted catalog may set `audience: "gateway-operators"` when every
  authenticated operator with `operator.read` may view its rows. Such a provider
  may implement `copyToGatewaySession(...)` to return a bounded display name and
  optional preferred model for an independent Gateway-owned continuation. Core
  owns operator and agent authorization, session creation, model readiness and
  policy checks, rollback, and untrusted-content wrapping. The provider supplies
  transcript text through `read(...)`; it must not write the destination session.

  A provider with a durable continuation can implement `resolveGatewayConversation`.
  After checking source and destination read access and the destination’s stored
  origin, `sessions.catalog.resolve` returns its `sessionKey` and current
  `sessionId`. An unbound source returns `null`. Looking up a destination starts
  no session and sends no message.

  A read-only catalog of sessions published by another Gateway may set
  `audience: "session-viewers"`. Viewers need `operator.read`; configured roles
  must also allow viewing others' sessions (`sessions.others: "view"`,
  `"suggest"`, or `"write"`). Source publication and receiver roles are checked
  independently. Core rechecks the receiver's access after asynchronous reads;
  the provider must recheck that the source session remains published before
  returning its transcript. Catalog listings can use the provider's attribution
  while the receiving Gateway prepares its local sessions. Attribution is display
  metadata and does not adopt the source session into the receiving Gateway.

  Native source titles are presentation, not unique session labels. When adopting
  a new source, pass its title as `displayName` to the owner-authorized
  [session creator](/plugins/sdk-runtime); the host bounds and stores that snapshot
  with the new row. Keep source identity independent of naming, preserve existing
  labels and snapshots on reuse or recovery, and do not resync native renames.

  A provider may declare one readable transcript route with `shareRoute`. This
  is a closed contract, not a free-form routing hint:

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

  The provider must return lowercase hexadecimal `threadId` values of exactly
  32 characters on the declared host. When `list(...)` receives a `search`
  value that is a valid 12-32 character prefix, that host must return only rows
  whose `threadId` starts with the prefix. Return every match up to the requested
  limit and set `nextCursor` when more may exist. The Control UI resolves only
  one result with no next page; multiple rows or `nextCursor` are explicitly
  ambiguous and never select the first row.

  Call `sessions.catalog.route` with either `{ routeSegment }` from a share link
  or `{ catalogId }` from a canonical session link. It returns
  `{ catalogId, routeSegment, methods }` for an available route and `null`
  otherwise. The query requires `operator.sessions.read` and returns only the
  operations the caller can attempt. Use the returned catalog ID for listing.
  Resolve again when the connection or plugin registration changes.

  A provider can declare `ownedRoute.methods` for `list`, `read`, `resolve`, and
  `continue`. Register each named method on the same plugin with a required
  profile and a session-scoped permission. Set `ownedRoute.requiredGrantPluginId`
  when these operations require admission by a particular policy plugin. Each
  operation still checks the caller's authority for the requested transcript.
  The Gateway returns a route when the caller has both list and read access.
  It chooses the shared or owned method independently for each operation, so a
  caller can have shared read and publisher-only continuation. An owned
  continuation requires `operator.sessions.write`.

  Named share links use `/<routeSegment>/<title-slug>-<id-prefix>` with the same
  bounded slug as regular session links. Return the title in the catalog row's
  `name`; the Control UI uses it to refresh the decorative slug. Only the id
  suffix selects the transcript. Bare-id and stale-title links remain valid,
  and titles never resolve an ambiguous id.

  `routeSegment` must not use the first segment of a built-in Control UI route
  or alias, and it must be unique across active session catalogs. Invalid,
  unsupported, reserved, or multiply owned descriptors are rejected; catalog
  sessions remain available through the generic
  `/chat/<agent>?catalog=...&host=...&thread=...` URL. The shared session URL
  contract owns the built-in reservation decision: its share-path builder
  returns `null` for reserved segments, and the Gateway omits reserved
  descriptors before publishing catalogs. Keep one plugin-owned descriptor
  constant and reuse it for registration, prefix lookup, and URL generation so
  those obligations cannot drift.

  CLI-backed catalogs that expose the same local-plus-paired-node shape can use
  `createSessionCatalogFamily(...)`. The family composer owns shared cursor
  validation, node payload validation, host projection, adopted-session
  projection, per-host publication, read routing, single-flight continuation
  per resolved agent and source, and terminal plan routing. Different agents
  do not share in-flight adoption results; adopted-source lookup keys remain
  host/thread pairs. The provider must supply its local store reads,
  identifiers and commands, error text, capability projection, continuation
  availability and persistence operations, upstream-activity check, and terminal
  executable/arguments. There are no default continuation, capability-mutation,
  or terminal authorities. Use `createSessionCatalogNodeHostBindings(...)` to
  build the matching list/read/terminal node commands and terminal-only invoke
  policy from those explicit provider inputs.

  The same entrypoint exports `sessionCatalogPaging`, which groups the bounded
  list/read parameter parsers, canonical base64url cursor codec, and bounded
  UTF-8 transcript pager. Providers pass their own identifier pattern and
  validation messages into `parseReadParams(...)` and `parseListParams(...)`.

  `resolveCreateSession({ agentId })` must return a config-derived model/runtime
  target before OpenClaw advertises model-chat creation. Native terminal readiness
  is independent of this target.
  Use
  [`api.runtime.agent.resolveSessionCatalogCreateTarget(...)`](/plugins/sdk-runtime#api-runtime-agent)
  to apply the host's runtime and model-allowlist policy instead of duplicating
  it.

  `startTerminalSession` advertises `capabilities.startTerminal: true` independently
  of model-chat creation. Return `canStartTerminal: true` on each eligible host
  from the ordinary catalog `list` callback, including empty hosts. Publish the
  same flag in progressive `onHost` frames and final results; explicitly return
  `false` when readiness changes. A failed transcript listing does not revoke
  an otherwise available CLI. Node hosts require their exact connected, invocable
  fresh-start command; start-only nodes must not invoke a missing list command.
  Preserve local source IDs and process-home isolation. The shipped
  `createSession.startTerminal` field remains model-chat metadata; new terminal
  callers use the independent capability and raw catalog hosts.

  `startTerminalSession({ agentId, cwd, initialMessage?, nodeId?, hostId? })` creates a
  fresh CLI terminal plan. Return either a local plan (`kind: "local"`, `argv`,
  and the exact `cwd`, plus optional `env`, `pathEnv`, and `title`) or a paired-node
  plan (`kind: "node"`, `nodeId`, `command`, `paramsJSON`, and the exact `cwd`).
  The `sessions.catalog.startTerminal` RPC requires `operator.admin` plus
  `gateway.cliAgents.enabled` and `gateway.terminal.enabled`. The caller
  provisions `cwd`; the Gateway requires an existing absolute local directory,
  rejects a changed plan cwd or host, and applies the normal agent-sandbox,
  node-pairing, deadline, and connection-ownership checks before opening the
  PTY. `hostId` carries the selected local source; `nodeId` identifies a node.
  Initial prompts are bounded to 16,384 characters and cwd to 4,096 characters
  (4,096 UTF-8 bytes on nodes).
  Fresh node commands use `decodeNodePtyStartParams` from `node-host` and
  `runNodePtyCommand({ ..., requiredCwd: true }, io)` to require an existing absolute
  node directory, including a recheck immediately before spawning. Resume retains
  its existing cwd fallback contract. Node payloads must not accept executable,
  argv, environment, credentials, or a Gateway agent as native account selection.

  Paired-node plans that run an interactive CLI directly can declare
  `uploadPathStyle: "native"` when it accepts double-quoted POSIX paths and
  simple double-quoted Windows drive or UNC paths as file references. Native
  Windows formatting preserves apostrophes and backslashes, and rejects double
  quotes and control characters. Declare the same contract through
  `terminal.uploadPathStyle` in `createSessionCatalogFamily(...)`. Leave the field
  absent for shells or other input syntaxes. The Gateway includes it in
  `terminal.upload` results only for clients advertising
  `terminal-upload-path-style`. Without an upload style, clients use the terminal's
  shell quoting rules.

  The terminal manager retains the native title and actual connection/agent owner
  across attach and reconnect. Clients advertise `terminal-session-metadata` to
  receive attach title/owner and list titles; older closed response shapes stay
  unchanged.

- `kind` is deprecated: declare an exclusive slot (`"memory"` or
  `"context-engine"`) in the `openclaw.plugin.json` manifest `kind` field
  instead. Runtime-entry `kind` remains only as a compatibility fallback for
  older plugins.
- `configSchema` can be a function for lazy evaluation. OpenClaw resolves and
  memoizes the schema on first access, so expensive schema builders only run
  once.
- A `nodeHostCommands` descriptor can define `isAvailable({ config, env })`.
  Returning `false` omits that command and its capability from the headless
  node's Gateway declaration. OpenClaw evaluates it against the node-local
  startup config; command handlers should still validate availability when
  invoked.

Session Share keeps the legacy list/read contracts unchanged. Optional node
catalog commands are `openclaw.sessions.catalog.list.v1` and
`openclaw.sessions.catalog.read.v1`, explicitly allowed on the receiver and
advertised/approved on the source. Node list accepts `profileRelation` and
`includeOriginalPath`; read accepts `profileRelation`. The only source target is
`{ type: "github-account", id: "123" }`, with relationship `owned` or `involving`.
The outbound Gateway pair is `session-share.catalog.list/read`, advertised in
`features.methods`. Its list accepts `profileRelation`, but never `includeOriginalPath`;
Gateway sources cannot supply original links. Receivers use the advertised catalog
pair for every list/read, and the legacy pair only when the catalog pair is absent.
These selectors narrow publication, not reader authority.
See [Session Share](/plugins/session-share) for numbered setup and disclosure.

## Supervisor guidance contracts

`openclaw/plugin-sdk/plugin-entry` exports `SupervisorAction`,
`SupervisorGuidanceV1`, `SupervisorDisplayGuidance`, and `parseSupervisorGuidance`
for deployment plugins. Put a static `SupervisorGuidanceV1` object directly in the
manifest's `supervisorGuidance` field; no operator guidance configuration or runtime
registration callback is required. OpenClaw uses guidance only when exactly one
enabled plugin provides a valid object. Runtime imports of these SDK exports
require a host that provides them; declare the corresponding
[plugin API compatibility floor](/plugins/manifest/package-json).
See [Supervisor guidance](/plugins/manifest/surfaces#supervisor-guidance)
for the manifest format, validation limits, fallback behavior, and lifecycle policy.
