import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { isCompleteStaticPhaseSuccess } from "../lib/ci-static-check-evidence.mjs";
import { countSdkOperations, parsePhaseTime } from "./ci-sdk-phase-measure.mjs";
import { SDK_MEMORY_BYTES, SDK_RUNNER_GROUP } from "./ci-sdk-window-measure.mjs";

/** @param {Record<string,string>} outputs @param {string} sdkRoot */
export function sdkOutputIdentity(outputs, sdkRoot) {
  const declarations = Object.entries(outputs)
    .filter(([name]) => name.startsWith(`${sdkRoot}/`) && /\.d\.[cm]?ts$/u.test(name))
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  if (!declarations.length) {
    throw new Error("Native SDK receipt has no declaration outputs");
  }
  return {
    digest: createHash("sha256").update(JSON.stringify(declarations)).digest("hex"),
    files: declarations.length,
  };
}

/** @param {string} root */
export async function readSdkOutputIdentity(root = process.cwd()) {
  const { readArtifactRecord } = await import(
    pathToFileURL(path.join(root, "scripts/lib/build-artifact-cache.mts")).href
  );
  const { BOUNDARY_CACHE_ROOT, LOCAL_SDK_ROOT } = await import(
    pathToFileURL(path.join(root, "scripts/lib/extension-boundary-inputs.mts")).href
  );
  const record = readArtifactRecord(path.join(root, BOUNDARY_CACHE_ROOT, "plugin-sdk.json"));
  if (!record) {
    throw new Error("Missing native SDK output receipt");
  }
  return sdkOutputIdentity(record.outputs, LOCAL_SDK_ROOT);
}

const cohorts = ["cold", "warm"];
const cpuFields = ["user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal"];
const activeCpuFields = ["user", "nice", "system", "irq", "softirq"];
const phases = new Set(["key", "restore", "prepare", "pack", "core", "extensions"]);
const sha = /^[a-f0-9]{40}$/u;
const digest = /^[a-f0-9]{64}$/u;

function requireFact(value, message) {
  if (!value) {
    throw new Error(message);
  }
}

function finite(value, label, minimum = 0) {
  requireFact(
    typeof value === "number" && Number.isFinite(value) && value >= minimum,
    `Invalid ${label}`,
  );
  return value;
}

function integer(value, label, minimum = 0) {
  requireFact(Number.isSafeInteger(value) && value >= minimum, `Invalid ${label}`);
  return value;
}

function interval(value, label, allowPoint = false) {
  const stamp = (text) => {
    requireFact(
      typeof text === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{1,9}Z$/u.test(text),
      `Invalid ${label} timestamp`,
    );
    const result = Date.parse(text);
    requireFact(Number.isFinite(result), `Invalid ${label} timestamp`);
    return result;
  };
  const start = stamp(value.startedAt);
  const end = stamp(value.finishedAt);
  requireFact(allowPoint ? end >= start : end > start, `Incomplete ${label} interval`);
  return { start, end };
}

function hostCpuSeconds(cpu) {
  integer(cpu?.clockTicks, "host clock ticks", 1);
  const deltas = Object.fromEntries(
    cpuFields.map((field) => {
      const before = integer(cpu.before?.[field], `host CPU before ${field}`);
      const after = integer(cpu.after?.[field], `host CPU after ${field}`);
      if (activeCpuFields.includes(field) || field === "steal") {
        requireFact(after >= before, `Decreasing host CPU ${field}`);
      }
      return [field, (after - before) / cpu.clockTicks];
    }),
  );
  return {
    active: activeCpuFields.reduce((sum, field) => sum + deltas[field], 0),
    steal: deltas.steal,
  };
}

function validateExpected(expected) {
  requireFact(
    /^\d+$/u.test(expected.runId) && /^\d+$/u.test(expected.runAttempt),
    "Expected run identity is required",
  );
  requireFact(
    sha.test(expected.workloadSha) && sha.test(expected.harnessSha),
    "Expected exact source identities are required",
  );
  requireFact(["baseline", "candidate"].includes(expected.variant), "Expected variant is required");
}

