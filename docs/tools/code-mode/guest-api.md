---
summary: "Globals, catalog handles, MCP namespaces, and virtual API declarations inside guest code"
title: "Code Mode guest API"
read_when:
  - You are writing or reviewing guest JavaScript for Code Mode
  - You are reviewing the MCP namespace bridge or virtual API declarations
  - You need to read paginated file data from guest code
---

## Guest runtime API

Cells are plain JavaScript. The TypeScript below only documents the API. Every `exec` starts
with fresh variables; `wait` resumes the same cell.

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

Rules for cells:

- `import`, `import()`, and `require()` are not available.
- `API.read(path)` returns a record. The text is in `(await API.read(path)).content`.
- `TextEncoder` and `TextDecoder` are available. Results must be JSON: return text or an array of
  byte values, not binary data.
- `console.log`, `info`, `warn`, `error`, and `debug` write to the cell's output, not to host logs.
  Long console output is truncated; use `text` or `json` for results.
- Timers continue across `wait`.

### Call tools

Every enabled tool, except MCP tools, is an async global function. The prompt lists some of them.
Use `catalog.search(...)` to find the others:

```javascript
const content = await read({ path: "README.md" });

const [search] = await catalog.search("search the web", { limit: 1 });
const schema = await search.describe();
const hits = await search({ query: "OpenClaw code mode" });
```

In the prompt, `-> Array<{ id: string }>` is a declared result shape, and `-> ?` is unknown. For an
unknown shape, return the value first, or save it with `await results.save(value)`, and use its
fields in a later cell. See
[Reuse data across cells](/tools/code-mode/quickstart#reuse-data-across-cells).

A call returns the tool's JSON result:

- If a tool reports an error, the value has a `message`.
- A shell `exec` returns the command output in `aggregated`, and notes from OpenClaw in
  `warningText`.
- `ls`, `find`, and `grep` return their text in `content`. Directory pages also have `nextAfter`.
- MCP tools return `content`, and optionally `structuredContent` and `isError`.

### Search the catalog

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

- `input` is a short signature. `describe()` returns the full schema.
- `output` is present only for OpenClaw and plugin tools with a complete result schema.
- MCP handles have `source: "mcp"`, a `callableName` such as `MCP.accounting.listInvoices`, and an
  `apiPath` such as `mcp/accounting.d.ts`. Read the server's declarations with
  `(await API.read(handle.apiPath)).content`. `catalog.all()` does not list MCP tools.
- Reading MCP metadata marks the turn as containing external content. The exception is a local stdio
  server whose tools all set `openWorldHint: false`.
- `describe()` leaves out `outputSchema` to save space. Read
  `API.read("tools/<callableName>.d.ts")`, or pass `{ includeRarelyNeededOutputSchema: true }` for the
  original schema.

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

`catalog.search(...)` returns callable handles, or an empty array. It fails, with advice to narrow
the query, if there are too many matches.

### Use paired nodes

The `nodes` global gives access to paired nodes:

```javascript
const available = await nodes.list();
const node = await nodes.get(available[0].id);
const status = await node.invoke("device.status");
```

`nodes.list()` returns ids, names, platforms, connection state, and commands. `nodes.get(idOrName)`
matches an exact id first, then a display name. The normal `nodes` tool rules, scopes, and approvals
apply. A handle has `listDir(path)` only if the node advertises `fs.listDir`; that list omits files.
To run commands on a node, use the shell `exec` tool.

## File edits and multiline commands

Prefer the `edit` or `apply_patch` tool for file changes.

JavaScript strings cannot contain literal newlines. Join command lines with `"\n"`, and write a
backslash as `\\`:

```javascript
return await exec({
  command: ["printf '%s\\n' '$HOME'", "printf '%s\\n' '`literal` ${value}\\n'"].join("\n"),
});
```

This passes two command lines to the shell. Check the result before you run steps that depend on it.

## Reading skill companions

`await skills.read(name)` returns the instructions of an installed skill. For skills on the local
Gateway, `await skills.read(name, "references/workflow.md")` returns a text file from the skill's
directory (256 KiB maximum). See [skill reads](/tools/skills#search-installed-skills).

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

Good to know:

- Other cells see a write only after the writing cell completes. A failed, cancelled, or expired cell
  discards its writes.
- If a write could not be saved, the cell completes with a warning.
- Values are stored in the session transcript, survive compaction and session resets, and are not sent to the model.
- Each person in a shared session has a separate store: the owner and each invited participant see only their own values, and the 1 MiB total applies to each person.
- Cells without a session cannot use the store.
- For larger data that you need only in this reply, use `results.save(value)`.

## Reading paginated file data

`read(...)` returns the file text in `content`. File text, including `.env` files, is not masked.

If `kind` is `"truncated"`, there is more data. Request the next page with the same path and the
values in `continuation`: `offset` and, if present, `cursor` and `limit`. Join pages with `"\n"`,
except pages that continue with a `cursor`, which you append directly.
`truncation.totalLines` and `truncation.totalBytes` appear only when the reader reaches the end of the
file.

On Windows, files without a UTF-16 BOM are read as UTF-8 or the system encoding.

## Related

- [Code Mode output](/tools/code-mode/output)
- [Code Mode tool surface](/tools/code-mode/tool-surface)
- [Code Mode quickstart](/tools/code-mode/quickstart)
