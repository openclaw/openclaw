import { createSessionProjection, reduceSessionProjection } from "@openclaw/gateway-client/browser";
import { expect, it, vi } from "vitest";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import { prepareChatHistoryAdmission } from "./chat-history-admission.ts";
import {
  CHAT_RESIDENT_WEIGHT_TARGET,
  messageWeight,
  ordinaryChatSendMessages,
} from "./chat-history-cost.ts";
import { prepareChatHistoryProjectionMessages } from "./chat-history-page-preparation.ts";
import {
  prepareChatHistoryPacket,
  prepareChatHistorySegment,
  selectChatHistoryResidency,
} from "./chat-history-window.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { admitChatHistoryPages } from "./chat-pane-history-packets.runtime.ts";
import {
  getChatSessionProjection,
  publishChatSessionProjection,
  publishChatSessionProjectionMessages,
  reduceChatSessionProjection,
} from "./history-merge.ts";

const cachedSend = (id: number, content = "cached send") => ({
  role: "user",
  content,
  __openclaw: { idempotencyKey: `${id}:user`, senderId: "owner" },
});

it("bounds cached send occurrences without inventing sources or retaining unrelated unkeyed rows", () => {
  const repeated = cachedSend(1);
  const messages = [
    ...Array.from({ length: 405 }, () => repeated),
    { role: "assistant", content: "unkeyed assistant" },
    { role: "user", content: "unkeyed user" },
  ];
  const projection = createSessionProjection({}, messages);
  const selected = selectChatHistoryResidency(
    messages,
    { hasMore: false },
    "tail",
    null,
    [],
    undefined,
    ordinaryChatSendMessages(projection.entries),
  );
  expect(selected.messages).toHaveLength(400);
  expect(selected.messages.every((message) => message === repeated)).toBe(true);
  expect(selected.pagination.segments?.flatMap((segment) => segment.sources)).toEqual([]);
  expect(selected.pagination).toMatchObject({ hasMore: false });
  expect(selected.withinBudget).toBe(true);
  expect(
    reduceSessionProjection(projection, {
      type: "residencyChanged",
      messages: selected.messages,
    }).messages,
  ).toHaveLength(400);
});

it("evicts oversized cached sends while retaining ordinary sends that fit spare bytes", () => {
  const small = cachedSend(1);
  const large = cachedSend(2, "x".repeat(CHAT_RESIDENT_WEIGHT_TARGET));
  const messages = [small, large];
  const projection = createSessionProjection({}, messages);
  const selected = selectChatHistoryResidency(
    messages,
    { hasMore: false },
    "tail",
    null,
    [],
    undefined,
    ordinaryChatSendMessages(projection.entries),
  );
  expect(selected.messages).toEqual([small]);
  expect(selected.withinBudget).toBe(true);
});

it("charges cached sends only after admitted native sources and the newest local outcome", () => {
  const cached = cachedSend(1);
  const native = Array.from({ length: 399 }, (_, index) => row(index + 1));
  const output = { role: "system", content: "latest local result" };
  const messages = [cached, ...native, output];
  const segment = prepareChatHistorySegment(native, { hasMore: false });
  const selected = selectChatHistoryResidency(
    messages,
    { hasMore: false, segments: [segment] },
    "tail",
    null,
    [output],
    undefined,
    [cached],
  );
  expect(selected.messages).toEqual([...native, output]);
  expect(selected.withinBudget).toBe(true);
  expect(selected.pagination.segments?.[0]).toBe(segment);
});

function row(seq: number) {
  return {
    role: "assistant",
    content: "history ".repeat(64),
    __openclaw: { id: `source-${seq}`, seq, runId: `run-${seq}` },
  };
}

function residentHistory(packetSize: number, content = "history", count = 400) {
  const host = makeChatHost();
  const messages = Array.from({ length: count }, (_, index) => ({ ...row(index + 1), content }));
  for (let start = 0; start < messages.length; start += packetSize) {
    const page = messages.slice(start, start + packetSize);
    const pagination = {
      hasMore: start > 0,
      ...(start > 0 ? { olderCursor: `before-${start + 1}` } : {}),
    };
    const newerCursor =
      start + packetSize < messages.length ? `after-${start + packetSize}` : undefined;
    expect(
      admitChatHistoryPages(
        host,
        [
          {
            ...pagination,
            messages: page,
            newerCursor,
            packet: prepareChatHistoryPacket(page, pagination, newerCursor),
          },
        ],
        start === 0 ? "around" : "newer",
      ),
    ).toBe("messages");
  }
  expect(host.chatMessages).toEqual(messages);
  return { host, messages };
}

