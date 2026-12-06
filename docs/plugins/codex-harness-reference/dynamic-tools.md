---
summary: "How OpenClaw dynamic tools are exposed to Codex app-server turns"
read_when:
  - You need to know which OpenClaw tools Codex can call
  - You are changing dynamic tool loading or exclusions
  - You are debugging the Codex tool payload
title: "Codex dynamic tools"
sidebarTitle: "Dynamic tools"
---

Which OpenClaw dynamic tools reach a Codex turn, and how they are loaded. Part of the [Codex harness reference](/plugins/codex-harness-reference); [Where each section moved](/plugins/codex-harness-reference#where-each-section-moved) lists every section.

## Dynamic tools

Codex dynamic tools default to `searchable` loading, exposed under the
`openclaw` namespace with `deferLoading: true`. OpenClaw normally does not
expose dynamic tools that duplicate Codex-native workspace operations or
Codex's own tool-search surface:

- `read`
- `write`
- `edit`
- `apply_patch`
- `exec`
- `process`
- `dispatch_action`
- `tool_describe`
- `tool_search`

`progress_card` is not filtered with those native workspace tools. It remains
available through the OpenClaw dynamic-tool bridge as the durable session status
surface.

Restricted local turns can retain `searchable` loading when the final native
model appears in `model/list` on the same connection used for startup. Unknown
models, failed catalog reads, remote connections, known unsupported models and
explicit `direct` selection keep direct declarations. Existing immutable native
catalogs remain unchanged. Catalog membership is a compatibility proxy, not a
native discovery capability guarantee: remotely refreshed model metadata can drift
from the bundled catalog tested with Codex 0.164.0.

The model receives the complete list of deferred tool names. For these restricted
turns, OpenClaw checks the comma-space-separated, qualified names against one
tenth of the resolved context window in UTF-16 code units (approximately 2.5% of
the token window). If the list exceeds that budget, the turn fails before native
startup with `TOOL_INVENTORY_BUDGET_EXCEEDED`. The user is told to enable fewer
tools, use a larger context window, or set
`codexDynamicToolsLoading: "direct"`; diagnostics keep the tool count, size and
limit. It does not drop names or retry eagerly. This checks the inventory, not
the entire request or the mandatory direct schemas. Other searchable turns are
not subject to this check.

OpenClaw's restricted-turn flags do not guarantee that Codex's selected model
disables Code Mode. Use directly listed tools by their exact names, or inspect
`ALL_TOOLS` and invoke `tools` using the actual runtime name when the native
JavaScript runner is available. `ALL_TOOLS` and `tools` are JavaScript globals,
never shell environment variables. OpenClaw shell tools execute operating-system
commands; the restricted shell fallback can be exposed as `openclaw_direct.exec`.
Runtime allowlists and `codexDynamicToolsExclude` still apply. This discovery
change does not repair Code Mode's existing image-to-text result projection.

`tools.gatewayPolicy` adds a required allowlist for Gateway-supplied tools and
their actions. The adapter applies it after tool additions and exclusions, to
both declarations and executable callbacks. It does not restrict Codex-native
coding tools or subagents. Existing ordinary restrictions and
`codexDynamicToolsExclude` can narrow access further.

Callbacks check the deployment policy captured when their tools are constructed,
including calls from restored threads. Policy changes require a Gateway restart
or replacement after affected old work ends. Reconstructed callbacks use the new
policy; saved native declarations retain their fingerprint, so a previously
advertised tool can return a policy denial. Direct human Gateway administration
keeps its existing permissions.

While native children protect a managed parent thread, OpenClaw retains the
declarations accepted by that thread. Each turn still uses fresh executable
bindings and current authority; removed tools and changed definitions remain
unavailable until the thread can accept new declarations. Conversation context
travels through the existing parent-local inference relay on each request, while
configured policy stays in the native thread. Connections without that relay
retain their existing creation-policy checks.

Most remaining OpenClaw integration tools, such as messaging, media, cron,
browser, nodes, gateway, and `web_search`, are available
through Codex tool search under that namespace. This keeps the initial model
context smaller. A small set of tools stay directly callable regardless of
`codexDynamicToolsLoading`, because Codex tool search can be unavailable or
resolve a connector-only universe: `agents_list`, `sessions_spawn`, and
`sessions_yield`. OpenClaw does not turn off Codex native multi-agent on
ordinary threads, so `spawn_agent` and the other native collaboration tools
keep Codex's default. Native children can inherit dynamic tool schemas but have
no OpenClaw executor: a call returns an error that tells the child to ask its
parent, or the parent to use `sessions_spawn`. Explicit OpenClaw, ACP and
cross-agent delegation uses `sessions_spawn`.
Message-tool-only source replies also stay direct, since that is a
turn-control contract.

Codex Code Mode projects generic OpenClaw dynamic-tool results as text. Parse a
JSON result before reading fields. Nested dynamic calls are serialized by the
Codex runtime, so `Promise.all` does not submit them concurrently; use a
bounded sequential launch loop when starting collector children.

Tools marked `catalogMode: "direct-only"`, including the OpenClaw `computer`
tool and regular-agent `openclaw` delegation, are grouped under `openclaw_direct`.
OpenClaw adds that namespace to Codex's
`features.code_mode.direct_only_tool_namespaces` list without replacing
operator-supplied entries. Codex therefore exposes those tools as
`DirectModelOnly` in normal and code-mode-only threads instead of routing them
through nested Code Mode `tools.*` calls. This preserves image-bearing results,
which nested Code Mode otherwise flattens to text. It also keeps delegated human
approval on the direct model call: a yielded script cell must not let the model
finish its turn while that approval is still waiting.

Set `codexDynamicToolsLoading: "direct"` only when connecting to a custom
Codex app-server that cannot search deferred dynamic tools or when debugging
the full tool payload.

For supported checks before inference, see
[Codex pre-turn verification](/plugins/codex-harness/commands#verify-tool-access-before-a-codex-turn).

## Direct tools for a strict endpoint

Some Responses servers reject an entire request if it contains Codex's grammar-format
code-mode tool. Set `plugins.entries.codex.config.appServer.directToolEndpoints` to the
**native inference base URL** of each affected server, not the app-server WebSocket URL.
For example, if the Codex app-server has these providers in its native `config.toml`:

```toml
[model_providers.strict]
name = "Strict Responses server"
base_url = "http://127.0.0.1:8000/strict/v1"
wire_api = "responses"

[model_providers.permissive]
name = "Permissive Responses server"
base_url = "http://127.0.0.1:8000/permissive/v1"
wire_api = "responses"
```

Opt in only the strict server in OpenClaw:

```json5
{
  plugins: {
    entries: {
      codex: {
        config: {
          appServer: { directToolEndpoints: ["http://127.0.0.1:8000/strict/v1"] },
        },
      },
    },
  },
}
```

On a fresh eligible thread, OpenClaw requests code mode off and sends its allowed
functions directly. The native shell, approval policy and hooks stay in place.
The same model on the permissive server keeps its normal code mode and searchable
tools, even if Codex does not list the model. OpenClaw matches the provider Codex
will use, including a provider pinned by managed requirements. Matching includes
scheme, port and path; a trailing slash is ignored. Omit the setting or use an empty list to leave
all endpoints unchanged. This option does not contact the named URLs or grant a
model, provider or tool access. Codex can still enforce its own model tool mode.

A ChatGPT sign-in keeps its usual tools when Codex uses that account for inference.
If a custom provider supplies its own bearer, its opted-in endpoint can use direct tools
instead. Prefer the native provider's `env_key`: OpenClaw can identify that setting without
reading the key. If it cannot tell whether a literal bearer overrides the login (for example,
when managed requirements supply the token), it keeps the signed-in behavior.

Code-mode-only and supervised turns keep their existing policy. This includes
canonical descendants: their first turn runs on the supervision connection after
the fork is unloaded. Use an ordinary managed conversation for a strict endpoint.
A side fork that inherits deferred or unverified declarations cannot switch them to direct functions. On a
strict endpoint that fork can still get the grammar error. Let outstanding work
finish and use a new ordinary thread rather than changing the parent's tools in place.

## Protected conversation continuity

While native work protects a thread, OpenClaw retains its accepted tool declarations.
Those declarations do not grant execution: current tools and fallback executors must
still match the accepted description and canonical JSON schema after preparation.
Changing object-key order is compatible; changing the declaration is not. Invalid
saved catalog receipts stop reuse without replacing the thread or repairing its receipt.

Inbound and private-completion producers identify their exact transient conversation
context within `extraSystemPrompt`. Codex delivers the complete current snapshot,
together with current tool bindings, through the existing parent-local inference
and native developer-handoff paths. Managed inference receives it on every admitted
parent request, including immediate post-compaction continuation; native
additional-context deduplication is not used.

Protected continuations with producer-annotated conversation context require a
current parent-local inference relay, even when the context hasn't changed. If
the relay is missing at admission or lost before native turn dispatch, OpenClaw
rejects the continuation without interrupting the active native work.

Ordinary idle threads without a relay still use native creation or resume
instructions and the native developer handoff. Native compaction can discard
injected history, and an immediate native continuation can precede the host's
refresh and lack fresh turn context. No new durable cache is added.

Configured conversation policy, execution hints, and caller-added instructions
remain part of persistent thread identity. Invalid or stale annotations leave the
full prompt persistent. Other harnesses still receive the complete prompt unchanged.
