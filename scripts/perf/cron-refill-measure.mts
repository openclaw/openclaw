import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import type { CronJob } from "../../src/cron/types.js";
import { stopChild } from "../lib/gateway-bench-child.ts";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import {
  BASE_GATEWAY_BENCH_CONFIG,
  buildGatewayBenchChildArgs,
  createGatewayBenchEnv,
  gatewayBenchCpuProfileArgs,
  waitForInitialProbe,
  writeGatewayBenchConfig,
} from "../lib/gateway-bench-runtime.ts";

const { values } = parseArgs({
  options: { conditions: { type: "boolean" }, profiles: { type: "string" } },
});
const conditions = values.conditions;
const size = conditions ? 128 : 10_000;
const due = conditions ? 4 : 16;
const slots = conditions ? 3 : 8;
const fixture = mkdtempSync(path.join(tmpdir(), "cron-refill-"));
const trace = path.join(fixture, "trace");
const id = (i: number) => `refill-${String(size - i).padStart(5, "0")}`;
const ids = Array.from({ length: due }, (_, i) => id(i));
const tx = z.object({
  at: z.number(),
  receipts: z.number().optional(),
  rows: z.array(z.number()),
  writeMs: z.number(),
  events: z.array(z.object({ id: z.string(), action: z.string() })),
});

function transactions() {
  return readFileSync(trace, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => tx.parse(JSON.parse(line)));
}

function report() {
  const launched: string[] = [];
  const active = new Set<string>();
  const refills = [];
  let peak = 0;
  let finished: { id: string; at: number } | undefined;
  for (const { at, receipts, rows, writeMs, events } of transactions()) {
    for (const event of events) {
      if (event.action === (conditions ? "check" : "run")) {
        assert.equal(event.id, ids[launched.length]);
        if (launched.length >= slots) {
          assert(finished && at > finished.at && rows.length > 0);
          assert.equal(receipts, due - launched.length + active.size);
          refills.push({
            finished: finished.id,
            started: event.id,
            rows,
            writeMs,
            ms: at - finished.at,
          });
          finished = undefined;
        }
        launched.push(event.id);
        active.add(event.id);
        peak = Math.max(peak, active.size);
      } else {
        assert.equal(event.action, conditions ? "checked" : "ok");
        assert(active.delete(event.id));
        finished = { id: event.id, at };
      }
    }
  }
  assert.deepEqual(launched, ids);
  assert.equal(active.size, 0);
  assert.equal(peak, slots);
  for (const job of ids) {
    assert.equal(existsSync(path.join(fixture, job + ".started")), !conditions);
  }
  console.log(
    JSON.stringify({ node: process.version, load: loadavg(), size, due, peak, launched, refills }),
  );
}

async function measure() {
  const port = await getFreePort();
  const workspace = path.join(fixture, "workspace");
  mkdirSync(workspace);
  writeFileSync(trace, "");
  const config = writeGatewayBenchConfig(
    fixture,
    {
      ...BASE_GATEWAY_BENCH_CONFIG,
      plugins: { enabled: false },
      agents: { defaults: { skipBootstrap: true } },
      cron: { enabled: true },
    },
    { agentList: [{ id: "main", workspace }] },
  );
  const env = createGatewayBenchEnv(fixture, config, {
    startupTrace: false,
    caseEnv: { OPENCLAW_SKIP_CHANNELS: "1", TMPDIR: tmpdir() },
  });
  process.env = { ...env };
  const { saveCronJobsStore } = await import("../../src/cron/store.js");
  const { closeOpenClawStateDatabaseAsync } = await import("../../src/state/openclaw-state-db.js");
  const { closeOpenClawAgentDatabasesAsync } = await import("../../src/state/openclaw-agent-db.js");
  const command = path.join(fixture, "hold.cjs");
  writeFileSync(
    command,
    `
const fs = require("node:fs");
const file = process.argv[2];
fs.writeFileSync(file + ".started", "", { flag: "wx" });
const timer = setInterval(() => {
  if (fs.existsSync(file + ".release")) clearInterval(timer);
}, 10);
`,
  );
  const now = Date.now();
  const start = now + (conditions ? 75_000 : 95_000);
  const jobs = Array.from({ length: size }, (_, i): CronJob => {
    const nextRunAtMs = start + (i < due ? 0 : 86_400_000);
    return {
      id: id(i),
      name: id(i),
      agentId: "main",
      enabled: true,
      createdAtMs: now,
      updatedAtMs: now,
      schedule: { kind: "every", everyMs: 86_400_000, anchorMs: nextRunAtMs },
      sessionTarget: "isolated",
      wakeMode: "next-heartbeat",
      payload: { kind: "command", argv: [process.execPath, command, path.join(fixture, id(i))] },
      ...(conditions && i < due
        ? { trigger: { script: "return { fire: false, state: { checked: true } }" } }
        : {}),
      delivery: { mode: "none" },
      state: { nextRunAtMs },
    };
  });
  try {
    await saveCronJobsStore(
      path.join(fixture, "state", "cron", "jobs.json"),
      { version: 1, jobs },
      { transactionHooks: {} },
    );
  } finally {
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
  }
  const args = buildGatewayBenchChildArgs(
    "dist/entry.js",
    port,
    gatewayBenchCpuProfileArgs(values.profiles),
  );
  const gateway = spawn(process.execPath, args, {
    env: {
      ...env,
      OPENCLAW_CRON_REFILL_TRACE: trace,
      NODE_OPTIONS:
        "--require=" + JSON.stringify(path.resolve("scripts/perf/cron-refill-observer.cjs")),
    },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    detached: true,
  });
  const exited = () => gateway.exitCode !== null || gateway.signalCode !== null;
  const release = (job: string) => writeFileSync(path.join(fixture, job + ".release"), "");
  async function waitFor(predicate: () => boolean) {
    while (!predicate()) {
      assert(!exited() && Date.now() < start + 120_000, "Gateway stopped or refill timed out");
      await delay(25);
    }
  }
  try {
    const startAt = performance.now();
    const probe = await waitForInitialProbe({
      port,
      path: "/readyz",
      startAt,
      deadlineAt: startAt + 90_000,
      isDone: exited,
    });
    assert(probe.status === 200 && Date.now() < start, "Gateway must be ready before jobs are due");
    if (!conditions) {
      for (let i = 0; i <= due - slots; i++) {
        await waitFor(() =>
          ids.slice(0, slots + i).every((job) => existsSync(path.join(fixture, job + ".started"))),
        );
        if (i < due - slots) {
          release(id(i));
        }
      }
      ids.slice(due - slots).forEach(release);
    }
    await waitFor(() => transactions().reduce((n, t) => n + t.events.length, 0) >= 2 * due);
  } finally {
    if (!conditions) {
      ids.forEach(release);
    }
    const stopped = await stopChild(gateway, { teardownGraceMs: 30_000, killGraceMs: 2000 });
    assert.equal(stopped.exitCode, 0);
  }
  report();
}

try {
  await measure();
} finally {
  rmSync(fixture, { recursive: true, force: true });
}
