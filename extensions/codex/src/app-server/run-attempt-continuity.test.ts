import path from "node:path";
import { expect, it } from "vitest";
import { resolveCodexAppServerHomeDir } from "./auth-start-options.js";
import {
  isCodexAppServerLiveThreadProtected,
  protectCodexAppServerLiveThread,
} from "./client-runtime.js";
import { createCodexTestHostCapabilities } from "./host-capability.test-support.js";
import { CODEX_INFERENCE_GENERATION_KEY } from "./inference-context.js";
import { getCodexInferenceThread, ownCodexInferenceClient } from "./inference-routing.js";
import { isJsonObject } from "./protocol.js";
import * as continuity from "./run-attempt-continuity.test-support.js";
import {
  createParams,
  createStartedThreadHarness,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  tempDir,
  threadStartResult,
} from "./run-attempt-test-harness.js";
import { readCodexAppServerBinding } from "./session-binding.test-helpers.js";
import { writeNativeCatalogFixture } from "./thread-lifecycle.test-fixtures.js";

setupRunAttemptTestHooks();

it("retains a protected parent through private completion and owner reentry", async () => {
  const agentDir = path.join(tempDir, "wire-agent");
  const codexHome = resolveCodexAppServerHomeDir(agentDir);
  const rolloutPath = path.join(codexHome, "sessions", "continuity-parent.jsonl");
  let creationPolicy = "";
  let creationBase = "";
  const policy = "Persistent synthetic operator policy.";
  let recorded: unknown;
  const harness = createStartedThreadHarness(
    async (method, request) => {
      if (method === "account/read") {
        return { account: { type: "apiKey" } };
      }
      if (method === "thread/start" && isJsonObject(request)) {
        expect(request).toHaveProperty(["config", "hooks.PreToolUse", 0]);
        creationPolicy =
          typeof request.developerInstructions === "string" ? request.developerInstructions : "";
        creationBase = typeof request.baseInstructions === "string" ? request.baseInstructions : "";
        await writeNativeCatalogFixture(rolloutPath, "thread-1", request.dynamicTools);
        const result = threadStartResult("thread-1");
        return { ...result, thread: { ...result.thread, path: rolloutPath } };
      }
      return undefined;
    },
    { persistedThreads: [], codexHome },
  );
  ownCodexInferenceClient(harness.client);
  let release = () => {};
  const sessionFile = path.join(tempDir, "continuity-parent.jsonl");
  try {
    for (const [index, text] of [
      "Owner conversation context.",
      undefined,
      "Private completion context.",
      "Owner conversation context.",
    ].entries()) {
      const params = createParams(sessionFile, tempDir, { runId: `continuity-${index}` });
      params.agentDir = agentDir;
      params.timeoutMs = 60_000;
      params.extraSystemPrompt = [text, policy].filter(Boolean).join("\n\n");
      params.extraSystemPromptTurnContext = text ? { start: 0, text } : undefined;
      params.privateCompletion = index === 2 ? true : undefined;
      params.hostCapabilities = createCodexTestHostCapabilities({
        ...params.hostCapabilities,
        trajectory: {
          recordEvent: (type, data) => {
            recorded = type === "context.compiled" ? data : recorded;
          },
          flush: async () => {},
        },
        retainSourceAuthority:
          index === 2
            ? () => undefined
            : continuity.retainSourceAuthority(new AbortController().signal),
      });
      const run = runCodexAppServerAttempt(params);
      await run.waitForTurnAccepted();
      if (index === 0) {
        expect(harness.client.getRuntimeIdentity()?.codexHome).toBe(codexHome);
        release = protectCodexAppServerLiveThread(harness.client, "thread-1");
      }
      expect((await readCodexAppServerBinding(sessionFile))?.threadId).toBe("thread-1");
      const request = harness.requests.findLast(({ method }) => method === "turn/start")?.params;
      const instructions = continuity.readManagedInstructions(harness.client, request);
      const route = getCodexInferenceThread(harness.client, "thread-1");
      const metadata =
        isJsonObject(request) && isJsonObject(request.responsesapiClientMetadata)
          ? request.responsesapiClientMetadata
          : undefined;
      const generation = metadata?.[CODEX_INFERENCE_GENERATION_KEY];
      if (!route || typeof generation !== "string") {
        throw new Error("Missing admitted inference context");
      }
      const afterCompaction = route.context.prepare(
        { input: [] },
        { requestKind: "turn", threadId: "thread-1", generation },
      );
      expect(afterCompaction.body.instructions).toContain(
        text ?? "No additional conversation instructions for this turn.",
      );
      expect(() =>
        route.context.prepare(
          { input: [] },
          { requestKind: "turn", threadId: "thread-1", generation: "retired-generation" },
        ),
      ).toThrow("no current admitted parent generation");
      const conversation = instructions.match(
        /## OpenClaw conversation instructions\n\n[^\n]+\n\n<conversation_instructions>\n\n([\s\S]*?)\n\n### Tool Bindings\n\nCurrent OpenClaw tool bindings for this turn[^\n]*\n\n<\/conversation_instructions>$/,
      )?.[1];
      expect(conversation).toBe(text ?? "No additional conversation instructions for this turn.");
      expect(instructions).not.toContain(
        index === 2 ? "Owner conversation context." : "Private completion context.",
      );
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      const result = await run;
      expect(() => afterCompaction.assertCurrent()).toThrow();
      // Reports count the OpenClaw base pinned at creation ahead of the developer carrier.
      expect(creationBase).toContain("## Codex Runtime");
      const expected = `${creationBase}\n\n${instructions.replace("Native model-owned policy", creationPolicy)}`;
      expect(recorded).toHaveProperty("systemPrompt", expected);
      expect(result.systemPromptReport?.systemPrompt.chars).toBe(expected.length);
    }
    const changed = createParams(sessionFile, tempDir, { runId: "changed-policy" });
    changed.agentDir = agentDir;
    changed.extraSystemPrompt = "Changed persistent operator policy.";
    await expect(runCodexAppServerAttempt(changed)).rejects.toMatchObject({
      name: "AgentHarnessPreflightError",
      message:
        "Codex thread thread-1 still has background work after waiting for cleanup; stop its running work and retry.",
    });
    expect(isCodexAppServerLiveThreadProtected(harness.client, "thread-1")).toBe(true);
    const methods = harness.requests.map(({ method }) => method);
    expect(methods).not.toContain("thread/unsubscribe");
    expect(methods.filter((method) => ["thread/start", "thread/resume"].includes(method))).toEqual([
      "thread/start",
    ]);
  } finally {
    release();
    harness.close();
  }
});

