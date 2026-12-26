---
summary: "Plugin install checks, Gateway start and stop, and Gateway-owned cron events"
read_when:
  - You are inspecting staged install material from a plugin runtime
  - You are starting or stopping plugin-owned services with the Gateway
  - You are projecting OpenClaw cron wakes into an external host scheduler
title: "Gateway and install lifecycle hooks"
sidebarTitle: "Lifecycle"
---

Install-time checks, Gateway service lifecycle, and safe external cron
projection. Part of the [Plugin hooks](/plugins/hooks) guide.

## Install hooks

To allow, warn about, or block installs, use the operator setting
`security.installPolicy`. It covers CLI installs and updates, and blocks installation
when it is enabled but unavailable.

`before_install` runs after that policy, and only in a process that has loaded plugin
hooks, such as an install through the Gateway. Official and bundled plugins, bundled
skills, and skills tracked by ClawHub can skip it. Use it for warnings and compatibility
checks, not as your security boundary. Return findings, or
`{ block: true, blockReason }` to stop the install. The `builtinScan` field is always an
empty `ok` result.

`block: true` is terminal. `block: false` is treated as no decision. Handler
failures block the install.

## Gateway lifecycle

Use `gateway_start` to start general plugin services and `gateway_stop` to
clean up long-running resources. The cron scheduler can still be loading when
`gateway_start` runs, so do not use it as the baseline signal for an external
cron projection.

`gateway_start` can receive `ctx.abortSignal`, which aborts when the Gateway starts to
restart or close. Use it to stop timers. Check whether it is already aborted before you
start work. Close shared resources in `gateway_stop` or the service's `stop()` method,
because running work can still need them. Reloading only your plugin does not abort the
signal.

