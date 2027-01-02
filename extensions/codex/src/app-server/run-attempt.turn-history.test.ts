import path from "node:path";
import {
  createTurnHistoryHarness,
  registerTurnHistoryContract,
} from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { nativeCommandItem } from "./codex-app-server.test-fixtures.js";
import { projectCodexModelHistory } from "./codex-model-history.js";
import { itemNotification, turnCompleted } from "./protocol.test-helpers.js";
import {
  bindProductionHarnessHostCapabilitiesForTest,
  createParams,
  createStartedThreadHarness,
  fastWait,
  queueActiveRunMessageForTest,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
} from "./run-attempt-test-harness.js";

setupRunAttemptTestHooks({ sessionOwner: null });

let phase: string | undefined;
type CodexPlay = {
  split: (first: string, rest: string, between: () => Promise<void>) => Promise<void>;
};
const harness = createTurnHistoryHarness<
  CodexPlay,
  { abortSignal?: AbortSignal },
  Awaited<ReturnType<typeof runCodexAppServerAttempt>>
>(async (run, play, options) => {
  const params = createParams(path.join(run.workspaceDir, "session.jsonl"), run.workspaceDir, {
    prompt: run.prompt,
    runId: run.runId,
    sessionId: run.scope.sessionId,
    sessionKey: run.scope.sessionKey,
  });
  params.agentId = run.scope.agentId;
  params.sessionTarget = run.scope;
  params.userTurnTranscriptRecorder = run.promptRecorder;
  params.abortSignal = options?.abortSignal;
  params.timeoutMs = 30_000;
  const closeHost = await bindProductionHarnessHostCapabilitiesForTest(params);
  const server = createStartedThreadHarness();
  try {
    const attempt = runCodexAppServerAttempt(params);
    await attempt.waitForTurnAccepted();
    let messages = 0;
    await play({
      say: async (text) => {
        const item = {
          type: "agentMessage",
          id: `message-${++messages}`,
          ...(phase ? { phase } : {}),
        };
        await server.notify(itemNotification("item/started", { ...item, text: "" }));
        await server.notify(itemNotification("item/completed", { ...item, text }));
      },
      split: async (first, rest, between) => {
        const item = {
          type: "agentMessage",
          id: `message-${++messages}`,
          ...(phase ? { phase } : {}),
        };
        await server.notify(itemNotification("item/started", { ...item, text: "" }));
        await server.notify({
          method: "item/agentMessage/delta",
          params: { threadId: "thread-1", turnId: "turn-1", itemId: item.id, delta: first },
        });
        await between();
        await server.notify(itemNotification("item/completed", { ...item, text: first + rest }));
      },
      tool: async (id) => {
        await server.notify(
          itemNotification("item/started", nativeCommandItem(id, "inProgress", null)),
        );
        await server.notify(
          itemNotification("item/completed", nativeCommandItem(id, "completed", 1)),
        );
      },
      steer: async (text) => {
        expect(
          queueActiveRunMessageForTest(params.sessionId, text, {
            debounceMs: 0,
            isInboundUserMessage: true,
            toolAuthorityFingerprint: params.toolAuthorityFingerprint,
            userTurnTranscriptRecorder: run.steerRecorder(text),
          }),
        ).toBe(true);
        await vi.waitFor(
          () => expect(server.requests.map(({ method }) => method)).toContain("turn/steer"),
          fastWait,
        );
      },
    });
    if (!options?.abortSignal?.aborted) {
      await server.notify(turnCompleted({ id: "turn-1", status: "completed", items: [] }));
    }
    return await attempt;
  } finally {
    closeHost();
  }
});

describe.each(["partial_answer", "final_answer", undefined])("phase %s", (value) => {
  beforeEach(() => {
    phase = value;
  });
  registerTurnHistoryContract(harness);

  const savedReplies = async () =>
    (await harness.messages()).flatMap((message) =>
      message.role === "assistant" && !message.content.some(({ type }) => type === "toolCall")
        ? [message]
        : [],
    );

  it("saves the reply and speech tags of every text between tools as delivery facts", async () => {
    await harness.run(async ({ say, tool }) => {
      await say("[[reply_to:7]]First look.");
      await tool("one");
      await say("[[reply_to_current]][[tts:text]]Spoken middle.[[/tts:text]]");
      await tool("two");
      await say("[[reply_to:8]]Final answer.");
    });

    const replies = await savedReplies();
    expect(
      replies.map(({ content, openclawDelivery }) => ({ content, openclawDelivery })),
    ).toMatchObject([
      { content: [{ text: "First look." }], openclawDelivery: { replyToId: "7" } },
      {
        content: [{ text: "" }],
        openclawDelivery: { replyToCurrent: true, tts: { tagged: true, text: "Spoken middle." } },
      },
      { content: [{ text: "Final answer." }], openclawDelivery: { replyToId: "8" } },
    ]);
    expect(JSON.stringify(await harness.messages())).not.toContain("[[");
    expect(
      projectCodexModelHistory(await harness.messages()).flatMap((message) =>
        message.role === "assistant"
          ? message.content.flatMap((part) =>
              part.type === "text" && part.text ? [part.text] : [],
            )
          : [],
      ),
    ).toEqual(["First look.", "Spoken middle.", "Final answer."]);
  });

  it("keeps the reply target of a text that a steer splits", async () => {
    await harness.run(async ({ split, steer }) => {
      await split("[[reply_to:7]]First half, ", "second half.", () => steer("STEER"));
    });

    expect(await harness.rows()).toEqual([
      "user:PROMPT",
      "assistant:First half,",
      "user:STEER",
      "assistant:second half.",
    ]);
    expect((await savedReplies())[0]).toMatchObject({ openclawDelivery: { replyToId: "7" } });
  });

  it("keeps a tagged answer before the last tool in the chat once", async () => {
    await harness.run(async ({ say, tool }) => {
      await say("[[reply_to:7]]Answer before tool.");
      await tool("one");
    });

    expect((await harness.rows()).filter((row) => row.startsWith("assistant:"))).toEqual([
      "assistant:Answer before tool.",
    ]);
    const closing = (await savedReplies()).filter((reply) => "openclawDisplayContent" in reply);
    expect(closing.map((reply) => Reflect.get(reply, "display"))).toEqual([false]);
  });
});
