import { assert, describe, expect, it } from "vitest";
import type { AgentMessage } from "../../types.js";
import type { SessionTreeEntry } from "../types.js";
import {
  collectCompactionCutEntryFact,
  findCutPointFromFacts,
  getMessageFromEntryForCompaction,
  selectUnseenImageEntries,
} from "./compaction-cut-point.js";
import { estimateTokens, findCutPoint } from "./compaction.js";
import { createMessageEntry as messageEntry } from "./compaction.test-support.js";
import { assistant, text, toolCall, toolResult, user } from "./shard-fixtures.test-support.js";

const KEEP_RECENT_TOKENS = 20000;
const LARGE_TOOL_OUTPUT = "x".repeat(120000);

const userText = (content: string, timestamp: number) => user([text(content)], timestamp);

const assistantText = (content: string, timestamp: number) =>
  assistant(content, {
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-fable-5",
    timestamp,
  });

const toolResultText = (content: string, timestamp: number) =>
  toolResult(content, { toolName: "bash", timestamp });
const callingAssistant = (name: string, id: string): AgentMessage => ({
  ...assistantText("", 2),
  content: [{ ...toolCall(name, {}, id), async: true }],
  stopReason: "toolUse",
});

function nestedToolResult(
  block: { type: string; content?: unknown; text?: string },
  timestamp: number,
): AgentMessage {
  return {
    ...toolResult([], { toolName: "codex_progress", timestamp }),
    content: [{ id: "call-1", toolUseId: "call-1", ...block }],
  } as unknown as AgentMessage;
}

function buildTranscriptWithToolResult(
  result: AgentMessage = toolResultText(LARGE_TOOL_OUTPUT, 5),
): SessionTreeEntry[] {
  return [
    userText("start of the conversation", 1),
    assistantText("first reply", 2),
    userText("please run the command", 3),
    assistantText("running it now", 4),
    result,
  ].map(messageEntry);
}

it("keeps occurrence cuts and pending budgets after releasing the source payloads", () => {
  const entries = [
    userText("old request", 1),
    callingAssistant("bash", "repeat"),
    { ...toolResultText("large removed payload ".repeat(10_000), 2), toolCallId: "repeat" },
    userText("pending request", 3),
    callingAssistant("read", "repeat"),
    {
      ...toolResultText("synthetic", 4),
      toolCallId: "repeat",
      isError: true,
      details: { openclawSyntheticMissingToolResult: true },
    },
    callingAssistant("read", "other"),
    { ...toolResultText("late real result", 5), toolCallId: "repeat" },
    { ...toolResultText("other result", 6), toolCallId: "other" },
    assistantText("complete", 7),
  ].map(messageEntry);
  const facts = structuredClone(entries.map((entry) => collectCompactionCutEntryFact(entry)));
  const estimates = entries.map((entry) => {
    const message = getMessageFromEntryForCompaction(entry);
    return message ? estimateTokens(message) : 0;
  });
  const estimateAt = (index: number) => {
    const value = estimates[index];
    assert(value !== undefined);
    return value;
  };
  const constraints = { requestBoundary: { entryId: "entry-3", preserve: true } };
  const budgets = [1, 100, 20_000];
  const expected = budgets.map((budget) =>
    findCutPoint(entries, 0, entries.length, budget, constraints),
  );
  expect(expected[0]?.firstKeptEntryIndex).toBe(3);
  const retention = {
    ...constraints,
    budget: {
      maxTokens: 100,
      reserveTokens: 10,
      estimateTokens(message: AgentMessage) {
        expect(this.maxTokens).toBe(100);
        return estimateTokens(message);
      },
    },
  };
  const retained = findCutPoint(entries, 0, entries.length, 100, retention);
  entries.length = 0;
  expect(JSON.stringify(facts)).not.toContain("removed payload");
  budgets.forEach((budget, index) => {
    expect(findCutPointFromFacts(facts, 0, facts.length, budget, constraints, estimateAt)).toEqual(
      expected[index],
    );
  });
  expect(findCutPointFromFacts(facts, 0, facts.length, 100, retention, estimateAt)).toEqual(
    retained,
  );
});

