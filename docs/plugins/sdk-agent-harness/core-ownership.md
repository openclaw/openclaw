---
summary: "What OpenClaw core prepares and owns before a harness runs an attempt, and the contracts a harness can declare to take some of it back"
read_when:
  - You need to know which attempt inputs core prepares for a harness
  - You are declaring native tool-policy, auth bootstrap, or session ownership
  - You are reading the prepared request-transport facts in `supports(ctx)`
title: "Agent harness core ownership"
sidebarTitle: "Core ownership"
---

What OpenClaw prepares before it calls `runAttempt`, and the narrow contracts a harness declares to own tool policy, auth bootstrap, a bound native session, or its own request transport. Part of the [Agent harness plugins](/plugins/sdk-agent-harness) reference.

## What core still owns

For ordinary concrete-model turns, OpenClaw prepares these inputs before
calling `runAttempt`:

- provider and model, including discovery and concrete request parameters
- runtime auth state, unless the harness declares that it owns auth bootstrap
- thinking level and context budget
- the OpenClaw transcript/session file
- workspace, sandbox, and tool policy
- channel reply callbacks and streaming callbacks
- model fallback and live model switching policy

A harness runs a prepared attempt; it does not pick providers, replace channel
delivery, or silently switch models. Locking a concrete model chat does not skip
model discovery, auth preparation, or Responses parameters. An explicit
`pluginOwnerId` owns session control; a later producing `agentHarnessId` is an
observation, not a native ownership claim. Bound native sessions use the separate
ownership contract below.

Await `params.hostCapabilities.createToolSurfaceAsync(options)` to construct
OpenClaw tools with fresh exec policy for each construction. Ordinary exec-approval
read errors use conservative deny defaults. Migration errors or loss of the
admitted host authority reject construction. The host captures
publication availability for the admitted attempt and
applies it when building the surface; harnesses do not need to forward that fact,
and plugin-supplied options cannot replace it. Tool profiles still filter the
catalog, and each executable remains bound to the host's live authority.

`params.hostCapabilities.openToolLoopback(options)` serves the turn's OpenClaw
tools to an MCP-capable native agent. `toolNames` lists the names the agent can
call on that server. With [Tool Search](/tools/tool-search) on, these are the
Tool Search controls plus tools that stay direct, and the optional
`targetToolNames` lists the authorized tools the controls reach. Check tool
restrictions and tool availability, such as whether `message` exists, against
`targetToolNames` when present. Match native permission titles against
`toolNames`.

Core also passes optional `params.preparedWebSearchPolicy` to attempts and V2
side questions with `allowed`, `persistentAllowed`, the `modelRef` provider/model
tuple, and `requesterFacts` containing the session-policy and lineage reads
consumed during capability preparation. Harnesses can consume this data without
reading session policy synchronously. Apply turn-specific tool restrictions separately; this snapshot
does not grant execution authority or replace live native-action checks. Existing
harnesses may ignore the field.

When an attempt uses an independent `sandboxSessionKey`, prepared search policy
uses that session's agent owner. Use `sandboxAgentId` when an unscoped key belongs
to a different policy owner; the execution agent continues to own the attempt's
credentials and transcript.

For native-owned models, core uses the prepared native model reference. Codex
rejects a changed tuple or requester facts before applying the prepared search
policy; retrying the turn prepares current policy. Native admission retains the
captured requester checks through the physical native write, including session-ID
selection and absence. The existing `captureSessionEntryCurrentCheckAsync` helper
accepts an optional `sessionId` selector in place of `sessionKey`; when both are
supplied, the ID selects the row. Existing key-only callers are unchanged.
Both bindings are optional in the SDK shape to preserve existing callers.
Pending native supervision without a selected model receives a prepared denial.
Codex enables hosted search only from prepared policy; missing data disables
hosted search rather than resolving requester policy after native source capture.
Side-question builders must forward the prepared policy unchanged, including its
model reference and requester facts.

### Prepared local execution environment

