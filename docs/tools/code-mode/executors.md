---
summary: "Choose Node or QuickJS for Code Mode and understand their execution and security boundaries"
title: "Code Mode executors"
doc-schema-version: 1
read_when:
  - You want to choose how Code Mode executes JavaScript
  - You need hardened guest isolation instead of trusted Node execution
  - You are upgrading a config that explicitly selected QuickJS-WASI
---

Code Mode uses **Node** by default. Select **QuickJS** when you need a hardened
guest runtime. Both executors run the same plain JavaScript cells, expose the
same typed tool discovery, and use the same `exec` and `wait` tools. Choosing an
executor in Labs keeps the activation setting. When writing an object in config,
include `enabled: "auto"` to keep automatic activation.

An AOT standalone build uses the `embedded-aot`
[runtime execution profile](https://github.com/openclaw/openclaw/blob/main/contributing/concepts/runtime-profiles.md). Its Node executor runs
VM code interpreted and shows a one-time notice recommending a JIT build for
full speed. Builds that disable runtime code generation, including
`--disallow-code-generation-from-strings=strict`, report that restriction with
guidance. OpenClaw does not select QuickJS automatically.

## Choose an executor

| Executor         | Intended use                           | Execution                                                                | Suspended state                      |
| ---------------- | -------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------ |
| `node` (default) | Trusted execution on your Gateway host | Node.js `node:vm` in a worker thread                                     | A live worker and JavaScript context |
| `quickjs`        | Hardened guest isolation               | QuickJS-WASI in a worker thread, supplied by the bundled executor plugin | A serialized VM snapshot             |

<Warning>
Node's `node:vm` is **not a security boundary**. The worker keeps guest
computation off the Gateway event loop, but it shares the Gateway process's
operating-system privileges. Treat Node Code Mode as trusted host execution.
</Warning>

The guest API does not expose Node's filesystem, networking, process,
environment, or module-loading APIs, but those guards do not make `node:vm`
safe for hostile JavaScript. Use QuickJS when guest isolation is part of your
threat model, and a separate OS user, container, or host when you need a
stronger host boundary.

QuickJS is a separate WASM guest with no ambient host access. It can still call
powerful tools if your tool policy grants them. Under either executor, tool
calls keep OpenClaw's normal policy, approvals, hooks, and session ownership.
These checks mediate tool calls; they cannot contain code that escapes a Node
VM context.

Session sandboxing does not move Code Mode cells into the sandbox. Under Node,
a cell from a sandboxed session, including one created by a
[role that requires sandboxing](/gateway/operator-scopes#named-operator-roles),
still runs in the Gateway process. Use QuickJS on Gateways where untrusted
people can start sessions on the built-in runtime.

Invited [session participants](/gateway/operator-scopes) use Code Mode only
under QuickJS. Their cells reach tools only through the bridge, which refuses
any call outside the participant's tool list. Under Node, or when the selected
QuickJS executor is unavailable, participant turns run without Code Mode, and
the session owner's turns keep it.

The **Remote access** page warns when guests of a role can't use Code Mode with
an agent, either because the agent uses the Node executor or because QuickJS
can't load on this Gateway. The loader's reason is under **Details**.
Administrators can choose **Turn on for guests…** to set
`agents.entries.<agent>.tools.codeMode.executor` to `quickjs` for the listed
agents; **Show config change** in the dialog lists the exact change. The switch
leaves Code Mode activation unchanged. It isn't offered, and saves nothing, when
QuickJS can't load. After the change the page checks again.

## Set the executor

In the web interface, open **Settings → Agents & Tools → Labs** and use
**Code Mode executor** to choose **Node.js (default)** or **QuickJS (isolated)**.
QuickJS also lets invited guests use Code Mode. Choosing an executor does not
enable Code Mode.

To enable Code Mode with the default Node executor:

```json5
{
  tools: {
    codeMode: {
      enabled: true,
      executor: "node",
    },
  },
}
```

For hardened isolation, set `executor: "quickjs"`. The bundled plugin ID is
`code-mode-quickjs`; selecting its executor activates it even when
`plugins.enabled` is `false` or `plugins.allow` omits it, without enabling
other plugins. An explicit `plugins.deny` entry or
`plugins.entries.code-mode-quickjs.enabled: false` still blocks it. An external
plugin can also supply the `quickjs` choice under the full plugin activation
policy; enable exactly one owner for it. The selectable IDs are `node` (core)
and `quickjs`.

If the selected executor is missing, disabled, denied, or cannot load, the run
fails with `runtime_unavailable`. OpenClaw never switches to Node or to direct
tool exposure. Check plugin policy when QuickJS is unavailable.

Set `agents.entries.<agent>.tools.codeMode.executor` to override the executor
for one agent; otherwise it inherits the global choice. See
[Code Mode configuration](/tools/code-mode/configuration) for activation
precedence and limits.

## Understand waits and limits

A cell keeps its executor for its whole lifetime, including every `wait`.
Configuration changes affect new cells only.

Node keeps its live worker context while suspended. QuickJS serializes the
guest, can release its worker, and restores the snapshot on `wait`. Both
continuations end on completion, failure, cancellation, expiry, or Gateway
shutdown, and neither survives a Gateway restart.

| Limit                    | Node                                                                                        | QuickJS                     |
| ------------------------ | ------------------------------------------------------------------------------------------- | --------------------------- |
| `timeoutMs`              | Enforced by terminating an overdue worker, including synchronous loops                      | Enforced by interrupts      |
| `memoryLimitBytes`       | Best-effort V8 worker heap budget (old and young generations); not a per-context or RSS cap | Guest memory limit          |
| `maxSnapshotBytes`       | Not applicable; no serialized snapshot                                                      | Caps serialized VM state    |
| `snapshotTtlSeconds`     | Suspended-context lifetime                                                                  | Suspended snapshot lifetime |
| Output and pending calls | Same limits                                                                                 | Same limits                 |

Suspended runs expire after elapsed time, unaffected by system-clock changes.
Output emitted before a timeout or heap failure stays available within the
output limit.

Node stops a cell with `runtime_unavailable` when sustained major garbage
collections leave the worker near its heap limit, then retires that worker.
Paginate or narrow large tool results, avoid retaining large arrays, and inspect
completed actions before retrying. Fresh cells get fresh globals even when a
worker is reused. Native failures, interruption, and cancellation retire the
worker.

Node keeps at most eight completed workers warm: 512 MiB of nominal heap at the
default 64 MiB per worker, or 8 GiB at the 1 GiB maximum. This is not an RSS
limit. Surplus workers expire three minutes after their last completion.
Workers start only when a cell needs one. Critical memory pressure retires idle
workers without discarding live continuations. GC storms above 600 major
collections per minute across two consecutive windows of at least 10 seconds
also retire warm workers, at most once per minute.

Prometheus exports
`openclaw_worker_started_total{script="code-mode-node.worker.js"}` and
`openclaw_worker_retired_total`. Diagnostic memory samples and stability logs
expose the cumulative `workerLifecycle` counters. Retirement reasons:

| Reason            | Meaning                                        |
| ----------------- | ---------------------------------------------- |
| `eviction`        | Warm-cache limit reached                       |
| `idle-expiry`     | Idle deadline reached                          |
| `dispose`         | Explicit continuation or standalone cleanup    |
| `shutdown`        | Host closed                                    |
| `crash`           | Native worker error, including heap exhaustion |
| `gc-thrash`       | Near-limit GC watchdog                         |
| `gc-storm`        | Sustained GC storm                             |
| `memory_pressure` | Critical memory pressure                       |
| `rotation`        | Runtime replacement                            |

Neither executor caps total Gateway RSS. Worker overhead and host-side tool
results also use memory, and a retained Node context can use more memory than a
size-limited QuickJS snapshot. The shared limit of 64 suspended cells still
applies. See
[Code Mode internals](/tools/code-mode/internals#run-and-snapshot-lifecycle).

## Upgrade an existing configuration

Doctor and eligible Gateway startup migrations replace an explicit
`runtime: "quickjs-wasi"` with `executor: "quickjs"`. An existing `executor`
setting wins when both are present. Activation and limits are unchanged, and
the migrated choice works when generic plugins are disabled or allowlisted. An
explicit denial of `code-mode-quickjs` still prevents execution.

Configs that did not select a runtime use Node. Set `executor: "quickjs"` to
keep hardened isolation. The retired `runtime` field is not an alias; run
`openclaw doctor --fix` for an older configuration.

## Related

- [Code Mode quickstart](/tools/code-mode/quickstart)
- [Code Mode configuration](/tools/code-mode/configuration)
- [Security](/gateway/security)
- [Sandboxing](/gateway/sandboxing)
