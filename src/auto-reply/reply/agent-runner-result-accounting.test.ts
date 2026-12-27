import { expect, it, vi } from "vitest";
import * as modelsConfig from "../../agents/models-config-state.js";
import type { SessionEntry } from "../../config/sessions.js";
import {
  retireSessionControllerInput,
  submitSessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import {
  createDefaults,
  createSettledExecution,
  createTurn,
} from "./followup-delivery.test-helpers.js";

const storePath = "/synthetic/accounting/sessions.sqlite";

// mock-isolation: Queue accounting uses a fixed context limit without the process-wide model cache.
vi.mock("../../agents/context.js", () => ({
  resolveContextTokensForModel: () => 200_000,
}));

vi.mock("./reply-usage-state.js", () => ({
  buildReplyUsageState: () => ({}),
  recordReplyUsageState: vi.fn(),
}));

import { accountFollowupTurn } from "./agent-runner-result-accounting.js";

function createParams(compacted: boolean): Parameters<typeof accountFollowupTurn>[0] {
  const entry: SessionEntry = {
    sessionId: compacted ? "next-session" : "session",
    updatedAt: 1,
    authProfileOverride: "openai:work",
  };
  const turn = createTurn({
    session: {
      kind: "session",
      key: "main",
      storePath,
      current: () => entry,
      publish: () => {},
    },
  });
  const execution = createSettledExecution();
  execution.outcome.autoCompactionCount = compacted ? 1 : 0;
  execution.outcome.resolved = { provider: "openai", model: "gpt-4o" };
  return {
    turn,
    defaults: createDefaults(async () => {}),
    execution: {
      commentaryPayloadsEnabled: false,
      execution,
      runStartedAt: 1,
      sessionCtx: {},
      pendingToolTasks: new Set(),
      progress: { drain: async () => {} },
    },
  };
}

it.each([false, true])(
  "keeps queued model and account choices when a backup answers (compacted: %s)",
  async (compacted) => {
    using preparation = vi.spyOn(modelsConfig, "captureModelsJsonCostSource");
    const params = createParams(compacted);
    const queued = createTurn().queued;
    const selection = {
      provider: "anthropic",
      model: compacted ? "new-selection" : "claude",
      modelOverrideSource: "user" as const,
      authProfileId: "anthropic:chosen",
      authProfileIdSource: "user" as const,
      requestedRouteResolution: "resolved" as const,
    };
    Object.assign(queued.run, selection);
    const input = submitSessionControllerInput("main", queued, { mode: "followup" }, { storePath });
    try {
      input.payload = "ready";
      input.phase = "waiting";
      const result = await accountFollowupTurn(params);
      expect(result?.fallbackTransition.stateChanged).toBe(true);
      expect(queued.run).toMatchObject({
        ...selection,
        sessionId: compacted ? "next-session" : "session",
      });
      expect(preparation).not.toHaveBeenCalled();
    } finally {
      retireSessionControllerInput(input);
    }
  },
);
