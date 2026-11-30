import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { availableParallelism, cpus, loadavg, totalmem } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  createGatewayLoadResources,
  parseGatewayCounters,
} from "./gateway-bench-load-resources.ts";
import {
  assertExactSha,
  parseVitestExecutionReport,
  sha256,
  writeJsonAtomic,
  withTerminalManifest,
} from "./vitest-pair-benchmark-contract.mts";

// Keep the treatment fixed: these six fixtures move from serial to two workers.
const files = [
  "browser-pair-code",
  "chat-provider-failure-cause",
  "gateway-fresh-visit",
  "labs-graduation",
  "provider-browser-login-first-model",
  "required-human-action",
].map((name) => `ui/src/e2e/${name}.real-gateway.e2e.test.ts`);

export async function measurePrebuiltUiSample(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "prebuilt-sample": { type: "boolean" },
      "cgroup-parent": { type: "string" },
      output: { type: "string" },
      role: { type: "string" },
    },
  });
  const [revision] = positionals;
  assert(revision && positionals.length === 1, "one exact workload revision is required");
  assertExactSha(revision, "workload revision");
  assert.equal(process.platform, "linux", "measurement requires Linux cgroup v2");
  assert.equal(availableParallelism(), 4, "use the same observed four-CPU host for both arms");
  assert(values.role === "baseline" || values.role === "candidate", "choose a sample role");
  assert(values.output && values["cgroup-parent"], "output and delegated cgroup parent required");
  const root = realpathSync(process.cwd());
  const harnessRoot = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const assertSource = () => {
    assert.equal(git(root, "rev-parse", "HEAD"), revision);
    assert.equal(git(root, "status", "--porcelain", "--untracked-files=all"), "");
  };
  assertSource();
  assert.equal(git(harnessRoot, "status", "--porcelain", "--untracked-files=all"), "");
  const output = path.resolve(values.output);
  assert(
    path.relative(root, output).startsWith(`..${path.sep}`),
    "write proof outside the workload checkout",
  );
  const inventory = await import(
    pathToFileURL(path.join(root, "test/vitest/vitest.ui-paths.mjs")).href
  );
  const parallel = new Set<string>(inventory.uiE2ePrebuiltParallelTestFiles);
  assert(
    files.every((file) => parallel.has(file) === (values.role === "candidate")),
    "workload does not contain the requested scheduling treatment",
  );
  const inputs = files.map((file) => ({
    file,
    sha256: sha256(readFileSync(path.join(root, file))),
  }));
  const parent = realpathSync(values["cgroup-parent"]);
  assert(parent.startsWith("/sys/fs/cgroup/"), "use a delegated cgroup v2 parent");
  const limits = [];
  for (let directory = parent; ; directory = path.dirname(directory)) {
    limits.push(
      Object.fromEntries(
        ["cpu.max", "cpuset.cpus.effective", "memory.max", "memory.swap.max"].map((name) => {
          const file = path.join(directory, name);
          return [name, existsSync(file) ? readFileSync(file, "utf8").trim() : null];
        }),
      ),
    );
    if (directory === "/sys/fs/cgroup") {
      break;
    }
  }
  const resources = createGatewayLoadResources(parent);
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, 10 * 60_000);
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  let logFd: number | undefined;
  let closed = false;
  try {
    const memory = () => ({
      peakBytes: Number(readFileSync(path.join(resources.directory, "memory.peak"), "utf8")),
      events: parseGatewayCounters(
        readFileSync(path.join(resources.directory, "memory.events"), "utf8"),
      ),
    });
    memory(); // Fail before launching if the delegated leaf lacks memory accounting.
    mkdirSync(output); // Refuse to overwrite an earlier sample.
    logFd = openSync(path.join(output, "vitest.log"), "wx");
    const report = path.join(output, "vitest.json");
    const args = [
      "scripts/run-vitest.mjs",
      "run",
      "--config",
      "test/vitest/vitest.ui-e2e-prebuilt.config.ts",
      ...files,
      "--maxWorkers=2",
      "--reporter=json",
      "--includeTaskLocation",
      "--outputFile",
      report,
    ];
    const host = {
      node: process.version,
      cpu: cpus()[0]?.model,
      cpus: availableParallelism(),
      ramBytes: totalmem(),
      status: readFileSync("/proc/self/status", "utf8")
        .split("\n")
        .filter((line) => /^(Cpus_allowed_list|Mems_allowed_list):/u.test(line)),
      load: loadavg(),
      limits,
    };
    resources.start();
    const started = performance.now();
    const code = await new Promise<number | null>((resolve, reject) => {
      // Join before exec so Chromium, Gateways and short-lived children inherit the leaf.
      const child = spawn(
        "/bin/sh",
        [
          "-ec",
          'printf "%s\\n" "$$" > "$1/cgroup.procs"; shift; exec "$@"',
          "ui-e2e-measure",
          resources.directory,
          process.execPath,
          ...args,
        ],
        {
          cwd: root,
          stdio: ["ignore", logFd!, logFd!],
          signal: controller.signal,
          env: { ...process.env, CI: "1", OPENCLAW_VITEST_MAX_WORKERS: "2" },
        },
      );
      child.once("error", reject);
      child.once("close", resolve);
    });
    const wallMs = performance.now() - started;
    const counters = resources.read();
    const usage = resources.finish();
    const budget = memory();
    const cleanup = await resources.close();
    closed = true;
    assert.equal(code, 0, "browser workload failed; retain the sample log");
    assert.equal(cleanup.forced, false, "workload left live children");
    assert.deepEqual(usage.errors, [], "process-tree sampling failed");
    assert(Number.isSafeInteger(budget.peakBytes) && budget.peakBytes > 0);
    assert.equal(budget.events.oom, 0);
    assert.equal(budget.events.oom_kill, 0);
    assertSource();
    const execution = parseVitestExecutionReport(report, root, {
      id: "prebuilt-ui",
      critical: true,
      files,
    });
    assert.equal(execution.counts.numPassedTests, 11);
    assert.equal(execution.counts.numPendingTests + execution.counts.numTodoTests, 0);
    const result = {
      version: 1,
      role: values.role,
      revision,
      harnessRevision: git(harnessRoot, "rev-parse", "HEAD"),
      inputs,
      host,
      loadAfter: loadavg(),
      wallMs,
      cpuMs: counters.cpuUs / 1000,
      peakMemoryBytes: budget.peakBytes,
      sampledPeakTreeRssBytes: usage.peakRssBytes,
      sampleIntervalMs: usage.sampleIntervalMs,
      execution,
      cleanup,
    };
    writeJsonAtomic(path.join(output, "measurement.json"), result);
    console.log(JSON.stringify(result));
    return result;
  } finally {
    clearTimeout(timer);
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
    if (logFd !== undefined) {
      closeSync(logFd);
    }
    // On failures, the resource owner kills only this sample's delegated leaf.
    if (!closed) {
      await resources.close();
    }
  }
}