function validateBudget(entry, id, sample, job) {
  const { original, applied, restored } = entry.budget ?? {};
  const w = entry.window;
  const sameRoot = (value) =>
    value?.root?.pid === w.root.pid &&
    value.root.startTicks === w.root.startTicks &&
    value.root.exe === w.root.exe;
  requireFact(
    original?.version === 1 &&
      original.sample === sample &&
      original.runId === entry.selection.runId &&
      original.job === job &&
      [original.before, applied, restored].every(
        (value) =>
          sameRoot(value) &&
          value.properties?.ActiveState === "active" &&
          value.properties.ControlGroup === SDK_RUNNER_GROUP,
      ),
    `Missing owned SDK budget proof in ${id}`,
  );
  const initial = original.before;
  const cap = String(SDK_MEMORY_BYTES);
  for (const snapshot of [initial, applied, restored]) {
    for (const [property, kernel] of [
      ["MemoryMax", "memory.max"],
      ["MemorySwapMax", "memory.swap.max"],
    ]) {
      const value = snapshot.properties[property];
      requireFact(
        typeof value === "string" &&
          /^(?:infinity|\d+)$/u.test(value) &&
          snapshot.kernel?.[kernel] === (value === "infinity" ? "max" : value),
        `Missing or inconsistent SDK budget limits in ${id}`,
      );
    }
  }
  for (const [property, kernel, value] of [
    ["MemoryMax", "memory.max", cap],
    ["MemorySwapMax", "memory.swap.max", "0"],
  ]) {
    requireFact(
      applied.properties[property] === value &&
        applied.kernel[kernel] === value &&
        restored.properties[property] === initial.properties[property] &&
        restored.kernel[kernel] === initial.kernel[kernel],
      `SDK budget was not enforced and restored in ${id}`,
    );
  }
  requireFact(
    applied.capacityBytes === SDK_MEMORY_BYTES &&
      [applied, restored].every((value) => value.kernel["cpu.max"] === initial.kernel["cpu.max"]),
    `SDK CPU or effective memory budget changed in ${id}`,
  );
  requireFact(
    w.cgroups?.scope === "observed-hierarchy-not-summed",
    `Missing SDK cgroup hierarchy in ${id}`,
  );
  requireFact(
    w.memorySwapMax?.before === "0" && w.memorySwapMax.after === "0",
    `Swap was not disabled throughout the SDK window in ${id}`,
  );
  for (const snapshot of [w.cgroups.before, w.cgroups.after]) {
    requireFact(
      Array.isArray(snapshot) &&
        snapshot.length === 3 &&
        snapshot.map((value) => value.directory).join("\n") ===
          [
            `/sys/fs/cgroup${SDK_RUNNER_GROUP}`,
            "/sys/fs/cgroup/system.slice",
            "/sys/fs/cgroup",
          ].join("\n"),
      `Incomplete SDK cgroup hierarchy in ${id}`,
    );
    const counters = snapshot[0].counters;
    requireFact(
      counters["memory.max"]?.trim() === cap &&
        counters["cpu.max"]?.trim() === initial.kernel["cpu.max"] &&
        /^oom 0$/mu.test(counters["memory.events"] ?? "") &&
        /^oom_kill 0$/mu.test(counters["memory.events"] ?? ""),
      `SDK budget mismatch or OOM in ${id}`,
    );
  }
  requireFact(
    w.cacheProcesses.every((client) => client.cgroup === `0::${SDK_RUNNER_GROUP}`),
    `Cache client escaped SDK budget in ${id}`,
  );
}

function validateResourceWindow(entry, expected, id, sample, job) {
  const selectedInterval = interval(entry.selection, id);
  const w = entry.window;
  requireFact(
    w?.schema === "openclaw-ci-sdk-window.v1" && w.status === 0,
    `Missing successful window for ${id}`,
  );
  requireFact(
    Array.isArray(w.errors) && w.errors.length === 0 && w.timedOut === false,
    `Incomplete or failed window capture for ${id}`,
  );
  finite(w.monitorCpuSeconds, "monitor CPU seconds");
  requireFact(
    w.sample === sample &&
      w.sourceSha === expected.workloadSha &&
      w.harnessSha === expected.harnessSha,
    `Window source does not match ${id}`,
  );
  integer(w.root?.pid, "Runner.Worker PID", 1);
  requireFact(
    typeof w.root?.startTicks === "string" &&
      /^\d+$/u.test(w.root.startTicks) &&
      path.posix.basename(w.root.exe ?? "") === "Runner.Worker",
    `Missing bound Runner.Worker identity for ${id}`,
  );
  integer(w.sampleCount, "window sample count", 2);
  requireFact(w.sampleIntervalMs === 50, "Unexpected sampling interval");
  finite(w.maxSampleGapMs, "maximum sample gap", 1);
  finite(w.peakFamilyRssBytes, "window family RSS", 1);
  finite(w.peakProcessRssBytes, "window process RSS", 1);
  requireFact(w.peakProcessRssBytes <= w.peakFamilyRssBytes, `Inconsistent window RSS in ${id}`);
  const windowInterval = interval(w, `${id} resource window`);
  requireFact(
    windowInterval.start >= selectedInterval.start && windowInterval.end <= selectedInterval.end,
    `Resource window escapes ${id} measurement`,
  );
  requireFact(
    w.hostCpu?.scope === "whole-host-including-background" &&
      /^[a-f0-9-]{36}$/u.test(w.hostCpu.bootId ?? ""),
    `Missing host CPU scope for ${id}`,
  );
  const hostCpu = hostCpuSeconds(w.hostCpu);
  requireFact(Array.isArray(w.cacheProcesses), `Missing observed cache clients for ${id}`);
  validateBudget(entry, id, sample, job);
  return { windowInterval, hostCpu };
}

