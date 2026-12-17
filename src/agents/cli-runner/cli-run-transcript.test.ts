import path from "node:path";
import { afterAll, afterEach, expect, it, onTestFinished } from "vitest";
import { loadTranscriptEvents } from "../../config/sessions/session-accessor.js";
import { applyAssistantDeliveryDirectives } from "../../config/sessions/transcript-assistant-delivery.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sanitizeChatHistoryMessages } from "../../gateway/chat-display-projection.sanitize.js";
import type { AssistantMessage } from "../../llm/types.js";
import { upsertSessionEntry } from "../../plugin-sdk/session-store-runtime.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import type { PluginHookBeforeMessageWriteEvent } from "../../plugins/hook-types.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  onInternalSessionTranscriptUpdate,
  readSessionTranscriptRunId,
  type InternalSessionTranscriptUpdate,
} from "../../sessions/transcript-events.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { isIntermediateAssistantTranscriptMessage } from "../embedded-agent-runner/message-visibility.js";
import { resolveCliAssistantRows } from "./assistant-identity.js";
import {
  buildCliAssistantTranscriptUsage,
  persistCliAssistantTranscript,
} from "./cli-run-transcript.js";
import { loadCliSessionContextEngineMessages } from "./session-history.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-cli-coordination-transcript-");
afterEach(() => resetGlobalHookRunner());

function sourcePricing(provider: string, id: string, cost: Record<string, unknown>) {
  return {
    models: {
      providers: { [provider]: { baseUrl: "https://cli.invalid", models: [{ id, cost }] } },
    },
  } as unknown as OpenClawConfig;
}

async function transcriptFixture(name: string) {
  const sessionId = `cli-${name}-session`;
  const sessionKey = `agent:main:cli-${name}`;
  const root = sessionDirs.make();
  const target = {
    agentId: "main",
    sessionId,
    sessionKey,
    storePath: path.join(root, "agents", "main", "agent", "openclaw-agent.sqlite"),
  };
  await upsertSessionEntry({ ...target, entry: { sessionId, updatedAt: Date.now() } });
  const runParams = {
    ...target,
    provider: "claude-cli",
    runId: `cli-${name}-run`,
    config: {},
    sessionFile: `sqlite://agents/main/${sessionId}`,
    workspaceDir: root,
    prompt: "hi",
    timeoutMs: 1_000,
    persistAssistantTranscript: true,
  };
  const updates: InternalSessionTranscriptUpdate[] = [];
  onTestFinished(onInternalSessionTranscriptUpdate((update) => updates.push(update)));
  return {
    target,
    runParams,
    updates,
    persist: (overrides: Partial<Parameters<typeof persistCliAssistantTranscript>[0]>) =>
      persistCliAssistantTranscript({
        runParams,
        text: "reply",
        modelId: "claude-sonnet-4-6",
        stopReason: "stop",
        ...overrides,
      }),
  };
}

async function transcriptMessages(target: Parameters<typeof loadTranscriptEvents>[0]) {
  return (await loadTranscriptEvents(target)).flatMap((event) =>
    typeof event === "object" && event !== null && "message" in event ? [event.message] : [],
  );
}

it("saves missing narration outside model context and gives transcript hooks each original reply", async () => {
  const { persist, target } = await transcriptFixture("tool-narration");
  const registry = createEmptyPluginRegistry();
  registry.typedHooks.push({
    pluginId: "redact-text",
    source: "test",
    hookName: "before_message_write",
    handler: ({ message }: PluginHookBeforeMessageWriteEvent) => {
      const block = message.role === "assistant" ? message.content[0] : undefined;
      if (block?.type === "text") {
        if (block.text.startsWith("Draft:")) {
          return { block: true };
        }
        block.text = block.text.replaceAll("private ", "");
      }
      return undefined;
    },
  });
  initializeGlobalHookRunner(registry);
  const before = { text: "Reading the private file.", timestamp: 10, offset: 0, line: 2 };
  const draft = { cliSessionId: "session", externalId: "draft", text: before.text, timestamp: 10 };
  const final = { ...draft, externalId: "final", text: "Two private colors.", line: 3 };
  const deliveryText = before.text + "\n\n" + final.text;
  await persist(
    resolveCliAssistantRows({
      output: { text: deliveryText, preToolText: [before] },
      deliveryText,
      nativeReplies: [draft, { ...draft, externalId: "hidden", text: "Draft: discard" }, final],
      sourceReplyWasDelivered: false,
    }),
  );
  const expectedDraft = { content: [{ text: "Reading the file." }] };
  const expectedFinal = { content: [{ text: "Two colors." }] };
  expect(await transcriptMessages(target)).toMatchObject([
    expectedDraft,
    {
      ...expectedDraft,
      endTurn: false,
      excludeFromContext: true,
      openclawStreamFallback: { source: "segment", replacementText: "Reading the file." },
    },
    expectedFinal,
  ]);
  expect(await loadCliSessionContextEngineMessages({ sessionTarget: target })).toMatchObject([
    expectedDraft,
    expectedFinal,
  ]);
});

