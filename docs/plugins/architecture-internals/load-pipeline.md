---
summary: "How OpenClaw discovers, gates, loads, and registers plugins, and what the plugin cache holds"
read_when:
  - Debugging plugin load order or registry state
  - You need to know when OpenClaw reads manifests instead of loading plugin runtime
  - You are reasoning about plugin cache generations and what they retain
title: "Plugin load pipeline and registry"
sidebarTitle: "Load pipeline and registry"
---

Discovery, safety gates, manifest-first metadata, the plugin cache boundary, and
the registry that core reads from. Part of the [Plugin architecture
internals](/plugins/architecture-internals) guide.

## Load pipeline

At startup, OpenClaw does roughly this:

1. discover candidate plugin roots
2. read native or compatible bundle manifests and package metadata
3. reject unsafe candidates
4. normalize plugin config (`plugins.enabled`, `allow`, `deny`, `entries`,
   `slots`, `load.paths`)
5. decide enablement for each candidate
6. load enabled native modules: built bundled modules use a native loader;
   third-party local source TypeScript uses the emergency Jiti fallback
7. call native `register(api)` hooks and collect registrations into the plugin registry
8. expose the registry to commands/runtime surfaces

The asynchronous host loader prepares up to four independent external plugin source
captures at a time. Module evaluation, registration, and diagnostics remain in
manifest order; readiness waits for the complete registry. Each capture keeps its
existing artifact and worker owner. Synchronous CLI loads acquire sources inline.

Native plugin imports evaluate each requested SDK entry synchronously before
linking the plugin's asynchronous module graph. This lets CommonJS bundles
`require()` the same SDK entry during concurrent channel startup without seeing
an unfinished ESM module. Unused SDK entries remain unloaded.

Bundled channel entries and channel metadata modules use the shared cached module
loader. It prepares SDK aliases before evaluation and owns native-to-source
fallback; channel adapters do not retry a failed evaluation through another loader.

Safety gates run **before** runtime execution. Discovery blocks a candidate
when:

- its resolved entry escapes the plugin root
- its path (or its root directory) is world-writable
- for non-bundled plugins, path ownership does not match the current uid (or root)

On Windows, plugin roots can sit beneath directory junctions, including Node
version-manager prefixes. Root aliases are resolved and verified by directory
identity before entries are opened; files must still stay inside that root.

World-writable bundled directories get an in-place `chmod` repair attempt
first (npm/global installs can ship package dirs at `0777`) before the gate
re-checks; ownership checks are skipped for bundled origin entirely.

Blocked candidates still carry their plugin id in the emitted diagnostic when
one is known (including ids resolved from a manifest inside an
otherwise-rejected directory), so config referencing that id sees a blocked
plugin tied to a path-safety warning instead of an unrelated "unknown plugin"
error.

When every candidate is rejected, installation and capability inspection surface
the discovery warning, including the unsafe path, so you can correct permissions
or ownership before retrying.

### Manifest-first behavior

The manifest is the control-plane source of truth. OpenClaw uses it to:

- identify the plugin
- discover declared channels/skills/config schema or bundle capabilities
- validate `plugins.entries.<id>.config`
- augment Control UI labels/placeholders
- show install/catalog metadata
- preserve cheap activation and setup descriptors without loading plugin runtime

For native plugins, the runtime module is the data-plane part. It registers
actual behavior such as hooks, tools, commands, or provider flows.

Optional manifest `activation` and `setup` blocks stay on the control plane.
They are metadata-only descriptors for activation planning and setup discovery;
they do not replace runtime registration, `register(...)`, or `setupEntry`.
Live activation consumers use manifest activation metadata to narrow plugin
loading before broader registry materialization:

- CLI loading narrows to plugins that own the requested primary command
- channel setup/plugin resolution narrows to plugins that own the requested
  channel id
- explicit provider setup/runtime resolution narrows to plugins that own the
  requested provider id
- agent-runtime planning narrows to plugins that declare the selected embedded
  harness runtime id in `activation.onAgentHarnesses`
- startup plugin selection adds plugins whose `activation.onConfigPaths`
  entries are present and enabled in config
- startup plugin selection adds bundled plugins whose `activation.onProviders`
  entries match a provider with a `models.providers` entry or a saved account in
  `auth.profiles`; plugins installed from elsewhere are not added by this rule
