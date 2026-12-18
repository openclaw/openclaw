import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "vitest";
import {
  cacheOperation,
  findRunnerRoot,
  isNodeProcessName,
  monitorSdkWindow,
  parseHostCpu,
  parseProcessStat,
  processFamilyRss,
  requestSdkWindow,
  sdkBudgetRoot,
  sdkBudgetRestoreProperties,
  sdkBudgetSampleMatchesJob,
  sdkWorkDeadline,
  windowPaths,
} from "../../scripts/perf/ci-sdk-window-measure.mjs";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";

test("companion phases reuse their fixed deadline while original SDK jobs ignore it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sdk-deadline-"));
  try {
    const sample = "sdk-consumer-central-exact";
    const output = path.join(root, ".artifacts/ci-sdk-benchmark", sample);
    fs.mkdirSync(output, { recursive: true });
    const deadline = Date.now() - 1;
    fs.writeFileSync(path.join(output, "deadline.txt"), String(deadline));
    const env = {
      GITHUB_REPOSITORY: "openclaw/openclaw",
      GITHUB_WORKFLOW: "CI Planner Benchmark",
      GITHUB_JOB: "sdk-consumer",
      SDK_CONSUMER: "central",
      SDK_COHORT: "exact",
      SDK_STRIPE: "6",
    };
    assert.equal(sdkWorkDeadline(root, sample, env), deadline);
    assert.equal(sdkWorkDeadline(root, sample, env), deadline);
    assert.equal(sdkWorkDeadline(root, sample, {}), undefined);
    assert.equal(sdkWorkDeadline(root, "sdk-cold-1"), undefined);
    fs.writeFileSync(path.join(output, "deadline.txt"), "unknown");
    assert.throws(() => sdkWorkDeadline(root, sample, env), /Invalid SDK work deadline/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("budget sample admission is limited to original stripes and named companion jobs", () => {
  for (const cohort of ["absent", "exact"]) {
    for (const consumer of ["central", "boundary"]) {
      const env = {
        GITHUB_JOB: "sdk-consumer",
        SDK_CONSUMER: consumer,
        SDK_COHORT: cohort,
        SDK_STRIPE: consumer === "central" ? "6" : "1",
      };
      const sample = `sdk-consumer-${consumer}-${cohort}`;
      assert.equal(sdkBudgetSampleMatchesJob(env, sample), true);
      assert.equal(sdkBudgetSampleMatchesJob({ ...env, SDK_COHORT: "warm" }, sample), false);
      assert.equal(sdkBudgetSampleMatchesJob({ ...env, SDK_STRIPE: "2" }, sample), false);
      assert.equal(sdkBudgetSampleMatchesJob(env, `${sample}-foreign`), false);
    }
  }
  assert.equal(
    sdkBudgetSampleMatchesJob({ GITHUB_JOB: "sdk-producer", SDK_STRIPE: "1" }, "sdk-producer-1"),
    true,
  );
  assert.equal(
    sdkBudgetSampleMatchesJob({ GITHUB_JOB: "sdk-cold", SDK_STRIPE: "5" }, "sdk-cold-5"),
    true,
  );
  assert.equal(
    sdkBudgetSampleMatchesJob({ GITHUB_JOB: "sdk-warm", SDK_STRIPE: "6" }, "sdk-warm-6"),
    false,
  );
  assert.equal(
    sdkBudgetSampleMatchesJob({ GITHUB_JOB: "other", SDK_STRIPE: "1" }, "other-1"),
    false,
  );
});

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sdkw-"));
  const root = { pid: 100, startTicks: "1000", exe: "Runner.Worker" };
  const sample = "fixture";
  fs.mkdirSync(path.join(directory, ".artifacts/ci-sdk-benchmark", sample), { recursive: true });
  const paths = windowPaths(directory, sample, directory);
  let counter = 0;
  let replaced = false;
  return {
    directory,
    paths,
    replace() {
      replaced = true;
    },
    options: {
      sample,
      sourceSha: "a".repeat(40),
      harnessSha: "b".repeat(40),
      root,
      paths,
      clockTicks: 100,
      sampleIntervalMs: 10,
      deadlineMs: 2_000,
      read: () => {
        counter++;
        return {
          rootExe: "/runner/Runner.Worker",
          bootId: "fixture-boot",
          hostCpu: {
            user: counter,
            nice: 0,
            system: counter,
            idle: counter,
            iowait: 0,
            irq: 0,
            softirq: 0,
            steal: 0,
          },
          cgroups: null,
          swapMax: "0",
          rows: [
            {
              pid: 100,
              ppid: 1,
              startTicks: replaced ? "2000" : "1000",
              comm: "Runner.Worker",
              rssBytes: 10,
            },
            {
              pid: 200,
              ppid: 100,
              startTicks: "1001",
              comm: "node",
              rssBytes: 20,
              cacheOperation: "restore" as const,
            },
            { pid: 300, ppid: 200, startTicks: "1002", comm: "tar", rssBytes: 30 },
            { pid: 400, ppid: 1, startTicks: "1003", comm: "other", rssBytes: 999 },
          ],
        };
      },
    },
    cleanup() {
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("process identity uses start ticks and ancestry, not a matching process elsewhere", () => {
  const fields = Array(20).fill("0");
  fields[0] = "S";
  fields[1] = "10";
  fields[19] = "12345";
  assert.deepEqual(parseProcessStat(`20 (with ) spaces) ${fields.join(" ")}`), {
    ppid: 10,
    startTicks: "12345",
    comm: "with ) spaces",
  });
  assert.throws(() => parseProcessStat("broken"), /Malformed/);
  const rows = [
    { pid: 10, ppid: 1, comm: "Runner.Worker", startTicks: "111", rssBytes: 2 },
    { pid: 20, ppid: 10, comm: "node", startTicks: "222", rssBytes: 3 },
    { pid: 30, ppid: 1, comm: "Runner.Worker", startTicks: "333", rssBytes: 100 },
  ];
  assert.deepEqual(
    findRunnerRoot(rows, 20, () => "/runner/Runner.Worker"),
    { pid: 10, startTicks: "111", exe: "Runner.Worker" },
  );
  assert.throws(() => findRunnerRoot(rows, 20, () => "/runner/node"), /verified/);
  assert.equal(processFamilyRss(rows, 10), 5);
});

test("memory budgets require one job Worker in the existing hosted unit", () => {
  const rows = [
    { pid: 10, ppid: 1, comm: "Runner.Worker", startTicks: "111", rssBytes: 2 },
    { pid: 20, ppid: 10, comm: "node", startTicks: "222", rssBytes: 3 },
  ];
  const exe = () => "/runner/Runner.Worker";
  const group = () => "0::/system.slice/hosted-compute-agent.service\n";
  assert.equal(sdkBudgetRoot(rows, 20, exe, group).pid, 10);
  assert.throws(
    () => sdkBudgetRoot(rows, 20, exe, () => "0::/system.slice/shared.service"),
    /disposable/,
  );
  assert.throws(
    () => sdkBudgetRoot([...rows, { ...rows[0]!, pid: 30 }], 20, exe, group),
    /one Worker/,
  );
  assert.throws(() => sdkBudgetRoot(rows, 20, () => "/runner/other", group), /verified/);
});

test("budget restoration preserves foreign changes and accepts partial application", () => {
  const original = { MemoryMax: "infinity", MemorySwapMax: "infinity" };
  const applied = { MemoryMax: String(15 * 1024 ** 3), MemorySwapMax: "0" };
  for (const current of [original, applied, { ...original, MemoryMax: applied.MemoryMax }]) {
    assert.deepEqual(sdkBudgetRestoreProperties(original, current), original);
  }
  assert.throws(
    () => sdkBudgetRestoreProperties(original, { ...applied, MemoryMax: "42" }),
    /outside this task/,
  );
  assert.throws(
    () => sdkBudgetRestoreProperties({ ...original, MemoryMax: "bad" }, applied),
    /outside this task/,
  );
  assert.throws(() => sdkBudgetRestoreProperties(original, original, true), /outside this task/);
  assert.deepEqual(sdkBudgetRestoreProperties(original, applied, true), original);
});

test("cache observation accepts only the pinned action entrypoints", () => {
  for (const name of ["node", "node24", "MainThread"]) {
    assert.equal(isNodeProcessName(name), true);
  }
  assert.equal(isNodeProcessName("other"), false);
  const base = "/runner/_actions/actions/cache/55cc8345863c7cc4c66a329aec7e433d2d1c52a9";
  assert.equal(cacheOperation(`/node\0${base}/restore/../dist/restore-only/index.js\0`), "restore");
  assert.equal(cacheOperation(`/node\0${base}/dist/save-only/index.js\0`), "save");
  assert.equal(cacheOperation(`/node\0${base}/dist/fake/index.js\0`), undefined);
  assert.equal(
    cacheOperation(`/node\0${base.replace("55cc", "dead")}/dist/save-only/index.js\0`),
    undefined,
  );
  assert.deepEqual(parseHostCpu("cpu 1 2 3 4 5 6 7 8 9 10\ncpu0 1\n"), {
    user: 1,
    nice: 2,
    system: 3,
    idle: 4,
    iowait: 5,
    irq: 6,
    softirq: 7,
    steal: 8,
  });
  assert.throws(() => parseHostCpu("cpu 1 NaN\n"), /Malformed/);
});

test.skipIf(process.platform === "win32")(
  "ready and stop IPC bind a complete immutable report and remove the socket",
  async () => {
    const f = fixture();
    try {
      const running = monitorSdkWindow(f.options);
      const ready = await requestSdkWindow(f.paths, "fixture", "ready");
      assert.equal(ready.event, "ready");
      await delay(35);
      assert.equal((await requestSdkWindow(f.paths, "fixture", "stop")).status, 0);
      assert.equal(await running, 0);
      const report = JSON.parse(fs.readFileSync(f.paths.output, "utf8"));
      assert.equal(report.schema, "openclaw-ci-sdk-window.v1");
      assert.equal(report.status, 0);
      assert.ok(report.sampleCount >= 2);
      assert.equal(report.peakFamilyRssBytes, 60);
      assert.equal(report.peakProcessRssBytes, 30);
      assert.equal(report.cacheProcesses.length, 1);
      assert.equal(report.cacheProcesses[0].operation, "restore");
      assert.ok(report.monitorCpuSeconds >= 0);
      assert.ok(report.hostCpu.delta.user > 0);
      assert.equal(fs.existsSync(f.paths.directory), false);
      await assert.rejects(monitorSdkWindow(f.options), /already exists/);
    } finally {
      f.cleanup();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "retains decreasing Linux iowait without invalidating active CPU measurements",
  async () => {
    const f = fixture();
    try {
      const running = monitorSdkWindow({
        ...f.options,
        read: () => {
          const observation = f.options.read();
          observation.hostCpu.iowait = 1000 - observation.hostCpu.user;
          return observation;
        },
      });
      await requestSdkWindow(f.paths, "fixture", "ready");
      await requestSdkWindow(f.paths, "fixture", "stop");
      assert.equal(await running, 0);
      const report = JSON.parse(fs.readFileSync(f.paths.output, "utf8"));
      assert.ok(report.hostCpu.delta.iowait < 0);
      assert.ok(report.hostCpu.delta.user > 0);
    } finally {
      f.cleanup();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "rejects an observed swap violation even when the final limit is zero again",
  async () => {
    const f = fixture();
    let samples = 0;
    try {
      const status = await monitorSdkWindow({
        ...f.options,
        read: () => ({ ...f.options.read(), swapMax: ++samples === 2 ? "max" : "0" }),
      });
      assert.equal(status, 125);
      const report = JSON.parse(fs.readFileSync(f.paths.output, "utf8"));
      assert.deepEqual(report.memorySwapMax, { before: "0", after: "0" });
      assert.match(report.errors.join("\n"), /enabled swap limit/);
    } finally {
      f.cleanup();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "retains the failing final swap limit instead of the last successful sample",
  async () => {
    const f = fixture();
    let samples = 0;
    try {
      assert.equal(
        await monitorSdkWindow({
          ...f.options,
          read: () => ({ ...f.options.read(), swapMax: ++samples === 1 ? "0" : "max" }),
        }),
        125,
      );
      const report = JSON.parse(fs.readFileSync(f.paths.output, "utf8"));
      assert.deepEqual(report.memorySwapMax, { before: "0", after: "max" });
      assert.match(report.errors.join("\n"), /enabled swap limit: max/);
    } finally {
      f.cleanup();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "report write failure rejects completion without replacing existing evidence",
  async () => {
    const f = fixture();
    try {
      const running = monitorSdkWindow(f.options);
      await requestSdkWindow(f.paths, "fixture", "ready");
      fs.writeFileSync(f.paths.output, "existing evidence\n", { flag: "wx" });
      await assert.rejects(requestSdkWindow(f.paths, "fixture", "stop"), /failed/);
      assert.equal(await running, 125);
      assert.equal(fs.readFileSync(f.paths.output, "utf8"), "existing evidence\n");
      assert.equal(fs.existsSync(f.paths.directory), false);
    } finally {
      f.cleanup();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a watch CLI can exit immediately after its complete acknowledgement flushes",
  async () => {
    const f = fixture();
    let child;
    let exited;
    try {
      const { read, ...serial } = f.options;
      const snapshot = read();
      const moduleUrl = new URL("../../scripts/perf/ci-sdk-window-measure.mjs", import.meta.url)
        .href;
      const script = `import {monitorSdkWindow} from ${JSON.stringify(moduleUrl)};
      const options = ${JSON.stringify(serial)};
      options.read = () => (${JSON.stringify(snapshot)});
      process.exit(await monitorSdkWindow(options));`;
      child = spawn(resolveTestNodeExecPath(), ["--input-type=module", "--eval", script], {
        stdio: "ignore",
      });
      exited = once(child, "exit");
      await requestSdkWindow(f.paths, "fixture", "ready");
      assert.equal((await requestSdkWindow(f.paths, "fixture", "stop")).status, 0);
      assert.equal((await exited)[0], 0);
      assert.equal(fs.existsSync(f.paths.directory), false);
    } finally {
      if (child && child.exitCode === null) {
        child.kill("SIGTERM");
      }
      if (exited) {
        await exited;
      }
      f.cleanup();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a replaced runner invalidates the report without signalling any process",
  async () => {
    const f = fixture();
    try {
      const running = monitorSdkWindow(f.options);
      await requestSdkWindow(f.paths, "fixture", "ready");
      f.replace();
      assert.equal(await running, 125);
      const report = JSON.parse(fs.readFileSync(f.paths.output, "utf8"));
      assert.equal(report.status, 125);
      assert.match(report.errors.join("\n"), /identity changed/);
      assert.equal(fs.existsSync(f.paths.directory), false);
    } finally {
      f.cleanup();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "deadline writes failed evidence and closes the owned listener",
  async () => {
    const f = fixture();
    try {
      const running = monitorSdkWindow({ ...f.options, deadlineMs: 100 });
      await requestSdkWindow(f.paths, "fixture", "ready");
      assert.equal(await running, 124);
      const report = JSON.parse(fs.readFileSync(f.paths.output, "utf8"));
      assert.equal(report.timedOut, true);
      assert.equal(report.status, 124);
      assert.equal(fs.existsSync(f.paths.directory), false);
    } finally {
      f.cleanup();
    }
  },
);

test.skipIf(process.platform === "win32")("stop rejects an invalid acknowledgement", async () => {
  const f = fixture();
  const server = net.createServer((socket) =>
    socket.on("data", () => socket.end('{"event":"complete"}\n')),
  );
  try {
    fs.mkdirSync(f.paths.directory, { mode: 0o700 });
    await new Promise<void>((resolve) => {
      server.listen(f.paths.socket, resolve);
    });
    await assert.rejects(requestSdkWindow(f.paths, "fixture", "stop"), /Invalid/);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    f.cleanup();
  }
});
