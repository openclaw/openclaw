import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
const callGatewayFromCliMock = vi.hoisted(() => vi.fn());
const findCallInStoreMock = vi.hoisted(() => vi.fn());
const loadActiveCallsFromStoreMock = vi.hoisted(() => vi.fn());
const tailscaleMocks = vi.hoisted(() => ({
  cleanup: vi.fn(),
  getSelfInfo: vi.fn(),
  setup: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/gateway-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/gateway-runtime")>()),
  callGatewayFromCli: callGatewayFromCliMock,
}));
vi.mock("./manager/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./manager/store.js")>()),
  findCallInStore: findCallInStoreMock,
  loadActiveCallsFromStore: loadActiveCallsFromStoreMock,
}));
vi.mock("./webhook/tailscale.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./webhook/tailscale.js")>()),
  cleanupTailscaleExposureRoute: tailscaleMocks.cleanup,
  getTailscaleSelfInfo: tailscaleMocks.getSelfInfo,
  setupTailscaleExposureRoutes: tailscaleMocks.setup,
}));

import { registerVoiceCallCli } from "./cli.js";
import { createVoiceCallBaseConfig } from "./test-fixtures.js";

function captureStdout(onOutput?: (output: string) => void) {
  let output = "";
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    output += String(chunk);
    onOutput?.(output);
    return true;
  }) as typeof process.stdout.write);
  return () => output;
}

function runCli(program: Command, args: string[]) {
  return program.parseAsync(["voicecall", ...args], { from: "user" });
}

function commandArgs(command: string, options: Record<string, string>) {
  return [command, ...Object.entries(options).flatMap(([key, value]) => [`--${key}`, value])];
}

async function captureCli(program: Command, args: string[]) {
  const capture = captureStdout();
  await runCli(program, args);
  return JSON.parse(capture());
}

const continueArgs = ["continue", "--call-id", "call-1", "--message", "hello"];

function gatewayTransportError(
  code?: number,
  url = "ws://127.0.0.1:18789",
  message = "gateway transport failed",
): Error {
  return Object.assign(new Error(message), {
    name: "GatewayTransportError",
    kind: "closed",
    connectionDetails: { url },
    ...(code === undefined ? {} : { code }),
  });
}

function gatewayRequestError(message: string, credentials = false): Error {
  return Object.assign(
    new Error(message),
    credentials
      ? { name: "GatewayCredentialsRequiredError" }
      : { name: "GatewayClientRequestError", gatewayCode: "UNAVAILABLE", retryable: false },
  );
}

