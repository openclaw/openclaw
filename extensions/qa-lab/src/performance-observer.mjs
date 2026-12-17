import { subscribe } from "node:diagnostics_channel";
import { appendFileSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { isMainThread } from "node:worker_threads";

const output = process.env.OPENCLAW_QA_PERFORMANCE_PROVIDER_TIMINGS;
const origin = process.env.OPENCLAW_QA_PERFORMANCE_PROVIDER_ORIGIN;
const pending = new WeakMap();
if (output && origin) {
  subscribe("undici:request:create", ({ request }) => {
    if (String(request.origin) === origin) {
      pending.set(request, {
        startedAt: performance.timeOrigin + performance.now(),
        headersAt: null,
      });
    }
  });
  subscribe("undici:request:headers", ({ request }) => {
    const timing = pending.get(request);
    if (timing) {
      timing.headersAt = performance.timeOrigin + performance.now();
    }
  });
  const finish = (request, status) => {
    const timing = pending.get(request);
    if (!timing) {
      return;
    }
    pending.delete(request);
    appendFileSync(
      output,
      JSON.stringify({
        ...timing,
        finishedAt: performance.timeOrigin + performance.now(),
        pid: process.pid,
        status,
      }) + "\n",
      { mode: 0o600 },
    );
  };
  subscribe("undici:request:trailers", ({ request }) => finish(request, "complete"));
  subscribe("undici:request:error", ({ request }) => finish(request, "error"));
}

const runtimeOutput = process.env.OPENCLAW_QA_PERFORMANCE_RUNTIME_SAMPLES;
if (runtimeOutput && isMainThread) {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  let collectionOverheadMs = 0;
  const observe = () => {
    const start = performance.now();
    const cpu = process.cpuUsage();
    const usage = process.resourceUsage();
    appendFileSync(
      runtimeOutput,
      JSON.stringify({
        atEpochMs: performance.timeOrigin + start,
        pid: process.pid,
        ppid: process.ppid,
        cpuMs: (cpu.user + cpu.system) / 1000,
        rssBytes: process.memoryUsage().rss,
        osMaxRssBytes: usage.maxRSS * 1024,
        eventLoopMaxMs: delay.max / 1e6,
        previousCollectionOverheadMs: collectionOverheadMs,
      }) + "\n",
      { mode: 0o600 },
    );
    delay.reset();
    collectionOverheadMs = performance.now() - start;
  };
  const timer = setInterval(observe, 250);
  timer.unref();
  process.once("beforeExit", () => {
    observe();
    delay.disable();
  });
}
