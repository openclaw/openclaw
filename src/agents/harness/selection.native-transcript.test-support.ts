import { expect, it, vi } from "vitest";
import type { TranscriptTurnAdmission } from "../../config/sessions/transcript-entry-anchor.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import { runAgentHarnessAttempt } from "./selection.js";
import { createAttemptResult } from "./selection.test-support.js";
import type { AgentHarness } from "./types.js";

export function registerNativeTranscriptHandoffCases({
  createAttemptParams,
  registerHarness,
  createTranscriptRecorder,
}: {
  createAttemptParams: () => EmbeddedRunAttemptParams;
  registerHarness: (overrides: Partial<AgentHarness>) => AgentHarness;
  createTranscriptRecorder: (receipt: TranscriptTurnAdmission) => UserTurnTranscriptRecorder;
}): void {
  it.each(["current", "missing receipt", "other session", "other store", "other target"] as const)(
    "admits native dispatch only for the bound transcript: %s",
    async (kind) => {
      const attempt = createAttemptParams();
      const sessionKey = "agent:main:session-1";
      const target = {
        agentId: "main",
        sessionId: attempt.sessionId,
        sessionKey,
        storePath: "/state/current.sqlite",
      };
      const receipt: TranscriptTurnAdmission = {
        ...target,
        sessionId: kind === "other session" ? "replaced-session" : target.sessionId,
        storePath: kind === "other store" ? "/state/other.sqlite" : target.storePath,
        generation: "fixture-generation",
        role: "user",
        logicalTurnId: "turn",
        entryId: "prompt-entry",
        rawSeq: 1,
        effectiveParentId: null,
        activeMessagePosition: 0,
      };
      const runAttempt = vi.fn(async () => createAttemptResult(attempt.sessionId));
      registerHarness({
        id: "antigravity-native",
        interruptedRestartRecovery: "explicit-resume",
        runAttempt,
      });
      attempt.agentHarnessRuntimeOverride = "antigravity-native";
      attempt.sessionTarget =
        kind === "other target" ? { ...target, sessionId: "replaced-target" } : target;
      if (kind !== "missing receipt") {
        attempt.userTurnTranscriptRecorder = createTranscriptRecorder(receipt);
      }
      if (kind === "current") {
        await expect(runAgentHarnessAttempt(attempt)).resolves.toMatchObject({
          sessionIdUsed: attempt.sessionId,
        });
        expect(runAttempt).toHaveBeenCalledOnce();
      } else {
        await expect(runAgentHarnessAttempt(attempt)).rejects.toThrow(
          "needs the current OpenClaw transcript",
        );
        expect(runAttempt).not.toHaveBeenCalled();
      }
    },
  );
}
