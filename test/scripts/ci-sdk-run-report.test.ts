import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vitest";
import {
  collectSdkRun,
  collectSdkConsumers,
  sdkOutputIdentity,
  summarizeSdkConsumers,
  summarizeSdkRun,
} from "../../scripts/perf/ci-sdk-run-report.mjs";
import { SDK_MEMORY_BYTES, SDK_RUNNER_GROUP } from "../../scripts/perf/ci-sdk-window-measure.mjs";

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
        memorySwapMax: { before: "0", after: "0" },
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
            cgroup: `0::${SDK_RUNNER_GROUP}`,
            pid: 101,
            startTicks: "1000",
            firstSeenAt: stamp(variant === "baseline" ? 31 : 101),
            lastSeenAt: stamp(variant === "baseline" ? 32 : 102),
          },
          ...(!cacheHit && stripe === 1
            ? [
                {
                  operation: "save",
                  cgroup: `0::${SDK_RUNNER_GROUP}`,
                  pid: 102,
                  startTicks: "1001",
                  firstSeenAt: stamp(variant === "baseline" ? 330 : 175),
                  lastSeenAt: stamp(variant === "baseline" ? 335 : 180),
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
        cgroups: {
          scope: "observed-hierarchy-not-summed",
          before: [
            `/sys/fs/cgroup${SDK_RUNNER_GROUP}`,
            "/sys/fs/cgroup/system.slice",
            "/sys/fs/cgroup",
          ].map((directory) => ({
            directory,
            counters: {
              "memory.max": String(SDK_MEMORY_BYTES),
              "cpu.max": "max 100000",
              "memory.events": "oom 0\noom_kill 0\n",
            },
          })),
          after: [
            `/sys/fs/cgroup${SDK_RUNNER_GROUP}`,
            "/sys/fs/cgroup/system.slice",
            "/sys/fs/cgroup",
          ].map((directory) => ({
            directory,
            counters: {
              "memory.max": String(SDK_MEMORY_BYTES),
              "cpu.max": "max 100000",
              "memory.events": "oom 0\noom_kill 0\n",
            },
          })),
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
        memoryCapacityBytes: SDK_MEMORY_BYTES,
        memoryUnresolved: false,
        cpuQuotas: ["max 100000"],
        memoryLimits: [String(SDK_MEMORY_BYTES)],
        startedAt: stamp(start),
        finishedAt: stamp(end),
        wallSeconds: (end - start) / 1000,
        cpuSeconds: 0.1,
        maxProcessRssBytes: 1024,
        sampledFamilyRssBytes: 150,
        familySamples: 2,
        sampleIntervalMs: 50,
        sdkEmits: emit ? [15362] : [],
        sdkFreshChecks: name === "extensions" && cacheHit ? 1 : 0,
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
      const initial = {
        root: window.root,
        properties: {
          ActiveState: "active",
          ControlGroup: SDK_RUNNER_GROUP,
          MemoryMax: "infinity",
          MemorySwapMax: "infinity",
        },
        kernel: { "memory.max": "max", "memory.swap.max": "max", "cpu.max": "max 100000" },
      };
      const budget = {
        original: {
          version: 1,
          sample: window.sample,
          runId: identity.runId,
          job: `sdk-${cohort}`,
          before: initial,
        },
        applied: {
          ...initial,
          capacityBytes: SDK_MEMORY_BYTES,
          properties: {
            ...initial.properties,
            MemoryMax: String(SDK_MEMORY_BYTES),
            MemorySwapMax: "0",
          },
          kernel: {
            ...initial.kernel,
            "memory.max": String(SDK_MEMORY_BYTES),
            "memory.swap.max": "0",
          },
        },
        restored: structuredClone(initial),
      };
      return { selection, window, phases, budget };
    }),
  );
  return { identity, entries };
}

function requiredEntry(entries: ReturnType<typeof fixture>["entries"], index: number) {
  const entry = entries[index];
  assert.ok(entry, `Missing fixture entry ${index}`);
  return entry;
}

