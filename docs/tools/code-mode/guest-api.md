---
summary: "Globals, catalog handles, MCP namespaces, and virtual API declarations inside guest code"
title: "Code Mode guest API"
read_when:
  - You are writing or reviewing guest JavaScript for Code Mode
  - You are reviewing the MCP namespace bridge or virtual API declarations
  - You need to read paginated file data from guest code
---

## Guest runtime API

The following TypeScript declarations document the guest API. Executable cells
use plain JavaScript without type annotations. Every `exec` starts a fresh
JavaScript context: variables and functions never carry over to another cell.
`wait` resumes the same cell.

```typescript
declare const catalog: ToolCatalog;
declare const MCP: Record<string, unknown>;
declare const namespaces: Record<string, unknown>;
declare const API: {
  list(prefix?: string): Promise<{
    files: Array<{ path: string; description?: string; bytes?: number }>;
  }>;
  read(path: string): Promise<{
    path: string;
    description?: string;
    content: string;
    bytes: number;
  }>;
};

declare function setTimeout(
  callback: (...args: unknown[]) => void,
  delay?: number,
  ...args: unknown[]
): number;
declare function clearTimeout(id: number): void;
declare function text(value: unknown): void;
declare function json(value: unknown): void;
declare function yield_control(reason?: string): Promise<void>;
declare function store(key: string, value: unknown): Promise<void>;
declare function load(key: string): Promise<unknown>;
```

`API.read(path)` returns a file record, not a string. The declaration text is
`(await API.read(path)).content`; for example,
`(await API.read("mcp/lab.d.ts")).content.match(/function\s+\w+/g)`.

`TextEncoder` and `TextDecoder` are available for local text and byte transforms.
Encoder and decoder instances survive `wait` under either executor. These APIs
provide local byte conversion, not filesystem, module, or network access.
Returned values still use the JSON-only bridge; emit decoded text or an array of
byte values rather than a binary attachment.

Module loading is unavailable. Direct `import()` and `require()` calls are
rejected before execution. In the Node executor, dynamic imports constructed
through `eval` or `Function` reject with the same module-access guidance and
can be caught inside the cell. Uncaught rejections fail the owning cell.

Cells cannot set `Error.prepareStackTrace` under either executor; `error.stack`
keeps the engine's default text.

`console.log`, `console.info`, `console.warn`, `console.error`, and
`console.debug` emit diagnostic text through the same ordered output channel as
`text` and `json`, not through host logs. They return `undefined`;
`console.error` does not throw. Non-log methods prefix their message with the
level, such as `[warn]`. Arguments are separated by spaces; printf-style tokens
like `%s` stay literal. Other Console API methods are not provided.

Console inspection is intentionally bounded rather than a Node/browser console
emulation. Strings are unquoted; objects and arrays use compact JSON-shaped
inspection of enumerable own properties, with an Error's own message included.
It does not invoke getters or custom `toJSON` methods. Cycles, accessors,
unawaited promises, and inspection failures get diagnostic placeholders. Each
call visits at most 100 values, 50 properties per object, and four object levels.
String values and keys retain up to 512 UTF-16 code units; a message retains up
to 4096, plus a truncation suffix, without splitting surrogate pairs.

Across all resumes, console entries have an additional conservative limit of
16,384 serialized JSON UTF-16 code units (less than 49,152 UTF-8 bytes). Once
full, a single `[console output truncated]` entry replaces the next message and
further console calls are ignored. The existing cumulative `maxOutputBytes`
and model-result caps still apply to console output together with `text`,
`json`, and the final value or error. Use explicit `text`/`json` with narrower
inputs when diagnostic inspection is insufficient.

Guest timers are bridged through the host, so they survive `wait` under either
executor and remain bounded by the Code Mode execution and continuation limits.
`clearTimeout` also cancels a timer created before an earlier suspension; this
applies to interactive Code Mode and headless automation scripts.

Every effective non-MCP tool is also installed as an async global function.
The run's Code Mode prompt includes a small set of final callable names
selected by fixed rules, along with compact input hints and trusted declared output hints.
Descriptions remain deferred so adversarial catalog prose cannot steer the
model. When that index omits a tool, call `catalog.search(...)`; its results are
callable functions.