it.each(["delta", "error"] as const)(
  "reserves resident capacity for a run-only Gateway %s body",
  (state) => {
    const { host, messages } = residentHistory(80);
    handleChatGatewayEvent(host, {
      state,
      sessionKey: host.sessionKey,
      runId: "run-only",
      seq: 1,
      message: { role: "assistant", content: "run-only body" },
    });
    const projection = getChatSessionProjection(host);
    expect(projection.runs["run-only"]?.message).toMatchObject({ content: "run-only body" });
    expect(projection.messages).not.toContain(projection.runs["run-only"]?.message);
    expect(prepareChatHistoryProjectionMessages(host, projection.messages, []).pins).toContain(
      projection.runs["run-only"]?.message,
    );
    expect(host.chatMessages).toEqual(messages.slice(80));
    expect(host.chatHistoryPagination).toMatchObject({ hasMore: true, olderCursor: "before-81" });
  },
);

it("refits growing run-only bodies without republishing unchanged history", () => {
  const { host, messages } = residentHistory(50, "x".repeat(4_000), 350);
  const receive = (seq: number, message?: Record<string, unknown>) =>
    handleChatGatewayEvent(host, {
      state: "delta",
      sessionKey: host.sessionKey,
      runId: "growing",
      seq,
      ...(message ? { message } : {}),
    });
  receive(1, { role: "assistant", content: "initial" });
  const stableMessages = host.chatMessages;
  const stablePagination = host.chatHistoryPagination;
  const initialRun = getChatSessionProjection(host).runs.growing;
  receive(2);
  expect(getChatSessionProjection(host).runs.growing).not.toBe(initialRun);
  expect(host.chatMessages).toBe(stableMessages);
  expect(host.chatHistoryPagination).toBe(stablePagination);

  const changed = { role: "assistant", content: "still within resident capacity" };
  receive(3, changed);
  expect(getChatSessionProjection(host).runs.growing?.message).toBe(changed);
  expect(host.chatMessages).toBe(stableMessages);
  expect(host.chatHistoryPagination).toBe(stablePagination);

  const grown = { role: "assistant", content: "y".repeat(1_800_000) };
  receive(4, grown);
  expect(host.chatMessages).toEqual(messages.slice(50));
  expect(host.chatHistoryPagination).not.toBe(stablePagination);
  expect(getChatSessionProjection(host).runs.growing?.message).toBe(grown);
  expect(host.chatMessages).not.toContain(grown);
  expect(
    1 + [...host.chatMessages, grown].reduce<number>((sum, item) => sum + messageWeight(item), 0),
  ).toBeLessThanOrEqual(CHAT_RESIDENT_WEIGHT_TARGET);
  reduceChatSessionProjection(host, { type: "messagePersisted", message: grown });
  expect(host.chatMessages).toEqual([...messages.slice(50), grown]);
});

it("releases completed run-only bodies when the explicit pin changes or clears", () => {
  const { host } = residentHistory(80);
  const first = { role: "assistant", content: "first completed body" };
  Object.assign(host, { lastLocalTerminalReconcile: { runId: "first" } });
  reduceChatSessionProjection(host, {
    type: "runTerminal",
    runId: "first",
    status: "completed",
    message: first,
  });
  expect(getChatSessionProjection(host).runs.first?.message).toBe(first);
  const messages = host.chatMessages;
  expect(messages).toHaveLength(320);
  Object.assign(host, { lastLocalTerminalReconcile: { runId: "second" } });
  publishChatSessionProjection(host, getChatSessionProjection(host));
  expect(getChatSessionProjection(host).runs.first?.message).toBeUndefined();
  expect(host.chatMessages).toBe(messages);

  const second = { role: "assistant", content: "second completed body" };
  reduceChatSessionProjection(host, {
    type: "runTerminal",
    runId: "second",
    status: "completed",
    message: second,
  });
  expect(getChatSessionProjection(host).runs.second?.message).toBe(second);
  Object.assign(host, { lastLocalTerminalReconcile: null });
  publishChatSessionProjection(host, getChatSessionProjection(host));
  expect(getChatSessionProjection(host).runs.second?.message).toBeUndefined();
  expect(host.chatMessages).toBe(messages);
});

