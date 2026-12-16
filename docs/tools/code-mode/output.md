---
summary: "Declared output contracts for tool results and the guest output API"
title: "Code Mode output"
read_when:
  - You are declaring an outputSchema for a tool used in Code Mode
  - You need the text, json, and returned-value output rules
  - You are debugging a raw-first or shaped tool result
---

## Declared output contracts

OpenClaw tools can declare `outputSchema` for the structured value placed in
`AgentToolResult.details`. This is useful for Code Mode and Tool Search; it is
not a provider-native tool response schema and does not change direct tool
exposure.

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

Current built-in contracts include `agents_list`, `agents_wait`, `apply_patch`,
`automations`, `browser`, `conversations_list`, `conversations_send`, `conversations_turn`, `edit`,
`openclaw`, `process`, `read`, `screen`,
`sessions_history`, `sessions_list`, `sessions_search`, `sessions_send`,
`session_status`, `suggest_task`, `terminal`, `web_fetch`, and `web_search`.
Browser snapshot and text observations expose a bounded `text` string in the
structured result, including the untrusted browser-content wrapper. This makes
page prose and snapshot references available in guest cells without a separate
evaluate call. Preserve the wrapper when returning page content to the model;
`query`, `selector`, and `maxChars` narrow reads before wrapping.

`automations` declares scheduler status, paginated job summaries, full jobs,
run history, and action outcomes. A successful removal can include
`sessionCleanup: "pending"` when an active run still owns its session. The job is
already removed; session cleanup follows when that run ends.
`process` declares session listings, poll and
log output, input acknowledgments, and failures. Read their declarations through
`API.read("tools/automations.d.ts")` or `API.read("tools/process.d.ts")` before
composing results. Their declarations select outputs by the input `action`:
`automations({ action: "list" })` returns a job page, while `action: "status"`
returns scheduler status. A process list still includes its real failure outcome;
check `result.status === "failed"` before reading `result.sessions`. Declarative
and ordinary automation creation remain distinct possible `add` outcomes.

Exact passthroughs can reuse their owning protocol schema instead of
duplicating a model-only contract. For example, the conversation tools expose
the same Gateway result schemas used by `conversations.list`,
`conversations.send`, and `conversations.turn`; `web_fetch` owns a tool-local
schema whose hint exposes stable metadata, text, cache state, and nested spill
metadata; `web_search` declares its exact normalized results/answer/error/raw
union as a complete quick-index hint. Filesystem contracts return structured
read text, image, truncation, and optional-not-found outcomes; explicit edit
change state plus diff/patch data; and apply-patch path summaries. Missing
standard daily notes (`memory/YYYY-MM-DD.md`) return an optional `not_found`
result even when `optional` is omitted; other missing paths throw unless
`optional: true` is explicitly supplied. When the quick index declares the
fields, one cell can compose discovery and delivery without a separate
inspection turn:

```javascript
const listed = await conversations_list({ query: "build bot" });
const target = listed.conversations.find((item) => item.label === "Build bot");
if (!target) throw new Error("conversation not found");
return await conversations_send({
  conversationRef: target.conversationRef,
  message: "Build finished.",
});
```

The nested calls still use normal tool policy, hooks, and approvals. If a full
contract is exact but too large for the bounded quick index, it remains
available through the native declaration below and the arrow stays `-> ?`.

Full native-tool declarations are also available on demand through
`API.list("tools")` and `API.read("tools/<callableName>.d.ts")`, using the same
final callable names as discovery. These declarations are generated from the
effective input and trusted output schemas, not from the shortened quick index.
Native listing entries contain paths; `bytes` is available after `API.read`
generates the file. Files are not eagerly injected into every guest VM.
Unknown outputs and unsupported schema leaves remain `unknown`; client schemas
are not promoted into trusted declarations. Runtime validation remains the
source of truth for constraints TypeScript cannot express. Native declarations allow
omitting the input argument only when the effective schema accepts the empty
object used by runtime normalization; genuinely required inputs remain required.

