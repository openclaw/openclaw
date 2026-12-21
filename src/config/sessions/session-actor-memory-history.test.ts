import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import type { SessionActorAuthority } from "./session-actor-contract.js";
import type {
  SessionActorMemoryHistoryQuery,
  SessionActorMemoryHistoryReads,
} from "./session-actor-memory-history-contract.js";
import {
  commitMemory,
  mutateMemory,
  readMemory,
} from "./session-actor-memory-publication.test-support.js";
import { createMemorySessionActorOwner } from "./session-actor-memory.js";
import { transcriptTurnCommand } from "./session-actor-transcript.test-support.js";
import type { InternalSessionEntry } from "./types.js";

const sessionKey = "agent:main:dashboard:incognito-history";
const sessionId = "window-one";
const storePath = ":memory:history";
const authority: SessionActorAuthority = { assertCurrent() {}, authorize() {} };
const owners: ReturnType<typeof createMemorySessionActorOwner>[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) {
    owner.close();
  }
});
const message = (
  id: string,
  parentId: string | null,
  role: string,
  content: string | unknown[],
  extra: Record<string, unknown> = {},
) => ({
  type: "message" as const,
  id,
  parentId,
  timestamp: "2026-10-11T00:00:00.000Z",
  message: { role, content, ...extra },
});
const compaction = (parentId: string, firstKeptEntryId: string) => ({
  type: "compaction",
  id: "compact",
  parentId,
  firstKeptEntryId,
  summary: "Earlier context",
  tokensBefore: 100,
  timestamp: "2026-10-11T00:00:00.000Z",
});
const toolResult = (id: string, parentId: string, text: string, extra = {}) =>
  message(id, parentId, "toolResult", [{ type: "text", text }], {
    toolCallId: "call",
    toolName: "lookup",
    isError: false,
    ...extra,
  });
const ids = (events: readonly unknown[]) =>
  events.flatMap((event) => (isRecord(event) && typeof event.id === "string" ? [event.id] : []));
const messageIds = (messages: readonly unknown[]) =>
  messages.flatMap((item) =>
    isRecord(item) && isRecord(item["__openclaw"]) ? [item["__openclaw"].id] : [],
  );
const bytes = (...events: unknown[]) =>
  Buffer.byteLength(events.map((event) => JSON.stringify(event)).join("\n"));

async function fixture(events: unknown[], entry: Partial<InternalSessionEntry> = {}) {
  const owner = createMemorySessionActorOwner({ agentId: "main", path: storePath });
  owners.push(owner);
  const acquire = () =>
    owner.acquire(
      { database: owner.identity, sessionKey },
      { assertCurrent() {}, assertReadable() {} },
    );
  const actor = await acquire();
  const storage = actor.storage;
  assert(storage, "Expected memory storage capability");
  const transcriptEvents = [
    { type: "session", id: sessionId, version: 3, cwd: "/synthetic" },
    ...events,
  ];
  const result = await mutateMemory(storage, "session.entry.create", {
    entry: { sessionId, updatedAt: 1, incognito: true, ...entry },
    transcriptEvents,
  });
  expect(result.kind).toBe("committed");
  type Name = keyof SessionActorMemoryHistoryReads extends `session.history.${infer Key}`
    ? Key
    : never;
  const read = <Key extends Name>(
    name: Key,
    input: SessionActorMemoryHistoryReads[`session.history.${Key}`]["input"],
  ) => readMemory(storage, `session.history.${name}`, input);
  return {
    read,
    owner,
    actor,
    acquire,
    storage,
    transcriptEvents,
    reset: async (nextEntry: InternalSessionEntry) => {
      const expected = await readMemory(storage, "session.entry.read", {});
      const outcome = await mutateMemory(storage, "session.lifecycle.reset", {
        expected,
        nextEntry,
      });
      expect(outcome.kind).toBe("committed");
    },
    append: async (event: ReturnType<typeof message>) => {
      const { message: payload, ...envelope } = event;
      const outcome = await mutateMemory(storage, "session.metadata.append", {
        scope: { agentId: "main", storePath, sessionKey, sessionId },
        event: envelope,
        message: { messageJson: JSON.stringify(payload), cwd: "/synthetic", validateTurn: false },
        options: {},
      });
      expect(outcome.kind).toBe("committed");
    },
  };
}