function consumerFixture() {
  const { identity, entries } = fixture();
  const template = requiredEntry(entries, 0);
  const cases = [
    ["producer", "seed", ["key", "prepare", "pack"]],
    ["central", "absent", ["key", "extensions", "scripts"]],
    ["central", "exact", ["key", "restore", "extensions", "scripts"]],
    ["boundary", "absent", ["key", "boundary-compile", "boundary-canary"]],
    ["boundary", "exact", ["key", "restore", "boundary-compile", "boundary-canary"]],
  ] as const;
  return {
    identity,
    entries: cases.map(([consumer, cohort, sequence], index) => {
      const entry = structuredClone(template);
      const stamp = (ms: number) => at(index * 1000 + ms);
      const stripe = consumer === "central" ? 6 : 1;
      const sample =
        consumer === "producer" ? "sdk-producer-1" : `sdk-consumer-${consumer}-${cohort}`;
      const phases = Object.fromEntries(
        sequence.map((name, phaseIndex) => [
          name,
          Object.assign({}, requiredPhase(entry, "key"), {
            phase: name,
            stripe,
            sample,
            startedAt: stamp(20 + phaseIndex * 100),
            finishedAt: stamp(30 + phaseIndex * 100),
            sdkRestores: name === "restore" ? 1 : 0,
            sdkFreshChecks:
              cohort === "exact" && (name === "extensions" || name === "boundary-compile") ? 1 : 0,
            sdkEmits: cohort !== "exact" && phaseIndex === 1 ? [15362] : [],
          }),
        ]),
      );
      const operation = consumer === "producer" ? "save" : "restore";
      entry.window.sample = sample;
      entry.window.startedAt = stamp(10);
      entry.window.finishedAt = stamp(900);
      entry.window.cacheProcesses =
        cohort === "absent"
          ? []
          : [
              {
                operation,
                cgroup: `0::${SDK_RUNNER_GROUP}`,
                pid: 101,
                startTicks: "1000",
                firstSeenAt: stamp(operation === "save" ? 240 : 40),
                lastSeenAt: stamp(operation === "save" ? 250 : 50),
              },
            ];
      entry.budget.original.sample = sample;
      entry.budget.original.job = consumer === "producer" ? "sdk-producer" : "sdk-consumer";
      return Object.assign(entry, {
        phases,
        selection: Object.assign(entry.selection, {
          schema: "openclaw-ci-sdk-consumer.v1",
          consumer,
          cohort,
          stripe,
          cacheHit: cohort === "exact",
          formatCheck: false,
          startedAt: stamp(0),
          finishedAt: stamp(950),
          phaseOutcomes: Object.fromEntries(sequence.map((name) => [name, "success"])),
        }),
        nativeEvidence: {
          "boundary-compile": { compiled: 1, packages: ["fixture-plugin"] },
          "boundary-canary": { canaries: 1 },
        },
      });
    }),
  };
}

test("requires a producer and all four fresh SDK consumer cases", () => {
  const { identity, entries } = consumerFixture();
  const report = summarizeSdkConsumers(entries, identity);
  assert.equal(report.qualified, false);
  assert.equal(report.producer.sdkEmissions, 1);
  assert.equal(report.consumers.central.absent.sdkEmissions, 1);
  assert.equal(report.consumers.boundary.exact.sdkEmissions, 0);
  assert.deepEqual(report.boundaryPackages, ["fixture-plugin"]);
  assert.throws(() => summarizeSdkConsumers(entries.slice(1), identity), /one producer and four/);
  for (const mutate of [
    (rows: typeof entries) => {
      rows[1] = rows[0]!;
    },
    (rows: typeof entries) => {
      rows[2]!.phases.restore!.sdkEmits = [1];
    },
    (rows: typeof entries) => {
      rows[3]!.nativeEvidence["boundary-compile"].compiled = 0;
    },
    (rows: typeof entries) => {
      rows[2]!.phases.extensions!.sdkFreshChecks = 0;
    },
    (rows: typeof entries) => {
      rows[1]!.phases.key!.sdkEmits = rows[1]!.phases.extensions!.sdkEmits;
      rows[1]!.phases.extensions!.sdkEmits = [];
    },
    (rows: typeof entries) => {
      rows[4]!.window.finishedAt = at(4000 + 40 * 60_000 + 11);
      rows[4]!.selection.finishedAt = at(4000 + 40 * 60_000 + 50);
    },
  ]) {
    const changed = structuredClone(entries);
    mutate(changed);
    assert.throws(() => summarizeSdkConsumers(changed, identity));
  }
});

