import { describe, expect, it, vi } from "vitest";
import { bindAcceptedVoiceCallProvider } from "./accepted-call-work.js";
import { withVoiceCallLocalAcceptedWorkForTest } from "./accepted-call-work.test-support.js";
import { createVoiceCallCommandService } from "./command-service.js";
import { createManagerHarness } from "./manager.test-harness.js";
import type { VoiceCallRuntime } from "./runtime.js";

describe("voice call command service realtime control", () => {
  it("binds steering to the requester and active call, and keeps guidance for consults", async () => {
    await withVoiceCallLocalAcceptedWorkForTest(async (local) => {
      const { manager, provider, config } = await createManagerHarness({
        realtime: { enabled: true },
      });
      bindAcceptedVoiceCallProvider({ owner: local.acceptedCalls, manager, provider, config });
      const { callId } = await local.acceptedCalls.preparePlacement((acceptedPlacement) =>
        manager.initiateCall("+15550002222", undefined, {
          acceptedPlacement,
          mode: "conversation",
          requesterSessionKey: "agent:main:owner",
        }),
      );
      const call = manager.getCall(callId)!;
      const speakRealtime = vi.fn(() => ({ success: true }));
      const runtime = {
        config,
        manager,
        webhookServer: { speakRealtime },
      } as unknown as VoiceCallRuntime;
      const commands = createVoiceCallCommandService(
        async () => runtime,
        async () => local.acceptedCalls,
      );
      await expect(
        commands.steer({
          callId,
          message: "Ask for Tuesday",
          requesterSessionKey: "agent:main:stranger",
        }),
      ).rejects.toThrow("requester");
      await expect(
        commands.steer({
          callId: "call-2",
          message: "Ask for Tuesday",
          requesterSessionKey: "agent:main:owner",
        }),
      ).rejects.toThrow("Call not found");
      expect(speakRealtime).not.toHaveBeenCalled();
      await expect(
        commands.steer({
          callId,
          message: "Ask for Tuesday",
          requesterSessionKey: "agent:main:owner",
          mode: "guidance",
        }),
      ).resolves.toEqual({ success: true });
      expect(call.metadata?.ownerInstructions).toEqual(["Ask for Tuesday"]);
      expect(speakRealtime).toHaveBeenCalledWith(
        callId,
        expect.stringContaining("Ask for Tuesday"),
      );
      call.state = "completed";
      await expect(commands.steer({ callId, message: "Too late", operator: true })).rejects.toThrow(
        "reconcile its existing settlement obligations without redial",
      );
      expect(speakRealtime).toHaveBeenCalledTimes(1);
    });
  });
});