The arrow in each quick-index line describes the callable function's value.
`-> Array<{ id: string }>` is a declared output hint; `-> ?` is output unknown.
For unknown outputs, return the value unchanged or return
`await results.save(value)` for a bounded preview. Observe the raw value or
preview before filtering or mapping in a later `exec`; do not feed guessed
fields into dependent logic in the same program. This also applies when a
declared-output read feeds a final `-> ?` call: return or save that final raw
value without wrapping it in a guessed answer shape.

`results.load(id)` returns a detached JSON copy for later cells in the current
reply, and `results.delete(id)` frees capacity. References expire when that
reply ends; never reuse ids from earlier turns. Use `store` for small values
needed later. Read `results.d.ts` through
`API.read` for types, limits, and lifetime, or see
[Reuse data across cells](/tools/code-mode/quickstart#reuse-data-across-cells).
Oversized final objects and arrays may return an automatic `value.reference`
instead of an unrecoverable display prefix; use its `id` with `results.load`.
Larger previews show explicitly sampled paths, counts, and observed shapes.
These samples are not schemas; load the original value before processing full data.

```typescript
type ToolCatalogMetadata = {
  callableName: string;
  toolName: string;
  label?: string;
  description: string;
  source: "openclaw" | "client" | "mcp";
  apiPath?: string;
  input?: string;
  output?: string;
};

type ToolCatalogHandle = ((input?: unknown) => Promise<unknown>) &
  ToolCatalogMetadata & {
    describe(options?: {
      includeRarelyNeededOutputSchema?: boolean;
    }): Promise<ToolCatalogDescription | McpCatalogDescription>;
    toJSON(): ToolCatalogMetadata;
  };
```

Returning `await catalog.search(...)` or `catalog.all()` serializes each
callable handle to this bounded metadata. Serialization does not call
`describe()` or start another bridge request; inside the same program, the
handle remains callable.

`input` is a bounded TypeScript-style signature for the common case. Use
the handle's `describe()` when the exact full schema is still needed. Client
entries use `input: "unknown"` so their untrusted schemas stay deferred until
`describe()`. `output` is
present only for a complete compact hint derived from a trusted OpenClaw core
or plugin `outputSchema`. MCP and client output-schema claims are not promoted
into this trusted catalog hint.

Plugin tools use `source: "openclaw"`; there is no separate `"plugin"` source
value. Search includes visible MCP tools using the same ranking and total result
limit as native tools. An MCP handle has `source: "mcp"`, a fully qualified
`callableName` such as `MCP.accounting.listInvoices`, the original MCP
`toolName`, and an `apiPath` such as `mcp/accounting.d.ts`. Its remote description
is limited to 512 UTF-16 code units without splitting surrogate pairs; input and
output hints remain absent.

Reading external metadata marks the cell even if the program returns only a
number. Returning or emitting a handle also exposes its metadata. An unused
search result leaves the cell unmarked.

Code Mode treats a local stdio tool with `openWorldHint: false` as closed-world.
Reading its description or discovering its declaration leaves the cell unmarked
when every tool in that declaration is closed-world and it contains no shared
server instructions. Client metadata, other MCP tools, and shared instructions
mark the cell as external. Later memory writes in that turn are then untrusted.

MCP handles invoke the existing namespace path with one object argument, including
its input defaults, policy checks, approvals, and native MCP result projection.
Their `describe()` returns the exact tool's `$api(method, { schema: true })`
header and schemas. A normalized method name takes precedence over a colliding
original tool name when selecting a `$api` declaration. Use
`(await API.read(handle.apiPath)).content` for the entire server's TypeScript
declaration. Search also accepts the fully qualified `callableName`.
`catalog.all()` continues to list only native and client handles; searching does
not add remote tools to that list or to the trusted quick index.

Full schema is loaded only on demand. Native and client `describe()` omits
`outputSchema` by default: `API.read("tools/<callableName>.d.ts")` already
renders the trusted output as a TypeScript declaration, and the raw schema can
cost tens of thousands of characters when returned. Pass
`{ includeRarelyNeededOutputSchema: true }` only when the original JSON Schema
is required, for example when declaration bounds leave the output `unknown`.

```typescript
type ToolCatalogDescription = Omit<ToolCatalogMetadata, "toolName"> & {
  name: string;
  parameters: unknown;
  outputSchema?: unknown;
};
```

MCP description shape:

```typescript
type McpCatalogDescription = {
  kind: "mcp_api";
  scope: "tool";
  server: { identifier: string; serverName: string };
  header: string;
  tools: unknown[];
  schemas: Record<string, unknown>;
  note: string;
};
```

Catalog helpers:

```typescript
type ToolCatalog = {
  search(query: string, options?: { limit?: number }): Promise<ToolCatalogHandle[]>;
  all(): readonly ToolCatalogHandle[];
};
```

`catalog.search(...)` returns a frozen array of callable handles, or an empty
array when no tools match. If the matching callable names exceed the available program-data
inbox capacity, search rejects with guidance to narrow the request.
It never silently substitutes an empty or partial match list. A narrower search
remains available after the error.

Exact callable spelling takes precedence over case-insensitive matching. Use a
handle's `callableName` to find that same tool when enabled names differ only in
capitalization.

Paired Gateway nodes are available through the `nodes` global:

```javascript
const available = await nodes.list();
const node = await nodes.get(available[0].id);
const status = await node.invoke("device.status");
```

`nodes.list()` returns paired node ids, names, platforms, connection state, and
advertised commands. The API declarations describe these fields and the node
handle methods. Command parameters and results remain `unknown` because each node
command defines its own payload; check the result before composing it. `nodes.get(idOrName)` resolves an exact id before a display
name and returns a handle with `id`, `name`, and `invoke(command, params?)`.
Invocation uses the normal `nodes` tool path, so pairing, command policy, scopes,
approvals, timeouts, hooks, and telemetry are unchanged. A handle includes
`listDir(path)` only when the node advertises `fs.listDir`, and that listing
omits files: use the normal shell `exec` tool with a node host for complete
directory contents. It does not include
`exec`: the generic nodes surface reserves `system.run` for the normal shell
`exec` tool with a node host.

Call quick-index globals directly, or use callable catalog handles when lookup
is needed:

```javascript
const content = await read({ path: "README.md" });

const [tool] = await catalog.search("...");
const result = await tool({ query: "OpenClaw" });

const [search] = await catalog.search("search the web", { limit: 1 });
const schema = await search.describe();
const hits = await search({ query: "OpenClaw code mode" });
```

Calling a native global or native catalog handle returns the normal tool's JSON `details`
value directly. When a tool marks its result `isError: true` and its details carry no
non-empty `message` or `error` string, the value includes the tool's text content
as `message`, so guest code and the model can see why the call failed. MCP handles
retain the native MCP result (`content`, optional `structuredContent`, and
optional `isError`). Exact catalog ids and raw `{ tool, result }` envelopes are
not guest-visible.

Native Gateway and sandbox exec workdir errors and foreground process failures
include their concise diagnostic in `message`, with command output in `aggregated`. Returned failures
remain values; thrown tool errors remain catchable.

A successful foreground `exec` returns exactly what the command wrote in
`aggregated`, so it is safe to parse. What OpenClaw has to say about the call is
in `warningText`: for example, that the command left a process running, with the
session ID to pass to `process`. The field is absent when there is nothing to report.

The `ls`, `find`, and `grep` tools include their bounded listing or search text
in `content`, including empty-result messages and truncation notices. Directory
pages retain `nextAfter`; search results retain their existing limit and
truncation metadata.

## File edits and multiline commands

Prefer the enabled `edit` or `apply_patch` tool for file changes instead of
nesting a Python replacement script inside JavaScript and a shell command.
Use the callable names in the current quick index.

If `read` returns `kind: "truncated"`, follow `continuation` and assemble all
pages before rewriting the file. A single page can still exceed half the file.

Host and sandbox `write` calls refuse to replace a regular file of at least
50 KiB with less than half its size in UTF-8 bytes. If you intend to replace
the whole file with a shorter version, pass `allowShrink: "intentional"` on
that call.

For shell commands, ordinary JavaScript strings cannot contain literal newlines.
Join command lines with `"\n"`; escape a backslash as `\\` inside each string:

```javascript
return await exec({
  command: ["printf '%s\\n' '$HOME'", "printf '%s\\n' '`literal` ${value}\\n'"].join("\n"),
});
```

This passes two command lines to the shell. The single-quoted shell arguments
keep `$HOME`, backticks, `${value}`, and the final `\n` literal; the format
argument `\n` is interpreted by `printf`. The JavaScript source goes in the
outer tool's JSON `code` string, with normal JSON escaping. Code Mode does not
unescape or repair JavaScript or change shell failure semantics. Check an edit
or command result before running dependent validation.

## Reading skill companions

Installed skills use `await skills.read(name)` for complete instructions.
For local Gateway skills, `await skills.read(name, "references/workflow.md")`
returns a text companion scoped to that skill's directory (256 KiB maximum).
Traversal, symlinks, hardlinks, and binary content are rejected. Restricted
placements remain instruction-only; see [skill reads](/tools/skills#search-installed-skills).

## Session store

Use `await store(key, value)` and `await load(key)` to keep small JSON values
across cells and turns in the same session, including Gateway restarts:

```javascript
await store("shipmentSummary", { unpaid: 3, totalTons: 42 });
```

In a later cell or turn:

```javascript
const summary = await load("shipmentSummary");
return summary;
```

Keys must be non-empty strings of at most 256 characters; invalid keys reject
with `TypeError`. Values use the normal bridge JSON normalization. Each
serialized value may use at most 256 KiB of encoded JSON, and all stored values
together may use at most 1 MiB. Exceeding either limit rejects with `RangeError`
and leaves the store unchanged. `await store(key, undefined)` deletes a key.
Catch a capacity error by `error instanceof RangeError` or
`error.code === "store_range"`, then store a summary or smaller value. If the
total is full, delete unneeded keys before retrying the write. For larger data
needed only in this reply, use `results.save(value)` instead. An uncaught
capacity error reports `invalid_input`; it does not automatically replay the
cell or commit that cell's pending writes.
`await load(key)` returns `undefined` when missing and otherwise returns a
detached copy; editing that copy does not change the saved value.

Writes are buffered per cell. Later loads in that cell see its pending writes,
including after `wait`. Writes become available to other cells only when the
cell settles `completed`. Failed, timed-out, aborted, expired, or disposed cells
discard their pending writes. If persistence fails, the cell remains completed
with a warning, and the run's projection stays unchanged. Verify the transcript
before relying on the write: an append error can occur after a durable commit.

The session transcript owns committed values. Forks and branches inherit only
the values on their own transcript path; compaction preserves them. Custom
store entries do not enter model context. Loading network-derived data carries
its provenance into the receiving cell's normal untrusted-content wrapper.

Both executors support these helpers in interactive cells with a bound session.
Headless cells reject store operations, as do cells without
an available session manager. Read `API.read("results.d.ts")` for the contract.

## Reading paginated file data

For text file pages, `read(...)` returns file text in `content`; filename-resolution
and pagination notices stay in the human-readable tool display, not the structured
file data. File text, including `.env` content, is not secret-masked. Check `kind` before parsing:
`"truncated"` means more data is available at `continuation`. Read that next page
with the same path and the returned `offset`, optional `cursor`, and optional
`limit`. Join line continuations with `"\n"`; append cursor continuations directly.
Do not strip display-notice patterns from file data: those strings may be actual
file contents. Each call still honors its explicit `limit`; if more file data
remains, the result is `"truncated"` and its continuation describes the next page.

Large local text reads stop after capturing a page. In a truncated result,
`truncation.totalLines` and `truncation.totalBytes` are absent until the reader
reaches EOF and can count the complete source and selection exactly. Use `continuation`, not a total
or a display notice, to request more data. Reads that reach EOF retain exact totals.

On Windows, files without a UTF-16 BOM choose UTF-8 or the system encoding from
the first 1 MiB. Every offset and page uses that same leading window. Invalid
bytes beyond the window no longer change the encoding of earlier text; they
use the selected decoder’s replacement behavior. BOM-marked UTF-16 and
non-Windows UTF-8 decoding are unchanged. Later offsets still require scanning
the preceding text, but a page never requires scanning the remainder of the file.