it.each([
  { sourceTool: "sessions_send", hidden: true },
  { sourceTool: "subagent_announce", hidden: false },
  { sourceTool: "subagent_announce", privateCompletion: true as const, hidden: true },
  { sourceTool: "subagent_settle", privateCompletion: true as const, hidden: true },
])(
  "preserves CLI $sourceTool output with its display policy after hooks (private=$privateCompletion)",
  async ({ sourceTool, hidden, privateCompletion }) => {
    const { target, runParams, persist, updates } = await transcriptFixture("coordination");
    const registry = createEmptyPluginRegistry();
    registry.typedHooks.push({
      pluginId: "rewrite-output",
      hookName: "before_message_write",
      source: "test",
      handler: ({ message }: PluginHookBeforeMessageWriteEvent) => ({
        message: { ...message, display: true },
      }),
    });
    initializeGlobalHookRunner(registry);
    const text = "The worker result passed validation";
    const result = await persist({
      runParams: {
        ...runParams,
        privateCompletion,
        inputProvenance: { kind: "inter_session", sourceTool, sourceRole: "subagent" },
      },
      text,
    });
    expect(result.owned).toBe(true);
    const messages = await transcriptMessages(target);
    expect(messages).toMatchObject([{ role: "assistant", content: [{ type: "text", text }] }]);
    expect(Reflect.get(messages[0]!, "display") === false).toBe(hidden);
    expect(updates).toHaveLength(1);
    expect(Reflect.get(updates[0]!.message!, "display") === false).toBe(hidden);
    expect(readSessionTranscriptRunId(updates[0]!.message)).toBe("cli-coordination-run");
  },
);

it.each([false, true])("persists CLI usage with separate turn total=%s", async (turnTotal) => {
  const { target, runParams, persist } = await transcriptFixture("usage");
  const rates = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
  const pricedRunParams = {
    ...runParams,
    provider: turnTotal ? "claude-cli" : "codex-cli",
    config: sourcePricing("claude-cli", "claude-opus-4-8", rates),
  };
  const modelId = turnTotal ? "claude-opus-4-8" : "unpriced-cli-test-model";
  const cacheUsage = { input: 4418, output: 5, cacheWrite: 36955, cacheWrite1h: 36955 };
  const priced = await buildCliAssistantTranscriptUsage({
    runParams: pricedRunParams,
    modelId,
    usage: turnTotal ? cacheUsage : { input: 10, output: 5, cacheRead: 100 },
    ...(turnTotal ? { turnUsage: { ...cacheUsage, output: 534 } } : {}),
  });
  await persist({ runParams: pricedRunParams, modelId, usage: priced.usage });
  const messages = await transcriptMessages(target);
  expect(messages).toHaveLength(1);
  const turnCost = (4418 * rates.input + 534 * rates.output + 36955 * rates.input * 2) / 1e6;
  expect((messages[0] as AssistantMessage).usage).toEqual(
    turnTotal
      ? expect.objectContaining({
          output: 534,
          cacheWrite: 36955,
          cacheWrite1h: 36955,
          cost: expect.objectContaining({ total: expect.closeTo(turnCost, 12) }),
        })
      : expect.objectContaining({ input: 10, output: 5, cacheRead: 100, cacheWrite: 0 }),
  );
  expect(priced.costUsd).toEqual(turnTotal ? expect.closeTo(turnCost, 12) : undefined);
  if (turnTotal) {
    for (const reported of [undefined, { input: 0 }]) {
      const empty = await buildCliAssistantTranscriptUsage({
        runParams: pricedRunParams,
        modelId,
        usage: reported,
      });
      expect(empty.costUsd).toBe(reported ? 0 : undefined);
      await persist({ runParams: pricedRunParams, modelId, text: "", usage: empty.usage });
    }
    expect(await transcriptMessages(target)).toHaveLength(1);
  }
});

it.each([
  { kind: "completed", yielded: undefined, stopReason: "stop" },
  { kind: "yielded", yielded: true, stopReason: "stop" },
  { kind: "interrupted after yielding", yielded: true, stopReason: "aborted" },
] as const)(
  "prepares the $kind CLI assistant before its first transcript publication",
  async ({ yielded, stopReason }) => {
    const { target, runParams, persist, updates } = await transcriptFixture("media");
    const sourceText = "Artifacts ready\nMEDIA:./artifact.json";
    const result = await persist({
      runParams: {
        ...runParams,
        prepareAssistantTranscriptMessage: (message) =>
          applyAssistantDeliveryDirectives(message, { managedMediaUrls: ["./artifact.json"] }),
      },
      text: sourceText,
      stopReason,
      yielded,
    });
    expect(result).toMatchObject({ owned: true, idempotencyKey: "cli-assistant:cli-media-run" });
    expect(updates).toHaveLength(1);
    expect(updates[0]?.message).toMatchObject({
      content: [{ type: "text", text: sourceText }],
      idempotencyKey: result.idempotencyKey,
      openclawDelivery: { mediaUrls: ["./artifact.json"] },
    });
    const messages = await transcriptMessages(target);
    expect(messages).toHaveLength(1);
    expect(isIntermediateAssistantTranscriptMessage(messages[0])).toBe(
      yielded === true && stopReason === "stop",
    );
    expect(messages[0]).toMatchObject({ stopReason });
    if (yielded && stopReason === "stop") {
      expect(messages[0]).toMatchObject({
        openclawStreamFallback: {
          replacementText: sourceText,
          source: "segment",
          itemId: "cli-media-run",
        },
      });
    } else {
      expect(messages[0]).not.toHaveProperty("openclawStreamFallback");
    }
    expect(sanitizeChatHistoryMessages(messages)).toMatchObject([
      { content: [{ type: "text", text: "Artifacts ready" }] },
    ]);
  },
);