Known output declarations describe intact normalized tool values. Program-data
admission rejects an oversized reply rather than substituting a successful
truncation marker. Declarations have
independent size, depth, and traversal bounds; use
`describe({ includeRarelyNeededOutputSchema: true })` for the original schema
when those bounds require an unknown type. Plain `describe()` omits
`outputSchema` to keep large schemas out of context. Reading declarations does not
execute tools or typecheck cells; they guide the agent's JavaScript composition.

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
  `details` after normal tool hooks and before a catalog call returns. An
  invalid schema cannot run the tool; a mismatch fails without printing the
  value.
- Host-owned execution refusals are outside the tool's output contract. A
  turn-authority gate returns guidance with `gated: true` and a `message` in
  Code Mode, without running the tool or throwing a call error. Policy blocks
  retain their existing call-error behavior for tools with declared outputs.
  Tool-authored lookalike fields do not bypass output validation.
- Compact hints follow fixed rules and size limits. `API.read` declarations
  render the full trusted schema when the compact hint is insufficient.
- Installed plugin code is already trusted local code. Remote MCP and client
  metadata remains untrusted and cannot opt into these quick-index hints.

See [Tool plugins](/plugins/tool-plugins#output-contracts) for plugin authoring
details.

MCP catalog entries stay under the generated `MCP` namespace. Task-oriented
`catalog.search(...)` also returns MCP handles that invoke the same namespace
path and identify its declaration file. MCP entries remain absent from bare
globals, `catalog.all()`, and the trusted quick index. TypeScript-style declaration
files are available through the read-only `API` virtual file surface, so agents
can inspect MCP signatures without adding MCP schemas to the prompt:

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

Dictionary inputs retain their value types. Nullable enums and fields marked
`nullable: true` include `null`, unless an explicit enum excludes it.
Top-level fields with defaults may be omitted from calls.
These declarations approximate JSON Schema; for constraints that TypeScript
cannot express, inspect the original schema with
`MCP.<server>.$api("<tool>", { schema: true })`.

MCP tool calls return their original JSON-safe content blocks, including block
annotations and block-level `_meta`, plus top-level `structuredContent` and
`isError` when provided. Top-level MCP `_meta` and private app metadata never
enter the guest. An MCP application failure with `isError: true` still resolves
as a result, so guest code can inspect and recover from it. Resource and prompt
operations instead return their native MCP shapes: `resources.list()` returns
`resources`, `resources.read()` returns `contents`, `prompts.list()` returns
`prompts`, and `prompts.get()` returns `messages` with an optional `description`.

Declaration files are virtual, not written under the workspace or state
directory. For each code-mode `exec` call, OpenClaw builds the run-scoped tool
catalog, keeps the visible MCP entries, renders `mcp/index.d.ts` plus one
`mcp/<server>.d.ts` per visible server, and injects that small read-only table
into the selected executor's worker. Guest code sees only the `API` object:
`API.list(prefix?)` returns `{ files }` with file metadata and `API.read(path)`
returns `{ path, description, content, bytes }`. The `content` field holds the
declaration text. Unknown paths and `.`/`..` segments are rejected.

This keeps large MCP schemas out of the model prompt: the agent learns the
virtual API exists from the `exec` tool description, reads only the needed
declaration file, then calls `MCP.<server>.<tool>()` with one object argument.
`MCP.<server>.$api()` remains available as an inline fallback for a
single-tool schema response inside the program.

The guest runtime never sees host objects directly. Inputs and outputs cross
the bridge as JSON-compatible values with explicit size caps.

Tool arguments and values passed to `results.save` or `store` must serialize to JSON
(except `store(key, undefined)`, which deletes the key).
BigInts, cycles, and throwing serialization hooks fail the affected call instead
of silently replacing its data. Catch the error and convert the value explicitly;
existing saved results remain unchanged.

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

Assign this schema to the tool's existing `outputSchema` property. Each branch
must include every non-throwing outcome for that input value, including failures.
The complete union and selector come from those same branches. The annotation
does not change input validation or authorize an operation.

Generated declarations select the corresponding result for a literal input.
A union of input values returns the union of their results. Missing, broad, or
unmapped values retain the complete output union. The property can have any name;
`action` is the convention used by `automations` and `process`.

Catalog execution compiles the complete schema before dispatch. Results must
satisfy the actual prepared input's branch and the original caller's advertised
branch when a hook changes the selector. Compatible rewrites and default/alias
preparation still work; an incompatible result cannot reach code typed for the
original operation. Root JSON Schema constraints remain intact. Schemas containing `$ref`,
`$dynamicRef`, or `$recursiveRef`, or exceeding bounded structural inspection,
retain their original umbrella validation and declaration. This preserves recursive
reference semantics. Generated comments identify this conservative fallback.
Action declarations also share the original 32,768-character output allowance; oversized
specializations fall back to the bounded umbrella declaration. These fallbacks do
not affect the action-specific `automations` and `process` contracts.

The serialized schema contains ordinary `anyOf` branches and the annotation
`x-openclaw-input-discriminator` with `{ version: 1, inputProperty, mapping }`.
The mapping associates string values with branch indexes. Keep the
union and mapping together; do not update one independently. SDK static metadata
and catalog descriptions preserve the annotation. Hosts that do not support it
retain the ordinary union. Supporting hosts reject malformed annotations and
unsupported versions before executing the tool. Unsupported declaration shapes
remain `unknown`; the annotation does not bypass schema checks or type limits.

## Output API

- `text(value)` appends human-readable output to the `output` array.
- `json(value)` appends a structured output item after JSON-compatible
  serialization.
- The guest code's final returned value becomes `value` in a `completed`
  result.

```typescript
type CodeModeOutput = { type: "text"; text: string } | { type: "json"; value: unknown };
```

Await async values before emitting them or returning arrays or plain objects that
contain them. Unawaited Promises appear as a diagnostic string with `await` and
`Promise.all` guidance. For example, use
`return await Promise.all(handles.map((tool) => tool.describe()));` to return tool
descriptions. Output serialization does not await nested Promises for you.

Handled `Error` values retain their `name`, `message`, and JSON-compatible
enumerable custom fields in `text(...)`, `json(...)`, and returned arrays or
plain objects. Error-specific `toJSON` methods are not invoked. This includes
rejected reasons from `Promise.allSettled(...)`. Handling an error does not fail
the cell; uncaught errors still produce a failed result.

Returned values and `json(...)` output preserve literal JSON keys such as
`__proto__`. Number-valued typed arrays preserve their numeric elements in
indexed JSON objects; use `Array.from(...)` when you want a JSON array. Final
returned values do not invoke custom `toJSON` methods. Convert special values
explicitly, such as returning `date.toISOString()` for a date string.

In model-facing text, a returned or emitted tool value renders as that tool's own
recorded text. Text is recorded only when it is nonempty, smaller than the
value's JSON, contains any `aggregated` output from the value, fits the cell's
1 MiB recorded-text budget, and matches the text of every earlier call that
returned an equal value. Otherwise, including when equal values came with
different texts, the value stays JSON. An array whose every element
is an object or array matching a recorded tool value, such as
`await Promise.all([exec(a), exec(b)])`, renders as numbered plain-text blocks
when those blocks are no larger than the array's JSON. Each block starts with a
one-line header: the tool name, the executed `title` or first `command` line, and
the exit code and duration when the result reports them. Repeated calls that
return an equal value and text keep their label when their rendered headers
match; when those headers conflict, the blocks show only the number. Arrays with
any other element and other structured data stay JSON. The guest always receives
the JSON value.

Final value conversion runs within the cell. Output and tool calls created by
property getters follow the ordinary settlement and suspension rules before
the cell completes.

Nested tool data and model-visible output have separate limits. A successful
bridge reply reaches the guest as its complete normalized JSON value, or its
promise rejects with a catchable program-data resource error. The transport
never substitutes a successful truncation marker. This also applies to catalog
discovery and whole applicable skill instructions: intact or explicitly refused.

Each cell has an aggregate pending-reply inbox of
`min(memoryLimitBytes, maxSnapshotBytes)` encoded UTF-8 bytes: 10 MiB by default,
up to 256 MiB under the existing configuration clamps. Successful values and
bounded tool errors consume this allowance when they settle, before retention.
The allowance spans inline execution and every wait; it is reusable after the
host and worker release delivered replies, not a cumulative pagination quota.
On saturation, a fixed, bounded failure diagnostic remains available without
retaining tool data; these control replies are bounded by pending-call slots.
Cancellation and expiry close admission and release undelivered replies.

This is an additional logical host-data allowance, not a total RSS limit or a
guarantee that large data can be suspended. Executor memory limits and QuickJS
whole-VM snapshot limits still apply; worker handoff and JSON conversion can temporarily
retain additional copies. Narrow or paginate requests after an admission error.

Output order matches guest calls. Cumulative guest output and the final value
or failure diagnostic still share one `maxOutputBytes` serialized UTF-8 budget
across all waits. Oversized errors retain their leading cause and end with
`[error truncated]`; truncation does not turn a failure into success. For
successful emitted or returned output that exceeds this budget, OpenClaw returns a bounded value
with `truncated: true`, UTF-8-safe `prefix` and `suffix`, `omittedBytes`, and guidance to
rerun with narrower arguments. Treat that marker as a successful partial result:
reduce the search scope, paginate, select fewer files, or return a smaller
projection. Non-serializable values are converted to plain strings or errors;
binary values are not supported. Images and files travel through ordinary
OpenClaw tools, not through the code-mode bridge.

When later cells need the full data, return `await results.save(value)` instead
of emitting the value. The bounded reference preview is separate from the
complete saved JSON; `results.load(id)` lets later code select a smaller
projection without refetching. See
[Reuse data across cells](/tools/code-mode/quickstart#reuse-data-across-cells)
for limits. References expire when the current reply ends; never reuse ids from
earlier turns. Use `await store(key, value)` and `await load(key)` for small JSON
values needed across turns and restarts in the same session; see the
[session store](/tools/code-mode/guest-api#session-store).

Interactive `exec`/`wait` also preserve an oversized final object or array
automatically when their final display projection would truncate it. A saved
result uses `value: { truncated: true, reference, guidance }`, with the same
descriptor returned by `results.save`. Its identity remains complete when
emitted output competes for space; preview text and sampled shapes may shrink.
If even the identity cannot fit, the new save is released and the completed
result explains that retention was unavailable. Capacity or data-allowance
failures likewise preserve the original successful truncation semantics,
without evicting earlier references. Small values, plain strings, emitted
output, failures, and headless execution retain their
ordinary output behavior.

Marker prefixes and omitted-byte counts describe the original compact JSON after
normalization, including array brackets, separators, and JSON escaping. Ordinary
output is delivered incrementally. An unchanged cumulative summary is not repeated;
new output or a changed final-value/error reservation can produce a replacement
summary of that same original output.

Model-facing `exec` and `wait` results also fit the effective model's per-result
context and persistence limits. OpenClaw reserves the complete result envelope,
including status, continuation, diagnostics, and JSON formatting,
using the same compact representation for budget fitting and delivery before
projecting output from its retained original source. Network-derived
results retain the untrusted-content wrapper and its smaller content limit.
These limits do not reduce the nested tool's byte allowance. Headless execution
and low-level controls without model context retain their byte-only allowance
(with the existing security wrapper limit for network-derived control output).

This protects fresh results; it is not an archival JSON guarantee. Later
aggregate reduction, cache-TTL pruning, and replay into a smaller model may
still shorten or replace historical tool text. Already-sent results stay
unchanged during ordinary continuation. Conventional tools keep their own text
and image formats: a declared output schema describes `details`, not model-visible
text. The file-read producer reserves its exact paging footer within the same
model limits. Oversized skill instructions page through that same continuation
rather than being silently served in part.
