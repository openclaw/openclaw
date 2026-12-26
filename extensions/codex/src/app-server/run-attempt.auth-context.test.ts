import path from "node:path";
import { buildContractReplyPayloads } from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import { createMockPluginRegistry } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { itemNotification, rawItemCompleted, turnCompleted } from "./protocol.test-helpers.js";
import {
  createTestParams,
  createStartedThreadHarness,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  tempDir,
} from "./run-attempt-test-harness.js";
import {
  attachSqliteSessionTarget,
  readTranscriptMessagesByIdentity,
} from "./sqlite-session.test-helpers.js";

setupRunAttemptTestHooks();
afterEach(() => clearRuntimeConfigSnapshot());

function channelPayloads(
  attempt: Awaited<ReturnType<typeof runCodexAppServerAttempt>>,
  params: ReturnType<typeof createTestParams>,
) {
  return buildContractReplyPayloads({
    attempt,
    runParams: {
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      runId: params.runId,
      workspaceDir: params.workspaceDir,
      prompt: params.prompt,
      timeoutMs: params.timeoutMs,
      config: params.config,
      provider: params.provider,
      model: params.modelId,
    },
  });
}

async function compactWithHooks(overrides: Partial<ReturnType<typeof createTestParams>>) {
  const hooks = (["before_prompt_build", "before_compaction", "after_compaction"] as const).map(
    (hookName) => ({
      hookName,
      handler: vi.fn<(event: unknown, context: unknown) => undefined>(() => undefined),
    }),
  );
  initializeGlobalHookRunner(createMockPluginRegistry(hooks));
  const harness = createStartedThreadHarness();
  const params = Object.assign(createTestParams(), {
    messageChannel: "telegram",
    messageProvider: "telegram",
    currentChannelId: "telegram:-100123",
    agentAccountId: "account-a",
    ...overrides,
  });
  setRuntimeConfigSnapshot(params.config ?? {});
  const run = runCodexAppServerAttempt(params);
  await run.waitForTurnAccepted();
  for (const method of ["item/started", "item/completed"] as const) {
    await harness.notify(itemNotification(method, { type: "contextCompaction", id: "compact-1" }));
  }
  await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
  expect((await run).terminal).toEqual({ kind: "ok" });
  for (const { handler } of hooks) {
    expect(handler).toHaveBeenCalledOnce();
  }
  return hooks.map(({ handler }) => handler.mock.calls[0]?.[1]);
}

describe("runCodexAppServerAttempt authenticated hook context", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  });

  it("preserves authenticated channel context across prompt and compaction hooks", async () => {
    const contexts = await compactWithHooks({
      sandboxSessionKey: "global",
      messageTo: "telegram:-100123",
      senderId: "sender-a",
      approvalReviewerDeviceId: "device-a",
      channelContext: {
        sender: { id: "stale-sender", profile: "sender-profile" },
        chat: { id: "stale-chat", thread: "chat-thread" },
      },
    });
    for (const context of contexts) {
      expect(context).toMatchObject({
        accountId: "account-a",
        channel: "telegram",
        sessionKey: "agent:main:session-1",
        messageProvider: "telegram",
        channelId: "-100123",
        chatId: "-100123",
        senderId: "sender-a",
        requesterDeviceId: "device-a",
        channelContext: {
          sender: { id: "sender-a", profile: "sender-profile" },
          chat: { id: "-100123", thread: "chat-thread" },
        },
      });
    }
  });

  it("omits sender and chat identity from non-user prompt and compaction hooks", async () => {
    const contexts = await compactWithHooks({
      trigger: "cron",
      senderId: "must-not-leak",
      approvalReviewerDeviceId: "must-not-leak",
      channelContext: { sender: { id: "must-not-leak" }, chat: { id: "must-not-leak" } },
    });
    for (const context of contexts) {
      expect(context).toMatchObject({
        accountId: "account-a",
        channel: "telegram",
        trigger: "cron",
      });
      for (const key of ["senderId", "chatId", "channelContext", "requesterDeviceId"]) {
        expect(context).not.toHaveProperty(key);
      }
    }
  });
});

