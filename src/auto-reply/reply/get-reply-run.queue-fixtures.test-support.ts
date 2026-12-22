import { expectDefined } from "@openclaw/normalization-core";
import { expect, vi } from "vitest";
import { createReplyOperation } from "../../sessions/session-controller.js";
import * as sessionQueries from "../../sessions/session-controller.queries.js";
import { runReplyAgent } from "./agent-runner-run.js";
import { activatePreparedRun } from "./get-reply-run.test-support.js";
import { drainFormattedSystemEvents } from "./session-system-events.js";
export async function embeddedRuntime() {
  return vi.mocked(await import("../../agents/embedded-agent.runtime.js"));
}

export async function useQueueMode(mode: "steer" | "collect" | "interrupt" | "followup") {
  const { resolveQueueSettings } = await import("./queue/settings-runtime.js");
  vi.mocked(resolveQueueSettings).mockReturnValueOnce({ mode });
}

export function createOperation(
  sessionId: string,
  overrides: Partial<Parameters<typeof createReplyOperation>[0]> = {},
) {
  return createReplyOperation({
    sessionId,
    sessionKey: "session-key",
    resetTriggered: false,
    ...overrides,
  });
}

export async function prepareActiveQueue(
  mode: "steer" | "collect" | "interrupt" | "followup",
  overrides?: Partial<Parameters<typeof createReplyOperation>[0]>,
) {
  const operation = overrides
    ? createOperation("active-session", overrides)
    : activatePreparedRun();
  if (overrides) {
    operation.setPhase("running");
  }
  const queueSettings = await import("./queue/settings-runtime.js");
  const runtime = await embeddedRuntime();
  vi.mocked(queueSettings.resolveQueueSettings).mockReturnValueOnce({
    mode,
    debounceMs: 500,
    cap: 20,
    dropPolicy: "summarize",
  });
  vi.mocked(sessionQueries.resolveActiveSessionRunId)
    .mockReturnValueOnce("active-session")
    .mockReturnValueOnce("active-session");
  vi.mocked(sessionQueries.isSessionRunActive).mockReturnValueOnce(true);
  return { runtime, operation };
}

export async function useActualSystemEventDrain() {
  const actual = await vi.importActual<typeof import("./session-system-events.js")>(
    "./session-system-events.js",
  );
  vi.mocked(drainFormattedSystemEvents).mockImplementation(actual.drainFormattedSystemEvents);
}

export function requireRunReplyAgentCall(index = 0) {
  return expectDefined(
    vi.mocked(runReplyAgent).mock.calls.at(index)?.[0],
    `runReplyAgent call ${index}`,
  );
}

export function expectTurnText(call: ReturnType<typeof requireRunReplyAgentCall>, text: string) {
  expect(call).toMatchObject({
    commandBody: text,
    transcriptCommandBody: text,
    followupRun: { prompt: text, transcriptPrompt: text },
  });
}
