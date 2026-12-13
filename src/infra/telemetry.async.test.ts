import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import * as pluginRuntime from "../plugins/runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import * as workerContext from "../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import type { SqliteWorkerCommand } from "./sqlite-worker-contract.js";
import type { TelemetryWorkerOperations } from "./telemetry-store.worker.js";
import type { TelemetryState } from "./telemetry-worker-contract.js";
import {
  buildTelemetryPayload,
  checkTelemetryUpdate,
  resolveTelemetryStatus,
} from "./telemetry.js";

const { execute, contexts } = vi.hoisted(() => ({
  execute: vi.fn<(command: SqliteWorkerCommand<TelemetryWorkerOperations>) => Promise<unknown>>(),
  contexts: [] as OpenClawStateWorkerContext[],
}));

vi.mock("../state/openclaw-state-worker-store.js", () => ({
  runOpenClawStateWorkerOperation: (
    context: OpenClawStateWorkerContext,
    operation: (scope: { execute: typeof execute }) => Promise<unknown>,
  ) => {
    contexts.push(context);
    return operation({ execute });
  },
}));

let sequence = 0;
let testState: Awaited<ReturnType<typeof createOpenClawTestState>>;
let fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>;
let config: OpenClawConfig;
function check(readConfig: () => OpenClawConfig = () => config, nowMs?: number) {
  vi.spyOn(Date, "now").mockReturnValue(nowMs ?? Date.now());
  return checkTelemetryUpdate(readConfig);
}
function pauseOperation<T>(type: SqliteWorkerCommand<TelemetryWorkerOperations>["type"]) {
  const result = createDeferredCore<T>();
  const requested = createDeferredCore();
  const previous = execute.getMockImplementation()!;
  execute.mockImplementation((command) => {
    if (command.type !== type) {
      return previous(command);
    }
    requested.resolve();
    return result.promise;
  });
  return { ...result, requested: requested.promise };
}
beforeEach(async () => {
  vi.spyOn(pluginRuntime, "getActivePluginRegistry").mockReturnValue(createEmptyPluginRegistry());
  config = { telemetry: { enabled: true } };
  testState = await createOpenClawTestState({ layout: "state-only", prefix: "telemetry-async-" });
  contexts.length = 0;
  fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ version: "2026.8.24" }));
  vi.spyOn(globalThis, "fetch").mockImplementation(fetchImpl);
  execute.mockReset().mockImplementation(async (command) => {
    switch (command.type) {
      case "telemetry.readState":
        return {};
      case "telemetry.countRecentSessions":
        return 3;
      case "telemetry.claimInstallationCount":
        return "1;20688;31";
      case "telemetry.persistSuccess":
        return command.input.state;
      default:
        throw new Error("Unexpected telemetry worker operation");
    }
  });
  vi.stubEnv("OPENCLAW_TELEMETRY_ENDPOINT", `https://telemetry.example.invalid/${sequence++}`);
  vi.stubEnv("CI", undefined);
  vi.stubEnv("OPENCLAW_NO_AUTO_UPDATE", "");
  vi.stubEnv("OPENCLAW_NIX_MODE", "");
  vi.stubEnv("DO_NOT_TRACK", "");
  vi.stubEnv("VITEST", undefined);
  vi.stubEnv("NODE_ENV", undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await testState.cleanup();
});

it("keeps reads and accepted updates when storage admission is closed", async () => {
  vi.spyOn(workerContext, "captureOpenClawStateWorkerContext").mockImplementation(() => {
    throw new Error("Storage admission is closed");
  });
  const payload = await buildTelemetryPayload(config, { surface: "gateway" });
  expect(payload.features.sessionsLast24h).toBe(0);
  expect(await resolveTelemetryStatus(config)).toMatchObject({ enabled: true, reason: "enabled" });
  expect(await check(() => config, 100)).toEqual({ version: "2026.8.24" });
  expect(await check(() => config, 200)).toEqual({ version: "2026.8.24" });
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(execute).not.toHaveBeenCalled();
});

it("keeps the captured endpoint and storage destination across awaits", async () => {
  const read = pauseOperation<TelemetryState>("telemetry.readState");
  const endpoint = process.env.OPENCLAW_TELEMETRY_ENDPOINT;
  const checking = check();
  const context = contexts[0];
  vi.stubEnv("OPENCLAW_STATE_DIR", testState.path("other-state"));
  vi.stubEnv("OPENCLAW_TELEMETRY_ENDPOINT", "https://telemetry.example.invalid/changed");
  read.resolve({});
  await checking;
  expect(context).toBeDefined();
  expect(contexts.every((candidate) => candidate === context)).toBe(true);
  expect(fetchImpl).toHaveBeenCalledWith(endpoint, expect.objectContaining({ method: "POST" }));
});

