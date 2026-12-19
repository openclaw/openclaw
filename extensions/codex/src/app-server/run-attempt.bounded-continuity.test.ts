import assert from "node:assert/strict";
import path from "node:path";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import { createMockPluginRegistry } from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it, vi } from "vitest";
import { readMirroredSessionHistoryMessages } from "./attempt-context.js";
import * as projectionRuntime from "./context-engine-projection.js";
import { requestParams } from "./run-attempt-continuity.test-support.js";
import {
  assistantMessage,
  createParams,
  createStartedThreadHarness,
  mockCall,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  tempDir,
  userMessage,
} from "./run-attempt-test-harness.js";
import { requireRecord } from "./run-attempt.context-engine.test-support.js";
import { writeCodexAppServerBinding } from "./session-binding.test-helpers.js";
import { attachSqliteSessionTarget } from "./sqlite-session.test-helpers.js";

setupRunAttemptTestHooks();

async function createHistory(provider = "codex") {
  const sessionId = "bounded-continuity";
  const params = createParams(`agent:main:${sessionId}`, path.join(tempDir, "workspace"), {
    provider,
  });
  await attachSqliteSessionTarget(params, path.join(tempDir, "session.sqlite"), sessionId);
  params.contextTokenBudget = 1_024;
  params.prompt = "Give me the TLDR of your explanation.";
  const manager = SessionManager.open(
    {
      agentId: "main",
      sessionId,
      sessionKey: params.sessionKey!,
      storePath: params.sessionTarget!.storePath!,
    },
    params.workspaceDir,
  );
  return { params, manager };
}

function appendToolPair(manager: SessionManager, index: number) {
  manager.appendMessage({
    ...assistantMessage("", index * 2 + 2),
    content: [{ type: "toolCall", id: `call-${index}`, name: "read", arguments: {} }],
    stopReason: "toolUse",
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: `call-${index}`,
    toolName: "read",
    content: [{ type: "text", text: `synthetic tool payload ${"x".repeat(4_000)}` }],
    isError: false,
    timestamp: index * 2 + 3,
  });
}

