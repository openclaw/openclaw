import fs from "node:fs/promises";
import path from "node:path";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { afterEach, describe, expect, it } from "vitest";
import { convertToLlm } from "../../packages/agent-core/src/harness/messages.js";
import { convertResponsesMessages } from "../../packages/ai/src/transports/openai-responses-replay-messages-internal.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { makeTextToolResult } from "../../test/helpers/text-tool-result.js";
import { makeUserMessage } from "../../test/helpers/user-message.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createOpenClawReadTool } from "./agent-tools.read.js";
import { buildExecForegroundResult } from "./bash-tools.exec-support.js";
import { createPromptCacheRequestObserver } from "./embedded-agent-runner/prompt-cache-request-observer.js";
import { guardSessionManager } from "./session-tool-result-guard-wrapper.js";
import { installSessionToolResultGuard } from "./session-tool-result-guard.js";
import { sessionManagerAppendPromptContext } from "./sessions/model-prompt-projection-append.js";
import { sessionManagerReleaseTranscript } from "./sessions/session-manager-core.js";
import { withSessionManagerWrite } from "./sessions/session-manager-write-admission.js";
import { createReadTool } from "./sessions/tools/read.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";
import { sanitizeTranscriptMessage } from "./transcript-sanitize.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type AppendMessage = Parameters<SessionManager["appendMessage"]>[0];
const asAppendMessage = (message: unknown) => message as AppendMessage;
const call = (id = "call_1", name = "read") =>
  makeAgentAssistantMessage({
    content: [{ type: "toolCall", id, name, arguments: {} }],
    stopReason: "toolUse",
  });
const assistant = (text: string) =>
  makeAgentAssistantMessage({ content: [{ type: "text", text }] });
const result = (text: string, toolName = "read") =>
  makeTextToolResult("call_1", toolName, text, false, 1);

function setup(options?: Parameters<typeof installSessionToolResultGuard>[1]) {
  const sm = SessionManager.inMemory();
  return { sm, guard: installSessionToolResultGuard(sm, options) };
}
function messages(sm: SessionManager): AgentMessage[] {
  return sm.getEntries().flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
}
function roles(sm: SessionManager, expected: AgentMessage["role"][]) {
  const persisted = messages(sm);
  expect(persisted.map((message) => message.role)).toEqual(expected);
  return persisted;
}
function resultText(sm: SessionManager) {
  const message = messages(sm).find((item) => item.role === "toolResult");
  const text = message?.content.find((block) => block.type === "text")?.text;
  return text;
}

