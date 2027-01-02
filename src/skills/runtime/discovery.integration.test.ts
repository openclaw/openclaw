import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as nextImmediate } from "node:timers/promises";
import { WorkerTaskPoolCore } from "@openclaw/worker-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { readInstalledSkill } from "../../agents/installed-skill-catalog.js";
import { prepareInstalledSkillCatalog } from "../../agents/installed-skill-runtime.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import * as directoryWatch from "../../infra/directory-watch-host.js";
import { resolveRuntimeProcessEntrypointUrl } from "../../infra/runtime-process-url.js";
import * as workerCpu from "../../infra/worker-cpu.js";
import { getTrackedWorkerPoolSnapshot } from "../../infra/worker-cpu.js";
import { prepareWorkspaceSkillStatus } from "../discovery/status.js";
import { resolveSkillDiscoveryLimits } from "../loading/skill-root-discovery.js";
import type { WorkspaceSkillSourceRequest } from "../loading/workspace-skill-sources.types.js";
import { syncWorkspaceSkills } from "../loading/workspace-skill-sync.runtime.js";
import { writeSkill } from "../test-support/e2e-test-helpers.js";
import type { SkillEntry } from "../types.js";
import { completePassiveScan } from "./discovery.test-support.js";
import * as remoteRefresh from "./refresh-remote.js";
import { getSkillsResourceVersion, getSkillsSnapshotVersion } from "./refresh-state.js";
import {
  closeSkillsWatchers,
  ensureSkillsWatcher,
  prepareLocalSkillSources,
  prepareSkillSourcePlan,
  projectSkillSnapshot,
  refreshSkillsDiscovery,
} from "./refresh.js";

const temporary = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeSkillsWatchers(true);
    vi.unstubAllEnvs();
    vi.useRealTimers();
    cleanup();
  }),
);
let workspace: string;
beforeEach(() => {
  workspace = temporary.make("skills-discovery-");
  vi.useFakeTimers({
    toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  vi.setSystemTime(0);
});
function request(dir = workspace): WorkspaceSkillSourceRequest {
  const skills = path.join(dir, "skills");
  return {
    sourcePlan: {
      workspaceDir: dir,
      roots: [{ dir: skills, source: "openclaw-workspace", tier: "workspace" }],
      pluginSkillRoots: [],
      managedSkillsDir: skills,
    },
    limits: resolveSkillDiscoveryLimits(),
    additionalBins: [],
  };
}
const descriptions = async (input = request(), watch = true) =>
  (await prepareLocalSkillSources(input, { watch })).entries.map(
    (entry) => entry.skill.description,
  );
const write = (description: string, dir = workspace, relative = "skills/guide") =>
  writeSkill({ dir: path.join(dir, relative), name: path.basename(relative), description });
const workspaceWatchRoot = (dir: string) =>
  process.platform === "win32" ? dir : path.join(dir, "skills");
function observeWatchAdmission(...directories: string[]) {
  const pending = new Set(directories);
  const admitted = Promise.withResolvers<void>();
  const open = directoryWatch.watchDirectory;
  const watch = vi
    .spyOn(directoryWatch, "watchDirectory")
    .mockImplementation((dir, listener, recursive) =>
      open(
        dir,
        (event, filename) => {
          listener(event, filename);
          if (event === "change" && filename === undefined) {
            pending.delete(dir);
            if (pending.size === 0) {
              admitted.resolve();
            }
          }
        },
        recursive,
      ),
    );
  return { watch, ready: admitted.promise };
}
function trackSettlement(promise: Promise<unknown>) {
  const settled = vi.fn();
  void promise.then(settled, settled);
  return settled;
}
function pauseAfter<T extends unknown[]>(operation: (...args: T) => Promise<void>) {
  const entered = createDeferred();
  const released = createDeferred();
  return {
    entered: entered.promise,
    release: released.resolve,
    run: async (...args: T) => {
      await operation(...args);
      entered.resolve();
      await released.promise;
    },
  };
}
const discoveryPools = () =>
  getTrackedWorkerPoolSnapshot().workerPools.filter(
    (entry) => entry.script === "discovery.worker.js",
  );
const agentConfig = (entries: Record<string, { workspace: string }>) => ({
  agents: { entries },
  plugins: { enabled: false },
});
async function plannedSource(dir: string, options: Parameters<typeof prepareSkillSourcePlan>[1]) {
  const { plan, input } = await prepareSkillSourcePlan(dir, options);
  return {
    plan,
    read: () =>
      prepareLocalSkillSources(
        { ...request(dir), sourcePlan: plan, limits: resolveSkillDiscoveryLimits(options?.config) },
        { plan: { input } },
      ),
  };
}

it("publishes explicit additions, edits, and removals before refresh resolves", async () => {
  expect(await descriptions()).toEqual([]);
  for (const text of ["Added", "Edited", undefined]) {
    await (text ? write(text) : fs.rm(path.join(workspace, "skills"), { recursive: true }));
    await refreshSkillsDiscovery({ workspaceDir: workspace });
    expect(await descriptions()).toEqual(text ? [text] : []);
  }
});

it("serves published skills while discovery is scanning another workspace", async () => {
  await write("Published instructions");
  const source = request();
  expect(await descriptions(source)).toEqual(["Published instructions"]);
  const other = temporary.make("skills-pending-discovery-");
  await write("New workspace", other);
  const blocked = pauseAfter(() => Promise.resolve());
  // oxlint-disable-next-line typescript/unbound-method
  const run = WorkerTaskPoolCore.prototype.run;
  vi.spyOn(WorkerTaskPoolCore.prototype, "run").mockImplementationOnce(async function (
    this: WorkerTaskPoolCore<unknown, unknown>,
    ...args
  ) {
    await blocked.run();
    return run.apply(this, args);
  });
  const cold = descriptions(request(other));
  const coldSettled = trackSettlement(cold);
  let warm: Promise<string[]> | undefined;
  try {
    await blocked.entered;
    warm = descriptions(source);
    const warmSettled = trackSettlement(warm);
    await nextImmediate();
    expect(warmSettled).toHaveBeenCalledOnce();
    expect(coldSettled).not.toHaveBeenCalled();
    expect(await warm).toEqual(["Published instructions"]);
  } finally {
    blocked.release();
    await Promise.allSettled([warm, cold]);
  }
  expect(await cold).toEqual(["New workspace"]);
});

function holdFirstScan() {
  const blocked = pauseAfter(() => Promise.resolve());
  // oxlint-disable-next-line typescript/unbound-method
  const run = WorkerTaskPoolCore.prototype.run;
  let progress = (_index: number) => {};
  const runs = vi.spyOn(WorkerTaskPoolCore.prototype, "run").mockImplementationOnce(async function (
    this: WorkerTaskPoolCore<unknown, unknown>,
    input,
    options,
  ) {
    const { requests } = input as { requests: Array<{ key: string }> };
    progress = (index) => options.onNotification?.(requests[index]?.key);
    const response = await run.call(this, input, options);
    progress(0);
    await blocked.run();
    return response;
  });
  const scannedWorkspaces = () =>
    runs.mock.calls.map(([input]) =>
      (
        input as { requests: Array<{ selection: { request: WorkspaceSkillSourceRequest } }> }
      ).requests.map(({ selection }) => selection.request.sourcePlan.workspaceDir),
    );
  return { blocked, progress: (index = 0) => progress(index), runs, scannedWorkspaces };
}

it("releases another workspace only when a scan stops progressing and drops its late result", async () => {
  await write("Slow instructions");
  const other = temporary.make("skills-stalled-discovery-");
  await write("Before release", other);
  const { blocked, progress, runs } = holdFirstScan();
  const slow = descriptions(request(), false);
  const released = descriptions(request(other), false);
  const slowSettled = trackSettlement(slow);
  const releasedSettled = trackSettlement(released);
  try {
    await blocked.entered;
    for (let elapsed = 0; elapsed < 5_000; elapsed += 900) {
      await vi.advanceTimersByTimeAsync(900);
      progress();
    }
    expect(runs).toHaveBeenCalledOnce();
    expect(releasedSettled).not.toHaveBeenCalled();
    await write("After release", other);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await released).toEqual(["After release"]);
    expect(slowSettled).not.toHaveBeenCalled();
  } finally {
    blocked.release();
    await Promise.allSettled([slow, released]);
  }
  expect(await slow).toEqual(["Slow instructions"]);
  expect(await descriptions(request(other), false)).toEqual(["After release"]);
  expect(runs).toHaveBeenCalledTimes(2);
});

it("releases the first workspace when its batch stalls again on the next one", async () => {
  await write("First instructions");
  const other = temporary.make("skills-second-stall-");
  await write("Second instructions", other);
  const { blocked, progress } = holdFirstScan();
  const first = descriptions(request(), false);
  const second = descriptions(request(other), false);
  const firstSettled = trackSettlement(first);
  try {
    await blocked.entered;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await second).toEqual(["Second instructions"]);
    expect(firstSettled).not.toHaveBeenCalled();
    progress(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(firstSettled).toHaveBeenCalledOnce());
  } finally {
    blocked.release();
    await Promise.allSettled([first, second]);
  }
  expect(await first).toEqual(["First instructions"]);
});