function requiredPhase(entry: ReturnType<typeof requiredEntry>, name: string) {
  const phase = entry.phases[name];
  assert.ok(phase, `Missing fixture phase ${name}`);
  return phase;
}

function nativeKeyRecord(
  selection: Pick<
    ReturnType<typeof requiredEntry>["selection"],
    "cacheKey" | "sdkFreshBeforeRestore"
  >,
) {
  const key = selection.cacheKey.slice(selection.cacheKey.indexOf("native-sdk-v1-"));
  return {
    "cache-key": key,
    "cache-prefix": key.slice(0, -64),
    archive: ".artifacts/ci-sdk-declarations/sdk.json.gz",
    fresh: String(selection.sdkFreshBeforeRestore),
  };
}

function nativeLintLog(name: string, stripe: number) {
  const stdout = JSON.stringify({ diagnostics: [], number_of_errors: 0, number_of_warnings: 0 });
  const id = `${name}-${stripe}`;
  const configs =
    name === "scripts"
      ? ["config/tsconfig/oxlint.scripts.json", "config/oxlint/resource-safety.json"]
      : [name === "core" ? "config/tsconfig/oxlint.core.json" : "extensions/tsconfig.json"];
  return [
    ...(name === "scripts"
      ? [
          "$ node --import ./scripts/tsx.mjs scripts/run-lint.mts --only=scripts --threads=1",
          "Control UI controller guard OK.",
          "Control UI setting IDs OK.",
          "Control UI test selectors: every absence assertion targets a rendered selector.",
          "control-ui-i18n: source: keys=1 literal_references=0 template_prefix_references=0",
        ]
      : []),
    ...configs.flatMap((config, index) => [
      stdout,
      `[ci-static:oxlint:leaf] ${JSON.stringify({ version: 1, id: `${id}:${index}`, config, exitCode: 0, stdout, stderr: "" })}`,
    ]),
    `[ci-static:oxlint:completion] ${JSON.stringify({ version: 1, id, planned: configs.length, completed: configs.length, leaves: configs.map((_, index) => `${id}:${index}`) })}`,
  ];
}

function writeArtifacts(
  root: string,
  entries: ReturnType<typeof fixture>["entries"] | ReturnType<typeof consumerFixture>["entries"],
) {
  for (const entry of entries) {
    const s = entry.selection;
    const artifact = path.join(
      root,
      "consumer" in s
        ? `sdk-consumer-benchmark-${s.runId}-${s.runAttempt}-${s.consumer === "producer" ? "producer-1" : `consumer-${s.consumer}-${s.cohort}`}`
        : `sdk-benchmark-${s.runId}-${s.runAttempt}-${s.cohort}-${s.stripe}`,
    );
    mkdirSync(artifact);
    writeFileSync(path.join(artifact, "selection.json"), JSON.stringify(s));
    writeFileSync(path.join(artifact, "window.json"), JSON.stringify(entry.window));
    for (const [name, value] of [
      ["budget", entry.budget.original],
      ["budget-applied", entry.budget.applied],
      ["budget-restored", entry.budget.restored],
    ] as const) {
      writeFileSync(path.join(artifact, `${name}.txt`), JSON.stringify(value));
    }
    for (const [name, data] of Object.entries(entry.phases)) {
      const lines = [
        ...(name === "core" || name === "extensions" || name === "scripts"
          ? nativeLintLog(name, s.stripe)
          : name === "key"
            ? [JSON.stringify(nativeKeyRecord(s))]
            : name === "boundary-compile"
              ? [
                  "1 selected, 0 skipped. full check outside pull_request.",
                  "| fixture-plugin | selected | full check |",
                  "extension package boundary check passed",
                  "mode: compile",
                  "compiled plugins: 1",
                  "canary plugins: 0",
                ]
              : name === "boundary-canary"
                ? [
                    "extension package boundary check passed",
                    "mode: canary",
                    "compiled plugins: 0",
                    "canary plugins: 1",
                  ]
                : ["native command output"]),
        ...data.sdkEmits.map((count) => `[plugin-sdk boundary dts] emitted ${count} files`),
        ...Array.from(
          { length: data.sdkFreshChecks },
          () => "[plugin-sdk boundary dts] fresh; skipping",
        ),
        ...Array.from(
          { length: data.sdkRestores },
          () => "Prepared SDK restored and validated: 15363 files",
        ),
      ];
      const log = `${lines.join("\n")}\n`;
      const time = `${data.wallSeconds} ${data.cpuSeconds} 0 ${data.maxProcessRssBytes / 1024}\n`;
      writeFileSync(
        path.join(artifact, `${name}.json`),
        JSON.stringify({
          ...data,
          logBytes: Buffer.byteLength(log),
          logSha256: createHash("sha256").update(log).digest("hex"),
          timeBytes: Buffer.byteLength(time),
          timeSha256: createHash("sha256").update(time).digest("hex"),
        }),
      );
      writeFileSync(path.join(artifact, `${name}.log`), log);
      writeFileSync(path.join(artifact, `${name}.time`), time);
    }
  }
}

