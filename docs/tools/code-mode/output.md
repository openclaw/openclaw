---
summary: "Declared output contracts for tool results and the guest output API"
title: "Code Mode output"
read_when:
  - You are declaring an outputSchema for a tool used in Code Mode
  - You need the text, json, and returned-value output rules
  - You are debugging a raw-first or shaped tool result
---

## Declared output contracts

A plugin tool can declare `outputSchema`, the shape of its JSON result
(`AgentToolResult.details`). Code Mode then shows that shape to the model, so one program can call
the tool and use its fields.

For a tool made with `defineToolPlugin`, declare the schema beside
`parameters`:

```typescript
import { defineToolPlugin } from "openclaw/plugin-sdk/tool-plugin";
import { Type } from "typebox";

const Shipment = Type.Object(
  {
    id: Type.String(),
    paid: Type.Boolean(),
    tons: Type.Number(),
  },
  { additionalProperties: false },
);

export default defineToolPlugin({
  id: "shipping",
  name: "Shipping",
  description: "Shipment tools.",
  tools: (tool) => [
    tool({
      name: "shipping_list",
      description: "List shipments.",
      parameters: Type.Object({}),
      outputSchema: Type.Array(Shipment),
      execute: async () => loadShipments(),
    }),
  ],
});
```

For `api.registerTool(...)` or a factory tool, put the same `outputSchema`
property on the returned `AnyAgentTool` object.

Rules for `outputSchema`:

- Describe the exact JSON `details` value, not the rendered `content`.
- Include every result that does not throw, including failures. Omit the schema if the result has no
  stable shape.
- Close objects with `{ additionalProperties: false }`. Open or very large schemas are not shown in the
  prompt, but remain readable through `API.read`.
- An invalid schema stops the tool from running. A result that does not match fails, after the tool has
  run.
- A tool blocked by OpenClaw can return `gated: true` and a `message` instead of its declared result.
- Schemas from MCP servers and clients are not trusted and never appear in the prompt.

These built-in tools declare their results: `agents_list`, `agents_wait`, `apply_patch`,
`automations`, `browser`, `conversations_list`, `conversations_send`, `conversations_turn`, `edit`,
`openclaw`, `process`, `read`, `screen`, `sessions_history`, `sessions_list`, `sessions_search`,
`sessions_send`, `session_status`, `suggest_task`, `terminal`, `web_fetch`, and `web_search`.

- `browser` text is wrapped as untrusted content. Keep the wrapper when you return it.
- A `process` list can fail. Check `result.status === "failed"` before you read `result.sessions`.
- `read` throws for a missing path unless you pass `optional: true`. Missing daily notes
  (`memory/YYYY-MM-DD.md`) return `not_found`.

Example that finds a conversation and sends a message in one cell:

```javascript
const listed = await conversations_list({ query: "build bot" });
const target = listed.conversations.find((item) => item.label === "Build bot");
if (!target) throw new Error("conversation not found");
return await conversations_send({
  conversationRef: target.conversationRef,
  message: "Build finished.",
});
```

`API.list("tools")` and `API.read("tools/<callableName>.d.ts")` return the full declaration of a tool.
If parts are `unknown`, use `describe({ includeRarelyNeededOutputSchema: true })` for the original
schema.