function validateNativePhase(p, name, stripe, sample, expected, windowInterval, id) {
  requireFact(
    p.version === 1 && p.phase === name && p.stripe === stripe && p.sample === sample,
    `Invalid phase identity for ${id}/${name}`,
  );
  requireFact(
    p.status === 0 &&
      p.nativeStatus === 0 &&
      p.captureComplete === true &&
      p.receiptValid === true &&
      p.sourceSha === expected.workloadSha,
    `Failed native phase ${id}/${name}`,
  );
  requireFact(
    p.platform === "linux" &&
      p.arch === "x64" &&
      p.node === "v24.24.0" &&
      digest.test(p.lockSha256),
    `Unexpected toolchain for ${id}/${name}`,
  );
  integer(p.cpus, "native CPU count", 1);
  requireFact(p.memoryUnresolved === false, "Unresolved native memory capacity");
  finite(p.memoryCapacityBytes, "native memory capacity", 1);
  requireFact(
    p.memoryCapacityBytes === SDK_MEMORY_BYTES &&
      p.memoryLimits?.[0]?.trim() === String(SDK_MEMORY_BYTES),
    `Native phase escaped SDK memory budget in ${id}/${name}`,
  );
  const resources = {
    platform: p.platform,
    arch: p.arch,
    node: p.node,
    lockSha256: p.lockSha256,
    cpus: p.cpus,
    memoryCapacityBytes: p.memoryCapacityBytes,
    cpuQuotas: p.cpuQuotas,
    memoryLimits: p.memoryLimits,
  };
  integer(p.familySamples, "native memory samples", 1);
  requireFact(p.sampleIntervalMs === 50, "Unexpected native sampling interval");
  const times = interval(p, `${id}/${name}`);
  requireFact(
    times.start >= windowInterval.start && times.end <= windowInterval.end,
    `Native phase escapes resource window ${id}/${name}`,
  );
  finite(p.wallSeconds, "native wall time");
  const cpuSeconds = finite(p.cpuSeconds, "native CPU time");
  const processRssBytes = finite(p.maxProcessRssBytes, "native process RSS", 1);
  const familyRssBytes = finite(p.sampledFamilyRssBytes, "native family RSS", 1);
  requireFact(
    Array.isArray(p.sdkEmits) && p.sdkEmits.every((n) => Number.isSafeInteger(n) && n > 0),
    "Malformed SDK emission counts",
  );
  return { resources, times, cpuSeconds, processRssBytes, familyRssBytes, emits: p.sdkEmits };
}

function validateCacheClients(w, expectedOperations, phaseIntervals, windowInterval, id) {
  requireFact(
    w.cacheProcesses.length === expectedOperations.length &&
      w.cacheProcesses.every((client) => expectedOperations.includes(client.operation)),
    `Missing or unexpected cache clients in ${id}`,
  );
  for (const operation of expectedOperations) {
    const clients = w.cacheProcesses.filter((client) => client.operation === operation);
    requireFact(clients.length === 1, `Cache ${operation} client was not observed once in ${id}`);
    const client = clients[0];
    integer(client.pid, `${id} cache client PID`, 1);
    requireFact(/^\d+$/u.test(client.startTicks ?? ""), `Invalid ${id} cache client identity`);
    const seen = interval(
      { startedAt: client.firstSeenAt, finishedAt: client.lastSeenAt },
      `${id} cache client`,
      true,
    );
    requireFact(
      seen.start >= windowInterval.start && seen.end <= windowInterval.end,
      `Cache ${operation} observation escapes resource window in ${id}`,
    );
    requireFact(
      seen.start >= phaseIntervals[operation === "restore" ? "key" : "pack"].end,
      `Cache ${operation} observed before its prerequisite in ${id}`,
    );
  }
}

