import { execFile, spawn } from "node:child_process";
import { pbkdf2Sync, scryptSync } from "node:crypto";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withFileLock } from "../infra/file-lock.js";
import { observeMainThreadFs } from "../test-utils/main-thread-fs-spies.test-support.js";
import { createStallFlightRecorder } from "./diagnostic-stall-flight-recorder.js";
import { formatStallProfile } from "./diagnostic-stall-profile.js";

const native = vi.hoisted(() => ({
  start: vi.fn(),
  versions: { node: "26.6.0", bun: undefined as string | undefined },
  conflict: vi.fn(() => false),
  mainThread: true,
  kernel: vi.fn(),
}));
vi.mock("node:v8", async (original) => ({
  ...(await original<typeof import("node:v8")>()),
  startCpuProfile: native.start,
}));
vi.mock("node:process", async (original) => ({
  ...(await original<typeof import("node:process")>()),
  versions: native.versions,
}));
vi.mock("node:worker_threads", async (original) => ({
  ...(await original<typeof import("node:worker_threads")>()),
  get isMainThread() {
    return native.mainThread;
  },
}));
vi.mock("./diagnostic-profile.js", async (original) => ({
  ...(await original<typeof import("./diagnostic-profile.js")>()),
  hasProfilerConflict: native.conflict,
}));
vi.mock("./diagnostic-stall-kernel.js", async (original) => ({
  ...(await original<typeof import("./diagnostic-stall-kernel.js")>()),
  createStallKernelRecorder: native.kernel,
}));

const recorders: ReturnType<typeof createStallFlightRecorder>[] = [];
const getBuiltinModule = process.getBuiltinModule.bind(process);
afterEach(() => {
  for (const recorder of recorders.splice(0)) {
    recorder.stop();
  }
  vi.restoreAllMocks();
});
beforeEach(() => {
  native.start.mockReset();
  native.conflict.mockReset().mockReturnValue(false);
  native.versions.node = "26.6.0";
  native.mainThread = true;
  native.kernel.mockReset();
  vi.spyOn(process, "getBuiltinModule").mockImplementation((id) =>
    id === "inspector"
      ? { url: () => undefined }
      : id === "trace_events"
        ? { getEnabledCategories: () => undefined }
        : getBuiltinModule(id),
  );
});

function profile(start: number, name: string, url = "node:timers", end = start + 1_500) {
  return `{"startTime":${start * 1_000},"endTime":${end * 1_000},"nodes":[
    {"id":1,"callFrame":{"functionName":"(root)","lineNumber":-1,"columnNumber":-1,"scriptId":0,"url":""},"children":[2]},
    {"id":2,"callFrame":{"functionName":${JSON.stringify(name)},"lineNumber":9,"columnNumber":0,"scriptId":1,"url":${JSON.stringify(url)}}}
  ],"samples":[2,2],"timeDeltas":[500000,1000000]}`;
}

function fixture(firstProfile?: string) {
  let time = 0;
  vi.spyOn(performance, "now").mockImplementation(() => time);
  const warn = vi.fn();
  const handles = [0, 1, 2].map((index) => ({
    stop: vi.fn(() => profile(index * 5_000, `work${index}`, "node:timers", time)),
    [Symbol.dispose]: vi.fn(),
  }));
  native.start.mockImplementation(() => handles[native.start.mock.calls.length - 1]);
  const recorder = createStallFlightRecorder(warn);
  if (firstProfile !== undefined) {
    handles[0]!.stop.mockReturnValue(firstProfile);
  }
  recorders.push(recorder);
  const sampleAt = (
    value: number,
    stall: { startedAt: number; endedAt: number; task?: string } | null = {
      startedAt: value - 1_500,
      endedAt: value,
    },
  ) => {
    time = value;
    return recorder.sample(stall ?? undefined);
  };
  return { recorder, handles, warn, sampleAt, elapse: (ms: number) => (time += ms) };
}
function capture(json: string) {
  const fixtureState = fixture(json);
  return { ...fixtureState, result: fixtureState.sampleAt(1_500) };
}