/** Compare checkouts provisioned by the performance workflow; never create or switch them. */
export async function measurePrebuiltUiPair(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "prebuilt-pair": { type: "boolean" },
      baseline: { type: "string" },
      "baseline-sha": { type: "string" },
      candidate: { type: "string" },
      "candidate-sha": { type: "string" },
      "pnpm-bin": { type: "string" },
      "cgroup-parent": { type: "string" },
      output: { type: "string" },
    },
  });
  assert.equal(process.platform, "linux");
  assert.equal(availableParallelism(), 4);
  assert(values.output && values["pnpm-bin"] && values["cgroup-parent"]);
  const output = path.resolve(values.output);
  const harness = fileURLToPath(
    new URL("../perf/ui-e2e-worker-affinity-measure.mts", import.meta.url),
  );
  const { runOwnedCommand, withVitestPairDeadline } = await import("./vitest-pair-benchmark.mts");
  const arms = (["baseline", "candidate"] as const).map((role) => {
    const directory = values[role];
    const revision = values[`${role}-sha`];
    assert(directory && revision);
    assertExactSha(revision, role);
    const root = realpathSync(directory);
    assert.equal(
      execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
      revision,
    );
    return { role, root, revision };
  });
  assert.notEqual(arms[0]!.root, arms[1]!.root);
  mkdirSync(output, { recursive: true });
  await withTerminalManifest(output, () =>
    withVitestPairDeadline(async (deadline) => {
      const preparation = [];
      const run = async (
        root: string,
        name: string,
        bin: string,
        args: string[],
        env = process.env,
      ) => {
        const result = await runOwnedCommand({
          bin,
          args,
          cwd: root,
          env: {
            ...env,
            CI: "1",
            PATH: [path.dirname(values["pnpm-bin"]!), env.PATH]
              .filter(Boolean)
              .join(path.delimiter),
          },
          deadline,
          logPath: path.join(output, `${name}.log`),
          timeoutMs: 30 * 60_000,
        });
        assert.equal(result.exitCode, 0, `${name} failed; inspect its log`);
        return result.durationMs;
      };
      for (const arm of arms) {
        const installMs = await run(arm.root, `${arm.role}-install`, values["pnpm-bin"]!, [
          "install",
          "--frozen-lockfile",
        ]);
        const buildMs = await run(arm.root, `${arm.role}-build`, values["pnpm-bin"]!, ["build"], {
          ...process.env,
          OPENCLAW_BUILD_PRIVATE_QA: "1",
          OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: "1",
        });
        preparation.push({ ...arm, installMs, buildMs });
      }
      await run(arms[1]!.root, "chromium-install", values["pnpm-bin"]!, [
        "exec",
        "playwright",
        "install",
        "--with-deps",
        "chromium",
      ]);
      writeJsonAtomic(path.join(output, "preparation.json"), preparation);
      const measurements: Awaited<ReturnType<typeof measurePrebuiltUiSample>>[] = [];
      for (let pair = 1; pair <= 5; pair++) {
        for (const arm of arms) {
          const sample = path.join(output, `${arm.role}-${pair}`);
          await run(arm.root, `${arm.role}-${pair}-command`, process.execPath, [
            harness,
            arm.revision,
            "--prebuilt-sample",
            "--role",
            arm.role,
            "--cgroup-parent",
            values["cgroup-parent"]!,
            "--output",
            sample,
          ]);
          measurements.push(
            JSON.parse(readFileSync(path.join(sample, "measurement.json"), "utf8")),
          );
        }
      }
      const first = measurements[0]!;
      for (const sample of measurements) {
        assert.deepEqual(sample.inputs, first.inputs, "test source changed between arms");
        assert.equal(
          sample.execution.digest,
          first.execution.digest,
          "executed cases changed between arms",
        );
      }
      const summarize = (role: string) => {
        const samples = measurements.filter((sample) => sample.role === role);
        const percentile = (
          key: "wallMs" | "cpuMs" | "peakMemoryBytes" | "sampledPeakTreeRssBytes",
          fraction: number,
        ) => {
          const ordered = samples
            .map((sample) => sample[key])
            .toSorted((left, right) => left - right);
          return ordered[Math.ceil(ordered.length * fraction) - 1]!;
        };
        return {
          medianWallMs: percentile("wallMs", 0.5),
          p95WallMs: percentile("wallMs", 0.95),
          medianCpuMs: percentile("cpuMs", 0.5),
          medianMemoryBytes: percentile("peakMemoryBytes", 0.5),
          medianRssBytes: percentile("sampledPeakTreeRssBytes", 0.5),
        };
      };
      const baseline = summarize("baseline"),
        candidate = summarize("candidate");
      const accepted =
        candidate.medianWallMs <= baseline.medianWallMs * 0.85 &&
        candidate.p95WallMs <= baseline.p95WallMs &&
        candidate.medianCpuMs <= baseline.medianCpuMs * 1.05 &&
        candidate.medianMemoryBytes <= baseline.medianMemoryBytes * 1.05 &&
        candidate.medianRssBytes <= baseline.medianRssBytes * 1.05;
      writeJsonAtomic(path.join(output, "comparison.json"), { baseline, candidate, accepted });
      assert(accepted, "paired measurements did not meet the preregistered rule");
    }),
  );
}