`hostCapabilities.preparedEnvironment()` returns captured identity and execution facts for the admitted attempt. Its optional `localGitConfigParameters` is an append fragment, not a replacement for `GIT_CONFIG_PARAMETERS`. Apply it only to local child processes owned by the harness. Preserve unrelated inherited or explicitly configured Git parameters and the runtime's environment filters; an explicit native value, including an empty string, replaces its inherited base before the host fragment is appended. Keep inherited credentials in the child environment rather than copying them into tool request overrides or persisted native thread configuration. Remote, sandbox, and externally started peers retain their existing environment owners.

### Current input files for local execution

A harness that has confirmed unsandboxed execution on the Gateway host may call
`hostCapabilities.prepareInputAttachments({ placement: "local-host", maxChars, assertCurrent, signal })`.
The host returns an execution-only note with verified readable document paths,
using the admitted input and its captured media and tool policy. It retains the
originals even when native image projection clears the ordinary media field.
For steering, pass the current `turn: { media, userTurnTranscriptRecorder }`.
Path metadata must fit the supplied native input budget. When the complete note
cannot fit, the host omits it and preserves the original request and inline
attachment context.
Append the note to the current native input without rewriting OpenClaw's
original prompt, transcript, or media references. This separation does not imply
that a harness discards its native input after the turn: Codex retains it in its
native conversation history. Prepared paths do not replace the existing
execution and tool-policy admission for later turns.

This optional addition preserves the shipped V2 host capability contract: older
hosts omit it, so plugins retain ordinary inline attachment context when absent.
It is not a fallback for remote transports, remote workspace roots, registered
workspace adapters, sandboxes, or workspace-only/no-read policies. A harness must
confirm placement from its effective connection, not infer it from the absence
of a workspace adapter. The supplied current-turn guard and the captured host
authority are checked across awaited preparation and before returning paths.

### Workspace files on the harness host

A trusted host plugin can bind the existing `agents.files.list/get/set` methods
and the `agents.update` identity form
to a provisioned remote workspace using `AgentWorkspaceAccess`, exported from
`openclaw/plugin-sdk/agent-workspace-runtime`. It supplies the `stat`, `readFile`,
and `writeFile` methods of an existing `SandboxFsBridge`; no new file daemon is
required.

| Host lifecycle      | Action                                                                                    |
| ------------------- | ----------------------------------------------------------------------------------------- |
| Plugin registration | Call `declareAgentWorkspaceAccess(workspaceDir)` before file requests can arrive.         |
| Service start       | Call `registerAgentWorkspaceAccess(workspaceDir, { bridge })` after host access is ready. |
| Service stop        | Call the returned release function. Requests fail instead of using a stale local copy.    |

The binding lasts across harness turns. The host provisions the workspace and
selects and authenticates the remote target; Gateway does not seed a second
workspace. Gateway keeps its existing document allowlist and authorization.
Unconfigured workspaces keep local access. `expectedHash` retains the existing
best-effort conflict check: native shell writers do not participate in the
Gateway save queue, and a transport failure can leave the write outcome unknown.

Bootstrap loading requires the bridge's `readFileWithSource` operation. It
returns bytes and the resolved filesystem path pinned by that read, so the existing
session filters can recognize aliases of protected root Memory files. A separate
path lookup is not sufficient. Configured extra-file globs also require
`readDirectory`. Missing capabilities fail explicitly. Post-compaction context
also reads `AGENTS.md` through the binding; an unavailable host never selects a
stale local copy.

For automatic Memory context, the same read also returns `workspaceRelativePath`
for files within the workspace mount. Memory Core classifies that source using
its existing rules and Gateway provenance records, without checking Gateway-local
files. Other Memory plugins must declare `supportsWorkspaceMemoryReadSources`
and consume the classifier's `readSources` input; otherwise automatic remote
Memory context is excluded. Missing source metadata cannot select a local copy.