export function summarizeSdkRun(entries, expected) {
  validateExpected(expected);
  requireFact(
    Array.isArray(entries) && entries.length === 10,
    "SDK run requires exactly ten stripe artifacts",
  );
  const validated = new Map();
  let commonIdentity;
  let commonResources;
  let commonCacheKey;
  let commonOutput;
  for (const entry of entries) {
    const s = entry.selection;
    requireFact(s?.schema === "openclaw-ci-sdk-stripe.v1", "Unknown stripe schema");
    for (const field of ["runId", "runAttempt", "workloadSha", "harnessSha", "variant"]) {
      requireFact(s[field] === expected[field], `Stripe ${field} does not match expected custody`);
    }
    requireFact(cohorts.includes(s.cohort), "Invalid stripe cohort");
    integer(s.stripe, "stripe", 1);
    requireFact(s.stripe <= 5, "Invalid stripe number");
    const id = `${s.cohort}-${s.stripe}`;
    requireFact(!validated.has(id), `Duplicate stripe ${id}`);
    requireFact(
      s.jobStatus === "success" &&
        s.phaseOutcomes?.core === "success" &&
        s.phaseOutcomes?.extensions === "success",
      `Failed or incomplete stripe ${id}`,
    );
    requireFact(
      s.sdkFreshBeforeRestore === false,
      `Stripe ${id} did not establish an initially unprepared SDK`,
    );
    requireFact(
      typeof s.cacheHit === "boolean" && (s.cohort !== "warm" || s.cacheHit),
      `Missing exact warm cache for ${id}`,
    );
    requireFact(
      s.cohort !== "cold" || s.stripe !== 1 || !s.cacheHit,
      "Cold SDK producer must start with a cache miss",
    );
    const prefix = `ci-sdk-benchmark-${expected.runId}-${expected.runAttempt}-${expected.workloadSha}-Linux-X64-native-sdk-v1-linux-x64-`;
    requireFact(
      typeof s.cacheKey === "string" &&
        s.cacheKey.startsWith(prefix) &&
        /^[a-f0-9]{64}-[a-f0-9]{64}$/u.test(s.cacheKey.slice(prefix.length)),
      `Invalid isolated cache identity for ${id}`,
    );
    commonCacheKey ??= s.cacheKey;
    requireFact(s.cacheKey === commonCacheKey, "Stripe cache identities differ");
    requireFact(digest.test(s.sdkOutputDigest), `Missing SDK output digest for ${id}`);
    integer(s.sdkOutputFiles, "SDK output count", 1);
    const output = `${s.sdkOutputDigest}:${s.sdkOutputFiles}`;
    commonOutput ??= output;
    requireFact(output === commonOutput, "SDK outputs differ between consumers");
    const { windowInterval, hostCpu } = validateResourceWindow(
      entry,
      expected,
      id,
      `sdk-${id}`,
      `sdk-${s.cohort}`,
    );
    const w = entry.window;
    const expectedPhases = new Set(["key", "core", "extensions"]);
    if (s.cacheHit) {
      expectedPhases.add("restore");
    }
    if (s.cohort === "cold" && s.stripe === 1 && !s.cacheHit) {
      expectedPhases.add("pack");
      if (s.variant === "candidate") {
        expectedPhases.add("prepare");
      }
    }
    const recorded = Object.keys(entry.phases ?? {});
    requireFact(
      recorded.length === expectedPhases.size && recorded.every((name) => expectedPhases.has(name)),
      `Missing or unexpected native phases in ${id}`,
    );
    let nativeCpuSeconds = 0;
    let maxNativeProcessRssBytes = 0;
    let maxNativeFamilyRssBytes = 0;
    const emits = [];
    const phaseIntervals = {};
    for (const name of recorded) {
      const p = entry.phases[name];
      requireFact(phases.has(name), `Invalid native phase ${id}/${name}`);
      const measured = validateNativePhase(
        p,
        name,
        s.stripe,
        `sdk-${id}`,
        expected,
        windowInterval,
        id,
      );
      const identity = JSON.stringify(measured.resources);
      commonIdentity ??= identity;
      commonResources ??= measured.resources;
      requireFact(
        identity === commonIdentity,
        "Resource or toolchain inputs differ between phases",
      );
      phaseIntervals[name] = measured.times;
      nativeCpuSeconds += measured.cpuSeconds;
      maxNativeProcessRssBytes = Math.max(maxNativeProcessRssBytes, measured.processRssBytes);
      maxNativeFamilyRssBytes = Math.max(maxNativeFamilyRssBytes, measured.familyRssBytes);
      emits.push(...measured.emits);
      if (name === "restore") {
        requireFact(p.sdkRestores === 1, `Unvalidated native restore in ${id}`);
      }
    }
    const before = (a, b) =>
      requireFact(
        phaseIntervals[a].end <= phaseIntervals[b].start,
        `Incorrect native ordering ${id}: ${a} before ${b}`,
      );
    if (s.variant === "candidate") {
      before("core", "key");
    } else {
      before("key", "core");
    }
    before("core", "extensions");
    if (s.cacheHit) {
      before("key", "restore");
      before("restore", s.variant === "candidate" ? "extensions" : "core");
    } else {
      before("key", expectedPhases.has("prepare") ? "prepare" : "extensions");
    }
    if (expectedPhases.has("prepare")) {
      before("prepare", "pack");
      before("pack", "extensions");
    }
    if (s.variant === "baseline" && expectedPhases.has("pack")) {
      before("extensions", "pack");
    }
    const expectedOperations = expectedPhases.has("pack") ? ["restore", "save"] : ["restore"];
    validateCacheClients(w, expectedOperations, phaseIntervals, windowInterval, id);
    const orderedIntervals = Object.values(phaseIntervals).toSorted((a, b) => a.start - b.start);
    requireFact(
      orderedIntervals.every((times, i) => i === 0 || orderedIntervals[i - 1].end <= times.start),
      `Overlapping serial phases in ${id}`,
    );
    requireFact(
      s.cohort !== "warm" || emits.length === 0,
      `Warm SDK unexpectedly compiled in ${id}`,
    );
    requireFact(
      s.cohort !== "cold" || s.cacheHit || emits.length > 0,
      s.stripe === 1
        ? "Cold SDK producer did not emit declarations"
        : `Cold SDK cache-miss stripe ${id} did not emit declarations`,
    );
    validated.set(id, {
      windowInterval,
      nativeCpuSeconds,
      maxNativeProcessRssBytes,
      maxNativeFamilyRssBytes,
      emits,
      hostCpu,
      phaseIntervals,
      window: w,
    });
  }
  // Sampled client sightings prove resource membership, not transfer boundaries.
  // Reuse is established by the run-specific exact key, sole cold writer, native
  // validated restore and matching outputs; cross-runner clocks cannot add proof.
  requireFact(
    Math.max(
      ...Array.from({ length: 5 }, (_, i) => validated.get(`cold-${i + 1}`).windowInterval.end),
    ) <=
      Math.min(
        ...Array.from({ length: 5 }, (_, i) => validated.get(`warm-${i + 1}`).windowInterval.start),
      ),
    "Warm cohort started before the cold cohort finished",
  );
  const aggregate = (cohort) => {
    const items = Array.from({ length: 5 }, (_, i) => validated.get(`${cohort}-${i + 1}`));
    requireFact(items.every(Boolean), `Missing ${cohort} stripe`);
    const start = Math.min(...items.map((x) => x.windowInterval.start));
    const end = Math.max(...items.map((x) => x.windowInterval.end));
    const overlap =
      Math.min(...items.map((x) => x.windowInterval.end)) -
      Math.max(...items.map((x) => x.windowInterval.start));
    requireFact(overlap > 0, `No actual five-way ${cohort} overlap`);
    const events = items
      .flatMap((item, stripe) =>
        Object.values(item.phaseIntervals).flatMap((times) => [
          { at: times.start, delta: 1, stripe },
          { at: times.end, delta: -1, stripe },
        ]),
      )
      .toSorted((a, b) => a.at - b.at || a.delta - b.delta);
    const active = new Map();
    let lastAt = events[0].at;
    let nativeOverlapMs = 0;
    for (const event of events) {
      if (active.size === 5) {
        nativeOverlapMs += event.at - lastAt;
      }
      const count = (active.get(event.stripe) ?? 0) + event.delta;
      if (count === 0) {
        active.delete(event.stripe);
      } else {
        active.set(event.stripe, count);
      }
      lastAt = event.at;
    }
    requireFact(nativeOverlapMs > 0, `No actual five-way ${cohort} native-process overlap`);
    return {
      elapsedSeconds: (end - start) / 1000,
      summedWorkerWindowSeconds: items.reduce(
        (sum, x) => sum + (x.windowInterval.end - x.windowInterval.start) / 1000,
        0,
      ),
      fiveWayOverlapSeconds: overlap / 1000,
      fiveWayNativeOverlapSeconds: nativeOverlapMs / 1000,
      nativeCpuSeconds: items.reduce((sum, x) => sum + x.nativeCpuSeconds, 0),
      hostActiveCpuSeconds: items.reduce((sum, x) => sum + x.hostCpu.active, 0),
      hostStealSeconds: items.reduce((sum, x) => sum + x.hostCpu.steal, 0),
      monitorCpuSeconds: items.reduce((sum, x) => sum + x.window.monitorCpuSeconds, 0),
      images: items.map((x, i) => ({
        stripe: i + 1,
        os: typeof x.window.image?.os === "string" ? x.window.image.os : null,
        version: typeof x.window.image?.version === "string" ? x.window.image.version : null,
      })),
      peakProcessRssBytes: Math.max(...items.map((x) => x.window.peakProcessRssBytes)),
      peakFamilyRssBytes: Math.max(...items.map((x) => x.window.peakFamilyRssBytes)),
      maxNativeProcessRssBytes: Math.max(...items.map((x) => x.maxNativeProcessRssBytes)),
      maxNativeFamilyRssBytes: Math.max(...items.map((x) => x.maxNativeFamilyRssBytes)),
      maximumSamplingGapMs: Math.max(...items.map((x) => x.window.maxSampleGapMs)),
      sdkEmissions: items.reduce((sum, x) => sum + x.emits.length, 0),
      sdkEmittedFiles: items.flatMap((x) => x.emits),
    };
  };
  return {
    schema: "openclaw-ci-sdk-run-report.v1",
    runId: expected.runId,
    runAttempt: expected.runAttempt,
    workloadSha: expected.workloadSha,
    harnessSha: expected.harnessSha,
    variant: expected.variant,
    qualified: false,
    qualificationNote:
      "One complete run; five interleaved pairs and their resource gates remain required. Host CPU includes unrelated VM activity; RSS is sampled.",
    resources: commonResources,
    cacheKey: commonCacheKey,
    sdkOutputDigest: commonOutput.split(":")[0],
    sdkOutputFiles: Number(commonOutput.split(":")[1]),
    cold: aggregate("cold"),
    warm: aggregate("warm"),
  };
}