The `api.on("deactivate", ...)` alias was removed. Use `gateway_stop`; see the
[migration note](/plugins/sdk-migration#deactivate-hook-alias).

Do not rely on the internal `gateway:startup` hook for plugin-owned runtime
services.

`cron_reconciled` fires when the cron scheduler is ready: at startup and when a config
reload replaces the scheduler. The event reports `reason` (`startup` or `reload`) and
`enabled`. It also fires when cron is disabled, so you can clear old wakes.

- `ctx.getCron?.()` returns the scheduler for this event.
- `ctx.abortSignal` aborts when a newer scheduler replaces it or shutdown starts. Pass
  it to every write, and drop the result after it aborts.
- Reloading only your plugin does not fire the event. A newly enabled plugin gets it at
  the next scheduler replacement or Gateway start.
- `gateway_start` and `cron_reconciled` handlers can overlap. Do not depend on their
  order.

`cron_changed` fires for Gateway-owned cron lifecycle events with a typed
event payload covering `added`, `updated`, `removed`, `started`, `finished`,
and `scheduled` reasons. The event can include a `PluginHookGatewayCronJob`
snapshot (including `state.nextRunAtMs`, `state.lastRunStatus`, and
`state.lastError` when present) plus an optional `PluginHookGatewayCronDeliveryStatus`
of `not-requested` | `delivered` | `not-delivered` | `unknown`. `removed` events fire
after the job is deleted and still include its last snapshot.

A failed `finished` event can include `agentTerminal` (version 1): agent success, terminal message
role, final text state, error source, assistant stop reason, and observed media, without
message content. Its boolean fields are the strings `"true"`, `"false"`, and
`"unknown"`. The field can be absent.

A `scheduled` event fires when a job's next run time changes outside an `added`,
`updated`, or `removed` event. `event.nextRunAtMs` is the new time; if it is absent, the
job has no next run. Do not rely on event order. Treat each event as a hint to read the
scheduler from the last `cron_reconciled` again. OpenClaw still decides when jobs are due
and runs them.

### Safe external cron projection

Project a complete wake snapshot instead of forwarding cron event deltas. The
external adapter's `replaceAll` operation must be atomic and safe to repeat, and it
must resolve only after the host has durably accepted the snapshot. It must
also honor the supplied abort signal: if the signal aborts before durable
acceptance, the adapter must not accept that snapshot.

```typescript
import { setTimeout as sleep } from "node:timers/promises";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";

type ExternalWake = { jobId: string; runAtMs: number };

type ExternalWakeHost = {
  replaceAll(wakes: readonly ExternalWake[], options: { signal: AbortSignal }): Promise<void>;
  close(): Promise<void>;
};

type CronReader = {
  list(options: { includeDisabled: true }): Promise<
    Array<{
      id: string;
      enabled?: boolean;
      state?: { nextRunAtMs?: number };
    }>
  >;
};

export function registerCronProjection(api: OpenClawPluginApi, host: ExternalWakeHost) {
  const lifecycle = new AbortController();
  let cron: CronReader | undefined;
  let enabled = false;
  let hasBaseline = false;
  let reconciliationSignal: AbortSignal | undefined;
  let requestedRevision = 0;
  let appliedRevision = 0;
  let worker = Promise.resolve();
  let activeAttempt: AbortController | undefined;

  const projectLatest = async () => {
    let retryMs = 1_000;

    while (!lifecycle.signal.aborted && appliedRevision < requestedRevision) {
      const ownerSignal = reconciliationSignal;
      if (!ownerSignal || ownerSignal.aborted) {
        return;
      }
      const targetRevision = requestedRevision;
      const attempt = new AbortController();
      const signal = AbortSignal.any([lifecycle.signal, ownerSignal, attempt.signal]);
      activeAttempt = attempt;

      try {
        const jobs = enabled && cron ? await cron.list({ includeDisabled: true }) : [];
        if (signal.aborted || targetRevision !== requestedRevision) {
          continue;
        }
        const wakes = jobs
          .flatMap((job): ExternalWake[] => {
            const runAtMs = job.enabled === false ? undefined : job.state?.nextRunAtMs;
            return runAtMs === undefined ? [] : [{ jobId: job.id, runAtMs }];
          })
          .sort((a, b) => a.runAtMs - b.runAtMs || a.jobId.localeCompare(b.jobId));

        await host.replaceAll(wakes, { signal });
        if (signal.aborted || targetRevision !== requestedRevision) {
          continue;
        }
        appliedRevision = targetRevision;
        retryMs = 1_000;
      } catch {
        if (lifecycle.signal.aborted || ownerSignal.aborted) {
          return;
        }
        if (attempt.signal.aborted) {
          continue;
        }
        api.logger.warn(`external cron projection failed; retrying in ${retryMs}ms`);
        try {
          await sleep(retryMs, undefined, { signal });
        } catch {
          if (lifecycle.signal.aborted) {
            return;
          }
          if (attempt.signal.aborted) {
            continue;
          }
        }
        retryMs = Math.min(retryMs * 2, 30_000);
      } finally {
        if (activeAttempt === attempt) {
          activeAttempt = undefined;
        }
      }
    }
  };

  const requestProjection = () => {
    const targetRevision = ++requestedRevision;
    activeAttempt?.abort();
    worker = worker.then(async () => {
      if (!lifecycle.signal.aborted && appliedRevision < targetRevision) {
        await projectLatest();
      }
    });
    return worker;
  };

  api.on("cron_reconciled", (event, ctx) => {
    const reconciledCron = ctx.getCron?.();
    if (event.enabled && !reconciledCron) {
      api.logger.warn("cron reconciliation did not expose a scheduler");
      return;
    }
    cron = reconciledCron;
    enabled = event.enabled;
    hasBaseline = true;
    reconciliationSignal = ctx.abortSignal;
    return requestProjection();
  });

  api.on("cron_changed", () => {
    if (hasBaseline) {
      return requestProjection();
    }
  });

  api.on("gateway_stop", async () => {
    lifecycle.abort();
    await worker;
    await host.close();
  });
}
```

When cron is disabled, this example calls `replaceAll([])` to clear external wakes. It
retries every adapter failure, so validate your configuration before you register. If the
Gateway stops before the host accepts a snapshot, the next start sends a new one.
