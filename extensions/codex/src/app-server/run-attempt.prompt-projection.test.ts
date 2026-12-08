import fs from "node:fs/promises";
import path from "node:path";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import {
  createMockPluginRegistry,
  loadUserTurnTranscriptRecorderFactoryForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { setRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { expect, it } from "vitest";
import {
  bindProductionHarnessHostCapabilitiesForTest,
  createParams,
  createStartedThreadHarness,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  tempDir,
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

it.each([false, true])(
  "records runtime prompt provenance from the builder (context: %s)",
  async (withContext) => {
    const workspace = path.join(tempDir, "provenance-workspace");
    await fs.mkdir(workspace);
    if (withContext) {
      await fs.writeFile(path.join(workspace, "BOOTSTRAP.md"), "Synthetic runtime reference.");
    }
    const request =
      "OpenClaw runtime context for this turn:\nThis heading was written by the requester.";
    const params = createParams(path.join(tempDir, "provenance.jsonl"), workspace, {
      prompt: request,
    });
    let submitted: Record<string, unknown> | undefined;
    params.hostCapabilities = {
      ...params.hostCapabilities,
      trajectory: {
        recordEvent: (type, data) => {
          if (type === "prompt.submitted") {
            submitted = data;
          }
        },
        flush: async () => {},
      },
    };
    const harness = createInputRecordingHarness();
    const run = runCodexAppServerAttempt(params);
    await run.waitForTurnAccepted();
    await harness.completeTurn();
    await run;
    const sent = getRequestInputText(harness);
    expect(submitted?.prompt).toBe(sent);
    const boundary = submitted?.runtimeContextPrefixChars;
    expect(typeof boundary).toBe("number");
    if (typeof boundary !== "number") {
      throw new Error("missing runtime prompt boundary");
    }
    if (withContext) {
      expect(sent.slice(0, boundary)).toContain("Synthetic runtime reference.");
      expect(sent.slice(boundary)).toBe(`\n\nCurrent user request:\n${request}`);
    } else {
      expect(boundary).toBe(0);
      expect(sent).toBe(request);
    }
  },
);

it("freezes only the hook-enriched current user projection before native dispatch", async () => {
  setRuntimeConfigSnapshot({});
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      {
        hookName: "before_prompt_build",
        handler: () => ({ prependContext: "hook prefix", appendContext: "hook suffix" }),
      },
    ]),
  );
  const params = createParams(path.join(tempDir, "projection.jsonl"), tempDir);
  const target = {
    agentId: "main",
    sessionId: "projection",
    sessionKey: "agent:main:projection",
    storePath: path.join(tempDir, "projection.sqlite"),
  };
  await attachSqliteSessionTarget(params, target.storePath, target.sessionId);
  await appendSqliteHistoryMessage(params, userMessage("older history must stay separate", 1));
  const createRecorder = await loadUserTurnTranscriptRecorderFactoryForTest();
  const recorder = createRecorder({
    input: {
      text: params.prompt,
      idempotencyKey: "projection:user",
      provenance: { kind: "internal_system", sourceTool: "test" },
    },
    target: { ...target, sessionEntry: undefined },
  });
  await recorder.persistApproved();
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
  // The same admitted turn can cross into the embedded fallback after native dispatch.
  await expect(recorder.captureModelPromptProjection!(expected, () => {})).resolves.toMatchObject({
    content: "hello",
    __openclaw: { modelPromptProjection: { version: 1, text: expected } },
  });
});

it("keeps a projection an earlier embedded fallback attempt froze", async () => {
  setRuntimeConfigSnapshot({});
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      {
        hookName: "before_prompt_build",
        handler: () => ({ prependContext: "codex attempt context" }),
      },
    ]),
  );
  const params = createParams(path.join(tempDir, "frozen.jsonl"), tempDir);
  const target = {
    agentId: "main",
    sessionId: "frozen",
    sessionKey: "agent:main:frozen",
    storePath: path.join(tempDir, "frozen.sqlite"),
  };
  await attachSqliteSessionTarget(params, target.storePath, target.sessionId);
  const createRecorder = await loadUserTurnTranscriptRecorderFactoryForTest();
  const recorder = createRecorder({
    input: {
      text: params.prompt,
      idempotencyKey: "frozen:user",
      provenance: { kind: "internal_system", sourceTool: "test" },
    },
    target: { ...target, sessionEntry: undefined },
  });
  await recorder.persistApproved();
  // The embedded candidate froze its own prompt before the provider rejected it.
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
  // Codex sends the frozen bytes in place of its retry-marked request; this attempt's hook
  // context stays around them, as embedded fallback runtime context does.
  expect(sentText.endsWith(`codex attempt context\n\n${frozen}`)).toBe(true);
  expect(sentText).not.toContain("Retry after");
  expect(recorder.getPersistedMessage?.()?.["__openclaw"]?.modelPromptProjection).toEqual({
    version: 1,
    text: frozen,
  });
});

// Production (1 turn): an embedded primary dispatched the turn without a projection and failed;
// this Codex fallback then tried to freeze its own text after dispatch and refused the turn.
it("runs after an earlier candidate dispatched the turn without a projection", async () => {
  setRuntimeConfigSnapshot({});
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      {
        hookName: "before_prompt_build",
        handler: () => ({ prependContext: "codex attempt context" }),
      },
    ]),
  );
  const params = createParams(path.join(tempDir, "dispatched.jsonl"), tempDir);
  const target = {
    agentId: "main",
    sessionId: "dispatched",
    sessionKey: "agent:main:dispatched",
    storePath: path.join(tempDir, "dispatched.sqlite"),
  };
  await attachSqliteSessionTarget(params, target.storePath, target.sessionId);
  const createRecorder = await loadUserTurnTranscriptRecorderFactoryForTest();
  const recorder = createRecorder({
    input: {
      text: params.prompt,
      idempotencyKey: "dispatched:user",
      provenance: { kind: "internal_system", sourceTool: "test" },
    },
    target: { ...target, sessionEntry: undefined },
  });
  await recorder.persistApproved();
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