function readJson(file) {
  const stat = fs.lstatSync(file);
  requireFact(
    stat.isFile() && !stat.isSymbolicLink() && stat.size <= 1024 * 1024,
    `Invalid bounded JSON file: ${path.basename(file)}`,
  );
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function requireNativeKey(log, selection) {
  const records = log.split(/\r?\n/u).filter((line) => line.trimStart().startsWith("{"));
  requireFact(records.length === 1, "Native key phase must contain exactly one JSON record");
  const value = JSON.parse(records[0]);
  const outer = `ci-sdk-benchmark-${selection.runId}-${selection.runAttempt}-${selection.workloadSha}-Linux-X64-`;
  requireFact(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).length === 4 &&
      Object.keys(value).every((key) =>
        ["cache-key", "cache-prefix", "archive", "fresh"].includes(key),
      ) &&
      selection.cacheKey.startsWith(outer) &&
      value["cache-key"] === selection.cacheKey.slice(outer.length) &&
      /^native-sdk-v1-linux-x64-[a-f0-9]{64}-$/u.test(value["cache-prefix"]) &&
      value["cache-key"].startsWith(value["cache-prefix"]) &&
      /^[a-f0-9]{64}$/u.test(value["cache-key"].slice(value["cache-prefix"].length)) &&
      value.archive === ".artifacts/ci-sdk-declarations/sdk.json.gz" &&
      typeof selection.sdkFreshBeforeRestore === "boolean" &&
      value.fresh === String(selection.sdkFreshBeforeRestore),
    "Native key receipt does not match the selected cache identity and freshness",
  );
}

function validateStripeReceipt(phaseName, text, selection) {
  if (phaseName === "key") {
    requireNativeKey(text, selection);
  } else {
    requireFact(
      isCompleteStaticPhaseSuccess(
        text,
        "oxlint",
        phaseName === "core" ? "config/tsconfig/oxlint.core.json" : "extensions/tsconfig.json",
      ),
      `Missing complete successful native lint evidence in ${phaseName}`,
    );
  }
}