it("keeps the sampled app helper and its callers in the interrupt stack", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const sequence = [
    ["copyOwnedBuffer", "dist/owned-buffer-test.mjs"],
    ["privateCallback", "../private/script.js"],
    ["appendCommandOutput", "src/process/exec-output.ts"],
    ["runBufferedCommand", "src/process/exec-runner.ts"],
    ["outerCaller", "src/process/exec-runner.ts"],
  ] as const;
  const frames = sequence.map(([functionName, path]) => ({
    functionName,
    url: new URL(`../../${path}`, import.meta.url).href,
    scriptId: "1",
    lineNumber: 1,
    columnNumber: 0,
  }));
  const leaf = "copyOwnedBuffer@openclaw:dist/owned-buffer-test.mjs:2";
  const caller = "appendCommandOutput@openclaw:src/process/exec-output.ts:2";
  const owner = "runBufferedCommand@openclaw:src/process/exec-runner.ts:2";
  const outer = "outerCaller@openclaw:src/process/exec-runner.ts:2";
  const report = formatStallProfile([], { startedAt: 0, endedAt: 1_500 }, root, "", [
    { at: 1_000, frames },
  ]);
  expect(report).toContain(`self=${JSON.stringify([[leaf, 1, null, leaf]])}`);
  expect(report).toContain(
    `inclusive=${JSON.stringify([leaf, caller, owner, outer].map((label) => [label, 1]))}`,
  );
  expect(report).toContain(`deepest=${JSON.stringify([[1, [owner, caller, leaf]]])}`);
  expect(report).not.toMatch(/privateCallback|private\/script/);
  expect(Buffer.byteLength(report)).toBeLessThanOrEqual(2_048);
});

