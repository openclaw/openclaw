---
summary: "Operator helper methods, exec approvals, and agent delivery fallback"
read_when:
  - Building an operator surface on top of the Gateway
  - Resolving exec approvals from a client
  - Requesting outbound delivery from an agent run
title: "Gateway protocol operator methods"
sidebarTitle: "Operator methods"
doc-schema-version: 1
---

Methods an operator client calls on behalf of a person: helper reads, exec approval resolution, and delivery behavior for agent runs.

## Operator helper methods

- `commands.list` (`operator.read`) fetches the runtime command inventory for
  an agent.
  - `agentId` is optional; omit it to read the default agent workspace.
  - `projectId` is optional and only valid without `sessionKey`. It previews
    the skills of a registered project selected before a session exists. The
    Gateway reads that project's `skills/` and `.agents/skills/` only when the
    client could create a session there for the agent, including sandbox
    containment; otherwise the agent catalog is returned unchanged.
  - `scope` controls which surface the primary `name` targets: `text` returns
    the primary text command token without the leading `/`; `native` and the
    default `both` path return provider-aware native names when available.
  - `textAliases` carries exact slash aliases such as `/model` and `/m`.
  - `nativeName` carries the provider-aware native command name when one
    exists.
  - `provider` is optional and only affects native naming plus native plugin
    command availability.
  - `includeArgs=false` omits serialized argument metadata from the response.
- `tools.catalog` (`operator.read`) fetches the runtime tool catalog for an
  agent. The response includes grouped tools and provenance metadata:
  - `source`: `core` or `plugin`
  - `pluginId`: plugin owner when `source="plugin"`
  - `optional`: whether a plugin tool is optional

  A tool provided by a plugin can stay in a built-in section, such as Memory. Its `pluginId` identifies the plugin that provides it; the section does not determine ownership.

  Plugin discovery yields between registrations so other Gateway requests can
  progress while the catalog loads. An individual synchronous plugin callback
  still blocks for its own duration.