async function readSdkArtifact(artifact, allowedPhases, receiptPhases, validateReceipt) {
  const name = path.basename(artifact);
  const stat = fs.lstatSync(artifact);
  requireFact(stat.isDirectory() && !stat.isSymbolicLink(), `Invalid artifact directory: ${name}`);
  let size = 0;
  const nativePhases = {};
  const nativeEvidence = {};
  const selection = readJson(path.join(artifact, "selection.json"));
  for (const file of fs.readdirSync(artifact)) {
    const item = path.join(artifact, file);
    const itemStat = fs.lstatSync(item);
    requireFact(
      itemStat.isFile() && !itemStat.isSymbolicLink(),
      `Unexpected artifact entry: ${file}`,
    );
    size += itemStat.size;
    if (file.endsWith(".json") && file !== "selection.json" && file !== "window.json") {
      const phaseName = file.slice(0, -5);
      requireFact(allowedPhases.has(phaseName), `Unexpected phase JSON: ${file}`);
      nativePhases[phaseName] = readJson(item);
    }
  }
  requireFact(size <= 64 * 1024 * 1024, `Artifact ${name} exceeds 64 MiB`);
  for (const phaseName of Object.keys(nativePhases)) {
    for (const suffix of ["log", "time"]) {
      const evidenceStat = fs.lstatSync(path.join(artifact, `${phaseName}.${suffix}`));
      requireFact(
        evidenceStat.isFile() && !evidenceStat.isSymbolicLink() && evidenceStat.size > 0,
        `Missing native ${phaseName}.${suffix} evidence`,
      );
    }
    const measured = nativePhases[phaseName];
    integer(measured.timeBytes, `${phaseName} time bytes`, 1);
    integer(measured.logBytes, `${phaseName} log bytes`, 1);
    requireFact(
      digest.test(measured.timeSha256) && digest.test(measured.logSha256),
      `Missing raw file digests for ${phaseName}`,
    );
    const timeBytes = fs.readFileSync(path.join(artifact, `${phaseName}.time`));
    requireFact(
      timeBytes.length === measured.timeBytes &&
        createHash("sha256").update(timeBytes).digest("hex") === measured.timeSha256,
      `Raw timing bytes differ from ${phaseName} JSON`,
    );
    const timing = parsePhaseTime(timeBytes.toString("utf8"), { requireClean: true });
    for (const [field, value] of Object.entries(timing)) {
      requireFact(measured[field] === value, `Raw timing differs from ${phaseName} JSON: ${field}`);
    }
    const logHash = createHash("sha256");
    const needsNativeReceipt = receiptPhases.has(phaseName);
    const logChunks = [];
    if (needsNativeReceipt) {
      requireFact(
        fs.statSync(path.join(artifact, `${phaseName}.log`)).size <= 16 * 1024 * 1024,
        `Native receipt log exceeds parser bound: ${phaseName}`,
      );
    }
    const log = fs.createReadStream(path.join(artifact, `${phaseName}.log`));
    let logBytes = 0;
    log.on("data", (chunk) => {
      logBytes += chunk.length;
      logHash.update(chunk);
      if (needsNativeReceipt) {
        logChunks.push(chunk);
      }
    });
    let operations;
    try {
      operations = await countSdkOperations(createInterface({ input: log, crlfDelay: Infinity }));
    } finally {
      log.destroy();
    }
    requireFact(
      logBytes === measured.logBytes && logHash.digest("hex") === measured.logSha256,
      `Raw log bytes differ from ${phaseName} JSON`,
    );
    for (const [field, value] of Object.entries(operations)) {
      requireFact(
        JSON.stringify(measured[field]) === JSON.stringify(value),
        `Raw SDK operations differ from ${phaseName} JSON: ${field}`,
      );
    }
    if (needsNativeReceipt) {
      const text = Buffer.concat(logChunks).toString("utf8");
      nativeEvidence[phaseName] = validateReceipt(phaseName, text, selection);
    }
  }
  return {
    selection,
    window: readJson(path.join(artifact, "window.json")),
    phases: nativePhases,
    nativeEvidence,
    budget: {
      original: readJson(path.join(artifact, "budget.txt")),
      applied: readJson(path.join(artifact, "budget-applied.txt")),
      restored: readJson(path.join(artifact, "budget-restored.txt")),
    },
  };
}

export async function collectSdkRun(directory, expected) {
  validateExpected(expected);
  const root = fs.realpathSync(directory);
  requireFact(
    !fs.lstatSync(directory).isSymbolicLink(),
    "Artifact root must not be a symbolic link",
  );
  const names = fs.readdirSync(root);
  const wanted = cohorts.flatMap((cohort) =>
    Array.from(
      { length: 5 },
      (_, i) => `sdk-benchmark-${expected.runId}-${expected.runAttempt}-${cohort}-${i + 1}`,
    ),
  );
  requireFact(
    names.length === wanted.length && names.every((name) => wanted.includes(name)),
    "Artifact directory must contain exactly the expected ten artifacts",
  );
  const entries = [];
  for (const name of wanted) {
    entries.push(
      await readSdkArtifact(
        path.join(root, name),
        phases,
        new Set(["key", "core", "extensions"]),
        validateStripeReceipt,
      ),
    );
  }
  return summarizeSdkRun(entries, expected);
}

