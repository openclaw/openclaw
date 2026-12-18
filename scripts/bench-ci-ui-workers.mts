#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { readProcessCgroupV2Snapshot, readProcessMemoryCapacity } from "./lib/process-memory.mts";
import {
  parseVitestExecutionReport,
  type NodeCacheManifest,
} from "./lib/vitest-pair-benchmark-contract.mts";
import { runOwnedCommand, withVitestPairDeadline } from "./lib/vitest-pair-benchmark.mts";

const files = [
  "ui/src/pages/chat/components/chat-clawhub-card.e2e.test.ts",
  "ui/src/e2e/chat-empty-search-return.e2e.test.ts",
  "ui/src/e2e/chat-attributed-identity.e2e.test.ts",
  "ui/src/e2e/people-activity-card.e2e.test.ts",
];
const timingSchema = z.object({
  userCpuSeconds: z.number().finite().nonnegative(),
  systemCpuSeconds: z.number().finite().nonnegative(),
  commandWallSeconds: z.number().finite().nonnegative(),
  maximumResidentKiB: z.number().int().nonnegative(),
});
const timeFormat =
  '{"userCpuSeconds":%U,"systemCpuSeconds":%S,"commandWallSeconds":%e,"maximumResidentKiB":%M}';

export function readUiWorkerCases(text: string, root: string): NodeCacheManifest["expected"] {
  const report = z
    .object({
      testResults: z.array(
        z.object({
          name: z.string().min(1),
          assertionResults: z.array(
            z.object({
              fullName: z.string().min(1),
              status: z.literal("passed"),
              location: z.object({
                line: z.number().int().positive(),
                column: z.number().int().positive(),
              }),
            }),
          ),
        }),
      ),
    })
    .parse(JSON.parse(text));
  return report.testResults.flatMap((file) =>
    file.assertionResults.map((assertion) => ({
      file: path.relative(root, path.resolve(root, file.name)).split(path.sep).join("/"),
      fullName: assertion.fullName,
      status: assertion.status,
      ...assertion.location,
    })),
  );
}

export function assertUiCpuHierarchy(membership: string) {
  if (membership.split("\n").some((line) => line.split(":")[1]?.split(",").includes("cpu"))) {
    throw new Error("UI worker pilot requires a unified CPU hierarchy");
  }
}

export function assertUiCpuQuotas(
  groups: Array<{ directory: string; counters: Record<string, string | null> }>,
  fsImpl: { readFileSync(file: string, encoding: "utf8"): string } = fs,
) {
  for (const { directory, counters } of groups) {
    const value = counters["cpu.max"];
    if (value === null || value === undefined) {
      if (directory === "/sys/fs/cgroup") {
        continue;
      }
      try {
        fsImpl.readFileSync(path.join(directory, "cpu.max"), "utf8");
      } catch (error) {
        if (z.object({ code: z.literal("ENOENT") }).safeParse(error).success) {
          counters["cpu.max.error"] = "ENOENT";
          let controllers: string | undefined;
          try {
            controllers = fsImpl.readFileSync(path.join(directory, "cgroup.controllers"), "utf8");
          } catch {}
          if (controllers !== undefined) {
            counters["cgroup.controllers"] = controllers;
            if (!controllers.trim().split(/\s+/u).includes("cpu")) {
              continue;
            }
          }
        }
      }
      throw new Error("UI worker pilot is missing CPU quota evidence");
    }
    const quota = value.trim().split(/\s+/u);
    if (
      quota.length !== 2 ||
      !(Number(quota[1]) > 0) ||
      (quota[0] !== "max" && !(Number(quota[0]) / Number(quota[1]) >= 4))
    ) {
      throw new Error("UI worker pilot CPU quota is below four CPUs");
    }
  }
}

export function readUiWorkerTiming(text: string) {
  return timingSchema.parse(JSON.parse(text));
}

export function hasUiWorkerRegression(
  baseline: ReturnType<typeof readUiWorkerTiming>,
  candidate: ReturnType<typeof readUiWorkerTiming>,
) {
  return (
    candidate.commandWallSeconds >= baseline.commandWallSeconds * 1.2 ||
    candidate.userCpuSeconds + candidate.systemCpuSeconds >=
      (baseline.userCpuSeconds + baseline.systemCpuSeconds) * 1.2 ||
    candidate.maximumResidentKiB >= baseline.maximumResidentKiB * 1.2
  );
}