Pass the same `{ version: 1, id }` to `declareAgentWorkspaceAccess` and as
`memoryResource` when registering a remote workspace.
The ID is an opaque, provider-qualified identity for the actual remote root. It
must survive reconnects and Gateway restarts, and must change when the binding
selects a different resource. File Transfer uses the paired node ID and normalized
remote root. Older adapters may omit it; their compatibility identity follows
the configured Gateway workspace path and cannot distinguish later remote-root
rebindings. Memory provenance remains Gateway-owned. A legacy workspace's
provenance is frozen on first use, before local mutation can replace it, including
when no remote resource is bound yet. Each canonical resource
inherits that snapshot; later rebindings cannot import newer host-only records.
Writes and deletions are then tracked independently of Gateway-local files.
The owner retains a recovery cutoff for each tracked host-file deletion and
orders provenance observations independently of caller timestamps. Shared
resources cannot restore observations older than that cutoff, including after
restart. New observations remain eligible, and a separate remote copy retains
its own history.

The provenance owner retains admitted resource IDs in its bounded SQLite state.
`listAgentWorkspaceMemoryResourceIds()` returns current and retained IDs without
admitting new resources, including resources no workspace currently selects. The
registered file capabilities admit an explicit resource before access; providers
can await `admitAgentWorkspaceMemoryResource(id)` during startup. Providers
may use their own ID format to recognize formerly selected resources after a
Gateway restart. These IDs grant no file, node, or workspace-read access. An
inventory-capacity failure stops a new resource's mutation before file effects.

Providers that copy Gateway workspace files into an admitted canonical resource
use `withAgentWorkspaceMemoryCopy({ version: 1, copies, publish })`. Each copy
names the source workspace and relative path, the exact staged bytes, the
destination resource ID and relative path, and a reader for the actual destination.
The provenance owner orders writes and copies to the same memory resource,
reserves any existing source quarantine before `publish`, and settles the
destination's actual bytes afterward, including a partial upload. A destination
observed to be absent retires its stale record before recreation.
The capability does not grant file access or create trusted provenance for an
unrecorded source. OpenShell uses it for initial workspace seeding.

When the resource is physically shared with the Gateway, include an absolute
`hostRoot` in that same descriptor. The provider owns this assertion: it must
identify the physical host directory serving the resource, not a local copy or
a path that merely has the same spelling. Gateway canonicalizes and retains the
mapping across Gateway restarts and while the binding is disconnected, so ordinary local writes update both
ledgers. Omission preserves an existing mapping for that resource; explicit
`hostRoot: null` retires it. A new physical root supersedes the old one, and
simultaneously active bindings cannot claim conflicting roots for the same ID.
A replacement declared before another binding registers becomes the mapping
inherited by that later binding when it omits `hostRoot`.
The resource record retains its physical mapping and legacy-source identities
even while no workspace selects it; a later rebind cannot miss intervening host writes.
The retained mapping supplies provenance identity only; it does not restore a
provider access grant. An omitted mapping never triggers filesystem-identity guesses.

A sandbox that can mutate that canonical resource implements
`SandboxFsBridge.resolveMemoryResource`. It returns the same version and ID plus
the canonical workspace-relative path. The remote-shell bridge delegates this to
its runtime's `resolveMemoryResource(remotePath, signal)` callback after resolving
the actual remote path. Use `normalizeMemoryArtifactRelativePath` from
`agent-workspace-runtime` to reject unrelated paths before any identity probe.
A bridge that reads a local mirror implements `readMemoryResource` to read the
identified canonical destination through its authorized transport. Other bridges
use their ordinary `readFile`. A bridge with a workspace-operation lease supplies
`withMemoryMutation` so the observer acquires that lease before its memory-file
publication queue. Nested bridge calls reuse the live workspace admission.
Disposable sandbox copies omit the identity callback. OpenShell
verifies the configured canonical workspace against the node identity inside the
selected sandbox before returning the File Transfer resource ID. Equal paths on
different transports do not establish that they are the same resource.
The observer resolves an identified resource against all registered workspaces,
including a destination owned by another agent. It reads and settles mutations through that sandbox's own
authorized transport, so a disconnected workspace-reading transport does not
block a reachable sandbox. OpenShell resolves current and retained File Transfer roots
in the selected sandbox and rejects aliases; configure the resolved roots required
by File Transfer. If a memory path belongs to multiple canonical roots on that
node, the mutation fails before changing the file. This keeps both providers'
durable resource IDs consistent.

