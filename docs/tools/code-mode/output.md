---
summary: "Declared output contracts for tool results and the guest output API"
title: "Code Mode output"
read_when:
  - You are declaring an outputSchema for a tool used in Code Mode
  - You need the text, json, and returned-value output rules
  - You are debugging a raw-first or shaped tool result
---

## Declared output contracts

OpenClaw tools can declare `outputSchema` for the structured value in
`AgentToolResult.details`. Code Mode and Tool Search use it; it is not a
provider-native response schema and does not change direct tool exposure.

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

Built-in contracts: `agents_list`, `agents_wait`, `apply_patch`,
`automations`, `browser`, `conversations_list`, `conversations_send`,
`conversations_turn`, `edit`, `openclaw`, `process`, `read`, `screen`,
`sessions_history`, `sessions_list`, `sessions_search`, `sessions_send`,
`session_status`, `suggest_task`, `terminal`, `web_fetch`, and `web_search`.

Notes on specific contracts:

- `browser` snapshot and text observations include a bounded `text` string
  with the untrusted browser-content wrapper. Keep the wrapper when returning
  page content to the model; `query`, `selector`, and `maxChars` narrow reads.
- `automations` and `process` select their output by the input `action`:
  `automations({ action: "list" })` returns a job page, `action: "status"`
  returns scheduler status. Read `API.read("tools/automations.d.ts")` or
  `API.read("tools/process.d.ts")` before composing results. A successful
  automation removal can include `sessionCleanup: "pending"` when an active run
  still owns its session; cleanup follows when that run ends. A process list can
  fail: check `result.status === "failed"` before reading `result.sessions`.
- Conversation tools reuse the Gateway result schemas of `conversations.list`,
  `conversations.send`, and `conversations.turn`. `web_fetch` exposes metadata,
  text, cache state, and spill metadata; `web_search` declares its normalized
  results/answer/error/raw union.
- Filesystem contracts return read text, image, truncation, and optional
  not-found outcomes; edit change state plus diff/patch data; and apply-patch
  path summaries. Missing daily notes (`memory/YYYY-MM-DD.md`) return
  `not_found` even without `optional`; other missing paths throw unless
  `optional: true` is set.

When the quick index declares the fields, one cell can discover and deliver:

```javascript
const listed = await conversations_list({ query: "build bot" });
const target = listed.conversations.find((item) => item.label === "Build bot");
if (!target) throw new Error("conversation not found");
return await conversations_send({
  conversationRef: target.conversationRef,
  message: "Build finished.",
});
```

Nested calls still use normal policy, hooks, and approvals. A contract too
large for the quick index stays `-> ?` but is available as a full declaration.

`API.list("tools")` and `API.read("tools/<callableName>.d.ts")` return full
native-tool declarations generated from the input and trusted output schemas.
Listing entries have paths; `bytes` appears after `API.read`. Unknown outputs
and unsupported schema parts stay `unknown`, and client schemas are never
promoted. Runtime validation remains authoritative. The input argument is
optional only when the schema accepts an empty object. When declaration size or
depth bounds force `unknown`, use
`describe({ includeRarelyNeededOutputSchema: true })` for the original schema.
Reading declarations does not run tools or typecheck cells.

The contract rules are strict:

- Describe the exact JSON-compatible `details` value, not rendered `content`
  blocks or a provider envelope.
- Include every non-throwing success or error variant. Omit `outputSchema` when
  the tool has no stable structured result.
- Close object layers with `{ additionalProperties: false }` for a complete
  quick-index hint. Open, oversized, or otherwise partial schemas stay
  available through `API.read` declarations but do not enable one-turn field
  use.
- OpenClaw compiles the schema before running the tool, then validates final
  `details` after tool hooks. An invalid schema prevents the tool from running;
  a mismatch fails without printing the value.
- Host refusals are outside the output contract. A turn-authority gate returns
  guidance with `gated: true` and a `message` without running the tool. Policy
  blocks still throw call errors. Tool-authored lookalike fields do not bypass
  validation.
- Remote MCP and client metadata is untrusted and cannot opt into quick-index
  hints.

