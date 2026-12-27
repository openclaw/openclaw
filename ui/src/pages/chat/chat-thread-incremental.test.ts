// @vitest-environment node

import { beforeAll, describe, expect, it, vi } from "vitest";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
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
import { publishedToolMessage } from "./tool-stream.test-helpers.ts";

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
  it.each([20, 400])("does not revisit %i settled messages when a live tool finishes", (count) => {
    const visited = new Set<number>();
    const settled = Array.from({ length: count }, (_, index) => {
      const role = index % 2 === 0 ? "user" : "assistant";
      return {
        ...message(`saved-${index}`, role, index + 1, `Message ${index}`),
        get role() {
          visited.add(index);
          return role;
        },
      };
    });
    const runId = `active-${count}`;
    const tool = { runId, toolCallId: "check", startedAt: 503, receivedAt: 503 };
    const props = createProps({
      paneId: runId,
      sessionKey: runId,
      runId,
      runActive: true,
      runWorking: true,
      messages: [...settled, message("prompt", "user", 501, "Check this", { runId })],
      toolMessages: [publishedToolMessage(tool)],
      streamStartedAt: 502,
      stream: "Checking",
    });
    const initial = buildCachedChatItems(props);
    const growing = { ...props, stream: "Checking again" };
    visited.clear();
    expect(buildCachedChatItems(growing)).toBe(initial);
    expect(visited.size).toBe(0);
    const result = publishedToolMessage({
      ...tool,
      output: "done",
      details: { status: "completed" },
      resultReceived: true,
      resultTimestamp: 504,
    });
    const finished = { ...growing, toolMessages: [result] };
    const updated = buildCachedChatItems(finished);
    expect(visited.size).toBe(0);
    expect(updated[0]).toBe(initial[0]);
    expect(updated).toEqual(buildChatItems(finished));
    const next = { ...finished, stream: "Check complete" };
    expect(buildCachedChatItems(next)).toBe(updated);
    expect(updated).toEqual(buildChatItems(next));
  });

  it("pairs a result with its saved call and preserves equal replies across turns", () => {
    const runId = "second";
    const text = "All done";
    const call = { runId, toolCallId: "read-1", name: "read", startedAt: 5, receivedAt: 5 };
    const props = createProps({
      runId,
      runActive: true,
      stream: text,
      streamStartedAt: 6,
      messages: [
        message("first-prompt", "user", 1, "First", { runId: "first" }),
        message("first-answer", "assistant", 2, text, { runId: "first" }),
        message("second-prompt", "user", 3, "Second", { runId }),
        message(
          "saved-call",
          "assistant",
          4,
          [{ type: "toolCall", id: call.toolCallId, name: call.name, arguments: {} }],
          { runId },
        ),
      ],
      toolMessages: [publishedToolMessage(call)],
    });
    const first = buildCachedChatItems(props);
    const result = publishedToolMessage({
      ...call,
      output: "Done",
      resultTimestamp: 7,
      resultReceived: true,
    });
    const updated = { ...props, toolMessages: [result] };
    const warm = buildCachedChatItems(updated);
    expect(warm[1]).toBe(first[1]);
    expect(warm).toEqual(buildChatItems(updated));
    const cards = warm.flatMap((item) =>
      item.kind === "group"
        ? item.messages.flatMap((entry) => extractToolCardsCached(entry.message))
        : [],
    );
    expect(cards).toMatchObject([{ callId: call.toolCallId, outputText: "Done" }]);
    const final = {
      ...updated,
      stream: null,
      runActive: false,
      messages: [...props.messages, message("second-answer", "assistant", 8, text, { runId })],
    };
    const saved = buildCachedChatItems(final);
    expect(saved).toEqual(buildChatItems(final));
    expect(saved.some((item) => item.kind === "stream")).toBe(false);
    expect(
      saved.flatMap((item) =>
        item.kind === "group"
          ? item.messages.filter((entry) => extractTextCached(entry.message) === text)
          : [],
      ),
    ).toHaveLength(2);
  });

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
