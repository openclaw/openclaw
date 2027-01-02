import { PassThrough, Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { renderNativeHookRelayUnavailableResponse } from "../agents/harness/native-hook-relay-client.js";
import { codexNativeHookRelayResponseCodec } from "../agents/harness/native-hook-relay-response-codec.js";
import {
  NATIVE_HOOK_RELAY_DISPOSITION_MARKER,
  NATIVE_HOOK_RELAY_TRANSPORT_FAILED_ERROR,
} from "../agents/harness/native-hook-relay-transport-error.js";
import type { NativeHookRelayProcessResponse } from "../agents/harness/native-hook-relay-types.js";
import type { CallGatewayOptions } from "../gateway/call.js";
import {
  runNativeHookRelayCliForTest,
  runNativeHookRelayCliFromArgvForTest,
} from "./native-hook-relay-cli.test-support.js";

const relayOptions = { provider: "codex", relayId: "relay-1", generation: "generation-1" };

function createWritableTextBuffer(): NodeJS.WritableStream & { text: () => string } {
  let text = "";
  const stream = new PassThrough().setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    text += chunk;
  });
  return Object.assign(stream, { text: () => text });
}

function relayFixture() {
  const stdout = createWritableTextBuffer();
  const stderr = createWritableTextBuffer();
  return {
    stdout,
    stderr,
    run: (
      options: Parameters<typeof runNativeHookRelayCliForTest>[0],
      deps: Parameters<typeof runNativeHookRelayCliForTest>[1],
    ) =>
      runNativeHookRelayCliForTest(
        { ...relayOptions, ...options },
        { stdin: Readable.from(["{}"]), stdout, stderr, ...deps },
      ),
  };
}

async function rejectMissingBridge(): Promise<never> {
  throw new Error("native hook relay bridge not found");
}