Async Skill preparation can use the binding's optional `loadSkills` callback.
It reads workspace-owned Skill roots on the Harness, while bundled and
Gateway-installed plugin roots stay on Gateway. The callback returns native
discovery facts and Harness platform/binary availability; Gateway still applies
configuration and filters. Local workspaces and document-only bindings without
`loadSkills` retain local discovery, including after the document service stops.
Once a binding provides `loadSkills`, unavailable remote Skill access fails explicitly.

This binding provides remote document and bootstrap access. It does not enable
a remote OpenClaw worker or move its agent loop. Memory search and maintenance,
skills, attachments, and host provisioning require separate integration and
verification before removing workspace synchronization.

### Input attachments for a remote workspace

A trusted Gateway plugin can supply `prepareTurnAttachments` on its existing
`AgentWorkspaceAccess` binding. Core calls `prepareAgentWorkspaceAttachments`
from `openclaw/plugin-sdk/agent-workspace-runtime` to resolve admitted input files
and invoke this capability before a harness attempt or Codex steering.
It appends the returned Harness-path note only to execution input. Original media
references and transcript text stay on Gateway for image hydration and replay.

`createWorkspaceAttachmentPreparer` implements this callback over an existing
filesystem bridge with `createFileExclusive`. It reads only Gateway's media
store, transfers input files without replacing existing Harness copies, and
preserves the existing 50 MiB staging allowance and higher configured limits.
The host supplies `createBridge(assertCurrent, signal)` over its own backend;
check that authority and signal before each transport command.

A file whose size is already over the staging allowance before any transfer
starts is not transferred. The execution note then carries a
`[media unavailable: ...]` line naming the file, its size, the limit and
`agents.defaults.mediaMaxMb` instead of a Harness path, and the turn runs.
Any other failed enabled transfer (I/O, bridge or partial write) prevents
dispatch. Harnesses that require prepared
files pass `requirePreparation: true` to `prepareAgentWorkspaceAttachments`.
This resolves stored attachment facts, including deferred transcript input,
and requires a nonblank execution-path note for each file with a path or URL.
Preparation runs one file at a time under the same workspace binding and total
timeout. If any file cannot be prepared, including a file over the staging
allowance, dispatch fails even when other files were prepared successfully.
Text-only input still needs no attachment provider.

When `requirePreparation` is omitted, bindings without the optional callback
keep their existing input handling, including inline images; they do not gain
automatic file transfer. Unconfigured local workspaces are unchanged. This
interface does not provision a backend or acquire credentials. Each host
adapter supplies its own authorized bridge.

### Host-only execution

A harness that launches an unsandboxed local application declares
`executionEnvironment: "host-only"`. Core rejects sandbox-required, sandboxed,
workspace-only, and unsupported session-permission contexts before native
preparation and invocation. The harness does not implement a second sandbox
policy or silently reinterpret a working directory as confinement.

The Control UI may offer an administrator an explicit per-chat recovery action
for optional sandboxing. The Gateway owns that mutation and revalidates the
original session and permission state; the capability declaration never grants
permission to remove a required sandbox or other configured restrictions.

### Native tool-policy enforcement

Set `conversationToolPolicySupport: "exact"` only when `runAttempt` enforces every
explicit OpenClaw tool-policy layer across native and built-in tools, OpenClaw
tools, requester, configured and plugin bundle MCP servers, apps, delegation, and resumed
threads. Core passes `params.pluginHarnessToolPolicyRestricted` as the prepared
decision that the native surface must be isolated.

If the native surface exposes several capabilities together, declare their
standard OpenClaw tool names in `conversationToolPolicyNativeTools`. Core checks
every requirement against the effective tool profile and provider profile,
including agent overrides and `alsoAllow`. A missing capability sets the same
restriction flag. For example, Codex declares its shell and filesystem tools, so
`messaging` and `minimal` profiles disable native code mode while `coding` and
`full` keep it available. This declaration does not relax explicit allowlists,
denylists, sandbox policy, or runtime caps. Omitting it preserves existing
profile handling for harnesses that enforce native availability independently.