- Gateway startup planning uses `activation.onStartup` for explicit startup
  imports; plugins without startup metadata load only through narrower
  activation triggers

The activation planner returns unique, sorted plugin ids selected by explicit
`activation.*` hints or existing manifest ownership metadata. Both paths respect
plugin policy and the caller's requested scope without importing runtime modules.

Request-time runtime preloads that ask for the broad `all` scope still derive
an explicit effective plugin id set from config, startup planning, configured
channels, slots, and auto-enable rules
(`resolveEffectivePluginIds` in `src/plugins/effective-plugin-ids.ts`). If that
derived set is empty, OpenClaw keeps the scope empty instead of widening to
every discoverable plugin.

Setup discovery prefers descriptor-owned ids such as `setup.providers` and
`setup.cliBackends` to narrow candidate plugins before falling back to
`setup-api` for plugins that still need setup-time runtime hooks. Provider
setup lists use manifest `providerAuthChoices`, descriptor-derived setup
choices, and install-catalog metadata without loading provider runtime. Explicit
`setup.requiresRuntime: false` is a descriptor-only cutoff; omitted
`requiresRuntime` keeps the legacy setup-api fallback for compatibility. If
more than one discovered plugin claims the same normalized setup provider or
CLI backend id, setup lookup refuses the ambiguous owner instead of relying on
discovery order. When setup runtime executes, registry diagnostics reject
undeclared provider and CLI backend registrations. CLI backend descriptors also
report missing runtime registrations; provider descriptors may stay
metadata-only while the setup module contributes other setup hooks.

### Plugin cache boundary

One `PluginCache` owns plugin facts for a retained generation.
CLI preflight and startup progressively fill the same cache; later access fills
only facts not yet acquired. Its immutable metadata snapshot combines the installed index, manifests, owner maps, and available
discovery facts from every configured agent workspace. Disabled plugins remain
in the inventory so later enablement does not require discovery. Conflicting
plugin IDs from different workspace sources remain rejected.

Runtime readers use this `PluginMetadataSnapshot`, a derived `PluginLookUpTable`,
or an explicit manifest registry. Plugin scopes are in-memory projections;
ordinary lookups, account changes, and run workspace changes do not trigger
filesystem scanning, `stat`/`realpath` freshness polling, manifest rereads, or
hashing. Plugin lifecycle operations prepare fresh metadata in their own cache
generation. Gateway runtime work after a lifecycle commit, including config
reload listeners and owners started by the reload, reads the published
generation instead. Account health and authentication state are not part of the
immutable package inventory.

Plugin auto-enable preparation shares results within an immutable runtime metadata
generation for the same captured config and environment publication. Model-fallback
runs reuse that prepared config and its normalized plugin policy. Replacing the
config, metadata snapshot, or managed environment selects new facts; retained runs
keep their own generation. Mutable setup inputs retain only same-turn deduplication.

Fallback health reads retain normalized model transports in the selected registry
load context for each captured config. Repeated fallback runs reuse the provider,
model ID, endpoint, and headers without activating providers again. Config
publication or registry replacement selects new routes; account eligibility and
rate-limit state remain live reads. Scoped inspections using another metadata
snapshot keep normal resolution.

Gateway model admission uses the configured agent's workspace and plugin inventory,
including its published discovery catalog. A session opened in another folder keeps
that folder as its execution cwd without losing discovered models. Read-only lookups
from that session, such as `sessions_spawn` model checks, `/models`, reset-model and
thinking-level lookups, read the same published catalog. Standalone hosts
continue to scope plugin discovery to their requested workspace.

Setup provider detection loads providers from the metadata snapshot that
selected its choices. Its operation cache owns only the probe registrations and
plugin instances, which retire after the probes settle, so repeated detection
does not rediscover plugin packages. Setup activation still prepares fresh
metadata because it can install the plugin it is about to load.

An explicit install or refresh clears mutable discovery caches for the command,
so its next metadata phase observes the updated inventory. Immutable runtime
generations keep their captured metadata. Each process normally owns one Gateway.
Overlapping independent Gateways in one process are best effort rather than
coordinated owners of the same inventory.