it.each(["do-not-track", "opt-out", "update-disabled", "CI"] as const)(
  "revokes %s while the installation-count claim is awaiting storage",
  async (change) => {
    const claim = pauseOperation<string | null>("telemetry.claimInstallationCount");
    config = {};
    fetchImpl.mockImplementation(async () =>
      Response.json(
        { version: "2026.8.24" },
        {
          headers: { "OpenClaw-Installation-Count": "1;20688" },
        },
      ),
    );
    if (change === "CI") {
      vi.stubEnv("OPENCLAW_TELEMETRY_ENDPOINT", "https://telemetry.openclaw.ai/api/latest-version");
    }
    const checking = check();
    try {
      await claim.requested;
      if (change === "do-not-track") {
        vi.stubEnv("DO_NOT_TRACK", "true");
      }
      if (change === "opt-out") {
        config = { telemetry: { enabled: false } };
      }
      if (change === "update-disabled") {
        config = { update: { checkOnStart: false } };
      }
      if (change === "CI") {
        vi.stubEnv("CI", "1");
        vi.stubEnv(
          "OPENCLAW_TELEMETRY_ENDPOINT",
          "https://telemetry.example.invalid/changed-after-capture",
        );
      }
    } finally {
      claim.resolve("1;20688;31");
      await checking;
    }
    // The valid update answer is retained; revocation suppresses only the later count POST.
    expect(await checking).toEqual({ version: "2026.8.24" });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(
      new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).has("OpenClaw-Installation-Count"),
    ).toBe(false);
  },
);

it.each(["do-not-track", "opt-out", "update-disabled"] as const)(
  "honors %s when the canonical snapshot changes during the feature count",
  async (change) => {
    const count = pauseOperation<number>("telemetry.countRecentSessions");
    setRuntimeConfigSnapshot(config);
    const checking = check(getRuntimeConfig);
    try {
      await count.requested;
      setRuntimeConfigSnapshot({
        telemetry: { enabled: change !== "opt-out" },
        update: { checkOnStart: change !== "update-disabled" },
      });
      if (change === "do-not-track") {
        vi.stubEnv("DO_NOT_TRACK", "1");
      }
    } finally {
      count.resolve(3);
      await checking;
    }
    if (change === "update-disabled") {
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(await checking).toBeNull();
    } else {
      const get = expect.objectContaining({ method: "GET" });
      expect(fetchImpl).toHaveBeenCalledWith(expect.any(String), get);
      const request = fetchImpl.mock.calls[0]?.[1];
      expect(request).not.toHaveProperty("body");
      expect(request).not.toHaveProperty("headers.Content-Type");
    }
  },
);

it("aborts the stalled request without canceling another caller or backing off", async () => {
  const closing = new AbortController();
  const entered = createDeferredCore();
  fetchImpl.mockImplementationOnce(async (_input, init) => {
    const signal = init?.signal;
    entered.resolve();
    return await new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener(
        "abort",
        () => reject(new DOMException("The operation was aborted.", "AbortError")),
        { once: true },
      );
    });
  });
  const stalled = checkTelemetryUpdate(() => config, closing.signal);
  await entered.promise;
  const independent = checkTelemetryUpdate(() => config);
  closing.abort();
  await expect(stalled).resolves.toBeNull();
  await expect(independent).resolves.toEqual({ version: "2026.8.24" });
  await expect(checkTelemetryUpdate(() => config)).resolves.toEqual({ version: "2026.8.24" });
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});

it("joins an accepted write and skips the count request when shutdown begins", async () => {
  const closing = new AbortController();
  const persist = pauseOperation<TelemetryState>("telemetry.persistSuccess");
  fetchImpl.mockResolvedValueOnce(
    Response.json(
      { version: "2026.8.24" },
      { headers: { "OpenClaw-Installation-Count": "1;20688" } },
    ),
  );
  let settled = false;
  const checking = checkTelemetryUpdate(() => config, closing.signal).finally(() => {
    settled = true;
  });
  await persist.requested;
  try {
    closing.abort();
    await Promise.resolve();
    expect(settled).toBe(false);
  } finally {
    persist.resolve({ latestVersion: "2026.8.24" });
  }
  await expect(checking).resolves.toEqual({ version: "2026.8.24" });
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(
    execute.mock.calls.some(([command]) => command.type === "telemetry.claimInstallationCount"),
  ).toBe(false);
});
