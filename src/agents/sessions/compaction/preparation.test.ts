import { describe, expect, it } from "vitest";
import { convertToLlm } from "../../../../packages/agent-core/src/harness/messages.js";
import type { PersistedUserTurnMessage } from "../../../sessions/user-turn-input.types.js";
import { resolveProjectedRequestPressure } from "../../embedded-agent-runner/run/preemptive-compaction.js";
import { createZeroUsageFixture } from "../../test-helpers/usage-fixtures.js";
import type { SessionEntry, SessionMessageEntry } from "../session-manager-types.js";
import { prepareAgentCompactionWork } from "./preparation.js";
import type { AgentCompactionPreparationOptions } from "./preparation.types.js";
import { createCompactionRequestBudget, estimateCompactedRequestTokens } from "./request-budget.js";

function userEntry(
  id: string,
  content: string,
  parentId: string | null = null,
): SessionMessageEntry {
  const message: PersistedUserTurnMessage = {
    role: "user",
    content,
    timestamp: 0,
    idempotencyKey: id,
  };
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:00.000Z",
    message,
  };
}

function options() {
  return {
    itemId: "planned-compaction",
    mode: "manual",
    settings: { enabled: true, reserveTokens: 1_000, keepRecentTokens: 1 },
    requestBudget: {
      contextWindow: 10_000,
      reserveTokens: 1_000,
      fixedTokens: 100,
      pendingTokens: 200,
      pendingUserIdempotencyKey: "pending",
    },
  } satisfies AgentCompactionPreparationOptions;
}

