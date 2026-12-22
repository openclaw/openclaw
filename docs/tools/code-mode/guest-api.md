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

`API.read(path)` returns a file record; the declaration text is
`(await API.read(path)).content`, for example
`(await API.read("mcp/lab.d.ts")).content.match(/function\s+\w+/g)`.

`TextEncoder` and `TextDecoder` are available for local text and byte
transforms, and survive `wait`. Results still cross a JSON-only bridge: return
decoded text or an array of byte values, not a binary attachment.

Module loading is unavailable. `import()` and `require()` are rejected before
execution. In the Node executor, dynamic imports built through `eval` or
`Function` reject with the same guidance and can be caught. Cells cannot set
`Error.prepareStackTrace`; `error.stack` keeps the engine default.

`console.log`, `info`, `warn`, `error`, and `debug` write diagnostic text to
the same ordered output channel as `text` and `json`, not host logs. They
return `undefined`. Non-log methods prefix the level, such as `[warn]`.
Arguments are joined by spaces; printf tokens like `%s` stay literal. Other
Console methods are not provided.

Console inspection is bounded. Strings are unquoted; objects and arrays render
as compact JSON of enumerable own properties, plus an Error's message. Getters
and `toJSON` are not invoked; cycles, accessors, unawaited promises, and
failures get placeholders. Each call visits at most 100 values, 50 properties
per object, and four levels. Strings and keys keep up to 512 UTF-16 code units;
a message keeps up to 4096 plus a truncation suffix. Across all resumes, console
entries are capped at 16,384 serialized JSON UTF-16 code units; after that one
`[console output truncated]` entry appears and later calls are ignored.
`maxOutputBytes` and model-result caps also apply.

Guest timers run through the host, so they survive `wait` and stay within Code
Mode limits. `clearTimeout` also cancels a timer created before an earlier
suspension, in interactive and headless scripts.

Every effective non-MCP tool is installed as an async global function. The
prompt lists a small set of callable names with compact input hints and
trusted output hints. Descriptions stay deferred so catalog prose cannot steer
the model. When the index omits a tool, call `catalog.search(...)`; its results
are callable.

The arrow in each quick-index line describes the function's value.
`-> Array<{ id: string }>` is a declared output hint; `-> ?` is unknown. For
unknown outputs, return the value unchanged or return
`await results.save(value)` for a bounded preview, then filter or map it in a
later `exec`. This also applies when a declared-output read feeds a final `-> ?`
call.