Native SDK alias resolution retains each importing file's resolved filesystem path, root
membership, and alias targets in that same generation. Alias registration or
replacement clears those results, as does metadata invalidation; repeated
imports do not repeat filesystem path resolution or containment checks.

The same cache generation prepares installed-index scope lookups, compiled model
matching patterns, parsed install-record projections, and manifest fingerprints
once per immutable index. Mutable management indexes remain uncached. Lookup
methods and install-record results remain caller-owned; enablement and trust are
evaluated from the current operation's policy rather than stored in these facts.

Outside a retained generation, reusing a loaded plugin requires the
selected ID, origin, root, entry point, and artifact-selection inputs to agree.
The loader records source/build selection and any executed setup entry on the loaded owner. Explicit manifest
and discovery source selections, including admitted sidecars, also participate in the loader cache key. Raw
discovery additionally needs matching load identity before active reuse because
its manifest winners have not been established. Retained generations remain
authoritative, including empty selections. Source/build views may share an owner
only when the loader resolves them to the same execution root and entry under
the retained preference. Path names or matching
entry stems alone do not establish ownership. Runtime reuse and loading share
the existing lifecycle-owned artifact facts and final execution step, including
executed setup entries. Discovery and artifact identity retain their selected paths.

Bounded loaded-owner lookups retain the owner's artifact policy when no preference
is specified. An explicit preference is checked; exact loader requests apply the
full cache identity and cold-load defaults.

A completed registry is cached under both its original request and its resolved
manifest selection. Reusing those prepared manifests does not repeat plugin
registration. Both keys share the existing bounded cache and are removed when
the registry retires or the load cache is cleared.
Validation, full registration, and CLI metadata loads have separate cache entries;
validating a module cannot satisfy a later request for its registrations.

An uncached inspection releases its execution authority immediately, while borrowed
registrations keep physical resources alive until the last claim releases them.
After registration cleanup, instance retirement, work drains, and donor releases
finish, the inspection drops its retirement callback, registry, and cleanup captures.
Keeping a released handle does not keep those completed discovery graphs alive.
Pending disposal and failures that retain resource custody keep their references.

Outbound channel bootstrap remembers successful and unavailable senders within
the selected plugin cache and metadata scope. Inventory replacement or metadata
invalidation permits a fresh attempt; repeated deliveries within the same scope
reuse the outcome without retrying failed registration. A request-scoped channel
owner still takes precedence over process-root bootstrap outcomes.
Payload preparation carries the selected sender's directive policy on its handler,
so one batch resolves its plugin once before parsing and applying channel transforms.

Provider lookup uses an explicit caller workspace first, then the workspace
recorded by its metadata snapshot, including an explicitly shared-root scope.
Only narrowed metadata views without a workspace field inherit the active
workspace. The registry's existing load context retains its workspace so a request or active
registry from another workspace cannot replace a prepared selection.

Provider hooks use the shared provider registry selection. Declared providers
reserve their names, while provider-triggered helpers still activate beside them.
Required load owners and eligible hook receivers are captured separately in that
selection. Declared provider owners need matching physical records and provider
registrations before reuse; activation-only helpers may have no provider rows,
but need a successfully completed runtime registration pass. A setup-only pass
cannot prove their runtime contributions are complete. References without a
static owner select only their matching runtime aliases within the requested scope.
Loaded aliases can identify owners to reload, but only the selected registry's
current registrations determine alias receivers.
Loaded-only failover inspection never discovers or activates plugins. When it uses
registry-owned metadata, the caller's discovery and policy inputs must match the
recorded fingerprint. The loader captures normalized registration inputs, including
paired source config, once; later metadata updates preserve that record. Ordinary
lookups reuse callbacks only when those inputs match; retained generations stay
authoritative. Model-reference parsing reads the same declared-owner facts
from the registry or retained request scope, so a failed declared provider cannot
be replaced by another provider's hook alias.

Provider auth aliases are normalized and indexed with the snapshot. Lookups
select among those prepared candidates using the current workspace trust config;
they do not cache trust decisions or credentials. Callers supplying a partial
manifest view keep fresh per-call projection rather than sharing mutable metadata.

