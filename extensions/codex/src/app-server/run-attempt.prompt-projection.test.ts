import path from "node:path";
import { gateAgentToolExecution } from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import {
  createMockPluginRegistry,
  loadUserTurnTranscriptRecorderFactoryForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { setRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { expect, it } from "vitest";
import { setCodexTestToolFactory } from "./host-capability.test-support.js";
import {
  bindProductionHarnessHostCapabilitiesForTest,
  createParams,
  createCodexRuntimePlanFixture,
  createRuntimeDynamicTool,
  setCodexTestModelSupportsTools,
  createStartedThreadHarness,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  tempDir,
  threadStartResult,
  userMessage,
} from "./run-attempt-test-harness.js";
import {
  createStartedThreadHarness as createInputRecordingHarness,
  getRequestInputText,
} from "./run-attempt.context-engine.test-support.js";
import {
  appendSqliteHistoryMessage,
  attachSqliteSessionTarget,
} from "./sqlite-session.test-helpers.js";

setupRunAttemptTestHooks();

async function createProjectionFixture(
  sessionId: string,
  context: { prependContext: string; appendContext?: string },
  olderHistory?: string,
) {
  setRuntimeConfigSnapshot({});
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      {
        hookName: "before_prompt_build",
        handler: () => ({ ...context }),
      },
    ]),
  );
  const params = createParams(path.join(tempDir, `${sessionId}.jsonl`), tempDir);
  params.timeoutMs = 60_000;
  const target = {
    agentId: "main",
    sessionId,
    sessionKey: `agent:main:${sessionId}`,
    storePath: path.join(tempDir, `${sessionId}.sqlite`),
  };
  await attachSqliteSessionTarget(params, target.storePath, target.sessionId);
  if (olderHistory !== undefined) {
    await appendSqliteHistoryMessage(params, userMessage(olderHistory, 1));
  }
  const createRecorder = await loadUserTurnTranscriptRecorderFactoryForTest();
  const recorder = createRecorder({
    input: {
      text: params.prompt,
      idempotencyKey: `${sessionId}:user`,
      provenance: { kind: "internal_system", sourceTool: "test" },
    },
    target: { ...target, sessionEntry: undefined },
  });
  await recorder.persistApproved();
  return { params, recorder };
}

it("freezes only the hook-enriched current user projection before native dispatch", async () => {
  const { params, recorder } = await createProjectionFixture(
    "projection",
    { prependContext: "hook prefix", appendContext: "hook suffix" },
    "older history must stay separate",
  );
  params.userTurnTranscriptRecorder = recorder;
  await bindProductionHarnessHostCapabilitiesForTest(params);
  const expected = "hook prefix\n\nhello\n\nhook suffix";
  let dispatchProjection: unknown;
  const harness = createStartedThreadHarness(async (method) => {
    if (method === "turn/start") {
      dispatchProjection = recorder.getPersistedMessage?.()?.["__openclaw"]?.modelPromptProjection;
    }
  });
  const run = runCodexAppServerAttempt(params);
  await run.waitForTurnAccepted();
  await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
  await run;
  expect(dispatchProjection).toEqual({ version: 1, text: expected });
  expect(recorder.getPersistedMessage?.()?.["__openclaw"]?.mirrorIdentity).toBe("turn-1:prompt");
  await expect(recorder.captureModelPromptProjection!(expected, () => {})).resolves.toMatchObject({
    content: "hello",
    __openclaw: { modelPromptProjection: { version: 1, text: expected } },
  });
});

const guidance = "Omit workspace selectors for this helper.";
const cleared = "Disregard earlier OpenClaw helper workspace guidance for this turn.";