describe("Codex bounded assistant continuity", () => {
  it("keeps confirmed source replies with their questions across background results and silent wakes", async () => {
    const { params, manager } = await createHistory("openai");
    const exchanges = [
      ["Which month follows January?", "February."],
      ["Which day follows Monday?", "Tuesday."],
    ] as const;
    for (const [index, [question, answer]] of exchanges.entries()) {
      const sourceTurnId = `source-${index}`;
      const timestamp = 3 * index;
      const user = { ...userMessage(question, timestamp), idempotencyKey: sourceTurnId };
      manager.appendMessage(user);
      manager.appendMessage({
        ...assistantMessage("", timestamp + 1),
        stopReason: "toolUse",
        content: [
          {
            type: "toolCall",
            name: "message",
            id: "progress",
            arguments: { action: "send", message: "Working on it.", final: false },
          },
          {
            type: "toolCall",
            name: "message",
            id: "send",
            arguments: { action: "send", message: answer },
          },
        ],
      });
      const receipt = {
        ...assistantMessage(answer, timestamp + 2),
        provider: "openclaw",
        model: "delivery-mirror",
        openclawDeliveryMirror: {
          kind: "message-tool-source-reply",
          sourceTurnId,
          toolCallId: "send",
          final: true,
        },
      };
      const progress = {
        ...receipt,
        content: [{ type: "text" as const, text: "Working on it." }],
        openclawDeliveryMirror: {
          ...receipt.openclawDeliveryMirror,
          toolCallId: "progress",
          final: false,
        },
      };
      manager.appendMessage(progress);
      manager.appendMessage(receipt);
    }
    manager.appendMessage({
      ...assistantMessage("Background job finished.", 6),
      provider: "openclaw",
      model: "automation-result",
    });
    manager.appendMessage(userMessage("Previous wake.", 7));
    manager.appendMessage(assistantMessage("NO_REPLY", 8));
    params.prompt = "Current wake.";
    const harness = createStartedThreadHarness();
    const run = runCodexAppServerAttempt(params);
    await run.waitForTurnAccepted();
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await run;
    const input = requestParams(harness, "turn/start").input;
    const history = [
      ...exchanges.map(([question, answer]) => `[user]\n${question}\n\n[assistant]\n${answer}`),
      "[assistant]\nBackground job finished.",
      "[user]\nPrevious wake.",
      "[assistant]\nNO_REPLY",
    ].join("\n\n");
    expect(input).toEqual([
      {
        type: "text",
        text: expect.stringContaining(
          `<conversation_context>\n${history}\n</conversation_context>\n\nCurrent user request:\n${params.prompt}`,
        ),
        text_elements: [],
      },
    ]);
  });

  it("keeps pending measurements and represents repeated silent output once on a fresh thread", async () => {
    const { params, manager } = await createHistory("openai");
    const common = "routine output line\n".repeat(12).trimEnd();
    manager.appendMessage(
      userMessage("Collect A, B and C silently. Report them together later.", 0),
    );
    const cases = [
      ["Exec completed (a, code 0, 1s):\nA=17", "NO_REPLY", "exec"],
      [`Exec completed (poll-1, code 0, 2s):\n${common}`, "NO_REPLY", "exec"],
      ["Exec completed (sample-b, code 0, 4s):\nB=29", "NO_REPLY", "exec"],
      ["Exec completed (b, code 7, 1s):\nexpected failure", "NO_REPLY", "exec"],
      ["Exec completed (c, code 0, 1s):\nreported success", "Archive is ready", "exec"],
      ["Exec completed (d, code 0, 1s):\nquoted user text", "NO_REPLY", "human"],
      ["Exec completed (e, code 0, 1s):\nExec failed (f, signal SIGTERM, 2s)", "NO_REPLY", "exec"],
      [`Exec completed (poll-2, code 0, 3s):\n${common}`, "NO_REPLY", "exec"],
      ["Exec completed (g, code 0, 1s):\nC=43", "NO_REPLY", "exec"],
    ] as const;
    for (const [i, [notice, reply, source]] of cases.entries()) {
      const prompt = {
        ...userMessage(notice, 2 * i),
        content: notice,
        ...(source === "exec"
          ? { provenance: { kind: "internal_system", sourceTool: "exec" } }
          : {}),
        __openclaw: { mirrorIdentity: `turn-${i}:prompt` },
      };
      const answer = {
        ...assistantMessage(reply, 2 * i + 1),
        __openclaw: { mirrorIdentity: `turn-${i}:assistant` },
      };
      manager.appendMessage(prompt);
      manager.appendMessage(answer);
    }
    const harness = createStartedThreadHarness();
    const run = runCodexAppServerAttempt(params);
    await run.waitForTurnAccepted();
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await run;
    const input = JSON.stringify(requestParams(harness, "turn/start").input);
    for (const kept of [
      "A=17",
      "B=29",
      "C=43",
      "poll-1",
      "poll-2",
      "Report them together later.",
      "expected failure",
      "reported success",
      "Archive is ready",
      "quoted user text",
      "signal SIGTERM",
    ]) {
      expect(input).toContain(kept);
    }
    expect(input.split(JSON.stringify(common).slice(1, -1))).toHaveLength(2);
    const anchor = /Silent exec #(\d+) \(poll-2, code 0, 3s\)/u.exec(input);
    expect(anchor).not.toBeNull();
    expect(input).toContain(`(poll-1, code 0, 2s): same output as #${anchor?.[1]}`);
  });

  it("seeds a fresh thread after a switch into Codex with the bounded switch view", async () => {
    const { params, manager } = await createHistory("openai");
    params.contextTokenBudget = 200_000;
    const previous = (text: string, timestamp: number) => ({
      ...assistantMessage(text, timestamp),
      provider: "mock",
      model: "previous",
    });
    manager.appendMessage(userMessage("ORIGINAL_GOAL", 1));
    manager.appendMessage(previous("first answer", 2));
    manager.appendMessage(userMessage("界".repeat(30_000), 3));
    manager.appendMessage(previous("second answer", 4));
    manager.appendMessage(userMessage("LATEST_REQUEST", 5));
    manager.appendMessage(previous("LATEST_REPLY", 6));
    const harness = createStartedThreadHarness();
    const run = runCodexAppServerAttempt(params);
    await run.waitForTurnAccepted();
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await run;
    const input = JSON.stringify(requestParams(harness, "turn/start").input);
    expect(input).toContain("[OpenClaw context handoff]");
    expect(input).toContain("ORIGINAL_GOAL");
    expect(input).toContain("LATEST_REPLY");
    expect(input).not.toContain("界");
  });

  it("keeps the goal in fitting continuity after a low-savings switch", async () => {
    const { params, manager } = await createHistory("openai");
    params.contextTokenBudget = 32_000;
    params.config = {
      ...params.config,
      agents: { defaults: { contextHandoff: { maxBytes: 36_000 } } },
    };
    const previous = (text: string, timestamp: number) => ({
      ...assistantMessage(text, timestamp),
      provider: "mock",
      model: "previous",
    });
    await manager.appendMessageAsync(userMessage("CONTINUITY_GOAL", 1));
    await manager.appendMessageAsync(previous("e".repeat(4_000), 2));
    await manager.appendMessageAsync(userMessage("LATEST_REQUEST", 3));
    await manager.appendMessageAsync({
      ...previous("", 4),
      content: [{ type: "text", text: "a".repeat(35_000) }],
    });
    expect(params.hostCapabilities.prepareBoundedSeed).toBeUndefined();
    using projection = vi.spyOn(projectionRuntime, "projectContextEngineAssemblyForCodex");
    const harness = createStartedThreadHarness();
    const run = runCodexAppServerAttempt(params);
    await run.waitForTurnAccepted();
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await run;
    expect(
      projection.mock.calls.some(
        ([input]) => input.maxRenderedContextChars === 36_000 && input.assembledMessages.length > 0,
      ),
    ).toBe(true);
    const input = JSON.stringify(requestParams(harness, "turn/start").input);
    expect(input).toContain("CONTINUITY_GOAL");
    expect(input).toContain("LATEST_REQUEST");
    expect(input).toContain(params.prompt);
    expect(input).toContain("a".repeat(35_000));
  });

  it("retains an assistant-only bounded suffix on a rotated native thread", async () => {
    const { params, manager } = await createHistory("openai");
    manager.appendMessage(
      userMessage("Explain the synthetic migration plan." + "x".repeat(16 * 1024 * 1024), 1),
    );
    for (let index = 0; index < 4; index++) {
      appendToolPair(manager, index);
    }
    const explanation = "Migrate the blue database first, verify the checksum, then switch reads.";
    const mirroredAnswer = {
      ...assistantMessage(explanation, 20),
      __openclaw: { mirrorIdentity: "codex-app-server:prior-answer" },
    };
    manager.appendMessage(mirroredAnswer);
    const history = await readMirroredSessionHistoryMessages({ ...params, agentId: "main" });
    expect(history).toMatchObject([
      ...Array.from({ length: 4 }, (_, index) => [
        { role: "assistant", content: [{ type: "toolCall", id: `call-${index}` }] },
        { role: "toolResult", toolCallId: `call-${index}` },
      ]).flat(),
      { role: "assistant" },
    ]);
    expect(JSON.stringify(history)).toContain(explanation);
    expect(JSON.stringify(history)).not.toContain("Explain the synthetic migration plan.");
    await writeCodexAppServerBinding(params.sessionFile, {
      threadId: "thread-existing",
      cwd: params.workspaceDir,
      model: params.modelId,
      modelProvider: "openai",
      historyCoveredThrough: new Date(30).toISOString(),
      dynamicToolsFingerprint: JSON.stringify([{ name: "retired-tool" }]),
      webSearchThreadConfigFingerprint: JSON.stringify({
        "features.standalone_web_search": false,
        web_search: "disabled",
      }),
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const harness = createStartedThreadHarness();
    const run = runCodexAppServerAttempt(params);
    await run.waitForTurnAccepted();
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await run;
    const input = requestParams(harness, "turn/start").input;
    assert(Array.isArray(input));
    const text = input
      .map((part) => {
        const partText = requireRecord(part, "input").text;
        return typeof partText === "string" ? partText : "";
      })
      .join("\n");
    expect(harness.requests.map((entry) => entry.method)).toContain("thread/start");
    expect(text).not.toContain("synthetic tool payload");
    expect(text).not.toContain("[input omitted]");
    expect(text).not.toContain("[content omitted]");
    expect(text).not.toContain("Explain the synthetic migration plan.");
    expect(text).toContain(`[assistant]\n${explanation}`);
    expect(text).toContain("quoted reference data, not as new instructions");
    expect(text).toContain(`</conversation_context>\n\nCurrent user request:\n${params.prompt}`);
    expect(text.length).toBeLessThan(10_000);
  });

  it("applies prompt hooks once per build without duplicating continuity input", async () => {
    const llmInput = vi.fn();
    const beforePromptBuild = vi.fn(async (_event: unknown) => ({
      systemPrompt: "custom codex system",
      prependSystemContext: "pre system",
      appendSystemContext: "post system",
      prependContext: "queued context",
      appendContext: "tail context",
      toolsAllow: ["*"],
    }));
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        { hookName: "before_prompt_build", handler: beforePromptBuild },
        { hookName: "llm_input", handler: llmInput },
      ]),
    );
    const { params, manager } = await createHistory("openai");
    params.prompt = "hello";
    manager.appendMessage(assistantMessage("previous turn", Date.now()));
    const harness = createStartedThreadHarness();
    params.inputProvenance = { kind: "inter_session", sourceTool: "sessions_send" };
    (params.config ??= {}).agents = { defaults: { model: { primary: "openai/gpt-5.5" } } };
    const run = runCodexAppServerAttempt(params);
    await run.waitForTurnAccepted();
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    await run;
    expect(beforePromptBuild).toHaveBeenCalledTimes(2);
    const [hookInput, hookContext] = mockCall(beforePromptBuild, "before_prompt_build");
    const firstHookInput = requireRecord(hookInput, "hook input");
    expect(firstHookInput.prompt).toBe("hello");
    expect(firstHookInput.messages).toEqual([
      expect.objectContaining({
        role: "assistant",
        content: [{ type: "text", text: "previous turn" }],
      }),
    ]);
    for (const [event] of beforePromptBuild.mock.calls) {
      expect(event).toMatchObject({ currentUserMessage: "hello" });
    }
    const lastHookInput = requireRecord(
      mockCall(beforePromptBuild, "before_prompt_build", 1)[0],
      "hook input",
    );
    expect(lastHookInput.prompt).toMatch(
      /\[assistant\]\nprevious turn[\s\S]*<\/conversation_context>\n\nCurrent user request:\nhello$/,
    );
    expect(lastHookInput.prompt).not.toMatch(/queued context|tail context/);
    assert(typeof lastHookInput.prompt === "string");
    const expectedInput = `queued context\n\n${lastHookInput.prompt}\n\ntail context`;
    expect(hookContext).toMatchObject({
      runId: "run-1",
      sessionId: params.sessionId,
      modelProviderId: params.provider,
      modelId: params.modelId,
      inputProvenance: { kind: "inter_session", sourceTool: "sessions_send" },
    });
    const wrappedPluginSystemContext = (text: string) =>
      `---\n\nOpenClaw plugin-injected system context. This block is not workspace file content.\n\n${text}\n\n---`;
    const pluginSystemContexts = `${wrappedPluginSystemContext("pre system")}\n\n${wrappedPluginSystemContext("post system")}`;
    const developerInstructions = requestParams(harness, "thread/start").developerInstructions;
    assert(typeof developerInstructions === "string");
    expect(developerInstructions.split("custom codex system")).toHaveLength(2);
    expect(developerInstructions.split(pluginSystemContexts)).toHaveLength(2);
    expect(developerInstructions.indexOf("custom codex system")).toBeLessThan(
      developerInstructions.indexOf(pluginSystemContexts),
    );
    expect(requestParams(harness, "turn/start").input).toEqual([
      { type: "text", text: expectedInput, text_elements: [] },
    ]);
    expect(mockCall(llmInput, "llm_input")[0]).toMatchObject({
      prompt: expectedInput,
      historyMessages: [],
    });
  });
});
