---
summary: "Choose Node or QuickJS for Code Mode and understand their execution and security boundaries"
title: "Code Mode executors"
doc-schema-version: 1
read_when:
  - You want to choose how Code Mode executes JavaScript
  - You need hardened guest isolation instead of trusted Node execution
  - You are upgrading a config that explicitly selected QuickJS-WASI
---

The executor is what runs the model's JavaScript. **Node** is the default. Choose
**QuickJS** when you need the code to be isolated from your host. Both use the same tools,
and tool policy, approvals, and hooks apply in both.

## Choose an executor

| Executor         | Use it for                             | How it runs                             |
| ---------------- | -------------------------------------- | --------------------------------------- |
| `node` (default) | Trusted execution on your Gateway host | Inside the Gateway process              |
| `quickjs`        | Hardened isolation                     | In a WebAssembly VM without host access |

<Warning>
The Node executor (`node:vm`) is **not a security boundary**. Code that escapes it has the same
operating-system privileges as the Gateway. Model output can be influenced by prompt injection,
so choose QuickJS if isolation matters to you. For a stronger boundary, use a separate OS user,
container, or host.
</Warning>

- QuickJS code can still call powerful tools if your tool policy grants them.
- Session sandboxing does not apply to Code Mode cells. With Node, a cell from a sandboxed session
  still runs in the Gateway process. This also applies to a
  [role that requires sandboxing](/gateway/operator-scopes#named-operator-roles). Use QuickJS if
  untrusted people can start sessions.
- Invited [session participants](/gateway/operator-scopes) can use Code Mode only with QuickJS.
  Otherwise their turns run without Code Mode. The **Remote access** page warns about this, and
  administrators can choose **Turn on for guests…** to switch the listed agents to QuickJS.

## Set the executor

In the Control UI, open **Settings → Agents & Tools → Labs** and use **Code Mode executor**. This
does not turn Code Mode on. In config:

```json5
{
  tools: {
    codeMode: {
      enabled: "auto",
      executor: "quickjs",
    },
  },
}
```

Include `enabled` when you write this object; without it, Code Mode is off. To override one agent,
set `agents.entries.<agent>.tools.codeMode.executor`.

QuickJS is a bundled plugin, `code-mode-quickjs`. Selecting it works even if `plugins.enabled` is
`false` or `plugins.allow` omits it. A `plugins.deny` entry or
`plugins.entries.code-mode-quickjs.enabled: false` blocks it.

If the executor cannot load, the run fails with `runtime_unavailable`. OpenClaw never switches
executors for you.

## Understand waits and limits

A suspended cell keeps its executor and can continue with `wait`. It ends when it finishes, fails,
is cancelled, or expires. It does not survive a Gateway restart.

| Limit                | Node                                    | QuickJS                         |
| -------------------- | --------------------------------------- | ------------------------------- |
| `timeoutMs`          | Stops the cell, including endless loops | Same                            |
| `memoryLimitBytes`   | Best-effort JavaScript heap limit       | Memory limit of the VM          |
| `maxSnapshotBytes`   | Does not limit suspended cells          | Limits a suspended cell's state |
| `snapshotTtlSeconds` | How long a suspended cell can wait      | Same                            |

At most 64 cells can be suspended at once. These settings do not limit the total memory of the
Gateway.

If a Node cell gets close to its memory limit, it stops with `runtime_unavailable`. Paginate or
narrow large results, and check which actions already completed before you retry.

To monitor Node workers, use the Prometheus metrics
`openclaw_worker_started_total{script="code-mode-node.worker.js"}` and
`openclaw_worker_retired_total`. Retirement reasons `crash` and `gc-thrash` mean that a cell ran out
of memory or that its worker failed. `gc-storm` and `memory_pressure` mean that the Gateway released
idle workers under memory load. `eviction`, `idle-expiry`, `dispose`, `shutdown`, and `rotation` are
normal.

## Upgrade an existing configuration

`openclaw doctor --fix` replaces the retired `runtime: "quickjs-wasi"` with
`executor: "quickjs"`. If both are present, `executor` wins.

Configs that did not select a runtime use Node. Set `executor: "quickjs"` to keep isolation.

## Related

- [Code Mode quickstart](/tools/code-mode/quickstart)
- [Code Mode configuration](/tools/code-mode/configuration)
- [Security](/gateway/security)
- [Sandboxing](/gateway/sandboxing)