it("keeps the bounded report when app callers fill the byte budget", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const url = new URL("../process/exec-output.ts", import.meta.url).href;
  const frames = ["leaf", "caller", "owner"].map((name) => ({
    functionName: name.padEnd(200, "x"),
    url,
    scriptId: "1",
    lineNumber: 0,
    columnNumber: 0,
  }));
  const stall = { startedAt: 0, endedAt: 1_500 };
  const report = formatStallProfile([], stall, root, "", [{ at: 1_000, frames }]);
  expect(report).toContain("reportTruncated=true");
  expect(report).toMatch(/deepest=\[\[1,\["owner[^"]+","caller[^"]+","leaf[^"]+"\]\]\]$/);
  expect(Buffer.byteLength(report)).toBeLessThanOrEqual(2_048);
});

it("keeps an ordinary app leaf in a one-frame stack when there is no app caller", () => {
  const url = new URL("../process/exec-output.ts", import.meta.url).href;
  const { result } = capture(profile(0, "appendCommandOutput", url));
  const leaf = "appendCommandOutput@openclaw:src/process/exec-output.ts:10";
  expect(result).toContain(`inclusive=${JSON.stringify([[leaf, 2]])}`);
  expect(result).toContain(`self=${JSON.stringify([[leaf, 2, 1_500, leaf]])}`);
  expect(result).toContain(`deepest=${JSON.stringify([[2, [leaf]]])}`);
});

it("keeps live kernel evidence when sampled stacks exhaust the shared report budget", () => {
  const evidence = ` kernel=${JSON.stringify([{ state: "D", wchan: "filemap_fault", stack: "x".repeat(1_300) }])}`;
  native.kernel.mockReturnValue({ take: () => evidence, stop: vi.fn() });
  const { result } = capture(profile(0, "x".repeat(230)));
  expect(result).toContain(evidence);
  expect(result).toContain("reportTruncated=true");
  expect(Buffer.byteLength(result!)).toBeLessThanOrEqual(2_048);
});
it("retains the recorded async task when the sampled stack ends in a dependency", () => {
  const dependencyUrl = new URL(
    "../../node_modules/@openclaw/fs-safe/dist/write.js",
    import.meta.url,
  ).href;
  const { sampleAt } = fixture(profile(0, "runPinnedWriteNative", dependencyUrl));
  const result = sampleAt(1_500, {
    startedAt: 0,
    endedAt: 1_500,
    task: "schema-store:write",
  });
  expect(result).toContain("[async task:schema-store:write]");
  expect(result).toContain("runPinnedWriteNative@node_modules/@openclaw/fs-safe");
  expect(Buffer.byteLength(result!)).toBeLessThanOrEqual(2_048);
});

it.each([false, true])(
  "identifies sampled leaves below shared ancestors within the log cap (long=%s)",
  (long) => {
    const frame = (id: number, name: string, url: string, children?: number[]) => ({
      id,
      callFrame: { functionName: name, url, lineNumber: 9, columnNumber: 0, scriptId: 1 },
      children,
    });
    const appUrl = new URL("../agents/admitted-run-context.ts", import.meta.url).href;
    const dependencyUrl = new URL(
      "../../node_modules/@openclaw/fs-safe/dist/write.js",
      import.meta.url,
    ).href;
    const suffix = long ? "x".repeat(200) : "";
    const depth = long ? 24 : 12;
    const nodes = Array.from({ length: depth }, (_, i) =>
      frame(
        i,
        `shared${i}${suffix}`,
        i === 0 ? appUrl : dependencyUrl,
        i < depth - 1 ? [i + 1] : Array.from({ length: 12 }, (_leaf, j) => j + depth),
      ),
    );
    nodes.push(
      ...Array.from({ length: 12 }, (_, i) => frame(i + depth, `probe${i}${suffix}`, "node:fs")),
    );
    const { result, warn } = capture(
      JSON.stringify({
        startTime: 0,
        endTime: 1_500_000,
        nodes,
        samples: Array.from({ length: 12 }, (_, i) => i + depth),
        timeDeltas: Array.from({ length: 12 }, () => 100_000),
      }),
    );
    expect(warn).not.toHaveBeenCalled();
    expect(result).toContain("self=");
    const self = JSON.parse(result!.match(/ self=(.*) deepest=/)![1]!) as Array<
      [string, number, number, string]
    >;
    const deepest = JSON.parse(result!.split(" deepest=")[1]!) as Array<[number, string[]]>;
    expect(self[0]).toEqual([
      expect.stringContaining("probe0"),
      1,
      100,
      expect.stringContaining("shared0"),
    ]);
    expect(deepest[0]?.[1][0]).toContain("shared0");
    expect(deepest[0]?.[1].at(-1)).toContain("probe0");
    expect(Buffer.byteLength(result!)).toBeLessThanOrEqual(2_048);
    if (long) {
      expect(result).toContain("reportTruncated=true");
      expect(deepest[0]?.[1]).toContain("[...]");
    }
  },
);
it("rotates without a sampling gap and reports only the recent stall's inclusive frames", () => {
  const { recorder, handles, sampleAt } = fixture();
  expect(sampleAt(5_000, null)).toBeUndefined();
  expect(native.start.mock.invocationCallOrder[1]).toBeLessThan(
    handles[0]!.stop.mock.invocationCallOrder[0]!,
  );
  const result = sampleAt(6_500);
  expect(result).toContain('inclusive=[["work1@node:timers:10",2]]');
  expect(result).toContain("samples=2 intervalMs=25 truncated=false");
  expect(result).not.toContain("work0");
  recorder.stop();
  expect(handles[2]![Symbol.dispose]).toHaveBeenCalledOnce();
  expect(sampleAt(12_000)).toBeUndefined();
  expect(native.start).toHaveBeenCalledTimes(3);
});

function sampledProfile(start: number, end: number, samples: Array<{ at: number; name: string }>) {
  const nativeOriginUs = 17_000_000;
  let previousAt = start;
  return JSON.stringify({
    startTime: nativeOriginUs + start * 1_000,
    endTime: nativeOriginUs + end * 1_000,
    nodes: samples.map(({ name }, index) => ({
      id: index + 1,
      callFrame: {
        functionName: name,
        lineNumber: 9,
        columnNumber: 0,
        scriptId: 1,
        url: "node:timers",
      },
    })),
    samples: samples.map((_, index) => index + 1),
    timeDeltas: samples.map(({ at }) => {
      const delta = (at - previousAt) * 1_000;
      previousAt = at;
      return delta;
    }),
  });
}

function sampleWindow(earlier: number[], block: number[], later: number[]) {
  return [earlier, block, later].flatMap((times, index) =>
    times.map((at) => ({ at, name: ["earlierWork", "controlledBlock", "laterWork"][index]! })),
  );
}

it.skipIf(typeof getBuiltinModule("v8").startCpuProfile !== "function")(
  "profiles a real 1,200 ms synchronous block without the unrelated work before its report",
  async () => {
    native.start.mockImplementation(getBuiltinModule("v8").startCpuProfile);
    const warn = vi.fn();
    const recorder = createStallFlightRecorder(warn);
    recorders.push(recorder);
    expect(native.start).toHaveBeenCalledOnce();
    const result = await new Promise<string | undefined>((resolve) => {
      setTimeout(() => {
        const startedAt = performance.now();
        while (performance.now() - startedAt < 1_200) {
          pbkdf2Sync("fixture", "fixture", 10_000, 32, "sha256");
        }
        const endedAt = performance.now();
        while (performance.now() - endedAt < 600) {
          scryptSync("fixture", "fixture", 32);
        }
        resolve(recorder.sample({ startedAt, endedAt }));
      }, 0);
    });
    expect(warn).not.toHaveBeenCalled();
    expect(result).toContain("pbkdf2Sync@node:internal/crypto/pbkdf2");
    expect(result).not.toContain("scryptSync");
  },
);

it.each([
  {
    name: "a delayed report",
    startedAt: 500,
    endedAt: 1_700,
    reportAt: 2_500,
    rotationAt: 0,
    serializationMs: 0,
    chunks: [sampleWindow([300], [525, 1_000, 1_675], [1_750, 2_300])],
    expectedSamples: 3,
  },
  {
    name: "retained chunks and slow serialization",
    startedAt: 4_400,
    endedAt: 5_600,
    reportAt: 6_500,
    rotationAt: 5_000,
    serializationMs: 50,
    chunks: [
      sampleWindow([4_200], [4_450, 4_900], []),
      sampleWindow([], [5_100, 5_575], [5_625, 6_100]),
    ],
    expectedSamples: 4,
  },
])("attributes the 1,200 ms block itself across $name", (testCase) => {
  const { handles, sampleAt, elapse } = fixture();
  for (const [index, samples] of testCase.chunks.entries()) {
    handles[index]!.stop.mockImplementation(() => {
      elapse(testCase.serializationMs);
      return sampledProfile(
        index === 0 ? 0 : testCase.rotationAt,
        index < testCase.chunks.length - 1 ? testCase.rotationAt : testCase.reportAt,
        samples,
      );
    });
  }
  if (testCase.rotationAt) {
    expect(sampleAt(testCase.rotationAt, null)).toBeUndefined();
  }
  const result = sampleAt(testCase.reportAt, {
    startedAt: testCase.startedAt,
    endedAt: testCase.endedAt,
  });
  expect(result).not.toContain("laterWork");
  expect(result).not.toContain("earlierWork");
  expect(result).toContain(
    `inclusive=[["controlledBlock@node:timers:10",${testCase.expectedSamples}]]`,
  );
  expect(result).toContain("windowMs=1200");
  expect(result).toContain(`samples=${testCase.expectedSamples} intervalMs=25 truncated=false`);
  expect(result).toContain(
    `windowStartMs=${Math.round(performance.timeOrigin + testCase.startedAt)}`,
  );
  expect(result).toContain(`windowEndMs=${Math.round(performance.timeOrigin + testCase.endedAt)}`);
  const reportTime = Number(result?.match(/reportedAtMs=(\d+)/)?.[1]);
  expect(reportTime).toBeGreaterThanOrEqual(Math.round(performance.timeOrigin + testCase.reportAt));
});

it.each([
  [
    "untrusted script",
    profile(0, "secretAccount", "file:///private/person/plugin.js"),
    "inclusive=[]",
  ],
  [
    "raw function name",
    profile(0, "placeholder").replace('"placeholder"', '"private"name\\with\ncontrols"'),
    'inclusive=[["[redacted]@node:timers:10",2]]',
  ],
])("redacts %s without losing safe frames", (_kind, json, expected) => {
  const { result, warn } = capture(json);
  expect(result).toContain(expected);
  expect(result).not.toMatch(/secretAccount|private|person/);
  expect(warn).not.toHaveBeenCalled();
});

it.each([
  'quoted"file.js',
  String.raw`windows\file.js`,
  "line\nbreak.js",
  'json-{"key":"value"}-file.js',
])("keeps trusted caller attribution when native script names contain %j", (filename) => {
  const { result, warn, sampleAt } = capture(
    profile(0, "secretAccount")
      .replace('"functionName":"(root)"', '"functionName":"trustedCaller"')
      .replace('"url":"node:timers"', `"url":"file:///private/${filename}"`)
      .replace('"url":""', '"url":"node:timers"'),
  );
  expect(result).toContain('inclusive=[["trustedCaller@node:timers:0",2]]');
  expect(result).not.toMatch(/secretAccount|private|quoted|windows|break/);
  expect(warn).not.toHaveBeenCalled();
  expect(sampleAt(6_500)).toContain("work1@node:timers:10");
});

it("caps oversized windows and disables failed capture without failing the sampler", () => {
  const { recorder, handles, warn, result } = capture(" ".repeat(1_048_577));
  expect(result).toContain("truncated=true inclusive=[]");
  native.start.mockImplementation(() => {
    throw new Error("native failure");
  });
  expect(recorder.sample({ startedAt: 0, endedAt: 1_500 })).toBeUndefined();
  expect(warn).toHaveBeenCalledWith("stall flight recorder unavailable: profiler-capture-failed");
  expect(handles[1]![Symbol.dispose]).toHaveBeenCalledOnce();
  expect(recorder.sample({ startedAt: 0, endedAt: 1_500 })).toBeUndefined();
});

it.each(["unsupported", "failed"])("preserves kernel evidence when CPU capture is %s", (kind) => {
  const evidence = ' kernel=[{"at":1100,"state":"S","wchan":"futex_wait","syscall":"202"}]';
  native.kernel.mockReturnValue({
    take: (stall: unknown) => (stall ? evidence : ""),
    stop: vi.fn(),
  });
  native.versions.node = kind === "unsupported" ? "24.22.1" : "26.6.0";
  const { handles, sampleAt } = fixture();
  handles[0]!.stop.mockImplementation(() => {
    throw new Error("native capture failed");
  });
  const result = (() => {
    using observer = observeMainThreadFs();
    const report = sampleAt(1_500, {
      startedAt: 0,
      endedAt: 1_500,
      task: "gateway:rpc:config.patch",
    });
    expect(observer.calls()).toEqual({});
    return report;
  })();
  expect(result).toContain(evidence);
  expect(result).toContain("windowMs=1500");
  expect(result).toContain("cpuProfile=unavailable");
  expect(result).toContain('task="gateway:rpc:config.patch"');
  expect(result).not.toContain("intervalMs=");
  expect(Buffer.byteLength(result!)).toBeLessThanOrEqual(2_048);
  expect(sampleAt(3_000, null)).toBeUndefined();
});

it("omits an unattributed or path-shaped task from a kernel-only profile", () => {
  const evidence = ' kernel=[{"at":100,"state":"D","wchan":"wait_log_commit","syscall":"74"}]';
  for (const task of ["unattributed", "gateway:rpc:/private/example.txt"]) {
    const result = formatStallProfile([], { startedAt: 0, endedAt: 1_500, task }, null, evidence);
    expect(result).toContain(evidence);
    expect(result).not.toContain("task=");
    expect(result).not.toContain("private");
  }
});

it.each(["runtime", "profiler", "worker"])(
  "leaves an unsupported or conflicting %s alone",
  (kind) => {
    native.versions.node = kind === "runtime" ? "24.19.0" : "26.6.0";
    native.conflict.mockReturnValue(kind === "profiler");
    native.mainThread = kind !== "worker";
    const { recorder } = fixture();
    expect(recorder.sample({ startedAt: 0, endedAt: 1_500 })).toBeUndefined();
    expect(native.start).not.toHaveBeenCalled();
  },
);

it("retains a bounded span of timely interrupted samples until the stall report", () => {
  native.versions.node = "24.23.0";
  native.kernel.mockReturnValue({ take: () => "", isCurrentBeat: () => true, stop: vi.fn() });
  const { sampleAt, elapse } = fixture();
  const captureStack = Object.getOwnPropertyDescriptor(
    globalThis,
    Symbol.for("openclaw.stallFlightRecorder.capture"),
  )?.value as (requestedAt: number, beat: number) => unknown;

  elapse(1_000);
  captureStack(999, 1);
  elapse(2_000);
  captureStack(2_999, 1);
  elapse(2_000);
  captureStack(4_999, 1);
  elapse(13_000);
  captureStack(17_999, 1);
  elapse(2_000);
  captureStack(10_000, 1);

  const report = sampleAt(20_000, { startedAt: 3_001, endedAt: 18_500 });
  expect(report).toContain("samples=2 sampleMode=interrupt");
  expect(sampleAt(20_000, { startedAt: 0, endedAt: 20_000 })).toBeUndefined();
});

it.each([
  ["near return", 1_000, 2_050, true],
  ["requested before the stall", 100, 2_050, false],
  ["captured too late", 1_000, 2_101, false],
])("keeps a separate kernel-return stack when %s", (_case, requestedAt, capturedAt, keep) => {
  const evidence = ' kernel=[{"at":500,"state":"D","wchan":"fuse_chan_send","syscall":"64"}]';
  native.kernel.mockReturnValue({ take: () => evidence, stop: vi.fn() });
  const { sampleAt, elapse } = fixture(profile(500, "(idle)", "", capturedAt));
  const captureStack = Object.getOwnPropertyDescriptor(
    globalThis,
    Symbol.for("openclaw.stallFlightRecorder.capture"),
  )?.value as (at: number, beat: number, kernelBlocked: boolean) => unknown;
  elapse(capturedAt);
  captureStack(requestedAt, 1, true);
  expect(native.start).toHaveBeenCalledTimes(1);

  const stall = { startedAt: 500, endedAt: 2_000 };
  const report = sampleAt(capturedAt, stall)!;
  expect(report).toContain(`samples=2 intervalMs=25 truncated=false${evidence}`);
  expect(report.includes("postReturnStackMode=interrupt-may-be-next-tick")).toBe(keep);
  expect(Buffer.byteLength(report)).toBeLessThanOrEqual(2_048);
  expect(sampleAt(5_000, stall)).not.toContain("postReturnStack");
});

it("redacts private frames and preserves the return stack in a full kernel-only report", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const frames = [
    { functionName: "privateCallback", url: "file:///private/path.js" },
    ...Array.from({ length: 10 }, () => ({
      functionName: "wrapper".repeat(28),
      url: "node:internal/fs/utils",
    })),
    {
      functionName: "syntheticKernelWriter",
      url: new URL("../../dist/stall-probe.mjs", import.meta.url).href,
    },
  ].map(({ functionName, url }) => ({
    functionName,
    url,
    scriptId: "1",
    lineNumber: 0,
    columnNumber: 0,
  }));
  const evidence = ` kernel=[${Array.from({ length: 3 }, () =>
    JSON.stringify({ state: "D", stack: "fuse_chan_send,".repeat(28) }),
  ).join(",")}]`;
  const report = formatStallProfile(
    [],
    { startedAt: 0, endedAt: 2_000 },
    root,
    evidence,
    [],
    frames,
  );
  expect(report).toContain(`cpuProfile=unavailable truncated=true${evidence}`);
  expect(report).toContain("reportTruncated=true");
  expect(report).toContain("postReturnStackMode=interrupt-may-be-next-tick postReturnStack=[");
  expect(report).toContain('"syntheticKernelWriter@openclaw:dist/stall-probe.mjs:1"');
  expect(report.endsWith(" self=[] deepest=[]")).toBe(true);
  expect(report).not.toMatch(/privateCallback|private\/path/);
  expect(Buffer.byteLength(report)).toBeLessThanOrEqual(2_048);
});

it("attributes a sidecar publication to its async OpenClaw caller", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "openclaw-stall-sidecar-"));
  const evidence = ' kernel=[{"at":500,"state":"D","syscall":"437"}]';
  native.kernel.mockReturnValue({ take: () => evidence, stop: vi.fn() });
  const { sampleAt, elapse } = fixture(profile(500, "(idle)", "", 2_000));
  const captureStack = Object.getOwnPropertyDescriptor(
    globalThis,
    Symbol.for("openclaw.stallFlightRecorder.capture"),
  )?.value as (at: number, beat: number, kernelBlocked: boolean) => unknown;
  const sync = fs.fsyncSync;
  const intercept = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    intercept.mockRestore();
    captureStack(1_000, 1, true);
    sync(fd);
  });
  try {
    elapse(2_000);
    await withFileLock(
      path.join(directory, "test"),
      { retries: { retries: 0, factor: 1, minTimeout: 1, maxTimeout: 1 }, stale: 30_000 },
      async () => {},
    );
    const report = sampleAt(2_000)!;
    expect(report).toContain("postReturnStackMode=interrupt-may-be-next-tick");
    expect(report).toMatch(
      /postReturnStack=\[[^\n]+withFileLock@openclaw:src\/plugin-sdk\/file-lock\.ts:/,
    );
    expect(Buffer.byteLength(report)).toBeLessThanOrEqual(2_048);
  } finally {
    intercept.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

it.skipIf(Boolean(process.versions.bun) || Number(process.versions.node.split(".")[0]) >= 26)(
  "reports the interrupted Node 24 CPU owner without running queued microtasks",
  async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        "--input-type=module",
        "-e",
        `
      import { createStallFlightRecorder } from ${JSON.stringify(new URL("./diagnostic-stall-flight-recorder.ts", import.meta.url).href)};
      import { stallCpuOwner } from ${JSON.stringify(new URL("./diagnostic-stall-cpu.test-support.ts", import.meta.url).href)};
      const recorder = createStallFlightRecorder(message => { throw new Error(message); });
      try {
        await new Promise(resolve => setTimeout(resolve, 1000));
        let reentered = false;
        queueMicrotask(() => { reentered = true; });
        const startedAt = performance.now();
        stallCpuOwner();
        const endedAt = performance.now();
        console.log(JSON.stringify({reentered, report: recorder.sample({startedAt, endedAt})}));
      } finally { recorder.stop(); }
      `,
      ],
      { timeout: 12_000 },
    );
    const { reentered, report } = JSON.parse(stdout.trim());
    expect(reentered).toBe(false);
    expect(report).toContain("sampleMode=interrupt");
    expect(report).toContain(
      "stallCpuOwner@openclaw:src/logging/diagnostic-stall-cpu.test-support.ts",
    );
    expect(Buffer.byteLength(report)).toBeLessThanOrEqual(2_048);
  },
);