`results.load(id)` returns a detached JSON copy within the current reply, and
`results.delete(id)` frees capacity. Oversized final objects and arrays may
return an automatic `value.reference`; use its `id` with `results.load`. See
[Reuse data across cells](/tools/code-mode/quickstart#reuse-data-across-cells)
or `API.read("results.d.ts")`.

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

Returning `await catalog.search(...)` or `catalog.all()` serializes each handle
to this metadata without calling `describe()`. Inside the program, handles stay
callable.

`input` is a bounded TypeScript-style signature; call `describe()` for the full
schema. Client entries use `input: "unknown"` until `describe()`. `output` is
present only for a complete hint from a trusted OpenClaw core or plugin
`outputSchema`; MCP and client output schemas are never promoted.

Plugin tools use `source: "openclaw"`. Search ranks visible MCP tools with
native tools under the same result limit. An MCP handle has `source: "mcp"`, a
fully qualified `callableName` such as `MCP.accounting.listInvoices`, the
original `toolName`, and an `apiPath` such as `mcp/accounting.d.ts`. Its
description is limited to 512 UTF-16 code units; input and output hints are
absent.

Reading external metadata marks the cell as containing external content, even
if the program returns only a number. Returning or emitting a handle also
exposes its metadata. An unused search result does not mark the cell. A local
stdio MCP tool with `openWorldHint: false` is closed-world: reading its
declaration leaves the cell unmarked when every tool in that declaration is
closed-world and it has no shared server instructions. Marking the cell taints
the current turn.

MCP handles call the namespace path with one object argument, including input
defaults, policy, approvals, and native MCP results. Their `describe()` returns
the tool's `$api(method, { schema: true })` header and schemas; a normalized
method name wins over a colliding original name. Use
`(await API.read(handle.apiPath)).content` for the whole server declaration.
Search also accepts the fully qualified `callableName`. Searching does not add
remote tools to `catalog.all()` or the quick index.

Native and client `describe()` omits `outputSchema` by default, because
`API.read("tools/<callableName>.d.ts")` already renders it and the raw schema can
be very large. Pass `{ includeRarelyNeededOutputSchema: true }` only when you
need the original JSON Schema, for example when the declaration leaves the
output `unknown`.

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
array. If the matches exceed the program-data inbox capacity, search rejects
with guidance to narrow the query; it never returns a partial list. Exact
callable spelling wins over case-insensitive matching.

Paired Gateway nodes are available through the `nodes` global:

```javascript
const available = await nodes.list();
const node = await nodes.get(available[0].id);
const status = await node.invoke("device.status");
```

`nodes.list()` returns paired node ids, names, platforms, connection state, and
advertised commands. Command parameters and results are `unknown`, so check them
before use. `nodes.get(idOrName)` matches an exact id before a display name and
returns a handle with `id`, `name`, and `invoke(command, params?)`. Calls use
the normal `nodes` tool path, so pairing, command policy, scopes, approvals,
timeouts, and hooks apply. A handle has `listDir(path)` only when the node
advertises `fs.listDir`, and that listing omits files; use the shell `exec` tool
with a node host for full directory contents. Handles do not include `exec`;
`system.run` stays with the shell `exec` tool.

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

Calling a native global or handle returns the tool's JSON `details` value. When
a tool returns `isError: true` and its details lack a `message` or `error`
string, the value includes the tool's text as `message`. MCP handles return the
native MCP result (`content`, optional `structuredContent`, optional `isError`).

Gateway and sandbox exec workdir errors and foreground process failures put
their diagnostic in `message` and command output in `aggregated`. A successful
foreground `exec` returns exactly the command output in `aggregated`, so it is
safe to parse; notes such as a still-running process and its session ID go in
`warningText`, which is absent when empty.

`ls`, `find`, and `grep` return their listing or search text in `content`,
including empty-result and truncation notices. Directory pages keep
`nextAfter`.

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

This passes two command lines to the shell. The single-quoted arguments keep
`$HOME`, backticks, `${value}`, and the final `\n` literal; `printf` interprets
the format `\n`. The JavaScript goes in the outer tool's JSON `code` string
with normal JSON escaping. Check an edit or command result before running
dependent validation.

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

| Rule         | Value                                                           |
| ------------ | --------------------------------------------------------------- |
| Key          | Non-empty string, at most 256 characters; otherwise `TypeError` |
| Value size   | At most 256 KiB of encoded JSON per value                       |
| Total size   | At most 1 MiB across all keys                                   |
| Over a limit | `RangeError` (`error.code === "store_range"`); store unchanged  |
| Delete       | `await store(key, undefined)`                                   |
| Missing key  | `await load(key)` returns `undefined`                           |
| Loaded value | Detached copy                                                   |

On a capacity error, store a smaller value or delete unneeded keys first. When
the total is full, the error lists up to 10 keys and their sizes, largest
first. The list includes earlier writes in this cell and skips keys you
deleted. If a listed entry came from the network, Code Mode treats the
output as external content, just as it does for `load()`. Use
`await store(key, undefined)` to delete a key, then retry the write.
For larger data needed only in this reply, use `results.save(value)`. An
uncaught capacity error reports `invalid_input`.

Writes are buffered per cell; later loads in the same cell see them, including
after `wait`. Other cells see them only after the cell settles `completed`.
Failed, timed-out, aborted, expired, or disposed cells discard their writes. If
persistence fails, the cell stays completed with a warning; check the transcript
before relying on the write.

Values live in the session transcript. Forks and branches see only writes on
their own path, and compaction keeps them. Stored values do not enter model
context. Network-derived values keep their untrusted-content wrapper when
loaded.

Both executors support the store in interactive cells with a bound session.
Headless cells and cells without a session reject store operations. See
`API.read("results.d.ts")`.

## Reading paginated file data

For text file pages, `read(...)` returns file text in `content`; display
notices stay out of the structured data, so do not strip notice-like strings
from it. File text, including `.env` content, is not secret-masked. Check `kind`:
`"truncated"` means more data is at `continuation`. Request the next page with
the same path and the returned `offset`, optional `cursor`, and optional
`limit`. Join line continuations with `"\n"`; append cursor continuations
directly. Each call honors its explicit `limit`.

In a truncated result, `truncation.totalLines` and `truncation.totalBytes` are
absent until the reader reaches EOF. Use `continuation`, not totals, to request
more data.

On Windows, files without a UTF-16 BOM use UTF-8 or the system encoding,
chosen from the first 1 MiB. Every page uses that choice; invalid bytes later
in the file use the decoder's replacement behavior.