Harnesses with an independently managed native surface can also declare
`conversationToolPolicySafeDenyTools` using standard OpenClaw tool names. Core
preserves the native surface only when every expanded deny is a known core tool
or a plugin tool declared in current manifest metadata, and is also in that
audited safe list. Core passes the matching names in
`params.pluginHarnessToolPolicySafeDeniedTools`. The harness must disable any
native equivalents for those names. Finite allowlists, undeclared or unknown
tool names, wildcards, and groups containing any undeclared name remain
native-surface restrictions. Omit the list to retain the conservative behavior
where every explicit restriction isolates the native surface. Because omissions
retain restrictions, new tools cannot silently relax the policy boundary.

Omit the declaration when any native capability can bypass those layers.
OpenClaw then visibly rejects explicitly restricted turns before invoking the
harness. The operator can switch the session to the embedded runtime or upgrade
the harness. Channel `/btw` side questions with a restrictive direct policy are
rejected by core and are not covered by this declaration. Other `/btw` forks
run only the read-only tools the chat's policy allows.

A harness that resolves hosted `web_search` availability itself should await
`resolveWebSearchToolPolicyAsync(...)` from `openclaw/plugin-sdk/agent-harness`.
It prepares the stored session facts that policy reads, so the result does not
depend on the Gateway's session projection, which can lag during startup and
restart recovery. The synchronous `resolveWebSearchToolPolicy` reads only
already-prepared facts and can throw `Session capability metadata requires
worker preparation`.

For a known, actionable refusal, `AgentHarnessPreflightError` accepts an optional
`userMessage`. Core renders this owner-authored public copy across chat surfaces
without a verbose setting or generic retry/reset advice. Keep technical context
in the error's `message` and `cause`; omit `userMessage` for diagnostic failures.

For a terminal refusal whose public copy should also be the durable failure title,
set `summaryAsTitle: true` together with `userMessage`. This explicit opt-in
preserves the supplied guidance instead of applying typed provider recovery copy.
Include a safe next step. Ordinary preflight errors retain their existing reply
shape and recovery handling when the option is omitted.

### Harness-owned auth bootstrap

By default, core resolves provider credentials before calling a harness. A
trusted harness that can authenticate through its own native runtime may set
`authBootstrap: "harness"` on its static `AgentHarness` registration. Core can
then delegate credential bootstrap instead of rejecting a route merely because
generic provider credentials are absent. Prepared route and explicit profile
requirements still apply.

Core still forwards a compatible, explicitly selected or ordered OpenClaw auth
profile and its scoped store when one exists. The harness must resolve that
profile or its native credentials before issuing model requests, keep secrets
scoped to the attempt, and surface actionable authentication failures. Do not
set this capability on a harness that only sometimes owns authentication.
This static bootstrap capability is distinct from ownership of an already-bound
native session's model and connection.

### Native setup verification

For profileless Models activation, a harness with `authBootstrap: "harness"`
can implement `verifySetup(ctx): Promise<void>`. The context provides `config`,
`provider`, `modelId`, `workspaceDir`, `signal`, and `assertCurrent()`.
Import its type from `openclaw/plugin-sdk/agent-harness`.

Confirm live access to the selected model without a turn; cached or bundled
catalogs are insufficient. Recheck `assertCurrent()` before native I/O and
after awaits, and close connections in `finally`. Core rechecks the hook and
plugin artifacts before commit. Credential-backed routes and harnesses without
the hook retain the normal inference probe.

### Bound native session ownership

The optional `resolveSessionRuntimeOwnership({ config, agentId, sessionId,
sessionKey, storePath, readPreviousSessionId, assertCurrent })` callback reports
private binding ownership. Core calls it only on the exact pinned harness after
validating the durable session identity. `sessionId` and `assertCurrent` are
required; the remaining parameters are optional. Return synchronously:

- `{ model: "native", auth: "native" }` when the binding owns both model selection
  and authentication through its native connection.
- `{ model: "native", auth: "host" }` when it owns model selection but still needs
  host auth preparation.
- `undefined` when no matching native-model binding exists. For a validated
  native harness pin, an implemented callback returning `undefined` is an
  unavailable-owner error: fail visibly, without ordinary discovery or a fresh
  native thread. Reattach the original native session before retrying.