it("keeps a stalled workspace out of the next batch and rescans it once it settles", async () => {
  await write("Slow instructions");
  const other = temporary.make("skills-stalled-refresh-");
  await write("Before refresh", other);
  const { blocked, scannedWorkspaces } = holdFirstScan();
  const slow = descriptions(request(), false);
  const released = descriptions(request(other), false);
  let refresh: Promise<void> | undefined;
  try {
    await blocked.entered;
    await vi.advanceTimersByTimeAsync(1_000);
    await released;
    await Promise.all([write("After refresh"), write("After refresh", other)]);
    refresh = refreshSkillsDiscovery();
    await vi.waitFor(async () =>
      expect(await descriptions(request(other), false)).toEqual(["After refresh"]),
    );
    expect(scannedWorkspaces()).toEqual([[workspace, other], [other], [other]]);
  } finally {
    blocked.release();
    await Promise.allSettled([slow, released, refresh]);
  }
  expect(await slow).toEqual(["After refresh"]);
  expect(scannedWorkspaces().slice(3)).toEqual([[workspace]]);
});

it("serves the covering scan, not the prior catalog, when a newer edit drops the first result", async () => {
  vi.useRealTimers();
  let changeEvents = 0;
  const open = directoryWatch.watchDirectory;
  const admitted = Promise.withResolvers<void>();
  vi.spyOn(directoryWatch, "watchDirectory").mockImplementation((dir, listener, recursive) =>
    open(
      dir,
      (event, filename) => {
        listener(event, filename);
        if (event === "change") {
          // macOS fs.watch often reports change events without a filename,
          // so count every change event; admission is the first
          // filename-less one, and waits snapshot the counter only after
          // the admission drain above.
          changeEvents++;
          if (filename === undefined) {
            admitted.resolve();
          }
        }
      },
      recursive,
    ),
  );
  await write("Initial");
  expect(await descriptions()).toEqual(["Initial"]);
  // Staging edits before watch admission would let the filename-less
  // admission callback satisfy the change-event waits below.
  await withinTest(admitted.promise, AbortSignal.timeout(10_000));
  // Drain the admission scan (its 50ms refresh timer) before installing
  // gates, so the first gate captures the Requested scan, not admission's.
  expect(await withinTest(descriptions(), AbortSignal.timeout(10_000))).toEqual(["Initial"]);
  const gates = [pauseAfter(() => Promise.resolve()), pauseAfter(() => Promise.resolve())];
  // oxlint-disable-next-line typescript/unbound-method
  const run = WorkerTaskPoolCore.prototype.run;
  let calls = 0;
  vi.spyOn(WorkerTaskPoolCore.prototype, "run").mockImplementation(async function (
    this: WorkerTaskPoolCore<unknown, unknown>,
    input,
    options,
  ) {
    const gate = gates[calls++];
    if (!gate) {
      return run.call(this, input, options);
    }
    const response = await run.call(this, input, options);
    await gate.run();
    return response;
  });
  const pending: Array<Promise<string[]>> = [];
  try {
    const beforeRequested = changeEvents;
    await write("Requested");
    await vi.waitFor(() => expect(changeEvents).toBeGreaterThan(beforeRequested), {
      timeout: 10_000,
    });
    const first = descriptions();
    pending.push(first);
    await withinTest(gates[0].entered, AbortSignal.timeout(10_000));
    const beforeLater = changeEvents;
    await write("Later");
    await vi.waitFor(() => expect(changeEvents).toBeGreaterThan(beforeLater), {
      timeout: 10_000,
    });
    gates[0].release();
    await withinTest(gates[1].entered, AbortSignal.timeout(10_000));
    const second = descriptions();
    pending.push(second);
    const secondSettled = trackSettlement(second);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(secondSettled).not.toHaveBeenCalled();
    let firstResult: string[] | undefined;
    try {
      firstResult = await withinTest(first, AbortSignal.timeout(10_000));
    } catch {
      // Release the follow-up gate so the bounded read can settle and the
      // finally cleanup runs instead of hanging on the gated scan.
      gates[1].release();
      firstResult = await first;
    }
    expect(firstResult).toEqual(["Requested"]);
    gates[1].release();
    expect(await withinTest(second, AbortSignal.timeout(10_000))).toEqual(["Later"]);
  } finally {
    for (const gate of gates) {
      gate.release();
    }
    await Promise.allSettled(pending);
  }
});

