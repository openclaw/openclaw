import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vitest";
import {
  collectSdkRun,
  sdkOutputIdentity,
  summarizeSdkRun,
} from "../../scripts/perf/ci-sdk-run-report.mjs";

const expected = {
  runId: "123456",
  runAttempt: "1",
  workloadSha: "a".repeat(40),
  harnessSha: "b".repeat(40),
  variant: "baseline",
};
const at = (ms: number) => new Date(Date.UTC(2026, 11, 18) + ms).toISOString();

test("compares only native declaration outputs in deterministic path order", () => {
  const outputs = { "sdk/b.d.ts": "b", "sdk/a.d.cts": "a", "sdk/.inputs.json": "receipt" };
  const identity = sdkOutputIdentity(outputs, "sdk");
  assert.equal(identity.files, 2);
  assert.deepEqual(identity, sdkOutputIdentity({ "sdk/a.d.cts": "a", "sdk/b.d.ts": "b" }, "sdk"));
  assert.notEqual(
    identity.digest,
    sdkOutputIdentity({ ...outputs, "sdk/b.d.ts": "changed" }, "sdk").digest,
  );
  assert.throws(
    () => sdkOutputIdentity({ "sdk/.inputs.json": "receipt" }, "sdk"),
    /no declaration outputs/,
  );
});

function fixture(variant = "baseline") {
  const identity = { ...expected, variant };
  const entries = ["cold", "warm"].flatMap((cohort, cohortIndex) =>
    Array.from({ length: 5 }, (_, offset) => {
      const stripe = offset + 1;
      const base = cohortIndex * 1000;
      const stamp = (ms: number) => at(base + ms);
      const cacheHit = cohort === "warm";
      const selection = {
        schema: "openclaw-ci-sdk-stripe.v1",
        ...identity,
        cohort,
        stripe,
        cacheHit,
        sdkFreshBeforeRestore: false,
        cacheKey: `ci-sdk-benchmark-${identity.runId}-1-${identity.workloadSha}-Linux-X64-native-sdk-v1-linux-x64-${"c".repeat(64)}-${"d".repeat(64)}`,
        sdkOutputDigest: "e".repeat(64),
        sdkOutputFiles: 15362,
        startedAt: stamp(0),
        finishedAt: stamp(500),
        jobStatus: "success",
        phaseOutcomes: { core: "success", extensions: "success" },
      };
      const window = {
        schema: "openclaw-ci-sdk-window.v1",
        status: 0,
        errors: [] as string[],
        timedOut: false,
        monitorCpuSeconds: 0.025,
        image: { os: "ubuntu24", version: "20261215.1" },
        sample: `sdk-${cohort}-${stripe}`,
        sourceSha: identity.workloadSha,
        harnessSha: identity.harnessSha,
        startedAt: stamp(10),
        finishedAt: stamp(400),
        root: { pid: 100, startTicks: "999", exe: "Runner.Worker" },
        sampleCount: 8,
        sampleIntervalMs: 50,
        maxSampleGapMs: 55,
        peakFamilyRssBytes: stripe * 1000,
        peakProcessRssBytes: stripe * 500,
        cacheProcesses: [
          {
            operation: "restore",
            pid: 101,
            startTicks: "1000",
            firstSeenAt: stamp(110),
            lastSeenAt: stamp(110),
          },
          ...(!cacheHit && stripe === 1
            ? [
                {
                  operation: "save",
                  pid: 102,
                  startTicks: "1001",
                  firstSeenAt: stamp(180),
                  lastSeenAt: stamp(185),
                },
              ]
            : []),
        ],
        hostCpu: {
          scope: "whole-host-including-background",
          bootId: `00000000-0000-4000-8000-${String(cohortIndex * 5 + stripe).padStart(12, "0")}`,
          clockTicks: 100,
          before: {
            user: 100,
            nice: 0,
            system: 100,
            idle: 100,
            iowait: 0,
            irq: 0,
            softirq: 0,
            steal: 0,
          },
          after: {
            user: 200,
            nice: 0,
            system: 200,
            idle: 300,
            iowait: 0,
            irq: 0,
            softirq: 0,
            steal: 0,
          },
        },
      };
      const phase = (name: string, start: number, end: number, emit = false) => ({
        version: 1,
        phase: name,
        stripe,
        sample: window.sample,
        status: 0,
        nativeStatus: 0,
        captureComplete: true,
        receiptValid: true,
        sourceSha: identity.workloadSha,
        node: "v24.24.0",
        platform: "linux",
        arch: "x64",
        lockSha256: "f".repeat(64),
        cpus: 4,
        memoryCapacityBytes: 16 * 1024 ** 3,
        memoryUnresolved: false,
        cpuQuotas: ["max 100000"],
        memoryLimits: ["max"],
        startedAt: stamp(start),
        finishedAt: stamp(end),
        wallSeconds: (end - start) / 1000,
        cpuSeconds: 0.1,
        maxProcessRssBytes: 100,
        sampledFamilyRssBytes: 150,
        familySamples: 2,
        sampleIntervalMs: 50,
        sdkEmits: emit ? [15362] : [],
        sdkFreshChecks: cacheHit ? 1 : 0,
        sdkRestores: name === "restore" ? 1 : 0,
      });
      const phases: Record<string, ReturnType<typeof phase>> = variant === "baseline"
        ? {
            key: phase("key", 20, 30),
            core: phase("core", 50, 100),
            extensions: phase("extensions", 200, 300, !cacheHit),
          }
        : {
            core: phase("core", 20, 80),
            key: phase("key", 90, 100),
            extensions: phase("extensions", 200, 300, !cacheHit && stripe !== 1),
          };
      if (cacheHit) {
        phases.restore = phase(
          "restore",
          variant === "baseline" ? 35 : 110,
          variant === "baseline" ? 40 : 120,
        );
      }
      if (!cacheHit && stripe === 1) {
        phases.pack = phase(
          "pack",
          variant === "baseline" ? 310 : 160,
          variant === "baseline" ? 320 : 170,
        );
        if (variant === "candidate") {
          phases.prepare = phase("prepare", 110, 150, true);
        }
      }
      return { selection, window, phases };
    }),
  );
  return { identity, entries };
}

