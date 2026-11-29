import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { FailoverError } from "../failover-error.js";
import { cliFailedProgressItemId } from "./assistant-identity.js";
import { runCliRecovery } from "./cli-run-recovery.js";
import { attachCliFailedTurnProgress } from "./failed-turn-progress.js";
import { cliBackendLog } from "./log.js";

const persistCliAssistantTranscript = vi.hoisted(() => vi.fn(async () => ({ owned: true })));
vi.mock("./cli-run-transcript.js", () => ({ persistCliAssistantTranscript }));

afterEach(() => {
  vi.restoreAllMocks();
  persistCliAssistantTranscript.mockClear();
});

const weeklyLimit = "You've hit your weekly limit · resets Dec 4 at 2am (Europe/Warsaw)";

async function failTerminally(progress?: string) {
  vi.spyOn(cliBackendLog, "warn").mockImplementation(() => {});
  const context = buildPreparedCliRunContext({ runId: "run-limit", sessionKey: "agent:main:main" });
  const error = attachCliFailedTurnProgress(
    new FailoverError(weeklyLimit, { reason: "rate_limit", provider: "claude-cli" }),
    progress === undefined ? null : { failedTurnProgressText: progress },
  );
  const onTerminalFailure = vi.fn(async () => {});
  await expect(
    runCliRecovery({
      context,
      executeAttempt: async () => {
        throw error;
      },
      finishAttempt: async () => ({ meta: { durationMs: 0 } }),
      finishDeliveredFailure: async () => undefined,
      onTerminalFailure,
    }),
  ).rejects.toBe(error);
  expect(onTerminalFailure).toHaveBeenCalledWith(error);
  return context;
}

describe("cli-run-recovery failed-turn progress", () => {
  it("records narration streamed before a terminal usage-limit failure", async () => {
    const context = await failTerminally("Server bought.\n\nForgejo is up.");

    expect(persistCliAssistantTranscript).toHaveBeenCalledOnce();
    expect(persistCliAssistantTranscript).toHaveBeenCalledWith({
      runParams: context.params,
      text: `Server bought.\n\nForgejo is up.\n\n[Turn interrupted before a final reply: ${weeklyLimit}]`,
      modelId: context.modelId,
      stopReason: "aborted",
      idempotencyKey: cliFailedProgressItemId("run-limit", context.modelId),
    });
  });

  it("records nothing when the attempt streamed no progress", async () => {
    await failTerminally();
    expect(persistCliAssistantTranscript).not.toHaveBeenCalled();
  });
});