it.each(["completed", "aborted"] as const)(
  "retires run-only streaming custody on %s without changing displayed messages",
  (status) => {
    const { host } = residentHistory(80);
    const message = { role: "assistant", content: "live body" };
    reduceChatSessionProjection(host, { type: "runDelta", runId: "live", message });
    expect(getChatSessionProjection(host).runs.live?.message).toBe(message);
    const messages = host.chatMessages;
    reduceChatSessionProjection(host, { type: "runTerminal", runId: "live", status });
    expect(getChatSessionProjection(host).runs.live).toMatchObject({ status });
    expect(getChatSessionProjection(host).runs.live?.message).toBeUndefined();
    expect(host.chatMessages).toBe(messages);
  },
);

it.each(["sendPending", "runDelta"] as const)(
  "reserves ordinary lifecycle cost when %s publishes into a full resident window",
  (type) => {
    const { host, messages } = residentHistory(80);
    const message = {
      role: type === "sendPending" ? "user" : "assistant",
      content: "pending",
      __openclaw: { runId: "pending" },
    };
    reduceChatSessionProjection(host, { type, runId: "pending", message });
    if (type === "runDelta") {
      reduceChatSessionProjection(host, { type: "messagePersisted", message });
    }
    // Opaque packets remain indivisible; the oldest packet must be reloadable.
    expect(host.chatMessages).toHaveLength(321);
    expect(host.chatMessages).toEqual([...messages.slice(80), message]);
    expect(host.chatHistoryPagination).toMatchObject({ hasMore: true, olderCursor: "before-81" });
  },
);

it("refits resident bytes when a provisional stream grows after its initial publication", () => {
  const { host, messages } = residentHistory(50, "x".repeat(4_000), 350);
  const initial = { role: "assistant", content: "streaming", __openclaw: { runId: "stream" } };
  reduceChatSessionProjection(host, { type: "runDelta", runId: "stream", message: initial });
  publishChatSessionProjectionMessages(host, [...messages, initial]);
  expect(host.chatMessages).toHaveLength(351);
  expect(host.chatMessages).toEqual([...messages, initial]);
  const grown = { ...initial, content: "y".repeat(1_800_000) };
  reduceChatSessionProjection(host, { type: "runDelta", runId: "stream", message: grown });
  publishChatSessionProjectionMessages(host, [...messages, grown]);
  expect(host.chatMessages).toHaveLength(301);
  expect(host.chatMessages).toEqual([...messages.slice(50), grown]);
  expect(
    1 + host.chatMessages.reduce<number>((sum, message) => sum + messageWeight(message), 0),
  ).toBeLessThanOrEqual(CHAT_RESIDENT_WEIGHT_TARGET);
  expect(host.chatHistoryPagination).toMatchObject({ hasMore: true, olderCursor: "before-51" });
});

it("keeps an indivisible lifecycle exception without lending its capacity to another pin", () => {
  const { host, messages } = residentHistory(80);
  const intrinsic = {
    role: "assistant",
    content: "x".repeat(CHAT_RESIDENT_WEIGHT_TARGET),
    __openclaw: { runId: "intrinsic" },
  };
  reduceChatSessionProjection(host, { type: "runDelta", runId: "intrinsic", message: intrinsic });
  reduceChatSessionProjection(host, { type: "messagePersisted", message: intrinsic });
  expect(host.chatMessages).toHaveLength(401);
  expect(host.chatMessages.at(-1) === intrinsic).toBe(true);
  const pending = { role: "user", content: "ordinary pending", __openclaw: { runId: "pending" } };
  reduceChatSessionProjection(host, { type: "sendPending", runId: "pending", message: pending });
  expect(host.chatMessages).toHaveLength(322);
  expect(host.chatMessages.slice(0, -2)).toEqual(messages.slice(80));
  expect(host.chatMessages.at(-2) === intrinsic).toBe(true);
  expect(host.chatMessages.at(-1) === pending).toBe(true);
});

it.each([false, true])(
  "releases the final native source under pin pressure (local=%s)",
  (local) => {
    const { host } = residentHistory(1, "n".repeat(200 * 1024), 1);
    const output = { role: "system", content: "local result" };
    if (local) {
      reduceChatSessionProjection(host, { type: "localOutput", message: output });
    }
    const pending = {
      role: "user",
      content: "p".repeat(3_000_000),
      __openclaw: { runId: "pending" },
    };
    reduceChatSessionProjection(host, { type: "sendPending", runId: "pending", message: pending });
    expect(host.chatMessages).toHaveLength(local ? 2 : 1);
    expect(host.chatMessages.at(-1) === pending).toBe(true);
    expect(host.chatHistoryPagination).toMatchObject({
      recoveryMessageId: "source-1",
      hasMore: true,
      hasNewer: true,
      segments: [{ sources: [], hasOlder: true, hasNewer: true }],
    });
    expect(
      1 + host.chatMessages.reduce<number>((sum, message) => sum + messageWeight(message), 0),
    ).toBeLessThanOrEqual(CHAT_RESIDENT_WEIGHT_TARGET);
    reduceChatSessionProjection(host, { type: "sessionReset" });
    expect(host.chatHistoryPagination.recoveryMessageId).toBeUndefined();
  },
);

