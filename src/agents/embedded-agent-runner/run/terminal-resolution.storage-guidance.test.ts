import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveCronPayloadOutcome } from "../../../cron/isolated-agent/helpers.js";
import { decodePostgresError } from "../../../infra/postgres-sync/protocol.js";
import { classifyGatewayStorageFailure } from "../../../infra/sqlite-error-diagnostics.js";
import { SqliteWorkerError } from "../../../infra/sqlite-worker-contract.js";
import { resetGeneratedMediaTaskActivityForTests } from "../../media-generation-activity.test-support.js";
import { resolveEmbeddedRunTerminal } from "./terminal-resolution.js";
import {
  expectComplete,
  makeTerminalInput,
  textAssistant,
} from "./terminal-resolution.test-support.js";

vi.mock("./auth-profile-success.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profile-success.js")>()),
  markEmbeddedRunAuthProfileSuccess: vi.fn(),
  reportEmbeddedRunSuccessfulAuthBinding: vi.fn(),
}));

describe("terminal resolution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetGeneratedMediaTaskActivityForTests();
  });

  it.each([
    [new SqliteWorkerError("private rollback diagnostic", "unavailable"), "unavailable"],
    [
      new SqliteWorkerError("private native diagnostic", "outcome-unknown"),
      "session_actor_reconciliation",
    ],
    [
      decodePostgresError({ name: "error", message: "private native diagnostic", code: "57014" }),
      "57014",
    ],
  ] as const)(
    "preserves storage guidance through the terminal result and cron (%s)",
    async (error, code) => {
      const input = makeTerminalInput({
        assistant: textAssistant("Completed-looking partial answer."),
        attemptOverrides: {
          terminal: { kind: "failed", source: "prompt", error },
          replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
        },
        payloadsWithToolMedia: [],
      });
      expect(classifyGatewayStorageFailure(error)).toBe(code);
      const resolved = await resolveEmbeddedRunTerminal(input);
      expectComplete(resolved);
      expect(resolved.result.meta.error).toMatchObject({
        kind: "incomplete_turn",
        fallbackSafe: false,
      });
      expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
      expect(resolved.result.payloads).toHaveLength(1);
      expect(resolved.result.payloads?.[0]).toMatchObject({ isError: true });
      const cron = resolveCronPayloadOutcome({
        payloads: resolved.result.payloads ?? [],
        runLevelError: resolved.result.meta.error,
        finalAssistantVisibleText: resolved.result.meta.finalAssistantVisibleText,
        terminalReplyDisposition: resolved.result.meta.terminalReply?.disposition,
      });
      expect(cron.hasFatalErrorPayload).toBe(true);
      for (const text of [
        resolved.result.meta.error?.message,
        ...(resolved.result.payloads ?? []).map((payload) => payload.text),
        cron.summary,
        cron.embeddedRunError,
        ...cron.deliveryPayloads.map((p) => p.text),
      ]) {
        expect(text).toMatch(/check|reopen|retry/i);
        expect(text).toMatch(code === "57014" ? /cancel/i : /confirm|saved/i);
      }
    },
  );
});