it("invalidates retained supporting files when a covering scan observes the edit", async () => {
  vi.useRealTimers();
  let changeEvents = 0;
  const open = directoryWatch.watchDirectory;
  const admitted = Promise.withResolvers<void>();
  vi.spyOn(directoryWatch, "watchDirectory").mockImplementation((dir, listener, recursive) =>
    open(
      dir,
      (event, filename) => {
        listener(event, filename);
        if (event === "change") {
          // macOS fs.watch often reports change events without a filename,
          // so count every change event; admission is the first
          // filename-less one, and waits snapshot the counter only after
          // the admission drain above.
          changeEvents++;
          if (filename === undefined) {
            admitted.resolve();
          }
        }
      },
      recursive,
    ),
  );
  const helper = path.join(workspace, "skills", "guide", "helper.txt");
  await write("Stable");
  await fs.writeFile(helper, "before");
  expect(await descriptions()).toEqual(["Stable"]);
  await withinTest(admitted.promise, AbortSignal.timeout(10_000));
  // Drain the admission scan before installing gates (see covering-scan case).
  expect(await withinTest(descriptions(), AbortSignal.timeout(10_000))).toEqual(["Stable"]);
  const resourcesBefore = getSkillsResourceVersion(workspace);
  const gates = [pauseAfter(() => Promise.resolve()), pauseAfter(() => Promise.resolve())];
  // oxlint-disable-next-line typescript/unbound-method
  const run = WorkerTaskPoolCore.prototype.run;
  let calls = 0;
  vi.spyOn(WorkerTaskPoolCore.prototype, "run").mockImplementation(async function (
    this: WorkerTaskPoolCore<unknown, unknown>,
    input,
    options,
  ) {
    const gate = gates[calls++];
    if (!gate) {
      return run.call(this, input, options);
    }
    const response = await run.call(this, input, options);
    await gate.run();
    return response;
  });
  const pending: Array<Promise<string[]>> = [];
  try {
    const beforeHelper = changeEvents;
    await fs.writeFile(helper, "after");
    await vi.waitFor(() => expect(changeEvents).toBeGreaterThan(beforeHelper), {
      timeout: 10_000,
    });
    const first = descriptions();
    pending.push(first);
    await withinTest(gates[0].entered, AbortSignal.timeout(10_000));
    const beforeLater = changeEvents;
    await write("Later");
    await vi.waitFor(() => expect(changeEvents).toBeGreaterThan(beforeLater), {
      timeout: 10_000,
    });
    gates[0].release();
    await withinTest(gates[1].entered, AbortSignal.timeout(10_000));
    // The covering scan observed the helper edit while its follow-up scan
    // is still gated: retained copies must already be invalidated.
    let firstResult: string[] | undefined;
    try {
      firstResult = await withinTest(first, AbortSignal.timeout(10_000));
    } catch {
      gates[1].release();
      firstResult = await first;
    }
    expect(firstResult).toEqual(["Stable"]);
    expect(getSkillsResourceVersion(workspace)).toBeGreaterThan(resourcesBefore);
    const second = descriptions();
    pending.push(second);
    gates[1].release();
    expect(await withinTest(second, AbortSignal.timeout(10_000))).toEqual(["Later"]);
  } finally {
    for (const gate of gates) {
      gate.release();
    }
    await Promise.allSettled(pending);
  }
});

