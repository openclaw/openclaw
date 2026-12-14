import { createPluginStateKeyedStoreV2ForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FaceTimeHelperPeer } from "../src/helper-rpc.js";
import {
  completeAbsence,
  completeAction,
  completeSharedAction,
  createRuntime,
  createTalkDriver,
  endedCall,
  helperResult,
  incomingCall,
  mocks,
  pendingDialCancellationResult,
  pendingDialCarrierResult,
  pendingDialState,
  resetRuntimeTestState,
} from "./runtime.test-support.js";

const carrierPeer: FaceTimeHelperPeer = {
  bundleIdentifier: "com.apple.FaceTime",
  processId: 4321,
  processStartedAtMs: Date.parse("Tue Nov 14 22:13:20 2023"),
  connectionGeneration: 7,
};

async function startActiveCall(peer?: FaceTimeHelperPeer) {
  const talk = createTalkDriver({});
  mocks.startTalk.mockResolvedValueOnce(talk);
  const runtime = await createRuntime();
  await mocks.helperParams?.onMessage(incomingCall(1), peer);
  expect(talk.activate).toHaveBeenCalledOnce();
  return { runtime, talk };
}

function outgoingCall(
  callUUID: string,
  callStatus = 1,
  identity: { dial_id?: string; is_sending_audio?: boolean } = {},
) {
  return {
    event: "ft-call-status-changed",
    data: {
      call_uuid: callUUID,
      call_status: callStatus,
      is_outgoing: true,
      handle: { value: "owner@example.com" },
      transport: incomingCall().data.transport,
      ...identity,
    },
  };
}