export function readUiWorkerExecution(reportText: string) {
  const report = z
    .object({
      testResults: z.array(
        z
          .object({
            name: z.string().min(1),
            status: z.literal("passed"),
            startTime: z.number().finite().nonnegative(),
            endTime: z.number().finite().nonnegative(),
          })
          .refine((file) => file.endTime > file.startTime, "Incomplete UI worker interval"),
      ),
    })
    .parse(JSON.parse(reportText));
  const modules = new Map<string, [number, number]>();
  for (const file of report.testResults) {
    const interval: [number, number] = [file.startTime, file.endTime];
    const previous = modules.get(file.name);
    if (previous && (previous[0] !== interval[0] || previous[1] !== interval[1])) {
      throw new Error("Conflicting UI worker intervals");
    }
    modules.set(file.name, interval);
  }
  const events = [...modules.values()].flatMap(([start, end]) => [
    [start, 1],
    [end, -1],
  ]);
  let active = 0;
  let peak = 0;
  for (const [, change] of events.toSorted((a, b) => a[0]! - b[0]! || a[1]! - b[1]!)) {
    active += change!;
    peak = Math.max(peak, active);
  }
  return {
    overlap: peak,
    intervals: [...modules].map(([file, [startTime, endTime]]) => ({ file, startTime, endTime })),
  };
}

export function uiWorkerArguments(workers: 2 | 4, report: string) {
  return [
    "scripts/run-vitest.mjs",
    "run",
    "--config",
    "test/vitest/vitest.ui-e2e.config.ts",
    "--configLoader",
    "runner",
    ...files,
    `--maxWorkers=${workers}`,
    "--reporter=json",
    "--outputFile",
    report,
  ];
}

function resourceSnapshot() {
  assertUiCpuHierarchy(fs.readFileSync("/proc/self/cgroup", "utf8"));
  const memory = readProcessMemoryCapacity({});
  const cgroups = readProcessCgroupV2Snapshot(
    {},
    { includeMemoryDetails: true, requireFullHierarchy: true },
  );
  const affinity = fs
    .readFileSync("/proc/self/status", "utf8")
    .match(/^Cpus_allowed_list:\s*(.+)$/mu)?.[1];
  if (
    os.availableParallelism() !== 4 ||
    memory.unresolved ||
    memory.capacityBytes === null ||
    memory.capacityBytes < 8 * 1024 ** 3 ||
    !cgroups ||
    !affinity
  ) {
    throw new Error("UI worker pilot requires four Linux CPUs and at least 8 GiB qualified RAM");
  }
  assertUiCpuQuotas(cgroups);
  return {
    capacity: {
      cpus: os.availableParallelism(),
      memoryBytes: memory.capacityBytes,
      affinity,
      cgroups: cgroups.map(({ directory, counters }) => ({
        directory,
        cpuMax: counters["cpu.max"],
        cpuset: counters["cpuset.cpus.effective"],
        memoryMax: counters["memory.max"],
        memoryHigh: counters["memory.high"],
      })),
    },
    memory,
    cgroups,
    load: os.loadavg(),
  };
}

