---
summary: "Enable OpenClaw Code Mode, override one model, and recover from tool errors"
title: "Code Mode quickstart"
read_when:
  - You want to enable OpenClaw code mode for an agent run
  - You need the per-agent or per-model override example
  - A code-mode tool call failed and you need the recovery steps
---

## Enable code mode

When `tools.codeMode` is absent, OpenClaw uses the `"auto"` tier: Code Mode
engages only for models marked preferred in the provider catalog. No
configuration is required for this default.

Use **Settings → Agents → Agent defaults → Tools → Code Mode** to change the
global setting. On selects Auto for evaluated models, not force-on for every
model. Changes apply to future agent runs without restarting the Gateway.

The same tier in config:

```json5
{
  tools: {
    codeMode: "auto",
  },
}
```

To turn Code Mode on for every tool-capable run, regardless of model:

```json5
{
  tools: {
    codeMode: true,
  },
}
```

Object form also works: `tools.codeMode.enabled` accepts `false`, `true`, and
`"auto"`. Code Mode stays off for `false` or for an authored object without
`enabled`, unless an agent or model override enables it. Setting limits or
other options does not enable it.

Code Mode defaults to Node's `node:vm` executor for trusted execution. Select
QuickJS in the same settings panel or set `tools.codeMode.executor: "quickjs"`
for hardened guest isolation. `node:vm` is not a security boundary; read
[Code Mode executors](/tools/code-mode/executors) before choosing. See
[Automatic per-model activation](/tools/code-mode/configuration#automatic-per-model-activation)
for the shipped model list.

If you use sandboxed agents with configured MCP servers, also allow the
bundled MCP plugin in the sandbox tool policy, for example
`tools.sandbox.tools.alsoAllow: ["bundle-mcp"]`. See
[Configuration - tools and custom providers](/gateway/config-tools#mcp-and-plugin-tools-inside-sandbox-tool-policy).

Set explicit limits for tighter bounds:

```json5
{
  tools: {
    codeMode: {
      enabled: true,
      executor: "quickjs",
      timeoutMs: 10000,
      memoryLimitBytes: 67108864,
      maxOutputBytes: 65536,
      maxSnapshotBytes: 10485760,
      maxPendingToolCalls: 16,
      snapshotTtlSeconds: 900,
      searchDefaultLimit: 8,
      maxSearchLimit: 50,
    },
  },
}
```

## Override one model

Set `codeMode: true` or `codeMode: false` on an exact `provider/model` entry in
`agents.defaults.models`. Omit it to inherit the parent setting, including
`"auto"`. The model field accepts only a boolean; `"auto"` belongs on the
global or per-agent `tools.codeMode` setting. Wildcard rows such as
`"openai/*"` cannot set `codeMode`; config validation rejects them.

```json5
{
  tools: { codeMode: "auto" },
  agents: {
    defaults: {
      models: {
        "openai/gpt-5.6-luna": {
          agentRuntime: { id: "openclaw" },
          codeMode: true,
        },
      },
    },
    entries: {
      research: {
        models: {
          "openai/gpt-5.6-luna": { codeMode: false },
        },
      },
    },
  },
}
```

This enables Code Mode for the model except on the `research` agent.
Activation uses the first explicit setting in this order:

1. `agents.entries.<agent>.models["provider/model"].codeMode`.
2. `agents.entries.<agent>.tools.codeMode.enabled` (or its boolean/`"auto"` shorthand).
3. `agents.defaults.models["provider/model"].codeMode`.
4. `tools.codeMode.enabled` (or its shorthand); a completely absent global
   setting defaults to `"auto"`, while an authored object without `enabled`
   defaults to `false`.

In the Control UI, open **Settings → Agents → Agent defaults**, show
**Advanced** settings, and find **Models** under **Agent Defaults**. Each model
has a **Code Mode** selector: **Default** removes the override, **On** saves
`true`, and **Off** saves `false`. For agent-specific overrides, expand
**Agent List**, then the agent's **Agent Model Overrides**. Unsupported fields
stay marked for **Raw** editing.

Overrides apply to the selected model on future runs, including fallback
models. They do not enable tools on a tool-free run, change runtime selection,
or control Codex native Code Mode. The example sets `agentRuntime.id:
"openclaw"` because OpenAI routes may otherwise use Codex. Limits still come
from the global and per-agent `tools.codeMode` options.

## What the model does

Each `exec` starts a fresh JavaScript context. Variables and functions do not
carry over between cells; `wait` resumes the same cell. Use
`await store(key, value)` and `await load(key)` for small JSON values needed
across turns in this session, including after a restart. See the
[session store](/tools/code-mode/guest-api#session-store).

For a tool with a declared output such as
`Array<{ id: string; paid: boolean; tons: number }>`, one program can select,
call, and transform it:

```javascript
const [shipmentTool] = await catalog.search("list shipments");
const shipments = await shipmentTool({});
return shipments.filter((shipment) => !shipment.paid && shipment.tons > 10);
```

Declared output fields can feed later calls in the same `exec`.

When a quick-index line ends in `-> ?`, the output shape is unknown. Return the
final tool call unchanged or save it for a bounded preview. Inspect it, then use
a later `exec` for field-dependent logic.

## Reuse data across cells

When a final object or array would exceed the output or model-result budget,
interactive `exec` and `wait` save it automatically when capacity permits. The
completed result contains
`value: { truncated: true, reference: { id, bytes, count, shape, preview, previewTruncated }, guidance }`.
Pass the reference `id` to `results.load(id)` in another cell. Small values
keep their ordinary shape; emitted `text` and `json` output is not saved
automatically.

Save a fetched result explicitly when later steps need it:

```javascript
const [shipmentTool] = await catalog.search("list shipments");
return await results.save(await shipmentTool({}));
```

Return this descriptor directly as the cell's output; the full value stays in
saved storage.

| Reference field    | Meaning                                                                         |
| ------------------ | ------------------------------------------------------------------------------- |
| `id`               | Pass to `results.load(id)` or `results.delete(id)`.                             |
| `bytes`            | Encoded JSON size.                                                              |
| `count`            | Top-level array length, object key count, or 1 for a scalar.                    |
| `shape`            | Sampled view of first, middle, and last items, with paths and nested lengths.   |
| `preview`          | Bounded string. Complete JSON for small values; sampled data for larger values. |
| `previewTruncated` | `true` when the preview is incomplete.                                          |

Sampled shapes are observations, not schemas. Sampling visits at most 128
nodes, five levels, and 16 keys per object, prioritizing the eight largest
arrays. Descriptors fit within 768 encoded JSON bytes. Load the original JSON
before processing full data:

```javascript
const shipments = await results.load("result_<id from the previous cell>");
return shipments.filter((shipment) => !shipment.paid).length;
```

Each load returns an independent copy. `await results.delete(id)` releases
capacity. Missing or expired references reject with a catchable error.
`API.read("results.d.ts")` documents the API; loaded data is typed `unknown`.

References expire when the current reply ends; never reuse ids from earlier
turns. They survive cell completion and `wait`, but not reply end, abort,
catalog replacement, permission changes, or Gateway restart. They are
snapshots: fetch again when current external state matters. The results store
holds at most 64 values within `min(memoryLimitBytes, maxSnapshotBytes)`
encoded JSON bytes (10 MiB by default). New saves fail when full; existing
references are never evicted. Headless execution does not save automatically.
If a reference cannot be delivered, the call still completes with an ordinary
truncation marker explaining that the full result was not retained.

## Recover from tool errors

Hidden catalog tools are not top-level model tools. In the embedded harness, a
direct call to a unique hidden name runs the tool without adding it to the
visible surface. For ambiguous names, use the quick-index callable or
`catalog.search(...)` inside `exec`; normalized names and MCP namespaces can
differ from the original tool name.

Thrown tool errors are catchable. Returned values may instead report failure.
Follow the tool's result contract, and inspect possible effects before retrying.
Thrown errors carry diagnostic fields: `code` is `input_contract`,
`output_contract`, `invalid_contract`, `invalid_input`, or `tool_error`;
`location` holds the guest call-site frames when available. `effectStatus` is
always `"unknown"` and never grants retry permission: a tool can throw an input
error after starting work.

```javascript
try {
  return await terminal({ action: "list" });
} catch (error) {
  return { status: "unavailable", error: error.message };
}
```

`output_contract` means the tool's response failed its declared output schema.
The error lists up to five validation details (each up to 256 UTF-8 bytes plus a
truncation marker) with field paths, such as `receipt.count: must be number`,
and omits the response body. Check current state before retrying.

Await every tool call or handle its rejection. An unhandled rejection, including
one from an unawaited call or timer callback, fails the cell.

Syntax errors are detected before execution; their message is bounded to 240
UTF-16 units. Syntax errors and uncaught nested tool failures become failed
`exec` or `wait` results. The model can read the error, correct its code, and
continue with the normal tool surface.

OpenClaw does not replay a failed program. Earlier calls may have changed
state, and a failed call may have partially applied. Inspect state and do not
repeat completed actions. This also applies after `wait` resumes a cell.

Every later call runs hooks and approvals again. Consumed voice confirmations
stay consumed. Cancellation, terminal tool outcomes, sandbox restrictions,
approval requirements, and policy denials behave as usual.

## Verify the active surface

To confirm the model payload shape, run the Gateway with targeted logging:

```bash
OPENCLAW_DEBUG_CODE_MODE=1 \
OPENCLAW_DEBUG_MODEL_TRANSPORT=1 \
OPENCLAW_DEBUG_MODEL_PAYLOAD=tools \
openclaw gateway
```

With Code Mode active, the logged tool names should be `exec` and `wait`.
`OPENCLAW_DEBUG_MODEL_PAYLOAD=full-redacted` also reports request shape and the
complete tool-name list; it never logs prompt, message, or tool content.

## Use Swarm for agent fan-out

[Swarm](/tools/swarm) adds `agents.run()`, `phase()`, and `log()` guest globals
for orchestrating concurrent sub-agents with normal JavaScript control flow.
Swarm is enabled by default; Code Mode activation is separate.

The Swarm globals, `API.read("agents.d.ts")`, and Swarm prompt hints appear only
when Swarm is enabled and the native OpenClaw `sessions_spawn` tool is in the
catalog and allowed for the run. An MCP tool with the same name does not
qualify. `agents.run()` does not require the standalone `agents_wait` tool;
direct low-level Swarm use requires both tools.

Set `tools.swarm: false` or `tools.swarm.enabled: false`, globally or under an
agent's `tools`, to opt out. Code Mode does not override that opt-out or grant
tools denied by policy.
