// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { activeHistory, createState } from "./chat-history.inflight.test-support.ts";
import { loadChatHistory } from "./chat-history.ts";
import { untimedMessage } from "./chat-thread-fixtures.test-support.ts";

function completedHistory(runId: string, receipt: "id" | "sequence" = "id"): ChatHistoryResult {
  return {
    messages: [
      untimedMessage("assistant", [{ type: "text", text: "The repair is complete." }], {
        ...(receipt === "id" ? { id: "assistant-final" } : { seq: 2 }),
        runId,
        runTerminal: true,
      }),
    ],
    sessionInfo: {
      key: "main",
      kind: "direct",
      updatedAt: 2,
      hasActiveRun: false,
      activeRunIds: [],
      status: "done",
    },
  };
}

describe("chat history terminal recovery", () => {
  it.each(["id", "sequence"] as const)(
    "retires a run from its exact durable terminal %s when the session row omits lastRunId",
    async (receipt) => {
      const runId = "run-missed-terminal";
      const active = activeHistory(runId);
      const request = vi
        .fn()
        .mockResolvedValueOnce(active)
        .mockResolvedValueOnce(completedHistory(runId, receipt));
      const state = createState(active);
      state.client = { request } as unknown as GatewayBrowserClient;

      await loadChatHistory(state);
      expect(state.chatRunId).toBe(runId);

      await loadChatHistory(state);

      expect(state.chatRunId).toBeNull();
      expect(state.chatStream).toBeNull();
    },
  );

  it.each([
    {
      name: "system compaction",
      tail: { role: "system", __openclaw: { kind: "compaction", id: "boundary" } },
      retired: true,
    },
    {
      name: "custom compaction",
      tail: {
        role: "custom",
        customType: "openclaw.context-compaction",
        display: true,
        content: "Context compacted",
      },
      retired: true,
    },
    {
      name: "reset",
      tail: { role: "system", __openclaw: { kind: "reset", id: "reset" } },
      retired: false,
    },
    {
      name: "later input",
      tail: { role: "user", content: "Next turn", __openclaw: { id: "next" } },
      retired: false,
    },
  ])(
    "checks the latest turn before a trailing $name without a row run ID",
    async ({ tail, retired }) => {
      const runId = "missed";
      const result = completedHistory(runId);
      result.messages?.push(tail);
      if (result.sessionInfo && tail.role === "custom") {
        delete result.sessionInfo.hasActiveRun;
      }
      const state = createState(result);
      state.chatRunId = runId;
      await loadChatHistory(state);
      expect(state.chatRunId).toBe(retired ? null : runId);
    },
  );

  const signedAnswer = [
    {
      type: "text",
      text: "Working on the request.",
      textSignature: JSON.stringify({ v: 1, id: "step", phase: "final_answer" }),
    },
  ];
  it.each([
    { stopReason: "stop", content: "Done.", retired: true },
    {
      stopReason: "stop",
      content: "Before",
      mirrorOrigin: "acpx",
      runTerminal: false,
      retired: false,
    },
    { stopReason: "stop", content: "Imported", mirrorOrigin: "acpx", retired: true },
    { stopReason: "toolUse", content: "Working.", retired: false },
    { stopReason: "toolUse", content: signedAnswer, retired: false },
    { stopReason: "toolUse", content: signedAnswer, runTerminal: true, retired: true },
  ])(
    "recovers a status-only row from a saved $stopReason reply (case $#)",
    async ({ stopReason, content, mirrorOrigin, runTerminal, retired }) => {
      const runId = "native";
      const state = createState({
        sessionInfo: { key: "main", kind: "direct", updatedAt: 2, status: "done" },
        messages: [
          {
            role: "assistant",
            content,
            stopReason,
            __openclaw: { id: "saved-answer", runId, mirrorOrigin, runTerminal },
          },
          { role: "system", __openclaw: { kind: "compaction", id: "boundary" } },
        ],
      });
      state.chatRunId = runId;
      await loadChatHistory(state);
      expect(state.chatRunId).toBe(retired ? null : runId);
    },
  );

  it("does not retire a run from another run's durable terminal", async () => {
    const runId = "run-still-active-locally";
    const active = activeHistory(runId);
    const request = vi
      .fn()
      .mockResolvedValueOnce(active)
      .mockResolvedValueOnce(completedHistory("run-earlier"));
    const state = createState(active);
    state.client = { request } as unknown as GatewayBrowserClient;

    await loadChatHistory(state);
    await loadChatHistory(state);

    expect(state.chatRunId).toBe(runId);
  });
});