describe("memory actor history", () => {
  it.each([1, 6])(
    "retains fallback after replacing %i Refresh turns and appending a reaction",
    async (count) => {
      const scope = { agentId: "main", storePath, sessionKey, sessionId };
      const terminal = { runId: "visible", modelProvider: "openai", model: "backup" };
      const reply = {
        provider: terminal.modelProvider,
        model: terminal.model,
        stopReason: "stop",
        __openclaw: { runId: terminal.runId },
      };
      const rows = [message("answer", null, "assistant", "Done", reply)];
      let parent = "answer";
      const refresh = (index: number) => {
        const runId = "refresh-" + index;
        const input = message(runId + "-input", parent, "user", "Refresh", {
          display: false,
          idempotencyKey: runId + ":user",
          provenance: { kind: "internal_system", sourceTool: "progress_card_refresh" },
        });
        parent = runId + "-output";
        return [
          input,
          message(parent, input.id, "assistant", "NO_REPLY", {
            ...reply,
            display: false,
            __openclaw: { runId },
          }),
        ];
      };
      for (let i = 0; i < count; i++) {
        rows.push(...refresh(i));
      }
      const { read, storage, transcriptEvents, append } = await fixture([
        ...rows,
        message("trim", parent, "user", "Discard"),
      ]);
      const check = async () => {
        const page = await read("bounded-tail", {
          options: { maxMessages: 8, maxBytes: 256 * 1024, offset: 0, includeTerminalModel: true },
        });
        expect.soft(page.terminalModel).toEqual(terminal);
      };
      const raw = async (event: unknown) => {
        await commitMemory(storage, "session.metadata.append", {
          scope,
          event: JSON.stringify(event),
          options: {},
        });
      };
      await commitMemory(storage, "session.transcript.replaceSuffix", {
        scope,
        args: [transcriptEvents, transcriptEvents.slice(0, -1), 0, undefined, false, []],
      });
      await check();
      await commitMemory(storage, "session.reaction.set", {
        params: {
          expectedSessionId: sessionId,
          messageId: "answer",
          identityId: "viewer",
          emoji: "👍",
        },
      });
      await raw({
        type: "custom",
        id: "side",
        parentId: parent,
        appendMode: "side",
        customType: "metadata",
        data: {},
        timestamp: "2026-10-11T00:00:00.000Z",
      });
      await check();
      await raw(compaction(parent, "answer"));
      parent = "compact";
      for (const event of refresh(count)) {
        await append(event);
      }
      await check();
    },
  );
  it("does not restore pre-reset evidence from retained messages during Refresh", async () => {
    const { read, append } = await fixture([
      message("user", null, "user", "Work"),
      message("answer", "user", "assistant", "Done", {
        provider: "openai",
        model: "backup",
        stopReason: "stop",
        __openclaw: { runId: "completed" },
      }),
      {
        type: "reset",
        id: "reset",
        parentId: "answer",
        reason: "new",
        firstKeptEntryId: "user",
        timestamp: "2026-10-11T00:00:01.000Z",
      },
    ]);
    const tail = () =>
      read("bounded-tail", {
        options: { maxMessages: 8, maxBytes: 256 * 1024, offset: 0, includeTerminalModel: true },
      });
    const retained = await tail();
    expect(ids(retained.events.map((row) => row.event))).toContain("answer");
    expect.soft(retained.terminalModel).toBeNull();
    await append(
      message("input", "reset", "user", "Refresh", {
        display: false,
        idempotencyKey: "refresh:user",
        provenance: { kind: "internal_system", sourceTool: "progress_card_refresh" },
      }),
    );
    expect((await tail()).terminalModel).toBeNull();
  });
  it("retains completed model evidence across bounded hidden Refresh history", async () => {
    const terminal = { runId: "completed-chat", modelProvider: "openai", model: "backup" };
    const { read, append } = await fixture([
      message("user", null, "user", "Work"),
      message("answer", "user", "assistant", "Done", {
        provider: terminal.modelProvider,
        model: terminal.model,
        stopReason: "stop",
        __openclaw: { runId: terminal.runId },
      }),
    ]);
    let parent = "answer";
    for (let index = 0; index < 6; index++) {
      const runId = "refresh-" + index;
      await append(
        message(runId + "-input", parent, "user", "Refresh", {
          display: false,
          idempotencyKey: runId + ":user",
          provenance: { kind: "internal_system", sourceTool: "progress_card_refresh" },
        }),
      );
      await append(
        message(
          runId + "-call",
          runId + "-input",
          "assistant",
          [{ type: "toolCall", id: runId, name: "sessions_history", arguments: {} }],
          {
            provider: "openai",
            model: "backup",
            stopReason: "toolUse",
            display: false,
            __openclaw: { runId },
          },
        ),
      );
      await append(
        message(
          runId + "-tool",
          runId + "-call",
          "toolResult",
          [{ type: "text", text: "x".repeat(index % 2 ? 72 * 1024 : 62 * 1024) }],
          {
            toolName: "sessions_history",
            isError: false,
            toolCallId: runId,
            display: false,
            __openclaw: { runId },
          },
        ),
      );
      parent = runId + "-output";
      await append(
        message(parent, runId + "-tool", "assistant", "NO_REPLY", {
          display: false,
          provider: "openai",
          model: "backup",
          stopReason: "stop",
          __openclaw: { runId },
        }),
      );
      const page = await read("bounded-tail", {
        options: {
          maxMessages: 8,
          maxBytes: 256 * 1024,
          offset: 0,
          readOnly: true,
          includeTerminalModel: true,
        },
      });
      expect(page.events.length).toBeLessThanOrEqual(8);
      expect(page.terminalModel, runId).toEqual(terminal);
    }
    await append(
      message("ordinary-hidden", parent, "assistant", "Unrelated answer", {
        display: false,
        provider: "openai",
        model: "backup",
        stopReason: "stop",
        __openclaw: { runId: "ordinary" },
      }),
    );
    const page = await read("bounded-tail", {
      options: {
        maxMessages: 8,
        maxBytes: 256 * 1024,
        offset: 0,
        readOnly: true,
        includeTerminalModel: true,
      },
    });
    expect(page.terminalModel).toBeNull();
  });

  it("selects retained message owners across memory branches and keeps an empty selection empty", async () => {
    const { read } = await fixture([
      message("root", null, "user", "Question"),
      message("old", "root", "assistant", "Off-path attachment"),
      message("unrelated", "root", "assistant", "Unrelated content"),
      message("current", "unrelated", "assistant", "Current attachment"),
    ]);
    for (const selected of [["old", "current"], []]) {
      const page = await read("source", {
        options: { mode: "page", includeOffPathMessages: true, messageIds: selected },
      });
      expect(
        messageIds(page.messages).toSorted((a, b) => String(a).localeCompare(String(b))),
      ).toEqual(selected.toSorted((a, b) => a.localeCompare(b)));
      expect(page.nextCursor).toBeUndefined();
    }
  });

  it("keeps raw progress distinct from the active branch and publishes phase writes before reads", async () => {
    const { actor, read } = await fixture([
      message("user", null, "user", "Question"),
      message("old", "user", "assistant", "Old branch"),
    ]);
    const raw = await read("raw-delta", { limits: {} });
    const visible = await read("visible-delta", { limits: {} });
    assert(raw.kind === "page" && visible.kind === "page", "Expected initial pages");
    expect(ids(raw.events.map((row) => row.event))).toEqual([sessionId, "user", "old"]);
    expect(visible.events.map((row) => row.seq)).toEqual([1, 2]);
    const [write, page] = await Promise.all([
      actor.appendToolResult(
        transcriptTurnCommand({ agentId: "main", sessionKey, sessionId }, "branch", [
          {
            message: { role: "assistant", content: "New branch" },
            eventId: "new",
            parentId: "user",
          },
        ]),
        authority,
      ),
      read("recent", { options: { maxMessages: 10 } }),
    ]);
    expect(write.kind).toBe("committed");
    expect(messageIds(page.messages)).toEqual(["user", "new"]);
    expect(await read("visible-delta", { limits: { cursor: visible.cursor } })).toMatchObject({
      kind: "reset",
      reason: "anchor_missing",
    });
    const next = await read("raw-delta", { limits: { cursor: raw.cursor } });
    expect(next).toMatchObject({
      kind: "page",
      events: [{ seq: 3, event: { id: "new" } }],
      hasMore: false,
    });
  });

  it("preserves reset-relative history and oversized historical anchors", async () => {
    const { append, read } = await fixture([
      message("old-user", null, "user", "Before reset"),
      message("old-answer", "old-user", "assistant", "x".repeat(8 * 1024 * 1024)),
      {
        type: "reset",
        id: "reset",
        parentId: "old-answer",
        reason: "new",
        timestamp: "2026-10-11T00:00:01.000Z",
      },
      message("current", "reset", "user", "Current"),
    ]);
    expect(await read("count", {})).toBe(2);
    const current = await read("recent", { options: { maxMessages: 10, captureReadWindow: true } });
    expect(messageIds(current.messages)).toEqual(["reset", "current"]);
    const usage = await read("recent", { options: { maxMessages: 10, sinceUsageBoundary: true } });
    expect(messageIds(usage.messages)).toEqual(["current"]);
    const historical = await read("around-id", {
      options: {
        messageId: "reset",
        closedResetInterval: true,
        direction: "older",
        maxMessages: 10,
      },
    });
    expect(messageIds(historical.messages)).toEqual(["old-user", "old-answer"]);
    expect(historical.messages[1]).toMatchObject({
      __openclaw: { truncated: true, reason: "oversized" },
    });
    const anchored = await read("around-id", {
      options: { messageId: "old-answer", direction: "older", maxMessages: 10 },
    });
    expect(messageIds(anchored.messages)).toEqual(["old-user", "old-answer"]);
    expect(anchored.messages[1]).toMatchObject({
      __openclaw: { truncated: true, reason: "oversized" },
    });
    expect(
      await read("by-id", {
        messageId: "old-answer",
        options: { currentOnly: true, maxBytes: 10000 },
      }),
    ).toEqual({ found: false, oversized: false });
    expect(await read("by-id", { messageId: "old-answer" })).toMatchObject({ found: true, seq: 2 });
    if (isRecord(current.messages[1])) {
      current.messages[1].content = "caller mutation";
    }
    await append(message("new-answer", "current", "assistant", "Latest"));
    const after = await read("page", {
      options: { offset: 0, maxMessages: 10, expectedReadWindow: current.readWindow },
    });
    expect(after.windowReset).toBeUndefined();
    expect(after.messages).toContainEqual(expect.objectContaining({ content: "Current" }));
  });

  it("sizes pages before copying and makes progress past oversized history", async () => {
    const large = message("large", "small", "assistant", "x".repeat(20000));
    const { read, storage } = await fixture([message("small", null, "user", "Small"), large]);
    expect(
      await read("by-id", { messageId: "missing", options: { currentOnly: true, maxBytes: 1024 } }),
    ).toEqual({ found: false, oversized: false });
    expect(
      await read("by-id", { messageId: "large", options: { currentOnly: true, maxBytes: 1024 } }),
    ).toEqual({
      found: true,
      oversized: true,
      seq: 2,
      serializedBytes: bytes(large),
    });
    expect(
      await read("by-id", { messageId: "small", options: { currentOnly: true, maxBytes: 1024 } }),
    ).toMatchObject({ found: true, oversized: false, message: { content: "Small" } });
    const page = await read("page", { options: { offset: 0, maxMessages: 2, maxBytes: 1024 } });
    expect(page).toMatchObject({
      messages: [],
      omittedOversized: true,
      olderOffset: 1,
      totalMessages: 2,
    });
    const older = await read("page", {
      options: { offset: page.olderOffset!, maxMessages: 2, maxBytes: 1024 },
    });
    expect(messageIds(older.messages)).toEqual(["small"]);
    {
      using stringify = vi.spyOn(JSON, "stringify");
      const anchorPage = storage.readCurrent(
        {
          type: "session.history.around-id",
          input: {
            options: { messageId: "small", maxMessages: 2, maxBytes: 1024, direction: "newer" },
          },
        },
        authority,
      );
      expect(messageIds(anchorPage.messages)).toEqual(["small"]);
      expect(
        stringify.mock.calls.some(
          ([value]) =>
            isRecord(value) &&
            isRecord(value.event) &&
            isRecord(value.event.message) &&
            value.event.message.content === large.message.content,
        ),
      ).toBe(false);
    }
    const raw = await read("raw-delta", { limits: { maxEvents: 2 } });
    assert(raw.kind === "page", "Expected raw page");
    expect(
      await read("raw-delta", { limits: { cursor: raw.cursor, maxBytes: 1024 } }),
    ).toMatchObject({ kind: "page", events: [], hasMore: true, requiredBytes: expect.any(Number) });
    await expect(read("hydrate", { maxEventBytes: 1024 })).rejects.toThrow("too large to export");
  });

  it.each(
    Array.from({ length: 8 }, (_, mask) =>
      [false, true].map((closed) => ({ mask, closed })),
    ).flat(),
  )(
    "preserves history across oversized mask $mask with closed=$closed",
    async ({ mask, closed }) => {
      const identities = ["before", "middle", "after"];
      const roles = ["user", "assistant", "user"];
      const contents = identities.map((id, index) =>
        mask & (1 << index) ? id[0]!.repeat(8 * 1024 * 1024 + index + 1) : `Small ${id}`,
      );
      const { read } = await fixture([
        ...identities.map((id, index) =>
          message(id, identities[index - 1] ?? null, roles[index]!, contents[index]!),
        ),
        ...(closed
          ? [
              {
                type: "reset",
                id: "reset",
                parentId: "after",
                reason: "new",
                timestamp: "2026-10-11T00:00:01.000Z",
              },
              message("current", "reset", "user", "Current"),
            ]
          : []),
      ]);
      const expectPage = (messages: readonly unknown[], count = 3) => {
        expect(messageIds(messages)).toEqual(identities.slice(0, count));
        messages.forEach((value, index) => {
          assert(isRecord(value) && isRecord(value["__openclaw"]));
          expect(value.role).toBe(roles[index]);
          if (mask & (1 << index)) {
            expect(value.content).toEqual([
              { type: "text", text: "[chat.history omitted: message too large]" },
            ]);
            expect(value["__openclaw"]).toMatchObject({ truncated: true, reason: "oversized" });
          } else {
            expect(value.content).toBe(contents[index]);
            expect(value["__openclaw"].truncated).toBeUndefined();
            expect(value["__openclaw"].reason).toBeUndefined();
          }
        });
        expect(Buffer.byteLength(JSON.stringify(messages))).toBeLessThan(8 * 1024 * 1024);
      };
      if (closed) {
        expectPage(
          (
            await read("around-id", {
              options: {
                messageId: "reset",
                closedResetInterval: true,
                direction: "older",
                maxMessages: 3,
              },
            })
          ).messages,
        );
      } else {
        expectPage(
          (await read("recent", { options: { maxMessages: 3, maxBytes: 16 * 1024 * 1024 } }))
            .messages,
        );
        expectPage((await read("page", { options: { offset: 0, maxMessages: 3 } })).messages);
      }
      for (const [index, messageId] of identities.entries()) {
        expectPage(
          (
            await read("around-id", {
              options: { messageId, maxMessages: 3, ...(closed ? { direction: "older" } : {}) },
            })
          ).messages,
          closed ? index + 1 : 3,
        );
        const exact = await read("by-id", { messageId });
        assert(exact.found && !exact.oversized && isRecord(exact.message));
        expect(exact.message.role).toBe(roles[index]);
        expect(exact.message.content).toBe(contents[index]);
        expect(isRecord(exact.message["__openclaw"]) && exact.message["__openclaw"].truncated).toBe(
          undefined,
        );
      }
      if (!closed && mask !== 0) {
        await expect(read("source", { options: { mode: "page" } })).rejects.toThrow(
          "Chat history message exceeds the 8388608-byte page limit",
        );
      } else {
        expect(messageIds((await read("source", { options: { mode: "page" } })).messages)).toEqual(
          closed ? ["reset", "current"] : identities,
        );
      }
    },
  );

  it("retains artifact, media and stale-window recovery across an oversized row", async () => {
    const content = "x".repeat(8 * 1024 * 1024);
    const { read } = await fixture([
      message("before", null, "user", "Before"),
      message("large", "before", "assistant", content),
      message("after", "large", "user", "After"),
    ]);
    expect(await read("visitor-source", { purpose: "artifacts" })).toMatchObject({
      messages: [
        { seq: 1, message: { content: "Before" } },
        {
          seq: 2,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "[chat.history omitted: message too large]" }],
          },
        },
        { seq: 3, message: { content: "After" } },
      ],
    });
    const older = await read("page", { options: { offset: 1, maxMessages: 2 } });
    expect(messageIds(older.messages)).toEqual(["before", "large"]);
    expect(
      await read("around-id", {
        options: {
          messageId: "missing",
          maxMessages: 1,
          maxBytes: 1024,
          expectedReadWindow: { source: "stale", latestResetRawSeq: null },
        },
      }),
    ).toMatchObject({
      messages: [expect.objectContaining({ content: "After" })],
      found: true,
      windowReset: true,
      hasOverreadContext: false,
    });
    const media = await read("page", {
      options: { offset: 1, maxMessages: 1, maxBytes: 16 * 1024 * 1024 },
    });
    expect(messageIds(media.messages)).toEqual(["large"]);
    expect(media.messages[0]).toMatchObject({ content });
  });

  it("honors explicit anchor-page byte bounds near the display ceiling", async () => {
    const maxBytes = 8 * 1024 * 1024;
    const empty = message("large", null, "assistant", "");
    const content = "x".repeat(maxBytes - bytes(empty) - 16);
    const { read } = await fixture([
      message("large", null, "assistant", content),
      message("after", "large", "user", "After"),
    ]);
    const page = await read("around-id", {
      options: { messageId: "large", maxMessages: 2, maxBytes },
    });
    expect(page.found).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(page.messages))).toBeLessThanOrEqual(maxBytes);
  });

  it.each([3, 5])(
    "bounds %i MiB anchor history while preserving directional progress",
    async (size) => {
      const content = "x".repeat(size * 1024 * 1024);
      const { storage, read } = await fixture([
        message("first", null, "user", content),
        message("second", "first", "assistant", content),
        message("third", "second", "user", content),
      ]);
      const recent = await read("recent", {
        options: { maxMessages: 3, maxBytes: 16 * 1024 * 1024 },
      });
      expect(messageIds(recent.messages)).toEqual(size === 3 ? ["second", "third"] : ["third"]);
      const offsetPage: SessionActorMemoryHistoryQuery = {
        type: "session.history.page",
        input: { options: { offset: 0, maxMessages: 3 } },
      };
      expect(() => storage.readCurrent(offsetPage, authority)).toThrow(
        "Transcript history page exceeds the 8388608-byte limit; request a smaller limit",
      );
      for (const [direction, messageId, excludeAnchor, expected, offset] of [
        ["older", "third", false, size === 3 ? ["second", "third"] : ["third"], 0],
        ["newer", "first", false, size === 3 ? ["first", "second"] : ["first"], size === 3 ? 1 : 2],
        [undefined, "second", false, size === 3 ? ["first", "second"] : ["second"], 1],
        ["older", "third", true, size === 3 ? ["first", "second"] : ["second"], 1],
        ["newer", "first", true, size === 3 ? ["second", "third"] : ["second"], size === 3 ? 0 : 1],
      ] as const) {
        const page = await read("around-id", {
          options: { messageId, maxMessages: 3, direction, excludeAnchor },
        });
        expect(page).toMatchObject({ found: true, hasOverreadContext: false, offset });
        expect(messageIds(page.messages)).toEqual(expected);
        expect(Buffer.byteLength(JSON.stringify(page.messages))).toBeLessThan(8 * 1024 * 1024);
      }
    },
  );

  it("keeps full hydration exact while model context excludes obsolete payloads and private fields", async () => {
    const events = [
      message("old", null, "user", "old-body-".repeat(4000)),
      compaction("old", "new"),
      message("new", "compact", "user", "Current", {
        __openclaw: { upstreamUserText: "private-prompt", runId: "run" },
      }),
    ];
    const { actor, read } = await fixture(events);
    const context = await read("context", { limits: { maxBytes: 4096, maxEvents: 8 } });
    expect(JSON.stringify(context.events)).not.toContain("old-body-");
    expect(JSON.stringify(context.events)).not.toContain("private-prompt");
    const unbounded = await read("context", {});
    expect(JSON.stringify(unbounded.events)).not.toContain("old-body-");
    const full = await read("hydrate", {});
    expect(full.kind).toBe("full");
    assert(full.kind === "full", "Expected full hydration");
    expect(full.snapshot.events.slice(1)).toEqual(events);
    expect(full.snapshot.eventJson?.slice(1)).toEqual(events.map((event) => JSON.stringify(event)));
    const anchor = actor
      .snapshot(authority)!
      .transcript.anchors.find((candidate) => candidate.entryId === "new")!;
    const admitted = await read("hydrate", {
      admission: { ...anchor, role: "user", logicalTurnId: "turn" },
    });
    expect(ids(admitted.snapshot.events)).not.toContain("new");
  });
});