describe("native hook relay CLI", () => {
  it("parses the internal cold-path argument vector", async () => {
    const invokeBridge = vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 }));

    await expect(
      runNativeHookRelayCliFromArgvForTest(
        "node openclaw.mjs hooks relay --provider=codex --relay-id relay-1 --state-db /tmp/profile/state/openclaw.sqlite --generation generation-1 --event pre_tool_use --pre-tool-use-unavailable noop --timeout 1234".split(
          " ",
        ),
        { stdin: Readable.from(["{}"]), invokeBridge: invokeBridge as never },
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
    const rawPayload = {
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "pnpm test" },
    };
    const callGateway = vi.fn(async (_opts: unknown) => ({
      stdout: "out",
      stderr: "err",
      exitCode: 2,
    }));
    const { stdout, stderr, run } = relayFixture();

    const exitCode = await run(
      { event: "pre_tool_use", timeout: "1234" },
      {
        stdin: Readable.from([JSON.stringify(rawPayload)]),
        invokeBridge: rejectMissingBridge,
        callGateway: callGateway as never,
      },
    );

    expect({ exitCode, stdout: stdout.text(), stderr: stderr.text() }).toEqual({
      exitCode: 2,
      stdout: "out",
      stderr: "err",
    });
    expect(callGateway).toHaveBeenCalledWith({
      method: "nativeHook.invoke",
      params: {
        provider: "codex",
        relayId: "relay-1",
        generation: "generation-1",
        event: "pre_tool_use",
        rawPayload: { ...rawPayload, openclaw_inexact_number_paths: "[]" },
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

  it("forwards the exact digits of rounded PermissionRequest numbers", async () => {
    const callGateway = vi.fn(async (_opts: unknown) => ({ stdout: "", stderr: "", exitCode: 0 }));
    const { run } = relayFixture();

    await run(
      { event: "permission_request" },
      {
        stdin: Readable.from([
          '{"tool_name":"mcp__records__get","tool_input":{"ids":[1,9007199254740993],"exact":7}}',
        ]),
        invokeBridge: rejectMissingBridge,
        callGateway: callGateway as never,
      },
    );

    expect(callGateway.mock.calls[0]![0]).toMatchObject({
      params: {
        rawPayload: {
          openclaw_inexact_number_sources: JSON.stringify([[["ids", "1"], "9007199254740993"]]),
        },
      },
    });
  });

  it.each(["", "5000ms"])(
    "rejects invalid timeout %j before reading relay input",
    async (timeout) => {
      const invokeBridge = vi.fn();
      const callGateway = vi.fn();
      const { stdout, stderr, run } = relayFixture();
      expect(await run({ event: "pre_tool_use", timeout }, { invokeBridge, callGateway })).toBe(1);
      expect(stdout.text()).toBe("");
      expect(stderr.text()).toContain("invalid native hook timeout");
      if (timeout) {
        expect(stderr.text()).toContain('Received: "5000ms"');
      }
      expect(invokeBridge).not.toHaveBeenCalled();
      expect(callGateway).not.toHaveBeenCalled();
    },
  );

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
        stdin: Readable.from(["{}"]),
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
    const { stdout, stderr, run } = relayFixture();

    const exitCode = await run(
      { event: "pre_tool_use" },
      { invokeBridge: invokeBridge as never, callGateway: callGateway as never },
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
    const stdin = new PassThrough();
    stdin.write("{}");
    const { stdout, stderr, run } = relayFixture();

    const exitCode = await run(
      { event: "pre_tool_use", preToolUseUnavailable: "noop", timeout: "25" },
      { stdin, invokeBridge: invokeBridge as never, callGateway: callGateway as never },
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
      const { stdout, stderr, run } = relayFixture();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const pending = run(
        { ...relayOptions, event: "post_tool_use", timeout: "25" },
        {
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
    const { stdout, stderr, run } = relayFixture();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const pending = run(
      { event: "pre_tool_use", timeout: "25" },
      {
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
    const { stdout, run } = relayFixture();
    const callGateway = vi.fn();
    try {
      const exitCode = await run(
        { generation: undefined, event: "pre_tool_use", timeout: "25" },
        {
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
      const invokeBridge = vi.fn(route === "bridge" ? lateSuccess : rejectMissingBridge);
      const callGateway = vi.fn(lateSuccess);
      const { stdout, stderr, run } = relayFixture();
      try {
        await run(
          { generation: undefined, event: "pre_tool_use", timeout: "25" },
          { invokeBridge, callGateway: callGateway as never },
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
    using _ = vi.spyOn(performance, "now").mockImplementation(() => now);
    const invokeBridge = vi.fn(() => {
      now = 26;
      return Promise.reject(new Error("native hook relay bridge not found"));
    });
    const callGateway = vi.fn();
    const { stdout, stderr, run } = relayFixture();

    const exitCode = await run(
      { event: "pre_tool_use", timeout: "25" },
      { invokeBridge, callGateway },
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
  });

  it.each(["malformed", "oversized"])(
    "renders policy decisions for %s hook input",
    async (input) => {
      const stdin = () =>
        Readable.from([
          input === "malformed"
            ? "{"
            : JSON.stringify({ tool_input: { command: "\u0001".repeat(300 * 1024) } }),
        ]);
      const invokeBridge = vi.fn();
      const callGateway = vi.fn();
      for (const event of ["pre_tool_use", "permission_request"] as const) {
        const { stdout, stderr, run } = relayFixture();
        const exitCode = await run({ event }, { stdin: stdin(), invokeBridge, callGateway });
        expect(exitCode).toBe(0);
        expect(JSON.parse(stdout.text())).toEqual({
          hookSpecificOutput:
            event === "pre_tool_use"
              ? {
                  hookEventName: "PreToolUse",
                  permissionDecision: "deny",
                  permissionDecisionReason:
                    "Native hook input could not be read; shorten or split tool input and retry",
                }
              : {
                  hookEventName: "PermissionRequest",
                  decision: {
                    behavior: "deny",
                    message:
                      "Native hook input could not be read; shorten or split tool input and retry",
                  },
                },
        });
        expect(stderr.text()).toContain("failed to read native hook input");
      }
      for (const event of ["pre_tool_use", "post_tool_use"] as const) {
        const { stdout, stderr, run } = relayFixture();
        const exitCode = await run(
          { event, preToolUseUnavailable: "noop" },
          { stdin: stdin(), invokeBridge, callGateway },
        );
        expect({ exitCode, stdout: stdout.text() }).toEqual({ exitCode: 0, stdout: "" });
        expect(stderr.text()).toContain("failed to read native hook input");
      }
      expect(invokeBridge).not.toHaveBeenCalled();
      expect(callGateway).not.toHaveBeenCalled();
    },
  );

  it("attributes the fail-closed PreToolUse deny as an unreachable relay", () => {
    const response = renderNativeHookRelayUnavailableResponse({
      provider: "codex",
      event: "pre_tool_use",
      message: "Native hook relay unavailable",
      failureDisposition: "failed",
    });

    // A policy deny renders through the same codec with no disposition at all,
    // which is the only thing that tells the two cases apart downstream.
    expect(response.failureDisposition).toBe("failed");
    expect(
      codexNativeHookRelayResponseCodec.renderPreToolUseBlockResponse("repo policy blocks this"),
    ).not.toHaveProperty("failureDisposition");
  });

  it("marks a relay deadline deny as timed out rather than merely failed", async () => {
    const invokeBridge = vi.fn(
      async () =>
        await new Promise<never>((_resolve, reject) => {
          setTimeout(reject, 5_000).unref?.();
        }),
    );
    const callGateway = vi.fn(async () => {
      throw new Error("gateway closed");
    });
    const { stdout, stderr, run } = relayFixture();

    const exitCode = await run(
      { event: "pre_tool_use", timeout: "1" },
      { invokeBridge: invokeBridge as never, callGateway: callGateway as never },
    );

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.text())).toMatchObject({
      hookSpecificOutput: { permissionDecisionReason: "Native hook relay timed out" },
    });
    expect(stderr.text()).toContain("native hook relay timed out");
    expect(stderr.text()).toContain(`${NATIVE_HOOK_RELAY_DISPOSITION_MARKER} timed_out`);
  });

  it("blocks native tools when the relay transport is dead", async () => {
    const invokeBridge = vi.fn(async () => {
      throw new Error(NATIVE_HOOK_RELAY_TRANSPORT_FAILED_ERROR);
    });
    const callGateway = vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 }));
    const { stdout, stderr, run } = relayFixture();

    const exitCode = await run(
      { event: "pre_tool_use" },
      { invokeBridge: invokeBridge as never, callGateway: callGateway as never },
    );

    // Native PreToolUse interprets exit 2 plus stderr as blocking; exit 1 is only observational.
    expect(exitCode).toBe(2);
    expect(stdout.text()).toBe("");
    expect(stderr.text()).toContain("native hook relay transport failed");
    // No gateway retry: the relay itself declared the transport dead.
    expect(callGateway).not.toHaveBeenCalled();
  });

  it("blocks native tools when the gateway fallback reports a dead relay transport", async () => {
    const callGateway = vi.fn(async () => {
      throw new Error(NATIVE_HOOK_RELAY_TRANSPORT_FAILED_ERROR);
    });
    const { stdout, stderr, run } = relayFixture();

    const exitCode = await run(
      { event: "pre_tool_use" },
      { invokeBridge: rejectMissingBridge, callGateway: callGateway as never },
    );

    expect(exitCode).toBe(2);
    expect(stdout.text()).toBe("");
    expect(stderr.text()).toContain("native hook relay transport failed");
  });

  it("fails closed for PermissionRequest when the gateway relay is unavailable", async () => {
    const callGateway = vi.fn(async () => {
      throw new Error("gateway closed");
    });
    const { stdout, run } = relayFixture();

    const exitCode = await run(
      { event: "permission_request" },
      { invokeBridge: rejectMissingBridge, callGateway: callGateway as never },
    );

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.text())).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: "Native hook relay unavailable" },
      },
    });
  });
});

it("fails closed in dedicated mode without reading local state or using operator RPC", async () => {
  const invokeBridge = vi.fn();
  const callGateway = vi.fn();
  const { stdout, stderr } = relayFixture();
  await runNativeHookRelayCliFromArgvForTest(
    "node openclaw hooks relay --provider codex --relay-id remote-relay --generation generation --event pre_tool_use --remote-credential /missing-native-hook-credential.json".split(
      " ",
    ),
    { stdin: Readable.from(["{}"]), stdout, stderr, invokeBridge, callGateway },
  );
  expect(invokeBridge).not.toHaveBeenCalled();
  expect(callGateway).not.toHaveBeenCalled();
  expect(stdout.text()).toContain("deny");
});