it("skips released workspaces when a stalled batch resumes", async () => {
  await write("Slow instructions");
  const other = temporary.make("skills-resumed-batch-");
  await write("Other instructions", other);
  const blocked = pauseAfter(() => Promise.resolve());
  const resumed = vi.fn();
  // oxlint-disable-next-line typescript/unbound-method
  const run = WorkerTaskPoolCore.prototype.run;
  vi.spyOn(WorkerTaskPoolCore.prototype, "run").mockImplementationOnce(async function (
    this: WorkerTaskPoolCore<unknown, unknown>,
    input,
    options,
  ) {
    const { requests } = input as { requests: Array<{ key: string }> };
    options.onNotification?.(requests[0]?.key);
    await blocked.run();
    const response = await run.call(this, input, options);
    const { results } = response as { results: Array<{ sources: { entries: SkillEntry[] } }> };
    resumed(
      results.flatMap(({ sources }) => sources.entries.map(({ skill }) => skill.description)),
    );
    return response;
  });
  const slow = descriptions(request(), false);
  const released = descriptions(request(other), false);
  try {
    await blocked.entered;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await released).toEqual(["Other instructions"]);
  } finally {
    blocked.release();
    await Promise.allSettled([slow, released]);
  }
  expect(await slow).toEqual(["Slow instructions"]);
  expect(resumed.mock.calls).toEqual([[["Slow instructions"]]]);
});

it("holds new requests for a stalled workspace without spending a spare worker on them", async () => {
  await write("Slow instructions");
  const other = temporary.make("skills-stalled-peer-");
  await write("Other instructions", other);
  const { blocked, scannedWorkspaces } = holdFirstScan();
  const slow = descriptions(request(), false);
  let peer: Promise<string[]> | undefined;
  try {
    await blocked.entered;
    await vi.advanceTimersByTimeAsync(1_000);
    peer = descriptions({ ...request(), additionalBins: ["peer-bin"] }, false);
    expect(await descriptions(request(other), false)).toEqual(["Other instructions"]);
    expect(scannedWorkspaces()).toEqual([[workspace], [other]]);
  } finally {
    blocked.release();
    await Promise.allSettled([slow, peer]);
  }
  expect(await peer).toEqual(["Slow instructions"]);
  expect(scannedWorkspaces()).toEqual([[workspace], [other], [workspace]]);
});

it("does no discovery work during five unchanged minutes", async () => {
  const admission = observeWatchAdmission();
  await descriptions();
  await admission.ready;
  await completePassiveScan(50);
  const tasks = vi.spyOn(WorkerTaskPoolCore.prototype, "run");
  for (let minute = 0; minute < 5; minute++) {
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all(tasks.mock.results.map((result) => result.value));
  }
  expect(tasks).not.toHaveBeenCalled();
});

it("discovers external edits without waiting for a periodic scan and shares one worker", async () => {
  vi.useRealTimers();
  const other = temporary.make("skills-discovery-other-");
  await write("Original");
  await write("Other original", other);
  const { ready } = observeWatchAdmission(workspaceWatchRoot(workspace), workspaceWatchRoot(other));
  expect(await descriptions()).toEqual(["Original"]);
  expect(await descriptions(request(other))).toEqual(["Other original"]);
  await withinTest(ready, AbortSignal.timeout(10_000));
  await refreshSkillsDiscovery();
  expect(discoveryPools()).toEqual([expect.objectContaining({ workerCount: 1 })]);
  await write("First");
  await write("Final");
  await write("Other", other);
  await expect.poll(() => descriptions(), { timeout: 10_000 }).toEqual(["Final"]);
  await expect.poll(() => descriptions(request(other)), { timeout: 10_000 }).toEqual(["Other"]);
});

it("retires idle discovery workers while retaining the catalog and explicit refresh", async ({
  signal,
}) => {
  vi.useRealTimers();
  using clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const created = vi.spyOn(workerCpu, "createCpuTrackedWorker");
  const entry = String(resolveRuntimeProcessEntrypointUrl("skillsDiscovery"));
  const observedWorkers = () =>
    created.mock.calls.flatMap(([url], index) => {
      const result = created.mock.results[index];
      return String(url) === entry && result?.type === "return" ? [result.value] : [];
    });
  const load = () => descriptions(request(), false);
  try {
    await write("Original");
    expect(await load()).toEqual(["Original"]);
    expect(await load()).toEqual(["Original"]);
    expect(observedWorkers()).toHaveLength(1);
    const version = getSkillsSnapshotVersion(workspace);
    const worker = observedWorkers()[0];
    if (!worker) {
      throw new Error("Expected the real discovery worker");
    }
    const exited = once(worker, "exit", { signal: AbortSignal.timeout(5_000) });
    clock.mockReturnValue(1_000);
    channel("openclaw.memory.critical").publish(undefined);
    await expect(
      withinTest(exited, signal),
      "idle discovery worker exits after critical pressure",
    ).resolves.toBeDefined();
    expect(worker.threadId).toBe(-1);
    expect(await load()).toEqual(["Original"]);
    expect(getSkillsSnapshotVersion(workspace)).toBe(version);
    expect(observedWorkers()).toHaveLength(1);

    await write("Edited");
    await refreshSkillsDiscovery({ workspaceDir: workspace });
    expect(await load()).toEqual(["Edited"]);
    expect(observedWorkers()).toHaveLength(2);
    expect(observedWorkers()[1]).not.toBe(worker);
    expect(getSkillsSnapshotVersion(workspace)).toBeGreaterThan(version);
  } finally {
    await closeSkillsWatchers(true);
  }
}, 20_000);

