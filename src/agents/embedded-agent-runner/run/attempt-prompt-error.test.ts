import { beforeEach, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  isSessionsYieldAbortError: vi.fn(() => false),
  markYieldAborted: vi.fn(),
  sendCustomMessage: vi.fn(async () => undefined),
  stripSessionsYieldArtifacts: vi.fn(),
  waitForEmbeddedAbortSettle: vi.fn(async () => undefined),
  withOwnedTranscriptWrite: vi.fn(async (operation: () => unknown) => await operation()),
}));

vi.mock("./attempt-sessions-yield.js", () => ({
  isSessionsYieldAbortError: hoisted.isSessionsYieldAbortError,
  stripSessionsYieldArtifacts: hoisted.stripSessionsYieldArtifacts,
}));
vi.mock("./attempt-subscription-cleanup.js", () => ({
  waitForEmbeddedAbortSettle: hoisted.waitForEmbeddedAbortSettle,
}));

import { SessionManager } from "../../sessions/session-manager.js";
import { handleEmbeddedAttemptPromptError as handleError } from "./attempt-prompt-submit.js";

type PromptErrorInput = Parameters<typeof handleError>[0];

function createInput(overrides: Partial<PromptErrorInput>): PromptErrorInput {
  return {
    activeSession: {
      sendCustomMessage: hoisted.sendCustomMessage,
      sessionManager: SessionManager.inMemory(),
    },
    attempt: { runId: "run-1", sessionId: "session-1" },
    error: new Error("prompt failed"),
    markYieldAborted: hoisted.markYieldAborted,
    withOwnedTranscriptWrite: hoisted.withOwnedTranscriptWrite,
    yieldAbortSettled: null,
    yieldDetected: false,
    yieldMessage: null,
    ...overrides,
  } as PromptErrorInput;
}

beforeEach(() => vi.resetAllMocks());

it("returns a provider failure as the prompt failure", async () => {
  const error = new Error("provider failed");
  await expect(handleError(createInput({ error }))).resolves.toEqual({
    promptFailure: { error, source: "prompt" },
  });
});

it("persists yield handoff context without displaying it or triggering a turn", async () => {
  hoisted.isSessionsYieldAbortError.mockReturnValue(true);
  await expect(
    handleError(createInput({ yieldDetected: true, yieldMessage: "wait for follow-up" })),
  ).resolves.toEqual({});
  expect(hoisted.sendCustomMessage).toHaveBeenCalledWith(
    {
      customType: "openclaw.sessions_yield",
      content:
        "wait for follow-up\n\n[Context: The previous turn ended intentionally via sessions_yield while waiting for a follow-up event.]",
      display: false,
      details: { source: "sessions_yield", message: "wait for follow-up" },
    },
    { triggerTurn: false },
  );
});

it("marks yield state before fallible abort settlement", async () => {
  const recoveryError = new Error("recovery failed");
  let marked = false;
  hoisted.isSessionsYieldAbortError.mockReturnValue(true);
  hoisted.waitForEmbeddedAbortSettle.mockImplementationOnce(async () => {
    expect(marked).toBe(true);
    throw recoveryError;
  });

  const input = createInput({
    markYieldAborted: () => {
      marked = true;
    },
    yieldDetected: true,
  });
  await expect(handleError(input)).rejects.toBe(recoveryError);
});
