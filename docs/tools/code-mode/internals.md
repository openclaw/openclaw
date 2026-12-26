---
summary: "Code Mode terms, nested tool calls, run limits, and the security boundary"
title: "Code Mode internals"
doc-schema-version: 1
read_when:
  - You need the meaning of a Code Mode term
  - You need the limits for nested calls, suspended cells, or saved results
  - You are validating the security boundary for a high-risk deployment
---

<a id="runtime-status" />
<a id="scope" />

This page explains how Code Mode runs tools and what limits apply. To turn it on, see the
[quickstart](/tools/code-mode/quickstart).

## Terms

- **Cell**: one JavaScript program that the model submits with `exec`.
- **Executor**: what runs the cell, Node or QuickJS.
- **Guest**: the JavaScript environment inside the cell.
- **Catalog**: the tools that the cell may call after tool policy is applied.
- **Nested tool call**: a tool call made by a cell.
- **Suspended cell**: a cell that returned `waiting` and can continue with `wait`.

## Nested tool execution

Every nested call uses the agent's normal sandbox, approval policy, and hooks. Nested calls appear in
the session history under their parent call.

- **Errors:** a cell can catch a tool error. An uncaught error fails the cell and cancels its
  remaining calls. Completed actions are not undone; see
  [Recover from tool errors](/tools/code-mode/quickstart#recover-from-tool-errors).
- **Suspended cells:** pending calls keep running until the cell is cancelled or expires.
- **Order:** tools that must run alone run one at a time. Others can run in parallel.
- **Number of calls:** `maxPendingToolCalls` limits how many calls run at once. Up to 128 more wait in
  a queue. Beyond that, the cell fails with `invalid_input`; await smaller batches.
  [Swarm](/tools/swarm) calls do not count.

A shell command can stay quiet until its own timeout. Without a timeout, the turn stops after 900 quiet
seconds. When a turn is stopped this way, the diagnostic lists what the cell was waiting
for. Each entry in `pendingTools` can have up to three `awaiting` items:

| Field            | Values                                                             |
| ---------------- | ------------------------------------------------------------------ |
| `kind`           | `"exec"` for shell commands, otherwise `"bridge"`                  |
| `method`         | What was called (`"bridge"` items)                                 |
| `phase`          | `"preparing"`, including approval, or `"running"` (`"exec"` items) |
| `deadlineSource` | `"default"`, `"explicit"`, or `"none"` (`"exec"` items)            |
| `deadlineAtMs`   | Deadline, or `null`                                                |
| `elapsedMs`      | Time spent waiting                                                 |

<a id="session-store-persistence" />

## Run and snapshot lifecycle

- A cell ends as `completed`, `waiting`, or `failed`.
- `wait` works only from the same run and session. Otherwise it fails with `invalid_input`, for
  example `code mode run is unavailable or expired.`
- At most 64 cells can be suspended in one Gateway. More fail with
  `too many suspended code mode runs.`
- Suspended cells do not survive a Gateway restart. Values in the
  [session store](/tools/code-mode/guest-api#session-store) do.
- `results.save(value)` keeps at most 64 values and 10 MiB by default, until the reply ends.

<a id="quickjs-wasi-runtime" />
<a id="node-runtime" />
<a id="typescript" />

## Security boundary

Node is for trusted execution. It is not a security boundary, although cells cannot directly reach
files, the network, processes, or modules. QuickJS runs the cell in a WebAssembly VM without host
access, and with memory and time limits.

With either executor, a cell can do whatever the tools you grant it can do. See
[Code Mode executors](/tools/code-mode/executors).

Cells are plain JavaScript and are not type-checked. TypeScript-style signatures only describe the
tools. They never grant access.

## Related

- [Code Mode executors](/tools/code-mode/executors)
- [Code Mode guest API](/tools/code-mode/guest-api)
- [Code Mode troubleshooting](/tools/code-mode/troubleshooting)
