import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import type { Worker } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Message } from "../../llm/types.js";
import {
  readGlobalSingleton,
  resetGlobalSingletonLifecycleState,
} from "../../shared/global-singleton.js";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";

const poolKey = Symbol.for("openclaw.providerPromptHashPool");

async function releasePool() {
  await (readGlobalSingleton(poolKey) as { close: () => Promise<void> } | undefined)?.close();
  Reflect.deleteProperty(globalThis, poolKey);
}

beforeEach(async () => {
  await releasePool();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(async () => {
  await releasePool();
  await resetGlobalSingletonLifecycleState(Symbol.for("openclaw.gatewayResourceProfile"));
  vi.restoreAllMocks();
  vi.useRealTimers();
});

let turn = 0;

async function startsAcrossIdleGap(profile: "standard" | "lean") {
  vi.resetModules();
  const { initializeGatewayResourceProfile } =
    await import("../../infra/gateway-resource-profile.js");
  const { resolveRuntimeProcessEntrypointUrl } = await import("../../infra/runtime-process-url.js");
  const workerCpu = await import("../../infra/worker-cpu.js");
  initializeGatewayResourceProfile({ profile });
  const { preparePromptCacheHistory } = await import("./provider-prompt-state.js");
  const prepare = () =>
    preparePromptCacheHistory([
      freezeJsonSnapshot({ role: "user", content: `turn ${++turn}`, timestamp: turn }) as Message,
    ]);
  const created = vi.spyOn(workerCpu, "createCpuTrackedWorker");
  const entry = String(resolveRuntimeProcessEntrypointUrl("providerPromptState"));
  const started = () =>
    created.mock.calls.flatMap(([url], index) => {
      const result = created.mock.results[index];
      return String(url) === entry && result?.type === "return" ? [result.value as Worker] : [];
    });
  await prepare();
  expect(started()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  await prepare();
  return { started, prepare };
}

it("keeps the standard-profile prompt preparation worker across idle gaps until memory pressure", async () => {
  const { started, prepare } = await startsAcrossIdleGap("standard");
  expect(started()).toHaveLength(1);
  const exited = once(started()[0]!, "exit");
  channel("openclaw.memory.critical").publish(true);
  await exited;
  await prepare();
  expect(started()).toHaveLength(2);
});

it("retires the lean-profile prompt preparation worker after its idle timeout", async () => {
  const { started } = await startsAcrossIdleGap("lean");
  expect(started()).toHaveLength(2);
});