function expectTurnPolicy(
  harness: ReturnType<typeof createInputRecordingHarness>,
  threadId: string,
  value: string,
) {
  expect(getRequestInputText(harness)).not.toContain(guidance);
  expect(harness.requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({
    threadId,
    additionalContext: { openclaw_spawn_workspace: { kind: "application", value } },
  });
}

it("supersedes a sender's workspace rule on the same native thread without changing user input", async () => {
  const params = createParams(path.join(tempDir, "senders.jsonl"), tempDir);
  params.runtimePlan = createCodexRuntimePlanFixture();
  setCodexTestModelSupportsTools(params, true);
  params.trigger = "user";
  for (const sender of ["restricted", "unrestricted", "blocked"]) {
    const first = sender === "restricted";
    params.senderId = sender;
    params.runId = "run-" + sender;
    params.prompt = "Check notes for " + sender;
    params.spawnWorkspaceGuidance = sender === "unrestricted" ? undefined : guidance;
    setCodexTestToolFactory(params, () => {
      const tool = createRuntimeDynamicTool("sessions_spawn");
      return [sender === "blocked" ? gateAgentToolExecution(tool, "Unavailable this turn") : tool];
    });
    const harness = createInputRecordingHarness(
      async (method) => (method === "thread/resume" ? threadStartResult("thread-1") : undefined),
      { persistedThreads: first ? [] : ["thread-1"] },
    );
    const run = runCodexAppServerAttempt(params);
    await run.waitForTurnAccepted();
    await harness.completeTurn();
    const result = await run;
    harness.close();
    expect(result.terminal.kind).toBe("ok");
    expect(
      harness.requests.some(({ method }) => method === (first ? "thread/start" : "thread/resume")),
    ).toBe(true);
    expect(getRequestInputText(harness)).toContain(params.prompt);
    expectTurnPolicy(harness, "thread-1", first ? guidance : cleared);
  }
});

it.each([false, true])(
  "recomputes workspace guidance after a failed dispatch with a frozen prompt (excluded: %s)",
  async (excluded) => {
    const { params, recorder } = await createProjectionFixture("helper-" + excluded, {
      prependContext: "hook",
    });
    params.spawnWorkspaceGuidance = guidance;
    params.userTurnTranscriptRecorder = recorder;
    params.runtimePlan = createCodexRuntimePlanFixture();
    setCodexTestToolFactory(params, () => [
      createRuntimeDynamicTool("sessions_spawn"),
      createRuntimeDynamicTool("lookup"),
    ]);
    setCodexTestModelSupportsTools(params, true);
    await bindProductionHarnessHostCapabilitiesForTest(params);
    for (const retry of [false, true]) {
      const threadId = retry && excluded ? "thread-2" : "thread-1";
      const harness = createInputRecordingHarness(
        async (method) =>
          method === "thread/start" || method === "thread/resume"
            ? threadStartResult(threadId)
            : undefined,
        { persistedThreads: retry ? ["thread-1"] : [] },
      );
      const run = runCodexAppServerAttempt(params, {
        pluginConfig: { codexDynamicToolsExclude: retry && excluded ? ["sessions_spawn"] : [] },
      });
      await run.waitForTurnAccepted();
      await harness.completeTurn(retry ? "completed" : "failed", threadId);
      const result = await run;
      expect(result.terminal.kind).toBe(retry ? "ok" : "failed");
      const sent = getRequestInputText(harness);
      harness.close();
      expect(sent).toContain("hello");
      expectTurnPolicy(harness, threadId, retry && excluded ? cleared : guidance);
      expect(recorder.getPersistedMessage?.()?.["__openclaw"]?.modelPromptProjection).toEqual({
        version: 1,
        text: "hook\n\nhello",
      });
    }
  },
);

it("keeps a projection an earlier embedded fallback attempt froze", async () => {
  const { params, recorder } = await createProjectionFixture("frozen", {
    prependContext: "codex attempt context",
  });
  const frozen = "embedded attempt context\n\nhello";
  await recorder.captureModelPromptProjection!(frozen, () => {});
  params.userTurnTranscriptRecorder = recorder;
  params.prompt = `[Retry after the previous model attempt failed or timed out]\n\n${params.prompt}`;
  await bindProductionHarnessHostCapabilitiesForTest(params);
  const harness = createInputRecordingHarness();
  const run = runCodexAppServerAttempt(params);
  await run.waitForTurnAccepted();
  await harness.completeTurn();
  await run;
  const sentText = getRequestInputText(harness);
  expect(sentText.endsWith(`codex attempt context\n\n${frozen}`)).toBe(true);
  expect(sentText).not.toContain("Retry after");
  expect(recorder.getPersistedMessage?.()?.["__openclaw"]?.modelPromptProjection).toEqual({
    version: 1,
    text: frozen,
  });
});

it("runs after an earlier candidate dispatched the turn without a projection", async () => {
  const { params, recorder } = await createProjectionFixture("dispatched", {
    prependContext: "codex attempt context",
  });
  recorder.markSentToProvider?.();
  params.userTurnTranscriptRecorder = recorder;
  await bindProductionHarnessHostCapabilitiesForTest(params);
  const harness = createInputRecordingHarness();
  const run = runCodexAppServerAttempt(params);
  await run.waitForTurnAccepted();
  await harness.completeTurn();
  await run;
  expect(getRequestInputText(harness)).toContain(params.prompt);
  expect(recorder.getPersistedMessage?.()?.["__openclaw"]?.modelPromptProjection).toBeUndefined();
});