it("observes edits inside an admitted external symlink target", async () => {
  vi.useRealTimers();
  const external = temporary.make("skills-external-target-");
  const target = path.join(external, "guide");
  await writeSkill({ dir: target, name: "guide", description: "Original target" });
  await fs.mkdir(path.join(workspace, "skills"));
  await fs.symlink(target, path.join(workspace, "skills", "guide"), "junction");
  const input = request();
  input.sourcePlan.allowSymlinkTargets = [external];
  const { ready } = observeWatchAdmission(workspaceWatchRoot(workspace), await fs.realpath(target));
  expect(await descriptions(input)).toEqual(["Original target"]);
  await withinTest(ready, AbortSignal.timeout(10_000));
  await refreshSkillsDiscovery();
  await writeSkill({ dir: target, name: "guide", description: "Edited target" });
  await expect.poll(() => descriptions(input), { timeout: 10_000 }).toEqual(["Edited target"]);
});

it("applies config refresh on the healthy worker and drops departed sources", async () => {
  const nextWorkspace = temporary.make("skills-config-successor-");
  const config = (dir: string) => agentConfig({ main: { workspace: dir } });
  const discoveryPool = () => discoveryPools()[0];
  await write("Original");
  await refreshSkillsDiscovery({ config: config(workspace), reason: "config-change" });
  expect(await descriptions()).toEqual(["Original"]);
  const originalPool = discoveryPool();
  expect(originalPool).toMatchObject({ workerCount: 1 });

  await write("Successor", nextWorkspace);
  await refreshSkillsDiscovery({ config: config(nextWorkspace), reason: "config-change" });
  expect(await descriptions(request(nextWorkspace))).toEqual(["Successor"]);
  expect(discoveryPool()).toEqual(originalPool);

  const retiredVersion = getSkillsSnapshotVersion(workspace);
  await write("Departed change");
  await write("Current change", nextWorkspace);
  await completePassiveScan();
  expect(getSkillsSnapshotVersion(workspace)).toBe(retiredVersion);
  expect(await descriptions(request(nextWorkspace))).toEqual(["Current change"]);
  await closeSkillsWatchers();
  expect(discoveryPool()).toBeUndefined();
});

it("batches fresh agent discovery without separate root-planning passes", async () => {
  const other = temporary.make("skills-batch-agent-");
  vi.stubEnv("OPENCLAW_BUNDLED_SKILLS_DIR", temporary.make("skills-batch-bundled-"));
  const config = agentConfig({ main: { workspace }, second: { workspace: other } });
  await Promise.all([write("Original"), write("Other", other)]);
  // oxlint-disable-next-line typescript/unbound-method
  const original = WorkerTaskPoolCore.prototype.run;
  const tasks = vi.spyOn(WorkerTaskPoolCore.prototype, "run");
  const instructions = async (workspaceDir: string, agentId: string) => {
    const prepared = await plannedSource(workspaceDir, { config, agentId });
    return (await prepared.read()).entries.find((entry) => entry.skill.name === "guide")?.skill
      .description;
  };
  for (const description of ["Original", "Edited"]) {
    await write(description);
    tasks.mockClear();
    const scanning = createDeferred();
    tasks.mockImplementationOnce(function (
      this: WorkerTaskPoolCore<unknown, unknown>,
      ...args: Parameters<WorkerTaskPoolCore<unknown, unknown>["run"]>
    ) {
      scanning.resolve();
      return original.apply(this, args);
    });
    const refresh = refreshSkillsDiscovery({ config, reason: "config-change" });
    await scanning.promise;
    const first = instructions(workspace, "main");
    await refresh;
    expect(await first).toBe(description);
    expect(await instructions(other, "second")).toBe("Other");
    expect(tasks).toHaveBeenCalledTimes(1);
  }
});

it.each([false, true])(
  "joins a concurrent reset before source registration (selected: %s)",
  async (selected) => {
    await write("Current instructions");
    const disposal = pauseAfter(remoteRefresh.disposeRemoteSkillsWatcher);
    const closing = pauseAfter(remoteRefresh.closeRemoteSkillsWatchers);
    vi.spyOn(remoteRefresh, "disposeRemoteSkillsWatcher").mockImplementationOnce(disposal.run);
    vi.spyOn(remoteRefresh, "closeRemoteSkillsWatchers").mockImplementationOnce(closing.run);
    const read = ensureSkillsWatcher({
      workspaceDir: workspace,
      ...(selected ? { sourcePlan: request().sourcePlan } : {}),
    });
    const settled = trackSettlement(read);
    let reset: Promise<void> | undefined;
    try {
      await disposal.entered;
      reset = refreshSkillsDiscovery({ reason: "config-change" });
      await closing.entered;
      disposal.release();
      await nextImmediate();
      expect(settled).not.toHaveBeenCalled();
      closing.release();
      await Promise.all([read, reset]);
      expect(await descriptions()).toEqual(["Current instructions"]);
    } finally {
      disposal.release();
      closing.release();
      await Promise.allSettled([read, reset]);
    }
  },
);