it("fails closed without a relay, then applies changed context through an idle native handoff", async () => {
  const sessionFile = path.join(tempDir, "no-relay-parent.jsonl");
  let starts = 0;
  const agentDir = path.join(tempDir, "wire-agent");
  const codexHome = resolveCodexAppServerHomeDir(agentDir);
  const harness = createStartedThreadHarness(
    async (method, request) => {
      if (!isJsonObject(request) || !["thread/start", "thread/resume"].includes(method)) {
        return undefined;
      }
      const threadId =
        method === "thread/start"
          ? "thread-" + ++starts
          : typeof request.threadId === "string"
            ? request.threadId
            : "missing-thread";
      const rolloutPath = path.join(codexHome, "sessions", threadId + ".jsonl");
      if (method === "thread/start") {
        await writeNativeCatalogFixture(rolloutPath, threadId, request.dynamicTools);
      }
      const result = threadStartResult(threadId);
      return { ...result, thread: { ...result.thread, path: rolloutPath } };
    },
    { persistedThreads: [], codexHome },
  );
  const params = createParams(sessionFile, tempDir);
  params.agentDir = agentDir;
  params.extraSystemPrompt = "First conversation context.\n\nPersistent policy.";
  params.extraSystemPromptTurnContext = { start: 0, text: "First conversation context." };
  params.timeoutMs = 60_000;
  const first = runCodexAppServerAttempt(params);
  await first.waitForTurnAccepted().catch((error: unknown) => {
    throw new Error("No-relay initial turn failed before acceptance", { cause: error });
  });
  const release = protectCodexAppServerLiveThread(harness.client, "thread-1");
  try {
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await first;
    const initialBinding = await readCodexAppServerBinding(sessionFile);
    const request = harness.requests.find(({ method }) => method === "thread/start")?.params;
    expect(request).toMatchObject({
      developerInstructions: expect.stringContaining("First conversation context."),
    });
    const beforeUnchanged = harness.requests.length;
    await expect(
      runCodexAppServerAttempt({ ...params, runId: "unchanged-no-relay" }),
    ).rejects.toThrow("requires a current parent-local inference relay");
    expect(
      harness.requests
        .slice(beforeUnchanged)
        .some(({ method }) =>
          [
            "thread/start",
            "thread/resume",
            "turn/start",
            "turn/interrupt",
            "thread/unsubscribe",
          ].includes(method),
        ),
    ).toBe(false);
    expect(await readCodexAppServerBinding(sessionFile)).toEqual(initialBinding);
    expect(isCodexAppServerLiveThreadProtected(harness.client, "thread-1")).toBe(true);
    const changed = {
      ...params,
      runId: "changed-context",
      extraSystemPrompt: "Second conversation context.\n\nPersistent policy.",
      extraSystemPromptTurnContext: { start: 0, text: "Second conversation context." },
    };
    const before = harness.requests.length;
    await expect(runCodexAppServerAttempt(changed)).rejects.toThrow(/claimed by active work/);
    expect(
      harness.requests
        .slice(before)
        .some(({ method }) =>
          ["thread/start", "thread/resume", "turn/start", "thread/unsubscribe"].includes(method),
        ),
    ).toBe(false);
    expect(await readCodexAppServerBinding(sessionFile)).toEqual(initialBinding);
    release();
    const successor = runCodexAppServerAttempt({ ...changed, runId: "idle-successor" });
    await successor.waitForTurnAccepted().catch((error: unknown) => {
      throw new Error("Idle successor failed before acceptance", { cause: error });
    });
    expect(starts).toBe(1);
    const resumed = harness.requests.filter(({ method }) => method === "thread/resume");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.params).toMatchObject({
      threadId: "thread-1",
      developerInstructions: expect.stringContaining("Second conversation context."),
    });
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await successor;
    expect(await readCodexAppServerBinding(sessionFile)).toMatchObject({ threadId: "thread-1" });
  } finally {
    release();
    harness.close();
  }
});
