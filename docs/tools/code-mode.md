---
summary: "What OpenClaw Code Mode does, when to use it, and which page to read"
title: "Code Mode"
sidebarTitle: "Code Mode"
doc-schema-version: 1
read_when:
  - You want to enable OpenClaw Code Mode for an agent run
  - You need to explain why Code Mode is different from Codex Code Mode
  - You are looking for the Code Mode page that matches your task
---

Code Mode gives the model a small JavaScript workspace instead of a long list of
tools. The model sees `exec` and `wait`, writes a short program, and that program
finds and calls the other tools. Tool permissions, approvals, and hooks still apply to
every call.

By default (`"auto"`), OpenClaw uses Code Mode only for
[models that are known to work well with it](/tools/code-mode/configuration#shipped-preferred-models).
To change this, open **Settings → Agents → Agent defaults → Tools → Code Mode**, or see the
[quickstart](/tools/code-mode/quickstart).

<Warning>
The default Node executor is not a security boundary. For isolated execution, choose
QuickJS. See [Code Mode executors](/tools/code-mode/executors).
</Warning>

<a id="why-use-it" />

## When to use it

Code Mode helps most when an agent has many tools, or when a task must search, combine,
and call several tools before it answers. It can reduce prompt size and the number of model
turns.

Keep normal tools for a small tool list, or for a model that does not write short programs
reliably. For a compact tool list without JavaScript, use
[Tool Search](/tools/tool-search).

If Code Mode is on and its executor cannot load, the run fails. OpenClaw does not fall back
to normal tools.

<a id="technical-tour" />
<a id="where-each-section-moved" />
<a id="quickstart" /><a id="enable-code-mode" /><a id="override-one-model" />
<a id="what-the-model-does" /><a id="recover-from-tool-errors" />
<a id="verify-the-active-surface" /><a id="use-swarm-for-agent-fan-out" />
<a id="configuration" /><a id="automatic-per-model-activation" />
<a id="the-compat.codemode-catalog-flag" /><a id="the-compat-codemode-catalog-flag" />
<a id="shipped-preferred-models" /><a id="models-shipped-by-more-than-one-provider" />
<a id="choosing-when-to-enable" /><a id="activation" />
<a id="model-visible-tools" /><a id="exec" /><a id="source-in-session-history" />
<a id="wait" /><a id="tool-catalog" /><a id="tool-search-interaction" />
<a id="tool-names-and-collisions" /><a id="guest-runtime-api" />
<a id="reading-paginated-file-data" /><a id="declared-output-contracts" />
<a id="output-api" /><a id="runtime-status" /><a id="scope" /><a id="terms" />
<a id="nested-tool-execution" /><a id="run-and-snapshot-lifecycle" />
<a id="quickjs-wasi-runtime" /><a id="typescript" /><a id="security-boundary" />
<a id="error-codes" /><a id="telemetry" /><a id="debugging" />
<a id="implementation-layout" /><a id="validation-checklist" /><a id="e2e-test-plan" />

## Pages

| Page                                                | Read it when                                                               |
| --------------------------------------------------- | -------------------------------------------------------------------------- |
| [Quickstart](/tools/code-mode/quickstart)           | You want to turn Code Mode on, override one model, or recover from errors. |
| [Executors](/tools/code-mode/executors)             | You want to choose Node or QuickJS.                                        |
| [Configuration](/tools/code-mode/configuration)     | You need the config keys, limits, or the preferred-model list.             |
| [Tool surface](/tools/code-mode/tool-surface)       | You need the `exec` and `wait` inputs and results.                         |
| [Guest API](/tools/code-mode/guest-api)             | You write or review the JavaScript that runs in a cell.                    |
| [Output](/tools/code-mode/output)                   | You write a plugin tool, or need the output rules and limits.              |
| [Internals](/tools/code-mode/internals)             | You need the terms, call limits, or the security boundary.                 |
| [Troubleshooting](/tools/code-mode/troubleshooting) | You need error codes, telemetry fields, or debug variables.                |

<a id="what-it-does" />

## Things to know

- **`wait` and `runId`:** `wait` continues a cell that returned `status: "waiting"`, using its
  `runId`. A background shell command has a `sessionId` instead; poll it with the `process`
  tool.
- **Direct tools:** `message`, and tools whose results cannot pass through JSON, stay
  visible to the model.
- **MCP tools** are available under the `MCP` namespace and through `catalog.search(...)`.
- **Shell commands:** the `exec` tool of Code Mode takes JavaScript, not shell commands. The
  program calls the shell tool itself.

<a id="creating-sessions-from-code-mode" />

To let an agent start a new session from Code Mode, enable
[`sessions_create`](/concepts/session-tool#creating-an-independent-session).

The optional [usage-ranked tool index](/concepts/experimental-features#usage-ranked-tool-index)
puts frequently and recently used tools first in the prompt.

## OpenClaw Code Mode and Codex Code Mode

These are separate features with the same tool names. Codex Code Mode runs inside the Codex
harness. OpenClaw Code Mode runs in the OpenClaw agent runtime, and its settings do not affect
Codex.

## Related

- [Swarm](/tools/swarm) for fan-out agent orchestration from Code Mode scripts
- [Tool Search](/tools/tool-search)
- [Agent runtimes](/concepts/agent-runtimes)
- [Exec tool](/tools/exec)
- [Code execution](/tools/code-execution)