describe("prepareAgentCompactionWork", () => {
  it("keeps the next foreground request within the window when its fixed prefix consumes the reserve", () => {
    const contextWindow = 32_768;
    const reserveTokens = 8_192;
    const systemPrompt = "Follow the project instructions. ".repeat(3_000);
    const archive = Array.from({ length: 32 }, (_, index) =>
      userEntry(
        `archive-${index}`,
        "Archived project details. ".repeat(180),
        index ? `archive-${index - 1}` : null,
      ),
    );
    const question = "Return the archive code.";
    const latest = archive.at(-1)!;
    const pending = userEntry("pending", question, latest.id);
    const requestBudget = createCompactionRequestBudget({
      contextWindow,
      reserveTokens,
      systemPrompt,
      pendingPrompt: question,
      pendingUserIdempotencyKey: pending.id,
    });
    expect(requestBudget.fixedTokens + reserveTokens).toBeGreaterThan(contextWindow);
    const work = prepareAgentCompactionWork([...archive, pending], {
      ...options(),
      mode: "auto",
      settings: { enabled: true, keepRecentTokens: 20_000, reserveTokens },
      requestBudget,
      pendingUserEntryId: pending.id,
      requestState: "unresolved",
    });
    if (work.status !== "prepared") {
      throw new Error("Expected the archive to be compacted");
    }
    const retained = work.projectReplacement(work.preparation, "The archive code is copper.");
    expect(retained).toContainEqual(pending.message);
    const next = resolveProjectedRequestPressure({
      context: { systemPrompt, messages: convertToLlm(retained) },
      contextTokenBudget: contextWindow,
      reserveTokens: 0,
    });
    expect(next.route).toBe("fits");
  });

  it("preserves admitted pending input and composes its retention and summary budgets", () => {
    const pending = userEntry("pending", "Keep this unprocessed request.", "history");
    const answer: SessionMessageEntry = {
      type: "message",
      id: "answer",
      parentId: pending.id,
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Recent context" }],
        api: "openai-responses",
        provider: "openai",
        model: "fixture",
        usage: createZeroUsageFixture(),
        stopReason: "stop",
        timestamp: 1_000,
      },
    };
    const history = userEntry("history", "Earlier completed work.");
    const entries: SessionEntry[] = [history, pending, answer];
    const before = structuredClone(entries);
    const input = { ...options(), requestState: "unresolved" as const };
    const planned = prepareAgentCompactionWork(entries, input);
    expect(planned.status).toBe("prepared");
    if (planned.status !== "prepared" || !planned.requestBudget) {
      throw new Error("Expected budgeted preparation");
    }
    expect(planned.pendingEntryIndex).toBe(1);
    expect(planned.pendingEntryId).toBe(pending.id);
    expect(planned.requestTokenLimit).toBe(9_000);
    expect(planned.contextMessages).toEqual([history.message, pending.message, answer.message]);
    expect(planned.preparation).toMatchObject({
      firstKeptEntryId: pending.id,
      messagesToSummarize: [history.message],
      turnPrefixMessages: [],
      latestUnresolvedUserRequest: "Keep this unprocessed request.",
    });
    const replacement = planned.projectReplacement(planned.preparation, "Checkpoint");
    expect(replacement).toEqual([
      expect.objectContaining({ role: "compactionSummary", summary: "Checkpoint" }),
      pending.message,
      answer.message,
    ]);
    const retainedTokens = estimateCompactedRequestTokens(
      planned.projectReplacement(planned.preparation, ""),
      planned.requestBudget,
    );
    expect(planned.preparation.summaryTokenBudget).toBe(
      Math.floor((9_000 - retainedTokens) / 1.2) - 1,
    );
    // Three tokens past the retained tail leave one before checkpoint rendering overhead.
    const { contextWindow, reserveTokens, fixedTokens } = input.requestBudget;
    const tight = prepareAgentCompactionWork(entries, {
      ...input,
      requestBudget: {
        ...input.requestBudget,
        fixedTokens: fixedTokens + (contextWindow - reserveTokens - retainedTokens) - 3,
      },
    });
    expect(tight).toMatchObject({
      status: "prepared",
      pendingEntryId: pending.id,
      preparation: { firstKeptEntryId: pending.id, summaryTokenBudget: 1 },
    });
    expect(
      prepareAgentCompactionWork(entries, { ...input, pendingUserEntryId: pending.id }),
    ).toMatchObject({ pendingEntryId: pending.id, preparation: { firstKeptEntryId: pending.id } });
    expect(() =>
      prepareAgentCompactionWork(entries, { ...input, pendingUserEntryId: "missing-admission" }),
    ).toThrow("find the admitted pending user request");
    expect(() =>
      prepareAgentCompactionWork(entries, {
        ...input,
        requestBudget: { ...input.requestBudget, fixedTokens: 12_001 },
      }),
    ).toThrow("No further history compaction can make this request fit");

    const queued = prepareAgentCompactionWork(entries, {
      ...input,
      requestBudget: { ...planned.requestBudget, pendingUserIdempotencyKey: "not-recorded-yet" },
    });
    expect(queued.status).toBe("prepared");
    if (queued.status !== "prepared") {
      throw new Error("Expected queued-input preparation");
    }
    expect(queued.pendingEntryIndex).toBe(-1);
    expect(queued.preparation.requestSelection).toBeUndefined();
    expect(queued.preparation.latestUnresolvedUserRequest).toBeUndefined();
    expect(entries).toEqual(before);
  });

  it("shares fallback pressure, reset selection, manual errors and scalar standalone costs", () => {
    const history = userEntry("history", "Older work. ".repeat(100));
    const recent = userEntry("recent", "Recent work.", history.id);
    const base = options();
    const entries: SessionEntry[] = [history, recent];
    const fallback = {
      ...base,
      mode: "auto" as const,
      requestBudget: {
        ...base.requestBudget,
        pendingTokens: 0,
        reserveTokens: 20_000,
      },
    };
    expect(prepareAgentCompactionWork(entries, fallback).status).toBe("prepared");
    expect(
      prepareAgentCompactionWork(entries, {
        ...base,
        requestBudget: undefined,
      }).status,
    ).toBe("prepared");
    const reset: SessionEntry = {
      type: "reset",
      reason: "new",
      id: "reset",
      parentId: recent.id,
      timestamp: recent.timestamp,
      firstKeptEntryId: recent.id,
    };
    const after = userEntry("after", "Post-reset history.", reset.id);
    expect(
      prepareAgentCompactionWork(
        [...entries, reset, after, userEntry("latest", "Newest request.", after.id)],
        fallback,
      ).status,
    ).toBe("prepared");
    expect(() => prepareAgentCompactionWork([], { ...base, requestBudget: undefined })).toThrow(
      "Nothing to compact (session too small)",
    );
    expect(() =>
      prepareAgentCompactionWork(
        [
          {
            type: "compaction",
            id: "done",
            parentId: null,
            timestamp: recent.timestamp,
            firstKeptEntryId: "absent",
            summary: "Done",
            tokensBefore: 10,
            fromHook: true,
          },
        ],
        { ...base, requestBudget: undefined },
      ),
    ).toThrow("Already compacted");
    expect(() =>
      prepareAgentCompactionWork([recent], {
        ...fallback,
        requestBudget: { ...fallback.requestBudget, contextWindow: 20 },
      }),
    ).toThrow("No further history compaction can make this request fit");
    expect(() =>
      prepareAgentCompactionWork(entries, {
        ...fallback,
        requestFromEntryId: "missing-request",
        requestState: "unresolved",
      }),
    ).toThrow("Compaction cannot find the admitted request");
  });

  it.each([
    { name: "negative byte budget", maxBytes: 125, checkpointBytes: 101, maxEvents: 100 },
    { name: "exhausted byte budget", maxBytes: 125, checkpointBytes: 100, maxEvents: 100 },
    { name: "negative event budget", maxBytes: 32_768, checkpointBytes: 100, maxEvents: 4 },
    { name: "exhausted event budget", maxBytes: 32_768, checkpointBytes: 100, maxEvents: 5 },
  ])("rejects a summary-only checkpoint with $name", ({ name: _name, ...historyGuard }) => {
    const entries = [
      userEntry("first", "Earlier work."),
      userEntry("second", "Recent work.", "first"),
    ];
    const before = structuredClone(entries);
    expect(() =>
      prepareAgentCompactionWork(entries, {
        itemId: "checkpoint",
        mode: "auto",
        settings: { enabled: true, reserveTokens: 1_000, keepRecentTokens: 1 },
        historyGuard,
      }),
    ).toThrow("The checkpoint cannot fit within the stored history guard.");
    expect(entries).toEqual(before);
  });

  it("summarizes the configured recent tail when recovery asks for the minimum tail", () => {
    const entries = ["first", "second", "third"].map((id, index, ids) =>
      userEntry(id, `Turn ${id}.`, index ? ids[index - 1] : null),
    );
    const settings = { enabled: true, reserveTokens: 1_000, keepRecentTokens: 20_000 };
    const work = (minimumTail?: true) =>
      prepareAgentCompactionWork(entries, {
        itemId: "recovery",
        mode: "auto",
        settings,
        ...(minimumTail ? { minimumTail } : {}),
      });

    expect(work()).toMatchObject({ status: "skipped" });
    expect(work(true)).toMatchObject({
      status: "prepared",
      preparation: { firstKeptEntryId: "third" },
    });
  });

  it("keeps the newest user message, image, and tool pair intact during manual zero-keep retry", () => {
    const imageBlock = {
      type: "image" as const,
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      mimeType: "image/png",
    };
    const makeAssistant = (
      id: string,
      parentId: string,
      content: Extract<SessionMessageEntry["message"], { role: "assistant" }>["content"],
      stopReason: "stop" | "toolUse" = "stop",
    ): SessionMessageEntry => ({
      type: "message",
      id,
      parentId,
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "assistant",
        content,
        api: "openai-responses",
        provider: "openai",
        model: "fixture",
        usage: createZeroUsageFixture(),
        stopReason,
        timestamp: 1_000,
      },
    });
    const olderUser = userEntry("older-user", "Earlier billing discussion.");
    const olderReply = makeAssistant("older-reply", olderUser.id, [
      { type: "text", text: "Recorded the billing note." },
    ]);
    const newestUser: SessionMessageEntry = {
      type: "message",
      id: "newest-user",
      parentId: olderReply.id,
      timestamp: "2026-01-01T00:00:02.000Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "Read this receipt photo." }, imageBlock],
        timestamp: 2_000,
      },
    };
    const newestReply = makeAssistant("newest-reply", newestUser.id, [
      { type: "text", text: "I see the receipt photo." },
    ]);
    const manualSettings = { enabled: true, reserveTokens: 1_000, keepRecentTokens: 24_000 };

    const multiTurn = prepareAgentCompactionWork([olderUser, olderReply, newestUser, newestReply], {
      itemId: "manual-retry",
      mode: "manual",
      settings: manualSettings,
    });
    if (multiTurn.status !== "prepared") {
      throw new Error("Expected older turn to compact while preserving newest turn");
    }
    expect(multiTurn.preparation).toMatchObject({
      firstKeptEntryId: newestUser.id,
      messagesToSummarize: [olderUser.message, olderReply.message],
      turnPrefixMessages: [],
    });
    const rebuilt = multiTurn.projectReplacement(multiTurn.preparation, "Billing note summarized.");
    expect(rebuilt).toEqual([
      expect.objectContaining({ role: "compactionSummary", summary: "Billing note summarized." }),
      newestUser.message,
      newestReply.message,
    ]);
    expect(JSON.stringify(convertToLlm(rebuilt))).toContain(imageBlock.data);

    expect(() =>
      prepareAgentCompactionWork([{ ...newestUser, parentId: null }, newestReply], {
        itemId: "manual-one-turn",
        mode: "manual",
        settings: manualSettings,
      }),
    ).toThrow("Nothing to compact (session too small)");

    const toolCall = makeAssistant(
      "newest-tool-call",
      newestUser.id,
      [{ type: "toolCall", id: "call_1", name: "lookup", arguments: { id: 1 } }],
      "toolUse",
    );
    const toolResult: SessionMessageEntry = {
      type: "message",
      id: "newest-tool-result",
      parentId: toolCall.id,
      timestamp: "2026-01-01T00:00:03.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "lookup",
        content: [{ type: "text", text: "Order total $19.99" }],
        isError: false,
        timestamp: 3_000,
      },
    };
    const finalReply = makeAssistant("newest-final", toolResult.id, [
      { type: "text", text: "Total is $19.99." },
    ]);
    const withTools = prepareAgentCompactionWork(
      [olderUser, olderReply, newestUser, toolCall, toolResult, finalReply],
      { itemId: "manual-tool-turn", mode: "manual", settings: manualSettings },
    );
    if (withTools.status !== "prepared") {
      throw new Error("Expected older turn to compact while preserving tool-paired newest turn");
    }
    expect(withTools.preparation.firstKeptEntryId).toBe(newestUser.id);
    expect(
      withTools.projectReplacement(withTools.preparation, "Summary").map((msg) => msg.role),
    ).toEqual(["compactionSummary", "user", "assistant", "toolResult", "assistant"]);

    const systemUpdate: SessionEntry = {
      type: "custom_message",
      customType: "openclaw.system-update",
      content: "System prompt update.",
      display: false,
      id: "newest-system-update",
      parentId: newestUser.id,
      timestamp: "2026-01-01T00:00:02.500Z",
    };
    const withSystemUpdate = prepareAgentCompactionWork(
      [
        olderUser,
        olderReply,
        newestUser,
        systemUpdate,
        { ...newestReply, parentId: systemUpdate.id },
      ],
      { itemId: "manual-system-update", mode: "manual", settings: manualSettings },
    );
    if (withSystemUpdate.status !== "prepared") {
      throw new Error("Expected newest user photo turn to stay intact past openclaw.system-update");
    }
    expect(withSystemUpdate.preparation.firstKeptEntryId).toBe(newestUser.id);
    const rebuiltWithUpdate = withSystemUpdate.projectReplacement(
      withSystemUpdate.preparation,
      "Billing note summarized.",
    );
    expect(JSON.stringify(convertToLlm(rebuiltWithUpdate))).toContain(imageBlock.data);

    const largeToolResult: SessionMessageEntry = {
      type: "message",
      id: "large-tool-result",
      parentId: toolCall.id,
      timestamp: "2026-01-01T00:00:03.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "lookup",
        content: [{ type: "text", text: "x".repeat(120_000) }],
        isError: false,
        timestamp: 3_000,
      },
    };
    const largeSingleTurn = prepareAgentCompactionWork(
      [
        { ...newestUser, parentId: null },
        toolCall,
        largeToolResult,
        { ...finalReply, parentId: largeToolResult.id },
      ],
      { itemId: "manual-large-single-turn", mode: "manual", settings: manualSettings },
    );
    expect(largeSingleTurn).toMatchObject({
      status: "prepared",
      preparation: {
        firstKeptEntryId: finalReply.id,
        isSplitTurn: true,
      },
    });
  });
});
