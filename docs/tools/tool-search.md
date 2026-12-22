---
summary: "Tool Search: compact large OpenClaw tool catalogs behind search, describe, and call"
title: "Tool Search"
doc-schema-version: 1
read_when:
  - You want OpenClaw agents to use a large tool catalog without adding every tool schema to the prompt
  - You want OpenClaw tools, MCP tools, and client tools exposed through one compact runtime surface
  - You are implementing or debugging tool discovery for OpenClaw runs
---

Tool Search lets OpenClaw agents discover and call large tool catalogs without
sending every tool schema to the model.

OpenClaw embedded and Copilot runs use it by default when `tools.toolSearch` is
unset. Schemas are deferred, but every policy-approved tool stays available.
Engaged [Code Mode](/tools/code-mode) takes precedence. Change the global setting in
**Settings → Agents → Agent defaults → Tools → Tool Search**; changes apply to future
replies without a Gateway restart.

Small catalogs can gain schema overhead, and discovery turns can offset the savings.
Set `tools.toolSearch: false` when direct schemas suit your workload better.

Other runtimes:

- **Codex harness** uses its own code mode, tool search, and deferred tools, independent of `tools.toolSearch`.
- **Claude CLI** uses Claude's native `ToolSearch` for deferred MCP tools. Only the enabled/disabled setting applies. See [CLI backends](/gateway/cli-backends#keeping-claude-code-orchestration-tools-on-managed-turns).
- **Native ACP agents** that receive OpenClaw tools over the `openclaw` MCP server get the controls in `tools` mode. See [OpenClaw tools in native chat](/tools/acp-agents-setup#openclaw-tools-in-native-chat).

## What the model sees

- A directory of trusted tool names, sized to the model's context window. Omitted names are counted and stay searchable and callable.
- The structured controls `tool_search`, `tool_describe`, and `dispatch_action`.
- Full schemas for direct-only tools (`catalogMode: "direct-only"`), core coding primitives, and tools the run's delivery policy requires.
- `web_search`, when configured, enabled, and allowed. Local models on the native Ollama transport also keep `web_fetch`, `memory_search`, and `memory_get` direct.
- An admitted `progress_card` on the default runner, and an enabled `message` tool.
- In `tools` mode, a separate [MCP tool directory](#mcp-tool-directory).

A tool family is shown or deferred as one unit: `sessions_spawn`, `subagents`, and
`agents_wait` are visible only together. Client-provided tools are search-only; their
names and descriptions never enter the system prompt.

The optional [usage-ranked tool index](/concepts/experimental-features#usage-ranked-tool-index)
can prioritize frequently and recently used tools in both directories. It is off by
default and does not rank search results or change permissions.

## How a turn runs

OpenClaw applies tool policy first, then your include/exclude selectors, then adds the
directory to the cache-stable prompt prefix. The directory is limited to 18,000
characters and is reused while the catalog is unchanged. Prompt-hook `toolsAllow`
restrictions apply before the prompt is sent.

`dispatch_action` returns the target tool's own content. For an oversized result, the
model gets the start and end inline, and the full text goes to a private file named in a
`Full output:` footer (no path for sandboxed or remote agents). Do not follow a
continuation cursor in truncated text.

Invalid arguments for OpenClaw and MCP tools fail before the tool runs. The error names
the rejected field and received type, and includes the full input schema when it fits in
8,192 characters, otherwise a bounded signature and a `tool_describe` reference. Sensitive
fields are redacted.

## Modes

| Mode        | Behavior                                                                                                                                                                                              |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools`     | Default when `tools.toolSearch` is unset, `true`, or an object without a mode. The three controls plus the capability directory, MCP tool directory, and direct-only tools.                           |
| `directory` | The three controls plus a bounded prompt directory. Core file and shell primitives, client tools, direct-only tools, and policy-required delivery tools stay visible. No MCP tool directory is added. |

The [Copilot harness](/plugins/copilot) treats `directory` as `tools`. In `directory` mode,
client tool names must not collide with OpenClaw, plugin, or MCP tool names.

## Select which tools to defer

Use `include` and `exclude` to defer only part of the authorized inventory. This example
defers MCP tools but keeps the read tools of the `github` server direct:

```json
{
  "tools": {
    "toolSearch": {
      "mode": "tools",
      "include": [{ "source": "mcp" }],
      "exclude": [{ "source": "mcp", "name": "github__read_*" }]
    }
  }
}
```

Use the **registered tool name**. Tools from `mcp.servers` register as
`<safe-server>__<safe-tool>`, such as `github__read_file`. Unsupported characters become
`-`, names that do not start with a letter get an `mcp-` or `tool-` prefix, and long or
colliding names are shortened or get a numeric suffix. `openclaw mcp probe --json` previews
names, but collision suffixes can differ at run time.

Each selector needs `source`, `name`, or both. Empty selectors, blank names, unsupported
sources, and unknown fields are rejected.

| Field    | Matching                                                                                                                                                                         |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source` | `openclaw` (core and non-MCP plugins), `mcp` (registered MCP provenance, not inferred from a name prefix), or `client`.                                                          |
| `name`   | Registered name, trimmed and lowercased, with aliases such as `bash` → `exec`. `*` matches any sequence. No regex or `group:*` expansion. Name-only selectors match all sources. |

Fields in one selector are ANDed; selectors in a list are ORed. Exclusion wins. Omitted
`include` keeps normal eligibility; `include: []` defers nothing.

Selectors control presentation, **not authorization**: allow/deny, sandbox, provider, and
session restrictions apply first. Core coding primitives and runtime-required tools keep
their visibility even if selected. If selectors split same-named tools between direct and
deferred, call the deferred one by its exact catalog ID.

## Plugin tools that stay loaded

A plugin can mark its most-used tools with `"loading": "always"` in the manifest's
[`toolMetadata`](/plugins/manifest/capabilities#tool-metadata-reference). They keep full
schemas in both modes and remain searchable. [Code Mode](/tools/code-mode) honors the hint
for native plugin tools only.

For a plugin that declares `mcpServers`, use the case-sensitive name the server advertises.
To keep `notion__search` loaded, add to `openclaw.plugin.json`:

```json
{
  "toolMetadata": { "search": { "loading": "always" } }
}
```

This applies to the plugin's own servers, not an operator-configured replacement.

Marked tools share a 13,000-byte budget of tool definitions, split equally between plugins,
with unused share going to the others. A plugin's tools load in `contracts.tools` order, then
marked MCP tools in catalog order. A tool that does not fit stays deferred, and the Gateway
log names it.

When `tools.toolSearch` sets `include` or `exclude`, plugin hints are ignored.

## MCP tool directory

In `tools` mode on the default runner, a run's MCP tools are sent with full schemas when they
need at most 8,192 bytes together. Larger inventories are deferred and listed at the end of
the deferred-tool prompt section, with the exact catalog ID and a compact input signature:

```text
- mcp:world:world__calendar_list { from?: string; to?: string }: Calendar events this member organizes or attends, optionally within a date range (YYYY-MM-DD).
```

The model can call `dispatch_action` with a listed ID directly. Rows without an input
signature, and rows ending in `[instructions]`, need `tool_describe` first. If a saved direct
name is reused by a different operation, call it by its exact catalog ID.

MCP names and descriptions are untrusted. The directory labels them as untrusted server data,
lists only names that use `A-Z a-z 0-9 _ . : -` and are at most 128 characters, and cuts
descriptions to one line of at most 96 characters with markup and control characters removed.
These precautions do not judge meaning. Choose MCP servers you trust.

The directory is limited to 4,096 UTF-8 bytes (about 1,000 tokens). When rows do not fit,
OpenClaw drops descriptions first, then replaces the largest servers with count lines such as
`- github server: 40 tools, names omitted`. No server is omitted silently.

Each turn waits for the bounded MCP connection and `tools/list` timeouts. A server that fails
or times out is absent from the directory and `tool_search` for that turn and is retried later.
A `tools/list_changed` update applies on the next turn.

## Structured controls

### Search

`tool_search` accepts a `query` and optional `limit`:

```json
{ "query": "calendar event", "limit": 5 }
```

Exact names come first. By default, search matches words in tool names and descriptions
(plus parameters for first-party tools). Try English for English-only descriptions, or
[enable an optional retrieval model](#multilingual-search).

Each OpenClaw and MCP hit includes a compact `input` signature, such as
`{ channel: string; limit?: number /* integer, <= 500, > 0 */ }`, capped at 300 characters, four
nesting levels, 16 properties per object, and eight enum values. Larger parts render as `unknown`
or `...`. Client tools always show `input: "unknown"`. Use `tool_describe` when the signature is
not enough. Trusted OpenClaw tools can also include an `output` hint, such as
`Array<{ id: string; paid: boolean }>`.

### Batch search

Pass independent queries together:

```json
{
  "queries": [
    { "query": "today's calendar events", "limit": 3 },
    { "query": "Slack messages needing attention", "limit": 3 }
  ]
}
```

The call returns `{ results: [{ query, candidates }] }` in request order.

| Rule                    | Value                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------- |
| Max queries             | 16                                                                                        |
| Max query length        | 512 characters each; 512 UTF-8 bytes across the serialized list                           |
| Max total candidates    | 50 across all per-query limits                                                            |
| Response budget         | 4,000 characters; lower-ranked candidates are dropped and groups marked `truncated: true` |
| Omitted per-query limit | `searchDefaultLimit`                                                                      |

If both `query` and `queries` are non-empty, `query` runs first with the top-level `limit`. With a
blank `query`, omit the top-level `limit` or set it to `null`, which uses the default. Invalid
batches fail as one request.

### Describe

`tool_describe` accepts a search result `id` and returns full metadata, including the exact input
schema and MCP server instructions:

```json
{ "id": "mcp:calendar:calendar__create_event" }
```

Pass `includeRarelyNeededOutputSchema: true` to include `outputSchema`.

### Call

`dispatch_action` accepts a tool `id` and its `args`:

```json
{
  "id": "mcp:calendar:calendar__create_event",
  "args": {
    "summary": "Planning",
    "start": "2026-05-09T14:00:00Z"
  }
}
```

OpenClaw validates trusted core and plugin input before execution, and a declared `outputSchema`
against the final `details`. Nest arguments under `args` when a field matches another tool name.
Calling a direct-only tool returns guidance to call it directly. Unknown names, names removed by
policy, and names that need an exact ID return not-found errors.

Tool authors declare output contracts on `outputSchema`, which describes `AgentToolResult.details`.
See [Code Mode output contracts](/tools/code-mode/output#declared-output-contracts) and
[Tool plugins](/plugins/tool-plugins#output-contracts).

<a id="on-demand-tools" />

### Deferred tools

With Tool Search or Code Mode active, `computer` and `github_publish` can stay in the catalog.
`computer` is omitted when the model cannot receive images.

## Execution policy

Final calls follow normal OpenClaw rules: allow and deny policies, per-agent, per-sandbox, and
channel restrictions, approval hooks, plugin `before_tool_call` hooks, and each tool's own timeout.
Tools with sequential `executionMode` run exclusively within the catalog. Search never returns tools
outside the effective policy.

## Config

| Key                                   | Type                       | Default   | Description                                                        |
| ------------------------------------- | -------------------------- | --------- | ------------------------------------------------------------------ |
| `tools.toolSearch`                    | boolean or object          | unset     | Unset or `true`: structured `tools` mode. `false`: direct schemas. |
| `tools.toolSearch.mode`               | `"tools"` \| `"directory"` | `"tools"` | Model-facing surface.                                              |
| `tools.toolSearch.searchDefaultLimit` | integer                    | `8`       | Default results per query. Clamped to 1..`maxSearchLimit`.         |
| `tools.toolSearch.maxSearchLimit`     | integer                    | `20`      | Maximum results per query. Clamped to 1-50.                        |
| `tools.toolSearch.include`            | selector array             | unset     | Tools to defer. See [selectors](#select-which-tools-to-defer).     |
| `tools.toolSearch.exclude`            | selector array             | unset     | Tools to keep direct.                                              |

Local Ollama models, LM Studio, and managed local services use limits of 5 and 10.
`agents.defaults.experimental.localModelLean: false` restores optional tools but does not turn off
Tool Search.

```json5
{
  tools: {
    toolSearch: {
      mode: "tools",
      searchDefaultLimit: 8,
      maxSearchLimit: 20,
    },
  },
}
```

## Multilingual search

If `记忆召回` misses an English-only “memory recall” entry, you can use a separate
model for discovery. This experiment applies to Code Mode `skills.search`
and `catalog.search` (including MCP), and to `skills_search` and `tool_search`.
It does not change the conversation model, use Decision assistance, or search ClawHub.

In the Control UI, open **Settings → Labs → Catalog retrieval model** or search
Settings for **Catalog retrieval model**. This opens the experiment in **Agent defaults**.
Choose **Embedding** or **Generation**, enter the full `provider/model` ID (including
self-hosted IDs not in the model picker), and optionally set the timeout. Turn on
**Enable model-assisted catalog search**. The form saves automatically. Select
**Apply changes** if prompted. Turn the same switch off to keep your model settings
without sending searches.

For example, after [configuring Ollama](/providers/ollama) and installing a multilingual
embedding model:

```json5
{
  agents: {
    defaults: {
      experimental: {
        retrievalModel: {
          enabled: true,
          mode: "embedding",
          model: "ollama/bge-m3",
          timeoutMs: 5000,
        },
      },
    },
  },
}
```

| Key under `agents.defaults.experimental.retrievalModel` | Type    | Default  | Meaning                                                                         |
| ------------------------------------------------------- | ------- | -------- | ------------------------------------------------------------------------------- |
| `enabled`                                               | boolean | Off      | Only `true` permits model requests.                                             |
| `mode`                                                  | string  | Required | `embedding` compares vectors; `generation` asks a chat model for keywords.      |
| `model`                                                 | string  | Required | An explicit `provider/model` for that mode. No automatic selection or fallback. |
| `timeoutMs`                                             | integer | 2000     | Search budget in milliseconds, from 50 to 10000.                                |

For a self-hosted chat model, set `mode: "generation"` and use its configured ID,
for example `model: "ollama/qwen2.5:3b"`. Only the query goes to the model. OpenClaw
accepts up to six short keywords and searches the visible catalog locally. It never
runs suggestions or grants access.

**Privacy and cost:** Only a search with no local matches can trigger a request. Queries
over 256 characters or flagged by secret redaction stay local. Embedding mode also
sends names and short descriptions (up to 192 characters each), not skill bodies, paths,
server instructions, or schemas. A search embeds one query and, on a cold cache, up to
four batches of 128 entries under one timeout. For more than 512 visible entries, it
samples evenly across the catalog, including both ends. Local keyword search still
covers the entire visible catalog. Only complete document vectors are reused in memory
for the same catalog and caller within a search runtime.

Increase the timeout if a local model needs a cold start. Choose a provider you trust
with this data. Hosted requests may cost money, and remote or cold models can add latency.

Each search runtime allows up to eight model-assisted attempts. Errors, invalid replies,
low similarity, and timeouts preserve the original empty result. A provider may finish
an already sent request after cancellation. Set `enabled: false` or remove the block to
return to local-only search.

## Upgrading

The dispatcher is named `dispatch_action`; update custom instructions to use it with the same `id` and
`args`. Tool-policy entries and plugin hook matchers for `tool_call` still govern it.

Tool Search code mode (`tool_search_code`) is retired. Run `openclaw doctor --fix` to migrate
`tools.toolSearch.mode: "code"` to `"tools"` and remove `codeTimeoutMs`. `openclaw update` normally runs
it; a Gateway started on an unmigrated config exits and names the key and this command. Use
[Code Mode](/tools/code-mode) for JavaScript orchestration.

## Session activity

Completed target calls appear as display activity in session history without adding model turns. Session
logs show the searches and describes a run made, the tool it called, and the tool's `id` and `source`.

## E2E validation

Compare direct and structured Tool Search through the Gateway with a mock provider:

```bash
pnpm openclaw qa suite --provider-mode mock-openai --scenario tool-search-gateway-e2e
```

For an opt-in real-model comparison (skipped without OpenAI credentials):

```bash
pnpm test:live -- src/agents/tool-search.live.test.ts
```

## Related

- [Tools and plugins](/tools)
- [Multi-agent sandbox and tools](/tools/multi-agent-sandbox-tools)
- [Exec tool](/tools/exec)
- [ACP agents setup](/tools/acp-agents-setup)
- [Building plugins](/plugins/building-plugins)
