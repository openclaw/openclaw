---
summary: "Read-only model and MCP catalogs a harness reports from its own native runtime"
read_when:
  - You are reporting native models to the OpenClaw model picker
  - You own MCP connections outside the in-process MCP runtime
  - You are implementing catalog readiness or cleanup joins
title: "Agent harness native inventories"
sidebarTitle: "Native inventories"
---

The read-only catalogs a harness reports to OpenClaw: native models with their readiness, and MCP tools from its own connections. Part of the [Agent harness plugins](/plugins/sdk-agent-harness) reference.

## Native model inventory

`loadModelCatalog(params)` lists models for the supplied agent, workspace, and config
snapshot. For models that the native runtime selects, set `nativeRuntime` to the harness
ID and omit `api` and `baseUrl`.

Set `modelCatalogProviderIds` when the providers you list differ from the harness's
configured execution providers. Without it, OpenClaw infers providers from configured
routes and probes unconfigured harnesses.

When `params.providerIds` is present, restrict discovery to those providers before you
resolve credentials or contact native services. When it is omitted, return the full
inventory; `configuredModelRefs` is context, not a filter.

Return `{ entries, outcomes }` to report the result per provider. Outcomes use `ready`,
`auth-rejected`, or `unavailable`. If only the catalog rejected authentication, set
`rejectionScope: "catalog"`. Do not include raw native errors or credential data. A failed
provider keeps its previous rows. An empty successful result clears earlier outcomes.
Plain row arrays also work, for plugins built against the 2026.9.5 SDK.

A harness may declare `isolatedModelCatalogLookup: true` if it can list models
without leaving a conversation in the user's native history. For an unlisted
spawn model exclusively owned by that harness with no explicit runtime selection,
OpenClaw may call the same loader with `params.isolatedLookup: true`. Check isolation
for the actual installed launch before opening any session. If it cannot be isolated, return
`{ entries: [], isolatedLookup: { declined: "..." } }`, where the text is one sentence telling the
user what makes it possible (a launch command or version, for example). If the runtime is disabled or not
installed, return `{ entries: [], isolatedLookup: "runtime-unavailable" }`. Neither
result changes the published catalog or refresh status. Do not fall back to an
ordinary session for this request. The caller may stop waiting while the catalog
owner continues discovery and publishes the result.

If your runtime can be disabled or require a separate executable, implement
`isModelCatalogRuntimeAvailable()` so OpenClaw can distinguish an unavailable runtime
from one that needs manual refresh. Check enablement and installation synchronously,
without launching a process or checking sign-in.

Set a deadline on native requests. Your plugin cannot reload while a discovery call is
running.

The optional synchronous `readModelCatalogReadiness(params)` returns
`{ accountType: string }` when a native account is currently signed in for that exact
scope and model. Return `undefined` when you have no current observation. Do no I/O in
this callback, do not infer readiness from an earlier turn, and never store it on catalog
rows. It affects the picker only and does not authorize execution.

### Service-tier picker policy

An optional synchronous `filterModelServiceTiers` hook narrows the tiers shown for
the harness runtime:

```ts
filterModelServiceTiers(params: {
  config: OpenClawConfig;
  agentId?: string;
  provider: string;
  modelId: string;
  serviceTiers: readonly string[];
}): readonly string[];
```

Return a subset without mutating the input, and do no I/O or discovery. Added tiers are
ignored, and the original order is kept. The hook is not called when tier availability is
unknown. It affects the picker only; the harness must still enforce its policy when it
runs a turn.

## Native MCP inventory

A harness with its own MCP connections can implement `loadMcpToolCatalog(params)` for
read-only views such as the composer's Tool access view. It receives the session
identity, runtime config, workspace, and session MCP overrides. Return a `McpToolCatalog`
for only the servers in `mcpServerNames`.

- Use only a native process and thread that is already bound. Return `undefined` when no
  live catalog is available; do not start a process to answer.
- Keep raw server and tool names, and assign safe server names with
  `assignMcpCatalogSafeServerNames(...)`.
- Put tools hidden only by a session denial in `sessionDeniedTools`.

OpenClaw applies the final tool policy before it shows the rows.

`SessionMcpRuntime` implementations should provide `joinCleanup()`. It waits for cleanup
already requested from that runtime and rejects if any cleanup failed or could not be
confirmed, including for later callers. Do not close transports another run still uses.
Without this method, OpenClaw treats cleanup as uncertain during automatic one-shot
recovery.
