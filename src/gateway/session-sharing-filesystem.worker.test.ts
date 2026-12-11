import { expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { observeMainThreadFs } from "../test-utils/main-thread-fs-spies.test-support.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import type { SessionActivitySummaryService } from "./session-activity-summaries.js";
import {
  createActivityRecapSessionFixture,
  recapRpc,
  scope,
  target,
} from "./session-activity-summaries.test-support.js";

function request(cfg: OpenClawConfig) {
  const ensure = vi.fn<SessionActivitySummaryService["ensure"]>(async () => ({
    state: "unavailable",
  }));
  const context = createDirectChatContext({
    getRuntimeConfig: () => cfg,
    sessionActivitySummaries: {
      ensure,
      beginCompletion: async () => undefined,
    },
  });
  return { ...recapRpc("sessions.activitySummary.ensure", context), ensure };
}

it("prepares activity-summary sharing facts without synchronous request-thread filesystem work", async () => {
  const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
  const state = await createActivityRecapSessionFixture(cfg);
  try {
    const rpc = request(cfg);
    const stackTraceLimit = Error.stackTraceLimit;
    // Include the shared recorder's extra capture frame.
    Error.stackTraceLimit = 51;
    const observation = observeMainThreadFs();
    try {
      await rpc.invoke({ sessions: [target] });
    } finally {
      observation[Symbol.dispose]();
      Error.stackTraceLimit = stackTraceLimit;
    }
    expect(rpc.respond).toHaveBeenCalledExactlyOnceWith(true, {
      sessions: [{ ...target, activitySummary: { state: "unavailable", canEnsure: true } }],
    });
    expect(rpc.ensure).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining(target),
      expect.objectContaining({ sessionId: scope.sessionId }),
    );
    expect(
      observation
        .stacks()
        .filter(({ stack }) => /session-sharing-(?:preparation|facts-read)/.test(stack)),
    ).toEqual([]);
  } finally {
    clearRuntimeConfigSnapshot();
    await state.cleanup();
  }
});

it("rejects a mixed valid and missing recap batch before any ensure work", async () => {
  const cfg: OpenClawConfig = { agents: { entries: { main: {} } } };
  const state = await createActivityRecapSessionFixture(cfg);
  try {
    const rpc = request(cfg);
    await rpc.invoke({ sessions: [target, { key: "agent:main:missing", agentId: "main" }] });
    expect(rpc.respond).toHaveBeenCalledExactlyOnceWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
    expect(rpc.ensure).not.toHaveBeenCalled();
  } finally {
    clearRuntimeConfigSnapshot();
    await state.cleanup();
  }
});
