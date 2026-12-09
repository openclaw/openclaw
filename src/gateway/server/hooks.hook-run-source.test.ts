import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import type { HookAgentDispatchPayload as HookPayload } from "../hooks.js";

const runCronIsolatedAgentTurnMock = vi.fn();
const loadConfigMock = vi.fn<() => OpenClawConfig>();

// mock-isolation: Observe the isolated-turn admission a hook request hands to cron execution.
vi.mock("../../auto-reply/reply/session-event-handoff.js", () => ({
  captureSessionEventTargetForHost: vi.fn(async (agentId: string, sessionKey: string) => ({
    agentId,
    sessionKey,
    sessionId: "captured-session",
    generation: "captured-generation",
  })),
  enqueueSessionEventForHost: vi.fn(() => ({
    accepted: Promise.resolve({ ok: true }),
    settled: Promise.resolve({ status: "completed" }),
  })),
}));
// mock-isolation: Capture the isolated-run params instead of starting an agent run.
vi.mock("../../cron/isolated-agent.js", () => ({
  runCronIsolatedAgentTurn: runCronIsolatedAgentTurnMock,
}));
// mock-isolation: Serve a fixed runtime config instead of reading one from disk.
vi.mock("../../config/io.js", () => ({
  getRuntimeConfig: loadConfigMock,
}));

const { createGatewayHookDispatcher } = await import("./hooks.js");
const { buildHookRunSourceKey } = await import("../hooks.js");
let dispatch: ReturnType<typeof createGatewayHookDispatcher>["dispatchAgentHook"];

const payload = (idempotencyKey?: string): HookPayload => ({
  message: "Nightly build finished",
  name: "Webhook",
  effectiveAgentId: "main",
  wakeMode: "now",
  sessionKey: "hook:builds",
  sessionMode: "isolated",
  sourcePath: "/hooks/agent",
  deliver: false,
  channel: "last",
  delivery: { mode: "none" },
  ...(idempotencyKey ? { idempotencyKey } : {}),
});

async function admittedTurnFor(value: HookPayload, pluginId?: string) {
  const started = createDeferred<Record<string, unknown>>();
  runCronIsolatedAgentTurnMock.mockImplementationOnce(async (params: Record<string, unknown>) => {
    started.resolve(params);
    return { status: "ok", summary: "done", delivered: false, deliveryAttempted: false };
  });
  await expect(dispatch(value, pluginId)).resolves.toMatchObject({ ok: true });
  return await started.promise;
}

beforeEach(() => {
  resetGatewayWorkAdmission();
  vi.clearAllMocks();
  loadConfigMock.mockReturnValue({ agents: { entries: { main: {} } } });
  ({ dispatchAgentHook: dispatch } = createGatewayHookDispatcher({
    deps: {} as never,
    logHooks: { ...createSubsystemLogger("hook-run-source-test"), info: vi.fn(), warn: vi.fn() },
  }));
});

afterEach(resetGatewayWorkAdmission);

it("hands the dispatch's run source key to its isolated run", async () => {
  const keyed = await admittedTurnFor({ ...payload("req-201"), runSourceKey: "hook:v1:http:abc" });
  expect(keyed).toMatchObject({ trigger: "event", hookIdempotencyKey: "hook:v1:http:abc" });

  const unkeyed = await admittedTurnFor(payload("req-201"));
  expect(unkeyed).toMatchObject({ trigger: "event" });
  expect(unkeyed.hookIdempotencyKey).toBeUndefined();
});

it("derives a run source key from a replay key without exposing it", () => {
  const replayKey = `${"a".repeat(64)}:${"b".repeat(64)}:${"c".repeat(64)}`;
  const http = buildHookRunSourceKey("http", replayKey);
  expect(http).toMatch(/^hook:v1:http:[a-f0-9]{64}$/);
  expect(http).not.toContain("a".repeat(64));
  expect(buildHookRunSourceKey("http", replayKey)).toBe(http);
  expect(buildHookRunSourceKey("http", `${replayKey}x`)).not.toBe(http);
  expect(buildHookRunSourceKey("plugin", replayKey)).toMatch(/^hook:v1:plugin:[a-f0-9]{64}$/);
  expect(buildHookRunSourceKey("http", undefined)).toBeUndefined();
});
