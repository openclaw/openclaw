---
summary: "Enable OpenClaw Code Mode, override one model, and recover from tool errors"
title: "Code Mode quickstart"
read_when:
  - You want to enable OpenClaw code mode for an agent run
  - You need the per-agent or per-model override example
  - A code-mode tool call failed and you need the recovery steps
---

## Enable code mode

By default (`"auto"`), Code Mode turns on only for models marked as preferred. You do not need to
configure anything. See the
[model list](/tools/code-mode/configuration#shipped-preferred-models).

To change it, use **Settings → Agents → Agent defaults → Tools → Code Mode**. There, On means
`"auto"`. Changes apply to future agent runs without a Gateway restart. In config:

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

Set `codeMode: false` to turn it off.

The default Node executor is not a security boundary. For isolated execution, set
`tools.codeMode.executor: "quickjs"`. Read [Code Mode executors](/tools/code-mode/executors) before you
choose.

If you use sandboxed agents with MCP servers, also allow the MCP plugin in the sandbox:
`tools.sandbox.tools.alsoAllow: ["bundle-mcp"]`. See
[MCP and plugin tools in the sandbox](/gateway/config-tools#mcp-and-plugin-tools-inside-sandbox-tool-policy).

To change executor or limits, use the object form. Include `enabled`; without it, Code Mode is off:

```json5
{
  tools: {
    codeMode: {
      enabled: true,
      executor: "quickjs",
      timeoutMs: 10000,
    },
  },
}
```

See [Code Mode configuration](/tools/code-mode/configuration) for all fields.

## Override one model

Set `codeMode: true` or `codeMode: false` on an exact `provider/model` entry. The value must be a
boolean; `"auto"` is only for global and per-agent settings. Wildcard entries such as `"openai/*"`
cannot set `codeMode`.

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

This turns Code Mode on for the model, except on the `research` agent. `agentRuntime.id: "openclaw"`
is needed because OpenAI models usually run on Codex, which OpenClaw Code Mode does not control.

OpenClaw uses the first of these that is set:

1. `agents.entries.<agent>.models["provider/model"].codeMode`
2. `agents.entries.<agent>.tools.codeMode.enabled` (or its shorthand)
3. `agents.defaults.models["provider/model"].codeMode`
4. `tools.codeMode.enabled` (or its shorthand)

In the Control UI, open **Settings → Agents → Agent defaults**, show **Advanced** settings, and find
**Models**. Each model has a **Code Mode** selector: **Default**, **On**, or **Off**. For one agent,
use **Agent List**, then **Agent Model Overrides**.

## What the model does

The model writes a program that finds a tool, calls it, and works with the result:

```javascript
const [shipmentTool] = await catalog.search("list shipments");
const shipments = await shipmentTool({});
return shipments.filter((shipment) => !shipment.paid && shipment.tons > 10);
```

Each `exec` starts with fresh variables. To keep small values across cells and turns, use the
[session store](/tools/code-mode/guest-api#session-store).

If the prompt shows `-> ?` for a tool, its result shape is unknown. The model should return or save the
result first, look at it, and use its fields in a later `exec`.

## Reuse data across cells

If the final object or array is too large, `exec` and `wait` save it and return a reference:
`value: { truncated: true, reference: { id, bytes, count, shape, preview, previewTruncated }, guidance }`.

You can also save a result yourself when later steps need it:

```javascript
const [shipmentTool] = await catalog.search("list shipments");
return await results.save(await shipmentTool({}));
```

| Reference field    | Meaning                                                                         |
| ------------------ | ------------------------------------------------------------------------------- |
| `id`               | Pass to `results.load(id)` or `results.delete(id)`.                             |
| `bytes`            | Encoded JSON size.                                                              |
| `count`            | Top-level array length, object key count, or 1 for a scalar.                    |
| `shape`            | Sampled view of first, middle, and last items, with paths and nested lengths.   |
| `preview`          | Bounded string. Complete JSON for small values; sampled data for larger values. |
| `previewTruncated` | `true` when the preview is incomplete.                                          |

`shape` is a sample, not a schema. Load the full value before you process it:

```javascript
const shipments = await results.load("result_<id from the previous cell>");
return shipments.filter((shipment) => !shipment.paid).length;
```

- References expire when the reply ends. Do not reuse ids from earlier turns.
- They are snapshots. Fetch again when you need current data.
- At most 64 values and 10 MiB by default can be saved. When full, new saves fail. Free space with
  `await results.delete(id)`.
- A missing or expired reference gives an error you can catch.

## Recover from tool errors

<Warning>
OpenClaw does not repeat or undo a failed program. Earlier calls may have changed something, and the
failed call may have partly worked. Check the current state before you retry, and do not repeat
completed actions such as sending a message.
</Warning>

Await every tool call. A tool error that is not caught fails the cell. The model can read the error, fix
its program, and continue:

```javascript
try {
  return await terminal({ action: "list" });
} catch (error) {
  return { status: "unavailable", error: error.message };
}
```

Thrown errors have a `code`: `input_contract`, `output_contract`, `invalid_contract`, `invalid_input`,
or `tool_error`. `effectStatus` is always `"unknown"`, so never use an error code as permission to retry.

`output_contract` means the tool ran, but its result did not match its declared shape. The message names
the fields, such as `receipt.count: must be number`.

Some tools return a failure instead of throwing. Check the result as well.

## Verify the active surface

To see which tools the model gets, run the Gateway with extra logging:

```bash
OPENCLAW_DEBUG_CODE_MODE=1 \
OPENCLAW_DEBUG_MODEL_TRANSPORT=1 \
OPENCLAW_DEBUG_MODEL_PAYLOAD=tools \
openclaw gateway
```

With Code Mode active, the log lists `exec`, `wait`, and any tools that stay directly visible. For more
debug options, see [Debugging](/tools/code-mode/troubleshooting#debugging).

## Use Swarm for agent fan-out

[Swarm](/tools/swarm) lets a program run several sub-agents at once with `agents.run()`, `phase()`, and
`log()`. It is on by default and needs the `sessions_spawn` tool to be allowed for the run.

To turn it off, set `tools.swarm: false`, globally or under an agent's `tools`.

## Related

- [Code Mode](/tools/code-mode)
- [Code Mode configuration](/tools/code-mode/configuration)
- [Code Mode troubleshooting](/tools/code-mode/troubleshooting)