function validateConsumerReceipt(name, text, selection) {
  if (name === "key" || name === "extensions") {
    return validateStripeReceipt(name, text, selection);
  }
  requireFact(
    !/^\s*ELIFECYCLE\s+Command failed|^\[(?:lint|oxlint)(?::[^\]]+)?\] (?:failed|FAILED) \(exit /mu.test(
      text,
    ),
    `Failed native consumer receipt in ${name}`,
  );
  if (name === "scripts") {
    const wrapperLines = [
      "> node --import ./scripts/tsx.mjs scripts/run-lint.mts --only=scripts --threads=1",
      "Control UI controller guard OK.",
      "Control UI setting IDs OK.",
      "Control UI test selectors: every absence assertion targets a rendered selector.",
    ];
    const lines = text.split(/\r?\n/u);
    let previous = -1;
    for (const line of wrapperLines) {
      const position = lines.indexOf(line);
      requireFact(
        position > previous && lines.lastIndexOf(line) === position,
        "Missing full scripts lint wrapper evidence",
      );
      previous = position;
    }
    const i18n = lines.findIndex((line) =>
      /^control-ui-i18n: source: keys=[1-9]\d* literal_references=\d+ template_prefix_references=\d+$/u.test(
        line,
      ),
    );
    requireFact(
      i18n > previous && i18n < lines.findIndex((line) => line.startsWith("[ci-static:oxlint:")),
      "Missing scripts lint localization evidence",
    );
    const frames = text.split(/\r?\n/u).filter((line) => line.startsWith("[ci-static:oxlint:"));
    requireFact(
      isCompleteStaticPhaseSuccess(frames.join("\n"), "oxlint", [
        "config/tsconfig/oxlint.scripts.json",
        "config/oxlint/resource-safety.json",
      ]),
      "Missing complete scripts lint evidence",
    );
    return;
  }
  const one = (pattern, label) => {
    const matches = [...text.matchAll(pattern)];
    requireFact(matches.length === 1, `Missing or ambiguous boundary ${label}`);
    return matches[0];
  };
  one(/^extension package boundary check passed$/gmu, "completion");
  if (name === "boundary-canary") {
    one(/^mode: canary$/gmu, "canary mode");
    one(/^compiled plugins: 0$/gmu, "canary compile count");
    one(/^canary plugins: 1$/gmu, "negative canary count");
    return { canaries: 1 };
  }
  one(/^mode: compile$/gmu, "compile mode");
  const selected = Number(
    one(/^(\d+) selected, 0 skipped\. full check outside pull_request\.$/gmu, "full selection")[1],
  );
  const compiled = Number(one(/^compiled plugins: (\d+)$/gmu, "compile count")[1]);
  const packages = [...text.matchAll(/^\| ([\w.-]+) \| selected \|[^\n]+\|$/gmu)].map(
    (match) => match[1],
  );
  requireFact(
    selected > 0 &&
      compiled === selected &&
      packages.length === selected &&
      new Set(packages).size === selected &&
      !/^skipped plugins:/mu.test(text),
    "Full boundary consumer did not compile every selected plugin",
  );
  one(/^canary plugins: 0$/gmu, "compile canary count");
  return {
    packages: packages.toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
    compiled,
  };
}

