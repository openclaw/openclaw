import { channel } from "node:diagnostics_channel";
import { writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { isMainThread } from "node:worker_threads";

if (isMainThread && process.env.OPENCLAW_EVENT_LANE_SAMPLE) {
  const output = process.env.OPENCLAW_EVENT_LANE_SAMPLE;
  const { onDiagnosticEvent } = await import("../../src/infra/diagnostic-events.ts");
  const loop = monitorEventLoopDelay({ resolution: 10 });
  const lanes: { lane: string; waitMs: number; at: number }[] = [];
  const database: { wait: number; execute: number; at: number }[] = [];
  const db = channel("openclaw.agent-database.reservation");
  db.subscribe((event) => {
    if (
      event &&
      typeof event === "object" &&
      "queueWaitMs" in event &&
      "writerExecutionMs" in event
    ) {
      database.push({
        wait: Number(event.queueWaitMs),
        execute: Number(event.writerExecutionMs),
        at: Date.now(),
      });
    }
  });
  onDiagnosticEvent((e) => {
    if (
      e.type === "queue.lane.dequeue" &&
      ["cron", "cron-nested", "internal-event", "main"].includes(e.lane)
    ) {
      lanes.push({ lane: e.lane, waitMs: e.waitMs, at: Date.now() });
    }
  });
  let cpu = process.cpuUsage();
  let thread = process.threadCpuUsage();
  let started = false;
  let rss = 0;
  let monitor: NodeJS.Timeout | undefined;
  let round = 0;
  process.on("SIGWINCH", () => {
    const file = output + "-" + round;
    if (!started) {
      started = true;
      rss = process.memoryUsage.rss();
      monitor = setInterval(() => {
        rss = Math.max(rss, process.memoryUsage.rss());
      }, 50).unref();
      database.length = lanes.length = 0;
      loop.enable();
      cpu = process.cpuUsage();
      thread = process.threadCpuUsage();
      writeFileSync(file + ".ready", "1");
      return;
    }
    loop.disable();
    clearInterval(monitor);
    started = false;
    round++;
    const c = process.cpuUsage(cpu);
    const t = process.threadCpuUsage(thread);
    writeFileSync(
      file + ".json",
      JSON.stringify({
        lanes,
        database,
        load: loadavg(),
        peakRss: rss / 1024,
        lifetimeRss: process.resourceUsage().maxRSS,
        cpuMs: (c.system + c.user) / 1000,
        threadMs: (t.system + t.user) / 1000,
        loopP99: loop.percentile(99) / 1e6,
        loopMax: loop.max / 1e6,
      }),
    );
    loop.reset();
  });
}
