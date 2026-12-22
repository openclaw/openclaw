import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { withEnvAsync } from "openclaw/plugin-sdk/test-env";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  mocks,
  resetTalkDriverMocks,
  startParams,
  startReadyFaceTimeTalkDriver,
} from "./talk-driver.test-support.js";

const { resolveFaceTimeConfig } = await import("../src/config.js");
const { resolveFaceTimeRealtimeProvider } = await import("../src/talk-driver-config.js");
const { startFaceTimeTalkDriver } = await import("../src/talk-driver.js");

describe("FaceTime talk driver lifecycle", () => {
  beforeEach(resetTalkDriverMocks);

  it("resolves only the explicitly selected plugin-local provider secret", async () => {
    await withEnvAsync({ SELECTED_REALTIME_KEY: "selected-key" }, async () => {
      await resolveFaceTimeRealtimeProvider({
        config: resolveFaceTimeConfig({
          allowedCallers: ["caller@example.com"],
          realtime: {
            provider: "selected",
            providers: {
              ignored: {
                apiKey: { source: "env", provider: "default", id: "MISSING_IGNORED_KEY" },
              },
              selected: {
                apiKey: { source: "env", provider: "default", id: "SELECTED_REALTIME_KEY" },
              },
            },
          },
        }),
        fullConfig: {} as never,
        agentId: "main",
      });

      expect(mocks.resolveProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          configuredProviderId: "selected",
          providerConfigs: { selected: { apiKey: "selected-key" } },
          surface: "bridge",
        }),
      );
    });
  });

  it.each([false, true])(
    "retains aborted provider-startup suppression until carrier closure is confirmed (%s)",
    async (carrierClosed) => {
      const connect = createDeferred<void>();
      mocks.bridge.connect.mockReturnValueOnce(connect.promise);
      const carrierSafety = createDeferred<boolean>();
      const onFailure = vi.fn(() => carrierSafety.promise);
      const controller = new AbortController();
      const driver = await startFaceTimeTalkDriver(
        startParams({ signal: controller.signal, onFailure }),
      );
      const ready = driver.readyForAudio();
      const failed = expect(ready).rejects.toThrow("startup aborted");

      await vi.waitFor(() => expect(mocks.bridge.connect).toHaveBeenCalledOnce());
      controller.abort();

      await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce());
      expect(mocks.bridge.close).toHaveBeenCalledOnce();
      expect(mocks.pump.suspendMedia).toHaveBeenCalledOnce();
      expect(mocks.pump.stop).not.toHaveBeenCalled();
      expect(driver.processOutputSuppressed()).toBe(true);

      connect.resolve();
      mocks.sessionParams?.onReady();
      await Promise.resolve();
      driver.activate();
      expect(driver.realtimeActive()).toBe(false);
      expect(mocks.pump.routeReady).not.toHaveBeenCalled();
      expect(mocks.bridge.triggerGreeting).not.toHaveBeenCalled();
      expect(mocks.pump.stop).not.toHaveBeenCalled();

      carrierSafety.resolve(carrierClosed);
      await failed;
      expect(mocks.pump.stop).toHaveBeenCalledTimes(carrierClosed ? 1 : 0);

      await driver.close("carrier-closed");
      expect(mocks.pump.stop).toHaveBeenCalledOnce();
    },
  );

  it("waits for provider connect, provider ready, and microphone routing", async () => {
    const connect = createDeferred<void>();
    const route = createDeferred<void>();
    mocks.bridge.connect.mockReturnValueOnce(connect.promise);
    mocks.pump.routeReady.mockReturnValueOnce(route.promise);
    const driver = await startFaceTimeTalkDriver(startParams());
    const first = driver.readyForAudio();
    const second = driver.readyForAudio();
    let fullyReady = false;
    void first.then(() => {
      fullyReady = true;
    });

    await vi.waitFor(() => expect(mocks.bridge.connect).toHaveBeenCalledOnce());
    expect(mocks.pump.routeReady).not.toHaveBeenCalled();
    expect(driver.realtimeActive()).toBe(false);

    connect.resolve();
    await Promise.resolve();
    expect(driver.realtimeActive()).toBe(false);

    mocks.sessionParams?.onReady();
    await vi.waitFor(() => expect(driver.realtimeActive()).toBe(true));
    expect(mocks.pump.routeReady).toHaveBeenCalledOnce();
    expect(fullyReady).toBe(false);

    route.resolve();
    await Promise.all([first, second]);
    expect(fullyReady).toBe(true);
    expect(driver.realtimeActive()).toBe(true);
  });

  it("keeps the carrier alive for a recoverable provider error after readiness", async () => {
    const onFailure = vi.fn(async () => true);
    const driver = await startReadyFaceTimeTalkDriver(startParams({ onFailure }));

    mocks.sessionParams?.onError(new Error("socket reconnecting"));
    await Promise.resolve();

    expect(driver.realtimeActive()).toBe(true);
    expect(onFailure).not.toHaveBeenCalled();
    expect(mocks.pump.suspendMedia).not.toHaveBeenCalled();
  });

  it("feeds and retires the optional video bridge without owning audio-call health", async () => {
    mocks.startVideoBridge.mockResolvedValueOnce(mocks.video);
    const driver = await startReadyFaceTimeTalkDriver(
      startParams({
        config: resolveFaceTimeConfig({
          allowedCallers: ["caller@example.com"],
          video: { enabled: true },
        }),
      }),
    );
    await vi.waitFor(() => expect(mocks.startVideoBridge).toHaveBeenCalledOnce());

    const pcm = Buffer.alloc(480);
    mocks.sessionParams?.audioSink.sendAudio(pcm);
    expect(mocks.video.sendAudio).toHaveBeenCalledWith(pcm);
    expect(driver.videoStatus()).toMatchObject({ active: true, provider: "lobster" });

    mocks.sessionParams?.audioSink.clearAudio();
    expect(mocks.video.clear).toHaveBeenCalledWith("barge-in");

    await driver.suspendMedia("carrier-ended");
    expect(mocks.video.stop).toHaveBeenCalledWith("carrier-ended");
    expect(mocks.pump.suspendMedia).toHaveBeenCalledOnce();
    expect(driver.videoStatus()).toMatchObject({ active: false, health: { status: "closed" } });
  });

  it("reports enabled video startup failure in call status without failing audio", async () => {
    mocks.startVideoBridge.mockRejectedValueOnce(new Error("OBS unavailable"));
    const driver = await startReadyFaceTimeTalkDriver(
      startParams({
        config: resolveFaceTimeConfig({
          allowedCallers: ["caller@example.com"],
          video: { enabled: true },
        }),
      }),
    );

    await vi.waitFor(() =>
      expect(driver.videoStatus()).toMatchObject({
        active: false,
        provider: "lobster",
        error: "OBS unavailable",
        health: { status: "degraded" },
      }),
    );
    expect(driver.realtimeActive()).toBe(true);
  });

  it("does not let hung optional video startup delay native media suspension", async () => {
    let signal: AbortSignal | undefined;
    mocks.startVideoBridge.mockImplementationOnce(
      (params: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          signal = params.signal;
          void resolve;
        }),
    );
    const driver = await startReadyFaceTimeTalkDriver(
      startParams({
        config: resolveFaceTimeConfig({
          allowedCallers: ["caller@example.com"],
          video: { enabled: true },
        }),
      }),
    );

    await driver.suspendMedia("carrier-ended");
    expect(signal?.aborted).toBe(true);
    expect(mocks.pump.suspendMedia).toHaveBeenCalledOnce();
    expect(driver.videoStatus()).toMatchObject({ active: false, health: { status: "closed" } });
  });

  it("does not start video for a call FaceTime reports as audio-only", async () => {
    await startReadyFaceTimeTalkDriver(
      startParams({
        audioOnly: true,
        config: resolveFaceTimeConfig({
          allowedCallers: ["caller@example.com"],
          video: { enabled: true },
        }),
      }),
    );

    expect(mocks.startVideoBridge).not.toHaveBeenCalled();
  });

  it("joins in-flight video startup before media suspension settles", async () => {
    let finishStartup: ((bridge: typeof mocks.video) => void) | undefined;
    mocks.startVideoBridge.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishStartup = resolve;
        }),
    );
    const driver = await startReadyFaceTimeTalkDriver(
      startParams({
        config: resolveFaceTimeConfig({
          allowedCallers: ["caller@example.com"],
          video: { enabled: true },
        }),
      }),
    );
    await vi.waitFor(() => expect(finishStartup).toBeDefined());

    let settled = false;
    const suspended = driver.suspendMedia("carrier-ended").then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(mocks.pump.suspendMedia).toHaveBeenCalledOnce());
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(settled).toBe(false);
    finishStartup?.(mocks.video);
    await suspended;

    expect(mocks.video.stop).toHaveBeenCalledWith("startup-retired");
  });

  it("ignores a stale response terminal and drains only the current response", async () => {
    await startReadyFaceTimeTalkDriver();
    mocks.pump.queuedAudioFrames.mockReturnValue(240);
    mocks.sessionParams?.onEvent({
      direction: "server",
      type: "response.created",
      responseId: "response-current",
    });
    mocks.sessionParams?.audioSink.sendAudio(Buffer.alloc(480));
    mocks.sessionParams?.onResponseDone?.({
      status: "completed",
      responseId: "response-stale",
    });
    expect(mocks.pump.finishOutputAudio).not.toHaveBeenCalled();

    mocks.sessionParams?.onResponseDone?.({
      status: "completed",
      responseId: "response-current",
    });
    expect(mocks.pump.finishOutputAudio).toHaveBeenCalledOnce();
    mocks.pump.queuedAudioFrames.mockReturnValue(0);
    mocks.pumpParams?.onPlaybackDrained({ generation: 1, playedFrames: 240 });
    expect(mocks.pump.clearOutputAudio).not.toHaveBeenCalled();
  });

  it.each(["cancelled", "failed"] as const)(
    "flushes native playback for a %s response outcome without killing the carrier",
    async (status) => {
      const onFailure = vi.fn(async () => true);
      const driver = await startReadyFaceTimeTalkDriver(startParams({ onFailure }));
      mocks.sessionParams?.onEvent({
        direction: "server",
        type: "response.created",
        responseId: "response-1",
      });
      mocks.sessionParams?.audioSink.sendAudio(Buffer.alloc(480));
      mocks.sessionParams?.onResponseDone?.({
        status,
        responseId: "response-1",
        ...(status === "failed" ? { message: `response ${status}` } : {}),
      });

      expect(mocks.pump.clearOutputAudio).toHaveBeenCalled();
      expect(onFailure).not.toHaveBeenCalled();
      expect(driver.realtimeActive()).toBe(true);
    },
  );

  it("rejects pending audio readiness when safety suspension wins the route race", async () => {
    const route = createDeferred<void>();
    mocks.pump.routeReady.mockReturnValueOnce(route.promise);
    const driver = await startFaceTimeTalkDriver(startParams());
    const ready = driver.readyForAudio();
    const failed = expect(ready).rejects.toThrow(
      "FaceTime model media suspended: carrier-hangup-pending",
    );
    await vi.waitFor(() => expect(mocks.createSession).toHaveBeenCalledOnce());
    mocks.sessionParams?.onReady();
    await vi.waitFor(() => expect(driver.realtimeActive()).toBe(true));

    await driver.suspendMedia("carrier-hangup-pending");
    route.resolve();

    await failed;
    expect(driver.realtimeActive()).toBe(false);
  });

  it("fails closed when the provider never becomes ready after connect", async () => {
    vi.useFakeTimers();
    try {
      const onFailure = vi.fn(async () => true);
      const driver = await startFaceTimeTalkDriver(startParams({ onFailure }));
      const ready = driver.readyForAudio();
      const failed = expect(ready).rejects.toThrow(
        "Realtime provider was not ready within 15 seconds",
      );

      await vi.advanceTimersByTimeAsync(15_000);

      await failed;
      expect(onFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "Realtime provider was not ready within 15 seconds",
        }),
      );
      expect(mocks.pump.suspendMedia).toHaveBeenCalledOnce();
      expect(mocks.bridge.close).toHaveBeenCalledOnce();
      expect(mocks.pump.stop).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports carrier failure and performs final teardown when media suspension rejects", async () => {
    const onFailure = vi.fn(async () => true);
    const driver = await startReadyFaceTimeTalkDriver(startParams({ onFailure }));
    mocks.pump.suspendMedia.mockRejectedValueOnce(new Error("native playback teardown failed"));

    await mocks.pumpParams?.onError(new Error("capture failed"));

    expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ message: "capture failed" }));
    expect(mocks.pump.stop).toHaveBeenCalledOnce();
    expect(mocks.pump.suspendMedia).toHaveBeenCalledOnce();
    expect(mocks.bridge.close).toHaveBeenCalledOnce();
    expect(driver.realtimeActive()).toBe(false);
  });

  it("retains process-tap suppression when carrier cleanup is not yet safe", async () => {
    const onFailure = vi.fn(async () => false);
    await startReadyFaceTimeTalkDriver(startParams({ onFailure }));

    await expect(mocks.pumpParams?.onError(new Error("carrier hangup pending"))).resolves.toBe(
      false,
    );

    expect(onFailure).toHaveBeenCalledOnce();
    expect(mocks.pump.stop).not.toHaveBeenCalled();
    expect(mocks.pump.suspendMedia).toHaveBeenCalledOnce();
    expect(mocks.bridge.close).toHaveBeenCalledOnce();
  });

  it("stops all model media while retaining native process suppression", async () => {
    const driver = await startReadyFaceTimeTalkDriver();
    mocks.pumpParams?.onInputAudio(Buffer.from([5, 6]));
    expect(mocks.bridge.sendAudio).not.toHaveBeenCalled();
    driver.activate();
    mocks.pumpParams?.onInputAudio(Buffer.from([1, 2]));
    expect(mocks.bridge.sendAudio).toHaveBeenCalledWith(Buffer.from([1, 2]));
    mocks.sessionParams?.audioSink.sendAudio(Buffer.from([3, 4]));
    expect(mocks.bridge.sendAudio).toHaveBeenCalledOnce();
    expect(mocks.pump.writeOutputAudio).toHaveBeenCalledOnce();

    await driver.suspendMedia("carrier-hangup-pending");
    mocks.pumpParams?.onInputAudio(Buffer.from([5, 6]));
    mocks.sessionParams?.audioSink.sendAudio(Buffer.from([7, 8]));
    mocks.sessionParams?.audioSink.clearAudio();

    expect(driver.processOutputSuppressed()).toBe(true);
    expect(driver.realtimeActive()).toBe(false);
    expect(mocks.bridge.sendAudio).toHaveBeenCalledTimes(1);
    expect(mocks.pump.writeOutputAudio).toHaveBeenCalledTimes(1);
    expect(mocks.pump.clearOutputAudio).not.toHaveBeenCalled();
    expect(mocks.pump.suspendMedia).toHaveBeenCalledOnce();
    expect(mocks.pump.stop).not.toHaveBeenCalled();
  });

  it("rejects startup instead of returning a stopped driver after an audio failure", async () => {
    mocks.bridge.connect.mockImplementation(() => new Promise<void>(() => {}));
    const onFailure = vi.fn(async () => true);
    const driver = await startFaceTimeTalkDriver(startParams({ onFailure }));
    const ready = driver.readyForAudio();

    await vi.waitFor(() => expect(mocks.bridge.connect).toHaveBeenCalledOnce());
    await mocks.pumpParams?.onError(new Error("capture failed during connect"));

    await expect(ready).rejects.toThrow("capture failed during connect");
    expect(onFailure).toHaveBeenCalledOnce();
    expect(mocks.pump.stop).toHaveBeenCalledOnce();
    expect(mocks.bridge.close).toHaveBeenCalledOnce();
  });

  it("retains process suppression until provider-startup carrier cleanup is safe", async () => {
    mocks.bridge.connect.mockRejectedValue(new Error("provider connect failed"));
    const carrierSafety = createDeferred<boolean>();
    const onFailure = vi.fn(() => carrierSafety.promise);
    const driver = await startFaceTimeTalkDriver(startParams({ onFailure }));
    const ready = driver.readyForAudio();

    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce());
    expect(mocks.pump.stop).not.toHaveBeenCalled();
    expect(mocks.pump.suspendMedia).toHaveBeenCalledOnce();
    expect(mocks.bridge.close).toHaveBeenCalledOnce();

    carrierSafety.resolve(true);

    await expect(ready).rejects.toThrow("provider connect failed");

    expect(mocks.pump.stop).toHaveBeenCalledOnce();
    expect(mocks.bridge.close).toHaveBeenCalledOnce();
  });

  it("greets after the answered call's media route settles despite raw VAD noise", async () => {
    const driver = await startReadyFaceTimeTalkDriver();

    vi.useFakeTimers();
    try {
      expect(mocks.bridge.triggerGreeting).not.toHaveBeenCalled();
      driver.activate();
      driver.activate();
      mocks.sessionParams?.onEvent({
        direction: "server",
        type: "input_audio_buffer.speech_started",
      });
      await vi.advanceTimersByTimeAsync(50);
      mocks.sessionParams?.onTranscript?.("user", "", true);
      await vi.advanceTimersByTimeAsync(49);
      expect(mocks.bridge.triggerGreeting).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(mocks.bridge.triggerGreeting).toHaveBeenCalledWith(
        "Greet the caller briefly, introduce yourself using your configured identity, and ask how you can help.",
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(mocks.bridge.triggerGreeting).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not talk over a caller who speaks during the settle window", async () => {
    const driver = await startReadyFaceTimeTalkDriver();

    vi.useFakeTimers();
    try {
      driver.activate();
      mocks.sessionParams?.onTranscript?.("user", "I have a question", true);
      await vi.advanceTimersByTimeAsync(100);

      expect(mocks.bridge.triggerGreeting).not.toHaveBeenCalled();
    } finally {
      try {
        await driver.close();
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("keeps direct hangup available without consult tools and deduplicates requests", async () => {
    await startReadyFaceTimeTalkDriver(
      startParams({
        config: resolveFaceTimeConfig({
          allowedCallers: ["caller@example.com"],
          realtime: { toolPolicy: "none" },
        }),
      }),
    );

    expect(mocks.sessionParams?.tools?.map((tool) => tool.name)).toEqual(["facetime_end_call"]);
    expect(mocks.sessionParams?.instructions).toContain("call facetime_end_call immediately");

    const event = {
      itemId: "item-hangup",
      callId: "provider-hangup",
      name: "facetime_end_call",
      args: {},
    };
    await mocks.sessionParams?.onToolCall(event);

    expect(mocks.bridge.submitToolResult).toHaveBeenCalledWith(
      "provider-hangup",
      {
        status: "ending",
        message: "The current FaceTime call is ending. Do not speak another response.",
      },
      { suppressResponse: true },
    );
    expect(mocks.hangupRequested).toHaveBeenCalledOnce();
    expect(mocks.consult).not.toHaveBeenCalled();

    await mocks.sessionParams?.onToolCall(event);
    expect(mocks.hangupRequested).toHaveBeenCalledOnce();
    expect(mocks.consult).not.toHaveBeenCalled();
  });

  it("combines custom instructions with workspace identity and agent proxy policy", async () => {
    mocks.bridge.connect.mockResolvedValue();
    mocks.resolveAgentContext.mockResolvedValue(
      "Agent context: shared voice agent context.\n\nOpenClaw realtime voice profile context:\n\n### IDENTITY.md\nName: Tide",
    );
    await startReadyFaceTimeTalkDriver(
      startParams({
        config: resolveFaceTimeConfig({
          allowedCallers: ["caller@example.com"],
          realtime: {
            sessionKey: "agent:lobster:facetime",
            instructions: "Speak warmly and keep answers short.",
          },
        }),
      }),
    );

    expect(mocks.resolveDefaultAgentId).not.toHaveBeenCalled();
    expect(mocks.resolveAgentContext).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "lobster", sessionKey: "agent:lobster:facetime" }),
    );
    expect(mocks.sessionParams?.instructions).toContain("Speak warmly and keep answers short.");
    expect(mocks.sessionParams?.instructions?.match(/Agent context:/g)).toHaveLength(1);
    expect(mocks.sessionParams?.instructions).toContain("Name: Tide");
    expect(mocks.sessionParams?.instructions).toContain("Consult behavior: substantive.");
    expect(mocks.sessionParams?.instructions).not.toContain("Lobster");
    expect(mocks.sessionParams?.instructions).not.toContain("Omar");
  });
});
