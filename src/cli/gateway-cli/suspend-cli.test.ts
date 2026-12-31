import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { unstubEnvsAndRestoreMocks } from "../../test-utils/mock-cleanup.js";
import { createNonExitingRuntimeEnv } from "../../test-utils/plugin-runtime-env.js";
import { runGatewayResume, runGatewaySuspend } from "./suspend-cli.js";

vi.mock("node:timers/promises", { spy: true });

const readyResult = {
  status: "ready" as const,
  suspensionId: "suspension-1",
  expiresAtMs: Date.parse("2026-08-11T12:00:00.000Z"),
};

const busyResult = {
  status: "busy" as const,
  reason: "active-work" as const,
  retryAfterMs: 200,
  activeCount: 1,
  blockers: [{ message: "1 active request" }],
};

const callGateway = vi.fn<Parameters<typeof runGatewaySuspend>[1]["callGateway"]>();
let runtime: ReturnType<typeof createNonExitingRuntimeEnv>;
beforeEach(() => {
  vi.resetAllMocks();
  callGateway.mockResolvedValue(readyResult);
  runtime = createNonExitingRuntimeEnv();
});
afterEach(unstubEnvsAndRestoreMocks);
const suspend = (options: Partial<Parameters<typeof runGatewaySuspend>[0]>) =>
  runGatewaySuspend({ rpcOpts: {}, ...options }, { callGateway, runtime });

function mockClock(advance = (delayMs: number) => delayMs) {
  let now = 1_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.mocked(sleep).mockImplementation(async (delayMs = 0) => {
    now += advance(delayMs);
  });
}

it("prints a ready lease without exposing remote credentials in the resume hint", async () => {
  vi.stubEnv("OPENCLAW_PROFILE", "work");
  vi.stubEnv("OPENCLAW_CONTAINER_HINT", "demo");
  const rpcOpts = { url: "wss://u:p@r.test?t=s", token: "secret", localPortOverride: 18999 };

  await suspend({ rpcOpts, waitSeconds: 0 });

  const requestId = expect.stringMatching(/^cli-[0-9a-f]{8}$/u);
  expect(callGateway.mock.calls[0]?.[2]).toEqual({ requestId });
  expect(runtime.log).toHaveBeenCalledWith(
    "To resume this remote Gateway, run openclaw --container demo gateway resume suspension-1 with the same --url and authentication options used for suspend.",
  );
});

it("rejects whitespace-only wait before acquiring a lease", async () => {
  await expect(suspend({ waitSeconds: " \t\n" })).rejects.toThrow(
    "--wait must be a non-negative number of seconds",
  );
  expect(callGateway).not.toHaveBeenCalled();
});

it.each([
  [undefined, "Retry later or use --wait <seconds>."],
  ["0.2", "Timed out waiting for the Gateway to become idle."],
] as const)("reports busy wait=%s without another prepare", async (waitSeconds, hint) => {
  if (waitSeconds !== undefined) {
    mockClock(() => 10_000);
  }
  callGateway.mockResolvedValue(busyResult);
  await expect(suspend({ requestId: "host-operation", waitSeconds })).rejects.toThrow(hint);
  expect(callGateway).toHaveBeenCalledOnce();
});

it("polls with one stable request id until the Gateway is ready", async () => {
  callGateway.mockResolvedValueOnce(busyResult).mockResolvedValueOnce(readyResult);
  mockClock();

  await suspend({ requestId: "host-operation", waitSeconds: "2" });

  expect(callGateway.mock.calls.map((call) => call[2])).toEqual([
    { requestId: "host-operation" },
    { requestId: "host-operation" },
  ]);
});

it.each(["before", "sleep", "busy", "ready", "busy-output"])("settles %s waits", async (phase) => {
  const scope = new AsyncWorkScope();
  if (phase === "before") {
    scope.beginClose();
  }
  callGateway.mockImplementation(async () => {
    if (phase === "busy" || phase === "ready") {
      scope.beginClose();
    }
    return phase === "ready" ? readyResult : busyResult;
  });
  vi.mocked(sleep).mockImplementation(async (_delay, _value, options) => {
    scope.beginClose();
    options?.signal?.throwIfAborted();
  });
  await scope.run(() => suspend({ waitSeconds: phase === "busy-output" ? 0 : 30, json: true }));
  expect(callGateway).toHaveBeenCalledTimes(phase === "before" ? 0 : 1);
  const result = phase === "ready" ? readyResult : phase === "busy-output" ? busyResult : undefined;
  expect(vi.mocked(runtime.writeJson).mock.calls).toEqual(
    result ? [[{ ...result, requestId: expect.stringMatching(/^cli-/) }]] : [],
  );
  expect(vi.mocked(runtime.exit).mock.calls).toEqual(phase === "busy-output" ? [[1]] : []);
  expect([runtime.log, runtime.error].every((fn) => !vi.mocked(fn).mock.calls.length)).toBe(true);
});