function requiredEntry(entries: ReturnType<typeof fixture>["entries"], index: number) {
  const entry = entries[index];
  assert.ok(entry, `Missing fixture entry ${index}`);
  return entry;
}

function requiredPhase(entry: ReturnType<typeof requiredEntry>, name: string) {
  const phase = entry.phases[name];
  assert.ok(phase, `Missing fixture phase ${name}`);
  return phase;
}

test("aggregates complete runs while keeping RSS maxima distinct from CPU sums", () => {
  for (const variant of ["baseline", "candidate"]) {
    const { entries, identity } = fixture(variant);
    const result = summarizeSdkRun(entries, identity);
    assert.equal(result.qualified, false);
    assert.equal(result.cold.peakFamilyRssBytes, 5000);
    assert.equal(result.cold.peakProcessRssBytes, 2500);
    assert.equal(result.cold.hostActiveCpuSeconds, 10);
    assert.equal(result.cold.monitorCpuSeconds, 0.125);
    const image = result.cold.images[0];
    assert.ok(image, "Missing cold image provenance");
    assert.equal(image.version, "20261215.1");
    assert.equal(result.cold.sdkEmissions, 5);
    assert.equal(result.warm.sdkEmissions, 0);
    assert.ok(result.cold.fiveWayNativeOverlapSeconds > 0);
  }
});