describe("memory actor history facts", () => {
  it("selects the first usable task with the supplied command metadata", async () => {
    const { read } = await fixture([
      message("control", null, "user", "/status"),
      message(
        "skill",
        "control",
        "user",
        "[Mon 2026-08-10 12:00 UTC] /topic_proof /api routing needs repair",
      ),
      message("plain", "skill", "user", "Later ordinary task"),
    ]);
    const skillCommands = [
      { name: "topic_proof", skillName: "topic-proof", description: "Review a task" },
    ];
    expect(await read("title", { skillCommands })).toMatchObject({
      fields: { firstUserMessage: "/api routing needs repair" },
    });
    expect(await read("title", {})).toMatchObject({
      fields: { firstUserMessage: "Later ordinary task" },
    });
  });

  it("publishes branch, title, preview and match facts after an in-process write", async () => {
    const { append, read } = await fixture([
      message("user", null, "user", "Question"),
      message("old-answer", "user", "assistant", "Old branch", {
        idempotencyKey: "old-result",
        __openclaw: { runId: "old-run" },
      }),
    ]);
    expect(await read("title", {})).toEqual({
      kind: "session-title-fields",
      fields: { firstUserMessage: "Question", lastMessagePreview: "Old branch" },
    });
    const [, title] = await Promise.all([
      append(
        message("new-answer", "user", "assistant", "**New** branch", {
          __openclaw: { runId: "new-run" },
        }),
      ),
      read("title", {}),
    ]);
    expect(title.fields).toEqual({
      firstUserMessage: "Question",
      lastMessagePreview: "New branch",
    });
    expect(await read("preview", { maxItems: 2, maxChars: 80 })).toEqual({
      kind: "session-preview",
      items: [
        { role: "user", text: "Question" },
        { role: "assistant", text: "**New** branch" },
      ],
    });
    expect(await read("branches", {})).toMatchObject({
      status: "ok",
      branches: [
        { leafEntryId: "new-answer", headline: "New branch", messageCount: 2, active: true },
        { leafEntryId: "old-answer", headline: "Old branch", messageCount: 2, active: false },
      ],
    });
    expect(await read("match", { match: { kind: "active-assistant", runId: "old-run" } })).toEqual({
      kind: "transcript-match",
      result: undefined,
    });
    expect(
      await read("match", { match: { kind: "idempotency", key: "old-result" } }),
    ).toMatchObject({ result: { event: { id: "old-answer" } } });
    const latest = await read("latest-active-message", {});
    expect(latest).toMatchObject({ event: { id: "new-answer" }, eventSeq: 3, seq: 2 });
    const version = await read("maintenance", { request: { operation: "version" } });
    expect(version.appendParentId).toBe("new-answer");
    assert(version.version, "Expected transcript version");
    expect(
      await read("current-turn-entry", {
        entryId: "new-answer",
        version: version.version,
        includeEntry: true,
      }),
    ).toMatchObject({ anchor: { entryId: "new-answer", rawSeq: 3 }, event: { id: "new-answer" } });
    expect(await read("watermark", {})).toMatchObject({ watermark: { maxSeq: 3 } });
    expect(await read("message-presence", {})).toBe(true);
  });

  it("keeps history across compaction while accounting uses the retained context window", async () => {
    const keptUser = message("kept-user", "old", "user", "Keep this");
    const keptAssistant = message("kept-assistant", "kept-user", "assistant", [
      { type: "toolCall", id: "call", name: "lookup", arguments: {} },
    ]);
    const keptResult = toolResult("kept-result", "kept-assistant", "Found");
    const fresh = message("fresh", "reset", "user", "Fresh question");
    const compact = compaction("fresh", "fresh");
    const answer = message("answer", "compact", "assistant", "Answer");
    const { read } = await fixture([
      message("old", null, "user", "Drop this"),
      keptUser,
      keptAssistant,
      keptResult,
      {
        type: "reset",
        id: "reset",
        parentId: "kept-result",
        reason: "new",
        firstKeptEntryId: "kept-user",
      },
      fresh,
      compact,
      answer,
    ]);
    const history = await read("bounded-tail", {
      options: { maxBytes: 100_000, maxMessages: 20, offset: 0 },
    });
    expect(history.events.map(({ event }) => event)).toEqual([
      keptUser,
      keptAssistant,
      fresh,
      answer,
    ]);
    expect(history.snapshot.boundarySeq).toBe(5);
    const usage = await read("recent", { options: { maxMessages: 10, sinceUsageBoundary: true } });
    expect(messageIds(usage.messages)).toEqual(["answer"]);
    const accounting = await read("accounting", {
      options: { includeByteSize: true, includeUsage: true },
    });
    expect(accounting).toEqual({
      byteSize: bytes(fresh, compact, answer) + 1,
      eventCount: 3,
      usage: undefined,
    });
    const recent = await read("recent-active-events", { maxEvents: 2 });
    expect(recent).toEqual([compact, answer]);
  });

  it("charges conversation, not the saved system-prompt checkpoint, as context bytes", async () => {
    const question = message("question", null, "user", "Question");
    const reply = message("reply", "question", "assistant", "Answer");
    const checkpoint = {
      type: "custom",
      id: "prompt",
      parentId: "reply",
      customType: "openclaw.system-prompt",
      data: { prefix: "x".repeat(150_000), routeKey: "r", historyId: "h" },
    };
    const { read } = await fixture([question, reply, checkpoint]);
    await expect(
      read("accounting", { options: { includeByteSize: true, includeUsage: false } }),
    ).resolves.toEqual({ byteSize: bytes(question, reply) + 1, eventCount: 2 });
  });

  it("bounds detached tails without hiding an oversized gap or changing physical stats", async () => {
    const first = message("first", null, "user", "Short question");
    const large = message("large", "first", "assistant", "x".repeat(4000));
    const last = message("last", "large", "assistant", "Short answer");
    const { transcriptEvents, read } = await fixture([first, large, last]);
    const page = await read("bounded-tail", {
      options: {
        maxBytes: 1000,
        maxMessages: 3,
        offset: 0,
        oversizedMessageCheck: { roles: ["assistant"] },
      },
    });
    expect(page).toMatchObject({
      hasOversizedMessages: true,
      scannedMessages: 3,
      newestContiguousEventCount: 1,
      totalMessages: 3,
    });
    expect(page.events).toEqual([
      { event: first, eventSeq: 1, seq: 1 },
      { event: last, eventSeq: 3, seq: 3 },
    ]);
    expect(page.serializedBytes).toBe(bytes(first, last) + 1);
    page.events.length = 0;
    expect(await read("latest-assistant", {})).toMatchObject({ id: "last", text: "Short answer" });
    expect(await read("stats", {})).toMatchObject({
      eventCount: 4,
      maxSeq: 3,
      sizeBytes: bytes(...transcriptEvents),
    });
  });

  it("updates usage and turn taint at the next input and preserves unavailable usage barriers", async () => {
    const tool = toolResult("tool", "usage", "Network result", {
      __openclaw: { resultContentSource: "network" },
    });
    const { storage, append } = await fixture([
      message("user", null, "user", "Question"),
      message(
        "usage",
        "user",
        "assistant",
        [{ type: "toolCall", id: "call", name: "lookup", arguments: {} }],
        { usage: { input: 30, output: 5, totalTokens: 35 } },
      ),
      tool,
    ]);
    const query = {
      type: "session.history.accounting" as const,
      input: { options: { includeByteSize: false, includeUsage: true, includeTurnTaint: true } },
    };
    expect(await storage.read(query, authority)).toEqual({
      turnTainted: true,
      usage: { promptTokens: 30, outputTokens: 5, trailingMessages: [tool.message] },
    });
    await append(message("next-user", "tool", "user", "Next question"));
    expect(await storage.read(query, authority)).toMatchObject({
      turnTainted: false,
      usage: { promptTokens: 30, outputTokens: 5 },
    });
    await append(
      message("unavailable", "next-user", "assistant", "Usage unavailable", {
        usage: { input: 0, output: 0, contextUsage: { state: "unavailable" } },
      }),
    );
    expect(await storage.read(query, authority)).toEqual({ turnTainted: false, usage: undefined });
  });

  it("projects opaque suffix data before bounds and keeps the original event intact", async () => {
    const user = message("user", null, "user", "Question");
    const opaque = {
      type: "custom",
      id: "opaque",
      parentId: "user",
      customType: "tool-state",
      data: "x".repeat(5000),
    };
    const answer = message("answer", "opaque", "assistant", "Answer");
    const { read } = await fixture([user, opaque, answer]);
    const projected = { type: "custom", id: "opaque", parentId: "user", customType: "tool-state" };
    const suffix = (retainedCustomDataIds: string[]) =>
      read("maintenance", {
        request: {
          operation: "suffix",
          startSeq: 2,
          maxBytes: 1000,
          maxEvents: 2,
          retainedCustomDataIds,
        },
      });
    expect(await suffix(["opaque"])).toEqual({
      kind: "transcript-maintenance",
      events: [projected, answer],
    });
    await expect(suffix([])).rejects.toThrow("byte limit");
    expect(await read("maintenance", { request: { operation: "previous", beforeSeq: 3 } })).toEqual(
      { kind: "transcript-maintenance", previous: opaque },
    );
    expect(
      await read("maintenance", { request: { operation: "identity", eventId: "opaque" } }),
    ).toEqual({ kind: "transcript-maintenance", seq: 2 });
  });
  it("checks replay authority and clears retired history on deletion", async () => {
    const { storage, acquire, read, reset } = await fixture(
      [message("user", null, "user", "Question")],
      {
        permissionMode: "full",
        lifecycleRevision: "life-1",
        activeWriterRunId: "writer-1",
      },
    );
    const captured = await read("anchors", {
      entryIds: ["user"],
      includeSession: true,
      includeHeader: true,
      includeWatermark: true,
      includeMessagePresence: true,
      includeMetadata: true,
      contextAuthority: { permissionMode: "full" },
      replayValidation: {
        allowInitial: false,
        expectedLifecycleRevision: "life-1",
        expectedWriterRunId: "writer-1",
      },
    });
    expect(captured).toMatchObject({
      replayValidated: "current",
      anchors: [{ entryId: "user" }],
      session: { sessionId, lifecycleRevision: "life-1" },
      header: { type: "session", id: sessionId },
      watermark: { maxSeq: 1 },
      messagePresence: true,
      metadata: { present: true },
    });
    const anchor = captured.anchors[0];
    assert(anchor, "Expected input anchor");
    expect(
      (
        await mutateMemory(storage, "session.entry.patch", {
          operation: {
            kind: "fields",
            patch: { permissionMode: "workspace", activeWriterRunId: "writer-2" },
          },
        })
      ).kind,
    ).toBe("committed");
    expect(
      await read("anchors", {
        entryIds: ["user"],
        contextAuthority: { permissionMode: "full" },
        contextValidation: { through: anchor },
      }),
    ).toMatchObject({
      anchors: [],
      contextAuthority: { entry: { permissionMode: "workspace", activeWriterRunId: "writer-2" } },
    });
    await expect(
      read("anchors", {
        entryIds: ["user"],
        replayValidation: { allowInitial: false, expectedWriterRunId: "writer-1" },
      }),
    ).rejects.toMatchObject({ name: "SessionTranscriptWriterClaimReboundError" });
    await expect(
      read("anchors", {
        entryIds: ["user"],
        contextValidation: {
          through: anchor,
          expectedAuthority: { permissionMode: "full", lifecycleRevision: "life-1" },
        },
      }),
    ).rejects.toThrow("changed lifecycle or permissions");
    await reset({
      sessionId: "next-window",
      incognito: true,
      updatedAt: 2,
      permissionMode: "full",
    });
    const retiredWindow = {
      type: "session.history.anchors" as const,
      input: { sessionId, entryIds: ["user"], contextAuthority: true as const },
    };
    await expect(async () => storage.read(retiredWindow, authority)).rejects.toThrow("closed");
    const current = await acquire();
    expect(await current.storage!.read(retiredWindow, authority)).toMatchObject({
      anchors: [],
      contextAuthority: { entry: { sessionId: "next-window" } },
    });
    const historical = await readMemory(current.storage!, "session.history.hydrate", { sessionId });
    expect(ids(historical.snapshot.events)).toEqual([sessionId, "user"]);
    expect(
      (await readMemory(current.storage!, "session.history.hydrate", {})).snapshot.events,
    ).toEqual([]);
    expect((await mutateMemory(current.storage!, "session.lifecycle.delete", {})).kind).toBe(
      "committed",
    );
    const fresh = await acquire();
    await expect(
      readMemory(fresh.storage!, "session.history.hydrate", { sessionId }),
    ).resolves.toMatchObject({
      kind: "full",
      snapshot: { events: [], eventJson: [], eventSeqs: [] },
    });
  });

  it("returns raw tail identities while attaching only selected-run active messages", async () => {
    const answer = message("answer", "user", "assistant", "Current answer", {
      __openclaw: { runId: "target" },
    });
    const { read } = await fixture([
      message("user", null, "user", "Question"),
      message("retired", "user", "assistant", "Abandoned branch", {
        __openclaw: { runId: "target" },
      }),
      answer,
      message("other", "answer", "assistant", "Other run", { __openclaw: { runId: "other" } }),
      message("followup", "other", "user", "Next question"),
    ]);
    const facts = await read("anchors", {
      entryIds: ["user"],
      afterSeq: 1,
      includeMessagesForRunId: "target",
    });
    expect(facts.anchors.map((anchor) => anchor.entryId)).toEqual(["user", "answer", "followup"]);
    expect(facts.tail?.lastSeq).toBe(5);
    expect(facts.tail?.entries).toEqual([
      { entryId: "retired", role: "assistant", runId: "target" },
      {
        entryId: "answer",
        role: "assistant",
        runId: "target",
        anchor: expect.objectContaining({ entryId: "answer" }),
        message: answer.message,
      },
      { entryId: "other", role: "assistant", runId: "other" },
      {
        entryId: "followup",
        role: "user",
        anchor: expect.objectContaining({ entryId: "followup" }),
      },
    ]);
    const admitted = facts.anchors.find((anchor) => anchor.entryId === "followup");
    assert(admitted, "Expected followup input anchor");
    expect(
      await read("anchors", {
        entryIds: ["user", "followup"],
        replayValidation: {
          allowInitial: false,
          admission: { ...admitted, role: "user", logicalTurnId: "turn-2" },
        },
      }),
    ).toMatchObject({ replayValidated: "current", anchors: [{ entryId: "user" }] });
  });
});