describe("voice-call CLI status fallback", () => {
  afterEach(() => {
    callGatewayFromCliMock.mockReset();
    findCallInStoreMock.mockReset();
    loadActiveCallsFromStoreMock.mockReset();
    tailscaleMocks.cleanup.mockReset();
    tailscaleMocks.getSelfInfo.mockReset();
    tailscaleMocks.setup.mockReset();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function withBriefPath<T>(run: (file: string) => Promise<T>) {
    return withTempDir("voice-brief-", (dir) => run(path.join(dir, "brief.json")));
  }

  function buildProgram(
    config: Record<string, unknown> = {},
    ensureRuntime = async () => ({ manager: {} }) as never,
    options: Partial<Parameters<typeof registerVoiceCallCli>[0]> = {},
  ): Command {
    const program = new Command();
    registerVoiceCallCli({
      program,
      config: config as never,
      coreConfig: {},
      ensureRuntime,
      ...options,
    });
    return program;
  }

  const run = (args: string[], config: Record<string, unknown> = {}) =>
    runCli(buildProgram(config), args);
  const capture = (args: string[], config: Record<string, unknown> = {}) =>
    captureCli(buildProgram(config), args);
  const briefArgs = (file: string, subcommand = "start") =>
    commandArgs(subcommand, { to: "+15550001111", "brief-file": file });
  it("reports an ambiguous phone-call owner during setup without starting telephony", async () => {
    const ensureRuntime = vi.fn();
    const program = buildProgram(createVoiceCallBaseConfig(), ensureRuntime, {
      coreConfig: {
        agents: { ownership: "explicit", entries: { operator: {}, support: {} } },
      },
    });
    const output = await captureCli(program, ["setup", "--json"]);
    expect(output).toMatchObject({
      ok: false,
      checks: expect.arrayContaining([
        {
          id: "agent-owner",
          ok: false,
          message: expect.stringContaining(
            "Set plugins.entries.voice-call.config.agentId to a configured agent ID.",
          ),
        },
      ]),
    });
    expect(ensureRuntime).not.toHaveBeenCalled();
  });

  it.each([
    ["persisted", undefined],
    ["persisted", 1006],
    ["missing", undefined],
    ["active", undefined],
  ] as const)("reads %s status after gateway close %s without telephony", async (kind, code) => {
    const persisted = { callId: "call-1", state: "completed" };
    const active = { callId: "call-1", state: "ringing" };
    callGatewayFromCliMock.mockRejectedValue(gatewayTransportError(code));
    findCallInStoreMock.mockResolvedValue(kind === "persisted" ? persisted : undefined);
    if (kind === "active") {
      loadActiveCallsFromStoreMock.mockResolvedValue({
        activeCalls: new Map([["call-1", active]]),
      });
    }
    const ensureRuntime = vi.fn(async () => {
      throw new Error("status fallback must not initialize the telephony runtime");
    });
    const program = buildProgram({}, ensureRuntime, { stateRuntime: {} as never });
    const output = await captureCli(program, [
      "status",
      ...(kind === "active" ? [] : ["--call-id", "call-1"]),
      "--json",
    ]);
    expect(ensureRuntime).not.toHaveBeenCalled();
    const expected = {
      persisted,
      active: { found: true, calls: [active] },
      missing: { found: false },
    };
    expect(output).toEqual(expected[kind]);
  });

  it.each(["printed", "creation", "operation", "poll"])("joins interrupted %s", async (phase) => {
    const signal = phase === "printed" ? "SIGTERM" : "SIGINT";
    const originalListeners = new Set(process.listeners(signal));
    const originalExitCode = process.exitCode;
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const stopping = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const pause = async () => {
      ready.resolve();
      await release.promise;
    };
    const stop = vi.fn(async () => {
      stopping.resolve();
      await stopped.promise;
    });
    const initiateCall = vi.fn(async () => {
      if (phase === "operation") {
        await pause();
      }
      return { success: true, callId: "call-owned" };
    });
    const ensureRuntime = async () => {
      if (phase === "creation") {
        await pause();
      }
      return { config: { toNumber: "+15550001234" }, manager: { initiateCall }, stop } as never;
    };
    const capturer = captureStdout((output) => {
      if (phase === "printed" && output.includes("call-owned")) {
        ready.resolve();
      }
    });
    callGatewayFromCliMock.mockRejectedValue(gatewayTransportError());
    if (phase === "poll") {
      vi.useFakeTimers();
      pendingContinue(5_000).mockImplementationOnce(async () => {
        ready.resolve();
        return { status: "pending" };
      });
    }
    const args = phase === "poll" ? continueArgs : ["call", "--message", "hello"];
    const completed = vi.fn();
    const outcome = runCli(buildProgram({}, ensureRuntime), args).then(
      completed,
      (error: unknown) => error,
    );
    const handlers = () => process.listeners(signal).filter((fn) => !originalListeners.has(fn));
    try {
      await ready.promise;
      if (phase === "poll") {
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(handlers()).toHaveLength(1);
      handlers()[0]?.(signal);
      if (phase === "poll") {
        await outcome;
        expect(capturer()).toBe("");
        expect(stop).not.toHaveBeenCalled();
      } else {
        if (phase === "printed") {
          expect(JSON.parse(capturer())).toEqual({ callId: "call-owned" });
          handlers()[0]?.(signal);
        } else {
          expect(stop).not.toHaveBeenCalled();
        }
        release.resolve();
        await stopping.promise;
        expect(completed).not.toHaveBeenCalled();
        stopped.resolve();
        const result = await outcome;
        expect(stop).toHaveBeenCalledOnce();
        if (phase === "creation") {
          expect(result).toMatchObject({ message: "Voice call command interrupted by SIGINT" });
          expect(initiateCall).not.toHaveBeenCalled();
        } else {
          expect(result).toBeUndefined();
          expect(initiateCall).toHaveBeenCalledOnce();
        }
      }
      expect(process.listeners(signal)).toEqual([...originalListeners]);
      expect(process.exitCode).toBe(signal === "SIGTERM" ? 143 : 130);
    } finally {
      handlers().forEach((handler) => handler(signal));
      release.resolve();
      stopped.resolve();
      if (phase === "poll") {
        await vi.advanceTimersByTimeAsync(5_000);
      }
      await outcome;
      process.exitCode = originalExitCode;
    }
  });

  it("keeps standalone DTMF on the manager when the Gateway cannot be reached", async () => {
    callGatewayFromCliMock.mockRejectedValue(gatewayTransportError());
    const sendDtmf = vi.fn(async () => {
      throw new Error("Synthetic carrier refusal");
    });
    const program = buildProgram(
      {},
      async () =>
        ({
          manager: { sendDtmf },
          stop: async () => {},
        }) as never,
    );
    await expect(
      runCli(program, ["dtmf", "--call-id", "call-1", "--digits", "ww123#"]),
    ).rejects.toThrow("Synthetic carrier refusal");
    expect(sendDtmf).toHaveBeenCalledWith("call-1", "ww123#");
  });

  it("explains a standalone webhook port collision", async () => {
    callGatewayFromCliMock.mockRejectedValue(gatewayTransportError());
    const ensureRuntime = vi.fn(async () => {
      throw Object.assign(new Error("listen failed"), { code: "EADDRINUSE" });
    });
    const program = buildProgram({ serve: { port: 3334 } }, ensureRuntime);
    await expect(runCli(program, ["call", "--message", "hello"])).rejects.toThrow(
      "Voice-call webhook port 3334 is already in use. A running Gateway probably already serves it",
    );
  });

  it.each([
    [
      "reachable request",
      ["call", "--message", "hello"],
      "Voice call runtime generation is retired; use the current registration",
    ],
    ["missing continue method", continueArgs, "unknown method: voicecall.continue.start"],
    ["credential", ["status", "--json"], "gateway voicecall.status requires credentials"],
  ] as const)("keeps %s failures out of the standalone runtime", async (name, args, detail) => {
    const credential = name === "credential";
    const error = gatewayRequestError(detail, credential);
    callGatewayFromCliMock.mockRejectedValue(error);
    const ensureRuntime = vi.fn();
    await expect(runCli(buildProgram({}, ensureRuntime), [...args])).rejects.toThrow(
      `${credential ? "Gateway requires credentials" : "Gateway responded but voicecall failed"}: ${detail}`,
    );
    expect(ensureRuntime).not.toHaveBeenCalled();
    expect(callGatewayFromCliMock).toHaveBeenCalledOnce();
    if (credential) {
      expect(loadActiveCallsFromStoreMock).not.toHaveBeenCalled();
    }
  });

  it("redacts credential-bearing gateway URLs from operational errors", async () => {
    callGatewayFromCliMock.mockRejectedValue(
      gatewayTransportError(
        1008,
        "wss://operator:hunter2secret@gw.example.ts.net:18789?token=tok123",
        "gateway closed (1008): policy wss://operator:hunter2secret@gw.example.ts.net:18789",
      ),
    );
    const ensureRuntime = vi.fn();
    const thrown: unknown = await runCli(buildProgram({}, ensureRuntime), [
      "status",
      "--json",
    ]).catch((err: unknown) => err);
    const text = thrown instanceof Error ? thrown.message : String(thrown);
    expect(text).toContain("Gateway connection at wss://***:***@gw.example.ts.net:18789");
    expect(text).not.toContain("hunter2secret");
    expect(text).not.toContain("tok123");
    expect(ensureRuntime).not.toHaveBeenCalled();
  });

  it("rejects non-decimal tail options through the registered command", async () => {
    await expect(run(["tail", "--since", "0x10"])).rejects.toThrow(
      "Invalid numeric value for --since: 0x10",
    );
  });

  function exposureConfig(streaming = true) {
    return {
      serve: { port: 3334, path: "/voice/webhook" },
      tailscale: { mode: "off", port: 443, path: "/voice/webhook" },
      realtime: { enabled: true, streamPath: "/voice/stream/realtime" },
      streaming: streaming ? { enabled: true, streamPath: "/voice/stream" } : { enabled: false },
    };
  }

  it("exposes the webhook target and enabled stream paths", async () => {
    tailscaleMocks.setup.mockResolvedValue("https://bot.example.ts.net/voice/webhook");
    const coreConfig = { timeouts: { "plugin.voice-call.tailscale.command": 12_000 } };
    const output = await captureCli(
      buildProgram(exposureConfig(), undefined, { coreConfig }),
      commandArgs("expose", {
        mode: "funnel",
        port: "4444",
        path: "/edge/custom/webhook",
        "serve-path": "/custom/webhook",
      }),
    );

    expect(tailscaleMocks.setup).toHaveBeenCalledWith({
      cfg: coreConfig,
      mode: "funnel",
      port: 443,
      routes: [
        ["/edge/custom/webhook", "/custom/webhook"],
        ["/edge/voice/stream/realtime", "/voice/stream/realtime"],
        ["/voice/stream", "/voice/stream"],
      ].map(([route, local]) => ({ path: route, localUrl: `http://127.0.0.1:4444${local}` })),
    });
    expect(output).toMatchObject({
      localUrl: "http://127.0.0.1:4444/custom/webhook",
      streamPaths: ["/edge/voice/stream/realtime", "/voice/stream"],
    });
  });

  it("reports failure when any exposure route cannot be mounted", async () => {
    tailscaleMocks.setup.mockResolvedValue(null);
    tailscaleMocks.getSelfInfo.mockResolvedValue(null);
    expect(await capture(["expose", "--mode", "funnel"], exposureConfig(false))).toMatchObject({
      ok: false,
      publicUrl: null,
    });
  });

  it("clears webhook and stream paths for both Tailscale modes", async () => {
    const coreConfig = { timeouts: { "plugin.voice-call.tailscale.command": 900 } };
    const output = await captureCli(buildProgram(exposureConfig(), undefined, { coreConfig }), [
      "expose",
      "--mode",
      "off",
    ]);

    expect(tailscaleMocks.cleanup.mock.calls).toEqual(
      ["/voice/webhook", "/voice/stream/realtime", "/voice/stream"].flatMap((exposurePath) => [
        [{ cfg: coreConfig, mode: "serve", port: 443, path: exposurePath }],
        [{ cfg: coreConfig, mode: "funnel", port: 443, path: exposurePath }],
      ]),
    );
    expect(output).toMatchObject({
      mode: "off",
      streamPaths: ["/voice/stream/realtime", "/voice/stream"],
    });
  });

  it.skipIf(process.platform === "win32").each(["call", "start"])(
    "rejects a FIFO brief before initiating %s",
    async (subcommand) => {
      await withBriefPath(async (file) => {
        execFileSync("mkfifo", [file]);
        const writer = spawn(
          process.execPath,
          [
            "-e",
            "require('node:fs').writeFileSync(process.argv[1], JSON.stringify({task:'Do not initiate this call'}))",
            file,
          ],
          { stdio: "ignore" },
        );
        const writerClosed = new Promise((resolve) => {
          writer.once("close", resolve);
        });
        callGatewayFromCliMock.mockResolvedValue({ callId: "call-1" });
        const ensureRuntime = vi.fn();
        try {
          await expect(
            captureCli(buildProgram({}, ensureRuntime), [
              ...briefArgs(file, subcommand),
              "--message",
              "Hello",
            ]),
          ).rejects.toThrow("must be a regular file");
          expect(callGatewayFromCliMock).not.toHaveBeenCalled();
          expect(ensureRuntime).not.toHaveBeenCalled();
        } finally {
          writer.kill("SIGKILL");
          await writerClosed;
        }
      });
    },
  );

  it.skipIf(process.platform === "win32").each(["regular", "symlink"])(
    "accepts a 16000-character Unicode %s brief",
    async (kind) => {
      await withBriefPath(async (file) => {
        const brief = { task: "Arrange a visit 日本語 �", context: "é".repeat(4000) };
        const json = JSON.stringify(brief);
        fs.writeFileSync(file, " ".repeat(16000 - json.length) + json);
        const input = kind === "regular" ? file : `${file}.link`;
        if (kind === "symlink") {
          fs.symlinkSync(file, input);
        }
        callGatewayFromCliMock.mockResolvedValue({ callId: "call-1" });
        await run(briefArgs(input), { ringTimeoutMs: 1000 });
        expect(callGatewayFromCliMock.mock.calls[0]?.[2]).toMatchObject({ brief });
      });
    },
  );

  it.each([
    [" ".repeat(16001), "Brief input is too large"],
    [Buffer.from('{"task":"caf\xff"}', "latin1"), /Brief file.*UTF-8/],
  ])("rejects an invalid brief file before call creation", async (bytes, error) => {
    await withBriefPath(async (file) => {
      fs.writeFileSync(file, bytes);
      await expect(run(briefArgs(file))).rejects.toThrow(error);
      expect(callGatewayFromCliMock).not.toHaveBeenCalled();
    });
  });

  it("passes a structured brief and routes steering through the Gateway", async () => {
    callGatewayFromCliMock.mockResolvedValue({ callId: "call-1", success: true });
    await capture(
      commandArgs("call", {
        message: "Hello",
        to: "+15550001111",
        brief: '{"task":"Arrange a visit"}',
      }),
      { ringTimeoutMs: 1000 },
    );
    expect(callGatewayFromCliMock.mock.calls[0]?.[2]).toMatchObject({
      brief: { task: "Arrange a visit" },
    });
    await capture(
      commandArgs("steer", { "call-id": "call-1", message: "Tuesday", mode: "guidance" }),
    );
    expect(callGatewayFromCliMock).toHaveBeenLastCalledWith(
      "voicecall.steer",
      expect.anything(),
      { callId: "call-1", message: "Tuesday", mode: "guidance" },
      expect.anything(),
    );
  });

  function pendingContinue(pollTimeoutMs: number) {
    return callGatewayFromCliMock.mockResolvedValueOnce({
      operationId: "op-1",
      status: "pending",
      pollTimeoutMs,
    });
  }
  const continueTimeout = "voicecall continue timed out waiting for gateway operation";

  it("starts a caller-first conversation through the Gateway without an opening message", async () => {
    callGatewayFromCliMock.mockResolvedValue({ callId: "call-1" });
    await run(["start", "--to", "+15550001111", "--mode", "conversation"]);
    expect(callGatewayFromCliMock).toHaveBeenCalledWith(
      "voicecall.start",
      expect.anything(),
      { to: "+15550001111", mode: "conversation" },
      expect.anything(),
    );
  });

  it("caps a configured gateway result request by its remaining parent budget", async () => {
    pendingContinue(25_000).mockResolvedValueOnce({ status: "completed", result: { ok: true } });
    vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(7_000);
    await captureCli(
      buildProgram({ ringTimeoutMs: 100 }, undefined, {
        coreConfig: { timeouts: { "plugin.voice-call.gateway.request": 40_000 } },
      }),
      continueArgs,
    );
    expect(callGatewayFromCliMock.mock.calls[1]?.[1].timeout).toBe("18000");
  });

  it("caps oversized operation timeouts through the start command", async () => {
    callGatewayFromCliMock.mockResolvedValue({ callId: "call-1" });
    await run(["start", "--to", "+15550001111"], { ringTimeoutMs: Number.MAX_SAFE_INTEGER });
    expect(callGatewayFromCliMock.mock.calls[0]?.[1].timeout).toBe(String(MAX_TIMER_TIMEOUT_MS));
  });

  it("uses the configured continue deadline when the gateway poll timeout is non-finite", async () => {
    pendingContinue(Number.NaN);
    vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(50_000);
    await expect(run(continueArgs, { transcriptTimeoutMs: 100 })).rejects.toThrow(continueTimeout);
    expect(callGatewayFromCliMock).toHaveBeenCalledTimes(1);
  });

  it("bounds a withheld continue.result RPC to the overall poll deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    pendingContinue(1_500)
      .mockResolvedValueOnce({ status: "pending" })
      .mockImplementationOnce(
        async (_method: string, opts: { timeout: string }) =>
          await new Promise((_, reject) => {
            setTimeout(
              () => reject(new Error(`gateway timeout after ${opts.timeout}ms`)),
              Number(opts.timeout),
            );
          }),
      );

    const startedAtMs = Date.now();
    const execution = run(continueArgs, { transcriptTimeoutMs: 100 });

    await vi.advanceTimersByTimeAsync(1_000);

    const rejected = expect(execution).rejects.toThrow("gateway timeout after 500ms");
    await vi.advanceTimersByTimeAsync(500);
    await rejected;
    expect(Date.now() - startedAtMs).toBe(1_500);
  });

  it("keeps the continue poll deadline on the monotonic clock across a wall-clock jump", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    pendingContinue(5_000).mockResolvedValue({ status: "pending" });

    const execution = run(continueArgs, { transcriptTimeoutMs: 100 });

    await vi.advanceTimersByTimeAsync(1_000);

    const wallClockSpy = vi.spyOn(Date, "now").mockReturnValue(300_000);
    await vi.advanceTimersByTimeAsync(1_000);

    const settled = await Promise.race([
      execution.then(
        () => "resolved",
        () => "rejected",
      ),
      Promise.resolve("pending" as const),
    ]);
    expect(settled).toBe("pending");
    wallClockSpy.mockRestore();

    const rejected = expect(execution).rejects.toThrow(continueTimeout);
    await vi.advanceTimersByTimeAsync(5_000);
    await rejected;
  });
});
