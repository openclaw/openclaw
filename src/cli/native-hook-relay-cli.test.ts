import { PassThrough, Readable, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import type { NativeHookRelayProcessResponse } from "../agents/harness/native-hook-relay-types.js";
import type { CallGatewayOptions } from "../gateway/call.js";
import {
  runNativeHookRelayCliForTest,
  runNativeHookRelayCliFromArgvForTest,
} from "./native-hook-relay-cli.test-support.js";

const relayOptions = {
  provider: "codex",
  relayId: "relay-1",
  generation: "generation-1",
};

function createReadableTextStream(text: string): NodeJS.ReadableStream {
  return Readable.from([text]);
}

function createWritableTextBuffer(): NodeJS.WritableStream & { text: () => string } {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      callback();
    },
  });
  return Object.assign(stream, {
    text: () => Buffer.concat(chunks).toString("utf8"),
  });
}

async function rejectMissingBridge(): Promise<never> {
  throw new Error("native hook relay bridge not found");
}

describe("native hook relay CLI", () => {
  it("parses the internal cold-path argument vector", async () => {
    const invokeBridge = vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 }));

    await expect(
      runNativeHookRelayCliFromArgvForTest(
        [
          "node",
          "openclaw.mjs",
          "hooks",
          "relay",
          "--provider=codex",
          "--relay-id",
          "relay-1",
          "--state-db",
          "/tmp/profile/state/openclaw.sqlite",
          "--generation",
          "generation-1",
          "--event",
          "pre_tool_use",
          "--pre-tool-use-unavailable",
          "noop",
          "--timeout",
          "1234",
        ],
        {
          stdin: createReadableTextStream("{}"),
          invokeBridge: invokeBridge as never,
        },
      ),
    ).resolves.toBe(0);

    expect(invokeBridge).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "codex",
        relayId: "relay-1",
        stateDbPath: "/tmp/profile/state/openclaw.sqlite",
        generation: "generation-1",
        event: "pre_tool_use",
        timeoutMs: expect.any(Number),
      }),
    );
  });

  it("reads Codex hook JSON from stdin and forwards it to the gateway relay", async () => {
    const callGateway = vi.fn(async (_opts: unknown) => ({
      stdout: "out",
      stderr: "err",
      exitCode: 2,
    }));
    const stdout = createWritableTextBuffer();
    const stderr = createWritableTextBuffer();

    const exitCode = await runNativeHookRelayCliForTest(
      {
        ...relayOptions,
        event: "pre_tool_use",
        timeout: "1234",
      },
      {
        stdin: createReadableTextStream(
          JSON.stringify({
            hook_event_name: "PreToolUse",
            tool_name: "Bash",
            tool_input: { command: "pnpm test" },
          }),
        ),
        stdout,
        stderr,
        invokeBridge: rejectMissingBridge,
        callGateway: callGateway as never,
      },
    );

    expect(exitCode).toBe(2);
    expect(stdout.text()).toBe("out");
    expect(stderr.text()).toBe("err");
    expect(callGateway).toHaveBeenCalledWith({
      method: "nativeHook.invoke",
      params: {
        provider: "codex",
        relayId: "relay-1",
        generation: "generation-1",
        event: "pre_tool_use",
        rawPayload: {
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: "pnpm test" },
        },
      },
      timeoutMs: expect.any(Number),
      signal: expect.any(AbortSignal),
      scopes: ["operator.admin"],
    });
    const call = callGateway.mock.calls[0]?.[0] as { timeoutMs?: number } | undefined;
    expect(call).toBeDefined();
    expect(call?.timeoutMs).toBeGreaterThan(0);
    expect(call?.timeoutMs).toBeLessThanOrEqual(1234);
  });

  it.each([""])("rejects blank timeout %j before reading relay input", async (timeout) => {
    const invokeBridge = vi.fn();
    const callGateway = vi.fn();
    const stdout = createWritableTextBuffer();
    const stderr = createWritableTextBuffer();

    const exitCode = await runNativeHookRelayCliForTest(
      {
        provider: "codex",
        relayId: "relay-1",
        generation: "generation-1",
        event: "pre_tool_use",
        timeout,
      },
      {
        stdin: createReadableTextStream("{}"),
        stdout,
        stderr,
        invokeBridge: invokeBridge as never,
        callGateway: callGateway as never,
      },
    );

    expect(exitCode).toBe(1);
    expect(stdout.text()).toBe("");
    expect(stderr.text()).toContain("invalid native hook timeout");
    expect(invokeBridge).not.toHaveBeenCalled();
    expect(callGateway).not.toHaveBeenCalled();
  });

  it("rejects malformed timeouts before reading relay input", async () => {
    const invokeBridge = vi.fn();
    const callGateway = vi.fn();
    const stdout = createWritableTextBuffer();
    const stderr = createWritableTextBuffer();

    const exitCode = await runNativeHookRelayCliForTest(
      {
        ...relayOptions,
        event: "pre_tool_use",
        timeout: "5000ms",
      },
      {
        stdin: createReadableTextStream("{}"),
        stdout,
        stderr,
        invokeBridge: invokeBridge as never,
        callGateway: callGateway as never,
      },
    );

    expect(exitCode).toBe(1);
    expect(stdout.text()).toBe("");
    expect(stderr.text()).toContain("invalid native hook timeout");
    expect(stderr.text()).toContain('Received: "5000ms"');
    expect(invokeBridge).not.toHaveBeenCalled();
    expect(callGateway).not.toHaveBeenCalled();
  });

  it("renders unavailable output for legacy relay commands without a generation", async () => {
    const invokeBridge = vi.fn(async () => {
      throw new Error("generation must be non-empty string");
    });
    const callGateway = vi.fn(async () => {
      throw new Error("generation must be non-empty string");
    });
    const stdout = createWritableTextBuffer();
    const stderr = createWritableTextBuffer();

    const exitCode = await runNativeHookRelayCliForTest(
      { provider: "codex", relayId: "relay-1", event: "pre_tool_use" },
      {
        stdin: createReadableTextStream("{}"),
        stdout,
        stderr,
        invokeBridge: invokeBridge as never,
        callGateway: callGateway as never,
      },
    );

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.text())).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "Native hook relay unavailable",
      },
    });
    expect(stderr.text()).toContain("native hook relay unavailable");
    expect(stderr.text()).toContain("generation must be non-empty string");
    expect(callGateway).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "nativeHook.invoke",
        params: expect.objectContaining({ generation: undefined }),
      }),
    );
  });

  it("does not fall back to the gateway after a stale direct bridge error", async () => {
    const invokeBridge = vi.fn(async () => {
      throw new Error("native hook relay bridge stale registration");
    });
    const callGateway = vi.fn(async () => ({ stdout: "unexpected", stderr: "", exitCode: 0 }));
    const stdout = createWritableTextBuffer();
    const stderr = createWritableTextBuffer();

    const exitCode = await runNativeHookRelayCliForTest(
      {
        ...relayOptions,
        event: "pre_tool_use",
      },
      {
        stdin: createReadableTextStream("{}"),
        stdout,
        stderr,
        invokeBridge: invokeBridge as never,
        callGateway: callGateway as never,
      },
    );

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.text())).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "Native hook relay unavailable",
      },
    });
    expect(stderr.text()).toContain("native hook relay unavailable");
    expect(stderr.text()).toContain("native hook relay bridge stale registration");
    expect(callGateway).not.toHaveBeenCalled();
  });

  it("bounds valid hook input that never reaches EOF", async () => {
    const invokeBridge = vi.fn();
    const callGateway = vi.fn();
    const stdin = createHeldOpenTextStream("{}");
    const stdout = createWritableTextBuffer();
    const stderr = createWritableTextBuffer();

    const exitCode = await runNativeHookRelayCliForTest(
      {
        ...relayOptions,
        event: "pre_tool_use",
        preToolUseUnavailable: "noop",
        timeout: "25",
      },
      {
        stdin,
        stdout,
        stderr,
        invokeBridge: invokeBridge as never,
        callGateway: callGateway as never,
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout.text()).toBe("");
    expect(stderr.text()).toContain("native hook relay timed out");
    expect(stdin.destroyed).toBe(true);
    expect(invokeBridge).not.toHaveBeenCalled();
    expect(callGateway).not.toHaveBeenCalled();
  }, 1_000);

  it.each(["bridge", "gateway"] as const)(
    "cancels %s and joins settlement before returning timeout output",
    async (route) => {
      const entered = createDeferred<AbortSignal>();
      const response = createDeferred<NativeHookRelayProcessResponse>();
      const transport = (signal?: AbortSignal) => {
        if (!signal) {
          throw new Error("Relay transport requires its cancellation signal");
        }
        entered.resolve(signal);
        return response.promise;
      };
      const callGateway = vi.fn((options: CallGatewayOptions) => transport(options.signal));
      const stdout = createWritableTextBuffer();
      const stderr = createWritableTextBuffer();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const pending = runNativeHookRelayCliForTest(
        { ...relayOptions, event: "post_tool_use", timeout: "25" },
        {
          stdin: createReadableTextStream("{}"),
          stdout,
          stderr,
          invokeBridge:
            route === "bridge" ? (options) => transport(options.signal) : rejectMissingBridge,
          callGateway: callGateway as never,
        },
      );
      try {
        const signal = await awaitGateBeforeSettlement(
          entered.promise,
          pending,
          "Relay finished before transport admission",
        );
        await vi.advanceTimersByTimeAsync(24);
        expect(signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(signal.aborted).toBe(true);
        // Cancellation is not settlement: no terminal output until cleanup joins.
        expect(stderr.text()).toBe("");
        response.resolve({ stdout: "late-response", stderr: "", exitCode: 0 });
        expect(await pending).toBe(0);
        expect(stdout.text()).toBe("");
        expect(stderr.text()).toContain("native hook relay timed out");
        expect(callGateway).toHaveBeenCalledTimes(route === "gateway" ? 1 : 0);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        response.resolve({ stdout: "", stderr: "", exitCode: 0 });
        await pending;
        vi.useRealTimers();
      }
    },
  );

  it("counts the deadline from process start and refuses before Codex's hook timeout", async () => {
    const entered = createDeferred<AbortSignal>();
    const response = createDeferred<NativeHookRelayProcessResponse>();
    const stdout = createWritableTextBuffer();
    const stderr = createWritableTextBuffer();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const pending = runNativeHookRelayCliForTest(
      { ...relayOptions, event: "pre_tool_use", timeout: "25" },
      {
        stdin: createReadableTextStream("{}"),
        stdout,
        stderr,
        // Codex's timeout includes process startup, which used most of this budget.
        processAgeMs: 20,
        invokeBridge: ({ signal }) => {
          if (!signal) {
            throw new Error("Relay transport requires its cancellation signal");
          }
          entered.resolve(signal);
          return response.promise;
        },
      },
    );
    try {
      const signal = await awaitGateBeforeSettlement(
        entered.promise,
        pending,
        "Relay finished before transport admission",
      );
      await vi.advanceTimersByTimeAsync(4);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      response.resolve({ stdout: "late-allow", stderr: "", exitCode: 0 });
      expect(await pending).toBe(0);
      expect(JSON.parse(stdout.text()).hookSpecificOutput.permissionDecision).toBe("deny");
      expect(stderr.text()).toContain("native hook relay timed out");
    } finally {
      response.resolve({ stdout: "", stderr: "", exitCode: 0 });
      await pending;
      vi.useRealTimers();
    }
  });

  it.each([60_000])("keeps a timely response after wall-clock shift %s", async (shift) => {
    let wallNow = 0;
    const wallClock = vi.spyOn(Date, "now").mockImplementation(() => wallNow);
    const monotonicClock = vi.spyOn(performance, "now").mockReturnValue(0);
    const stdout = createWritableTextBuffer();
    const callGateway = vi.fn();
    try {
      const exitCode = await runNativeHookRelayCliForTest(
        { provider: "codex", relayId: "relay-1", event: "pre_tool_use", timeout: "25" },
        {
          stdin: createReadableTextStream("{}"),
          stdout,
          invokeBridge: async () => {
            wallNow += shift;
            return { stdout: "timely-response", stderr: "", exitCode: 0 };
          },
          callGateway: callGateway as never,
        },
      );
      expect(exitCode).toBe(0);
      expect(stdout.text()).toBe("timely-response");
      expect(callGateway).not.toHaveBeenCalled();
    } finally {
      wallClock.mockRestore();
      monotonicClock.mockRestore();
    }
  });

  it.each(["bridge", "gateway"])(
    "rejects late %s success before the timeout callback runs",
    async (route) => {
      let now = 0;
      const wallClock = vi.spyOn(Date, "now").mockImplementation(() => now);
      const monotonicClock = vi.spyOn(performance, "now").mockImplementation(() => now);
      const lateSuccess = () =>
        new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve) => {
          queueMicrotask(() => {
            now = 26;
            resolve({ stdout: "late-allow", stderr: "", exitCode: 0 });
          });
        });
      const invokeBridge = vi.fn(
        route === "bridge"
          ? lateSuccess
          : async () => {
              throw new Error("native hook relay bridge not found");
            },
      );
      const callGateway = vi.fn(lateSuccess);
      const stdout = createWritableTextBuffer();
      const stderr = createWritableTextBuffer();
      try {
        await runNativeHookRelayCliForTest(
          { provider: "codex", relayId: "relay-1", event: "pre_tool_use", timeout: "25" },
          {
            stdin: createReadableTextStream("{}"),
            stdout,
            stderr,
            invokeBridge,
            callGateway: callGateway as never,
          },
        );
        expect(stdout.text()).not.toContain("late-allow");
        expect(JSON.parse(stdout.text()).hookSpecificOutput.permissionDecision).toBe("deny");
        expect(stderr.text()).toContain("native hook relay timed out");
        expect(callGateway).toHaveBeenCalledTimes(route === "gateway" ? 1 : 0);
      } finally {
        wallClock.mockRestore();
        monotonicClock.mockRestore();
      }
    },
  );

  it("handles bridge rejection when the deadline expires during bridge startup", async () => {
    let now = 0;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    const invokeBridge = vi.fn(() => {
      now = 26;
      return Promise.reject(new Error("native hook relay bridge not found"));
    });
    const callGateway = vi.fn();
    const stdout = createWritableTextBuffer();
    const stderr = createWritableTextBuffer();

    try {
      const exitCode = await runNativeHookRelayCliForTest(
        {
          ...relayOptions,
          event: "pre_tool_use",
          timeout: "25",
        },
        {
          stdin: createReadableTextStream("{}"),
          stdout,
          stderr,
          invokeBridge: invokeBridge as never,
          callGateway: callGateway as never,
        },
      );

      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout.text())).toMatchObject({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "Native hook relay timed out",
        },
      });
      expect(stderr.text()).toContain("native hook relay timed out");
      expect(invokeBridge).toHaveBeenCalledOnce();
      expect(callGateway).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("returns no advisory output for oversized input without touching the gateway", async () => {
    const callGateway = vi.fn();
    const stderr = createWritableTextBuffer();
    const stdout = createWritableTextBuffer();

    const exitCode = await runNativeHookRelayCliForTest(
      { ...relayOptions, event: "post_tool_use" },
      {
        stdin: createReadableTextStream("x".repeat(1024 * 1024 + 1)),
        stderr,
        stdout,
        callGateway: callGateway as never,
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout.text()).toBe("");
    expect(stderr.text()).toContain("native hook input exceeds");
    expect(callGateway).not.toHaveBeenCalled();
  });

  it.each(["pre_tool_use", "permission_request"] as const)(
    "returns a native decision if the input stream cannot be read for %s",
    async (event) => {
      const stdout = createWritableTextBuffer();
      const stderr = createWritableTextBuffer();
      const callGateway = vi.fn();
      const stdin = new Readable({
        read() {
          this.destroy(new Error("input stream closed"));
        },
      });
      const code = await runNativeHookRelayCliForTest(
        { ...relayOptions, event },
        { stdin, stdout, stderr, callGateway },
      );
      expect(code).toBe(0);
      const expected =
        event === "pre_tool_use"
          ? { hookEventName: "PreToolUse", permissionDecision: "deny" }
          : { hookEventName: "PermissionRequest", decision: { behavior: "deny" } };
      expect(JSON.parse(stdout.text())).toMatchObject({ hookSpecificOutput: expected });
      expect(stderr.text()).toContain("failed to read native hook input");
      expect(callGateway).not.toHaveBeenCalled();
    },
  );

  it("fails closed for PermissionRequest when the gateway relay is unavailable", async () => {
    const callGateway = vi.fn(async () => {
      throw new Error("gateway closed");
    });
    const stdout = createWritableTextBuffer();
    const stderr = createWritableTextBuffer();

    const exitCode = await runNativeHookRelayCliForTest(
      {
        ...relayOptions,
        event: "permission_request",
      },
      {
        stdin: createReadableTextStream("{}"),
        stdout,
        stderr,
        invokeBridge: rejectMissingBridge,
        callGateway: callGateway as never,
      },
    );

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.text())).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "deny",
          message: "Native hook relay unavailable",
        },
      },
    });
  });
});

function createHeldOpenTextStream(text: string): PassThrough {
  const stream = new PassThrough();
  stream.write(text);
  return stream;
}

it("fails closed in dedicated mode without reading local state or using operator RPC", async () => {
  const invokeBridge = vi.fn();
  const callGateway = vi.fn();
  const stdout = createWritableTextBuffer();
  const stderr = createWritableTextBuffer();
  await runNativeHookRelayCliFromArgvForTest(
    [
      "node",
      "openclaw",
      "hooks",
      "relay",
      "--provider",
      "codex",
      "--relay-id",
      "remote-relay",
      "--generation",
      "generation",
      "--event",
      "pre_tool_use",
      "--remote-credential",
      "/missing-native-hook-credential.json",
    ],
    { stdin: createReadableTextStream("{}"), stdout, stderr, invokeBridge, callGateway },
  );
  expect(invokeBridge).not.toHaveBeenCalled();
  expect(callGateway).not.toHaveBeenCalled();
  expect(stdout.text()).toContain("deny");
});