See [Tool plugins](/plugins/tool-plugins#output-contracts) for plugin authoring
details.

### MCP declarations

MCP tools are in the `MCP` namespace. Read their declarations through `API`:

```javascript
const files = await API.list("mcp");
const githubApi = await API.read("mcp/github.d.ts");

const issue = await MCP.github.createIssue({
  owner: "openclaw",
  repo: "openclaw",
  title: "Investigate gateway logs",
});

const snapshot = await MCP.chromeDevtools.takeSnapshot({ output: "markdown" });
const resource = await MCP.docs.resources.read({ uri: "memo://one" });
const prompt = await MCP.docs.prompts.get({
  name: "brief",
  arguments: { topic: "release" },
});
```

`(await API.read("mcp/<server>.d.ts")).content` contains compact declarations
inferred from MCP tool metadata:

```typescript
interface McpToolResult {
  content: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
}

interface McpResourcesListResult {
  resources: unknown[];
  nextCursor?: string;
}
interface McpResourcesReadResult {
  contents: unknown[];
}
interface McpPromptsListResult {
  prompts: unknown[];
  nextCursor?: string;
}
interface McpPromptsGetResult {
  messages: unknown[];
  description?: string;
}

declare namespace MCP.github {
  /** Return this TypeScript-style API header. */
  function $api(toolName?: string, options?: { schema?: boolean }): Promise<McpApiHeader>;

  /**
   * Create a GitHub issue.
   * @param owner Repository owner
   * @param repo Repository name
   * @param title Issue title
   */
  function createIssue(input: {
    owner: string;
    repo: string;
    title: string;
    body?: string;
  }): Promise<McpToolResult>;
}
```

For the original schema of one tool, use `MCP.<server>.$api("<tool>", { schema: true })`.

- Tool calls return `content`, and `structuredContent` and `isError` when the server provides them. A
  result with `isError: true` does not throw.
- `resources.list()` returns `resources`, `resources.read()` returns `contents`, `prompts.list()`
  returns `prompts`, and `prompts.get()` returns `messages`.
- `API.list(prefix?)` returns `{ files }`. `API.read(path)` returns
  `{ path, description, content, bytes }`.
- Arguments must be valid JSON. BigInts and cyclic values fail the call.

## Input-dependent outputs

If the result depends on a string input, such as `action`, add an
`x-openclaw-input-discriminator` annotation. It maps each input value to a branch of the union:

```typescript
import { Type } from "typebox";

const variants = Object.entries({
  list: Type.Object({ items: Type.Array(Type.String()) }, { additionalProperties: false }),
  status: Type.Object({ ready: Type.Boolean() }, { additionalProperties: false }),
});
const outputSchema = Type.Union(
  variants.map(([, schema]) => schema),
  {
    "x-openclaw-input-discriminator": {
      version: 1,
      inputProperty: "action",
      mapping: Object.fromEntries(variants.map(([value], index) => [value, index])),
    },
  },
);
```

Each branch must include every result for that input, including failures. The property can have any
name. OpenClaw then checks the result against the matching branch, and shows that branch to the model.
Missing or unmapped values use the full union.

A malformed annotation or an unsupported version stops the tool from running. Schemas with `$ref`,
`$dynamicRef`, or `$recursiveRef` use the full union.

## Output API

- `text(value)` adds text to the `output` array.
- `json(value)` adds structured data to the `output` array.
- The value that the program returns becomes `value`.

```typescript
type CodeModeOutput = { type: "text"; text: string } | { type: "json"; value: unknown };
```

Good to know:

- Await all values before you return them, for example
  `return await Promise.all(handles.map((tool) => tool.describe()));`.
- `Error` values keep their `name`, `message`, and custom JSON fields.
- Convert typed arrays with `Array.from(...)` and dates with `date.toISOString()`. `toJSON` methods are
  not called.
- The model may see a tool's own text instead of its JSON, when the text is shorter. The program always
  gets the JSON.

### Data limits

- **Tool results:** a cell gets each result in full, or the call fails with an error you can catch.
  Results that wait in the cell share 10 MiB by default (the smaller of `memoryLimitBytes` and
  `maxSnapshotBytes`). If a call fails for this reason, request less data or paginate.
- **Cell output:** `output` and the final value share `maxOutputBytes`. Larger output is shortened and
  has `truncated: true`, with a `prefix`, a `suffix`, and `omittedBytes`. The cell still counts as
  successful. Long errors end with `[error truncated]`.
- **Interactive cells also hit the model limit:** an interactive cell's output comes back as a tool
  result, so it is capped by the model's [Large tool results](/tools#large-tool-results) budget
  (16,000 characters below 100,000 context tokens, 32,000 from 100,000, and at most 64,000 from
  200,000). Whichever limit is smaller wins, so raising `maxOutputBytes` past that budget does not
  make interactive output longer. Headless cells have no model context window and use
  `maxOutputBytes` alone.
- **Large final values:** an interactive cell saves a large object or array automatically and returns
  `value: { truncated: true, reference, guidance }`. Load it in a later cell; see
  [Reuse data across cells](/tools/code-mode/quickstart#reuse-data-across-cells).
- **Binary data** is not supported. Send images and files with ordinary tools.

For small values that you need in later turns, use the
[session store](/tools/code-mode/guest-api#session-store).

## Related

- [Tool plugins](/plugins/tool-plugins)
- [Code Mode guest API](/tools/code-mode/guest-api)
- [Code Mode tool surface](/tools/code-mode/tool-surface)