Omitting the callback preserves normal concrete model/auth preparation for
third-party harnesses. Concrete plugin-owned chats never query it; a runtime
request or model lock alone cannot establish native ownership. Paired-node
Codex sessions use their owning node handler; a missing local binding must not
turn a misrouted continuation into a local run.

Include `modelRef: { provider, model }` only when both values are known from that
same binding. Do not infer a missing value from outer configuration, credentials,
or usage. Host-auth ownership requires this tuple before credential preparation;
native-auth pending branches may omit it until their native owner selects a model.

Declare `promptProjection: "captures"` only when the harness calls
`userTurnTranscriptRecorder.captureModelPromptProjection(text, assertCurrent)` before
every provider dispatch of the user turn, then `markSentToProvider()`. After such a
dispatch, a later capture on the same turn is an error, so a fallback candidate can
never store different model-facing text. Omit the field (default `"external"`) when the
native runtime builds its own prompt: a later fallback then keeps the stored transcript
text for a turn this harness sent without a projection.

Declare `nativeModelPolicySupport: "exact"` only when the harness binds the actual
native selection before every inference dispatch, including after resume. Use
`hostCapabilities.bindModelExecution({ provider, model })` or the retained-source
operation below. Observe the
returned cancellation signal, recheck its assertion after awaited preparation and
immediately before transport writes and result settlement, and release it after
execution cleanup. The issuing host must be active when acquiring a binding.
The issued binding retains the original source until release; host closure blocks
new direct acquisitions without revoking accepted native work. Explicit Stop, session
and transport authority, and real source or model-policy revocation still apply.
A cached pre-resume model is not authority for a different resumed model. Missing
support rejects native-owned inference when the operator has a model policy.
The method returns `undefined` when the run has no operator source; ordinary
host action checks and native turn settlement retain their existing lifetimes.
The host exposes the direct model binder only for a harness declaring exact
support. Other harnesses retain an unknown-model guard through their existing
source capability; introducing a model policy cancels that unqualified work.

For accepted work that can select models after foreground completion, acquire
`hostCapabilities.retainSourceAuthority()` while the host is active. Its
`bindModelExecution(...)` operation uses the same original source until that work
releases the retained capability. Each model binding owns its retention and must
be released after dispatch cleanup; closing the retained work cancels its model
bindings. The live `modelPolicyRequired` fact supports connection preflight;
an absent fact means unknown, not unrestricted. The live `sourceIdentity` is an
opaque equality token for checking whether active inputs share the same original
source; it never grants execution authority. Release retained authority when
its work settles, rather than attaching the creator's authority permanently to a
reusable native thread.

Read the existing private binding synchronously. Call `assertCurrent()` before
and after the read. Do not discover models, reclaim a generation, start a client,
authenticate, or mutate the binding. The assertion expires when the callback
returns. This ownership fact is neither execution authority nor credential readiness.

If the current binding is absent, `readPreviousSessionId?.()` reads the latest
predecessor for this exact physical session from the caller-selected store. It
returns `undefined` when the row is missing or has been replaced. It takes no
arguments and expires when the ownership callback returns. Use it only on a
binding miss, rather than loading the general session runtime or carrying a
lineage snapshot across awaited preparation; a current binding needs no lineage
read. The predecessor identifies a binding to inspect, not permission to reclaim
or execute it.

The Codex implementation reports native model ownership from `preserveNativeModel`.
It reports native auth only for the separate private supervision connection;
preserving a model on a managed connection leaves auth with the host. A
native-auth binding uses its verified connection instead of testing irrelevant
outer model route/auth metadata or forwarding a host profile. Native connection
policy still applies. Explicit per-run provider stream parameters are rejected
rather than dropped; use a concrete model chat to apply them.

For host-auth bindings, the actual native tuple controls model, auth, and request
transport preparation. Explicit profile locks remain strict; automatic profile
rotation remains available. Authored settings on that tuple and explicit per-run
parameters must be supported by the pinned runtime, not silently dropped or
redirected through another runtime.