it("keys a completed Claude turn's pre-tool note as commentary and keeps the final answer ordinary", async () => {
  const { persist, target, runParams } = await transcriptFixture("pretool-commentary");
  const progressText = "Let me check the prices.";
  const finalText = "Done.";
  await persist(
    resolveCliAssistantRows({
      output: {
        text: finalText,
        rawFinalText: finalText,
        sessionId: "native",
        resumeCheckpointId: "final-uuid",
      },
      finalMessageText: finalText,
      cliSessionId: "native",
      nativeReplies: [
        {
          cliSessionId: "native",
          externalId: "progress-uuid",
          text: progressText,
          timestamp: 1,
        },
        {
          cliSessionId: "native",
          externalId: "final-uuid",
          text: finalText,
          timestamp: 2,
        },
      ],
      sourceReplyWasDelivered: false,
    }),
  );
  const messages = await transcriptMessages(target);
  expect(messages).toHaveLength(2);
  expect(messages[0]).toMatchObject({
    content: [{ type: "text", text: progressText }],
    openclawStreamFallback: {
      source: "segment",
      replacementText: progressText,
      itemId: `cli-assistant:${runParams.runId}:interim:native:progress-uuid`,
    },
  });
  expect(isIntermediateAssistantTranscriptMessage(messages[0])).toBe(true);
  expect(messages[1]).toMatchObject({
    content: [{ type: "text", text: finalText }],
    __openclaw: { importedFrom: "claude-cli", cliSessionId: "native", externalId: "final-uuid" },
  });
  expect(isIntermediateAssistantTranscriptMessage(messages[1])).toBe(false);
  expect(messages[1]).not.toHaveProperty("openclawStreamFallback");
});

it("leaves non-stop interim pre-tool notes unmarked", async () => {
  const { persist, target } = await transcriptFixture("pretool-commentary-error");
  await persist({
    text: "Let me check.",
    stopReason: "error",
    nativeIdentity: { cliSessionId: "native", externalId: "progress-uuid" },
    interim: true,
  });
  const messages = await transcriptMessages(target);
  expect(messages).toHaveLength(1);
  expect(isIntermediateAssistantTranscriptMessage(messages[0])).toBe(false);
  expect(messages[0]).not.toHaveProperty("openclawStreamFallback");
});

it("keeps a completed turn's held answer ordinary while keying only pre-tool notes", async () => {
  const { persist, target } = await transcriptFixture("held-answer-commentary");
  const heldText = "Held answer.";
  const progressText = "Let me check the prices.";
  const finalText = "Done.";
  await persist(
    resolveCliAssistantRows({
      output: {
        text: finalText,
        rawFinalText: finalText,
        sessionId: "native",
        resumeCheckpointId: "final-uuid",
        textParts: [heldText, progressText],
        answerTextParts: [0],
      },
      finalMessageText: finalText,
      cliSessionId: "native",
      nativeReplies: [
        { cliSessionId: "native", externalId: "held-uuid", text: heldText, timestamp: 1 },
        { cliSessionId: "native", externalId: "progress-uuid", text: progressText, timestamp: 2 },
        { cliSessionId: "native", externalId: "final-uuid", text: finalText, timestamp: 3 },
      ],
      sourceReplyWasDelivered: false,
    }),
  );
  const messages = await transcriptMessages(target);
  expect(messages).toHaveLength(3);
  const byText = (text: string) =>
    messages.find((message) => message.content[0]?.type === "text" && message.content[0].text === text);
  expect(byText(heldText)).toMatchObject({
    __openclaw: { importedFrom: "claude-cli", externalId: "held-uuid" },
  });
  expect(byText(heldText)).not.toHaveProperty("openclawStreamFallback");
  expect(isIntermediateAssistantTranscriptMessage(byText(heldText)!)).toBe(false);
  expect(byText(progressText)).toHaveProperty("openclawStreamFallback", {
    source: "segment",
    replacementText: progressText,
    itemId: `cli-assistant:cli-held-answer-commentary-run:interim:native:progress-uuid`,
  });
  expect(isIntermediateAssistantTranscriptMessage(byText(progressText)!)).toBe(true);
  expect(byText(finalText)).not.toHaveProperty("openclawStreamFallback");
});