export function summarizeSdkConsumers(entries, expected) {
  validateExpected(expected);
  requireFact(
    Array.isArray(entries) && entries.length === 5,
    "SDK consumers require one producer and four consumers",
  );
  const wanted = new Map([
    ["producer-seed", ["key", "prepare", "pack"]],
    ["central-absent", ["key", "extensions", "scripts"]],
    ["central-exact", ["key", "restore", "extensions", "scripts"]],
    ["boundary-absent", ["key", "boundary-compile", "boundary-canary"]],
    ["boundary-exact", ["key", "restore", "boundary-compile", "boundary-canary"]],
  ]);
  const validated = new Map();
  let commonResources;
  let cacheKey;
  let output;
  let boundaryPackages;
  for (const entry of entries) {
    const s = entry.selection;
    requireFact(s?.schema === "openclaw-ci-sdk-consumer.v1", "Unknown SDK consumer schema");
    for (const field of ["runId", "runAttempt", "workloadSha", "harnessSha", "variant"]) {
      requireFact(
        s[field] === expected[field],
        `Consumer ${field} does not match expected custody`,
      );
    }
    const id = `${s.consumer}-${s.cohort}`;
    const sequence = wanted.get(id);
    requireFact(sequence && !validated.has(id), `Unexpected or duplicate consumer ${id}`);
    const producer = s.consumer === "producer";
    const sample = producer ? "sdk-producer-1" : `sdk-consumer-${id}`;
    const stripe = s.consumer === "central" ? 6 : 1;
    requireFact(
      s.stripe === stripe &&
        s.jobStatus === "success" &&
        s.sdkFreshBeforeRestore === false &&
        s.cacheHit === (s.cohort === "exact") &&
        s.formatCheck === false,
      `Failed or mismatched consumer ${id}`,
    );
    const prefix = `ci-sdk-benchmark-${expected.runId}-${expected.runAttempt}-${expected.workloadSha}-Linux-X64-native-sdk-v1-linux-x64-`;
    requireFact(
      typeof s.cacheKey === "string" &&
        s.cacheKey.startsWith(prefix) &&
        /^[a-f0-9]{64}-[a-f0-9]{64}$/u.test(s.cacheKey.slice(prefix.length)),
      `Invalid consumer cache key in ${id}`,
    );
    cacheKey ??= s.cacheKey;
    requireFact(cacheKey === s.cacheKey, "Consumer cache identities differ");
    requireFact(digest.test(s.sdkOutputDigest), `Missing consumer output digest in ${id}`);
    integer(s.sdkOutputFiles, "consumer SDK output count", 1);
    const identity = `${s.sdkOutputDigest}:${s.sdkOutputFiles}`;
    output ??= identity;
    requireFact(output === identity, "Consumer SDK outputs differ");
    const { windowInterval, hostCpu } = validateResourceWindow(
      entry,
      expected,
      id,
      sample,
      producer ? "sdk-producer" : "sdk-consumer",
    );
    if (s.consumer === "boundary") {
      requireFact(
        windowInterval.end - windowInterval.start <= 40 * 60_000,
        "Boundary consumer exceeded combined 40-minute budget",
      );
    }
    const recorded = Object.keys(entry.phases ?? {});
    requireFact(
      recorded.length === sequence.length && sequence.every((name) => recorded.includes(name)),
      `Incomplete native consumer phases in ${id}`,
    );
    requireFact(
      Object.keys(s.phaseOutcomes ?? {}).length === sequence.length &&
        sequence.every((name) => s.phaseOutcomes[name] === "success"),
      `Incomplete consumer outcomes in ${id}`,
    );
    const phaseIntervals = {};
    let nativeCpuSeconds = 0;
    let maxNativeProcessRssBytes = 0;
    let maxNativeFamilyRssBytes = 0;
    const emissions = [];
    for (const name of sequence) {
      const measured = validateNativePhase(
        entry.phases[name],
        name,
        stripe,
        sample,
        expected,
        windowInterval,
        id,
      );
      commonResources ??= measured.resources;
      requireFact(
        JSON.stringify(commonResources) === JSON.stringify(measured.resources),
        "Consumer resource inputs differ",
      );
      const prior = sequence.indexOf(name) - 1;
      requireFact(
        prior < 0 || phaseIntervals[sequence[prior]].end <= measured.times.start,
        `Incorrect consumer phase order in ${id}`,
      );
      phaseIntervals[name] = measured.times;
      nativeCpuSeconds += measured.cpuSeconds;
      maxNativeProcessRssBytes = Math.max(maxNativeProcessRssBytes, measured.processRssBytes);
      maxNativeFamilyRssBytes = Math.max(maxNativeFamilyRssBytes, measured.familyRssBytes);
      emissions.push(...measured.emits);
      if (name === "restore") {
        requireFact(
          entry.phases[name].sdkRestores === 1,
          "Consumer restore was not natively validated",
        );
      }
    }
    requireFact(
      emissions.length === (s.cohort === "exact" ? 0 : 1),
      `Unexpected SDK compilation in ${id}`,
    );
    const consumingPhase = producer
      ? "prepare"
      : s.consumer === "central"
        ? "extensions"
        : "boundary-compile";
    const consumption = entry.phases[consumingPhase];
    requireFact(
      s.cohort === "exact"
        ? Number.isSafeInteger(consumption.sdkFreshChecks) && consumption.sdkFreshChecks > 0
        : consumption.sdkEmits.length === 1,
      `Missing native SDK consumption in ${id}/${consumingPhase}`,
    );
    validateCacheClients(
      entry.window,
      producer ? ["save"] : s.cohort === "exact" ? ["restore"] : [],
      phaseIntervals,
      windowInterval,
      id,
    );
    if (s.consumer === "boundary") {
      const proof = entry.nativeEvidence?.["boundary-compile"];
      requireFact(
        proof?.compiled > 0 && entry.nativeEvidence?.["boundary-canary"]?.canaries === 1,
        "Missing full boundary evidence",
      );
      boundaryPackages ??= proof.packages;
      requireFact(
        JSON.stringify(boundaryPackages) === JSON.stringify(proof.packages),
        "Boundary package inventories differ",
      );
    }
    validated.set(id, {
      interval: windowInterval,
      metrics: {
        elapsedSeconds: (windowInterval.end - windowInterval.start) / 1000,
        nativeCpuSeconds,
        hostActiveCpuSeconds: hostCpu.active,
        hostStealSeconds: hostCpu.steal,
        monitorCpuSeconds: entry.window.monitorCpuSeconds,
        peakProcessRssBytes: entry.window.peakProcessRssBytes,
        peakFamilyRssBytes: entry.window.peakFamilyRssBytes,
        maxNativeProcessRssBytes,
        maxNativeFamilyRssBytes,
        sdkEmissions: emissions.length,
      },
    });
  }
  const producer = validated.get("producer-seed");
  requireFact(
    [...validated].every(
      ([id, value]) => id === "producer-seed" || producer.interval.end <= value.interval.start,
    ),
    "Consumer started before its producer completed",
  );
  return {
    schema: "openclaw-ci-sdk-consumer-run-report.v1",
    ...expected,
    qualified: false,
    qualificationNote:
      "One producer and four consumers; paired performance acceptance remains required.",
    resources: commonResources,
    cacheKey,
    sdkOutputDigest: output.split(":")[0],
    sdkOutputFiles: Number(output.split(":")[1]),
    boundaryPackages,
    producer: producer.metrics,
    consumers: Object.fromEntries(
      ["central", "boundary"].map((name) => [
        name,
        Object.fromEntries(
          ["absent", "exact"].map((cohort) => [cohort, validated.get(`${name}-${cohort}`).metrics]),
        ),
      ]),
    ),
  };
}

export async function collectSdkConsumers(directory, expected) {
  validateExpected(expected);
  requireFact(
    !fs.lstatSync(directory).isSymbolicLink(),
    "Consumer artifact root must not be a symbolic link",
  );
  const root = fs.realpathSync(directory);
  const suffixes = [
    "producer-1",
    "consumer-central-absent",
    "consumer-central-exact",
    "consumer-boundary-absent",
    "consumer-boundary-exact",
  ];
  const wanted = suffixes.map(
    (name) => `sdk-consumer-benchmark-${expected.runId}-${expected.runAttempt}-${name}`,
  );
  const names = fs.readdirSync(root);
  requireFact(
    names.length === wanted.length && names.every((name) => wanted.includes(name)),
    "SDK consumer directory requires exactly five artifacts",
  );
  const allowed = new Set([
    "key",
    "prepare",
    "pack",
    "restore",
    "extensions",
    "scripts",
    "boundary-compile",
    "boundary-canary",
  ]);
  const receipts = new Set(["key", "extensions", "scripts", "boundary-compile", "boundary-canary"]);
  const entries = [];
  for (const name of wanted) {
    entries.push(
      await readSdkArtifact(path.join(root, name), allowed, receipts, validateConsumerReceipt),
    );
  }
  return summarizeSdkConsumers(entries, expected);
}