it.skipIf(process.platform !== "linux" || Boolean(process.versions.bun))(
  "captures the main thread's live futex wait three times within the profile byte cap",
  async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--inspect=127.0.0.1:0",
        "--import",
        import.meta.resolve("tsx"),
        "--input-type=module",
        "-e",
        `
      import { createStallFlightRecorder } from ${JSON.stringify(new URL("./diagnostic-stall-flight-recorder.ts", import.meta.url).href)};
      let ready = Promise.resolve();
      process.once('worker', worker => {
        worker.ref();
        ready = new Promise(resolve => worker.once('online', () => { worker.unref(); resolve(); }));
      });
      const recorder = createStallFlightRecorder(message => { throw new Error(message); });
      try {
        await new Promise(setImmediate);
        await ready;
        const startedAt = performance.now();
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3600);
        const endedAt = performance.now();
        console.log(recorder.sample({ startedAt, endedAt }));
      } finally { recorder.stop(); }
    `,
      ],
      { timeout: 12_000 },
    );
    const report = stdout.trim();
    expect(Buffer.byteLength(report)).toBeLessThanOrEqual(2_048);
    const samples = JSON.parse(report.match(/ kernel=(.*?) inclusive=/)![1]!) as Array<{
      at: number;
      state: string;
      wchan: string;
      syscall: string;
      io: number[];
      ctxt: number[];
    }>;
    expect(samples).toHaveLength(3);
    for (const sample of samples) {
      expect(sample.state).toBe("S");
      expect(sample.wchan).toMatch(/futex/);
      expect(sample.syscall).toBe(process.arch === "arm64" ? "98" : "202");
      expect(sample.at).toBeGreaterThan(0);
      expect(sample.at).toBeLessThan(3_600);
      expect(sample.io).toHaveLength(7);
      expect(sample.ctxt).toHaveLength(2);
    }
  },
);

it.skipIf(Boolean(process.versions.bun) || Number(process.versions.node.split(".")[0]) < 26)(
  "reports the spinning function from the observer before the main thread can return",
  async () => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("./diagnostic-stall-spin.test-support.ts", import.meta.url)),
        "--fast",
      ],
      { timeout: 5_000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    let report = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      report += chunk.toString();
      if (report.includes("main-thread stall in progress:") && report.endsWith("\n")) {
        child.kill("SIGKILL");
      }
    });
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", () => resolve());
    });
    expect(output).toContain("spin-entered");
    expect(report).toContain("main-thread stall in progress:");
    expect(report).toContain(
      "stallProbeSpin@openclaw:src/logging/diagnostic-stall-spin.test-support.ts",
    );
    expect(Buffer.byteLength(report)).toBeLessThanOrEqual(2_200);
  },
);