Core binds steering and pending-question authority to the final prepared model
route, using the reply's original caller-policy snapshot for both its fingerprint
and incoming-message projection. Native ownership or model-selection hooks do not
replace that snapshot or authorize a different caller.

Core carries optional `expectedSessionRuntimeOwnership` into attempts and V2 side
questions, including the captured `auth` owner and `modelRef` for host-auth bindings.
The side-question field reuses the attempt shape; existing callers may omit it.
This is a nonauthorizing comparison, not a binding, credential, or retained capability.
Side hooks must check it when acquiring the binding, before selecting a connection
or using prepared credentials. An auth-owner change rejects the side question even
when its provider and model are unchanged. Revalidate during preflight, under the binding
lease, and against the ready thread after resume before inference. A changed host-auth
tuple rejects stale prepared credentials while retaining the newly observed binding.
Native-auth connections may follow their native owner's model changes. Missing or
changed ownership must never start a replacement thread.

The same synchronous read supplies session rows, events, and session-scoped chat
metadata. Native-auth metadata omits inapplicable host availability fields only for
the session's rendered model; it does not set `available: true` or modify the shared
catalog. Pending native branches may still show a configured placeholder until a
native tuple exists.

An attempt may report `runtimeModelSelection: { provider, model }` from its ready
native thread. Core accepts this diagnostic only for a prepared native-owned run.
It records the selected model separately from response/billing attribution, so a
host finalizer's model does not overwrite the native session's selection.

### Verified setup runtime artifacts

A local harness that can supply inference for first-run setup must attest the
implementation that completed the check. When
`params.captureRuntimeArtifact` is true, return an opaque
`result.runtimeArtifact` with a stable id and content fingerprint. Register a
matching `runtimeArtifact.validate(...)` capability that rechecks that binding
without loading a different harness or scanning unrelated plugins.

Verified OpenClaw continuations also pass `params.expectedRuntimeArtifact`.
The harness must compare it with the exact native process it acquired and fail
before starting or resuming a native thread if they differ. Ordinary agent
turns omit both fields, so content hashing stays out of the normal request hot
path. Remote/WebSocket harnesses need a server attestation contract before
they can participate; a version string alone is not an artifact identity.

The prepared attempt also includes `params.runtimePlan`, an OpenClaw-owned
policy bundle for runtime decisions that must stay shared across OpenClaw and
native harnesses:

- `runtimePlan.tools.normalize(...)` and `runtimePlan.tools.logDiagnostics(...)`
  for provider-aware tool schema policy
- `runtimePlan.transcript.resolvePolicy(...)` for transcript sanitization and
  tool-call repair policy
- `runtimePlan.outcome.classifyRunResult(...)` for model fallback
  classification
- `runtimePlan.observability` for resolved provider/model/harness metadata

Harnesses may use the plan for decisions that need to match OpenClaw behavior,
but treat it as host-owned attempt state: do not mutate it or use it to switch
providers/models inside a turn.

Terminal reply preparation belongs to `agent-run-terminal-reply.ts`. Each terminal
producer publishes `meta.terminalReply` and full prepared payloads; delivery and
clients consume them without parsing text again. Only a whole final that trims
to uppercase `NO_REPLY` is silent. Preparation strips one literal leading
`NO_REPLY\n` and preserves the remainder as visible text, including a second
`NO_REPLY`. Otherwise, a standalone `NO_REPLY` on the last non-empty line is
removed and the preceding answer is delivered; whitespace around that final line
is allowed. Wrapped, lowercase, punctuated, inline, and mid-text forms remain visible.
Internal result-required turns need an actual completed current-source final
result; progress mirrors do not satisfy that obligation.

The sole producer entrypoint is `prepareAgentRunTerminalReply({ rawText })`,
returning `{ text, terminalReply }`. It classifies the raw text before stripping
one leading or trailing control line. Delivery consumers do not call this function. Deliver
`text`, which retains the full prepared bytes, rather than the bounded snapshot
text. A recorded visible result stays visible even if its text is `NO_REPLY`.
Harnesses combining multiple visible answers combine their prepared snapshots
and cap the aggregate metadata separately; never reparse the joined delivery text.