test("rejects duplicate/missing stripes and foreign source custody", () => {
  const { entries, identity } = fixture();
  assert.throws(() => summarizeSdkRun(entries.slice(1), identity), /exactly ten/);
  const duplicate = structuredClone(entries);
  duplicate[1] = requiredEntry(duplicate, 0);
  assert.throws(() => summarizeSdkRun(duplicate, identity), /Duplicate stripe/);
  requiredEntry(entries, 3).selection.workloadSha = "0".repeat(40);
  assert.throws(() => summarizeSdkRun(entries, identity), /custody/);
});

test("rejects missing warm cache and rejected native restoration", () => {
  const { entries, identity } = fixture();
  const warm = requiredEntry(entries, 5);
  warm.selection.cacheHit = false;
  assert.throws(() => summarizeSdkRun(entries, identity), /warm cache/);
  warm.selection.cacheHit = true;
  requiredPhase(warm, "restore").sdkRestores = 0;
  assert.throws(() => summarizeSdkRun(entries, identity), /Unvalidated native restore/);
});

test("rejects a warm-shaped replay masquerading as the cold cohort", () => {
  const { entries, identity } = fixture();
  for (let i = 0; i < 5; i++) {
    const replay = structuredClone(requiredEntry(entries, i + 5));
    replay.selection.cohort = "cold";
    replay.window.sample = `sdk-cold-${i + 1}`;
    for (const phase of Object.values(replay.phases)) {
      phase.sample = replay.window.sample;
    }
    entries[i] = replay;
  }
  assert.throws(() => summarizeSdkRun(entries, identity), /producer must start with a cache miss/);
});

test("requires a real cold emission and the cold-to-warm barrier", () => {
  const { entries, identity } = fixture();
  const extensions = requiredPhase(requiredEntry(entries, 0), "extensions");
  extensions.sdkEmits = [];
  assert.throws(() => summarizeSdkRun(entries, identity), /producer did not emit/);
  extensions.sdkEmits = [15362];
  for (let i = 0; i < 5; i++) {
    entries[i] = JSON.parse(JSON.stringify(requiredEntry(entries, i)), (_key, value) =>
      typeof value === "string" && value.startsWith("2026-12-18T")
        ? new Date(Date.parse(value) + 1000).toISOString()
        : value,
    );
  }
  assert.throws(() => summarizeSdkRun(entries, identity), /Warm cohort started before/);
});

test("requires unprepared initial SDK and identical native outputs", () => {
  const { entries, identity } = fixture();
  const consumer = requiredEntry(entries, 1);
  consumer.selection.sdkFreshBeforeRestore = true;
  assert.throws(() => summarizeSdkRun(entries, identity), /initially unprepared/);
  consumer.selection.sdkFreshBeforeRestore = false;
  consumer.selection.sdkOutputDigest = "0".repeat(64);
  assert.throws(() => summarizeSdkRun(entries, identity), /outputs differ/);
});

test("rejects hidden warm compiles and missing cache process observations", () => {
  const { entries, identity } = fixture();
  const warm = requiredEntry(entries, 5);
  const extensions = requiredPhase(warm, "extensions");
  extensions.sdkEmits.push(15362);
  assert.throws(() => summarizeSdkRun(entries, identity), /Warm SDK unexpectedly compiled/);
  extensions.sdkEmits = [];
  warm.window.cacheProcesses = [];
  assert.throws(() => summarizeSdkRun(entries, identity), /Cache restore client was not observed/);
});

