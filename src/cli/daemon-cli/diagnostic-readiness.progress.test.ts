import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { waitForGatewayDiagnosticReadiness } from "./diagnostic-readiness.js";
import type { GatewayRestartSnapshot } from "./restart-health.types.js";

const wait = vi.hoisted(() => vi.fn());
// mock-isolation: Hold readiness at its outside edge without inspecting live services.
vi.mock("./restart-health.js", () => ({ waitForGatewayHealthyRestart: wait }));
// mock-isolation: Classify a synthetic target without loading operator state or transport.
vi.mock("../../gateway/call.js", () => ({ isImplicitLocalGatewayTarget: async () => true }));
// mock-isolation: Supply synthetic auth facts without reading credentials.
vi.mock("../../gateway/probe-auth.js", () => ({
  resolveGatewayProbeAuthSafeWithSecretInputs: async () => ({ auth: {} }),
}));
// mock-isolation: The held read never invokes host service managers.
vi.mock("../../daemon/service.js", () => ({ resolveGatewayService: () => ({}) }));

const descriptors = new Map<NodeJS.WriteStream, PropertyDescriptor | undefined>();
function terminal(stream: NodeJS.WriteStream, value: boolean | undefined) {
  descriptors.set(stream, Object.getOwnPropertyDescriptor(stream, "isTTY"));
  Object.defineProperty(stream, "isTTY", { configurable: true, value });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubEnv("CI", "");
  vi.stubEnv("TERM", "dumb");
  vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
  wait.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const [stream, descriptor] of descriptors) {
    if (descriptor) {
      Object.defineProperty(stream, "isTTY", descriptor);
    } else {
      Reflect.deleteProperty(stream, "isTTY");
    }
  }
  descriptors.clear();
});

it.each([
  { name: "ordinary terminal", json: false, stdout: true, stderr: true, ci: "", visible: true },
  {
    name: "selected port",
    json: false,
    stdout: true,
    stderr: true,
    ci: "",
    visible: true,
    port: 20123,
  },
  {
    name: "shared deadline",
    json: false,
    stdout: true,
    stderr: true,
    ci: "",
    visible: true,
    remaining: 8000,
  },
  { name: "JSON", json: true, stdout: true, stderr: true, ci: "", visible: false },
  {
    name: "stdout without TTY flag",
    json: false,
    stdout: undefined,
    stderr: true,
    ci: "",
    visible: false,
  },
  { name: "piped stdout", json: false, stdout: false, stderr: true, ci: "", visible: false },
  { name: "piped stderr", json: false, stdout: true, stderr: false, ci: "", visible: false },
  { name: "CI", json: false, stdout: true, stderr: true, ci: "true", visible: false },
  {
    name: "unclassified reader",
    json: undefined,
    stdout: true,
    stderr: true,
    ci: "",
    visible: false,
  },
  {
    name: "already finished",
    json: false,
    stdout: true,
    stderr: true,
    ci: "",
    visible: false,
    fast: true,
  },
])("reports a slow readiness wait once: $name", async (sample) => {
  terminal(process.stdout, sample.stdout);
  terminal(process.stderr, sample.stderr);
  vi.stubEnv("CI", sample.ci);
  const writes = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const gate = createDeferred<GatewayRestartSnapshot>();
  const entered = createDeferred();
  wait.mockImplementationOnce(async () => {
    entered.resolve();
    return await gate.promise;
  });
  const snapshot: GatewayRestartSnapshot = {
    healthy: false,
    runtime: { status: "stopped", missingUnit: true },
    portUsage: { port: 19123, status: "free", listeners: [], hints: [] },
    staleGatewayPids: [],
    waitOutcome: "stopped-free",
  };
  const pending = waitForGatewayDiagnosticReadiness({
    config: { gateway: { port: 19123, auth: { mode: "none" } } },
    timeoutMs: 12_000,
    localPortOverride: sample.port,
    deadlineMs: sample.remaining === undefined ? undefined : performance.now() + sample.remaining,
    json: sample.json,
  });
  const notices = () =>
    writes.mock.calls.filter(([chunk]) => String(chunk).includes("Waiting for Gateway"));
  try {
    await entered.promise;
    expect(wait).toHaveBeenCalledWith(
      expect.objectContaining({ port: sample.port ?? 19123, timeoutMs: 12_000 }),
    );
    if (sample.fast) {
      gate.resolve(snapshot);
      await pending;
    }
    await vi.advanceTimersByTimeAsync(4_999);
    expect(notices()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(notices()).toHaveLength(sample.visible ? 1 : 0);
    if (sample.visible) {
      expect(String(notices()[0]?.[0])).toContain(`port ${sample.port ?? 19123}`);
      expect(String(notices()[0]?.[0])).toContain(
        `up to ${(sample.remaining ?? 12_000) / 1000}s total`,
      );
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(notices()).toHaveLength(sample.visible ? 1 : 0);
  } finally {
    gate.resolve(snapshot);
    await pending;
  }
  expect(vi.getTimerCount()).toBe(0);
});