it.each([false, true])(
  "keeps local compaction output private (compacting: %s)",
  async (compacting) => {
    const harness = createStartedThreadHarness();
    const params = createTestParams();
    await attachSqliteSessionTarget(params, path.join(tempDir, "compaction.sqlite"), "compaction");
    const run = runCodexAppServerAttempt(params);
    await harness.waitForMethod("turn/start");
    const compaction = { type: "contextCompaction", id: "compact-1" };
    if (compacting) {
      await harness.notify(itemNotification("item/started", compaction));
      await harness.notify(
        rawItemCompleted({
          type: "message",
          role: "assistant",
          id: "summary-1",
          phase: "final_answer",
          content: [{ type: "output_text", text: "Internal handoff summary" }],
        }),
      );
      await harness.notify(itemNotification("item/completed", compaction));
    }
    await harness.notify(
      itemNotification("item/completed", {
        type: "agentMessage",
        id: "answer-1",
        phase: "final_answer",
        text: "ok 23",
      }),
    );
    await harness.notify(
      rawItemCompleted({
        type: "message",
        role: "assistant",
        id: "answer-1",
        phase: "final_answer",
        content: [{ type: "output_text", text: "ok 23" }],
      }),
    );
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    const result = await run;
    expect(result.assistantTexts).toEqual(["ok 23"]);
    expect(JSON.stringify(result.messagesSnapshot)).not.toContain("Internal handoff summary");
    const saved = JSON.stringify(await readTranscriptMessagesByIdentity(params));
    expect(saved).not.toContain("Internal handoff summary");
    expect(saved).toContain("ok 23");
    expect(channelPayloads(result, params).map(({ text }) => text)).toEqual(["ok 23"]);
  },
);

it("keeps a raw assistant answer when native item notifications are absent", async () => {
  const harness = createStartedThreadHarness();
  const run = runCodexAppServerAttempt(createTestParams());
  await harness.waitForMethod("turn/start");
  await harness.notify(
    rawItemCompleted({
      type: "message",
      role: "assistant",
      id: "raw-answer",
      phase: "final_answer",
      content: [{ type: "output_text", text: "Recovered answer" }],
    }),
  );
  await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
  expect((await run).assistantTexts).toEqual(["Recovered answer"]);
});