describe("installSessionToolResultGuard", () => {
  it("rejects released custom-message writers before invoking hooks", async () => {
    let hookRan = false;
    const { sm } = setup({
      beforeMessageWriteHook: () => {
        hookRan = true;
        return { block: true };
      },
    });
    sm[sessionManagerReleaseTranscript]();
    expect(() => sm.appendCustomMessageEntry("context", "private", false)).toThrow("released");
    await expect(sm.appendCustomMessageEntryAsync("context", "private", false)).rejects.toThrow(
      "released",
    );
    await expect(
      sm[sessionManagerAppendPromptContext](
        {
          role: "custom",
          customType: "context",
          content: "private",
          display: false,
          timestamp: 1,
        },
        async () => undefined,
      ),
    ).rejects.toThrow("released");
    expect(hookRan).toBe(false);
  });

  it("captures custom JSON before queued writes without write hooks", async () => {
    const { sm } = setup();
    const serialized = { content: "serialized", details: "saved" };
    const content = [
      {
        type: "text" as const,
        text: "original",
        toJSON: () => ({ type: "text", text: serialized.content }),
      },
    ];
    const gate = createDeferred();
    const held = withSessionManagerWrite(sm, () => gate.promise);
    try {
      const append: Promise<string> = sm.appendCustomMessageEntryAsync("context", content, false, {
        toJSON: () => ({ text: serialized.details }),
      });
      serialized.content = "changed";
      serialized.details = "changed";
      gate.resolve();
      await Promise.all([held, append]);
    } finally {
      gate.resolve();
      await held;
    }
    expect(sm.buildSessionContext().messages).toEqual([
      expect.objectContaining({
        content: [{ type: "text", text: "serialized" }],
        details: { text: "saved" },
      }),
    ]);
  });

  it.each(["appendCustomMessageEntry", "appendCustomMessageEntryAsync"] as const)(
    "redacts or blocks custom transcript writes through %s",
    async (append) => {
      const { sm } = setup({
        beforeMessageWriteHook: ({ message }) => {
          if (message.role !== "custom") {
            return undefined;
          }
          return message.content === "blocked"
            ? { block: true }
            : {
                message: {
                  ...message,
                  customType:
                    message.customType === "openclaw.system-update"
                      ? "redacted-context"
                      : message.customType,
                  content: "redacted",
                  details: { text: "redacted" },
                },
              };
        },
      });
      expect(await sm[append]("context", "blocked", false, { text: "private" })).toBe("");
      expect(sm.getEntries()).toEqual([]);
      expect(sm.getLeafId()).toBeNull();
      const entryId = await sm[append]("context", "private", false, { text: "private" });
      expect(entryId).toBeTruthy();
      expect(sm.getEntries()[0]?.id).toBe(entryId);
      expect(await sm[append]("context", "blocked", false)).toBe("");
      expect(sm.getLeafId()).toBe(entryId);
      expect(sm.buildSessionContext().messages).toEqual([
        expect.objectContaining({
          role: "custom",
          customType: "context",
          content: "redacted",
          details: { text: "redacted" },
        }),
      ]);
      await sm[append]("openclaw.system-update", "private", false, {
        kind: "runtime-context",
        turnScoped: true,
        replay: "append",
      });
      expect(sm.buildSessionContext().messages.at(-1)).toMatchObject({
        customType: "openclaw.system-update",
        content: "redacted",
        details: { text: "redacted", kind: "runtime-context", turnScoped: true, replay: "append" },
      });
    },
  );

  it.each(["assistant", "toolResult"] as const)(
    "publishes %s ownership before projection without adopting transcript-only edits",
    (role) => {
      const live = role === "assistant" ? call() : result("live result");
      const originalContent = structuredClone(live.content);
      const { sm } = setup({
        runId: "synthetic-run",
        beforeMessageWriteHook: ({ message }) => {
          expect(message).toMatchObject({ __openclaw: { runId: "synthetic-run" } });
          return { message: { ...message, content: [{ type: "text", text: "transcript-only" }] } };
        },
      });
      sm.appendMessage(live);
      expect(live).toMatchObject({ __openclaw: { runId: "synthetic-run" } });
      expect(live.content).toEqual(originalContent);
      expect(messages(sm)[0]).toMatchObject({
        __openclaw: { runId: "synthetic-run" },
        content: [{ type: "text", text: "transcript-only" }],
      });
    },
  );

  it.each(["appendMessage", "appendMessageAsync"] as const)(
    "keeps guarded live continuation and cold replay append-only through %s",
    async (append) => {
      await withEnvAsync({ OPENCLAW_PROMPT_CACHE_ASSERT: "1" }, async () => {
        const { sm } = setup({ runId: "synthetic-run" });
        const live = [makeUserMessage("Read the fixture", 1), call(), result("fixture result")];
        for (const message of live) {
          await sm[append](message);
        }
        const model = makeProviderModelFixture<"openai-responses">({
          id: "test-model",
          name: "Test model",
          api: "openai-responses",
          provider: "openai",
          baseUrl: "https://example.invalid/v1",
          contextWindow: 32_000,
          maxTokens: 1_024,
        });
        const context = {
          systemPrompt: "Stable fixture instructions",
          messages: convertToLlm(live),
        };
        const observer = createPromptCacheRequestObserver(
          { sessionId: sm.getSessionId(), streamStrategy: "test" },
          () => {},
        );
        await observer.onModelRequest(model, context);
        observer.onModelUsage({ cacheRead: 8_000 });
        const replay = SessionManager.fromEntries(sm.getPersistedEntries()).buildSessionContext();
        const replayContext = { ...context, messages: convertToLlm(replay.messages) };
        const providers = new Set(["openai"]);
        const input = convertResponsesMessages(model, context, providers);
        const encoded = JSON.stringify(input);
        expect(input.at(-1)).toEqual({
          type: "function_call_output",
          call_id: "call_1",
          output: "fixture result",
        });
        expect(JSON.stringify(convertResponsesMessages(model, replayContext, providers))).toBe(
          encoded,
        );
        expect(await observer.onModelRequest(model, replayContext)).toMatchObject({
          prefixUnchanged: true,
          changes: null,
        });
      });
    },
  );

  it.each(["assistant", "toolResult"] as const)(
    "does not rewrite immutable %s replay before projection",
    (role) => {
      const replay = Object.freeze({
        ...(role === "assistant" ? call() : result("recorded result")),
        __openclaw: Object.freeze({ runId: "recorded-run" }),
      });
      const before = structuredClone(replay);
      const projected: AgentMessage[] = [];
      const { sm } = setup({
        runId: "new-run",
        beforeMessageWriteHook: ({ message }) => {
          projected.push(message);
          return undefined;
        },
      });
      sm.appendMessage(replay);
      expect(replay).toEqual(before);
      expect(projected[0]).toEqual(before);
    },
  );

  it("keeps execution and completion receipts through the session result cap", () => {
    const { sm } = setup({ maxToolResultChars: 4_000 });
    const output = buildExecForegroundResult({
      outcome: {
        status: "completed",
        exitCode: 0,
        exitSignal: null,
        durationMs: 1,
        aggregated: "x".repeat(80_000),
        timedOut: false,
      },
      warningText: "w".repeat(80_000),
      session: { totalOutputChars: 160_000, output: { length: 80_000 } },
    });
    expect(output.details).toMatchObject({ aggregated: "x".repeat(80_000) });
    const content = output.content[0];
    if (!content || content.type !== "text") {
      throw new Error("expected text result");
    }
    sm.appendMessage(call());
    sm.appendMessage(result(content.text));
    expect(resultText(sm)).toMatch(
      /^\[earlier output was discarded at the retention cap and cannot be recovered\]/,
    );
    expect(resultText(sm)).toMatch(/\[\.\.\. \d+ chars omitted\]/);
    const collector = setup({ maxToolResultChars: 4_000 }).sm;
    const facts = { runId: "done-run", sessionKey: "agent:main:subagent:w", label: "W" };
    const completion = { ...facts, status: "done", result: "x".repeat(40_000) };
    collector.appendMessage(call("call_1", "agents_wait"));
    const mixed = { completed: [completion], errors: [{ runId: "gone", error: "not_found" }] };
    collector.appendMessage({
      ...result(JSON.stringify(mixed), "agents_wait"),
      details: mixed,
    });
    expect(messages(collector).find((message) => message.role === "toolResult")).toMatchObject({
      subagentCompletions: [facts],
      subagentCollectionErrors: 1,
    });
    expect(resultText(collector)).not.toContain(completion.result);
  });

  it("marks an exec output file cut at its limit as partial", () => {
    const outputFile = {
      path: "/tmp/openclaw-exec-1.log",
      bytes: 64,
      limitReached: true,
      write() {},
      close: async () => true,
      remove: async () => {},
    };
    const output = buildExecForegroundResult({
      outcome: {
        status: "completed",
        exitCode: 0,
        exitSignal: null,
        durationMs: 1,
        aggregated: "x",
        timedOut: false,
      },
      session: { totalOutputChars: 128, output: { length: 1 }, outputFile },
    });
    expect(output.details).toMatchObject({
      spill: { path: outputFile.path, truncated: true },
    });
    expect(output.content[0]).toMatchObject({
      text: expect.stringContaining("file limit was discarded"),
    });
  });

  it("preserves ordering with multiple tool calls and partial results", () => {
    const { sm, guard } = setup();
    sm.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [
          { type: "toolCall", id: "call_a", name: "one", arguments: {} },
          { type: "toolUse", id: "call_b", name: "two", arguments: {} },
        ],
      }),
    );
    sm.appendMessage(
      asAppendMessage({
        role: "toolResult",
        toolUseId: "call_a",
        content: [{ type: "text", text: "a" }],
        isError: false,
      }),
    );
    sm.appendMessage(assistant("after tools"));
    const persisted = roles(sm, ["assistant", "toolResult", "toolResult", "assistant"]);
    expect(persisted[2]).toMatchObject({ toolCallId: "call_b", isError: true });
    expect(guard.getPendingIds()).toEqual([]);
  });

  it("does not synthesize older pending results before a new assistant tool-call turn", () => {
    const { sm, guard } = setup();
    sm.appendMessage(call());
    sm.appendMessage(call("call_2", "exec"));
    sm.appendMessage(result("real output"));
    const persisted = roles(sm, ["assistant", "assistant", "toolResult"]);
    expect(persisted[2]).toMatchObject({ toolCallId: "call_1", isError: false });
    expect(JSON.stringify(persisted)).not.toContain("missing tool result");
    expect(guard.getPendingIds()).toEqual(["call_2"]);
  });

  it("repairs pending calls only after the streamed response changes", () => {
    const { sm, guard } = setup({ missingToolResultText: "aborted" });
    sm.appendMessage({ ...call(), turnId: "turn_1" });
    sm.appendMessage({
      ...assistant("Checking now."),
      turnId: "turn_1",
      responseId: "resp_1",
      stopReason: "toolUse",
    });
    roles(sm, ["assistant", "assistant"]);
    expect(guard.getPendingIds()).toEqual(["call_1"]);
    sm.appendMessage({ ...assistant("Done."), responseId: "resp_2" });
    roles(sm, ["assistant", "assistant", "toolResult", "assistant"]);
    expect(resultText(sm)).toBe("aborted");
    expect(guard.getPendingIds()).toEqual([]);
  });

  it("clears disabled-synthesis pending state across replacement and dropped calls", () => {
    const { sm, guard } = setup({ allowSyntheticToolResults: false });
    sm.appendMessage(call());
    sm.appendMessage(call("call_2"));
    expect(guard.getPendingIds()).toEqual(["call_2"]);
    sm.appendMessage(
      asAppendMessage({
        role: "assistant",
        content: [
          { type: "toolCall", id: "missing-input", name: "read" },
          { type: "toolCall", id: "bad-name", name: "invalid name", arguments: {} },
        ],
      }),
    );
    roles(sm, ["assistant", "assistant"]);
    expect(guard.getPendingIds()).toEqual([]);
  });

  it("blocks user persistence and reports the blocked message", () => {
    const blocked: AgentMessage[] = [];
    const { sm } = setup({
      beforeMessageWriteHook: () => ({ block: true }),
      onUserMessageBlocked: (message) => {
        blocked.push(message);
      },
    });
    sm.appendMessage(makeUserMessage("hidden", 1));
    expect(messages(sm)).toEqual([]);
    expect(blocked).toMatchObject([{ role: "user", content: "hidden" }]);
  });

  it("consumes runtime attribution when a hook blocks the marker before the next user", () => {
    let writes = 0;
    const context = {
      nextUserMessagePersistence: "runtime" as const,
      beforeMessageWriteHook: () => (writes++ === 0 ? { block: true } : undefined),
    };
    const { sm } = setup({ captureMessageContext: () => context });
    sm.appendMessage(makeUserMessage("runtime-only marker", 1));
    sm.appendMessage(makeUserMessage("actual user", 2));

    expect(messages(sm)).toEqual([{ role: "user", content: "actual user", timestamp: 2 }]);
  });

  it("preserves correlation IDs while backfilling names through persistence transforms", () => {
    const { sm, guard } = setup({
      beforeMessageWriteHook: ({ message }) => ({
        message: sanitizeTranscriptMessage(message),
      }),
    });
    const id = "call_fixture|fc-" + "a".repeat(24);
    sm.appendMessage(asAppendMessage({ role: "assistant", content: call(id).content }));
    sm.appendMessage({ ...result("observed", "   "), toolCallId: id });
    guard.flushPendingToolResults();
    expect(roles(sm, ["assistant", "toolResult"])[1]).toMatchObject({
      toolName: "read",
      toolCallId: id,
      isError: false,
    });
    expect(guard.getPendingIds()).toEqual([]);
  });

  it("repairs blocked results with canonical synthetic IDs after transforms", () => {
    const { sm, guard } = setup({
      transformMessageForPersistence: (message) => {
        if (message.role === "assistant") {
          return {
            ...message,
            content: [{ type: "toolCall", id: "p:call_1", name: "read", arguments: {} }],
          };
        }
        return message.role === "toolResult"
          ? { ...message, toolCallId: "p:" + message.toolCallId }
          : message;
      },
      beforeMessageWriteHook: ({ message }) =>
        message.role === "toolResult"
          ? !message.isError
            ? { block: true }
            : { message: { ...message, content: [{ type: "text", text: "safe failure" }] } }
          : undefined,
    });
    sm.appendMessage(call());
    expect(sm.appendMessage({ ...result("blocked"), toolCallId: "p:call_1" })).toBeUndefined();
    expect(guard.getPendingIds()).toEqual(["p:call_1"]);
    guard.flushPendingToolResults();
    expect(roles(sm, ["assistant", "toolResult"])[1]).toMatchObject({
      toolCallId: "p:call_1",
      toolName: "read",
      isError: true,
      content: [{ type: "text", text: "safe failure" }],
    });
  });

  it.each([["source.ts", "API_TOKEN = computeToken()\n"]])(
    "preserves %s read bytes in model context and transcript",
    async (fileName, text) => {
      const workspace = tempDirs.make("tool-result-fidelity-");
      await fs.writeFile(path.join(workspace, fileName), text);
      const read = createOpenClawReadTool(createReadTool(workspace));
      const output = await read.execute("call_1", { path: fileName });
      const sm = guardSessionManager(SessionManager.inMemory(), {
        config: { logging: { redactPatterns: ["fixture-token-[a-z0-9]+"] } },
      });
      sm.appendMessage(call());
      sm.appendMessage({ ...result(""), content: output.content, details: output.details });
      expect(output.content).toEqual([{ type: "text", text }]);
      expect(resultText(sm)).toBe(text);
      const modelResult = sm
        .buildSessionContext()
        .messages.find((message) => message.role === "toolResult");
      expect(modelResult?.content).toEqual([{ type: "text", text }]);
    },
  );

  it("suppresses only the next persisted user message when requested", () => {
    const { sm } = setup({ suppressNextUserMessagePersistence: true });
    sm.appendMessage(makeUserMessage("first", 1));
    sm.appendMessage(makeUserMessage("second", 2));
    expect(messages(sm)).toMatchObject([{ role: "user", content: "second" }]);
  });

  it("suppresses transcript-only assistants while retaining tool calls", () => {
    const { sm } = setup({ suppressTranscriptOnlyAssistantPersistence: true });
    sm.appendMessage(asAppendMessage({ role: "assistant", content: "private room-event note" }));
    sm.appendMessage(call("call_1", "message"));
    expect(messages(sm)).toMatchObject([
      { role: "assistant", content: [{ type: "toolCall", id: "call_1" }] },
    ]);
  });

  it("drops complete echoed recovery replies before persistence while preserving fragment quotes", () => {
    const injected =
      "Your turn ended without a final reply. Give results, not progress. Note unfinished work. Do not repeat completed tool calls or restart from scratch. Do not call tools in this step. Your reply goes directly to the user; output only the final answer with no plan, status narration, or reference to these instructions.";
    const echoed = `> "${injected}"`;
    const diagnosticWithFragments =
      'Diagnostics quoted "output only the final answer with no plan" and "output only the final answer with no plan" before reporting: Disk has 12 GB free.';
    const sm = guardSessionManager(SessionManager.inMemory(), {
      suppressEchoedAssistantInstruction: injected,
    });
    sm.appendMessage(assistant(echoed));
    sm.appendMessage(call("call_1", "read"));
    sm.appendMessage(result("ok"));
    sm.appendMessage(assistant(diagnosticWithFragments));
    expect(messages(sm).map((entry) => entry.role)).toEqual([
      "assistant",
      "toolResult",
      "assistant",
    ]);
    expect(messages(sm)[2]).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: diagnosticWithFragments }],
    });

    // Reusing the guarded SessionManager for an ordinary attempt clears echo suppression.
    guardSessionManager(sm, {});
    sm.appendMessage(assistant(echoed));
    expect(messages(sm)).toHaveLength(4);
  });
});