Explicit install, update, registry refresh, and doctor operations use isolated
generations of the same cache type, acquired after their lifecycle lease. They
may inspect changed files and rebuild the persisted installed index. Live
inventory replacement belongs to the Gateway plugin lifecycle: `plugins.refresh`
prepares and applies a new generation, then returns its runtime receipt with
`restartRequired: false`, including when passive config reload is disabled.
Standalone registry or doctor repair does not itself prove the Gateway applied
the repaired files; use [plugin Reload](/cli/plugins#reload) when needed.

The shared cache owns checked file contents, parsed package and manifest data,
bundle MCP/LSP/settings files, plugin skill paths, discovery paths, installed-index
projections, compiled model policies, SDK aliases, artifact locations, and lazy
module exports. Missing files and artifacts are facts too: they remain
missing until a new generation. Discovery, registry assembly, and index hashing
reuse the same checked bytes rather than reopening a file at each stage.

Actual code imports retain their boundary and file-identity checks before first
execution. Consent checks use a fresh inspection after an awaited approval so
changed artifacts cannot inherit approval for older capabilities. The plugin
cache releases failed loads, but Node retains failed native ESM evaluations for
the process lifetime; restarting an account cannot repair that module graph.
A successful import is shared across consumers.

Document and web-content extraction select callbacks from the current metadata
scope on each request. A shared config object does not make two inventories
interchangeable; the plugin cache still reuses their module exports. Public
artifact adapters carry an explicit environment through both provider selection
and module loading, including the selected profile's bundled-discovery policy.
When selection supplies a manifest owner, artifacts resolve from that owner's
root and entry, preserving source overlays and retained module instances.

Bundled provider policy lookups retain their resolved surface, including absence,
in the metadata cache. Repeated model-reference normalization reuses that
surface without resolving artifact candidates again. The memo follows the
selected registry's publication version and bundled-directory selection, with
separate weakly held entries for each registry. Completed private registries
become cacheable when their loader publishes its identity; registration and
incomplete registries remain uncached. A new generation or explicit metadata
invalidation resolves the surface again, and managed surfaces
retain their instance's admission checks.

The CLI invocation owns one operation cache across config reads, output metadata,
command ownership, nested registration, and actions. Standalone registration uses
its caller's active generation. Config validation covers every
workspace; execution uses the original selected workspace snapshot, or shared
roots when no workspace owner is proven. Prepared registrars keep their captured
metadata if configuration changes during the operation. Preparation closes before Commander
actions, while its cache scope lasts through action completion for late imports.
Changed package files require a new operation; changing activation inputs does
not retire compatible package facts. SDK alias maps are prepared on first alias
or transformer demand under their captured host and permission scope. State
registration uses a light facade that the full runtime later adopts; only the
registry proxy grants store access. Config reads import the writer only when an
actual write begins.

Registered services, hooks, tools, session MCP overlays, generated skill-link
publication, and activation state remain runtime-owned.
An active registry pins its chosen artifact binding so source and built modules
cannot split its registrations. Before draining a replaced plugin, reload awaits
rollback-source capture through the existing host-local source owner. Filesystem
copying is asynchronous so foreground work can continue; captured paths, native
references, and frozen aliases retain their existing ownership. Source custody
and recovery forks keep their synchronous contract. Native ESM module lifetime still follows Node's
module loader. Manifest-derived questions such as "which plugin owns this
provider?" use the metadata snapshot without executing plugin code. The persisted
installed index belongs to management and startup; it is not a freshness signal
for runtime readers.

## Registry model

Loaded plugins do not directly mutate random core globals. They register into a
central plugin registry (`PluginRegistry` in `src/plugins/registry-types.ts`),
which tracks plugin records (identity, source, origin, status, diagnostics)
plus arrays for every capability: tools, legacy hooks and typed hooks,
channels, providers, gateway RPC handlers, HTTP routes, CLI registrars,
background services, plugin-owned commands, and dozens more typed provider
families (speech, embeddings, image/video/music generation, web
fetch/search, agent harnesses, session actions, and so on).

Core features then read from that registry instead of talking to plugin
modules directly. This keeps loading one-way:

- plugin module -> registry registration
- core runtime -> registry consumption

That separation matters for maintainability. It means most core surfaces only
need one integration point: "read the registry", not "special-case every
plugin module".
