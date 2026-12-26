import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import { buildChatItems, type BuildChatItemsProps } from "./chat-thread-build.ts";
import { nativeMessage, pendingText, queued } from "./chat-thread-fixtures.test-support.ts";
import * as chatInputs from "./chat-thread-inputs.ts";
import { createProps } from "./chat-thread.test-support.ts";
import { buildCachedChatItems, resetChatThreadState } from "./chat-thread.ts";
import { compileTranscriptSearch } from "./chat-transcript-query.ts";
import * as causalBoundary from "./stream-causal-boundary.ts";

type PendingInput = NonNullable<BuildChatItemsProps["pendingInputs"]>[number];

function queuedInput(
  text: string,
  createdAt: number,
  sendState: ChatQueueItem["sendState"] = "submitting",
): ChatQueueItem {
  return queued(text, text, createdAt, sendState, { sendRunId: text, sendAttempts: 1 });
}

function acceptedInput(
  text: string,
  acceptedAt: number,
  state: PendingInput["state"] = "queued",
): PendingInput {
  return pendingText(text, acceptedAt, { state });
}

function createInput(overrides: Partial<BuildChatItemsProps>): BuildChatItemsProps {
  return createProps({
    paneId: "input-order",
    sessionKey: "agent:main:input-order",
    messages: [
      nativeMessage("assistant", "Existing conversation", 1, { id: "earlier-answer", seq: 1 }),
    ],
    ...overrides,
  });
}

function liveTool(index: number) {
  return { role: "assistant", content: `Tool ${index}`, runId: "live", timestamp: 100 + index };
}

function cachedRows(overrides: Partial<BuildChatItemsProps>) {
  return visibleRows(overrides, buildCachedChatItems);
}

function visibleRows(
  overrides: Partial<BuildChatItemsProps>,
  build: (input: BuildChatItemsProps) => ReturnType<typeof buildChatItems> = buildChatItems,
): Array<string | null> {
  return build(createInput(overrides)).flatMap((item) =>
    item.kind === "group"
      ? item.messages.map(({ message }) => extractTextCached(message))
      : item.kind === "notice" || item.kind === "stream"
        ? [item.text]
        : [],
  );
}

beforeEach(() => resetChatThreadState("input-order"));
afterEach(() => resetChatThreadState("input-order"));