describe("FaceTime runtime call sequencing", () => {
  beforeEach(resetRuntimeTestState);

  it("keeps ringing until the provider connects, then answers muted before route readiness", async () => {
    const order: string[] = [];
    let releaseProvider = () => {};
    let releaseReadiness = () => {};
    const talk = createTalkDriver({
      order,
      providerConnected: () =>
        new Promise<void>((resolve) => {
          releaseProvider = resolve;
        }),
      readyForAudio: () =>
        new Promise<void>((resolve) => {
          releaseReadiness = resolve;
        }),
    });
    mocks.startTalk.mockImplementationOnce(async () => {
      order.push("suppression-ready");
      return talk;
    });
    mocks.helper.answerCall.mockImplementationOnce(async () => {
      order.push("answer-muted");
      return completeSharedAction({
        outcome: "answered-muted",
        muted: true,
        is_uplink_muted: true,
      });
    });
    mocks.helper.setMuted.mockImplementationOnce(async () => {
      order.push("unmute");
      return completeSharedAction({
        outcome: "media-configured",
        muted: false,
        is_uplink_muted: false,
      });
    });
    mocks.helper.startTransmission.mockImplementationOnce(async () => {
      order.push("start-transmission");
      return completeSharedAction({
        outcome: "media-active",
        muted: false,
        is_uplink_muted: false,
        is_sending_audio: true,
        is_sending_transmission: true,
      });
    });
    const runtime = await createRuntime();

    void mocks.helperParams?.onMessage(incomingCall());
    await vi.waitFor(() => expect(order).toContain("suppression-ready"));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(mocks.helper.answerCall).not.toHaveBeenCalled();
    expect(order).toEqual(["suppression-ready", "provider-readiness"]);
    expect(talk.readyForAudio).not.toHaveBeenCalled();

    releaseProvider();
    await vi.waitFor(() => expect(talk.readyForAudio).toHaveBeenCalledOnce());

    expect(order).toEqual([
      "suppression-ready",
      "provider-readiness",
      "answer-muted",
      "provider-and-route-readiness",
    ]);
    expect(mocks.helper.setMuted).not.toHaveBeenCalled();
    expect(mocks.helper.startTransmission).not.toHaveBeenCalled();
    expect(talk.activate).not.toHaveBeenCalled();

    releaseReadiness();
    await vi.waitFor(() => expect(talk.activate).toHaveBeenCalledOnce());
    expect(order).toEqual([
      "suppression-ready",
      "provider-readiness",
      "answer-muted",
      "provider-and-route-readiness",
      "unmute",
      "start-transmission",
      "activate",
    ]);
    await runtime.stop();
  });

  it("answers muted when the provider is still connecting after the pickup grace", async () => {
    try {
      let releaseProvider = () => {};
      let releaseReadiness = () => {};
      const talk = createTalkDriver({
        providerConnected: () => {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          return new Promise<void>((resolve) => {
            releaseProvider = resolve;
          });
        },
        readyForAudio: () =>
          new Promise<void>((resolve) => {
            releaseReadiness = resolve;
          }),
      });
      mocks.startTalk.mockResolvedValueOnce(talk);
      const runtime = await createRuntime();

      void mocks.helperParams?.onMessage(incomingCall());
      while (!talk.providerConnected.mock.calls.length) {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
      await vi.advanceTimersByTimeAsync(3_999);
      expect(mocks.helper.answerCall).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(talk.readyForAudio).toHaveBeenCalledOnce();
      expect(mocks.helper.answerCall).toHaveBeenCalledOnce();
      expect(mocks.helper.setMuted).not.toHaveBeenCalled();
      expect(talk.activate).not.toHaveBeenCalled();

      releaseProvider();
      releaseReadiness();
      await vi.advanceTimersByTimeAsync(0);
      expect(talk.activate).toHaveBeenCalledOnce();
      expect(mocks.helper.answerCall).toHaveBeenCalledOnce();
      expect(mocks.helper.leaveCall).not.toHaveBeenCalled();
      vi.useRealTimers();
      await runtime.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("bounds the provider pickup grace by the native route deadline", () => {
    const failingCarrierInspection = () =>
      mocks.helper.inspectCall.mockResolvedValue(
        helperResult([
          { outcome: "present", found: true, call_uuid: "call-1" },
          { outcome: "absent", found: false },
        ]),
      );
    const yieldUntil = async (condition: () => boolean) => {
      while (!condition()) {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
    };

    // Remaining time to the native deadline when the grace starts; the expected
    // grace is min(4 s, remaining - 6 s) with a few real milliseconds of slack.
    it.each([
      ["ample time", 20_000, 4_000],
      ["less than the full grace", 8_000, 2_000],
    ])(
      "%s: answers when the provider connects within the grace",
      async (_label, remaining, grace) => {
        try {
          const provider = Promise.withResolvers<void>();
          const talk = createTalkDriver({
            nativeRouteDeadline: performance.now() + remaining,
            providerConnected: async () => {
              vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
              await provider.promise;
            },
          });
          mocks.startTalk.mockResolvedValueOnce(talk);
          const runtime = await createRuntime();

          void mocks.helperParams?.onMessage(incomingCall());
          await yieldUntil(() => talk.providerConnected.mock.calls.length > 0);
          await vi.advanceTimersByTimeAsync(grace - 500);
          expect(mocks.helper.answerCall).not.toHaveBeenCalled();

          provider.resolve();
          await vi.advanceTimersByTimeAsync(0);
          expect(mocks.helper.answerCall).toHaveBeenCalledOnce();
          expect(talk.activate).toHaveBeenCalledOnce();
          expect(mocks.helper.leaveCall).not.toHaveBeenCalled();
          vi.useRealTimers();
          await runtime.stop();
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it.each([
      ["ample time", 20_000, 4_000],
      ["less than the full grace", 8_000, 2_000],
    ])("%s: answers muted when the provider is late", async (_label, remaining, grace) => {
      try {
        const provider = Promise.withResolvers<void>();
        const readiness = Promise.withResolvers<void>();
        const talk = createTalkDriver({
          nativeRouteDeadline: performance.now() + remaining,
          providerConnected: async () => {
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            await provider.promise;
          },
          readyForAudio: async () => await readiness.promise,
        });
        mocks.startTalk.mockResolvedValueOnce(talk);
        const runtime = await createRuntime();

        void mocks.helperParams?.onMessage(incomingCall());
        await yieldUntil(() => talk.providerConnected.mock.calls.length > 0);
        await vi.advanceTimersByTimeAsync(grace - 100);
        expect(mocks.helper.answerCall).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(100);
        expect(mocks.helper.answerCall).toHaveBeenCalledOnce();
        expect(mocks.helper.setMuted).not.toHaveBeenCalled();
        expect(talk.activate).not.toHaveBeenCalled();

        provider.resolve();
        readiness.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(talk.activate).toHaveBeenCalledOnce();
        expect(mocks.helper.leaveCall).not.toHaveBeenCalled();
        vi.useRealTimers();
        await runtime.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ["ample time", 20_000, 4_000],
      ["less than the full grace", 8_000, 2_000],
    ])(
      "%s: does not answer when the provider fails within the grace",
      async (_label, remaining, grace) => {
        let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
        try {
          const providerError = new Error("provider connect failed");
          const failProvider = Promise.withResolvers<void>();
          let reportFailure: ((error: Error) => Promise<boolean>) | undefined;
          const talk = createTalkDriver({
            nativeRouteDeadline: performance.now() + remaining,
            providerConnected: async () => {
              vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
              await failProvider.promise;
              void talk.suspendMedia();
              await reportFailure?.(providerError);
              throw providerError;
            },
          });
          mocks.startTalk.mockImplementationOnce(
            async (params: { onFailure: (error: Error) => Promise<boolean> }) => {
              reportFailure = params.onFailure;
              return talk;
            },
          );
          failingCarrierInspection();
          runtime = await createRuntime();

          const ringing = mocks.helperParams?.onMessage(incomingCall());
          await yieldUntil(() => talk.providerConnected.mock.calls.length > 0);
          await vi.advanceTimersByTimeAsync(grace - 200);
          failProvider.resolve();
          await vi.advanceTimersByTimeAsync(300);
          vi.useRealTimers();
          await ringing;

          expect(mocks.helper.answerCall).not.toHaveBeenCalled();
          expect(mocks.helper.leaveCall).toHaveBeenCalledOnce();
          expect((await runtime.status()).calls).toMatchObject([
            { callUUID: "call-1", carrierHangupPending: true },
          ]);
        } finally {
          vi.useRealTimers();
          mocks.helper.inspectCall.mockResolvedValue(completeAbsence());
          await runtime?.stop();
        }
      },
    );

    it.each([
      ["less than the route reserve", 5_000],
      ["already past the deadline", -1_000],
    ])("%s: answers muted at once when the provider is ready", async (_label, remaining) => {
      const talk = createTalkDriver({ nativeRouteDeadline: performance.now() + remaining });
      mocks.startTalk.mockResolvedValueOnce(talk);
      const runtime = await createRuntime();

      await mocks.helperParams?.onMessage(incomingCall());

      expect(talk.providerConnected).not.toHaveBeenCalled();
      expect(mocks.helper.answerCall).toHaveBeenCalledOnce();
      expect(talk.activate).toHaveBeenCalledOnce();
      expect(mocks.helper.leaveCall).not.toHaveBeenCalled();
      await runtime.stop();
    });

    it.each([
      ["less than the route reserve", 5_000],
      ["already past the deadline", -1_000],
    ])(
      "%s: answers muted at once without waiting for a late provider",
      async (_label, remaining) => {
        const readiness = Promise.withResolvers<void>();
        const talk = createTalkDriver({
          nativeRouteDeadline: performance.now() + remaining,
          providerConnected: async () => await new Promise<void>(() => {}),
          readyForAudio: async () => await readiness.promise,
        });
        mocks.startTalk.mockResolvedValueOnce(talk);
        const runtime = await createRuntime();

        const ringing = mocks.helperParams?.onMessage(incomingCall());
        await vi.waitFor(() => expect(mocks.helper.answerCall).toHaveBeenCalledOnce(), {
          timeout: 500,
        });
        expect(talk.providerConnected).not.toHaveBeenCalled();
        expect(talk.readyForAudio).toHaveBeenCalledOnce();
        expect(mocks.helper.setMuted).not.toHaveBeenCalled();
        expect(talk.activate).not.toHaveBeenCalled();

        readiness.resolve();
        await ringing;
        expect(talk.activate).toHaveBeenCalledOnce();
        expect(mocks.helper.leaveCall).not.toHaveBeenCalled();
        await runtime.stop();
      },
    );

    it.each([
      ["less than the route reserve", 5_000],
      ["already past the deadline", -1_000],
    ])(
      "%s: leaves a provider failure after the muted answer to call control",
      async (_label, remaining) => {
        let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
        try {
          const providerError = new Error("provider connect failed");
          let reportFailure: ((error: Error) => Promise<boolean>) | undefined;
          const talk = createTalkDriver({
            nativeRouteDeadline: performance.now() + remaining,
            readyForAudio: async () => {
              void talk.suspendMedia();
              await reportFailure?.(providerError);
              throw providerError;
            },
          });
          mocks.startTalk.mockImplementationOnce(
            async (params: { onFailure: (error: Error) => Promise<boolean> }) => {
              reportFailure = params.onFailure;
              return talk;
            },
          );
          failingCarrierInspection();
          runtime = await createRuntime();

          const ringing = mocks.helperParams?.onMessage(incomingCall());
          await vi.waitFor(() => expect(mocks.helper.leaveCall).toHaveBeenCalledOnce(), {
            timeout: 500,
          });
          await ringing;

          expect(talk.providerConnected).not.toHaveBeenCalled();
          expect(mocks.helper.answerCall).toHaveBeenCalledOnce();
          expect(mocks.helper.leaveCall).toHaveBeenCalledOnce();
          expect(talk.activate).not.toHaveBeenCalled();
          expect((await runtime.status()).calls).toMatchObject([
            { callUUID: "call-1", carrierHangupPending: true },
          ]);
        } finally {
          mocks.helper.inspectCall.mockResolvedValue(completeAbsence());
          await runtime?.stop();
        }
      },
    );
  });

  it("leaves carrier cleanup to call control when the provider fails just before the pickup grace and teardown stalls", async () => {
    let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
    const failProvider = Promise.withResolvers<void>();
    const teardown = Promise.withResolvers<void>();
    try {
      const providerError = new Error("provider connect failed");
      let reportFailure: ((error: Error) => Promise<boolean>) | undefined;
      const talk = createTalkDriver({
        providerConnected: async () => {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          await failProvider.promise;
          // Same order as the driver: start suspension, report, then await teardown.
          void talk.suspendMedia();
          await reportFailure?.(providerError);
          await teardown.promise;
          throw providerError;
        },
      });
      mocks.startTalk.mockImplementationOnce(
        async (params: { onFailure: (error: Error) => Promise<boolean> }) => {
          reportFailure = params.onFailure;
          return talk;
        },
      );
      mocks.helper.inspectCall.mockResolvedValue(
        helperResult([
          { outcome: "present", found: true, call_uuid: "call-1" },
          { outcome: "absent", found: false },
        ]),
      );
      runtime = await createRuntime();

      const ringing = mocks.helperParams?.onMessage(incomingCall());
      while (!talk.providerConnected.mock.calls.length) {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
      await vi.advanceTimersByTimeAsync(3_999);
      failProvider.resolve();
      await vi.advanceTimersByTimeAsync(1);
      vi.useRealTimers();
      await ringing;

      expect(talk.providerConnected).toHaveBeenCalledOnce();
      expect(mocks.helper.answerCall).not.toHaveBeenCalled();
      expect(mocks.helper.safetyMute).toHaveBeenCalledOnce();
      expect(mocks.helper.leaveCall).toHaveBeenCalledOnce();
      expect(talk.close).not.toHaveBeenCalled();
      expect((await runtime.status()).calls).toMatchObject([
        { callUUID: "call-1", carrierHangupPending: true },
      ]);
    } finally {
      vi.useRealTimers();
      mocks.helper.inspectCall.mockResolvedValue(completeAbsence());
      teardown.resolve();
      await runtime?.stop();
    }
  });

  it("keeps carrier cleanup pending when the provider fails to connect while ringing", async () => {
    let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
    try {
      const providerError = new Error("provider connect failed");
      let reportFailure: ((error: Error) => Promise<boolean>) | undefined;
      const talk = createTalkDriver({
        providerConnected: async () => {
          if (await reportFailure?.(providerError)) {
            await talk.close();
          }
          throw providerError;
        },
      });
      mocks.startTalk.mockImplementationOnce(
        async (params: { onFailure: (error: Error) => Promise<boolean> }) => {
          reportFailure = params.onFailure;
          return talk;
        },
      );
      mocks.helper.inspectCall.mockResolvedValue(
        helperResult([
          { outcome: "present", found: true, call_uuid: "call-1" },
          { outcome: "absent", found: false },
        ]),
      );
      runtime = await createRuntime();

      await mocks.helperParams?.onMessage(incomingCall());

      expect(talk.providerConnected).toHaveBeenCalledOnce();
      expect(mocks.helper.answerCall).not.toHaveBeenCalled();
      expect(talk.readyForAudio).not.toHaveBeenCalled();
      expect(mocks.helper.leaveCall).toHaveBeenCalledOnce();
      expect(talk.close).not.toHaveBeenCalled();
      expect((await runtime.status()).calls).toMatchObject([
        { callUUID: "call-1", carrierHangupPending: true },
      ]);

      mocks.helper.inspectCall.mockResolvedValue(completeAbsence());
      await vi.waitFor(
        async () => {
          expect((await runtime?.status())?.calls).toEqual([]);
        },
        { timeout: 3_000 },
      );
      expect(talk.close).toHaveBeenCalled();
    } finally {
      mocks.helper.inspectCall.mockResolvedValue(completeAbsence());
      await runtime?.stop();
    }
  });

  it.each([
    ["the same carrier", "call-1"],
    ["a replacement carrier", "replacement-call"],
  ])(
    "leaves pickup to %s that becomes active while the provider connects",
    async (_label, activeCallUUID) => {
      let releaseProvider = () => {};
      let releaseReadiness = () => {};
      const talk = createTalkDriver({
        providerConnected: () =>
          new Promise<void>((resolve) => {
            releaseProvider = resolve;
          }),
        readyForAudio: () =>
          new Promise<void>((resolve) => {
            releaseReadiness = resolve;
          }),
      });
      mocks.startTalk.mockResolvedValueOnce(talk);
      const runtime = await createRuntime();

      const ringing = mocks.helperParams?.onMessage(
        incomingCall(4, { conversation_uuid: "conversation-1" }),
      );
      await vi.waitFor(() => expect(talk.providerConnected).toHaveBeenCalledOnce());

      void mocks.helperParams?.onMessage(
        incomingCall(1, { call_uuid: activeCallUUID, conversation_uuid: "conversation-1" }),
      );
      await vi.waitFor(() => expect(talk.readyForAudio).toHaveBeenCalledOnce());

      releaseProvider();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(mocks.helper.answerCall).not.toHaveBeenCalled();
      expect(mocks.helper.leaveCall).not.toHaveBeenCalled();
      expect(talk.close).not.toHaveBeenCalled();

      releaseReadiness();
      await vi.waitFor(() => expect(talk.activate).toHaveBeenCalledOnce());
      expect(mocks.helper.setMuted).toHaveBeenCalledWith(activeCallUUID, false);
      expect(mocks.helper.startTransmission).toHaveBeenCalledWith(activeCallUUID);
      expect(mocks.helper.answerCall).not.toHaveBeenCalled();
      expect(mocks.helper.leaveCall).not.toHaveBeenCalled();
      await ringing;
      expect((await runtime.status()).calls).toMatchObject([
        { callUUID: "call-1", phase: "active", carrierMode: "active" },
      ]);
      await runtime.stop();
    },
  );

  it("targets the replacement outbound carrier while preserving the call lifecycle identity", async () => {
    let releaseReadiness = () => {};
    const talk = createTalkDriver({
      readyForAudio: () =>
        new Promise<void>((resolve) => {
          releaseReadiness = resolve;
        }),
    });
    mocks.startTalk.mockResolvedValueOnce(talk);
    mocks.helper.startCall.mockImplementationOnce(async (_request: unknown, dialID: string) => ({
      dial_id: dialID,
      call_uuid: "outbound-call",
      muted: true,
      is_uplink_muted: true,
      transport: incomingCall().data.transport,
    }));
    const runtime = await createRuntime();
    const dial = await runtime.dial({ handle: "owner@example.com", mode: "audio" });

    void mocks.helperParams?.onMessage(
      outgoingCall("outbound-call", 3, { dial_id: dial.dialID, is_sending_audio: false }),
    );
    await vi.waitFor(() => expect(mocks.helper.safetyMute).toHaveBeenCalledWith("outbound-call"));
    expect(mocks.startTalk).not.toHaveBeenCalled();
    expect(mocks.helper.setMuted).not.toHaveBeenCalled();

    void mocks.helperParams?.onMessage(
      outgoingCall("replacement-call", 1, { dial_id: dial.dialID, is_sending_audio: true }),
    );
    await vi.waitFor(() => expect(talk.readyForAudio).toHaveBeenCalledOnce());
    expect(mocks.helper.setMuted).not.toHaveBeenCalled();
    expect(mocks.helper.startTransmission).not.toHaveBeenCalled();

    releaseReadiness();
    await vi.waitFor(() => expect(talk.activate).toHaveBeenCalledOnce());
    expect(mocks.helper.setMuted).toHaveBeenCalledWith("replacement-call", false);
    expect(mocks.helper.startTransmission).toHaveBeenCalledWith("replacement-call");
    expect((await runtime.status()).calls).toMatchObject([{ callUUID: "outbound-call" }]);

    mocks.helper.safetyMute.mockClear();
    await expect(runtime.hangup()).resolves.toEqual({ callUUID: "outbound-call" });
    expect(mocks.helper.safetyMute).toHaveBeenCalledWith("replacement-call");
    expect(mocks.helper.leaveCall).toHaveBeenCalledWith("replacement-call");
    await runtime.stop();
  });

  it("routes a realtime caller hangup request to the current carrier", async () => {
    const talk = createTalkDriver({});
    let requestHangup: (() => Promise<void>) | undefined;
    mocks.startTalk.mockImplementationOnce(
      async (params: { onHangupRequested(): Promise<void> }) => {
        requestHangup = () => params.onHangupRequested();
        return talk;
      },
    );
    const runtime = await createRuntime();

    void mocks.helperParams?.onMessage(incomingCall(1));
    await vi.waitFor(() => expect(talk.activate).toHaveBeenCalledOnce());
    expect(requestHangup).toBeTypeOf("function");

    await requestHangup?.();

    expect(talk.suspendMedia).toHaveBeenCalledWith("caller-requested-hangup");
    expect(mocks.helper.safetyMute).toHaveBeenCalledWith("call-1");
    expect(mocks.helper.leaveCall).toHaveBeenCalledWith("call-1");
    expect(talk.close).toHaveBeenCalledWith("caller-requested-hangup");
    expect((await runtime.status()).calls).toEqual([]);
    await runtime.stop();
  });

  it("does not answer a call that ends while native suppression is starting", async () => {
    mocks.startTalk.mockImplementationOnce(
      async (params: { signal?: AbortSignal }) =>
        await new Promise((_resolve, reject) => {
          params.signal?.addEventListener(
            "abort",
            () => reject(new Error("FaceTime talk startup aborted")),
            { once: true },
          );
        }),
    );
    const runtime = await createRuntime();

    void mocks.helperParams?.onMessage(incomingCall());
    await vi.waitFor(() => expect(mocks.startTalk).toHaveBeenCalledOnce());
    void mocks.helperParams?.onMessage(incomingCall(6));
    await vi.waitFor(async () => {
      expect((await runtime.status()).calls).toEqual([]);
    });

    expect(mocks.helper.answerCall).not.toHaveBeenCalled();
    await runtime.stop();
  });

  it("does not answer after helper control is lost during suppression startup", async () => {
    let releaseSuppression = () => {};
    const talk = createTalkDriver({});
    mocks.startTalk.mockImplementationOnce(
      () =>
        new Promise<typeof talk>((resolve) => {
          releaseSuppression = () => resolve(talk);
        }),
    );
    mocks.helper.leaveCall.mockRejectedValueOnce(new Error("helper unavailable"));
    const runtime = await createRuntime();

    void mocks.helperParams?.onMessage(incomingCall());
    await vi.waitFor(() => expect(mocks.startTalk).toHaveBeenCalledOnce());
    mocks.helperParams?.onDisconnect("com.apple.FaceTime");
    await vi.waitFor(() => expect(mocks.helper.leaveCall).toHaveBeenCalledWith("call-1"));
    releaseSuppression();
    await vi.waitFor(async () => {
      expect((await runtime.status()).calls).toEqual([]);
    });

    expect(mocks.helper.answerCall).not.toHaveBeenCalled();
    await runtime.stop();
  });

  it("accepts stable complete-topology absence when a termination request fails", async () => {
    let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
    try {
      const startupError = new Error("capture failed during startup");
      let releaseStartup: Promise<boolean> | undefined;
      mocks.helper.leaveCall.mockRejectedValueOnce(new Error("carrier cleanup unavailable"));
      mocks.startTalk.mockImplementationOnce(
        async (params: { onFailure(error: Error): Promise<boolean> }) => {
          releaseStartup = params.onFailure(startupError);
          await releaseStartup;
          throw startupError;
        },
      );
      runtime = await createRuntime();

      void mocks.helperParams?.onMessage(incomingCall(1));
      await vi.waitFor(() => expect(mocks.helper.leaveCall).toHaveBeenCalledTimes(1));
      expect(releaseStartup).toBeDefined();
      await vi.waitFor(() => expect(mocks.helper.inspectCall).toHaveBeenCalledTimes(1));

      await expect(releaseStartup).resolves.toBe(true);
      await vi.waitFor(async () => {
        expect((await runtime?.status())?.calls).toEqual([]);
      });

      expect(mocks.helper.leaveCall).toHaveBeenCalledOnce();
      expect(mocks.helper.inspectCall).toHaveBeenCalledTimes(2);
    } finally {
      await runtime?.stop();
    }
  });

  it("retains startup suppression while an outbound carrier remains present", async () => {
    let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
    try {
      const startupError = new Error("capture failed during startup");
      let releaseStartup: Promise<boolean> | undefined;
      let startupReleased = false;
      mocks.helper.inspectCall.mockResolvedValue(
        helperResult([
          { outcome: "present", found: true, call_uuid: "call-1" },
          { outcome: "absent", found: false },
        ]),
      );
      mocks.startTalk.mockImplementationOnce(
        async (params: { onFailure(error: Error): Promise<boolean> }) => {
          releaseStartup = params.onFailure(startupError);
          void releaseStartup.then(() => {
            startupReleased = true;
          });
          await releaseStartup;
          throw startupError;
        },
      );
      runtime = await createRuntime(await pendingDialState({ callUUID: "call-1" }));
      const outbound = incomingCall(3, { dial_id: "approved-dial", is_outgoing: true });
      void mocks.helperParams?.onMessage(outbound);
      await vi.waitFor(async () => expect((await runtime?.status())?.calls).toHaveLength(1));
      void mocks.helperParams?.onMessage({
        ...outbound,
        data: { ...outbound.data, call_status: 1 },
      });
      await vi.waitFor(() => expect(mocks.helper.leaveCall).toHaveBeenCalledTimes(1));
      expect(releaseStartup).toBeDefined();
      await vi.waitFor(() => expect(mocks.helper.inspectCall).toHaveBeenCalledTimes(1));

      await new Promise<void>((resolve) => {
        setTimeout(resolve, 150);
      });
      expect(startupReleased).toBe(false);
      expect((await runtime.status()).calls).toMatchObject([
        { callUUID: "call-1", carrierHangupPending: true },
      ]);

      mocks.helper.inspectCall.mockResolvedValue(completeAbsence());
      await expect(releaseStartup).resolves.toBe(true);
      await vi.waitFor(async () => {
        expect((await runtime?.status())?.calls).toEqual([]);
      });
    } finally {
      mocks.helper.inspectCall.mockResolvedValue(completeAbsence());
      await runtime?.stop();
    }
  });

  it.each(["native-ended", "runtime-stop"])(
    "releases failed startup after confirmed carrier closure with inspection unavailable (%s)",
    async (closure) => {
      const startupError = new Error("capture failed during startup");
      let startupReleased = false;
      let releaseStartup: Promise<boolean> | undefined;
      const { promise: processAbsence, resolve: confirmProcessAbsence } =
        Promise.withResolvers<void>();
      const { promise: processAbsenceInspected, resolve: inspectProcessAbsence } =
        Promise.withResolvers<void>();
      mocks.helper.inspectCall.mockRejectedValue(new Error("helper inspection unavailable"));
      mocks.startTalk.mockImplementationOnce(
        async (params: { onFailure(error: Error): Promise<boolean> }) => {
          releaseStartup = params.onFailure(startupError);
          await releaseStartup;
          startupReleased = true;
          throw startupError;
        },
      );
      const runtime = await createRuntime();
      let stop: Promise<void> | undefined;
      try {
        void mocks.helperParams?.onMessage(incomingCall(4), carrierPeer);
        await vi.waitFor(() => expect(mocks.helper.inspectCall).toHaveBeenCalled());
        expect(startupReleased).toBe(false);
        expect((await runtime.status()).calls).toMatchObject([
          { callUUID: "call-1", phase: "closing", carrierMode: "closing" },
        ]);

        if (closure === "native-ended") {
          void mocks.helperParams?.onMessage(incomingCall(6));
        } else {
          mocks.systemRun
            .mockResolvedValueOnce({
              code: 0,
              stdout: "/System/Applications/FaceTime.app/Contents/MacOS/FaceTime\n",
              stderr: "",
            })
            .mockResolvedValueOnce({ code: 0, stdout: "Tue Nov 14 22:13:20 2023\n", stderr: "" })
            .mockResolvedValueOnce({ code: 0, stdout: "", stderr: "" })
            .mockImplementationOnce(async () => {
              inspectProcessAbsence();
              await processAbsence;
              return { code: 1, stdout: "", stderr: "" };
            });
          stop = runtime.stop();
          await processAbsenceInspected;
          expect(startupReleased).toBe(false);
          expect((await runtime.status()).calls).toMatchObject([{ carrierMode: "closing" }]);
          confirmProcessAbsence();
        }

        await vi.waitFor(() => expect(startupReleased).toBe(true));
        await expect(releaseStartup).resolves.toBe(true);
        await vi.waitFor(async () => expect((await runtime.status()).calls).toEqual([]));
        expect(mocks.helper.answerCall).not.toHaveBeenCalled();
        await stop;
      } finally {
        confirmProcessAbsence();
        mocks.helper.inspectCall.mockResolvedValue(completeAbsence());
        await (stop ?? runtime.stop());
      }
      expect(mocks.helper.stop).toHaveBeenCalledOnce();
    },
  );

  it("retains suppression when a surviving helper reports action absence without the carrier", async () => {
    const { runtime, talk } = await startActiveCall(carrierPeer);
    vi.clearAllMocks();
    mocks.helper.connectedSockets = 1;
    mocks.helper.connectedHelperBundles = ["com.apple.FaceTime.FTConversationService"];
    talk.suspendMedia.mockRejectedValueOnce(new Error("local suspension failed"));
    const survivingHelperAbsence = helperResult([{ outcome: "absent", found: false }]);
    mocks.helper.safetyMute.mockResolvedValue(survivingHelperAbsence);
    mocks.helper.leaveCall.mockResolvedValue(survivingHelperAbsence);
    mocks.helper.inspectCall.mockResolvedValue(
      helperResult([{ outcome: "absent", found: false }], false),
    );

    mocks.helperParams?.onDisconnect("com.apple.FaceTime");
    await vi.waitFor(() => expect(mocks.helper.leaveCall).toHaveBeenCalledWith("call-1"));

    expect(talk.suspendMedia).toHaveBeenCalled();
    expect((await runtime.status()).calls).toMatchObject([
      { callUUID: "call-1", carrierHangupPending: true },
    ]);
    expect(mocks.helper.inspectCall).toHaveBeenCalledWith(["call-1"], [4321]);
    expect(talk.close).not.toHaveBeenCalled();

    mocks.helper.connectedSockets = 2;
    mocks.helper.connectedHelperBundles = [
      "com.apple.FaceTime.FTConversationService",
      "com.apple.FaceTime",
    ];
    mocks.helper.inspectCall.mockResolvedValue(completeAbsence());
    mocks.helperParams?.onConnect("com.apple.FaceTime");
    await vi.waitFor(async () => expect((await runtime.status()).calls).toEqual([]));
    expect(mocks.helper.leaveCall).toHaveBeenCalledTimes(2);
    expect(talk.close).toHaveBeenCalledWith("helper-reconnected");
    await runtime.stop();
  });

  it("releases suppression on native disconnected without an ended timestamp", async () => {
    const { runtime, talk } = await startActiveCall();
    mocks.helper.safetyMute.mockResolvedValue(completeAbsence());
    mocks.helper.leaveCall.mockResolvedValue(completeAbsence());
    mocks.helper.inspectCall.mockRejectedValue(new Error("inspection unavailable"));

    await expect(runtime.hangup()).rejects.toThrow("carrier hangup pending");
    expect((await runtime.status()).calls).toMatchObject([{ carrierHangupPending: true }]);
    expect(talk.close).not.toHaveBeenCalled();

    const disconnected = incomingCall(6);
    void mocks.helperParams?.onMessage({
      ...disconnected,
      data: { ...disconnected.data, has_ended: false },
    });
    await vi.waitFor(async () => expect((await runtime.status()).calls).toEqual([]));
    expect(talk.close).toHaveBeenCalledWith("native-ended");
    await runtime.stop();
  });

  it("fences an in-flight unmute before transmission when hangup starts", async () => {
    const talk = createTalkDriver({});
    mocks.startTalk.mockResolvedValueOnce(talk);
    const runtime = await createRuntime();
    const { promise: unmute, resolve: resolveUnmute } = Promise.withResolvers<unknown>();
    mocks.helper.setMuted.mockImplementationOnce(async () => await unmute);
    void mocks.helperParams?.onMessage(incomingCall(1));
    await vi.waitFor(() => expect(mocks.helper.setMuted).toHaveBeenCalledOnce());
    const hangup = runtime.hangup();
    resolveUnmute(
      completeAction({ outcome: "media-configured", muted: false, is_uplink_muted: false }),
    );
    await expect(hangup).resolves.toEqual({ callUUID: "call-1" });
    expect(mocks.helper.startTransmission).not.toHaveBeenCalled();
    expect(mocks.helper.safetyMute).toHaveBeenCalled();
    expect(mocks.helper.leaveCall).toHaveBeenCalled();
    await runtime.stop();
  });

  it("fails closed when any native unmute postcondition is negative", async () => {
    const talk = createTalkDriver({});
    mocks.startTalk.mockResolvedValueOnce(talk);
    mocks.helper.setMuted.mockResolvedValueOnce(
      helperResult([
        { outcome: "media-configured", muted: false, is_uplink_muted: false },
        { outcome: "media-configured", muted: false, is_uplink_muted: true },
      ]),
    );
    const runtime = await createRuntime();

    void mocks.helperParams?.onMessage(incomingCall(1));
    await vi.waitFor(() => expect(mocks.helper.safetyMute).toHaveBeenCalled());
    expect(mocks.helper.startTransmission).not.toHaveBeenCalled();
    expect(mocks.helper.leaveCall).toHaveBeenCalled();
    await vi.waitFor(async () => expect((await runtime.status()).calls).toEqual([]));
    await runtime.stop();
  });

  it("fails closed when answer does not observe a safely muted uplink", async () => {
    const talk = createTalkDriver({});
    mocks.startTalk.mockResolvedValueOnce(talk);
    mocks.helper.answerCall.mockResolvedValueOnce(
      completeAction({ outcome: "answered-muted", muted: true, is_uplink_muted: false }),
    );
    const runtime = await createRuntime();

    void mocks.helperParams?.onMessage(incomingCall());
    await vi.waitFor(() => expect(mocks.helper.leaveCall).toHaveBeenCalled());
    expect(mocks.helper.setMuted).not.toHaveBeenCalled();
    await vi.waitFor(async () => expect((await runtime.status()).calls).toEqual([]));
    await runtime.stop();
  });

  it("retains suppression when the carrier remains alive after force termination", async () => {
    const talk = createTalkDriver({});
    mocks.startTalk.mockResolvedValueOnce(talk);
    const runtime = await createRuntime();
    try {
      void mocks.helperParams?.onMessage(incomingCall(1), carrierPeer);
      await vi.waitFor(() => expect(talk.activate).toHaveBeenCalledOnce());
      mocks.helper.inspectCall.mockRejectedValue(new Error("helper inspection unavailable"));
      mocks.carrierProcessAlive = true;

      await expect(runtime.stop()).rejects.toThrow("safety shutdown failed");
      expect(mocks.systemRun).toHaveBeenCalledWith(["/bin/kill", "-KILL", "4321"], {
        timeoutMs: 500,
      });
      expect(talk.close).not.toHaveBeenCalled();
      expect((await runtime.status()).calls).toMatchObject([
        { carrierMode: "closing", carrierHangupPending: true },
      ]);
    } finally {
      mocks.carrierProcessAlive = false;
      mocks.helper.inspectCall.mockResolvedValue(completeAbsence());
      await runtime.stop();
    }
  });

  it.each([
    {
      name: "retains the authorized pending dial when exact termination fails",
      processExecutable: "/System/Applications/Phone.app/Contents/MacOS/Phone\n",
      rejects: true,
      pendingRemains: true,
    },
    {
      name: "clears the authorized pending dial after exact termination succeeds",
      processExecutable: "/System/Applications/FaceTime.app/Contents/MacOS/FaceTime\n",
      rejects: false,
      pendingRemains: false,
    },
  ])("$name", async ({ processExecutable, rejects, pendingRemains }) => {
    const state = await pendingDialState({ callUUIDAliases: ["approved-call"] });
    mocks.helper.cancelOutgoingCall.mockRejectedValue(new Error("helper cancel unavailable"));
    mocks.helper.findOutgoingCall.mockResolvedValue(pendingDialCarrierResult());
    let processExited = false;
    mocks.systemRun.mockImplementation(async (argv: string[]) => {
      if (argv[0] === "/bin/ps") {
        if (processExited) {
          return { code: 1, stdout: "", stderr: "" };
        }
        return argv.includes("lstart=")
          ? { code: 0, stdout: "Tue Nov 14 22:13:20 2023\n", stderr: "" }
          : { code: 0, stdout: processExecutable, stderr: "" };
      }
      if (argv[0] === "/bin/kill") {
        processExited = true;
      }
      return { code: 0, stdout: "", stderr: "" };
    });
    const runtime = await createRuntime(state);

    if (rejects) {
      await expect(runtime.stop()).rejects.toThrow("outbound FaceTime dial cleanup failed");
    } else {
      await expect(runtime.stop()).resolves.toBeUndefined();
    }
    expect((await state.lookup("active")) !== undefined).toBe(pendingRemains);
    expect(mocks.helper.cancelOutgoingCall).toHaveBeenCalledTimes(2);
    expect(mocks.helper.cancelOutgoingCall).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ dialID: "approved-dial", callUUID: "approved-call" }),
    );
    expect(mocks.helper.findOutgoingCall).toHaveBeenCalledOnce();
    expect(mocks.systemRun).toHaveBeenCalledWith(["/bin/ps", "-p", "4321", "-o", "comm="], {
      timeoutMs: 500,
    });
  });

  it("recovers only the exact persisted pending dial after a gateway restart", async () => {
    const state = await pendingDialState({
      callUUIDAliases: ["provisional-call", "approved-call"],
    });
    const talk = createTalkDriver({});
    mocks.startTalk.mockResolvedValue(talk);
    mocks.helper.findOutgoingCall.mockResolvedValue({
      helpersContacted: 2,
      helperResults: [{ found: true, call_uuid: "approved-call" }, { found: false }],
    });
    const runtime = await createRuntime(state);

    await mocks.helperParams?.onMessage(outgoingCall("manual-call"));
    expect((await runtime.status()).calls).toEqual([]);

    mocks.helperParams?.onConnect("com.apple.FaceTime");
    await mocks.helperParams?.onMessage(
      outgoingCall("approved-call", 1, { dial_id: "approved-dial" }),
    );
    expect(talk.activate).toHaveBeenCalled();
    expect((await runtime.status()).outboundCallPending).toBeUndefined();
    expect(await state.lookup("active")).toBeUndefined();
    await mocks.helperParams?.onMessage(endedCall("provisional-call"));
    expect((await runtime.status()).calls).toEqual([]);
    expect(talk.close).toHaveBeenCalledWith("native-ended");
    await runtime.stop();
  });

  it("cancels and retains a persisted dial fail-closed when restart authorization was removed", async () => {
    const state = await pendingDialState();
    mocks.helper.cancelOutgoingCall.mockRejectedValueOnce(
      new Error("helper could not prove cancellation"),
    );
    mocks.helper.findOutgoingCall.mockResolvedValue({
      helpersContacted: 2,
      helperResults: [{ found: true, call_uuid: "approved-call" }, { found: false }],
    });
    const runtime = await createRuntime(state, ["new-owner@example.com"]);

    await mocks.helperParams?.onMessage(
      outgoingCall("approved-call", 1, { dial_id: "approved-dial" }),
    );

    expect(mocks.helper.cancelOutgoingCall).toHaveBeenCalledOnce();
    expect(mocks.startTalk).not.toHaveBeenCalled();
    expect((await runtime.status()).calls).toEqual([]);
    expect(await state.lookup("active")).toMatchObject({
      callUUID: "approved-call",
      delivery: "cancelling",
    });
    expect(mocks.warn).toHaveBeenCalledWith(
      expect.stringContaining("cancellation remains pending"),
    );

    await mocks.helperParams?.onMessage(endedCall("approved-call", { dial_id: "approved-dial" }));
    expect(await state.lookup("active")).toBeUndefined();
    await runtime.stop();
  });

  it("persists an early pending-dial cancellation until native terminal evidence", async () => {
    const state = await pendingDialState({
      dialID: "cancel-dial",
      delivery: "in-flight",
    });
    mocks.helper.cancelOutgoingCall.mockResolvedValue(pendingDialCancellationResult());
    mocks.startTalk.mockResolvedValue(createTalkDriver({}));
    const runtime = await createRuntime(state);

    await expect(runtime.hangup()).resolves.toEqual({ dialID: "cancel-dial" });
    expect(mocks.helper.cancelOutgoingCall).toHaveBeenCalledOnce();
    expect(await state.lookup("active")).toMatchObject({ delivery: "cancelling" });

    for (const callStatus of [3, 1]) {
      await mocks.helperParams?.onMessage(
        outgoingCall("cancelled-call", callStatus, { dial_id: "cancel-dial" }),
      );
      expect((await runtime.status()).calls).toEqual([]);
      expect(await state.lookup("active")).toMatchObject({ delivery: "cancelling" });
      expect(mocks.startTalk).not.toHaveBeenCalled();
      expect(mocks.helper.setMuted).not.toHaveBeenCalled();
    }

    await mocks.helperParams?.onMessage(endedCall("cancelled-call", { dial_id: "cancel-dial" }));
    expect(await state.lookup("active")).toBeUndefined();
    await runtime.stop();
  });

  it.each([
    { settlement: "reply", error: undefined, expected: "cancelled before helper acknowledgement" },
    {
      settlement: "helper rejection",
      error: new Error("late helper rejection"),
      expected: "late helper rejection",
    },
  ])(
    "preserves pending cancellation after a late start-call $settlement",
    async ({ error, expected }) => {
      const state = createPluginStateKeyedStoreV2ForTests<unknown>(
        "facetime",
        { namespace: "pending-dial", maxEntries: 1, overflowPolicy: "reject-new" },
        { assertCurrent() {} },
      );
      let finishReply = () => {};
      const { promise: helperStarted, resolve: signalHelperStarted } =
        Promise.withResolvers<void>();
      mocks.helper.startCall.mockImplementationOnce(
        () =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            signalHelperStarted();
            finishReply = () =>
              error
                ? reject(error)
                : resolve({
                    call_uuid: "late-call",
                    muted: true,
                    is_uplink_muted: true,
                    transport: incomingCall().data.transport,
                  });
          }),
      );
      mocks.helper.cancelOutgoingCall.mockResolvedValue(pendingDialCancellationResult());
      mocks.helper.findOutgoingCall.mockResolvedValue(pendingDialCarrierResult());
      const runtime = await createRuntime(state);
      const dialing = runtime.dial({ handle: "owner@example.com" });
      const settled = expect(dialing).rejects.toThrow(expected);
      await helperStarted;
      const dialID = (await runtime.status()).outboundCallPending!.dialID;

      await expect(runtime.hangup()).resolves.toEqual({ dialID });
      finishReply();
      await settled;
      expect(await state.lookup("active")).toMatchObject({ delivery: "cancelling", dialID });
      expect((await runtime.status()).calls).toEqual([]);
      expect(mocks.startTalk).not.toHaveBeenCalled();

      await mocks.helperParams?.onMessage(endedCall("late-call", { dial_id: dialID }));
      expect(await state.lookup("active")).toBeUndefined();
      await runtime.stop();
    },
  );
  async function activateCarrierAliases() {
    const talk = createTalkDriver({});
    mocks.startTalk.mockResolvedValueOnce(talk);
    const runtime = await createRuntime();
    const send = (call_uuid = "call-1", call_status = 1) =>
      mocks.helperParams?.onMessage(
        incomingCall(call_status, { call_uuid, conversation_uuid: "shared-conversation" }),
      );
    await send();
    expect(talk.activate).toHaveBeenCalledOnce();
    await send("replacement-call");
    expect(talk.activate).toHaveBeenCalledTimes(2);
    return { talk, runtime, send };
  }

  it("falls back to a retained carrier alias when the current helper owner disappears", async () => {
    const safetyMute = mocks.helper.safetyMute.getMockImplementation()!;
    mocks.helper.safetyMute.mockImplementation(async (callUUID: string) =>
      callUUID === "call-1" ? completeAbsence() : await safetyMute(callUUID),
    );
    mocks.helper.leaveCall.mockImplementation(async (callUUID: string) =>
      callUUID === "replacement-call"
        ? completeAction({ outcome: "termination-requested" })
        : completeAbsence(),
    );
    const { talk, runtime, send } = await activateCarrierAliases();
    await send();
    expect(talk.activate).toHaveBeenCalledTimes(3);
    await expect(runtime.hangup()).resolves.toEqual({ callUUID: "call-1" });

    expect(mocks.helper.safetyMute.mock.calls).toEqual([["call-1"], ["replacement-call"]]);
    expect(mocks.helper.leaveCall).toHaveBeenCalledWith("replacement-call");
    expect((await runtime.status()).calls).toEqual([]);
    await runtime.stop();
  });

  it("ignores an ended event for a stale carrier alias", async () => {
    const { talk, runtime, send } = await activateCarrierAliases();

    await send("call-1", 6);

    expect((await runtime.status()).calls).toHaveLength(1);
    expect(talk.close).not.toHaveBeenCalled();

    await send("replacement-call", 6);
    expect((await runtime.status()).calls).toEqual([]);
    expect(talk.close).toHaveBeenCalledWith("native-ended");
    await runtime.stop();
  });
  it("keeps the latest pending carrier after a cancellation reply without identity", async () => {
    const state = await pendingDialState({ callUUID: "original-call" });
    const reply = Promise.withResolvers<ReturnType<typeof pendingDialCancellationResult>>();
    mocks.helper.cancelOutgoingCall.mockResolvedValue(pendingDialCancellationResult());
    mocks.helper.cancelOutgoingCall.mockImplementationOnce(() => reply.promise);
    const runtime = await createRuntime(state);
    const cancellation = runtime.hangup();
    try {
      await vi.waitFor(() => expect(mocks.helper.cancelOutgoingCall).toHaveBeenCalledOnce());
      await mocks.helperParams?.onMessage(
        {
          event: "ft-outbound-call-identified",
          data: { dial_id: "approved-dial", call_uuid: "replacement-call" },
        },
        { ...carrierPeer, connectionGeneration: 1 },
      );
      reply.resolve(pendingDialCancellationResult());
      await cancellation;
      expect(await state.lookup("active")).toMatchObject({
        delivery: "cancelling",
        callUUID: "replacement-call",
        callUUIDAliases: ["original-call", "replacement-call"],
      });
      await runtime.hangup();
      expect(mocks.helper.cancelOutgoingCall).toHaveBeenLastCalledWith(
        expect.objectContaining({ dialID: "approved-dial", callUUID: "replacement-call" }),
      );
      expect(mocks.startTalk).not.toHaveBeenCalled();
    } finally {
      reply.resolve(pendingDialCancellationResult());
      await cancellation;
      await mocks.helperParams?.onMessage(
        endedCall("replacement-call", { dial_id: "approved-dial" }),
      );
      await runtime.stop();
    }
  });
});