describe("findCutPoint", () => {
  function foregroundBudget(entries: SessionTreeEntry[]) {
    const maxTokens = entries
      .slice(2)
      .reduce(
        (total, entry) => total + (entry.type === "message" ? estimateTokens(entry.message) : 0),
        0,
      );
    return { budget: { maxTokens, reserveTokens: 0, estimateTokens } };
  }

  function asynchronousMessages(resultBeforeText = false): AgentMessage[] {
    const progress = assistantText("Independent explanation. ".repeat(50), 3);
    const result = toolResultText("The actual lookup result is 7319.", 4);
    return [
      userText("Run the lookup and explain the approach.", 1),
      callingAssistant("bash", "call-1"),
      ...(resultBeforeText ? [result, progress] : [progress, result]),
      assistantText("Done.", 5),
    ];
  }
  const asynchronousExchange = (resultBeforeText = false) =>
    asynchronousMessages(resultBeforeText).map(messageEntry);

  it.each([
    ["retains an async call whose result follows another assistant fragment", false, 1],
    ["can summarize a completed tool exchange before the retained explanation", true, 3],
  ] as const)("%s", (_name, resultBeforeText, firstKeptEntryIndex) => {
    const entries = asynchronousExchange(resultBeforeText);
    const result = findCutPoint(entries, 0, entries.length, 100);

    expect(result).toMatchObject({ firstKeptEntryIndex, isSplitTurn: true });
  });

  it.each([
    ["summarizes the complete exchange when its call cannot fit the foreground budget", true],
    ["refuses a foreground tail that can only fit an incomplete tool exchange", false],
  ] as const)("%s", (_name, complete) => {
    const entries = complete ? asynchronousExchange() : asynchronousExchange().slice(0, -1);
    expect(
      findCutPoint(entries, 0, entries.length, 100, foregroundBudget(entries)).firstKeptEntryIndex,
    ).toBe(complete ? 4 : entries.length);
  });

  it("retains the last complete tool exchange across a retry when it fits", () => {
    const entries = [
      userText("Find the booking reference.", 1),
      callingAssistant("read", "call-1"),
      toolResult("booking record ".repeat(80), { timestamp: 3 }),
      assistant("", { stopReason: "error", timestamp: 4 }),
      userText("Continue the interrupted task.", 5),
    ].map(messageEntry);
    const cut = (maxTokens: number) =>
      findCutPoint(entries, 0, entries.length, 100, {
        budget: { maxTokens, reserveTokens: 0, estimateTokens },
      }).firstKeptEntryIndex;
    expect(cut(500)).toBe(1);
    expect(cut(100)).toBe(3);
    expect(findCutPoint(entries, 0, entries.length, 100).firstKeptEntryIndex).toBe(3);
  });

  it("does not promote an interrupted batch with a missing result", () => {
    const entries = [
      userText("Read both reports.", 1),
      assistant([toolCall("read", {}, "call-1"), toolCall("read", {}, "call-2")], {
        stopReason: "toolUse",
      }),
      toolResult("first report ".repeat(80), { timestamp: 3 }),
      assistant("", { stopReason: "error", timestamp: 4 }),
      userText("Continue.", 5),
    ].map(messageEntry);
    const budget = { maxTokens: 500, reserveTokens: 0, estimateTokens };
    expect(findCutPoint(entries, 0, entries.length, 100, { budget }).firstKeptEntryIndex).toBe(3);
  });

  it("does not retain an exchange just because an unmatched result landed inside it", () => {
    const entries = [
      userText("Read the report.", 1),
      callingAssistant("read", "call-1"),
      toolResult("unmatched ".repeat(80), { toolCallId: "other", timestamp: 3 }),
      toolResult("done", { timestamp: 4 }),
      assistantText("Done.", 5),
    ].map(messageEntry);
    const budget = { maxTokens: 500, reserveTokens: 0, estimateTokens };
    expect(findCutPoint(entries, 0, entries.length, 100, { budget }).firstKeptEntryIndex).toBe(4);
  });

  it("keeps an older call when a pending user message arrives before its result", () => {
    const messages = asynchronousMessages();
    messages.splice(3, 0, userText("Please preserve this pending request.", 3));
    const entries = messages.map(messageEntry);

    expect(
      findCutPoint(entries, 0, entries.length, 1, {
        requestBoundary: { entryId: "entry-3", preserve: true },
      }).firstKeptEntryIndex,
    ).toBe(1);
  });

  it("does not pull a previous completed occurrence with a reused provider id into the tail", () => {
    const messages = asynchronousMessages();
    messages.splice(
      1,
      0,
      callingAssistant("bash", "call-1"),
      toolResultText("Earlier completed result.", 2),
    );
    const entries = messages.map(messageEntry);

    expect(findCutPoint(entries, 0, entries.length, 100).firstKeptEntryIndex).toBe(3);
  });

  it("keeps the real late result with the call whose synthetic result it replaces", () => {
    const messages = asynchronousMessages();
    messages.splice(2, 0, {
      ...toolResultText("Missing result.", 2),
      isError: true,
      details: { openclawSyntheticMissingToolResult: true },
    });
    const entries = messages.map(messageEntry);

    expect(findCutPoint(entries, 0, entries.length, 100).firstKeptEntryIndex).toBe(1);
  });

  it("keeps overlapping asynchronous calls and out-of-order results in one retained group", () => {
    const messages = asynchronousMessages();
    messages.splice(2, 0, callingAssistant("read", "call-2"));
    messages.splice(4, 0, {
      ...toolResultText("Second call finished first.", 4),
      toolCallId: "call-2",
      toolName: "read",
    });
    const entries = messages.map(messageEntry);

    expect(findCutPoint(entries, 0, entries.length, 100).firstKeptEntryIndex).toBe(1);
  });

  it("moves the cutoff only for a complete group of overlapping calls", () => {
    const cut = (...results: AgentMessage[]) => {
      const entries = [
        userText("Read both reports.", 1),
        callingAssistant("bash", "call-1"),
        callingAssistant("read", "call-2"),
        ...results,
        assistantText("Done.", 6),
      ].map(messageEntry);
      const budget = { maxTokens: 1_000, reserveTokens: 0, estimateTokens };
      return findCutPoint(entries, 0, entries.length, 100, { budget }).firstKeptEntryIndex;
    };
    const first = toolResultText("report ".repeat(100), 4);
    const second = toolResult("details ".repeat(100), { toolCallId: "call-2", timestamp: 5 });
    expect.soft(cut(first, second)).toBe(1);
    expect.soft(cut(first)).toBe(4);
  });

  it("preserves the pending suffix before a foreground budget exists", () => {
    const pending = messageEntry(userText("first admitted input", 3), 2);
    const entries = [
      messageEntry(userText("processed request", 1), 0),
      messageEntry(assistantText("processed answer", 2), 1),
      pending,
      messageEntry(userText("later admitted input", 4), 3),
    ];
    expect(findCutPoint(entries, 0, entries.length, 1).firstKeptEntryIndex).toBe(3);
    expect(
      findCutPoint(entries, 0, entries.length, 1, {
        requestBoundary: { entryId: pending.id, preserve: true },
      }),
    ).toEqual({ firstKeptEntryIndex: 2, turnStartIndex: -1, isSplitTurn: false });
  });

  it.each([
    { maxBytes: 600, maxEvents: 6, firstKeptEntryIndex: 1 },
    { maxBytes: 599, maxEvents: 6, firstKeptEntryIndex: 2 },
    { maxBytes: 600, maxEvents: 5, firstKeptEntryIndex: 2 },
    { maxBytes: 100, maxEvents: 6, firstKeptEntryIndex: 6 },
  ])(
    "retains adjacent state within $maxBytes bytes and $maxEvents events",
    ({ maxBytes, maxEvents, firstKeptEntryIndex }) => {
      const states = [
        { type: "model_change", provider: "test-provider", modelId: "retained-model" },
        { type: "thinking_level_change", thinkingLevel: "high" },
        { type: "custom", customType: "plugin-state", data: { enabled: true } },
        { type: "session_info", name: "Retained session" },
        { type: "label", targetId: "entry-6", label: "Retained label" },
      ] as const;
      const entries: SessionTreeEntry[] = [
        messageEntry(userText("Earlier work", 1), 0),
        ...states.map((state, index) =>
          Object.assign(
            {
              id: `entry-${index + 1}`,
              parentId: `entry-${index}`,
              timestamp: new Date(2).toISOString(),
            },
            state,
          ),
        ),
        messageEntry(userText("Continue here", 3), 6),
      ];
      expect(
        findCutPoint(entries, 0, entries.length, 1, {
          storedHistory: {
            maxBytes,
            targetBytes: maxBytes,
            maxEvents,
            entryBytes: new Map(entries.map((entry) => [entry.id, 100])),
            emptyTailEntryId: "checkpoint",
          },
        }),
      ).toMatchObject({ firstKeptEntryIndex, isSplitTurn: false });
    },
  );

  const image = [{ type: "image" as const, data: "AAAA", mimeType: "image/jpeg" }];
  it.each([
    { name: "keeps unseen images", content: image, kept: 1 },
    { name: "keeps unseen images at the stored size limit", content: image, stored: 150, kept: 1 },
    { name: "drops images over the token limit", content: image, maxTokens: 100, kept: 3 },
    { name: "drops a text result", content: "page text", kept: 3 },
  ])("$name before a later user message", (testCase) => {
    const { content, maxTokens, stored, kept } = testCase;
    const entries = [
      userText("Read the page", 1),
      assistant([toolCall("read", {}, "call-1")], { stopReason: "toolUse" }),
      toolResult(content),
      userText("Focus on the table", 4),
    ].map(messageEntry);
    const cut = findCutPoint(entries, 0, entries.length, 1, {
      ...(stored
        ? {
            storedHistory: {
              maxBytes: stored,
              targetBytes: stored,
              maxEvents: 10,
              entryBytes: new Map(entries.map((entry) => [entry.id, 100])),
              emptyTailEntryId: "checkpoint",
            },
          }
        : {}),
      ...(maxTokens ? { budget: { maxTokens, reserveTokens: 0, estimateTokens } } : {}),
    });
    expect(cut.firstKeptEntryIndex).toBe(kept);
  });

  it.each([
    { name: "stops at the target", newest: 100, kept: 3 },
    { name: "keeps a newest message above the target", newest: 350, kept: 4 },
    { name: "drops a newest message above the limit", newest: 450, kept: 5 },
  ])("$name when stored size limits the kept history", ({ newest, kept }) => {
    const entries = [1, 2, 3, 4, 5].map((n) => messageEntry(userText(`Request ${n}`, n), n - 1));
    const cut = findCutPoint(entries, 0, entries.length, 1_000, {
      storedHistory: {
        maxBytes: 400,
        targetBytes: 200,
        maxEvents: 10,
        entryBytes: new Map(entries.map((entry, i) => [entry.id, i === 4 ? newest : 100])),
        emptyTailEntryId: "checkpoint",
      },
    });
    expect(cut.firstKeptEntryIndex).toBe(kept);
  });

  it.each([
    { name: "a report written by OpenClaw", options: { provider: "openclaw" }, kept: 1 },
    {
      name: "a failed request that may have rejected them",
      options: { stopReason: "error" as const },
      kept: 4,
    },
    { name: "an aborted reply", options: { stopReason: "aborted" as const }, kept: 1 },
    { name: "a finished reply", options: {}, kept: 4 },
  ])("cuts before images that only $name followed: $kept", ({ options, kept }) => {
    const entries = [
      userText("Read the page", 1),
      assistant([toolCall("read", {}, "call-1")], { stopReason: "toolUse" }),
      toolResult(image),
      assistant([{ type: "text", text: "Noted" }], options),
      userText("Focus on the table", 5),
    ].map(messageEntry);
    expect(findCutPoint(entries, 0, entries.length, 1).firstKeptEntryIndex).toBe(kept);
    expect(selectUnseenImageEntries(entries)).toEqual(kept === 1 ? entries.slice(1) : []);
  });

  it("keeps an older call whose result arrived beside unseen images", () => {
    const call = (id: string) => assistant([toolCall("read", {}, id)], { stopReason: "toolUse" });
    const entries = [
      userText("Read both pages", 1),
      call("slow"),
      call("page"),
      toolResult(image, { toolCallId: "page" }),
      toolResult("late text", { toolCallId: "slow" }),
      userText("Focus on the table", 4),
    ].map(messageEntry);
    expect(findCutPoint(entries, 0, entries.length, 1).firstKeptEntryIndex).toBe(1);
    expect(selectUnseenImageEntries(entries)).toEqual(entries.slice(1));
  });

  it("trims the prefix instead of keeping the whole transcript", () => {
    const entries = buildTranscriptWithToolResult();

    const result = findCutPoint(entries, 0, entries.length, KEEP_RECENT_TOKENS);

    expect(result.firstKeptEntryIndex).toBe(3);
  });

  it.each([
    {
      name: "Codex toolResult text",
      block: { type: "toolResult", content: "duplicate", text: LARGE_TOOL_OUTPUT },
    },
    {
      name: "snake-case tool_result content",
      block: { type: "tool_result", content: LARGE_TOOL_OUTPUT },
    },
  ])("counts and trims the prefix for $name", ({ block }) => {
    const trailing = nestedToolResult(block, 5);
    const entries = buildTranscriptWithToolResult(trailing);

    expect(estimateTokens(trailing)).toBeGreaterThanOrEqual(KEEP_RECENT_TOKENS);
    const result = findCutPoint(entries, 0, entries.length, KEEP_RECENT_TOKENS);

    expect(result.firstKeptEntryIndex).toBe(3);
  });
});