For model-visible reply policy, `buildHarnessVisibleReplyGuidance` from
`openclaw/plugin-sdk/agent-harness-runtime` accepts the prepared delivery mode,
actual message-tool availability, and resolved `requireExplicitMessageTarget`
fact. Supply these facts for each turn. Harnesses with a separate static prompt
can use the same interface's `buildUiPresentationPrompt` for stable UI guidance,
leaving delivery and target instructions in late context.

For auxiliary session control calls, `resolveSessionModelRef` from
`openclaw/plugin-sdk/model-session-runtime` resolves the current model selection.
`prepareAgentRuntimeAuth` from `openclaw/plugin-sdk/agent-harness-runtime` selects
its auth route and ordered credential attempts from the caller's loaded auth
snapshot. When the model has no concrete transport of its own, such as a natively
listed model, pass the routes from the admission-captured published catalog (the
catalog the model picker read) as `observedRoutes`. Preserve the
selected attempt's profile, API, and fallback restrictions when materializing
credentials; this keeps control calls on the same billing route as agent turns.

For tools that support both standalone and Gateway execution,
`hasGatewayToolRoutingContext()` from
`openclaw/plugin-sdk/agent-harness-runtime` reports whether the caller or hosting
process owns Gateway routing. Local embedded RPC contexts do not count as a
running Gateway. A caller's or ambient binding remains present after its
Gateway retires, so dispatch can reject the stale call. The helper does not
check credentials, grant authority, or guarantee that the Gateway is available.

### Request-transport contract

`supports(ctx)` receives the resolved model transport in `ctx.modelProvider`.
Two secret-free provider-owned facts describe the selected route:

- `runtimePolicy.compatibleIds` lists the runtime ids the provider declares
  compatible with that concrete route. An absent policy means the provider did
  not declare route-level compatibility; it is not permission to assume support.
- `requestTransportOverrides: "none"` means no authored provider/model request
  override must be reproduced. `"present"` means authored headers, auth
  transport, proxy, TLS, local-service, private-network behavior, or request
  parameters exist. The fact does not expose those values.

Harnesses with declarative transport rules can publish `routeSupport` during
registration. Include executable or connection availability for the current
activation. Read-only projections can then match routes without entering the
plugin. Recompute these facts when the plugin owner activates a replacement.
`resolveAgentHarnessRouteRejection` from
`openclaw/plugin-sdk/agent-harness-registration` applies the same route rules
inside `supports(ctx)`. Execution still calls that scoped callback to check
prepared authentication and other execution requirements.

Return `{ supported: false, reason }` when the harness cannot reproduce the
prepared transport. Do not infer support by reading raw config after selection.
Add `fallbackRuntime: "openclaw"` only when the built-in runtime can reproduce
the exact prepared request without dropping authored behavior. Core then uses
that fallback for explicit and persisted selections as well as multi-route
retry sets. Leave it absent for provider, route, or authentication failures
that must still block execution.

When auth preparation yields multiple retry routes, one harness must support
all of them before dispatch. Implicit selection uses OpenClaw if no plugin can
own the full set; an explicit or persisted plugin selection blocks execution unless
the plugin declares the lossless OpenClaw fallback.

### Compact skill catalogs

`compactCatalogForSkillRead` from `openclaw/plugin-sdk/agent-harness-runtime`
keeps skill descriptions when you call it with just the catalog. Pass `false`
as the second argument to show only skill names and any location notes, for
example when the harness also offers `skills_search`.

### Per-turn temporal context

Native harnesses that own their model prompt can use `buildTemporalContextText`
from `openclaw/plugin-sdk/agent-harness-runtime`. It renders the same current
local date and time zone as the built-in OpenClaw runtime. It uses
`agents.defaults.userTimezone` when configured and the host zone otherwise.

Call it for each turn, after the final tool surface is known. Pass
`sessionStatusAvailable: true` only when that exact surface includes
`session_status`; this keeps the exact-time hint out of prompts where the tool
is unavailable. Carry the result through the native runtime's existing
per-turn application or developer context instead of appending it to stable
thread instructions.
