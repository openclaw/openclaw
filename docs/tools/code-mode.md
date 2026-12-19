---
summary: "Index of the OpenClaw Code Mode documentation, one page per reader job"
title: "Code Mode"
sidebarTitle: "Code Mode"
doc-schema-version: 1
read_when:
  - You want to enable OpenClaw Code Mode for an agent run
  - You need to explain why Code Mode is different from Codex Code Mode
  - You are looking for the Code Mode page that matches your task
---

Code Mode is an OpenClaw agent-runtime feature. When it is active, the model
does not see every enabled tool schema. It sees `exec`, `wait`, and any
direct-only tool whose structured result cannot cross the JSON-only guest
bridge. The model writes a small JavaScript program that searches, describes,
and calls the hidden tool catalog. TypeScript-style signatures describe the
tools; executable cells use plain JavaScript.

<Note>
When `tools.codeMode` is absent, OpenClaw uses the `"auto"` tier and engages
Code Mode only for models marked as preferred Code Mode performers. An authored
object without `enabled` stays off, as do `false` and `{ enabled: false }`.
Agent and model overrides take precedence. Use **Settings → Agents →
Agent defaults → Tools → Code Mode** to choose Auto or Off globally. Auto does
not force Code Mode on for models outside the evaluated tier.
</Note>

This page documents OpenClaw Code Mode, not Codex Code Mode. Both expose
JavaScript (not shell) tools named `exec` and `wait`, but they are separate
implementations:

- Codex Code Mode runs inside the Codex coding harness. Its `exec` tool takes
  raw JavaScript source (optionally prefixed by a `// @exec: {...}` pragma
  line), executed in Codex's in-process V8 runtime.
- OpenClaw Code Mode runs in the generic OpenClaw agent runtime and is enabled
  through global, agent, or model activation settings. Its `exec` tool takes a
  JSON `{ code }` payload with an optional `title`, executed by the selected
  Node or QuickJS executor.

In OpenClaw Code Mode, `command` is a JavaScript alias for `code`, not a shell
command. For shell or file operations, call the matching async tool global from
guest JavaScript. Recognizable shell commands are rejected before guest
execution with actionable `invalid_input` guidance.

JavaScript executes outside the Gateway's main event loop. Node is the default
executor and uses `node:vm` in a worker thread for trusted execution; it is not
a security boundary. The bundled QuickJS executor provides hardened guest
isolation. Both use the same tool bridge, where permissions, approvals, and
session ownership remain with the Gateway. Read
[Code Mode executors](/tools/code-mode/executors) before enabling it.

| Page                                                      | Read it when                                                                       |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [Code Mode quickstart](/tools/code-mode/quickstart)       | You want to turn Code Mode on, override one model, and recover from tool errors.   |
| [Code Mode executors](/tools/code-mode/executors)         | You want to choose Node or QuickJS and understand their security boundaries.       |
| [Code Mode configuration](/tools/code-mode/configuration) | You need the configuration fields, the preferred-model list, and activation order. |