it("republishes a read whose registration a config refresh retired mid-scan", async () => {
  await write("Current instructions");
  const scanning = createDeferred();
  const release = createDeferred();
  const run = vi.spyOn(WorkerTaskPoolCore.prototype, "run");
  run.mockImplementationOnce(async function (
    this: WorkerTaskPoolCore<unknown, unknown>,
    ...args: Parameters<WorkerTaskPoolCore<unknown, unknown>["run"]>
  ) {
    scanning.resolve();
    await release.promise;
    run.mockRestore();
    return this.run(...args);
  });
  const read = descriptions();
  await scanning.promise;
  const reset = refreshSkillsDiscovery({ reason: "config-change" });
  release.resolve();
  await reset;
  expect(await read).toEqual(["Current instructions"]);
});

it("keeps watching disabled after config refresh supersedes a skill status read", async () => {
  await write("Original instructions");
  vi.stubEnv("OPENCLAW_BUNDLED_SKILLS_DIR", temporary.make("skills-watch-disabled-bundled-"));
  const config = {
    ...agentConfig({ main: { workspace } }),
    skills: { load: { watch: true } },
  };
  const disabledConfig = { ...config, skills: { load: { watch: false } } };
  setRuntimeConfigSnapshot(config);
  const scanning = createDeferred();
  const release = createDeferred();
  const run = vi.spyOn(WorkerTaskPoolCore.prototype, "run");
  run.mockImplementationOnce(async function (
    this: WorkerTaskPoolCore<unknown, unknown>,
    ...args: Parameters<WorkerTaskPoolCore<unknown, unknown>["run"]>
  ) {
    scanning.resolve();
    await release.promise;
    run.mockRestore();
    return this.run(...args);
  });
  const read = ensureSkillsWatcher({ workspaceDir: workspace, config, agentId: "main" }).then(() =>
    prepareWorkspaceSkillStatus(workspace, { config, agentId: "main" }),
  );
  let refresh: Promise<void> | undefined;
  try {
    await scanning.promise;
    setRuntimeConfigSnapshot(disabledConfig);
    refresh = refreshSkillsDiscovery({
      config: disabledConfig,
      reason: "config-change",
    });
    release.resolve();
    await Promise.all([read, refresh]);
    expect((await read).report.skills).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "guide" })]),
    );
    const version = getSkillsSnapshotVersion(workspace);
    await write("Edited after watching was disabled");
    await completePassiveScan();
    expect(getSkillsSnapshotVersion(workspace)).toBe(version);
  } finally {
    release.resolve();
    await Promise.allSettled([read, refresh]);
    clearRuntimeConfigSnapshot();
  }
});

it("still fails a read whose registration a shutdown retired mid-scan", async () => {
  await write("Current instructions");
  const scanning = createDeferred();
  const release = createDeferred();
  const run = vi.spyOn(WorkerTaskPoolCore.prototype, "run");
  run.mockImplementationOnce(async function (
    this: WorkerTaskPoolCore<unknown, unknown>,
    ...args: Parameters<WorkerTaskPoolCore<unknown, unknown>["run"]>
  ) {
    scanning.resolve();
    await release.promise;
    run.mockRestore();
    return this.run(...args);
  });
  const read = descriptions();
  await scanning.promise;
  const closed = closeSkillsWatchers();
  const outcome = expect(read).rejects.toThrow("worker task pool closed");
  release.resolve();
  await outcome;
  await closed;
});

it("keeps each source environment while refreshing a reused worker's plans and prompt paths", async () => {
  const firstHome = temporary.make("skills-first-home-");
  const secondHome = temporary.make("skills-second-home-");
  const writeManaged = (home: string, text: string) => write(text, home, ".openclaw/skills/guide");
  const config = { plugins: { enabled: false }, skills: { load: { extraDirs: ["~/extra"] } } };
  const prepare = async (home: string, description: string) => {
    await writeManaged(home, description);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("OPENCLAW_HOME", path.join(home, "effective-home"));
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, ".openclaw"));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
    vi.stubEnv("OPENCLAW_BUNDLED_SKILLS_DIR", path.join(home, "bundled"));
    const planned = await plannedSource(workspace, { config });
    expect(planned.plan).toMatchObject({
      userHomeDir: home,
      stateDir: path.join(home, ".openclaw"),
      managedSkillsDir: path.join(home, ".openclaw", "skills"),
      bundledSkillsDir: path.join(home, "bundled"),
      roots: expect.arrayContaining([
        expect.objectContaining({ dir: path.join(home, "effective-home", "extra") }),
      ]),
    });
    const read = async () => (await planned.read()).entries.map(({ skill }) => skill.description);
    expect(await read()).toEqual([description]);
    return read;
  };
  const first = await prepare(firstHome, "First namespace");
  const second = await prepare(secondHome, "Second namespace");
  await write("Second workspace", secondHome);
  const workspaceSources = await prepareLocalSkillSources(request(secondHome));
  const snapshot = await projectSkillSnapshot({
    workspaceDir: workspace,
    eligible: workspaceSources.entries,
  });
  expect(snapshot.prompt).toContain("~/skills/guide/SKILL.md");
  expect(snapshot.prompt).not.toContain(secondHome);

  await writeManaged(firstHome, "First namespace updated");
  await completePassiveScan();
  expect(await first()).toEqual(["First namespace updated"]);
  expect(await second()).toEqual(["Second namespace"]);
});

