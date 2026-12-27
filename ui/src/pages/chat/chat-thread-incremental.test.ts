// @vitest-environment node

import { beforeAll, describe, expect, it, vi } from "vitest";
import { normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import { extractToolCardsCached } from "../../lib/chat/tool-cards.ts";
import * as chatThreadBuild from "./chat-thread-build.ts";
import { buildChatItems, type BuildChatItemsProps } from "./chat-thread-build.ts";
import * as duplicatePreparation from "./chat-thread-duplicates.ts";
import * as threadFacts from "./chat-thread-facts.ts";
import { createPrependCorpus } from "./chat-thread-prepend-corpus.test-support.ts";
import { createProps } from "./chat-thread.test-support.ts";
import {
  buildCachedChatItems,
  findLiveStreamIndex,
  getChatItemsGeneration,
  resetChatThreadState,
} from "./chat-thread.ts";
import { compileTranscriptSearch } from "./chat-transcript-query.ts";

function deepFreeze(value: unknown): void {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
}

function message(
  id: string,
  role: string,
  timestamp: number,
  content: unknown,
  extra: Record<string, unknown> = {},
) {
  return { role, timestamp, content, __openclaw: { id, seq: timestamp }, ...extra };
}

beforeAll(async () => {
  resetChatThreadState();
  const recent = message("warm-recent", "user", 2, "Recent");
  const props = createProps({ paneId: "warm", sessionKey: "warm", messages: [recent] });
  buildCachedChatItems(props);
  buildCachedChatItems({ ...props, messages: [message("warm-older", "user", 1, "Older"), recent] });
  await vi.dynamicImportSettled();
  resetChatThreadState();
});

function fixture(): { props: BuildChatItemsProps; older: unknown[] } {
  const canvas = JSON.stringify({
    kind: "canvas",
    view: {
      backend: "canvas",
      id: "cv_incremental",
      url: "/__openclaw__/canvas/documents/cv_incremental/index.html",
      title: "Needle canvas",
      preferred_height: 320,
    },
    presentation: { target: "assistant_message" },
  });
  return {
    older: [
      message("older-user", "user", 1, "Earlier needle request"),
      message("older-answer", "assistant", 2, "Earlier needle answer"),
      message("seam-user", "user", 3, "Needle seam request"),
      message("seam-call", "assistant", 4, [
        { type: "tool_use", id: "seam-call", name: "read", input: { path: "seam.txt" } },
      ]),
    ],
    props: {
      paneId: "incremental-equivalence",
      sessionKey: "incremental-equivalence",
      messages: [
        message("seam-result", "toolResult", 5, "Needle seam output", {
          toolCallId: "seam-call",
          toolName: "read",
        }),
        message("seam-answer", "assistant", 6, "Needle seam answer"),
        message("canvas-user", "user", 10, "Needle canvas request", {
          __openclaw: { id: "canvas-user", seq: 10, senderId: "alice", senderName: "Alice" },
        }),
        message("canvas-call", "assistant", 11, [
          { type: "tool_use", id: "canvas-call", name: "canvas_render", input: {} },
        ]),
        message("canvas-result", "toolResult", 12, canvas, {
          toolCallId: "canvas-call",
          toolName: "canvas_render",
        }),
        message("canvas-answer", "assistant", 13, "Needle canvas ready"),
        message("duplicate-user", "user", 20, "Needle duplicate request"),
        message("duplicate-a", "assistant", 21, "Needle repeated update", {
          __openclaw: { seq: 21 },
        }),
        message("duplicate-b", "assistant", 22, "Needle repeated update", {
          __openclaw: { seq: 22 },
        }),
        message("compaction", "system", 25, "", {
          __openclaw: { kind: "compaction", id: "compaction", seq: 25 },
        }),
        message("hidden-user", "user", 30, "Unrelated request"),
        message("hidden-answer", "assistant", 31, "Unrelated answer"),
        message("active-user", "user", 40, "Needle active request", {
          __openclaw: {
            id: "active-user",
            seq: 40,
            idempotencyKey: "active-run:user",
            senderId: "bob",
            senderName: "Bob",
          },
        }),
      ],
      toolMessages: [
        message(
          "live-tool",
          "assistant",
          42,
          [
            { type: "toolcall", id: "live-call", name: "read", arguments: { path: "live.txt" } },
            { type: "toolresult", id: "live-call", name: "read", text: "Needle live output" },
          ],
          {
            runId: "active-run",
            toolCallId: "live-call",
            __openclawToolStreamLive: true,
            __openclawToolStreamResultReceived: true,
          },
        ),
      ],
      streamSegments: [
        { text: "Needle working.", ts: 41, runId: "active-run", toolCallId: "live-call" },
      ],
      stream: "Needle working. Still working.",
      streamStartedAt: 41,
      runId: "active-run",
      runWorking: true,
      showToolCalls: true,
      queue: [
        {
          id: "queued-input",
          text: "Needle queued follow-up",
          createdAt: 50,
          sendState: "waiting-reconnect",
          sendSubmittedAtMs: 50,
          sendAttempts: 1,
        },
      ],
    },
  };
}

function freezeNormalizedMessages(props: BuildChatItemsProps): void {
  for (const raw of [...props.messages, ...props.toolMessages]) {
    deepFreeze(normalizeMessage(raw));
  }
}

function freezeProjectedMessages(items: ReturnType<typeof buildChatItems>): void {
  for (const item of items) {
    if (item.kind === "group") {
      for (const entry of item.messages) {
        deepFreeze(normalizeMessage(entry.message));
      }
    }
  }
}

it.each([
  {},
  { runWorking: true },
  { subagentWait: { runId: "child", startedAt: 1 } },
  { runWorking: true, searchOpen: true, searchQuery: compileTranscriptSearch("unmatched") },
  {
    subagentWait: { runId: "child", startedAt: 1 },
    searchOpen: true,
    searchQuery: compileTranscriptSearch("unmatched"),
  },
])("does not rebuild populated history when background loading changes for %j", (progress) => {
  resetChatThreadState();
  try {
    const props = createProps({
      ...progress,
      messages: [
        message("request", "user", 1, "Request"),
        message("reply", "assistant", 2, "Reply"),
      ],
      loading: true,
    });
    const initial = buildCachedChatItems(props);
    const generation = getChatItemsGeneration(initial);
    for (const loading of [false, true, false]) {
      const items = buildCachedChatItems({ ...props, loading });
      expect(items).toBe(initial);
      expect(getChatItemsGeneration(items)).toBe(generation);
    }
  } finally {
    resetChatThreadState();
  }
});

it.each([
  { progress: { runWorking: true }, kinds: [] },
  { progress: { subagentWait: { runId: "child", startedAt: 1 } }, kinds: [] },
  {
    progress: {
      runWorking: true,
      reasoning: {
        runId: "thinking-run",
        items: [{ itemId: "thinking", text: "Still thinking", startedAt: 1 }],
      },
    },
    kinds: ["stream"],
  },
])("preserves initial loading progress transitions for %j", ({ progress, kinds }) => {
  for (const messages of [
    [],
    [message("heartbeat", "assistant", 1, "HEARTBEAT_OK")],
    [message("hidden-tool", "toolResult", 1, "Hidden tool output")],
  ]) {
    resetChatThreadState();
    try {
      const props = createProps({ ...progress, messages, showToolCalls: false, loading: true });
      expect(buildCachedChatItems(props).map((item) => item.kind)).toEqual(kinds);
      expect(buildCachedChatItems({ ...props, loading: false })).toContainEqual(
        expect.objectContaining({ kind: "reading-indicator" }),
      );
      expect(buildCachedChatItems(props).map((item) => item.kind)).toEqual(kinds);
    } finally {
      resetChatThreadState();
    }
  }
});

describe("incremental history build equivalence", () => {
  it("places saved messages once across tool updates but recomposes a replacement", () => {
    const display = vi.spyOn(threadFacts, "displayChatHistory");
    const props = createProps({ messages: [message("saved", "user", 1, "Prompt")] });
    buildCachedChatItems(props);
    expect(display).toHaveBeenCalledOnce();

    const result = message("tool", "toolResult", 2, "Done", { toolCallId: "t", toolName: "exec" });
    const updated = { ...props, toolMessages: [result] };
    const items = buildCachedChatItems(updated);
    expect(display).toHaveBeenCalledOnce();
    display.mockRestore();
    expect(items).toEqual(buildChatItems(updated));

    const corrected = { ...updated, messages: [message("saved", "assistant", 1, "HEARTBEAT_OK")] };
    expect(buildCachedChatItems(corrected)).toEqual(buildChatItems(corrected));
  });

  it.each([
    { searchOpen: false, showToolCalls: true },
    { searchOpen: false, showToolCalls: false },
    { searchOpen: true, showToolCalls: true },
    { searchOpen: true, showToolCalls: false },
  ])("preserves cold output with search=$searchOpen tools=$showToolCalls", (options) => {
    const { props: base, older } = fixture();
    const withQuery = (data: BuildChatItemsProps) => ({
      ...data,
      ...options,
      searchQuery: compileTranscriptSearch("needle"),
    });
    const withOlder = { ...base, messages: [...older, ...base.messages] };
    const props = withQuery(base);
    const prepended = withQuery(withOlder);
    const coldInitial = buildChatItems(withQuery(structuredClone(base)));
    const coldPrepended = buildChatItems(withQuery(structuredClone(withOlder)));
    freezeNormalizedMessages(prepended);
    const initial = buildChatItems(props);
    freezeProjectedMessages(initial);
    expect(buildChatItems(props)).toEqual(coldInitial);
    expect(initial).toEqual(coldInitial);

    const warmPrepended = buildChatItems(prepended);
    freezeProjectedMessages(warmPrepended);
    expect(warmPrepended).toEqual(coldPrepended);
    expect(buildChatItems(prepended)).toEqual(coldPrepended);

    const groups = warmPrepended.filter((item) => item.kind === "group");
    const entries = groups.flatMap((group) => group.messages);
    expect(
      entries.filter((entry) =>
        normalizeMessage(entry.message).content.some(
          (block) => block.type === "text" && block.text === "Needle repeated update",
        ),
      ),
    ).toHaveLength(2);
    expect(
      entries.some((entry) =>
        normalizeMessage(entry.message).content.some((block) => block.type === "canvas"),
      ),
    ).toBe(true);
    expect(
      warmPrepended.some((item) => item.kind === "group" && item.compaction?.compactionId),
    ).toBe(true);
    expect(warmPrepended.some((item) => item.kind === "stream" && item.isStreaming)).toBe(true);
    expect(warmPrepended.some((item) => item.kind === "reading-indicator")).toBe(true);
    expect(
      entries.some((entry) =>
        normalizeMessage(entry.message).content.some(
          (block) => block.type === "text" && block.text === "Needle queued follow-up",
        ),
      ),
    ).toBe(true);
    expect(JSON.stringify(warmPrepended).includes("Unrelated answer")).toBe(!options.searchOpen);
    if (options.showToolCalls && !options.searchOpen) {
      expect(entries.flatMap((entry) => extractToolCardsCached(entry.message))).toContainEqual(
        expect.objectContaining({ callId: "seam-call", outputText: "Needle seam output" }),
      );
    }
  });
});

it("recomputes shared reply attribution without annotating retained grouping segments", () => {
  resetChatThreadState();
  try {
    const alice = message("alice", "user", 10, "Alice request", {
      __openclaw: { id: "alice", seq: 10, senderId: "alice", senderName: "Alice" },
    });
    const props = createProps({
      paneId: "prepend-people",
      sessionKey: "prepend-people",
      messages: [alice, message("answer", "assistant", 11, "Alice answer")],
    });
    const answer = (items: ReturnType<typeof buildCachedChatItems>) =>
      items.findLast((item) => item.kind === "group" && item.role === "assistant");
    const initial = answer(buildCachedChatItems(props));
    expect(initial?.kind === "group" && initial.replyShared).toBeUndefined();
    const shared = answer(
      buildCachedChatItems({
        ...props,
        messages: [
          message("bob", "user", 1, "Bob request", {
            __openclaw: { id: "bob", seq: 1, senderId: "bob", senderName: "Bob" },
          }),
          message("bob-answer", "assistant", 2, "Bob answer"),
          ...props.messages,
        ],
      }),
    );
    expect(shared?.kind === "group" && shared.replyShared).toBe(true);
    expect(shared?.kind === "group" && shared.replyToMessage?.message).toBe(alice);
    expect(initial?.kind === "group" && initial.replyShared).toBeUndefined();
    const reset = answer(buildCachedChatItems(props));
    expect(reset?.kind === "group" && reset.replyShared).toBeUndefined();
    expect(reset?.kind === "group" && reset.replyToMessage).toBeUndefined();
    expect(shared?.kind === "group" && shared.replyShared).toBe(true);
  } finally {
    resetChatThreadState();
  }
});

it("retires superseded grouping snapshots when prepends extend a forwarded segment", () => {
  const preparation = vi.spyOn(duplicatePreparation, "prepareMessagesForGrouping");
  try {
    const messages = Array.from({ length: 24 }, (_, index) =>
      message(`retained-${index}`, "assistant", index + 1, `Forwarded update ${index}`, {
        provenance: { kind: "inter_session", sourceTool: "sessions_send" },
      }),
    );
    const build = (count: number) =>
      buildChatItems(
        createProps({
          paneId: "forwarded-retention",
          sessionKey: "forwarded-retention",
          messages: messages.slice(-count),
        }),
      );
    for (const count of [6, 12, 18, 24]) {
      expect(build(count).filter((item) => item.kind === "group")).toHaveLength(count);
    }
    preparation.mockClear();
    build(6);
    expect(preparation.mock.calls.reduce((count, [source]) => count + source.length, 0)).toBe(6);
    preparation.mockClear();
    build(24);
    expect(preparation.mock.calls.reduce((count, [source]) => count + source.length, 0)).toBe(24);
  } finally {
    preparation.mockRestore();
  }
});

it("keeps one owned canvas while its answer shortcode streams", () => {
  resetChatThreadState();
  const runId = "widget-run";
  const props = createProps({
    runId,
    streamStartedAt: 3,
    stream: "Ready",
    messages: [
      message("request", "user", 1, "Show a widget"),
      message(
        "widget",
        "assistant",
        2,
        [
          { type: "toolCall", id: "yield", name: "sessions_yield", arguments: {} },
          {
            type: "canvas",
            preview: {
              kind: "canvas",
              surface: "assistant_message",
              render: "url",
              viewId: "cv_owned",
              url: "/__openclaw__/canvas/documents/cv_owned/index.html",
            },
          },
        ],
        { __openclaw: { id: "widget", seq: 2, runId } },
      ),
    ],
  });
  buildCachedChatItems(props);
  for (const stream of [
    'Ready [embed ref="cv_owned" /]',
    'Ready [embed ref="cv_owned" /] and [embed ref="cv_other" /].',
  ]) {
    const cached = buildCachedChatItems({ ...props, stream });
    const cold = buildChatItems({ ...props, stream });
    for (const items of [cached, cold]) {
      const text = items
        .filter((item) => item.kind === "stream")
        .map((item) => item.text)
        .join("");
      expect(text).not.toContain('ref="cv_owned"');
      expect(text).toContain("Ready");
      expect(text.includes('ref="cv_other"')).toBe(stream.includes('ref="cv_other"'));
      expect(
        items
          .flatMap((item) => (item.kind === "group" ? item.messages : []))
          .flatMap((item) => normalizeMessage(item.message).content)
          .filter((block) => block.type === "canvas"),
      ).toHaveLength(1);
    }
  }
  const segment = buildChatItems({
    ...props,
    stream: null,
    streamSegments: [{ text: 'Ready [embed ref="cv_owned" /]', runId, ts: 3 }],
  });
  expect(segment.filter((item) => item.kind === "stream").map((item) => item.text)).toEqual([
    "Ready ",
  ]);
  const otherRun = buildCachedChatItems({
    ...props,
    runId: "other-run",
    stream: '[embed ref="cv_owned" /]',
  });
  expect(
    otherRun.some((item) => item.kind === "stream" && item.text.includes('ref="cv_owned"')),
  ).toBe(true);
  resetChatThreadState();
});

describe("older-page prepend reuse", () => {
  const fresh = () => ({ toolMessages: [], streamSegments: [] });
  const shared = fresh();
  const build = (paneId: string, messages: unknown[], options: object, live = shared) =>
    buildCachedChatItems(
      createProps({ paneId, sessionKey: paneId, messages, ...live, ...options }),
    );
  const seamBuilds = (run: () => unknown) => {
    const builds = vi.spyOn(chatThreadBuild, "buildChatItems");
    try {
      run();
      return builds.mock.calls.map(([props]) => props.messages.length);
    } finally {
      builds.mockRestore();
    }
  };

  it("resolves an older installer declaration against a saved slot beyond the rebuilt seam", () => {
    resetChatThreadState();
    const receipt = (id: string, ts: number, block: object) =>
      message(id, "assistant", ts, [block], { provider: "openclaw", model: "gateway-injected" });
    const planId = "template:planner";
    const slot = { slotId: "weekly", name: "Weekly review" };
    const declaration = receipt("plan", 1, {
      type: "automation_creation_plan",
      planId,
      slots: [slot],
    });
    const saved = receipt("saved", 100, {
      type: "automation_creation_result",
      planId,
      slotId: slot.slotId,
      status: "created",
      jobId: "persisted",
    });
    const retained = [
      ...Array.from({ length: 12 }, (_, i) => [
        message("prompt-" + i, "user", 2 * i + 2, "Question " + i),
        message("reply-" + i, "assistant", 2 * i + 3, "Reply " + i),
      ]).flat(),
      saved,
    ];
    const all = [declaration, ...retained];
    build("automation-prepend", retained, {});
    const actual = build("automation-prepend", all, {});
    expect(actual).toEqual(build("automation-full", all, {}, fresh()));
    const rows = actual
      .flatMap((item) => (item.kind === "group" ? item.messages : []))
      .flatMap((entry) => normalizeMessage(entry.message).content)
      .flatMap((block) => (block.type === "automation_creation_card" ? block.plan.rows : []));
    expect(rows).toEqual([{ ...slot, jobId: "persisted" }]);
    resetChatThreadState();
  });

  it("moves the fallback notice to its first occurrence even beyond the rebuilt seam", () => {
    const transition = (id: string, seq: number) =>
      message(id, "assistant", seq, "", {
        openclawDeliveryMirror: {
          kind: "model-fallback",
          runId: id,
          fromModel: "demo/large",
          toModel: "demo/mini",
        },
      });
    const recent = [
      ...Array.from({ length: 8 }, (_, i) => [
        message("u-" + i, "user", 2 + 2 * i, "Check " + i),
        message("a-" + i, "assistant", 3 + 2 * i, "Done " + i),
      ]).flat(),
      transition("repeat", 20),
    ];
    const keys = (session: string, messages: unknown[]) =>
      build(session, messages, {})
        .filter((item) => item.kind === "divider")
        .map((item) => item.key);
    expect(keys("paged", recent)).toEqual([expect.stringContaining("repeat")]);
    expect(keys("paged", [transition("first", 1), ...recent])).toEqual([
      expect.stringContaining("first"),
    ]);
    expect(keys("independent", structuredClone(recent))).toEqual([
      expect.stringContaining("repeat"),
    ]);
  });

  it("links a retained answer when the matching question loads on an older page", () => {
    const ask = message("ask", "user", 1, "Ready?", {
      __openclaw: { id: "ask", senderId: "alice", idempotencyKey: "build:user" },
    });
    const recent = [
      ...Array.from({ length: 6 }, (_, i) =>
        message(`p${i}`, "user", i + 2, `Question ${i}`, {
          __openclaw: { id: `p${i}`, senderId: i % 2 ? "bob" : "carol" },
        }),
      ),
      message("answer", "assistant", 8, "Ready", { runId: "build" }),
    ];
    build("late-answer", recent, {});
    const last = build("late-answer", [ask, ...recent], {}).at(-1);
    expect(last?.kind === "group" && last.replyToMessage?.message).toBe(ask);
  });

  const step = (ts: number, model: string, from?: string, omitted?: number) => {
    const id = `step-${ts}`;
    return message(id, "assistant", ts, id, {
      provider: "fixture",
      model,
      stopReason: "toolUse",
      __openclaw: {
        id,
        runId: "active",
        contextHandoff: from && { previousModel: `fixture/${from}`, omitted },
      },
    });
  };
  const switchesAfterPrepend = (messages: unknown[], options: object = {}) => {
    resetChatThreadState();
    build("switches", messages.slice(-2), options);
    const items = build("switches", messages, options);
    expect(items).toEqual(build("switches-cold", messages, options, fresh()));
    return items.flatMap((item) =>
      item.kind === "notice" || item.kind === "divider" ? [[item.label, item.description]] : [],
    );
  };

  const returnMirror = () =>
    message("return", "assistant", 7, "Fallback", {
      provider: "openclaw",
      openclawDeliveryMirror: {
        kind: "model-fallback",
        runId: "active",
        fromModel: "fixture/c",
        toModel: "fixture/a",
        reason: "timeout",
      },
    });

  it.each([false, true])("keeps the opening switch without a receipt (mirror=%s)", (mirror) => {
    const messages = [
      message("prior", "user", 1, "Prior"),
      message("x", "assistant", 2, "X", { provider: "fixture", model: "x" }),
      message("active", "user", 3, "Ask", { runId: "active" }),
      step(4, "a"),
      step(5, "c", "a", 10),
      { ...step(6, "a", "c", 11), stopReason: "stop" },
    ];
    if (mirror) {
      messages.push(returnMirror());
    }
    expect(switchesAfterPrepend(messages)).toEqual([
      ["Model changed from fixture/x to fixture/a.", undefined],
      ["Model changed from fixture/a to fixture/c.", undefined],
      ["Context handoff fixture/c → fixture/a", mirror ? "Reason: timeout" : undefined],
    ]);
  });

  it.each([
    { opening: false, middle: true },
    { opening: true, middle: true },
    { opening: false, middle: false },
  ])("keeps the opening C → A when A returns with full history %j", ({ opening, middle }) => {
    const messages = [
      message("prior", "user", 1, "Prior"),
      message("c", "assistant", 2, "C", { provider: "fixture", model: "c" }),
      message("active", "user", 3, "Ask", { runId: "active" }),
      opening ? step(4, "a", "c", 8) : step(4, "a"),
      middle ? step(5, "c", "a", 10) : step(5, "c"),
      { ...step(6, "a"), stopReason: "stop" },
      returnMirror(),
    ];
    expect(switchesAfterPrepend(messages)).toEqual([
      ["Model changed from fixture/c to fixture/a.", undefined],
      ...(middle ? [["Context handoff fixture/a → fixture/c", undefined]] : []),
      ["Model fallback: fixture/c → fixture/a", "Reason: timeout"],
    ]);
  });

  it.each([
    { first: 7, sentAt: 2, omitted: 7, reason: undefined },
    { first: 7, sentAt: 5, omitted: 7, reason: undefined },
    { first: 7, sentAt: 5, omitted: 11, reason: "Reason: rate limit" },
    { first: 11, sentAt: 2, omitted: 11, reason: undefined },
    { first: 11, sentAt: 5, omitted: 11, reason: "Reason: rate limit" },
  ])("matches A → C to its live occurrence %j", ({ first, sentAt, omitted, reason }) => {
    const messages = [
      message("active", "user", 1, "Ask", { runId: "active" }),
      step(2, "c", "a", first),
      step(4, "a", "c", 9),
      { ...step(6, "c", "a", 11), stopReason: "stop" },
    ];
    const liveContextHandoff = {
      runId: "active",
      route: "fixture/c",
      previousModel: "fixture/a",
      reason: "rate_limit",
      sentAt,
      omitted,
    };
    expect(switchesAfterPrepend(messages, { liveContextHandoff })).toEqual([
      ["Model changed from fixture/a to fixture/c.", undefined],
      ["Model changed from fixture/c to fixture/a.", undefined],
      ["Context handoff fixture/a → fixture/c", reason],
    ]);
  });

  it("keeps a model change whose confirming reply sits beyond the rebuilt seam", () => {
    resetChatThreadState();
    const prompt = (id: string, ts: number, runId: string) =>
      message(id, "user", ts, id, { __openclaw: { id, runId } });
    const reply = (id: string, ts: number, runId: string, model: string) =>
      message(id, "assistant", ts, id, {
        provider: "fixture",
        model,
        stopReason: "stop",
        __openclaw: { id, runId },
      });
    const askA = prompt("ask-a", 1, "run-a");
    const retained = [
      reply("ans-a", 2, "run-a", "a"),
      prompt("x", 3, "run-x"),
      prompt("q1", 4, "run-q1"),
      prompt("q2", 5, "run-q2"),
      prompt("q3", 6, "run-q3"),
      reply("ans-x", 7, "run-x", "b"),
      reply("ans-q1", 8, "run-q1", "b"),
      reply("ans-q2", 9, "run-q2", "b"),
      reply("ans-q3", 10, "run-q3", "b"),
    ];
    const all = [askA, ...retained];
    build("model-cross-seam", retained, {});
    const actual = build("model-cross-seam", all, {});
    const cold = build("model-cross-seam-full", all, {}, fresh());
    expect(actual).toEqual(cold);
    expect(actual.filter((item) => item.kind === "notice" && item.modelChange)).toHaveLength(1);
    resetChatThreadState();
  });

  it("rebuilds when an older page binds a late reply run without its prompt", () => {
    resetChatThreadState();
    const prompt = (id: string, ts: number, runId: string) =>
      message(id, "user", ts, id, { __openclaw: { id, seq: ts, runId } });
    const reply = (id: string, ts: number, runId: string, model: string, extra: object = {}) =>
      message(id, "assistant", ts, id, {
        provider: "fixture",
        model,
        stopReason: "stop",
        __openclaw: { id, seq: ts, runId },
        ...extra,
      });
    const olderStep = reply("step-r", 1, "run-r", "a", { stopReason: "toolUse" });
    const retained = [
      reply("ans-0", 2, "run-0", "a"),
      ...Array.from({ length: 4 }, (_, i) => [
        prompt(`p-${i}`, 3 + 2 * i, `run-p-${i}`),
        reply(`a-${i}`, 4 + 2 * i, `run-p-${i}`, "a"),
      ]).flat(),
      message("u-q", "user", 11, "Queued", {
        __openclaw: { id: "u-q", seq: 11, idempotencyKey: "channel-user:v1:q" },
      }),
      reply("ans-r", 12, "run-r", "b"),
    ];
    const all = [olderStep, ...retained];
    const before = build("model-unowned-cross-seam", retained, {});
    expect(before.filter((item) => item.kind === "notice" && item.modelChange)).toHaveLength(1);
    const actual = build("model-unowned-cross-seam", all, {});
    const cold = build("model-unowned-cross-seam-full", all, {}, fresh());
    expect(actual).toEqual(cold);
    expect(actual.filter((item) => item.kind === "notice" && item.modelChange)).toHaveLength(0);
    resetChatThreadState();
  });

  it("rebuilds when an older page binds a live-only handoff run without duplicating it", () => {
    resetChatThreadState();
    const prompt = (id: string, ts: number, runId: string) =>
      message(id, "user", ts, id, { __openclaw: { id, seq: ts, runId } });
    const reply = (id: string, ts: number, runId: string, model: string, extra: object = {}) =>
      message(id, "assistant", ts, id, {
        provider: "fixture",
        model,
        stopReason: "stop",
        __openclaw: { id, seq: ts, runId },
        ...extra,
      });
    const liveContextHandoff = {
      runId: "run-r",
      route: "fixture/b",
      previousModel: "fixture/a",
      omitted: 9,
      sentAt: 12,
    };
    const retained = [
      reply("ans-0", 2, "run-0", "a"),
      ...Array.from({ length: 4 }, (_, i) => [
        prompt(`p-${i}`, 3 + 2 * i, `run-p-${i}`),
        reply(`a-${i}`, 4 + 2 * i, `run-p-${i}`, "a"),
      ]).flat(),
      message("u-q", "user", 11, "Queued", {
        __openclaw: { id: "u-q", seq: 11, idempotencyKey: "channel-user:v1:q" },
      }),
    ];
    const handoffNotices = (items: ReturnType<typeof build>) =>
      items.filter((item) => item.kind === "notice" && item.modelChange);

    const olderStep = reply("step-r", 1, "run-r", "b", { stopReason: "toolUse" });
    const withOlderStep = [olderStep, ...retained];
    build("live-handoff-prepend", retained, { liveContextHandoff });
    const actualLive = build("live-handoff-prepend", withOlderStep, { liveContextHandoff });
    const coldLive = build("live-handoff-cold", withOlderStep, { liveContextHandoff }, fresh());
    expect(actualLive).toEqual(coldLive);
    expect(handoffNotices(actualLive).map((item) => item.key)).toEqual([
      "notice:context-handoff:run-r",
    ]);

    resetChatThreadState();
    const olderSavedHandoff = reply("step-r-saved", 1, "run-r", "b", {
      stopReason: "toolUse",
      __openclaw: {
        id: "step-r-saved",
        seq: 1,
        runId: "run-r",
        contextHandoff: { previousModel: "fixture/a", omitted: 9 },
      },
    });
    const withSavedOlder = [olderSavedHandoff, ...retained];
    build("live-handoff-saved", retained, { liveContextHandoff });
    const actualSaved = build("live-handoff-saved", withSavedOlder, { liveContextHandoff });
    const coldSaved = build(
      "live-handoff-saved-cold",
      withSavedOlder,
      { liveContextHandoff },
      fresh(),
    );
    expect(actualSaved).toEqual(coldSaved);
    expect(handoffNotices(actualSaved)).toHaveLength(1);
    expect(handoffNotices(actualSaved)[0]?.key).not.toBe("notice:context-handoff:run-r");

    resetChatThreadState();
    const unrelatedOlder = reply("step-old", 1, "run-old", "a", { stopReason: "toolUse" });
    const withUnrelated = [unrelatedOlder, ...retained];
    build("live-handoff-unrelated", retained, { liveContextHandoff });
    let actualUnrelated: ReturnType<typeof build> = [];
    const sizes = seamBuilds(() => {
      actualUnrelated = build("live-handoff-unrelated", withUnrelated, { liveContextHandoff });
    });
    const coldUnrelated = build(
      "live-handoff-unrelated-cold",
      withUnrelated,
      { liveContextHandoff },
      fresh(),
    );
    expect(sizes.every((size) => size < withUnrelated.length)).toBe(true);
    expect(actualUnrelated).toEqual(coldUnrelated);
    expect(handoffNotices(actualUnrelated).map((item) => item.key)).toEqual([
      "notice:context-handoff:run-r",
    ]);
    resetChatThreadState();
  });

  it("builds only an older page and its seam turns", () => {
    resetChatThreadState();
    const corpus = createPrependCorpus(3_000);
    build("older-page", corpus.slice(1_000), {});
    const sizes = seamBuilds(() => {
      const items = build("older-page", corpus, {});
      const first = items[0];
      if (!first) {
        throw new Error("Expected a prepended history row");
      }
      const read = vi.fn(Reflect.get);
      items[0] = new Proxy<typeof first>(first, { get: read });
      expect(findLiveStreamIndex(items)).toBe(-1);
      expect(read).not.toHaveBeenCalled();
    });
    expect(sizes.reduce((total, size) => total + size, 0)).toBeLessThan(1_100);
    resetChatThreadState();
  });

  it.each([
    [{}, {}, 120],
    [{ showToolCalls: false }, { seed: 3 }, 120],
    [{ archiveNotice: { kind: "notice", key: "archive", text: "", timestamp: 1e13 } }, {}, 120],
    [
      { searchOpen: true, searchQuery: compileTranscriptSearch("needle") },
      { edges: true, seed: 5 },
      10,
    ],
    [{ replyLocalPerson: "local" }, { solo: true, edges: true }, 120],
    [{ replyLocalPerson: "local" }, { solo: true, collision: "person" }, 10],
    ...(["id", "prompt", "reply", "canvas", "model", "divider"] as const).map(
      (collision) => [{}, { edges: true, collision, seed: 3 }, 30] as const,
    ),
  ] as const)("matches the full rebuild at every page seam: %o %o", (options, shape, minimum) => {
    const corpus = createPrependCorpus(150, shape);
    let reused = 0;
    for (let split = 1; split < corpus.length; split++) {
      resetChatThreadState();
      build("reuse", corpus.slice(split), options);
      let items: unknown;
      const sizes = seamBuilds(() => (items = build("reuse", corpus, options)));
      reused += sizes.every((size) => size < corpus.length) ? 1 : 0;
      build("full", corpus.slice(split), options);
      expect(items).toEqual(build("full", corpus, options, fresh()));
    }
    expect(reused).toBeGreaterThanOrEqual(minimum);
    resetChatThreadState();
  });

  it.each([{}, { edges: true, collision: "canvas" }, { completion: true }] as const)(
    "keeps matching across successive older pages: %o",
    (shape) => {
      resetChatThreadState();
      const corpus = createPrependCorpus(400, shape);
      if ("completion" in shape) {
        for (const index of [10, corpus.length - 3]) {
          const source = corpus[index] as Record<string, unknown>;
          corpus.splice(index, 0, {
            role: "assistant",
            phase: "commentary",
            timestamp: source.timestamp,
            content: [{ type: "subagent_completion" }],
            __openclaw: { id: `finished-${index}` },
            subagentCompletions: [
              {
                runId: "same-child-run",
                sessionKey: "agent:main:subagent:worker",
                label: "Worker01",
              },
            ],
          });
        }
      }
      let reused = 0;
      for (let loaded = 30; loaded <= corpus.length; loaded += 37) {
        const messages = corpus.slice(-loaded);
        let items: unknown;
        const sizes = seamBuilds(() => (items = build("reuse", messages, {})));
        reused += sizes.every((size) => size < messages.length) ? 1 : 0;
        expect(items).toEqual(build("full", messages, {}, fresh()));
      }
      expect(reused).toBeGreaterThan(3);
      resetChatThreadState();
    },
  );
});