it.each(["older", "newer"] as const)(
  "bounds selector work while trimming an 800-source %s merge with 20 lifecycle pins",
  (direction) => {
    const messages = Array.from({ length: 800 }, (_, index) => row(index + 1));
    const pinned = direction === "older" ? messages.slice(-20) : messages.slice(0, 20);
    let projection = createSessionProjection({}, pinned);
    for (const message of pinned) {
      projection = reduceSessionProjection(projection, {
        type: "runDelta",
        runId: message["__openclaw"].runId,
        message,
      });
    }
    const pins = reduceSessionProjection(projection, {
      type: "residencyChanged",
      messages: [],
    }).messages;
    expect(pins).toEqual(pinned);
    let metadataReads = 0;
    for (const message of pinned) {
      const metadata = message["__openclaw"];
      Object.defineProperty(message, "__openclaw", {
        enumerable: true,
        configurable: true,
        get() {
          metadataReads++;
          return metadata;
        },
      });
    }
    const segment = prepareChatHistorySegment(
      messages,
      { hasMore: true, olderCursor: "opaque-before" },
      "opaque-after",
    );
    const sources = segment.sources;
    const copies = vi.spyOn(sources, "slice");
    metadataReads = 0; // Body weights and original packet facts are already prepared.
    try {
      const selected = selectChatHistoryResidency(
        messages,
        {
          hasMore: true,
          olderCursor: "opaque-before",
          hasNewer: true,
          newerCursor: "opaque-after",
          segments: [segment],
        },
        direction,
        direction === "older" ? "id:source-1" : "id:source-800",
        [],
        prepareChatHistoryAdmission(messages, [segment], [], pins),
      );
      const work = { metadataReads, sourceCopies: copies.mock.calls.length };
      const expected = direction === "older" ? messages.slice(0, 380) : messages.slice(-380);
      expect(selected.messages).toEqual(expected);
      expect(selected.withinBudget).toBe(true);
      expect(selected.pagination).toEqual({
        hasMore: true,
        ...(direction === "older" ? { olderCursor: "opaque-before" } : { needsBoundary: true }),
        hasNewer: true,
        ...(direction === "newer" ? { newerCursor: "opaque-after" } : { needsNewerBoundary: true }),
        segments: [
          {
            ...segment,
            sources: expected.map((message) => `id:source-${message["__openclaw"].seq}`),
            boundedPacket: undefined,
            ...(direction === "older" ? { newerCursor: undefined } : { olderCursor: undefined }),
          },
        ],
      });
      expect(segment.sources).toBe(sources);
      expect(sources).toHaveLength(800);
      // Work follows input occurrences, not the number of successive interior cuts.
      expect({
        metadataBounded: work.metadataReads <= pins.length * 32,
        copiesBounded: work.sourceCopies <= 1,
      }).toEqual({ metadataBounded: true, copiesBounded: true });
    } finally {
      copies.mockRestore();
    }
  },
);

it.each(["older", "newer"] as const)(
  "charges a shared source until its last %s coverage and then uncovers its pin",
  (direction) => {
    const messages = Array.from({ length: 800 }, (_, index) => row(index + 1));
    const split = direction === "older" ? 599 : 200;
    const left = prepareChatHistorySegment(
      messages.slice(0, split + 1),
      { hasMore: true, olderCursor: "opaque-before" },
      "left-after",
    );
    const right = prepareChatHistorySegment(
      messages.slice(split),
      { hasMore: true, olderCursor: "right-before" },
      "opaque-after",
    );
    const selected = selectChatHistoryResidency(
      messages,
      {
        hasMore: true,
        olderCursor: "opaque-before",
        hasNewer: true,
        newerCursor: "opaque-after",
        segments: [left, right],
      },
      direction,
      direction === "older" ? "id:source-1" : "id:source-800",
      [],
      prepareChatHistoryAdmission(messages, [left, right], [], [messages[split]]),
    );
    const expected = direction === "older" ? messages.slice(0, 399) : messages.slice(-399);
    expect(selected.messages).toEqual(expected);
    expect(selected.withinBudget).toBe(true);
    expect(selected.pagination.segments).toHaveLength(1);
    expect(selected.pagination).toMatchObject(
      direction === "older"
        ? { olderCursor: "opaque-before", needsNewerBoundary: true }
        : { newerCursor: "opaque-after", needsBoundary: true },
    );
    expect(left.sources.at(-1)).toBe(right.sources[0]);
    expect(left.sources).toHaveLength(split + 1);
    expect(right.sources).toHaveLength(800 - split);
  },
);

