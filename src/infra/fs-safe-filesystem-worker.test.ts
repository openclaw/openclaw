import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import type { Worker } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resetGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import { resolveFilesystemPathPair } from "./fs-safe-filesystem-worker.js";
import { initializeGatewayResourceProfile } from "./gateway-resource-profile.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import * as workerCpu from "./worker-cpu.js";

const runtime = Symbol.for("openclaw.workspaceFilesystem");
const profileOwner = Symbol.for("openclaw.gatewayResourceProfile");
const temporary = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await resetGlobalSingletonLifecycleState(runtime);
    await resetGlobalSingletonLifecycleState(profileOwner);
    vi.restoreAllMocks();
    vi.useRealTimers();
    cleanup();
  }),
);

beforeEach(async () => {
  await resetGlobalSingletonLifecycleState(runtime);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

async function startsAcrossIdleGap(profile: "standard" | "lean") {
  initializeGatewayResourceProfile({ profile });
  const created = vi.spyOn(workerCpu, "createCpuTrackedWorker");
  const entry = String(resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.fsSafeCopy));
  const started = () =>
    created.mock.calls.flatMap(([url], index) => {
      const result = created.mock.results[index];
      return String(url) === entry && result?.type === "return" ? [result.value as Worker] : [];
    });
  const dir = temporary.make("fs-safe-worker-");
  const resolvePair = () =>
    Promise.all([resolveFilesystemPathPair([dir, dir]), resolveFilesystemPathPair([dir, dir])]);
  await resolvePair();
  expect(started()).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  await resolvePair();
  return { started, resolvePair };
}

it("keeps both standard-profile filesystem workers across idle gaps until memory pressure", async () => {
  const { started, resolvePair } = await startsAcrossIdleGap("standard");
  expect(started()).toHaveLength(2);
  const exited = started().map((worker) => once(worker, "exit"));
  channel("openclaw.memory.critical").publish(true);
  await Promise.all(exited);
  await resolvePair();
  expect(started()).toHaveLength(4);
});

it("retires lean-profile filesystem workers after their idle timeout", async () => {
  const { started } = await startsAcrossIdleGap("lean");
  expect(started()).toHaveLength(4);
});