const expectMalformed = async (opts: Parameters<typeof suspend>[0], counts: number[]) => {
  await expect(suspend(opts)).rejects.toMatchObject({
    name: "ExpectedCliError",
    message:
      "The Gateway reply didn’t confirm whether it suspended. If you set --request-id, retry with the same ID. Otherwise, contact the Gateway admin.",
  });
  const mocks = [callGateway, sleep, runtime.log, runtime.writeJson, runtime.exit];
  expect(mocks.map((fn) => vi.mocked(fn).mock.calls.length)).toEqual(counts);
};
const bad: unknown[] = [
  null,
  undefined,
  [],
  {},
  { status: "unknown" },
  { status: "ready" },
  { status: "draining" },
];
const badRows = [
  ...bad,
  { ...readyResult, expiresAtMs: 1e20 },
  { ...readyResult, suspensionId: "   " },
  { ...readyResult, suspensionId: "x".repeat(129) },
  { ...busyResult, reason: "  " },
  { ...busyResult, activeCount: -1 },
  { ...busyResult, blockers: [null] },
  { ...busyResult, retryAfterMs: "bad" },
  { ...busyResult, retryAfterMs: 50.5 },
  { status: "busy", reason: "active-work", retryAfterMs: 200, activeCount: 1 },
].flatMap((r) => [false, true].map((json) => ({ json, r })));
it.each(badRows)("rejects malformed suspend replies (%j)", async ({ json, r }) => {
  callGateway.mockResolvedValue(r);
  await expectMalformed({ json, waitSeconds: "2" }, [1, 0, 0, 0, 0]);
});
it("rejects a malformed reply after an initial busy poll", async () => {
  callGateway.mockResolvedValueOnce(busyResult).mockResolvedValueOnce({ status: "ready" });
  mockClock();
  await expectMalformed({ json: true, waitSeconds: "2" }, [2, 1, 0, 0, 0]);
});
it("keeps draining errors for valid draining receipts and settles interrupted malformed non-ready replies quietly", async () => {
  callGateway.mockResolvedValueOnce({ ...readyResult, status: "draining", extra: 1 });
  await expect(suspend({})).rejects.toThrow("Gateway suspension unexpectedly entered drain mode");
  const scope = new AsyncWorkScope();
  callGateway.mockImplementationOnce(async () => {
    scope.beginClose();
    return { status: "busy" };
  });
  await scope.run(() => suspend({ json: true, waitSeconds: 30 }));
  expect(
    [runtime.log, runtime.error, runtime.writeJson, runtime.exit].every(
      (f) => !vi.mocked(f).mock.calls.length,
    ),
  ).toBe(true);
});
const futureBlocker = { kind: "future-work", count: 1, message: "1 active request" };
const extraReady = { ...readyResult, suspensionId: "😀".repeat(128), extra: 1 };
const extraBusy = { ...busyResult, reason: "other", blockers: [futureBlocker], extra: 1 };
it.each([extraReady, extraBusy])("preserves extra fields on suspend (%j)", async (reply) => {
  callGateway.mockResolvedValue(reply);
  await suspend({ requestId: "op", json: true });
  expect(runtime.writeJson).toHaveBeenCalledExactlyOnceWith({ ...reply, requestId: "op" });
  expect(vi.mocked(runtime.exit).mock.calls).toEqual(reply.status === "busy" ? [[1]] : []);
});

const resume = (json?: boolean) =>
  runGatewayResume({ rpcOpts: {}, suspensionId: "suspension-1", json }, { callGateway, runtime });

it.each([
  [false, null],
  [true, {}],
  [false, { resumed: "false" }],
] as const)("rejects malformed resume replies (json=%s, reply=%j)", async (json, reply) => {
  callGateway.mockResolvedValue(reply);
  await expect(resume(json)).rejects.toMatchObject({
    name: "ExpectedCliError",
    message:
      "The Gateway reply didn’t confirm whether it resumed. Try again, or contact the Gateway admin if the problem persists.",
  });
  expect(runtime.log).not.toHaveBeenCalled();
  expect(runtime.writeJson).not.toHaveBeenCalled();
});

it("writes a confirmed resume reply when cancelled in flight", async () => {
  const scope = new AsyncWorkScope();
  callGateway.mockImplementation(async () => {
    scope.beginClose();
    return { resumed: true };
  });
  await scope.run(() => resume(true));
  expect(runtime.writeJson).toHaveBeenCalledExactlyOnceWith({ resumed: true });
});

it.each([
  [true, "Gateway resumed."],
  [
    false,
    "No matching suspension was held (lease already expired or resumed); gateway is running.",
  ],
] as const)("prints the resumed=%s outcome", async (resumed, message) => {
  callGateway.mockResolvedValue({ resumed });

  await runGatewayResume({ rpcOpts: {}, suspensionId: "suspension-1" }, { callGateway, runtime });

  expect(runtime.log).toHaveBeenCalledExactlyOnceWith(message);
});