describe("findCutPoint with metadata before the selected message", () => {
  const metadata = (index: number, customType: string): SessionTreeEntry => ({
    type: "custom",
    customType,
    data: { timestamp: index },
    id: `entry-${index}`,
    parentId: `entry-${index - 1}`,
    timestamp: new Date(index).toISOString(),
  });
  const long = (label: string) => `${label} ${"checklist line. ".repeat(250)}`;
  const transcript = (turn2User: string, turn2Reply: string) => [
    messageEntry(userText(long("turn 1"), 1), 0),
    messageEntry(assistantText("reply 1", 2), 1),
    metadata(2, "openclaw:bootstrap-context:full"),
    messageEntry(userText(turn2User, 4), 3),
    metadata(4, "model-snapshot"),
    messageEntry(assistantText(turn2Reply, 6), 5),
    metadata(6, "openclaw:bootstrap-context:full"),
  ];

  it("keeps the marker without splitting the previous complete turn", () => {
    const entries = transcript(long("turn 2"), "reply 2");
    expect(findCutPoint(entries, 0, entries.length, 500)).toEqual({
      firstKeptEntryIndex: 2,
      turnStartIndex: -1,
      isSplitTurn: false,
    });
  });

  it("still splits a turn when metadata precedes a cut inside it", () => {
    const entries = transcript("turn 2", long("reply 2"));
    expect(findCutPoint(entries, 0, entries.length, 500)).toEqual({
      firstKeptEntryIndex: 4,
      turnStartIndex: 3,
      isSplitTurn: true,
    });
  });
});