export async function main() {
  if (process.argv.length === 3 && process.argv[2] === "--help") {
    console.log(
      "Run a diagnostic 4→2→4 UI worker pilot on four Linux CPUs. No qualification claim.",
    );
    return;
  }
  if (process.argv.length !== 2) {
    throw new Error("UI worker pilot accepts only --help");
  }
  const root = process.cwd();
  const output = path.join(root, ".artifacts/ui-worker-pilot");
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.mkdirSync(output);
  const write = (name: string, value: unknown) =>
    fs.writeFileSync(path.join(output, name), `${JSON.stringify(value, null, 2)}\n`, {
      flag: "wx",
    });
  const rows: unknown[] = [];
  try {
    if (process.platform !== "linux" || process.version !== "v24.24.0") {
      throw new Error("UI worker pilot requires Linux and Node v24.24.0");
    }
    const initial = resourceSnapshot();
    const inputFiles = [
      ...files,
      "package.json",
      "pnpm-lock.yaml",
      "test/vitest/vitest.ui-e2e.config.ts",
    ];
    const hashes = () =>
      inputFiles.map((file) => [
        file,
        createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
      ]);
    const inputs = hashes();
    const source = () => {
      const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
        encoding: "utf8",
      });
      if (dirty.trim()) {
        throw new Error("UI worker pilot requires clean tracked source");
      }
      return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    };
    const head = source();
    write("definition.json", { diagnosticOnly: true, qualified: false, head, inputs, initial });
    let digest: string | undefined;
    let expected: NodeCacheManifest["expected"] | undefined;
    let baseline: ReturnType<typeof readUiWorkerTiming> | undefined;
    await withVitestPairDeadline(async (deadline) => {
      const setup = await runOwnedCommand({
        bin: process.execPath,
        args: [
          "--import",
          "./scripts/tsx.mjs",
          "scripts/ensure-playwright-chromium.mts",
          "--require-playwright-chromium",
        ],
        cwd: root,
        env: { ...process.env, CI: "1" },
        logPath: path.join(output, "chromium-setup.log"),
        deadline,
        timeoutMs: 300_000,
      });
      if (setup.exitCode !== 0) {
        throw new Error(`Chromium setup failed: ${setup.exitCode}`);
      }
      for (const [index, workers] of ([4, 2, 4] as const).entries()) {
        const before = resourceSnapshot();
        if (
          JSON.stringify(before.capacity) !== JSON.stringify(initial.capacity) ||
          source() !== head ||
          JSON.stringify(hashes()) !== JSON.stringify(inputs)
        ) {
          throw new Error("UI worker pilot inputs or capacity changed");
        }
        const id = `${index + 1}-${workers}-workers`;
        const report = path.join(output, `${id}.json`);
        const time = path.join(output, `${id}.time.json`);
        const log = path.join(output, `${id}.log`);
        const args = [
          "-q",
          "-f",
          timeFormat,
          "-o",
          time,
          process.execPath,
          ...uiWorkerArguments(workers, report),
        ];
        console.log(`Starting UI worker pilot ${id}`);
        const result = await runOwnedCommand({
          bin: "/usr/bin/time",
          args,
          cwd: root,
          env: {
            ...process.env,
            CI: "1",
            OPENCLAW_VITEST_RUNTIME: "node",
            OPENCLAW_UI_E2E_SKIP_REAL_GATEWAY: "1",
            OPENCLAW_UI_E2E_SKIP_PRODUCTION_ARTIFACT: "1",
            OPENCLAW_VITEST_MAX_WORKERS: "4",
            RAYON_NUM_THREADS: "4",
            TOKIO_WORKER_THREADS: "4",
            OPENCLAW_UI_E2E_DIAGNOSTIC_DIR: path.join(output, `${id}-diagnostics`),
          },
          logPath: log,
          deadline,
          timeoutMs: 600_000,
        });
        if (result.exitCode !== 0) {
          throw new Error(`UI worker pilot ${id} failed: ${result.exitCode}`);
        }
        const reportText = fs.readFileSync(report, "utf8");
        expected ??= readUiWorkerCases(reportText, root);
        const execution = parseVitestExecutionReport(
          report,
          root,
          {
            id: "ui-workers",
            critical: true,
            files,
          },
          expected,
        );
        if (
          execution.assertionCount !== 49 ||
          execution.counts.numPassedTests !== 49 ||
          execution.counts.numTodoTests ||
          execution.counts.numPendingTests ||
          execution.counts.numFailedTests
        ) {
          throw new Error("UI worker pilot case coverage changed");
        }
        digest ??= execution.digest;
        if (digest !== execution.digest) {
          throw new Error("UI worker pilot case identities changed");
        }
        const { overlap, intervals } = readUiWorkerExecution(reportText);
        const after = resourceSnapshot();
        if (
          JSON.stringify(after.capacity) !== JSON.stringify(initial.capacity) ||
          source() !== head ||
          JSON.stringify(hashes()) !== JSON.stringify(inputs)
        ) {
          throw new Error("UI worker pilot inputs or capacity changed during execution");
        }
        const row = {
          id,
          workers,
          overlap,
          intervals: intervals.map(({ file, startTime, endTime }) => ({
            file: path.relative(root, file).split(path.sep).join("/"),
            startTime,
            endTime,
          })),
          cases: expected,
          execution,
          timing: readUiWorkerTiming(fs.readFileSync(time, "utf8")),
          before,
          after,
        };
        rows.push(row);
        write(`${id}.result.json`, row);
        console.log(JSON.stringify({ id, workers, overlap, timing: row.timing }));
        if (overlap !== workers) {
          throw new Error(`Observed ${overlap} overlapping modules, expected ${workers}`);
        }
        if (!baseline) {
          baseline = row.timing;
        } else if (workers === 2 && hasUiWorkerRegression(baseline, row.timing)) {
          throw new Error("UI worker pilot reached the 20% regression stop");
        }
      }
    }, 1_800_000);
    write("complete.json", { diagnosticOnly: true, qualified: false, rows });
  } catch (error) {
    write("failed.json", { diagnosticOnly: true, qualified: false, rows, error: String(error) });
    throw error;
  }
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  await main();
}