it.each([
  "failed",
  "interrupted",
  "before-final",
  "before-commentary",
  "twice",
  "remote",
  "remote-skip",
  "token-reset",
  "post-turn",
  "post-turn-failure",
] as const)("preserves reachable compaction order: %s", async (order) => {
  const harness = createStartedThreadHarness();
  const params = createTestParams();
  await attachSqliteSessionTarget(params, path.join(tempDir, "order.sqlite"), "compaction-order");
  const abort = new AbortController();
  if (order === "interrupted") {
    params.abortSignal = abort.signal;
  }
  const onAgentEvent = vi.fn<NonNullable<typeof params.onAgentEvent>>();
  const onBlockReply = vi.fn<NonNullable<typeof params.onBlockReply>>();
  params.onAgentEvent = onAgentEvent;
  params.onBlockReply = onBlockReply;
  const run = runCodexAppServerAttempt(params);
  await harness.waitForMethod("turn/start");
  const message = async (
    id: string,
    text: string,
    phase: "commentary" | "final_answer" = "final_answer",
  ) => {
    await harness.notify(
      itemNotification("item/started", { type: "agentMessage", id, phase, text: "" }),
    );
    await harness.notify({
      method: "item/agentMessage/delta",
      params: { threadId: "thread-1", turnId: "turn-1", itemId: id, delta: text },
    });
    await harness.notify(
      itemNotification("item/completed", {
        type: "agentMessage",
        id,
        phase,
        text,
        ...(id === "before" && order === "before-final" ? { delivery: "async" } : {}),
      }),
    );
    await harness.notify(
      rawItemCompleted({
        type: "message",
        role: "assistant",
        id,
        phase,
        content: [{ type: "output_text", text }],
      }),
    );
  };
  const usage = (id: string, inputTokens: number) =>
    harness.notify({
      method: "rawResponse/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        responseId: id,
        usage: { inputTokens, outputTokens: inputTokens / 5, totalTokens: inputTokens * 1.2 },
      },
    });
  const compact = async (id: string, complete: boolean, summary: boolean) => {
    const item = { type: "contextCompaction", id };
    await harness.notify(itemNotification("item/started", item));
    if (summary) {
      await harness.notify(
        rawItemCompleted({
          type: "message",
          role: "assistant",
          id: `${id}-summary`,
          phase: "final_answer",
          content: [{ type: "output_text", text: "Internal compaction summary" }],
        }),
      );
    }
    if (order === "remote") {
      await harness.notify(
        rawItemCompleted({
          type: "compaction",
          id: "opaque-checkpoint",
          encrypted_content: "synthetic-opaque-checkpoint",
        }),
      );
    }
    if (complete) {
      await usage(id, 10);
      await harness.notify(itemNotification("item/completed", item));
    }
  };
  const failed = order === "failed" || order === "interrupted";
  const post = order === "post-turn" || order === "post-turn-failure";
  const before = order === "before-final" || order === "before-commentary";
  if (before) {
    await message(
      "before",
      "Shown before compaction",
      order === "before-commentary" ? "commentary" : "final_answer",
    );
  }
  if (post) {
    await message("answer", "Real answer");
    await usage("answer", 20);
    await compact("post", order === "post-turn", false);
  } else if (failed) {
    await compact("failed", false, false);
    if (order === "failed") {
      await harness.notify({
        method: "error",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          willRetry: false,
          error: { message: "Compaction failed", codexErrorInfo: "other" },
        },
      });
    }
  } else {
    if (order !== "remote-skip") {
      await compact("first", true, order !== "remote" && order !== "token-reset");
      if (order === "twice") {
        await compact("second", true, true);
      }
    }
    await message("answer", "Real answer");
    await usage("answer", 20);
  }
  if (order === "interrupted") {
    abort.abort(new Error("Synthetic cancellation"));
  }
  await harness.notify(
    turnCompleted({
      id: "turn-1",
      status: failed ? (order === "failed" ? "failed" : "interrupted") : "completed",
      ...(order === "failed"
        ? { error: { message: "Compaction failed", codexErrorInfo: "other" } }
        : {}),
    }),
  );
  const result = await run;
  const saved = JSON.stringify(await readTranscriptMessagesByIdentity(params));
  expect(saved).not.toContain("Internal compaction summary");
  expect(result.itemLifecycle.activeCount).toBe(0);
  if (failed) {
    expect(result.assistantTexts).toEqual([]);
    expect(result.terminal).toMatchObject({ kind: order === "failed" ? "failed" : "aborted" });
  } else {
    expect(result.terminal).toEqual({ kind: "ok" });
    expect(result.assistantTexts).toContain("Real answer");
    expect(JSON.stringify(channelPayloads(result, params))).not.toContain(
      "Internal compaction summary",
    );
    expect(saved).toContain("Real answer");
    const completed =
      order === "remote-skip" || order === "post-turn-failure" ? 0 : order === "twice" ? 2 : 1;
    expect(result.attemptUsage?.total).toBe(24 + completed * 12);
    if (before) {
      expect(saved).toContain("Shown before compaction");
      expect(
        JSON.stringify(
          order === "before-final" ? onBlockReply.mock.calls : onAgentEvent.mock.calls,
        ),
      ).toContain("Shown before compaction");
    }
  }
});