The optional [usage-ranked tool index](/concepts/experimental-features#usage-ranked-tool-index)
can prioritize frequently and recently used tools within the same index budget.
It is off by default and does not change callable tools or apply to
Codex-native Code Mode.

## What it does

- The model-visible tool list becomes `exec`, `wait`, plus any direct-only tool
  such as the native-vision `view_image` loader whose image result cannot cross
  the guest bridge.
- Deferred tools such as `computer` stay in the catalog. Calling them through
  Code Mode does not add their schemas to the provider tool list. Screenshot
  results can pass through the bridge when the model supports images. See
  [Deferred tools](/tools/tool-search#deferred-tools).
- `exec` evaluates model-generated JavaScript in the selected executor's worker
  thread.
- Every catalog-eligible enabled non-MCP tool (OpenClaw core, plugin, client) is
  hidden from the model and exposed inside the guest program as an async global
  function. MCP tools stay under the `MCP` namespace and are discoverable
  through `catalog.search(...)`.
- The prompt carries a bounded quick index of callable names, compact input
  hints, and declared output hints from trusted output schemas. It omits
  descriptions, full schemas, MCP entries, and overflow entries; use
  `catalog.search(...)` and `describe()` for those. Input hints keep numeric
  bounds as comments, such as `offset?: number /* integer, >= 1 */`. Each input
  hint stays within 300 characters, keeps required arguments first, and marks
  omitted fields or type details with `...`. Core file and shell tools stay
  first in the index. The index follows the stable prompt prefix; catalog
  changes do not rewrite the `exec` schema.
- Calls from guest code use the same execution path as normal agent turns:
  policy, approvals, hooks, and telemetry still apply. Catalog handles never
  expose internal catalog ids.
- `wait` resumes a suspended Code Mode run when nested tool calls are still
  pending.

Call `wait` only when the outer Code Mode result has `status: "waiting"`, using
its top-level `runId`. A background shell operation returned inside `value` has
its own `sessionId`; poll it with the process-control tool inside a new `exec`.
That `sessionId` is not a Code Mode run ID.

Code Mode changes the model-facing orchestration surface only. It does not
replace tools, plugin tools, MCP tools, auth, approval policy, channel
behavior, or model selection.

## Creating sessions from Code Mode

An explicit request such as “spin up a new task” uses the enabled
`sessions_create` tool: include `message` to start work, or omit it for an idle
session. This creates an independent visible session, not a supervised child,
so there is no completion event. See
[Session tools](/concepts/session-tool#creating-an-independent-session).

If the compact index omits the tool or its inputs, use `catalog.search(...)` and
the handle's `describe()`. In Codex Code Mode, use its `ALL_TOOLS` discovery and
`tools` call surface. Neither surface enables a tool that capability and tool
policy do not expose.

Delegated helpers still use child tools (`sessions_spawn` for OpenClaw or ACP
delegation, native collaboration tools for Codex helpers). Unrequested
follow-up proposals use `suggest_task` when enabled; work starts only if the
operator accepts.

## Why use it

- Smaller prompt surface: providers get two control tools, a bounded native-tool
  index, and only the few required direct tools instead of dozens or hundreds
  of full tool schemas.
- Better orchestration: loops, joins, small transforms, conditional logic, and
  parallel nested tool calls fit in one code cell.
- Fewer model round trips: a declared output contract lets the model call and
  transform a tool result in one `exec`. Unknown outputs remain raw-first.
- Provider neutral: works for OpenClaw, plugin, MCP, and client tools without
  provider-native code execution.
- No fallback: if Code Mode is enabled but the selected executor is
  unavailable, the run fails instead of silently exposing all tools directly.

Code Mode helps most with a large tool catalog, or workflows that search,
combine, and call several tools before answering. Keep direct tool exposure for
a small catalog or a model that does not reliably write short programs. Use
[Tool Search](/tools/tool-search) for a compact catalog with structured
search/describe/call controls instead of JavaScript cells.

## Technical tour

| Page                                                          | Read it when                                                                  |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| [Code Mode tool surface](/tools/code-mode/tool-surface)       | You need the `exec` and `wait` contracts, the hidden catalog, and collisions. |
| [Code Mode guest API](/tools/code-mode/guest-api)             | You are writing guest code and need its globals, handles, and MCP namespaces. |
| [Code Mode output](/tools/code-mode/output)                   | You need declared output contracts or the guest output API.                   |
| [Code Mode internals](/tools/code-mode/internals)             | You need scope, terms, nested execution, snapshots, or the security boundary. |
| [Code Mode troubleshooting](/tools/code-mode/troubleshooting) | You need error codes, telemetry fields, or the debug environment variables.   |

## Where each section moved

Anchors from the former single-page version still resolve here, for example
`/tools/code-mode#guest-runtime-api`.

- <a id="quickstart" />[Quickstart](/tools/code-mode/quickstart)
- <a id="enable-code-mode" />[Enable code mode](/tools/code-mode/quickstart#enable-code-mode)
- <a id="override-one-model" />[Override one model](/tools/code-mode/quickstart#override-one-model)
- <a id="what-the-model-does" />[What the model does](/tools/code-mode/quickstart#what-the-model-does)
- <a id="recover-from-tool-errors" />[Recover from tool errors](/tools/code-mode/quickstart#recover-from-tool-errors)
- <a id="verify-the-active-surface" />[Verify the active surface](/tools/code-mode/quickstart#verify-the-active-surface)
- <a id="use-swarm-for-agent-fan-out" />[Use Swarm for agent fan-out](/tools/code-mode/quickstart#use-swarm-for-agent-fan-out)
- <a id="configuration" />[Configuration](/tools/code-mode/configuration#configuration)
- <a id="automatic-per-model-activation" />[Automatic per-model activation](/tools/code-mode/configuration#automatic-per-model-activation)
- <a id="the-compat.codemode-catalog-flag" /><a id="the-compat-codemode-catalog-flag" />[The compat catalog flag](/tools/code-mode/configuration#the-compat-codemode-catalog-flag)
- <a id="shipped-preferred-models" />[Shipped preferred models](/tools/code-mode/configuration#shipped-preferred-models)
- <a id="models-shipped-by-more-than-one-provider" />[Models shipped by more than one provider](/tools/code-mode/configuration#models-shipped-by-more-than-one-provider)
- <a id="choosing-when-to-enable" />[Choosing when to enable](/tools/code-mode/configuration#choosing-when-to-enable)
- <a id="activation" />[Activation](/tools/code-mode/configuration#activation)
- <a id="model-visible-tools" />[Model-visible tools](/tools/code-mode/tool-surface#model-visible-tools)
- <a id="exec" />[The exec tool](/tools/code-mode/tool-surface#exec)
- <a id="source-in-session-history" />[Source in session history](/tools/code-mode/tool-surface#source-in-session-history)
- <a id="wait" />[The wait tool](/tools/code-mode/tool-surface#wait)
- <a id="tool-catalog" />[Tool catalog](/tools/code-mode/tool-surface#tool-catalog)
- <a id="tool-search-interaction" />[Tool Search interaction](/tools/code-mode/tool-surface#tool-search-interaction)
- <a id="tool-names-and-collisions" />[Tool names and collisions](/tools/code-mode/tool-surface#tool-names-and-collisions)
- <a id="guest-runtime-api" />[Guest runtime API](/tools/code-mode/guest-api#guest-runtime-api)
- <a id="reading-paginated-file-data" />[Reading paginated file data](/tools/code-mode/guest-api#reading-paginated-file-data)
- <a id="declared-output-contracts" />[Declared output contracts](/tools/code-mode/output#declared-output-contracts)
- <a id="output-api" />[Output API](/tools/code-mode/output#output-api)
- <a id="runtime-status" />[Runtime status](/tools/code-mode/internals#runtime-status)
- <a id="scope" />[Scope](/tools/code-mode/internals#scope)
- <a id="terms" />[Terms](/tools/code-mode/internals#terms)
- <a id="nested-tool-execution" />[Nested tool execution](/tools/code-mode/internals#nested-tool-execution)
- <a id="run-and-snapshot-lifecycle" />[Run and snapshot lifecycle](/tools/code-mode/internals#run-and-snapshot-lifecycle)
- <a id="quickjs-wasi-runtime" />[QuickJS-WASI runtime](/tools/code-mode/internals#quickjs-wasi-runtime)
- <a id="typescript" />[TypeScript](/tools/code-mode/internals#typescript)
- <a id="security-boundary" />[Security boundary](/tools/code-mode/internals#security-boundary)
- <a id="error-codes" />[Error codes](/tools/code-mode/troubleshooting#error-codes)
- <a id="telemetry" />[Telemetry](/tools/code-mode/troubleshooting#telemetry)
- <a id="debugging" />[Debugging](/tools/code-mode/troubleshooting#debugging)
- <a id="implementation-layout" />[Implementation layout](https://github.com/openclaw/openclaw/blob/main/contributing/tools/code-mode/maintainers.md#implementation-layout)
- <a id="validation-checklist" />[Validation checklist](https://github.com/openclaw/openclaw/blob/main/contributing/tools/code-mode/maintainers.md#validation-checklist)
- <a id="e2e-test-plan" />[E2E test plan](https://github.com/openclaw/openclaw/blob/main/contributing/tools/code-mode/maintainers.md#e2e-test-plan)

## Related

- [Swarm](/tools/swarm) for fan-out agent orchestration from Code Mode scripts
- [Tool Search](/tools/tool-search)
- [Agent runtimes](/concepts/agent-runtimes)
- [Exec tool](/tools/exec)
- [Code execution](/tools/code-execution)