it("keeps watch=false passive state fixed while explicit refresh remains immediate", async () => {
  expect(await descriptions(request(), false)).toEqual([]);
  await write("Explicit only");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(await descriptions(request(), false)).toEqual([]);
  await refreshSkillsDiscovery({ workspaceDir: workspace });
  expect(await descriptions(request(), false)).toEqual(["Explicit only"]);
});

it("refreshes companion authority after byte-identical skill directory replacement", async () => {
  const directory = path.join(workspace, "skills", "guide");
  await write("Unchanged instructions");
  await fs.writeFile(path.join(directory, "reference.md"), "Original companion");
  const { ready } = observeWatchAdmission();
  const original = await prepareLocalSkillSources(request());
  await ready;
  await completePassiveScan(50);
  const project = (sources: typeof original) =>
    projectSkillSnapshot({ workspaceDir: workspace, eligible: sources.entries });
  const bind = (snapshot: Awaited<ReturnType<typeof project>>) =>
    prepareInstalledSkillCatalog({ snapshot, workspaceDir: workspace });
  const snapshot = await project(original);
  const catalog = bind(snapshot);
  const version = getSkillsSnapshotVersion(workspace);
  await fs.rename(directory, path.join(temporary.make("retired-skill-"), "guide"));
  await write("Unchanged instructions");
  await fs.writeFile(path.join(directory, "reference.md"), "Replacement companion");
  await expect(readInstalledSkill(catalog, "guide", undefined, "reference.md")).rejects.toThrow();
  await completePassiveScan();
  expect(getSkillsSnapshotVersion(workspace)).toBeGreaterThan(version);
  const refreshed = await project(await prepareLocalSkillSources(request()));
  expect(refreshed.prompt).toBe(snapshot.prompt);
  await expect(
    readInstalledSkill(bind(refreshed), "guide", undefined, "reference.md"),
  ).resolves.toMatchObject({ content: "Replacement companion" });
});

it("rediscovers replaced workspaces and roots that disappear and return", async () => {
  await write("Original");
  expect(await descriptions(request(), false)).toEqual(["Original"]);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const { watch, ready } = observeWatchAdmission();
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    expect(await descriptions()).toEqual(["Original"]);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
  await ready;
  expect(watch).toHaveBeenCalledOnce();
  expect(watch.mock.calls[0]![0]).toBe(workspace);
  await fs.rename(workspace, path.join(temporary.make("skills-retired-"), "workspace"));
  for (const description of ["Replacement", undefined, "Recreated"]) {
    await (description
      ? write(description)
      : fs.rm(path.join(workspace, "skills"), { recursive: true }));
    await completePassiveScan();
    expect(await descriptions()).toEqual(description ? [description] : []);
  }
});

it.each([false, true])(
  "narrows Windows personal skill watches (initially missing=%s)",
  async (missing) => {
    const home = temporary.make("skills-personal-");
    const skills = path.join(home, ".agents", "skills");
    if (!missing) {
      await write("Personal", home, ".agents/skills/guide");
    }
    const input = request();
    input.sourcePlan.roots = [{ dir: skills, source: "openclaw-workspace", tier: "workspace" }];
    expect(await descriptions(input, false)).toEqual(missing ? [] : ["Personal"]);
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const { watch, ready } = observeWatchAdmission();
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      await descriptions(input);
      await ready;
      expect(watch.mock.calls.map(([directory, , recursive]) => [directory, recursive])).toEqual(
        missing
          ? [
              [skills, true],
              [path.dirname(skills), false],
              [home, false],
            ]
          : [[skills, true]],
      );
      if (missing) {
        await write("Created later", home, ".agents/skills/guide");
        watch.mock.calls.at(-1)![1]("rename", ".agents");
        await completePassiveScan();
        expect(await descriptions(input)).toEqual(["Created later"]);
        expect(watch.mock.calls.at(-1)?.[0]).toBe(skills);
      }
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  },
);

it("refreshes supporting resources without publishing an unchanged catalog", async () => {
  await write("Stable catalog");
  await descriptions();
  const version = getSkillsSnapshotVersion(workspace);
  const resources = getSkillsResourceVersion(workspace);
  await fs.writeFile(path.join(workspace, "skills", "guide", "helper.txt"), "changed");
  await completePassiveScan();
  await descriptions();
  expect(getSkillsSnapshotVersion(workspace)).toBe(version);
  expect(getSkillsResourceVersion(workspace)).toBeGreaterThan(resources);
});

it("keeps the resource revision when an equivalent registration follows a watched edit", async () => {
  await write("Original");
  expect(await descriptions()).toEqual(["Original"]);
  await write("Edited");
  await completePassiveScan();
  expect(await descriptions()).toEqual(["Edited"]);
  const revision = getSkillsResourceVersion(workspace);
  const executionWorkspaceDir = temporary.make("empty-execution-");
  await descriptions({ ...request(), executionWorkspaceDir });
  expect(getSkillsResourceVersion(workspace)).toBe(revision);
});