test("rejects broad overlapping windows whose native work is serial", () => {
  const { entries, identity } = fixture();
  for (let stripe = 0; stripe < 5; stripe++) {
    const entry = requiredEntry(entries, stripe);
    entry.selection.startedAt = at(0);
    entry.selection.finishedAt = at(5000);
    entry.window.startedAt = at(1);
    entry.window.finishedAt = at(4999);
    for (const phase of Object.values(entry.phases)) {
      phase.startedAt = at(Date.parse(phase.startedAt) - Date.UTC(2026, 11, 18) + stripe * 600);
      phase.finishedAt = at(Date.parse(phase.finishedAt) - Date.UTC(2026, 11, 18) + stripe * 600);
    }
  }
  const shiftAfterCold = (stamp: string) => new Date(Date.parse(stamp) + 5000).toISOString();
  for (const entry of entries.slice(5)) {
    for (const times of [entry.selection, entry.window, ...Object.values(entry.phases)]) {
      times.startedAt = shiftAfterCold(times.startedAt);
      times.finishedAt = shiftAfterCold(times.finishedAt);
    }
    for (const client of entry.window.cacheProcesses) {
      client.firstSeenAt = shiftAfterCold(client.firstSeenAt);
      client.lastSeenAt = shiftAfterCold(client.lastSeenAt);
    }
  }
  assert.throws(
    () => summarizeSdkRun(entries, identity),
    /No actual five-way cold native-process overlap/,
  );
});

test("rejects decreasing CPU counters and mismatched resource classes", () => {
  const { entries, identity } = fixture();
  const host = requiredEntry(entries, 0).window.hostCpu;
  host.after.user = 99;
  assert.throws(() => summarizeSdkRun(entries, identity), /Decreasing host CPU/);
  host.after.user = 200;
  requiredPhase(requiredEntry(entries, 1), "core").cpus = 2;
  assert.throws(() => summarizeSdkRun(entries, identity), /inputs differ/);
});

test("rejects incomplete native captures and preserves the scheduled Node pin", () => {
  const { entries, identity } = fixture();
  const core = requiredPhase(requiredEntry(entries, 0), "core");
  core.captureComplete = false;
  assert.throws(() => summarizeSdkRun(entries, identity), /Failed native phase/);
  core.captureComplete = true;
  core.nativeStatus = 124;
  assert.throws(() => summarizeSdkRun(entries, identity), /Failed native phase/);
  core.nativeStatus = 0;
  core.node = "v24.22.1";
  assert.throws(() => summarizeSdkRun(entries, identity), /Unexpected toolchain/);
});

test("rejects timeout, sampling errors, and invalid monitor CPU on a nominally successful window", () => {
  const { entries, identity } = fixture();
  const window = requiredEntry(entries, 0).window;
  window.errors.push("sampling failed");
  assert.throws(() => summarizeSdkRun(entries, identity), /failed window capture/);
  window.errors.length = 0;
  window.timedOut = true;
  assert.throws(() => summarizeSdkRun(entries, identity), /failed window capture/);
  window.timedOut = false;
  window.monitorCpuSeconds = Number.NaN;
  assert.throws(() => summarizeSdkRun(entries, identity), /monitor CPU seconds/);
});

test("reads bounded artifact files and refuses symlinked artifacts", () => {
  const root = mkdtempSync(path.join(tmpdir(), "sdk-report-test-"));
  try {
    const { entries, identity } = fixture();
    for (const entry of entries) {
      const s = entry.selection;
      const artifact = path.join(
        root,
        `sdk-benchmark-${s.runId}-${s.runAttempt}-${s.cohort}-${s.stripe}`,
      );
      mkdirSync(artifact);
      writeFileSync(path.join(artifact, "selection.json"), JSON.stringify(s));
      writeFileSync(path.join(artifact, "window.json"), JSON.stringify(entry.window));
      for (const [name, data] of Object.entries(entry.phases)) {
        writeFileSync(path.join(artifact, `${name}.json`), JSON.stringify(data));
        writeFileSync(path.join(artifact, `${name}.log`), "native output\n");
        writeFileSync(path.join(artifact, `${name}.time`), "0.1 0.1 0 1\n");
      }
    }
    assert.equal(collectSdkRun(root, identity).cold.sdkEmissions, 5);
    const artifact = path.join(root, "sdk-benchmark-123456-1-cold-1");
    rmSync(artifact, { recursive: true });
    symlinkSync(path.join(root, "sdk-benchmark-123456-1-cold-2"), artifact, "dir");
    assert.throws(() => collectSdkRun(root, identity), /Invalid artifact directory/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