it("unions repeated pin occurrences with complete source fragments without deduplication", () => {
  const repeated = row(1);
  const fragments = [repeated, repeated, repeated, { ...row(1), content: "second fragment" }];
  const neighbors = Array.from({ length: 400 }, (_, index) => row(index + 2));
  const messages = [...fragments, ...neighbors];
  const segment = prepareChatHistorySegment(messages, { hasMore: false });
  const selected = selectChatHistoryResidency(
    messages,
    { hasMore: false, segments: [segment] },
    "older",
    "id:source-1",
    [],
    prepareChatHistoryAdmission(messages, [segment], [], [repeated, repeated, repeated, repeated]),
  );
  expect(selected.withinBudget).toBe(true);
  expect(selected.messages).toEqual([...fragments, ...neighbors.slice(0, 395)]);
  expect(selected.messages.filter((message) => message === repeated)).toHaveLength(3);
  expect(selected.pagination).toMatchObject({
    hasMore: false,
    hasNewer: true,
    needsNewerBoundary: true,
  });
});

it.each([false, true])(
  "keeps signed pin credit correct for an exempt source (retired=%s)",
  (retired) => {
    const repeated = row(1);
    const fragments = [
      repeated,
      repeated,
      ...Array.from({ length: 399 }, (_, index) => ({ ...row(1), content: `fragment-${index}` })),
    ];
    const neighbors = Array.from({ length: retired ? 404 : 399 }, (_, index) => row(index + 2));
    const local = { role: "system", content: "newest local outcome" };
    const messages = [...fragments, ...neighbors, ...(retired ? [] : [local])];
    const segment = prepareChatHistorySegment(messages, { hasMore: false });
    const selected = selectChatHistoryResidency(
      messages,
      { hasMore: false, intrinsicSource: "id:source-1", segments: [segment] },
      "newer",
      null,
      retired ? [] : [local],
      prepareChatHistoryAdmission(messages, [segment], [], [repeated, repeated]),
    );
    expect(selected.withinBudget).toBe(true);
    // Removing the exempt source loses its two-occurrence pin credit: 398, not400,
    // ordinary neighbors fit. While covered, negative credit cancels their base cost.
    expect(selected.messages).toEqual(retired ? neighbors.slice(6) : messages);
    if (retired) {
      expect(selected.pagination).not.toHaveProperty("intrinsicSource");
      expect(selected.pagination).toMatchObject({ needsBoundary: true });
    } else {
      expect(selected.pagination.segments?.[0]).toBe(segment);
      expect(selected.pagination.intrinsicSource).toBe("id:source-1");
    }
  },
);

it("preserves untouched segment and source-array identity with their opaque edges", () => {
  const messages = Array.from({ length: 100 }, (_, index) => row(index + 1));
  const left = prepareChatHistorySegment(
    messages.slice(0, 50),
    { hasMore: true, olderCursor: "opaque-before" },
    "left-after",
  );
  const right = prepareChatHistorySegment(
    messages.slice(49),
    { hasMore: true, olderCursor: "right-before" },
    "opaque-after",
  );
  const selected = selectChatHistoryResidency(
    messages,
    {
      hasMore: true,
      olderCursor: "opaque-before",
      hasNewer: true,
      newerCursor: "opaque-after",
      segments: [left, right],
    },
    "older",
    "id:source-50",
  );
  expect(selected.messages).toEqual(messages);
  expect(selected.withinBudget).toBe(true);
  expect(selected.pagination).toMatchObject({
    olderCursor: "opaque-before",
    newerCursor: "opaque-after",
  });
  expect(selected.pagination.segments?.[0]).toBe(left);
  expect(selected.pagination.segments?.[1]).toBe(right);
  expect(selected.pagination.segments?.[0]?.sources).toBe(left.sources);
  expect(selected.pagination.segments?.[1]?.sources).toBe(right.sources);
});