See [Tool plugins](/plugins/tool-plugins#output-contracts) for plugin authoring
details.

### MCP declarations

MCP tools stay under the generated `MCP` namespace and out of bare globals,
`catalog.all()`, and the quick index; `catalog.search(...)` also returns MCP
handles. Read TypeScript-style declarations through the read-only `API`
surface instead of adding MCP schemas to the prompt:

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

Dictionary inputs keep their value types. Nullable enums and `nullable: true`
fields include `null` unless an explicit enum excludes it. Top-level fields with
defaults may be omitted. For constraints TypeScript cannot express, read the
original schema with `MCP.<server>.$api("<tool>", { schema: true })`.

MCP tool calls return JSON-safe content blocks (with block annotations and
block-level `_meta`), plus `structuredContent` and `isError` when provided.
Top-level `_meta` and private app metadata never reach the guest. A result with
`isError: true` still resolves, so guest code can recover. `resources.list()`
returns `resources`, `resources.read()` returns `contents`, `prompts.list()`
returns `prompts`, and `prompts.get()` returns `messages` with an optional
`description`.

Declaration files are virtual and built per `exec` from the visible MCP
entries: `mcp/index.d.ts` plus one `mcp/<server>.d.ts` per server.
`API.list(prefix?)` returns `{ files }`; `API.read(path)` returns
`{ path, description, content, bytes }`. Unknown paths and `.`/`..` segments
are rejected. `MCP.<server>.$api()` remains an inline fallback for one tool's
schema.

Guest code never sees host objects. Values cross the bridge as JSON with size
caps. Tool arguments and values passed to `results.save` or `store` must
serialize to JSON (`store(key, undefined)` deletes the key). BigInts, cycles,
and throwing serialization hooks fail the call; existing saved results are
unchanged.

## Input-dependent outputs

Tools whose output depends on a string input property can annotate their existing
`outputSchema` using standard TypeBox or JSON Schema APIs. Derive the union and
mapping from the same variants:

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

Assign this schema to the tool's `outputSchema`. Each branch must include every
non-throwing outcome for that input value, including failures. The annotation
does not change input validation or authorize an operation.

Generated declarations select the matching result for a literal input. A union
of input values returns the union of results; missing, broad, or unmapped values
get the full union. The property can have any name; `automations` and `process`
use `action`.

Results must match the branch of the actual prepared input and, when a hook
changes the selector, the caller's original branch. Schemas with `$ref`,
`$dynamicRef`, or `$recursiveRef`, or beyond bounded inspection, keep umbrella
validation and declaration. Action declarations share the 32,768-character
output allowance; oversized specializations fall back to the umbrella
declaration.

The serialized schema holds ordinary `anyOf` branches plus
`x-openclaw-input-discriminator` with `{ version: 1, inputProperty, mapping }`,
mapping string values to branch indexes. Keep the union and mapping together.
Hosts without support see the ordinary union; supporting hosts reject malformed
annotations and unsupported versions before running the tool.

## Output API

- `text(value)` appends human-readable output to the `output` array.
- `json(value)` appends a structured output item after JSON-compatible
  serialization.
- The guest code's final returned value becomes `value` in a `completed`
  result.

```typescript
type CodeModeOutput = { type: "text"; text: string } | { type: "json"; value: unknown };
```

Await async values before emitting or returning them; serialization does not
await nested Promises. Unawaited Promises render as a diagnostic string with
`await` and `Promise.all` guidance, for example
`return await Promise.all(handles.map((tool) => tool.describe()));`.

Handled `Error` values keep their `name`, `message`, and JSON-compatible custom
fields in `text(...)`, `json(...)`, and returned values, including rejections
from `Promise.allSettled(...)`. Handling an error does not fail the cell.

Returned values and `json(...)` keep literal keys such as `__proto__`. Typed
arrays become indexed JSON objects; use `Array.from(...)` for a JSON array.
Custom `toJSON` methods are not invoked on final values; convert explicitly,
such as `date.toISOString()`.

In model-facing text, a returned or emitted tool value renders as that tool's
own recorded text when that text is nonempty, smaller than the JSON, contains
any `aggregated` output, fits the cell's 1 MiB recorded-text budget, and matches
earlier calls that returned an equal value. Otherwise it stays JSON. An array of
such values, such as `await Promise.all([exec(a), exec(b)])`, renders as
numbered text blocks with a header naming the tool, the `title` or first
`command` line, and the exit code and duration when reported. The guest always
receives the JSON value.

### Data limits

A nested tool reply reaches the guest as its complete JSON value, or the
promise rejects with a catchable program-data error. The bridge never
substitutes a truncated success. This includes catalog discovery and skill
instructions.

Each cell has a pending-reply inbox of `min(memoryLimitBytes, maxSnapshotBytes)`
encoded bytes: 10 MiB by default, up to 256 MiB under the config clamps. It
spans inline execution and every wait, and frees space as replies are
delivered. It is not an RSS limit; executor memory and QuickJS snapshot limits
still apply. Narrow or paginate requests after an admission error.

Guest output and the final value or error share one `maxOutputBytes` budget
across all waits, in call order. Oversized errors keep their leading cause and
end with `[error truncated]`. Oversized successful output returns a bounded
value with `truncated: true`, UTF-8-safe `prefix` and `suffix`, `omittedBytes`,
and guidance. Treat it as a successful partial result: narrow the scope,
paginate, or return a smaller projection. Prefix and byte counts describe the
original compact JSON. Binary values are not supported; images and files travel
through ordinary tools.

When later cells need the full data, return `await results.save(value)`; see
[Reuse data across cells](/tools/code-mode/quickstart#reuse-data-across-cells).
Interactive cells also save an oversized final object or array automatically,
returning `value: { truncated: true, reference, guidance }`. If the reference
cannot fit or capacity is full, the result explains that retention was
unavailable. For small values across turns, use the
[session store](/tools/code-mode/guest-api#session-store).

Model-facing `exec` and `wait` results also fit the model's per-result context
and persistence limits, including the result envelope. Network-derived results
keep the untrusted-content wrapper and its smaller limit. Headless execution
keeps byte-only limits. Later history reduction, cache-TTL pruning, or replay
into a smaller model can still shorten historical tool text.