- `tools.effective` (`operator.read`) fetches a prospective tool preview for a
  session.
  - `sessionKey` is required.
  - The gateway derives trusted runtime context from the session server-side
    instead of accepting caller-supplied auth or delivery context.
  - The response is a session-scoped server-derived projection from saved
    settings, including core, plugin, channel, and already-discovered MCP
    server tools. It is not the exact tool inventory of an active run: run
    authority, credentials, discovery, and final run policy can change which
    tools are offered. Absence from this preview does not establish that a tool
    is disabled, and inclusion does not guarantee execution access.
    See [Codex pre-turn verification](/plugins/codex-harness/commands#verify-tool-access-before-a-codex-turn)
    for supported checks and their limits.
  - The projection can use cached inventory while refreshing it. Unsaved UI
    edits are not inputs, and saved or runtime changes may not appear immediately.
  - Managed sessions using an OpenClaw tool runtime can include the GitHub
    identity and publication tools when saved tool policy permits, without
    waiting for credential discovery. ACP and unsupported runtimes do not
    acquire them. GitHub action descriptions mark
    sandbox-dependent actions as conditional: the preview does not prepare a
    workspace, inspect credentials, or grant publication or merge authority.
    Codex-specific exclusions apply when Codex is the selected runtime; switching
    runtimes selects the matching GitHub preview instead of reusing the other one.
    Older Codex plugins without preview metadata omit these two rows with an
    update notice; other tools remain visible and execution access is unchanged.
  - A saved `toolOverrides.webSearch=false` excludes core `web_search`. Changing
    this override selects the matching preview instead of reusing the other
    state's cached inventory.
  - Saved sandbox policy filters both core tools and warm MCP catalogs. A session
    that requires a sandbox keeps that policy even when local sandbox mode is
    off. A matching active remote-exec placement also applies sandbox policy.
    Previewing tools does not provision a sandbox or grant execution authority.
  - `tools.effective` is read-only for MCP: it may project a warm session MCP
    catalog through the final tool policy, but does not create MCP runtimes,
    connect transports, or issue `tools/list`. If no matching warm catalog
    exists, the response may include a notice such as `mcp-not-yet-connected`,
    `mcp-not-yet-listed`, or `mcp-stale-catalog`.
  - Effective tool entries use `source="core"`, `source="plugin"`,
    `source="channel"`, or `source="mcp"`.
- `tools.invoke` (`operator.write`) invokes one available tool through the
  same gateway policy path as `/tools/invoke`.
  - `name` is required. `args`, `sessionKey`, `agentId`, `confirm`, and
    `idempotencyKey` are optional.
  - If both `sessionKey` and `agentId` are present, the resolved session agent
    must match `agentId`.
  - Owner-only core wrappers such as `cron`, `gateway`, and `nodes` require
    owner/admin identity (`operator.admin`) even though `tools.invoke` itself
    is `operator.write`.
  - Configured MCP tools are invocable by their `<server>__<tool>` name on a
    private per-call MCP runtime, with `source="mcp"` in the response; see
    [Configured MCP tools](/gateway/tools-invoke-http-api#configured-mcp-tools).
  - The response is an SDK-facing envelope with `ok`, `toolName`, optional
    `output`, and typed `error` fields. Approval or policy refusals return
    `ok:false` in the payload rather than bypassing the gateway tool policy
    pipeline.
- `skills.status` (`operator.read`) fetches the visible skill inventory for an
  agent.
  - An agent-prefixed `sessionKey` selects that agent's workspace. If you also
    pass `agentId`, it must match. Omit both to read the ambient agent's workspace.
  - The response includes eligibility, missing requirements, config checks,
    and sanitized install options without exposing raw secret values.
- `skills.files.get({ agentId?, path })` (`operator.read`) reads the current
  `SKILL.md` of an installed skill. `path` is absolute, home-relative, or relative
  to the selected agent's workspace; it must match a discovered skill. The
  response contains `path`, `name`, and full UTF-8 `content`. Reads stay inside
  that skill's directory and use the configured skill-file byte limit. Unknown
  agents, unavailable files, paths outside the installed inventory, and oversized
  files return `INVALID_REQUEST`. The method does not read arbitrary host files.
- `skills.categories`, `skills.search`, and `skills.detail` (`operator.read`) return ClawHub
  discovery metadata. `skills.detail({ slug, version? })` accepts the publisher-qualified
  `installRef` from search and reads that release's card and scan summary. See
  [Skill registry details](/gateway/protocol/operator-methods#skill-registry-details).
- `skills.upload.begin`, `skills.upload.chunk`, and `skills.upload.commit`
  (`operator.admin`) stage a private skill archive before installing it. This
  is a separate admin upload path for trusted clients, not the normal ClawHub
  skill install flow, and is disabled by default unless
  `skills.install.allowUploadedArchives` is enabled.
  - `skills.upload.begin({ kind: "skill-archive", slug, sizeBytes, sha256?, force?, idempotencyKey? })`
    creates an upload bound to that slug and force value.
  - `skills.upload.chunk({ uploadId, offset, dataBase64 })` appends bytes at
    the exact decoded offset.
  - `skills.upload.commit({ uploadId, sha256? })` verifies the final size and
    SHA-256. Commit only finalizes the upload; it does not install the skill.
  - Uploaded skill archives are zip archives containing a `SKILL.md` root. The
    archive's internal directory name never selects the install target.
- `skills.install` (`operator.admin`) has three modes:
  - ClawHub mode: `{ source: "clawhub", slug, version?, force? }` installs a
    skill folder into the default agent workspace `skills/` directory.
  - Upload mode: `{ source: "upload", uploadId, slug, force?, sha256?, timeoutMs? }`
    installs a committed upload into the default agent workspace
    `skills/<slug>` directory. The slug and force value must match the
    original `skills.upload.begin` request. Rejected unless
    `skills.install.allowUploadedArchives` is enabled; the setting does not
    affect ClawHub installs.
  - Gateway installer mode: `{ name, installId, timeoutMs? }` runs a declared
    `metadata.openclaw.install` action on the gateway host. Older clients may
    still send `dangerouslyForceUnsafeInstall`; this field is deprecated,
    accepted only for protocol compatibility, and ignored. Use
    `security.installPolicy` for operator-owned install decisions.
- `skills.update` (`operator.admin`) has two modes:
  - ClawHub mode updates one tracked slug or all tracked ClawHub installs in
    the default agent workspace. Updates that would replace a skill directory
    whose installed files no longer match the recorded install digests are
    refused; the per-skill failure in `details.results` carries
    `code: "force_required"`. Retry with the optional `force: true` parameter
    to replace such a skill anyway.
  - Config mode patches `skills.entries.<skillKey>` values such as `enabled`,
    `apiKey`, and `env`.

### `models.authStatus`

`models.authStatus` (`operator.read`) reports provider sign-in health for an
agent. Optional `agentId` selects the agent workspace; omit it for the default.
The optional `refresh` and `refreshUsage` flags control usage acquisition and
have different meanings. `refresh: true` forces a provider usage request even
when the cached usage is still valid. `refreshUsage: true` does not force one:
it returns cached usage unchanged while the cache is valid, and waits for the
requested usage instead of returning stale data when a refresh is due. Combine
both to force a fresh usage request and wait for its result.

When a provider has a refreshable profile, its status row can include
`oauthAccountActions`, projected from the loaded auth methods:

- `disconnect` is present when an auth method exposes a `revoke` hook; its
  optional `label` is the method's `disconnectLabel` (otherwise the object is
  empty and the client supplies its own wording).
- `manage` is present when an auth method exposes an HTTPS
  `accountManagementUrl`; it carries that `url` and an optional `label` from
  `accountManagementLabel`.

The two actions are chosen independently and may come from different auth
methods. If neither is available, `oauthAccountActions` is omitted entirely.
The hook-level meaning of these actions is described in
[Provider setup and auth](/plugins/manifest/setup-and-auth#providerauthchoices-reference)
and the control labels in [Settings](/web/control-ui/settings#models-and-accounts).

### `models.authLogout`

`models.authLogout` (`operator.admin`, control-plane write) removes saved
sign-ins. Parameters are `provider` (required), optional `profileIds`,
`credentialType: "api_key"`, `revoke: true`, and `agentId`. Omit `profileIds`
to remove every profile for the provider, or pass specific IDs; `credentialType:
"api_key"` narrows the default selection to API-key profiles that are not key
references. An unknown profile ID is rejected with `INVALID_REQUEST`.

`revoke: true` disconnects the account at the provider before deleting the
local profile. It requires exactly one `profileIds` element (otherwise
`INVALID_REQUEST: revoke requires exactly one profileId`) and an OAuth profile
with a loaded `revoke` hook; other sign-ins are told to use plain sign-out
instead. The provider hook gets a 30-second timeout. If it fails, the profile
is kept and the call returns `UNAVAILABLE` with the provider message plus "The
sign-in is still saved on this device." Only after the hook succeeds is the
local profile removed. Without `revoke`, the profile is removed from this
Gateway only and the provider grant stays valid.

These are the RPC equivalents of the **Sign out on this device** and
**Disconnect account** actions in [Settings](/web/control-ui/settings#models-and-accounts).

### `models.list` views

`models.list` accepts an optional `view` parameter
(`src/agents/model-catalog-visibility.ts`):

- Omitted or `"default"`: if `agents.defaults.modelPolicy.allow` is configured, the
  response is the allowed catalog, including dynamically discovered models
  for `provider/*` entries. Otherwise the response is the full gateway
  catalog.
- `"configured"`: a compact catalog that also retains configured defaults and
  fallbacks for current-model controls. These metadata rows are not necessarily
  permitted manual choices. Published rows matched by `provider/*` remain
  included. Without an allowlist, configured and authenticated rows remain visible.
- `"provider-config"`: source-authored `models.providers.*.models` inventory,
  independent of picker allowlists. Rows include public model capabilities and
  route-aware availability, but omit provider endpoints, auth material, and
  runtime request configuration.
- `"all"`: full gateway catalog, bypassing `agents.defaults.modelPolicy.allow`. Use for
  diagnostics/discovery UIs, not normal model pickers.

Outside the `"provider-config"` view, rows that the
[recommended models list](/concepts/recommended-models) names for their provider
carry `recommended: true`. Each provider's recommended rows come before its other
rows, in list order, after the session's selected model. Pickers may collapse the
remaining rows behind an "All models" control.

Clients that advertise `model-selection-policy` in connect `caps` receive
`manualSelectionAllowed` on every `models.list` row. The same fact appears in
their initial `models.snapshot`. Filter rows with `false` only when deriving
manual choices; keep the complete catalog for current-model capabilities and
readiness. Scoped configured reads also retain known metadata for the current
session model, without changing its selection or granting permission.

The fact is independent of `available` and does not authorize a session write.
The server checks the current policy again when a model is selected. Capless
connections retain the previous row shape. Generic client libraries do not opt
in: a proxy forwarding a capable connection must support its negotiated row
shape, or use a capless context for an older closed-schema consumer.

Ordinary requests read the published catalog while the owner acquires native
inventory in the background. If the owner is not
published yet, the request reports that the model catalog is not ready. A result
whose owner becomes stale during projection is rejected with `UNAVAILABLE`,
`retryable: true`, and `retryAfterMs: 0`. The Control UI shares one retry across
catalog consumers, retaining cancellation and any explicit request deadline.

- `preparedOnly: true` and the `"provider-config"` view do not request native
  inventory acquisition.
- `refresh: true` requests provider acquisition before reading the new published
  generation. Concurrent refreshes share the owner build. A failed acquisition
  retains compatible rows and reports its `providerOutcomes`; successful empty
  acquisition remains empty.
- `provider: "<id>"` filters the published result through the captured provider
  aliases. Unknown provider IDs return `INVALID_REQUEST` with the rejected ID.
  Omit the filter or run `openclaw models list --all` to list models and their
  provider IDs.
- Rows include `contextWindow` (the model's maximum) and the effective
  `contextTokens` budget when those values are known, so pickers can show the
  active budget without session metadata.
- Rows omit `available` when model readiness is unknown, in every view. Provider
  discovery success does not establish model readiness; `available: false`
  reports known unavailability.
- `includeDetails: true` also includes available input modalities and a `local`
  endpoint classification. It does not expose endpoint URLs, headers,
  credentials, costs or runtime request parameters.

An unchanged catalog renewal emits `chat.metadata.changed` with
`modelCatalogChanged: false` and `modelCatalogStatusChanged: true`. The Control UI
refreshes only cached receipts that still contain `pendingProviders`; settled
catalogs remain reusable. Inventory, availability, and account changes still
invalidate affected catalogs. Agent-specific metadata publications include
`agentId`, so other agents retain their catalog and auth receipts. Configuration,
plugin, and owner replacement changes still invalidate all agents. Discovery
settlements can accompany scoped changes as a separate pending-only notification.

The Control UI shares the initial `models.snapshot` with matching configured
catalog readers. If bootstrap does not deliver it within one second, readers
fall back to `models.list`. A late bootstrap snapshot can still settle a pending
read, but cannot overwrite a completed fallback result. This wait precedes
the ordinary per-RPC timeout; explicit refreshes and sub-second timeout budgets
bypass it. Cached catalogs, including pending discovery results,
remain reusable until a catalog or session-model change invalidates their scope
or a reported cooldown expires. A different session or account requires its own
projection; returning to a cached scope does not fetch it again.

For a conversation picker, pass `sessionKey` to read the session's saved
agent and saved account selection. A conflicting `agentId` is rejected. The
viewer's current account default does not replace a saved session's selection.
For a new draft, `authProfileId` previews a retained account owned by the
identified caller with `operator.read` access. It does not save an account
default. `sessionKey` and `authProfileId` are mutually exclusive.

Saved-session metadata and draft previews stay current across unrelated session
creations and writes. Before publishing, the Gateway rechecks the selected
session's identity and saved metadata, runtime configuration, and current
access authority. Recreating a row with identical session facts does not invalidate
the read. `chat.metadata` also tolerates title, activity, and ordinary preference
updates to the selected row when its metadata inputs and access facts remain
unchanged. Account, model, runtime, lifecycle, and access changes still invalidate
an in-flight metadata read.

Session and identified-account results include `accountSelection` display facts
with the models. Collaborators do not receive another person's private account
locator. The `provider-config` view remains shared authored inventory and omits
account selection. `refreshFailures` identifies failed discovery scopes with
`acquisition: "provider" | "native"` and an optional `provider` identifier. The
provider is omitted when the acquisition scope is unknown or outside the requested
catalog view. These diagnostics never include raw errors, endpoints, credentials,
or account/profile identifiers and do not replace authentication outcomes. Clients
should retain usable model choices and distinguish a partially available catalog
from an empty one; older responses may have `refreshFailed` without diagnostics.
`refreshFailed: true` reports a failed acquisition while
compatible rows remain usable; recovery clears it. A successful empty catalog
remains empty.

The Gateway advertises `session-scoped-model-catalog` for this contract.
Before the first prepared metadata publication, `chat.metadata` and passive
`models.list` reads return `UNAVAILABLE` with `retryable: true` and a starting
message. Retry after startup progresses. If command discovery in `chat.metadata`
overlaps a model credential change, the read can use the newly published owner
instead of returning retired data. Publication failures, retirement without a
replacement, and loss of access still return errors. Conversation startup still
omits unavailable optional metadata.
`chat.metadata` remains available to legacy clients. Clients that read models
directly can pass `includeModels: false` to skip the duplicate catalog, account
selection, and runtime-selection projection. Commands and swarm availability
remain available. Compact responses include an opaque `revision`; pass it as
`ifRevision` on a later compact read to receive `unchanged: true` instead of
another command list. The revision describes prepared command and swarm facts.
The bundled Control UI reads these agent-scoped facts without a session or
account selection and retains them across session activity. Session-scoped model
results and full session rows can carry `sessionModelRevision`, an opaque token
for the saved model, account, runtime, and lifecycle inputs. The UI keeps its
catalog when that token matches; missing tokens and explicit `catalogChanged`
notifications retain an authoritative read. Shared catalog, auth, config, and
connection changes invalidate independently. Harness-owned, model-locked sessions
omit this token because their native owner can replace a private model binding
independently of the saved row. Native clients that also support older Gateways retain the default
request shape. Opening a conversation picker
performs a passive read, without a model-cache timer or implicit provider refresh.
Metadata refresh publishes model-owner facts without preparing every agent's
commands and model projections. Requests prepare their agent's metadata on demand;
a slow agent does not delay other agents. Retained commands and projections are
bounded and do not retain completed requests' session documents. Account selection
is projected for the current session even when its model catalog is shared.
Provider renewal with unchanged inventory and auth metadata preserves cached metadata
without broadcasting `chat.metadata.changed`. Discovery progress alone does not
invalidate metadata; catalog changes and `refreshFailed` transitions still do.
Discovery progress retires shared RPC response bytes without rebuilding metadata
or sending another client broadcast.
Shared model or account replacement still gates these reads, and history
uses only already-prepared catalogs without starting or waiting for preparation.
The Models settings page uses `preparedOnly: true` for its initial load, then
requests `refresh: true` the first time a primary, utility, or fallback model
picker opens for the current core-data snapshot. Pending opens share that page's request; completed reopens read the
current published catalog without acquiring providers again. Explicit **Retry**
requests a new acquisition. Replacing core settings data, the page, agent, or
Gateway resets this request state. Core data reloads after configuration changes,
so the next picker open can discover models from newly configured providers.
Usable choices remain available when refresh fails.
This replaces the former five-minute automatic refresh policy; elapsed time alone
does not make a reopened Settings picker refresh. The Gateway shares concurrent
provider acquisition.

`preparedOnly: true` and `refresh: true` remain mutually exclusive.

The WebSocket dispatcher shares identical `cron.list`, `cron.status`, `sessions.list`,
`models.list`, and `chat.metadata` responses between eligible human connections.
Each request still checks its own current authority. Sharing keys separate user
and profile identity, scopes, client capabilities, and request parameters,
including agent, session, and account selection. Explicit model refreshes,
synthetic callers, and cron reads with restricted session visibility do not share.
Session, cron, and model metadata broadcasts retire the relevant responses before
clients can refetch. Config, access, and session-row revisions also fence reuse.
These methods currently use a one-second absolute ceiling; this bounds
personal model metadata changes that do not publish a broadcast. This adds no
client polling or provider refresh. Session catalogs and workboard reads do not use this response-sharing owner.

The running cron owner retains immutable job read views and aggregate status until
a committed revision, loaded store replacement, or scheduler mutation changes them.
Each list request still applies its current visibility filters. Delivery previews
keep their session and configuration dependencies; a cron revision alone does not
make them reusable. Passive cron readers retain their store refresh behavior.

The Gateway advertises these published-read and details controls as
`published-model-catalog`. Clients that require this contract must check the
capability before sending the new fields; an older Gateway requires an update
or restart, not a silent local fallback. The model CLI uses this contract for
`models list` and `models list --refresh`.

## Skill registry details

`skills.categories({})` reads `GET /api/v1/skills/-/categories` from the configured
ClawHub registry. It returns `{ categories: [{ slug, label, description?, icon? }] }` in registry order.
A registry without this endpoint (HTTP 404) returns an empty category list; other
registry failures are errors. Clients can check whether the Gateway advertises
`skills.categories` before offering category filters.

`skills.search({ query?, category?, cursor?, limit? })` returns
`{ results, nextCursor? }`. The optional `limit` is 1–100.

| Request                          | Registry read                                                        |
| -------------------------------- | -------------------------------------------------------------------- |
| No query or category             | Existing cross-source trending feed (`/api/v1/trending?kind=skills`) |
| Category only                    | Native skills listed by `/api/v1/skills?category=<slug>`             |
| Text, optionally with a category | `/api/v1/search?q=<text>` with the selected `category`, if any       |

Trending results can include `categories`, an array of registry category slugs.
Use `skills.categories` for their display labels. When a row has no membership
metadata, keep it in the ranked feed without assigning it a category.

Pass the returned opaque `nextCursor` back as `cursor` with the same browse filter
for the next page. No cursor means there is no next page. Text search is not
paginated. A failed or unavailable category filter never retries as unfiltered
discovery.

Use the exact `installRef` from `skills.search` when requesting details. For example:

```json
{ "slug": "@example-publisher/example-skill", "version": "1.2.0" }
```

Omitting `version` selects the latest published release. The response retains
`skill`, `latestVersion`, `metadata`, and `owner`, and adds `registry`, `source`,
`installRef`, and `selectedRelease`. `latestVersion` and `metadata` always describe
the listing's latest release; `selectedRelease`, `card`, and `security` describe
the requested release. Publisher and release mismatches never substitute another
skill or version.

`card` contains full card text when its `status` is `available`. Otherwise it has
`status: "unavailable"` and a `reason`. `security` reports `scanStatus`,
`hasWarnings`, `hasScanResult`, and any scan time, summary, or VirusTotal URL.
Missing scans are explicitly unavailable. Optional release or card failures leave
basic listing metadata readable and appear in the affected section or `warnings`.

`requirements` reports the latest release's registry setup keys, operating
systems, and systems when available. Its `scope: "registry-setup"` and `note`
explain that setup keys combine environment and configuration requirements and do
not include binary requirements. Structured requirements for older releases are
unavailable because ClawHub only publishes these facts for latest. These are
registry declarations, not checks of a local agent's eligibility; use
`skills.status` for local requirements and configuration checks.

`downloadability` is independent of card availability, listing visibility, and
scan results. Missing or removed releases are `unavailable`; other skill releases
are `unknown` because ClawHub does not publish an exact-release artifact
availability assertion. Both states include a reason. Installation still performs
its own resolution, integrity, and policy checks.

External `skills-sh:` references remain install-only. `skills.detail` rejects
them rather than returning a native registry skill with the same slug.

## Exec approvals

- When an exec request needs approval, the gateway broadcasts
  `exec.approval.requested`.
- Operator clients resolve by calling `exec.approval.resolve` (requires
  `operator.approvals`).
- For `host=node`, `exec.approval.request` must include `systemRunPlan`
  (prepared `argv`/`cwd`/`rawCommand`/session metadata). Requests missing
  `systemRunPlan` are rejected.
- After approval, forwarded `node.invoke system.run` calls reuse that
  stored `systemRunPlan` as the authoritative command/cwd/session context.
- If a caller mutates `command`, `rawCommand`, `cwd`, `agentId`, or
  `sessionKey` between prepare and the final approved `system.run` forward,
  the gateway rejects the run instead of trusting the mutated payload.

## Agent delivery fallback

- `agent` requests can include `deliver=true` to request outbound delivery.
- `bestEffortDeliver=false` (the default) keeps strict behavior: unresolved or
  internal-only delivery targets return `INVALID_REQUEST`.
- `bestEffortDeliver=true` allows fallback to session-only execution when no
  external deliverable route can be resolved (for example internal/webchat
  sessions or ambiguous multi-channel configs).
- Final `agent` results may include `result.deliveryStatus` when delivery was
  requested, using the same `sent`, `suppressed`, `partial_failed`, and
  `failed` statuses documented for
  [`openclaw agent --json --deliver`](/cli/agent#json-delivery-status).