describe("transcript input order", () => {
  it("skips pending input lookups for tool results until a follow-up is queued", () => {
    const place = chatInputs.placeChatInputs;
    const lookups: MockInstance[] = [];
    using _ = vi.spyOn(chatInputs, "placeChatInputs").mockImplementation((...args) => {
      const result = place(...args);
      lookups.push(vi.spyOn(result.pendingKeys, "has"));
      return result;
    });
    const tools = {
      showToolCalls: true,
      toolMessages: [
        { role: "toolResult", toolName: "exec", toolCallId: "call", content: "Done", timestamp: 3 },
      ],
    };
    expect(visibleRows(tools)).toEqual(["Existing conversation", "Done"]);
    expect(lookups[0]).not.toHaveBeenCalled();
    expect(visibleRows({ ...tools, pendingInputs: [acceptedInput("Next", 2)] })).toEqual([
      "Existing conversation",
      "Done",
      "Next",
    ]);
    expect(lookups[1]).toHaveBeenCalled();
  });

  it.each([
    { timestamp: 100, withHistory: true, stopped: "none" },
    { timestamp: -100, withHistory: true, stopped: "none" },
    { timestamp: 100, withHistory: false, stopped: "none" },
    { timestamp: 100, withHistory: false, stopped: "first" },
    { timestamp: 100, withHistory: false, stopped: "last" },
  ] as const)(
    "keeps an observed handoff before canonical turns (timestamp=$timestamp, history=$withHistory, stopped=$stopped)",
    ({ timestamp, withHistory, stopped }) => {
      const earlier = withHistory
        ? [
            nativeMessage("user", "Earlier input", 10, { id: "earlier-input", seq: 1 }),
            nativeMessage("assistant", "Earlier reply", 20, { id: "earlier-reply", seq: 2 }),
          ]
        : [];
      const pendingInputs: PendingInput[] = [
        {
          id: "handoff",
          runId: "handoff-run",
          acceptedAt: 30,
          state: "queued",
          message: nativeMessage(
            "assistant",
            "Worker handoff",
            30,
            { id: "pending:handoff" },
            {
              provenance: { kind: "inter_session", sourceTool: "sessions_send" },
              senderSession: { sessionKey: "agent:helper:main" },
            },
          ),
        },
      ];
      if (stopped !== "none") {
        const cancelled = acceptedInput("Stopped request", 20, "cancelled");
        if (stopped === "first") {
          pendingInputs.unshift(cancelled);
        } else {
          pendingInputs.push(cancelled);
        }
      }
      const stoppedRows =
        stopped === "none"
          ? []
          : [
              "Stopped request",
              "Canceled before the agent started. Copy the message and send it again.",
            ];
      const rows = (messages: unknown[], searchQuery = "") =>
        visibleRows(
          {
            messages,
            pendingInputs,
            searchOpen: Boolean(searchQuery),
            searchQuery: compileTranscriptSearch(searchQuery),
          },
          buildCachedChatItems,
        );
      const earlierText = withHistory ? ["Earlier input", "Earlier reply"] : [];
      expect(rows(earlier)).toEqual([...earlierText, ...stoppedRows, "Worker handoff"]);

      const history = withHistory
        ? [nativeMessage("user", "Older page", 0, { id: "older-page", seq: 0 }), ...earlier]
        : [];
      const historyText = withHistory ? ["Older page", ...earlierText] : [];
      expect(rows(history)).toEqual([...historyText, ...stoppedRows, "Worker handoff"]);
      const next = nativeMessage("user", "New canonical input", timestamp, {
        id: "next-input",
        seq: 3,
        idempotencyKey: "next:user",
      });
      const expected = [...historyText, ...stoppedRows, "Worker handoff", "New canonical input"];
      expect(rows([...history, next])).toEqual(expected);
      const reply = nativeMessage("assistant", "New canonical reply", timestamp + 1, {
        id: "next-reply",
        seq: 4,
        runId: "next",
      });
      const completed = [...history, next, reply];
      expect(rows(completed)).toEqual([...expected, "New canonical reply"]);
      expect(rows(completed, "Worker handoff")).toEqual(["Worker handoff"]);
      expect(rows(completed)).toEqual([...expected, "New canonical reply"]);

      expect(
        rows([nativeMessage("user", "Disjoint older page", -200, { id: "disjoint", seq: 0 })]),
      ).toEqual(["Disjoint older page", ...stoppedRows, "Worker handoff"]);

      resetChatThreadState("input-order");
      expect(rows(completed)).toEqual([
        ...historyText,
        ...stoppedRows,
        "New canonical input",
        "New canonical reply",
        "Worker handoff",
      ]);
    },
  );
  it("keeps interleaved tool bursts within each observed input", () => {
    const rows = visibleRows({
      runId: "live",
      messages: [
        nativeMessage("user", "First input", 1, { idempotencyKey: "first:user", seq: 1 }),
        nativeMessage("user", "Second input", 2, { idempotencyKey: "second:user", seq: 2 }),
      ],
      toolMessages: Array.from({ length: 4 }, (_, index) => ({
        ...liveTool(index),
        openclawToolStreamAfterSendId: index % 2 ? "second" : "first",
      })),
    });
    expect(rows).toEqual(["First input", "Tool 0", "Tool 2", "Second input", "Tool 1", "Tool 3"]);
  });

  it("bounds missing-run history scans independently of tool-burst length", () => {
    const lookup = vi.spyOn(causalBoundary, "knownStreamCausalInterval");
    try {
      const rows = visibleRows({
        runId: "live",
        messages: [nativeMessage("user", "Current input", 1, { seq: 1 })],
        toolMessages: Array.from({ length: 40 }, (_, index) => liveTool(index)),
      });
      expect(rows).toEqual(["Current input", ...Array.from({ length: 40 }, (_, i) => `Tool ${i}`)]);
      expect(lookup.mock.calls.length).toBeLessThanOrEqual(3);
    } finally {
      lookup.mockRestore();
    }
  });

  it("keeps a paged input separate from an unscoped lookup for the same run", () => {
    const rows = visibleRows({
      runId: "live",
      messages: [nativeMessage("user", "Current input", 1, { seq: 1 })],
      toolMessages: Array.from({ length: 4 }, (_, index) => ({
        ...liveTool(index),
        ...(index % 2 ? { openclawToolStreamAfterSendId: "paged-input" } : {}),
      })),
    });
    expect(rows).toEqual(["Tool 1", "Tool 3", "Current input", "Tool 0", "Tool 2"]);
  });

  it("keeps parent output around a worker update in the same order live and saved", () => {
    const original = nativeMessage("user", "Publish the change", 10, {
      id: "request",
      idempotencyKey: "parent:user",
      seq: 1,
    });
    const update = {
      role: "assistant",
      content: "Worker update",
      timestamp: 30,
      provenance: { kind: "inter_session", sourceTool: "sessions_send" },
      senderSession: { sessionKey: "agent:main:worker" },
      __openclaw: { id: "update", seq: 3 },
    };
    const before = nativeMessage("assistant", "Preparing publication", 20, {
      id: "before",
      runId: "parent",
      seq: 2,
    });
    const after = nativeMessage("assistant", "Published successfully", 40, {
      id: "after",
      runId: "parent",
      seq: 4,
    });
    const next = nativeMessage("user", "Next request", 50, {
      id: "next",
      idempotencyKey: "next:user",
      seq: 5,
    });
    const expected = [
      "Publish the change",
      "Preparing publication",
      "Worker update",
      "Published successfully",
      "Next request",
    ];
    for (const mode of ["stream", "segment", "saved"] as const) {
      expect(
        visibleRows({
          messages: [original, before, update, ...(mode === "saved" ? [after] : []), next],
          runId: mode === "saved" ? null : "parent",
          runWorking: mode !== "saved",
          stream: mode === "stream" ? "Published successfully" : null,
          streamStartedAt: 40,
          streamSegments:
            mode === "segment"
              ? [
                  {
                    text: "Published successfully",
                    ts: 40,
                    runId: "parent",
                    itemId: "commentary",
                    afterUserSendId: "parent",
                  },
                ]
              : [],
        }),
        mode,
      ).toEqual(expected);
    }
  });

  it("does not attach an unresolved session correction to a later turn", () => {
    const restored = {
      ...queuedInput("Change", 1, "waiting-reconnect"),
      queueMode: "steer" as const,
      displayTargetRunId: null,
      waitingForInjection: true as const,
    };
    const sending = { ...restored, sendState: "sending" as const };
    buildCachedChatItems(createInput({ runActive: true, runId: null, queue: [sending] }));
    for (const item of [
      sending,
      { ...sending },
      restored,
      { ...restored, sendState: "sending" as const, sendAttempts: 2 },
    ]) {
      const items = buildCachedChatItems(
        createInput({
          runActive: true,
          runWorking: true,
          runId: "later",
          messages: [
            nativeMessage("user", "New request", 3, { seq: 3, idempotencyKey: "later:user" }),
          ],
          queue: [item],
        }),
      );
      const correction = items.findLast((row) => row.kind === "group" && row.role === "user");
      expect(correction?.kind).toBe("group");
      if (correction?.kind === "group") {
        const message = correction.messages[0]?.message;
        expect(message).toMatchObject({ __openclaw: { awaitingInjection: true } });
        expect(causalBoundary.steerTargetRunId(message)).toBeUndefined();
      }
    }
  });

  it("keeps a late prompt before a correction seen before acknowledgment", () => {
    const input = createInput({
      messages: [],
      runId: "run",
      pendingInputs: [
        { ...acceptedInput("Change", 1), steerNow: { status: "blocked", tools: [] } },
      ],
    });
    const older = nativeMessage("user", "Older", 1, { idempotencyKey: "older:user", seq: 1 });
    const draft = nativeMessage("user", "Draft", 2, { idempotencyKey: "run:user", seq: 2 });
    const next = nativeMessage("user", "Next", 5, { idempotencyKey: "next:user", seq: 5 });
    const rows = (messages: unknown[]) => visibleRows({ ...input, messages }, buildCachedChatItems);
    expect(rows([draft, next])).toEqual(["Draft", "Change", "Next"]);
    resetChatThreadState(input.paneId);
    input.runId = null;
    expect(rows([draft, next])).toEqual(["Draft", "Next", "Change"]);
    input.runId = "run";
    expect(rows([draft, next])).toEqual(["Draft", "Change", "Next"]);
    const middle = nativeMessage("user", "Middle", 4, { idempotencyKey: "middle:user", seq: 4 });
    expect(rows([draft, middle, next])).toEqual(["Draft", "Change", "Middle", "Next"]);
    resetChatThreadState(input.paneId);
    expect(rows([])).toEqual(["Change"]);
    expect(rows([draft])).toEqual(["Draft", "Change"]);
    resetChatThreadState(input.paneId);
    expect(rows([])).toEqual(["Change"]);
    expect(rows([draft, next])).toEqual(["Draft", "Change", "Next"]);
    resetChatThreadState(input.paneId);
    expect(rows([])).toEqual(["Change"]);
    expect(rows([older, draft, next])).toEqual(["Older", "Draft", "Change", "Next"]);
    resetChatThreadState(input.paneId);
    expect(rows([older])).toEqual(["Older", "Change"]);
    expect(rows([draft, next])).toEqual(["Draft", "Change", "Next"]);
    resetChatThreadState(input.paneId);
    expect(rows([draft])).toEqual(["Draft", "Change"]);
    input.runId = "next";
    expect(rows([draft, next])).toEqual(["Draft", "Change", "Next"]);
    resetChatThreadState(input.paneId);
    input.runId = "run";
    expect(rows([draft])).toEqual(["Draft", "Change"]);
    const earlier = nativeMessage("user", "Earlier edit", 2, {
      idempotencyKey: "earlier:user",
      steerTargetRunId: "run",
      seq: 3,
    });
    const reply = nativeMessage("assistant", "Reply", 3, { runId: "run", seq: 4 });
    expect(rows([draft, earlier, reply, next])).toEqual([
      "Draft",
      "Earlier edit",
      "Reply",
      "Change",
      "Next",
    ]);
  });

  it.each([
    { visible: true, target: "run" },
    { visible: false, target: "run" },
    { visible: true, target: undefined },
  ])(
    "keeps streamed text above a waiting correction (prompt visible: $visible, initial target: $target)",
    ({ visible, target }) => {
      const original = nativeMessage("user", "Draft", 1, { idempotencyKey: "run:user", seq: 1 });
      const correction = nativeMessage("user", "Change", 3, {
        idempotencyKey: "change:user",
        steerTargetRunId: target,
        kind: "pending-send",
        state: "sending",
      });
      const input = createInput({
        runId: "run",
        stream: "Draft so far",
        messages: visible ? [original, correction] : [correction],
      });
      const rows = () => visibleRows(input, buildCachedChatItems);
      const expected = [...(visible ? ["Draft"] : []), "Draft so far", "Change"];
      expect(rows()).toEqual(expected);
      input.pendingInputs = [
        {
          ...pendingText("Change", 3, { runId: "change" }),
          steerNow: { status: "blocked", tools: [] },
        },
      ];
      expect(rows()).toEqual(expected);
      input.messages = [original, correction];
      expect(rows()).toEqual(["Draft", "Draft so far", "Change"]);
      input.messages = [...input.messages, nativeMessage("user", "Next", 4, { seq: 2 })];
      expect(rows()).toEqual(["Draft", "Draft so far", "Change", "Next"]);
      input.pendingInputs = [
        ...input.pendingInputs,
        { ...acceptedInput("Second", 4), steerNow: { status: "blocked", tools: [] } },
      ];
      expect(rows()).toEqual(["Draft", "Draft so far", "Change", "Second", "Next"]);
    },
  );

  it.each([
    [["A"], ["A", "local B"]],
    [["B"], ["local A", "B"]],
    [
      ["B", "A"],
      ["A", "B"],
    ],
  ] as const)("keeps cached correction order when history returns %j", (ids, expected) => {
    const messages = ["A", "B"].map((name) =>
      nativeMessage("user", "local " + name, 1, {
        idempotencyKey: name + ":user",
        kind: "pending-send",
        state: "sending",
      }),
    );
    const pendingInputs = ids.map((id) => ({
      ...acceptedInput(id, 2),
      steerNow: { status: "blocked" as const, tools: [] },
    }));
    expect(visibleRows({ messages, pendingInputs }, buildCachedChatItems)).toEqual(expected);
  });

  it("keeps accepted steers at their transcript positions between same-run answers", () => {
    const messages = [
      { role: "user", content: "Original", __openclaw: { idempotencyKey: "run:user", seq: 1 } },
      { role: "assistant", content: "Before", __openclaw: { runId: "run", seq: 2 } },
      { role: "user", content: "Steer one", __openclaw: { steerTargetRunId: "run", seq: 3 } },
      { role: "assistant", content: "After", __openclaw: { runId: "run", seq: 4 } },
      { role: "user", content: "Steer two", __openclaw: { steerTargetRunId: "run", seq: 5 } },
      { role: "assistant", content: "Final", __openclaw: { runId: "run", seq: 6 } },
      { role: "user", content: "Next", __openclaw: { idempotencyKey: "next:user", seq: 7 } },
      { role: "assistant", content: "Other run", __openclaw: { runId: "next", seq: 8 } },
    ];
    expect(visibleRows({ messages })).toEqual([
      "Original",
      "Before",
      "Steer one",
      "After",
      "Steer two",
      "Final",
      "Next",
      "Other run",
    ]);
    expect(messages.map((message) => message.content)).toEqual([
      "Original",
      "Before",
      "Steer one",
      "After",
      "Steer two",
      "Final",
      "Next",
      "Other run",
    ]);
  });

  it.each([
    { includeOriginal: true, showReasoning: false },
    { includeOriginal: false, showReasoning: false },
    { includeOriginal: true, showReasoning: true },
    { includeOriginal: false, showReasoning: true },
  ])(
    "keeps the live tail after accepted steers and before a later turn (original=$includeOriginal, reasoning=$showReasoning)",
    ({ includeOriginal, showReasoning }) => {
      const original = nativeMessage("user", "Original", 1_000, {
        idempotencyKey: "run:user",
        seq: 1,
      });
      const messages = [
        ...(includeOriginal ? [original] : []),
        nativeMessage("assistant", "Before", 1_050, { runId: "run", seq: 2 }),
        nativeMessage("user", "Steer one", 1_200, {
          idempotencyKey: "steer-one:user",
          steerTargetRunId: "run",
          seq: 3,
        }),
        nativeMessage("assistant", "After", 1_300, { runId: "run", seq: 4 }),
        nativeMessage("user", "Steer two", 1_400, {
          idempotencyKey: "steer-two:user",
          steerTargetRunId: "run",
          seq: 5,
        }),
        nativeMessage("user", "Next turn", 2_000, { idempotencyKey: "next:user", seq: 6 }),
      ];
      const input = createInput({
        messages,
        runId: "run",
        streamStartedAt: 1_100,
        showReasoning,
        reasoning: showReasoning
          ? {
              runId: "run",
              items: [
                { itemId: "thinking", text: "Working through the request.", startedAt: 1_100 },
              ],
            }
          : null,
      });
      for (const stream of ["Live continuation", "Live continuation grows"]) {
        expect(cachedRows({ ...input, stream })).toEqual([
          ...(includeOriginal ? ["Original"] : []),
          "Before",
          "Steer one",
          "After",
          "Steer two",
          stream,
          "Next turn",
        ]);
      }
    },
  );

  it("keeps retained activity before a steer when its observed prompt is paged out", () => {
    expect(
      visibleRows({
        runId: "run",
        messages: [
          {
            role: "user",
            content: "Steer",
            __openclaw: { idempotencyKey: "steer:user", steerTargetRunId: "run", seq: 3 },
          },
        ],
        streamSegments: [
          {
            text: "Earlier commentary",
            itemId: "comment",
            runId: "run",
            ts: 9000,
            afterUserSendId: "original",
          },
        ],
        toolMessages: [
          {
            role: "assistant",
            content: "Earlier tool",
            runId: "run",
            timestamp: 9001,
            openclawToolStreamAfterSendId: "original",
          },
        ],
      }),
    ).toEqual(["Earlier commentary", "Earlier tool", "Steer"]);
  });

  it.each(["steer", "interrupt"] as const)(
    "keeps consecutive sends in submission order while a %s ACK is pending",
    (queueMode) => {
      const first = { ...queuedInput("First input", 10, "sending"), queueMode };
      const second = { ...queuedInput("Second input", 20, "sending"), queueMode };
      expect(cachedRows({ queue: [first] })).toEqual(["Existing conversation", "First input"]);
      const expected = ["Existing conversation", "First input", "Second input"];
      expect(cachedRows({ queue: [first, second] })).toEqual(expected);
      expect(
        cachedRows({ queue: [first], pendingInputs: [acceptedInput("Second input", 30)] }),
      ).toEqual(expected);
      const canonical = [first, second].map((input, index) =>
        nativeMessage("user", input.text, input.createdAt, {
          id: input.id,
          seq: index + 2,
          idempotencyKey: input.sendRunId,
        }),
      );
      const partiallyConfirmed = () => ({ messages: [canonical[1]], queue: [first] });
      expect(cachedRows(partiallyConfirmed())).toEqual(["First input", "Second input"]);
      expect(
        visibleRows(partiallyConfirmed(), (input) => buildCachedChatItems(input, "unfiltered")),
      ).toEqual(["First input", "Second input"]);
      expect(cachedRows({ messages: canonical, queue: [] })).toEqual([
        "First input",
        "Second input",
      ]);
    },
  );

  it.each([undefined, "steer"] as const)(
    "places a submitted correction before the next turn (mode %s)",
    (queueMode) => {
      const runId = "active";
      const original = nativeMessage("user", "Original", 1, {
        idempotencyKey: `${runId}:user`,
        seq: 1,
      });
      const next = nativeMessage("user", "Next turn", 3, { idempotencyKey: "next:user", seq: 4 });
      const correction = {
        ...queuedInput("Correction", 2, "sending"),
        queueMode,
        displayTargetRunId: runId,
        waitingForInjection: true as const,
      };
      const props = createInput({
        messages: [original, next],
        runId,
        runActive: true,
        runWorking: true,
        stream: "Reviewing",
        streamStartedAt: 1,
        queue: [correction],
      });
      const order = () =>
        buildCachedChatItems({ ...props }).flatMap((item) =>
          item.kind === "group"
            ? item.messages.map(({ message }) => extractTextCached(message))
            : [item.kind],
        );
      expect(order()).toEqual([
        "Original",
        "stream",
        "Correction",
        "reading-indicator",
        "Next turn",
      ]);
      props.queue = [];
      props.stream = null;
      props.messages = [
        original,
        nativeMessage("assistant", "Reviewing", 1, { runId, seq: 2 }),
        nativeMessage("user", correction.text, 2, {
          idempotencyKey: `${correction.sendRunId}:user`,
          seq: 3,
          steerTargetRunId: runId,
        }),
        next,
      ];
      expect(order()).toEqual([
        "Original",
        "Reviewing",
        "Correction",
        "reading-indicator",
        "Next turn",
      ]);
    },
  );

  it("keeps live text above a correction and the progress row below it until delivery", () => {
    const runId = "active";
    const original = nativeMessage("user", "Original", 1, {
      idempotencyKey: `${runId}:user`,
      seq: 1,
    });
    const correction = acceptedInput("Correction", 2);
    correction.steerNow = { status: "blocked", tools: ["exec"] };
    const props = createInput({
      messages: [original],
      runId,
      runWorking: true,
      stream: "Reviewing",
      streamStartedAt: 1,
      pendingInputs: [correction, acceptedInput("Next turn", 3)],
    });
    const order = () =>
      buildCachedChatItems({ ...props }).flatMap((item) =>
        item.kind === "group"
          ? item.messages.map(({ message }) => extractTextCached(message))
          : [item.kind],
      );
    expect(order()).toEqual(["Original", "stream", "Correction", "reading-indicator", "Next turn"]);
    props.stream = null;
    expect(order()).toEqual(["Original", "Correction", "reading-indicator", "Next turn"]);
  });

  it("keeps an accepted steer before younger optimistic steers through confirmation", () => {
    const runId = "active-run";
    const original = nativeMessage("user", "Original", 1_000, {
      id: "original",
      seq: 1,
      idempotencyKey: `${runId}:user`,
    });
    const steer = (name: string, index: number, extra: object = {}) =>
      nativeMessage("user", name, 2_000 + index * 250, {
        idempotencyKey: `${name}:user`,
        steerTargetRunId: runId,
        ...extra,
      });
    const props = createInput({
      messages: [original],
      queue: [{ ...queuedInput("Steer A", 2_000, "sending"), queueMode: "steer" }],
      runId,
      runActive: true,
      runWorking: true,
      stream: "",
    });
    const rows = () =>
      buildCachedChatItems({ ...props }).flatMap((item) =>
        item.kind === "group"
          ? item.messages.map(({ key, message }) => `${extractTextCached(message)}@${key}`)
          : [],
      );
    const [firstRow, steerA] = rows();
    expect([firstRow, steerA].map((row) => row?.split("@")[0])).toEqual(["Original", "Steer A"]);
    const accepted = acceptedInput("Steer A", 10_000);
    accepted.steerNow = { status: "blocked", tools: ["exec"] };
    props.pendingInputs = [accepted];
    props.queue = [];
    props.messages = [original, steer("Steer B", 1)];
    const identities = rows();
    expect(identities).toEqual([firstRow, steerA, expect.stringMatching(/^Steer B@/)]);
    props.messages = [
      original,
      ...["Steer A", "Steer B"].map((name, index) =>
        steer(name, index, { id: `confirmed-${index}`, seq: 147 + index }),
      ),
    ];
    expect(rows()).toEqual(identities);
  });

  it.each(["waiting-reconnect", "accepted", "reordered"] as const)(
    "keeps an earlier %s input ahead of a new submission through custody",
    (state) => {
      const reordered = state === "reordered";
      const earlier = queuedInput(
        "Earlier input",
        reordered ? 30 : 10,
        state === "waiting-reconnect" ? state : "submitting",
      );
      const later = queuedInput("New input", reordered ? 10 : 20);
      const queue =
        state === "accepted"
          ? [later]
          : reordered
            ? [
                { ...earlier, orderKey: 10 },
                { ...later, orderKey: 30 },
              ]
            : [earlier, later];
      const pendingInputs = state === "accepted" ? [acceptedInput("Earlier input", 10)] : [];
      const expected = ["Existing conversation", "Earlier input", "New input"];
      expect(visibleRows({ queue, pendingInputs })).toEqual(expected);
      if (state === "accepted" || reordered) {
        expect(
          visibleRows({
            queue,
            pendingInputs: [
              ...pendingInputs,
              acceptedInput(reordered ? "Earlier input" : "New input", reordered ? 40 : 30),
            ],
          }),
        ).toEqual(expected);
      }
    },
  );

  it.each([
    { state: "queued", label: "reversed", timestamps: [30, 20] },
    { state: "cancelled", label: "equal", timestamps: [20, 20] },
  ] as const)(
    "preserves server $state input order and attached notices with $label timestamps",
    ({ state, timestamps }) => {
      const notice =
        state === "cancelled"
          ? "Canceled before the agent started. Copy the message and send it again."
          : null;
      const expectedInputs = ["First accepted input", "Second accepted input"].flatMap((text) =>
        notice ? [text, notice] : [text],
      );

      expect(
        visibleRows({
          pendingInputs: [
            acceptedInput("First accepted input", timestamps[0], state),
            acceptedInput("Second accepted input", timestamps[1], state),
          ],
        }),
      ).toEqual(["Existing conversation", ...expectedInputs]);
    },
  );

  it("keeps the displayed order while consumption retires a local custody anchor", () => {
    const earlier = queuedInput("Earlier input", 10, "failed");
    const later = queuedInput("Later input", 20);
    const pendingInputs = [acceptedInput("Later input", 30)];
    const expected = ["Existing conversation", "Earlier input", "Later input"];
    for (const queue of [[earlier, later], [earlier], [{ ...earlier }]]) {
      expect(cachedRows({ queue, pendingInputs })).toEqual(expected);
    }
    expect(
      cachedRows({
        queue: [earlier],
        pendingInputs,
        searchOpen: true,
        searchQuery: compileTranscriptSearch("Earlier input"),
      }),
    ).toEqual(["Earlier input"]);
    expect(cachedRows({ queue: [earlier], pendingInputs })).toEqual(expected);
  });

  it.each(["followup", "steer"] as const)(
    "preserves input order when a recovered %s reply arrives before its prompt",
    (queueMode) => {
      const earlier = queuedInput("Earlier input", 10, "failed");
      const later = { ...queuedInput("Later input", 20), queueMode };
      const reply = nativeMessage("assistant", "Recovered reply", 30, {
        id: "recovered-reply",
        seq: 2,
        runId: later.sendRunId,
      });
      const canonical = nativeMessage("user", later.text, 20, {
        id: "later-input",
        seq: 1,
        idempotencyKey: `${later.sendRunId}:user`,
      });
      const expected =
        queueMode === "steer"
          ? ["Later input", "Recovered reply", "Earlier input"]
          : ["Earlier input", "Later input", "Recovered reply"];
      expect(cachedRows({ messages: [reply], queue: [earlier, later] })).toEqual(expected);
      expect(cachedRows({ messages: [canonical, reply], queue: [earlier] })).toEqual(expected);
    },
  );

  it("reuses loaded history when a render rebuilds its pending input list", () => {
    let messageReads = 0;
    const loaded = new Proxy(
      nativeMessage("assistant", "Loaded history", 1, { id: "loaded", seq: 1 }),
      {
        get(target, key, receiver) {
          messageReads += 1;
          return Reflect.get(target, key, receiver);
        },
      },
    );
    const accepted = acceptedInput("Later input", 30);
    const input = createInput({ messages: [loaded] });
    const first = buildCachedChatItems({ ...input, pendingInputs: [accepted] });
    messageReads = 0;
    const next = buildCachedChatItems({ ...input, pendingInputs: [accepted] });

    expect(next).toBe(first);
    expect(messageReads).toBe(0);

    const place = () =>
      chatInputs.placeChatInputs(
        [],
        input.messages,
        { pendingInputs: [accepted] },
        { keys: [] },
        null,
        vi.fn(),
      );
    place();
    messageReads = 0;
    expect(place().pendingKeys.size).toBe(1);
    expect(messageReads).toBe(0);
  });

  it("keeps a submitting or sending server text slash command out of live-reply steer placement", () => {
    const prompt = nativeMessage("user", "Original question", 10, {
      id: "prompt",
      seq: 1,
      idempotencyKey: "active-run:user",
    });
    const submittingCommand: ChatQueueItem = {
      id: "submitting-cmd",
      text: "/status",
      createdAt: 20,
      sendRunId: "cmd-run",
      sendAttempts: 0,
      sendState: "submitting",
      sendSubmittedAtMs: 20,
    };
    const items = buildChatItems(
      createInput({
        runId: "active-run",
        runWorking: true,
        stream: "Live streaming reply",
        streamStartedAt: 15,
        messages: [prompt],
        queue: [submittingCommand],
      }),
    );
    const rendered = items.flatMap((item) =>
      item.kind === "group"
        ? item.messages.map(({ message }) => ({
            text: extractTextCached(message),
            openclaw: (message as { __openclaw?: Record<string, unknown> })["__openclaw"],
          }))
        : item.kind === "stream"
          ? [{ text: item.text, openclaw: undefined }]
          : item.kind === "reading-indicator"
            ? [{ text: "__working__", openclaw: undefined }]
            : [],
    );
    expect(rendered.map((entry) => entry.text)).toEqual([
      "Original question",
      "Live streaming reply",
      "__working__",
      "/status",
    ]);
    const commandEntry = rendered.find((entry) => entry.text === "/status");
    expect(commandEntry?.openclaw?.steerTargetRunId).toBeUndefined();
    expect(commandEntry?.openclaw?.awaitingInjection).toBeUndefined();

    // Restored pre-fix outbox command with persisted displayTargetRunId/waitingForInjection
    // must also drop both steering hints before retry.
    const restoredCommand: ChatQueueItem = {
      id: "restored-cmd",
      text: "/restart",
      createdAt: 25,
      sendRunId: "restored-cmd-run",
      sendAttempts: 1,
      sendState: "waiting-reconnect",
      sendSubmittedAtMs: 25,
      displayTargetRunId: "active-run",
      waitingForInjection: true,
    };
    const restoredRendered = buildChatItems(
      createInput({
        runId: "active-run",
        runWorking: true,
        stream: "Live streaming reply",
        streamStartedAt: 15,
        messages: [prompt],
        queue: [restoredCommand],
      }),
    ).flatMap((item) =>
      item.kind === "group"
        ? item.messages.map(({ message }) => ({
            text: extractTextCached(message),
            openclaw: (message as { __openclaw?: Record<string, unknown> })["__openclaw"],
          }))
        : item.kind === "stream"
          ? [{ text: item.text, openclaw: undefined }]
          : item.kind === "reading-indicator"
            ? [{ text: "__working__", openclaw: undefined }]
            : [],
    );
    expect(restoredRendered.map((entry) => entry.text)).toEqual([
      "Original question",
      "Live streaming reply",
      "__working__",
      "/restart",
    ]);
    const restoredEntry = restoredRendered.find((entry) => entry.text === "/restart");
    expect(restoredEntry?.openclaw?.steerTargetRunId).toBeUndefined();
    expect(restoredEntry?.openclaw?.awaitingInjection).toBeUndefined();

    const delCommand: ChatQueueItem = {
      id: "queued-del-status",
      text: "\u007f/status",
      createdAt: 26,
      sendRunId: "del-status-run",
      sendAttempts: 1,
      sendState: "sending",
      sendSubmittedAtMs: 26,
      displayTargetRunId: "active-run",
      waitingForInjection: true,
    };
    const delRendered = buildChatItems(
      createInput({
        runId: "active-run",
        runWorking: true,
        stream: "Live streaming reply",
        streamStartedAt: 15,
        messages: [prompt],
        queue: [delCommand],
      }),
    ).flatMap((item) =>
      item.kind === "group"
        ? item.messages.map(({ message }) => ({
            text: extractTextCached(message),
            openclaw: (message as { __openclaw?: Record<string, unknown> })["__openclaw"],
          }))
        : item.kind === "stream"
          ? [{ text: item.text, openclaw: undefined }]
          : item.kind === "reading-indicator"
            ? [{ text: "__working__", openclaw: undefined }]
            : [],
    );
    expect(delRendered.map((entry) => entry.text)).toEqual([
      "Original question",
      "Live streaming reply",
      "__working__",
      "\u007f/status",
    ]);
    const delEntry = delRendered.find((entry) => entry.text === "\u007f/status");
    expect(delEntry?.openclaw?.steerTargetRunId).toBeUndefined();
    expect(delEntry?.openclaw?.awaitingInjection).toBeUndefined();
  });
});
