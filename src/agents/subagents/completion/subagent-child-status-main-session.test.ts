import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import * as sessionAccessor from "../../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { resolveOpenClawAgentSqlitePath } from "../../../state/openclaw-agent-db.paths.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { clearPromptCacheObservations } from "../../embedded-agent-runner/prompt-cache-observability.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { createSubagentRunRecord } from "../../subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import { observeRootWork } from "../registry/subagent-registry.browser-cleanup.test-support.js";
import { settleSubagentCompletionInHistory } from "./subagent-completion-admission.store.js";
import {
  requesterWakeDriver,
  seedSubagentCompletionOwner,
} from "./subagent-completion-admission.test-helpers.js";

afterEach(() => {
  subagentRuns.clear();
  clearPromptCacheObservations();
  vi.unstubAllEnvs();
});

type RequesterScope = { agentId: string; sessionId: string; sessionKey: string; storePath: string };

async function seedRequester(state: { statePath(name: string): string }): Promise<RequesterScope> {
  const scope = {
    agentId: "main",
    sessionId: "parent",
    sessionKey: "agent:main:parent",
    storePath: state.statePath("transcript.sqlite"),
  };
  await sessionAccessor.upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  return scope;
}

function completedChild(scope: RequesterScope) {
  return createSubagentRunRecord({
    runId: "child-run",
    label: "Fix the parser",
    childSessionKey: "agent:main:subagent:parser",
    requesterSessionKey: scope.sessionKey,
    requesterAgentId: scope.agentId,
    requesterStorePath: scope.storePath,
    expectsCompletionMessage: true,
    completion: { required: true, resultText: "PARSER FIXED" },
    startedAt: 1,
    endedAt: 2,
    outcome: { status: "ok" },
  });
}

async function customRows(scope: RequesterScope, customType: string) {
  const events = await sessionAccessor.loadTranscriptEvents(scope);
  return events.flatMap((event) =>
    isRecord(event) && event.customType === customType ? [event] : [],
  );
}

async function expectIdleParentNotice(scope: RequesterScope) {
  const [notice, ...extra] = await customRows(scope, "subagent-completion-notice");
  expect(extra).toEqual([]);
  expect(notice).toMatchObject({
    display: true,
    excludeFromContext: true,
    content: "Task update saved.",
  });
  expect(notice?.details).toEqual({
    runId: "announce:subagent-status:child-run:1",
    waiting: false,
    childSessionKey: "agent:main:subagent:parser",
  });
  const [status] = await customRows(scope, "subagent-completion");
  expect(status).toMatchObject({ display: false });
  expect(String(status?.content)).toContain("PARSER FIXED");
  const displayed = (await sessionAccessor.loadTranscriptEvents(scope)).filter(
    (event) => isRecord(event) && event.display !== false,
  );
  expect(JSON.stringify(displayed)).not.toContain("PARSER FIXED");
}

const mainSessionCases: Array<{ sessionKey: string; session: OpenClawConfig["session"] }> = [
  { sessionKey: "agent:main:main", session: undefined },
  { sessionKey: "agent:main:work", session: { mainKey: "work" } },
  { sessionKey: "global", session: { scope: "global" } },
];

async function seedMainSpawn(
  state: { statePath(name: string): string },
  { sessionKey, session }: (typeof mainSessionCases)[number],
) {
  const config: OpenClawConfig = {
    session,
    agents: { defaults: { continuation: { enabled: true } } },
  };
  setRuntimeConfigSnapshot(config);
  onTestFinished(clearRuntimeConfigSnapshot);
  const scope = {
    ...(await seedRequester(state)),
    sessionKey,
    storePath: resolveOpenClawAgentSqlitePath({ agentId: "main" }),
  };
  await sessionAccessor.upsertSessionEntryCore(scope, {
    sessionId: scope.sessionId,
    lifecycleRevision: "parent-revision",
    continuationChainId: "parent-chain",
    updatedAt: 1,
  });
  await SessionManager.openAsync(scope);
  const child = completedChild({ ...scope, sessionKey: "main" });
  child.delivery = { status: "pending" };
  child.completionRequesterSessionId = scope.sessionId;
  child.completionRequesterLifecycleRevision = "parent-revision";
  child.completionRequesterContinuationChainId = "parent-chain";
  seedSubagentCompletionOwner({ subagent: child });
  return { config, scope, child };
}

it.each(mainSessionCases)(
  "saves a result in $sessionKey when its spawn recorded the main session's short name",
  (testCase) =>
    withOpenClawTestState({ label: "child-status-main-name" }, async (state) => {
      const { scope, child } = await seedMainSpawn(state, testCase);
      expect(await settleSubagentCompletionInHistory({ subagent: child })).toBe(true);
      await expectIdleParentNotice(scope);
      expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("delivered");
    }),
);

it.each(mainSessionCases)(
  "saves a given-up return in $sessionKey when its spawn recorded the main session's short name",
  (testCase) =>
    withOpenClawTestState({ label: "child-status-main-give-up" }, async (state) => {
      const { config, scope, child } = await seedMainSpawn(state, testCase);
      using driver = requesterWakeDriver([]);
      driver.controller.options.getRuntimeConfig = () => config;
      const settleRootWork = observeRootWork();
      await driver.controller.finalizeResumedAnnounceGiveUp({
        entry: child,
        continuationElectionResolved: true,
      });
      await settleRootWork();
      await expectIdleParentNotice(scope);
      expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("delivered");
    }),
);