it("recopies sandbox skill files after a safety pass only when their bytes changed", async () => {
  const target = temporary.make("skills-sandbox-");
  const skill = path.join(workspace, "skills", "guide");
  const synced = path.join(target, "skills", "guide");
  await write("Guide");
  await fs.writeFile(path.join(skill, "helper.txt"), "before");
  vi.spyOn(directoryWatch, "watchDirectory").mockReturnValue({ close() {}, on() {} });
  const sync = () =>
    syncWorkspaceSkills({
      sourceWorkspaceDir: workspace,
      targetWorkspaceDir: target,
      config: { plugins: { enabled: false } },
      bundledSkillsDir: path.join(workspace, ".bundled"),
      managedSkillsDir: path.join(workspace, ".managed"),
    });
  await sync();
  const marker = path.join(synced, "marker.txt");
  await fs.writeFile(marker, "kept");

  await completePassiveScan();
  await sync();
  expect(await fs.readFile(marker, "utf8")).toBe("kept");

  await fs.writeFile(path.join(skill, "helper.txt"), "after!");
  await completePassiveScan();
  await sync();
  expect(await fs.readFile(path.join(synced, "helper.txt"), "utf8")).toBe("after!");
});

it("invalidates an evicted workspace before accepting its next snapshot", async () => {
  await write("Original");
  const input = request();
  expect(await descriptions(input)).toEqual(["Original"]);
  const version = getSkillsSnapshotVersion(workspace);
  await Promise.all(
    Array.from({ length: 128 }, (_, index) => {
      const sourcePlan = {
        ...input.sourcePlan,
        workspaceDir: path.join(workspace, String(index)),
        roots: [],
      };
      return prepareLocalSkillSources({ ...input, sourcePlan });
    }),
  );
  expect(getSkillsSnapshotVersion(workspace)).toBeGreaterThan(version);
  await write("Changed while evicted");
  expect(await descriptions(input)).toEqual(["Changed while evicted"]);
});

it("discovers new agent-plugin children before the safety rescan", async () => {
  const watches = vi
    .spyOn(directoryWatch, "watchDirectory")
    .mockReturnValue({ close() {}, on() {} });
  const pluginRoot = temporary.make("external-agent-plugin-");
  const skillRoot = path.join(pluginRoot, "skills");
  await write("First", skillRoot, "first");
  const input = request();
  const prepared = await prepareSkillSourcePlan(workspace, {
    config: { plugins: { enabled: false } },
    managedSkillsDir: path.join(workspace, "managed"),
    bundledSkillsDir: "",
    pluginSkillsDir: path.join(workspace, "plugin-links"),
  });
  const plan = {
    input: {
      ...prepared.input,
      pluginContributions: [
        {
          id: "fixture",
          origin: "workspace" as const,
          rootDir: pluginRoot,
          bundleFormat: "agent" as const,
          roots: ["skills"],
        },
      ],
    },
  };
  const names = async () =>
    (await prepareLocalSkillSources(input, { plan })).entries.map((entry) => entry.skill.name);
  expect(await names()).toContain("first");
  expect(await names()).not.toContain("second");
  await write("Second", skillRoot, "second");
  const child = path.join(skillRoot, "second");
  for (const [dir, notify, recursive] of watches.mock.calls) {
    if (dir === skillRoot || (recursive && child.startsWith(dir + path.sep))) {
      notify("rename", path.relative(dir, child));
    }
  }
  await completePassiveScan(50);
  expect(await names()).toContain("second");
});

it.each(["agent", "claude"] as const)(
  "rediscovers a restored skills folder in a linked %s bundle before the safety rescan",
  async (bundleFormat) => {
    const open = new Map<string, (event: string, filename?: string) => void>();
    const admissions: Promise<unknown>[] = [];
    vi.spyOn(directoryWatch, "watchDirectory").mockImplementation((dir, listener) => {
      const missing = fs.access(dir).then(
        () => false,
        () => true,
      );
      return {
        close: () => open.delete(dir),
        on(_event, onError) {
          admissions.push(
            missing.then((unavailable) =>
              unavailable ? onError(new Error(`ENOENT: ${dir}`), true) : open.set(dir, listener),
            ),
          );
        },
      };
    });
    const pluginRoot = temporary.make("external-plugin-");
    const skillRoot = path.join(pluginRoot, "skills");
    const parked = path.join(temporary.make("parked-skills-"), "skills");
    await write("First", skillRoot, "first");
    const prepared = await prepareSkillSourcePlan(workspace, {
      config: { plugins: { enabled: false } },
      managedSkillsDir: path.join(workspace, "managed"),
      bundledSkillsDir: "",
      pluginSkillsDir: path.join(workspace, "plugin-links"),
    });
    const plan = {
      input: {
        ...prepared.input,
        pluginContributions: [
          {
            id: "fixture",
            origin: "workspace" as const,
            rootDir: pluginRoot,
            bundleFormat,
            roots: ["skills"],
          },
        ],
      },
    };
    const names = async () => {
      const { entries } = await prepareLocalSkillSources(request(), { plan });
      for (const admission of admissions) {
        await admission;
      }
      admissions.length = 0;
      return entries.map((entry) => entry.skill.name);
    };
    const moveSkillRoot = async (from: string, to: string) => {
      await fs.rename(from, to);
      for (const [dir, notify] of open) {
        if (dir === skillRoot || skillRoot.startsWith(dir + path.sep)) {
          notify("rename", path.relative(dir, skillRoot));
        }
      }
      await completePassiveScan(50);
    };
    expect(await names()).toContain("first");
    await moveSkillRoot(skillRoot, parked);
    expect(await names()).not.toContain("first");
    expect([...open.keys()]).toContain(pluginRoot);
    await moveSkillRoot(parked, skillRoot);
    expect(await names()).toContain("first");
  },
);
