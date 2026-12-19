import path from "node:path";
import { afterAll, afterEach, expect, it } from "vitest";
import { cancelGoalWaitTimer, disposeGoalWaitTimers } from "../auto-reply/reply/goal-wait.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadSessionEntry, upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { resolveCronAgentSessionKey } from "./isolated-agent/session-key.js";
import { createCronScriptRuntimeFixture as createCronScriptRuntime } from "./trigger-script.test-helpers.js";

const tempDirs = useSessionStoreTempDirs(
  (cleanup) => afterAll(cleanup),
  "openclaw-cron-goal-wait-",
);
afterAll(() => disposeGoalWaitTimers());
afterEach(() => disposeGoalWaitTimers());

it("refuses goal_wait in cron trigger scripts before any state change", async () => {
  const workspace = tempDirs.make();
  const template = path.join(tempDirs.make(), "{agentId}", "sessions.json");
  const sessionKey = resolveCronAgentSessionKey({
    sessionKey: "cron:goal-probe:trigger",
    agentId: "main",
  });
  const storePath = resolveSessionStorePathCore(template, { agentId: "main" });
  await upsertSessionEntryCore({ storePath, sessionKey }, {
    sessionId: "sess-goal",
    createdAt: 1,
    updatedAt: 1,
    totalTokens: 10,
    totalTokensFresh: true,
    totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
    goal: {
      schemaVersion: 1,
      id: "goal-1",
      objective: "ship",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      tokenStart: 0,
      tokenStartFresh: true,
      tokensUsed: 0,
      continuationTurns: 0,
    },
  } as SessionEntry);
  const config: OpenClawConfig = {
    agents: { defaults: { workspace, skipBootstrap: true, experimental: { goalWait: true } } },
    session: { store: template },
    plugins: { enabled: false },
  };
  const runtime = createCronScriptRuntime({ config });

  const result = await runtime.evaluateTrigger({
    jobId: "goal-probe",
    agentId: "main",
    toolsAllow: ["goal_wait"],
    script:
      'const r = await goal_wait({ seconds: 60, reason: "waiting for CI" }); return { fire: false, state: r };',
    state: null,
  });

  expect(result).toMatchObject({
    kind: "evaluated",
    fire: false,
    state: { status: "error", code: "goal-wait-unwakeable-run" },
  });
  expect(loadSessionEntry({ storePath, sessionKey })?.goal?.wait).toBeUndefined();
  expect(cancelGoalWaitTimer(sessionKey)).toBe(false);
});
