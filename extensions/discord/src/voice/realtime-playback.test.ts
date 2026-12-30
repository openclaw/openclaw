import type { PassThrough } from "node:stream";
import { finished } from "node:stream/promises";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resamplePcm } from "openclaw/plugin-sdk/realtime-voice";
import type { MockCallSource } from "./manager.e2e.test-support.js";
import { defineDiscordVoiceTests } from "./voice-test-harness.test-support.js";

defineDiscordVoiceTests(
  ({
    expect,
    it,
    vi,
    requireRecord,
    lastMockCall,
    createAudioResourceMock,
    agentCommandMock,
    resolveConfiguredRealtimeVoiceProviderMock,
    resolveVoiceIngressWithParticipantsMock,
    controlRealtimeVoiceAgentRunMock,
    realtimeSessionMock,
    createManager,
    createAgentProxyManager,
    getSessionEntry,
    beginSpeakerTurn,
    getLastAudioPlayer,
    lastAgentCommandArgs,
    lastRealtimeBridgeParams,
    createJoinedAgentProxyFixture,
    emitFinalRealtimeUserTranscript,
    lastAudioResourceInput,
    expectUserMessageIncludes,
    expectUserMessageNotIncludes,
  }) => {
    const ownerConfig = {
      plugins: { enabled: false },
      commands: { ownerAllowFrom: ["user:u-owner"] },
    };

    it("uses agent-proxy realtime voice by default", async () => {
      agentCommandMock.mockResolvedValueOnce({ payloads: [{ text: "agent proxy answer" }] });
      const cfg = {
        auth: { order: { openai: ["openai:codex-cli"] } },
        plugins: { enabled: false },
      };
      const manager = createManager(
        {
          groupPolicy: "open",
          voice: {
            enabled: true,
            model: "openai/gpt-5.5",
            realtime: {
              provider: "openai",
              model: "gpt-realtime-2",
              speakerVoice: "cedar",
              debounceMs: 1,
            },
          },
        },
        undefined,
        cfg,
      );

      const result = await manager.join({ guildId: "g1", channelId: "1001" });

      expect(result.ok).toBe(true);
      const entry = getSessionEntry(manager);
      beginSpeakerTurn(entry);
      const providerOptions = requireRecord(
        lastMockCall(
          resolveConfiguredRealtimeVoiceProviderMock as unknown as MockCallSource,
          "provider resolve",
        )[0],
        "provider resolve options",
      );
      expect(providerOptions.configuredProviderId).toBe("openai");
      expect(providerOptions.defaultModel).toBe("gpt-realtime-2");
      expect(providerOptions.providerConfigOverrides).toEqual({
        model: "gpt-realtime-2",
        voice: "cedar",
      });
      const bridgeParams = lastRealtimeBridgeParams();
      expect(bridgeParams?.cfg).toBe(cfg);
      expect(bridgeParams?.autoRespondToAudio).toBe(false);
      expect(bridgeParams?.tools?.map((tool) => tool.name)).toContain("openclaw_agent_consult");
      expect(bridgeParams?.tools?.map((tool) => tool.name)).toContain("openclaw_agent_control");
      const player = getLastAudioPlayer();
      bridgeParams?.audioSink?.sendAudio(Buffer.alloc(24_000));
      expect(player.play).toHaveBeenCalled();
      const stopCallsBeforeConsult = player.stop.mock.calls.length;

      const consult = bridgeParams?.onToolCall?.(
        {
          itemId: "item-1",
          callId: "call-1",
          name: "openclaw_agent_consult",
          args: { question: "what did I ask?" },
        },
        realtimeSessionMock,
      );
      expect(player.stop).toHaveBeenCalledTimes(stopCallsBeforeConsult);
      await consult;
      expect(realtimeSessionMock.submitToolResult).toHaveBeenCalledExactlyOnceWith("call-1", {
        text: "agent proxy answer",
      });

      const commandArgs = lastAgentCommandArgs();
      expect(commandArgs.model).toBe("openai/gpt-5.5");
      expect(commandArgs.messageProvider).toBe("discord-voice");
      expect(commandArgs.toolsAllow).toBeUndefined();
    });

    it("rejects provider control calls when agent delegation is disabled", async () => {
      const { bridgeParams, entry, manager } = await createJoinedAgentProxyFixture({
        config: { voice: { realtime: { toolPolicy: "none" } } },
      });
      try {
        beginSpeakerTurn(entry);
        await bridgeParams.onToolCall?.(
          {
            itemId: "disabled-control-item",
            callId: "disabled-control",
            name: "openclaw_agent_control",
            args: { text: "cancel", mode: "cancel" },
          },
          realtimeSessionMock,
        );
        expect(controlRealtimeVoiceAgentRunMock).not.toHaveBeenCalled();
        expect(realtimeSessionMock.submitToolResult).toHaveBeenCalledWith("disabled-control", {
          error: 'Tool "openclaw_agent_control" not available',
        });
      } finally {
        await manager.destroy();
      }
    });

    it.each(["reset", "next response"])(
      "does not reuse a playback decision after %s",
      async (boundary) => {
        const { DiscordRealtimePlayback } = await import("./realtime-playback.js");
        const dedupe = vi.spyOn(
          DiscordRealtimePlayback.prototype,
          "suppressDuplicateControlSpeech",
        );
        const { bridgeParams, entry, manager } = await createJoinedAgentProxyFixture({
          cfg: ownerConfig,
        });
        try {
          beginSpeakerTurn(entry, { realAdmission: true });
          bridgeParams.onEvent?.({ direction: "server", type: "response.created" });
          bridgeParams.onTranscript?.("assistant", "Earlier item", false);
          expect(dedupe).not.toHaveBeenCalledWith("Earlier item");
          if (boundary === "reset") {
            bridgeParams.onEvent?.({ direction: "client", type: "session.continuity.reset" });
            bridgeParams.onEvent?.({ direction: "client", type: "session.reconnect.ready" });
          } else {
            bridgeParams.onEvent?.({ direction: "server", type: "response.created" });
          }
          bridgeParams.onTranscript?.("assistant", "New reply", true);
          expect(dedupe).toHaveBeenCalledWith("New reply");
        } finally {
          dedupe.mockRestore();
          await manager.destroy();
        }
      },
    );

    it.each(
      [
        "response.text.done",
        "response.output_text.done",
        "response.output_audio_transcript.done",
      ].flatMap((type) => [0, 4800, 5100].map((elapsed) => ({ type, elapsed }))),
    )(
      "stops standalone control speech only on confirmation ($type at $elapsed ms)",
      async ({ type, elapsed }) => {
        const text = "Cancelled the active OpenClaw run.";
        controlRealtimeVoiceAgentRunMock.mockResolvedValueOnce({
          ok: true,
          mode: "cancel",
          sessionKey: "discord:g1:c1",
          sessionId: "embedded-active",
          active: true,
          queued: false,
          target: "embedded_run",
          message: text,
          speak: true,
          show: true,
          suppress: false,
        });
        const { bridgeParams, entry, manager } = await createJoinedAgentProxyFixture({
          cfg: ownerConfig,
          config: { voice: { realtime: { requireWakeName: false } } },
        });
        const clock = vi.spyOn(Date, "now");
        const start = Date.now();
        clock.mockReturnValue(start);
        try {
          beginSpeakerTurn(entry, { realAdmission: true });
          await emitFinalRealtimeUserTranscript(bridgeParams, "cancel");
          await vi.waitFor(() => expect(controlRealtimeVoiceAgentRunMock).toHaveBeenCalled());
          const before = realtimeSessionMock.handleBargeIn.mock.calls.length;
          bridgeParams.onTranscript?.("assistant", text, false);
          bridgeParams.onTranscript?.("assistant", text, true);
          expect(realtimeSessionMock.handleBargeIn).toHaveBeenCalledTimes(before);
          bridgeParams.onResponseDone?.({ status: "completed" });
          bridgeParams.onEvent?.({ direction: "server", type: "response.created" });
          bridgeParams.audioSink.sendAudio(Buffer.alloc(24000, 1));
          clock.mockReturnValue(start + elapsed);
          bridgeParams.onEvent?.({ direction: "server", type });
          bridgeParams.onTranscript?.("assistant", text, false);
          expect(realtimeSessionMock.handleBargeIn).toHaveBeenCalledTimes(before);
          clock.mockReturnValue(start + (elapsed ? 5250 : 0));
          bridgeParams.onTranscript?.("assistant", text, true);
          expect(realtimeSessionMock.handleBargeIn).toHaveBeenCalledTimes(
            before + (elapsed > 5000 ? 0 : 1),
          );
        } finally {
          clock.mockRestore();
          await manager.destroy();
        }
      },
    );

    it("handles semantic realtime agent-control tool calls in Discord VC", async () => {
      controlRealtimeVoiceAgentRunMock.mockResolvedValueOnce({
        ok: true,
        mode: "steer",
        sessionKey: "discord:g1:c1",
        sessionId: "embedded-active",
        active: true,
        queued: true,
        target: "embedded_run",
        message: "Got it. I steered the active run.",
        speak: true,
        show: true,
        suppress: false,
      });
      const { bridgeParams, entry } = await createJoinedAgentProxyFixture({
        cfg: ownerConfig,
      });
      beginSpeakerTurn(entry, { realAdmission: true });

      await bridgeParams.onToolCall?.(
        {
          itemId: "item-control",
          callId: "call-control",
          name: "openclaw_agent_control",
          args: { text: "revísalo en WebUI", mode: "steer" },
        },
        realtimeSessionMock,
      );

      expect(controlRealtimeVoiceAgentRunMock).toHaveBeenCalledWith({
        assertCurrent: expect.any(Function),
        getToolAuthorityOverlayAsync: expect.any(Function),
        sessionKey: "discord:g1:c1",
        text: "revísalo en WebUI",
        mode: "steer",
      });
      expect(
        await controlRealtimeVoiceAgentRunMock.mock.calls[0]?.[0].getToolAuthorityOverlayAsync?.(),
      ).toMatchObject({
        originatingChannel: "discord",
        messageProvider: "discord-voice",
        agentAccountId: "default",
        senderIsOwner: true,
        traceAuthorized: false,
      });
      expect(realtimeSessionMock.submitToolResult).toHaveBeenCalledWith(
        "call-control",
        expect.objectContaining({ mode: "steer", queued: true }),
      );
    });

    it("rejects a provider control call after speaker admission is revoked", async () => {
      const { bridgeParams, entry, manager } = await createJoinedAgentProxyFixture();
      try {
        beginSpeakerTurn(entry, { realAdmission: true });
        resolveVoiceIngressWithParticipantsMock.mockResolvedValueOnce(null);
        await bridgeParams.onToolCall?.(
          {
            itemId: "revoked",
            callId: "revoked",
            name: "openclaw_agent_control",
            args: { text: "cancel" },
          },
          realtimeSessionMock,
        );
        expect(controlRealtimeVoiceAgentRunMock).not.toHaveBeenCalled();
        expect(realtimeSessionMock.submitToolResult).toHaveBeenCalledWith("revoked", {
          error: expect.stringContaining("authorization changed"),
        });
      } finally {
        await manager.destroy();
      }
    });

    it.each(["reset", "close"] as const)(
      "revokes a pending provider control's effect after %s",
      async (transition) => {
        const { bridgeParams, entry, manager } = await createJoinedAgentProxyFixture({
          cfg: ownerConfig,
        });
        const resume = createDeferred<void>();
        const effect = vi.fn();
        controlRealtimeVoiceAgentRunMock.mockImplementationOnce(async (params) => {
          await resume.promise;
          await params.getToolAuthorityOverlayAsync?.();
          effect();
          return {
            ok: true,
            mode: "cancel",
            sessionKey: params.sessionKey,
            active: true,
            aborted: true,
            message: "Cancelled.",
            speak: true,
            show: true,
            suppress: false,
          };
        });
        let pending: Promise<void> | void = undefined;
        try {
          beginSpeakerTurn(entry, { realAdmission: true });
          pending = bridgeParams.onToolCall?.(
            {
              itemId: "pending",
              callId: "pending",
              name: "openclaw_agent_control",
              args: { text: "cancel" },
            },
            realtimeSessionMock,
          );
          await vi.waitFor(() => expect(controlRealtimeVoiceAgentRunMock).toHaveBeenCalledOnce());
          if (transition === "reset") {
            bridgeParams.onEvent?.({ direction: "client", type: "session.continuity.reset" });
          } else {
            await entry.stop();
          }
          resume.resolve();
          await pending;
          expect(effect).not.toHaveBeenCalled();
          expect(realtimeSessionMock.submitToolResult).not.toHaveBeenCalled();
        } finally {
          resume.resolve();
          await pending;
          await manager.destroy();
        }
      },
    );

    it("keeps the realtime tool callback pending until result delivery completes", async () => {
      let acceptResult = () => {};
      const accepted = new Promise<void>((resolve) => {
        acceptResult = resolve;
      });
      realtimeSessionMock.submitToolResult.mockImplementationOnce(() => accepted);
      const { bridgeParams } = await createJoinedAgentProxyFixture();

      const handled = bridgeParams?.onToolCall?.(
        {
          itemId: "item-unknown",
          callId: "call-unknown",
          name: "unknown_tool",
          args: {},
        },
        realtimeSessionMock,
      );
      if (!handled) {
        throw new Error("expected realtime tool callback promise");
      }
      let settled = false;
      void handled.then(() => {
        settled = true;
      });
      await Promise.resolve();

      expect(realtimeSessionMock.submitToolResult).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);
      acceptResult();
      await handled;
      expect(settled).toBe(true);
    });

    it("does not retry a rejected control result submission as a tool error", async () => {
      realtimeSessionMock.submitToolResult.mockRejectedValueOnce(
        new Error("result delivery failed"),
      );
      const { bridgeParams } = await createJoinedAgentProxyFixture();

      const handled = bridgeParams?.onToolCall?.(
        {
          itemId: "item-control",
          callId: "call-control",
          name: "openclaw_agent_control",
          args: { text: "check this", mode: "steer" },
        },
        realtimeSessionMock,
      );
      if (!handled) {
        throw new Error("expected realtime tool callback promise");
      }

      await expect(handled).rejects.toThrow("result delivery failed");
      expect(realtimeSessionMock.submitToolResult).toHaveBeenCalledTimes(1);
    });

    it("rejects malformed realtime consult tool calls without crashing Discord voice", async () => {
      const { bridgeParams, entry } = await createJoinedAgentProxyFixture();
      beginSpeakerTurn(entry);

      expect(() =>
        bridgeParams?.onToolCall?.(
          {
            itemId: "item-empty-consult",
            callId: "call-empty-consult",
            name: "openclaw_agent_consult",
            args: {},
          },
          realtimeSessionMock,
        ),
      ).not.toThrow();

      expect(agentCommandMock).not.toHaveBeenCalled();
      expect(realtimeSessionMock.submitToolResult).toHaveBeenCalledWith("call-empty-consult", {
        error: "question required",
      });
    });

    it("does not consult the agent again for internal exact speech", async () => {
      agentCommandMock
        .mockResolvedValueOnce({ payloads: [{ text: "already answered" }] })
        .mockResolvedValueOnce({ payloads: [{ text: "direct internal answer" }] });
      const { bridgeParams, entry } = await createJoinedAgentProxyFixture();
      beginSpeakerTurn(entry);
      await emitFinalRealtimeUserTranscript(bridgeParams, "first question");
      beginSpeakerTurn(entry);
      await emitFinalRealtimeUserTranscript(bridgeParams, "second question");
      agentCommandMock.mockClear();

      void bridgeParams?.onToolCall?.(
        {
          itemId: "item-exact",
          callId: "call-exact",
          name: "openclaw_agent_consult",
          args: {
            question: "Should I repeat the previous voice result?",
            context: 'The retained answer was "already answered".',
          },
        },
        realtimeSessionMock,
      );
      void bridgeParams?.onToolCall?.(
        {
          itemId: "item-internal",
          callId: "call-internal",
          name: "openclaw_agent_consult",
          args: {
            question: [
              "Speak this exact OpenClaw answer to the Discord voice channel, without adding, removing, or rephrasing words.",
              'Answer: "direct internal answer"',
            ].join("\n"),
          },
        },
        realtimeSessionMock,
      );

      expect(agentCommandMock).not.toHaveBeenCalled();
      expect(realtimeSessionMock.submitToolResult).toHaveBeenCalledTimes(2);
      expect(realtimeSessionMock.submitToolResult).toHaveBeenCalledWith("call-exact", {
        text: "already answered",
      });
      expect(realtimeSessionMock.submitToolResult).toHaveBeenCalledWith("call-internal", {
        text: "direct internal answer",
      });
    });

    it("creates a fresh realtime output stream after the Discord player idles", async () => {
      const manager = createAgentProxyManager();

      const result = await manager.join({ guildId: "g1", channelId: "1001" });

      expect(result.ok).toBe(true);
      const player = getLastAudioPlayer() as {
        on: ReturnType<typeof vi.fn>;
        play: ReturnType<typeof vi.fn>;
      };
      const bridgeParams = lastRealtimeBridgeParams();

      bridgeParams?.audioSink?.sendAudio(Buffer.alloc(480));
      expect(createAudioResourceMock).not.toHaveBeenCalled();
      expect(player.play).not.toHaveBeenCalled();
      bridgeParams?.onEvent?.({ direction: "server", type: "response.done" });
      expect(createAudioResourceMock).toHaveBeenCalledTimes(1);
      expect(player.play).toHaveBeenCalledTimes(1);
      const firstStream = lastAudioResourceInput() as { writableEnded?: boolean } | undefined;
      await vi.waitFor(() => expect(firstStream?.writableEnded).toBe(true));

      const idleHandler = player.on.mock.calls.find(([event]) => event === "idle")?.[1] as
        | (() => void)
        | undefined;
      expect(idleHandler).toBeTypeOf("function");
      idleHandler?.();

      bridgeParams?.audioSink?.sendAudio(Buffer.alloc(480));
      expect(createAudioResourceMock).toHaveBeenCalledTimes(1);
      expect(player.play).toHaveBeenCalledTimes(1);
      bridgeParams?.onEvent?.({ direction: "server", type: "response.done" });
      expect(createAudioResourceMock).toHaveBeenCalledTimes(2);
      expect(player.play).toHaveBeenCalledTimes(2);
    });

    it("clears stale realtime playback when stream close and player idle do not fire", async () => {
      vi.useFakeTimers();
      try {
        const manager = createAgentProxyManager();

        const result = await manager.join({ guildId: "g1", channelId: "1001" });

        expect(result.ok).toBe(true);
        const player = getLastAudioPlayer();
        const bridgeParams = lastRealtimeBridgeParams();

        bridgeParams?.audioSink?.sendAudio(Buffer.alloc(480));
        bridgeParams?.onEvent?.({ direction: "server", type: "response.done" });
        const stream = lastAudioResourceInput() as PassThrough | undefined;
        stream?.removeAllListeners("close");

        await vi.advanceTimersByTimeAsync(3_009);
        expect(player.stop).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(player.stop).toHaveBeenCalledWith(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([-60_000, 0, 60_000])(
      "keeps the playback watchdog budget after a %i ms wall-clock change",
      async (wallClockShiftMs) => {
        vi.useFakeTimers();
        const wallNow = Date.now;
        let wallClockOffsetMs = 0;
        const nowSpy = vi
          .spyOn(Date, "now")
          .mockImplementation(() => wallNow() + wallClockOffsetMs);
        const manager = createAgentProxyManager();
        try {
          expect((await manager.join({ guildId: "g1", channelId: "1001" })).ok).toBe(true);
          const player = getLastAudioPlayer();
          const bridgeParams = lastRealtimeBridgeParams();

          bridgeParams?.audioSink?.sendAudio(Buffer.alloc(48_000));
          expect(player.play).toHaveBeenCalledOnce();
          wallClockOffsetMs = wallClockShiftMs;
          bridgeParams?.onEvent?.({ direction: "server", type: "response.done" });

          await vi.advanceTimersByTimeAsync(3_999);
          expect(player.stop).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(player.stop).toHaveBeenCalledWith(true);
        } finally {
          await manager.destroy();
          nowSpy.mockRestore();
          vi.useRealTimers();
        }
      },
    );

    it("does not let an old realtime playback watchdog stop a later response", async () => {
      vi.useFakeTimers();
      try {
        const manager = createAgentProxyManager();

        await manager.join({ guildId: "g1", channelId: "1001" });

        const player = getLastAudioPlayer();
        const bridgeParams = lastRealtimeBridgeParams();

        bridgeParams?.audioSink?.sendAudio(Buffer.alloc(480));
        bridgeParams?.onEvent?.({ direction: "server", type: "response.done" });
        const firstStream = lastAudioResourceInput() as PassThrough;
        firstStream.resume();
        await finished(firstStream);
        const idleHandler = player.on.mock.calls.find(([event]) => event === "idle")?.[1];
        idleHandler?.();

        bridgeParams?.audioSink?.sendAudio(Buffer.alloc(480));
        await vi.advanceTimersByTimeAsync(3_010);

        expect(player.stop).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps queued exact speech pending after encoder close until the player idles", async () => {
      vi.useFakeTimers();
      try {
        agentCommandMock
          .mockResolvedValueOnce({ payloads: [{ text: "first answer" }] })
          .mockResolvedValueOnce({ payloads: [{ text: "second answer" }] })
          .mockResolvedValueOnce({ payloads: [{ text: "third answer" }] });
        const manager = createAgentProxyManager();

        await manager.join({ guildId: "g1", channelId: "1001" });
        const player = getLastAudioPlayer();
        const entry = getSessionEntry(manager);
        const bridgeParams = lastRealtimeBridgeParams();

        beginSpeakerTurn(entry);
        bridgeParams?.onTranscript?.("user", "first question", true);
        await vi.advanceTimersByTimeAsync(260);
        await vi.waitFor(() => expectUserMessageIncludes("first answer"));
        bridgeParams?.audioSink?.sendAudio(Buffer.alloc(480));

        beginSpeakerTurn(entry);
        bridgeParams?.onTranscript?.("user", "second question", true);
        await vi.advanceTimersByTimeAsync(260);
        expectUserMessageNotIncludes("second answer");

        bridgeParams?.onEvent?.({ direction: "server", type: "response.done" });
        const firstStream = lastAudioResourceInput() as PassThrough;
        firstStream.resume();
        await finished(firstStream);

        await vi.advanceTimersByTimeAsync(1_510);
        expectUserMessageNotIncludes("second answer");

        const idleHandler = player.on.mock.calls.find(([event]) => event === "idle")?.[1] as
          | (() => void)
          | undefined;
        idleHandler?.();
        await vi.waitFor(() => expectUserMessageIncludes("second answer"));
        beginSpeakerTurn(entry);
        bridgeParams?.onTranscript?.("user", "third question", true);
        await vi.advanceTimersByTimeAsync(260);
        expectUserMessageNotIncludes("third answer");
      } finally {
        vi.useRealTimers();
      }
    });

    it("prebuffers realtime output before starting Discord playback", async () => {
      const { bridgeParams, player } = await createJoinedAgentProxyFixture();

      for (let index = 0; index < 49; index += 1) {
        bridgeParams?.audioSink?.sendAudio(Buffer.alloc(480));
      }

      expect(createAudioResourceMock).not.toHaveBeenCalled();
      expect(player.play).not.toHaveBeenCalled();

      bridgeParams?.audioSink?.sendAudio(Buffer.alloc(480));

      expect(createAudioResourceMock).toHaveBeenCalledTimes(1);
      expect(player.play).toHaveBeenCalledTimes(1);
      bridgeParams?.onEvent?.({ direction: "server", type: "response.done" });
    });

    it("drains a complete 6.8-second provider burst in order after backpressure and response completion", async () => {
      const { bridgeParams, manager, player } = await createJoinedAgentProxyFixture();
      const source = Array.from({ length: 17 }, (_, index) => Buffer.alloc(19_200, index));
      for (const chunk of source) {
        bridgeParams.audioSink.sendAudio(chunk);
      }
      const mono = resamplePcm(Buffer.concat(source), 24_000, 48_000);
      const expected = Buffer.alloc(mono.length * 2);
      for (let offset = 0; offset < mono.length; offset += 2) {
        expected.writeInt16LE(mono.readInt16LE(offset), offset * 2);
        expected.writeInt16LE(mono.readInt16LE(offset), offset * 2 + 2);
      }
      const output = lastAudioResourceInput() as PassThrough;
      expect(player.stop).not.toHaveBeenCalled();
      expect(realtimeSessionMock.handleBargeIn).not.toHaveBeenCalled();

      bridgeParams.onResponseDone?.({ status: "completed" });
      const received: Buffer[] = [];
      output.on("data", (chunk: Buffer) => received.push(chunk));
      await finished(output);

      expect(Buffer.concat(received).equals(expected)).toBe(true);
      expect(player.play).toHaveBeenCalledOnce();
      expect(player.stop).not.toHaveBeenCalled();
      expect(realtimeSessionMock.handleBargeIn).not.toHaveBeenCalled();
      await manager.leave({ guildId: "g1" });
    });

    it("does not let a cancelled response's drain resume or end a later response", async () => {
      const { bridgeParams, manager, player } = await createJoinedAgentProxyFixture();
      for (let index = 0; index < 17; index += 1) {
        bridgeParams.audioSink.sendAudio(Buffer.alloc(19_200));
      }
      const oldStream = lastAudioResourceInput() as PassThrough;

      bridgeParams.onResponseDone?.({ status: "cancelled" });
      bridgeParams.audioSink.sendAudio(Buffer.alloc(24_000));
      const nextStream = lastAudioResourceInput() as PassThrough;
      expect(nextStream).not.toBe(oldStream);
      oldStream?.emit("drain");
      await Promise.resolve();

      expect(nextStream?.destroyed).toBe(false);
      expect(nextStream?.writableEnded).toBe(false);
      expect(player.stop).toHaveBeenCalledOnce();
      expect(player.play).toHaveBeenCalledTimes(2);
      expect(realtimeSessionMock.handleBargeIn).not.toHaveBeenCalled();
      await manager.leave({ guildId: "g1" });
    });

    it.each(["before", "after"] as const)(
      "releases queued speech after an encoder failure %s provider completion",
      async (ordering) => {
        agentCommandMock
          .mockResolvedValueOnce({ payloads: [{ text: "first answer" }] })
          .mockResolvedValueOnce({ payloads: [{ text: "second answer" }] })
          .mockResolvedValueOnce({ payloads: [{ text: "third answer" }] });
        const { bridgeParams, entry, manager, player } = await createJoinedAgentProxyFixture();
        try {
          beginSpeakerTurn(entry);
          await emitFinalRealtimeUserTranscript(bridgeParams, "first question");
          bridgeParams.audioSink.sendAudio(Buffer.alloc(24_000));
          beginSpeakerTurn(entry);
          await emitFinalRealtimeUserTranscript(bridgeParams, "second question");
          expectUserMessageNotIncludes("second answer");
          if (ordering === "after") {
            bridgeParams.onResponseDone?.({ status: "completed" });
          }
          const interruptionsBeforeFailure = realtimeSessionMock.handleBargeIn.mock.calls.length;

          const output = lastAudioResourceInput() as PassThrough;
          output.destroy(new Error("encoder failed"));
          await vi.waitFor(() => expect(player.stop).toHaveBeenCalledWith(true));

          if (ordering === "before") {
            expectUserMessageNotIncludes("second answer");
            bridgeParams.onResponseDone?.({ status: "completed" });
            bridgeParams.onEvent?.({ direction: "server", type: "response.done" });
          }
          expectUserMessageIncludes("second answer");
          beginSpeakerTurn(entry);
          await emitFinalRealtimeUserTranscript(bridgeParams, "third question");
          expectUserMessageNotIncludes("third answer");
          expect(realtimeSessionMock.handleBargeIn).toHaveBeenCalledTimes(
            interruptionsBeforeFailure,
          );
        } finally {
          await manager.destroy();
        }
      },
    );

    it.each(["before-cancelled", "before-legacy-done", "after-completed"] as const)(
      "releases exact speech when the provider clears audio %s",
      async (ordering) => {
        agentCommandMock
          .mockResolvedValueOnce({ payloads: [{ text: "first answer" }] })
          .mockResolvedValueOnce({ payloads: [{ text: "second answer" }] })
          .mockResolvedValueOnce({ payloads: [{ text: "third answer" }] });
        const { bridgeParams, entry, manager } = await createJoinedAgentProxyFixture();
        try {
          beginSpeakerTurn(entry);
          await emitFinalRealtimeUserTranscript(bridgeParams, "first question");
          bridgeParams.audioSink.sendAudio(Buffer.alloc(24_000));
          beginSpeakerTurn(entry);
          await emitFinalRealtimeUserTranscript(bridgeParams, "second question");
          expectUserMessageNotIncludes("second answer");

          if (ordering === "after-completed") {
            bridgeParams.onResponseDone?.({ status: "completed" });
          }
          bridgeParams.audioSink.clearAudio?.();
          if (ordering === "before-cancelled") {
            bridgeParams.onResponseDone?.({ status: "cancelled" });
            bridgeParams.onEvent?.({ direction: "server", type: "response.done" });
          } else if (ordering === "before-legacy-done") {
            bridgeParams.onEvent?.({ direction: "server", type: "response.done" });
          }

          expectUserMessageIncludes("second answer");
          beginSpeakerTurn(entry);
          await emitFinalRealtimeUserTranscript(bridgeParams, "third question");
          expectUserMessageNotIncludes("third answer");
        } finally {
          await manager.destroy();
        }
      },
    );

    it.each([
      { status: "failed" as const, responseId: "response-1", message: "provider failed" },
      {
        status: "incomplete" as const,
        responseId: "response-1",
        reason: "max_output_tokens",
        message: "provider response incomplete",
      },
      { status: "cancelled" as const, responseId: "response-1", reason: "client_cancelled" },
    ])("retires a $status response and plays a later response", async (outcome) => {
      const { bridgeParams, manager, player } = await createJoinedAgentProxyFixture();

      bridgeParams.onEvent?.({
        direction: "server",
        type: "response.created",
        responseId: outcome.responseId,
      });
      bridgeParams.audioSink.sendAudio(Buffer.alloc(480));
      bridgeParams.onResponseDone?.(outcome);
      bridgeParams.onEvent?.({
        direction: "server",
        responseId: outcome.responseId,
        type: "response.done",
      });

      expect(manager.status()).toHaveLength(1);
      expect(realtimeSessionMock.close).not.toHaveBeenCalled();
      expect(player.stop).not.toHaveBeenCalled();

      bridgeParams.onEvent?.({
        direction: "server",
        type: "response.created",
        responseId: "response-2",
      });
      bridgeParams.audioSink.sendAudio(Buffer.alloc(480));
      bridgeParams.onResponseDone?.({ status: "completed", responseId: "response-2" });
      bridgeParams.onEvent?.({
        direction: "server",
        responseId: "response-2",
        type: "response.done",
      });

      expect(createAudioResourceMock).toHaveBeenCalledOnce();
      expect(player.play).toHaveBeenCalledOnce();
      expect(manager.status()).toHaveLength(1);
    });

    it("discards prebuffered realtime output when the response is cancelled", async () => {
      const { bridgeParams, player } = await createJoinedAgentProxyFixture();

      bridgeParams?.audioSink?.sendAudio(Buffer.alloc(480));
      bridgeParams?.onEvent?.({ direction: "server", type: "response.cancelled" });

      expect(createAudioResourceMock).not.toHaveBeenCalled();
      expect(player.play).not.toHaveBeenCalled();
      expect(player.stop).not.toHaveBeenCalled();

      bridgeParams?.audioSink?.sendAudio(Buffer.alloc(480));
      bridgeParams?.onResponseDone?.({
        status: "cancelled",
        reason: "client_cancelled",
      });

      expect(createAudioResourceMock).not.toHaveBeenCalled();
      expect(player.play).not.toHaveBeenCalled();
      expect(player.stop).not.toHaveBeenCalled();
    });
  },
);