function replaceRawFile(
  artifact: string,
  phase: string,
  suffix: "log" | "time",
  text: string,
  updateDigest = false,
) {
  writeFileSync(path.join(artifact, `${phase}.${suffix}`), text);
  if (updateDigest) {
    const file = path.join(artifact, `${phase}.json`);
    const receipt = JSON.parse(readFileSync(file, "utf8"));
    receipt[`${suffix}Bytes`] = Buffer.byteLength(text);
    receipt[`${suffix}Sha256`] = createHash("sha256").update(text).digest("hex");
    writeFileSync(file, JSON.stringify(receipt));
  }
}

test("consumer collection requires full compile and canary evidence despite successful phase exits", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "sdk-consumer-evidence-"));
  try {
    const { entries, identity } = consumerFixture();
    writeArtifacts(root, entries);
    const report = await collectSdkConsumers(root, identity);
    assert.deepEqual(report.boundaryPackages, ["fixture-plugin"]);
    assert.equal(report.consumers.boundary.exact.sdkEmissions, 0);
    const central = path.join(
      root,
      `sdk-consumer-benchmark-${identity.runId}-1-consumer-central-exact`,
    );
    const scriptsLog = readFileSync(path.join(central, "scripts.log"), "utf8");
    replaceRawFile(
      central,
      "scripts",
      "log",
      scriptsLog.replace("Control UI controller guard OK.\n", ""),
      true,
    );
    await assert.rejects(collectSdkConsumers(root, identity), /full scripts lint wrapper evidence/);
    replaceRawFile(central, "scripts", "log", scriptsLog, true);
    replaceRawFile(
      central,
      "scripts",
      "log",
      scriptsLog.replace("--only=scripts", "--only=core"),
      true,
    );
    await assert.rejects(collectSdkConsumers(root, identity), /full scripts lint wrapper evidence/);
    replaceRawFile(central, "scripts", "log", scriptsLog, true);
    const artifact = path.join(
      root,
      `sdk-consumer-benchmark-${identity.runId}-1-consumer-boundary-exact`,
    );
    const log = readFileSync(path.join(artifact, "boundary-compile.log"), "utf8");
    replaceRawFile(
      artifact,
      "boundary-compile",
      "log",
      log.replace("compiled plugins: 1", "compiled plugins: 0"),
      true,
    );
    await assert.rejects(collectSdkConsumers(root, identity), /compile every selected plugin/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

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

test("rejects missing emissions from every initially unprepared cache-miss consumer", () => {
  for (const variant of ["baseline", "candidate"]) {
    const { entries, identity } = fixture(variant);
    for (const entry of entries.slice(1, 5)) {
      requiredPhase(entry, "extensions").sdkEmits = [];
    }
    assert.throws(
      () => summarizeSdkRun(entries, identity),
      /Cold SDK cache-miss stripe cold-2 did not emit/,
    );
  }
});

test("keeps cache observations inside their resource window", () => {
  for (const variant of ["baseline", "candidate"]) {
    const { entries, identity } = fixture(variant);
    const cold = requiredEntry(entries, 0);
    const save = cold.window.cacheProcesses.find((client) => client.operation === "save");
    assert.ok(save, "Missing save fixture");
    const originalSave = { ...save };
    save.firstSeenAt = at(0);
    save.lastSeenAt = at(0);
    assert.throws(() => summarizeSdkRun(entries, identity), /Cache save observation escapes/);
    Object.assign(save, originalSave);

    const warm = requiredEntry(entries, 5);
    const restore = warm.window.cacheProcesses.find((client) => client.operation === "restore");
    assert.ok(restore, "Missing restore fixture");
    restore.firstSeenAt = at(1500);
    restore.lastSeenAt = at(1500);
    assert.throws(() => summarizeSdkRun(entries, identity), /Cache restore observation escapes/);
  }
});

test("requires same-runner prerequisites before cache clients and miss work", () => {
  const { entries, identity } = fixture("candidate");
  const producer = requiredEntry(entries, 0);
  const key = requiredPhase(producer, "key");
  const originalKey = { ...key };
  key.startedAt = at(185);
  key.finishedAt = at(195);
  assert.throws(() => summarizeSdkRun(entries, identity), /key before prepare/);
  Object.assign(key, originalKey);

  const consumer = requiredEntry(entries, 1);
  const consumerKey = requiredPhase(consumer, "key");
  const originalConsumerKey = { ...consumerKey };
  consumerKey.startedAt = at(310);
  consumerKey.finishedAt = at(320);
  assert.throws(() => summarizeSdkRun(entries, identity), /key before extensions/);
  Object.assign(consumerKey, originalConsumerKey);

  for (const [operation, firstSeenAt, lastSeenAt] of [
    ["save", at(150), at(180)],
    ["restore", at(95), at(102)],
  ] as const) {
    const client = producer.window.cacheProcesses.find((value) => value.operation === operation);
    assert.ok(client);
    const original = { ...client };
    Object.assign(client, { firstSeenAt, lastSeenAt });
    assert.throws(() => summarizeSdkRun(entries, identity), /before its prerequisite/);
    Object.assign(client, original);
  }
});

test("rejects extra cache observations instead of accepting one valid observation", () => {
  const { entries, identity } = fixture();
  const cold = requiredEntry(entries, 0);
  const save = cold.window.cacheProcesses.find((client) => client.operation === "save");
  assert.ok(save, "Missing save fixture");
  cold.window.cacheProcesses.push({
    ...save,
    pid: 103,
    startTicks: "1003",
    firstSeenAt: at(180),
    lastSeenAt: at(185),
  });
  assert.throws(() => summarizeSdkRun(entries, identity), /Missing or unexpected cache clients/);
});

test("uses exact-key restoration rather than sampled transfer timestamps", () => {
  const { entries, identity } = fixture();
  const consumer = requiredEntry(entries, 1);
  consumer.selection.cacheHit = true;
  requiredPhase(consumer, "extensions").sdkEmits = [];
  const restore = structuredClone(requiredPhase(requiredEntry(entries, 6), "restore"));
  restore.sample = consumer.window.sample;
  restore.startedAt = at(35);
  restore.finishedAt = at(40);
  consumer.phases.restore = restore;
  restore.startedAt = at(321);
  restore.finishedAt = at(325);
  const core = requiredPhase(consumer, "core");
  core.startedAt = at(340);
  core.finishedAt = at(360);
  const extensions = requiredPhase(consumer, "extensions");
  extensions.startedAt = at(370);
  extensions.finishedAt = at(390);
  const download = consumer.window.cacheProcesses.find((client) => client.operation === "restore");
  assert.ok(download);
  download.firstSeenAt = at(315);
  download.lastSeenAt = at(316);
  // The download can finish after its last sample, and a save can publish before
  // its first sample. Neither observation is the transfer's completion timestamp.
  const save = requiredEntry(entries, 0).window.cacheProcesses.find(
    (client) => client.operation === "save",
  );
  assert.ok(save);
  save.firstSeenAt = at(330);
  assert.equal(summarizeSdkRun(entries, identity).cold.sdkEmissions, 4);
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
  assert.throws(() => summarizeSdkRun(entries, identity), /Missing or unexpected cache clients/);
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
    for (const client of entry.window.cacheProcesses) {
      client.firstSeenAt = at(
        Date.parse(client.firstSeenAt) - Date.UTC(2026, 11, 18) + stripe * 600,
      );
      client.lastSeenAt = at(Date.parse(client.lastSeenAt) - Date.UTC(2026, 11, 18) + stripe * 600);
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

test("requires enforced, restored budgets without OOMs or escaped cache clients", () => {
  const { entries, identity } = fixture();
  const entry = requiredEntry(entries, 0);
  entry.budget.applied.properties.MemorySwapMax = "infinity";
  assert.throws(
    () => summarizeSdkRun(entries, identity),
    /Missing or inconsistent SDK budget limits/,
  );
  entry.budget.applied.properties.MemorySwapMax = "0";
  entry.window.cgroups.after[0]!.counters["memory.events"] = "oom 1\noom_kill 0\n";
  assert.throws(() => summarizeSdkRun(entries, identity), /budget mismatch or OOM/);
  entry.window.cgroups.after[0]!.counters["memory.events"] = "oom 0\noom_kill 0\n";
  entry.window.cacheProcesses[0]!.cgroup = "0::/other";
  assert.throws(() => summarizeSdkRun(entries, identity), /escaped SDK budget/);
});

test("rejects missing original limits and swap enabled inside the window", () => {
  const { entries, identity } = fixture();
  const entry = requiredEntry(entries, 0);
  entry.window.memorySwapMax.after = "max";
  assert.throws(() => summarizeSdkRun(entries, identity), /Swap was not disabled/);
  entry.window.memorySwapMax.after = "0";
  Reflect.deleteProperty(entry.budget.original.before.properties, "MemoryMax");
  Reflect.deleteProperty(entry.budget.original.before.kernel, "memory.max");
  Reflect.deleteProperty(entry.budget.restored.properties, "MemoryMax");
  Reflect.deleteProperty(entry.budget.restored.kernel, "memory.max");
  assert.throws(
    () => summarizeSdkRun(entries, identity),
    /Missing or inconsistent SDK budget limits/,
  );
});

test("retains decreasing iowait without rejecting valid active CPU accounting", () => {
  const { entries, identity } = fixture();
  const cpu = requiredEntry(entries, 0).window.hostCpu;
  cpu.before.iowait = 100;
  cpu.after.iowait = 90;
  assert.equal(summarizeSdkRun(entries, identity).cold.hostActiveCpuSeconds, 10);
  assert.equal(cpu.after.iowait, 90);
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

test("reads bounded artifact files and refuses symlinked artifacts", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "sdk-report-test-"));
  try {
    const { entries, identity } = fixture();
    writeArtifacts(root, entries);
    assert.equal((await collectSdkRun(root, identity)).cold.sdkEmissions, 5);
    const artifact = path.join(root, "sdk-benchmark-123456-1-cold-1");
    rmSync(artifact, { recursive: true });
    symlinkSync(path.join(root, "sdk-benchmark-123456-1-cold-2"), artifact, "dir");
    await assert.rejects(collectSdkRun(root, identity), /Invalid artifact directory/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects empty, truncated, or mismatched raw timing and SDK operation files", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "sdk-report-raw-test-"));
  try {
    const { entries, identity } = fixture();
    writeArtifacts(root, entries);
    const cold = path.join(root, "sdk-benchmark-123456-1-cold-1");
    const warm = path.join(root, "sdk-benchmark-123456-1-warm-1");
    replaceRawFile(cold, "extensions", "time", "");
    await assert.rejects(collectSdkRun(root, identity), /Missing native extensions.time evidence/);
    replaceRawFile(cold, "extensions", "time", "0.1 0.1\n", true);
    await assert.rejects(collectSdkRun(root, identity), /one clean GNU time record/);
    replaceRawFile(cold, "extensions", "time", "9.99 0.1 0 1\n", true);
    await assert.rejects(collectSdkRun(root, identity), /Raw timing differs.*wallSeconds/);
    replaceRawFile(cold, "extensions", "time", "0.1 0.1 0 1\n", true);
    replaceRawFile(cold, "extensions", "log", "");
    await assert.rejects(collectSdkRun(root, identity), /Missing native extensions.log evidence/);
    replaceRawFile(cold, "extensions", "log", "native command output\n", true);
    await assert.rejects(collectSdkRun(root, identity), /Raw SDK operations differ.*sdkEmits/);
    replaceRawFile(
      cold,
      "extensions",
      "log",
      [...nativeLintLog("extensions", 1), "[plugin-sdk boundary dts] emitted 15362 files"].join(
        "\n",
      ) + "\n",
      true,
    );
    replaceRawFile(warm, "restore", "log", "native command output\n", true);
    await assert.rejects(collectSdkRun(root, identity), /Raw SDK operations differ.*sdkRestores/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("requires one native key receipt matching the selected key and freshness", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "sdk-report-key-test-"));
  try {
    const { entries, identity } = fixture();
    writeArtifacts(root, entries);
    const artifact = path.join(root, "sdk-benchmark-123456-1-cold-1");
    const record = nativeKeyRecord(requiredEntry(entries, 0).selection);
    replaceRawFile(artifact, "key", "log", "native command output\n", true);
    await assert.rejects(collectSdkRun(root, identity), /exactly one JSON record/);
    replaceRawFile(
      artifact,
      "key",
      "log",
      `${JSON.stringify(record)}\n${JSON.stringify(record)}\n`,
      true,
    );
    await assert.rejects(collectSdkRun(root, identity), /exactly one JSON record/);
    replaceRawFile(
      artifact,
      "key",
      "log",
      JSON.stringify({ ...record, "cache-key": record["cache-key"].replace(/.$/u, "0") }) + "\n",
      true,
    );
    await assert.rejects(collectSdkRun(root, identity), /does not match the selected cache/);
    replaceRawFile(
      artifact,
      "key",
      "log",
      JSON.stringify({ ...record, fresh: "true" }) + "\n",
      true,
    );
    await assert.rejects(collectSdkRun(root, identity), /does not match the selected cache/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("requires actual complete successful lint leaves and native completion frames", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "sdk-report-lint-test-"));
  try {
    const { entries, identity } = fixture();
    writeArtifacts(root, entries);
    const artifact = path.join(root, "sdk-benchmark-123456-1-cold-1");
    replaceRawFile(artifact, "core", "log", "[oxlint:core] passed\n", true);
    await assert.rejects(collectSdkRun(root, identity), /Missing complete successful native lint/);
    const lines = nativeLintLog("core", 1);
    replaceRawFile(artifact, "core", "log", nativeLintLog("extensions", 1).join("\n") + "\n", true);
    await assert.rejects(collectSdkRun(root, identity), /Missing complete successful native lint/);
    replaceRawFile(
      artifact,
      "core",
      "log",
      [...lines, ...nativeLintLog("extensions", 1)].join("\n") + "\n",
      true,
    );
    await assert.rejects(collectSdkRun(root, identity), /Missing complete successful native lint/);
    replaceRawFile(artifact, "core", "log", lines.slice(0, -1).join("\n") + "\n", true);
    await assert.rejects(collectSdkRun(root, identity), /Missing complete successful native lint/);
    replaceRawFile(
      artifact,
      "core",
      "log",
      lines.join("\n").replace('"exitCode":0', '"exitCode":1') + "\n",
      true,
    );
    await assert.rejects(collectSdkRun(root, identity), /Missing complete successful native lint/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects oversized native logs using actual size before receipt buffering", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "sdk-report-size-test-"));
  try {
    const { entries, identity } = fixture();
    writeArtifacts(root, entries);
    const artifact = path.join(root, "sdk-benchmark-123456-1-cold-1");
    // Keep the claimed byte count small to exercise the on-disk bound.
    replaceRawFile(artifact, "core", "log", "x".repeat(16 * 1024 * 1024 + 1));
    await assert.rejects(collectSdkRun(root, identity), /Native receipt log exceeds parser bound/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects failure or signal diagnostics beside successful GNU time counters", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "sdk-report-time-test-"));
  try {
    const { entries, identity } = fixture();
    writeArtifacts(root, entries);
    const artifact = path.join(root, "sdk-benchmark-123456-1-cold-1");
    for (const diagnostic of [
      "Command exited with non-zero status 1",
      "Command terminated by signal 9",
    ]) {
      replaceRawFile(artifact, "key", "time", `${diagnostic}\n0.01 0.1 0 1\n`, true);
      await assert.rejects(collectSdkRun(root, identity), /one clean GNU time record/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("detects nonempty truncation even when native SDK operation counts are unchanged", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "sdk-report-truncated-test-"));
  try {
    const { entries, identity } = fixture();
    writeArtifacts(root, entries);
    const cold = path.join(root, "sdk-benchmark-123456-1-cold-1");
    replaceRawFile(cold, "core", "log", "native\n");
    await assert.rejects(collectSdkRun(root, identity), /Raw log bytes differ from core JSON/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
