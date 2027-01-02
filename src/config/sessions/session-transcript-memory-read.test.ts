import assert from "node:assert/strict";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSessionContext } from "../../../packages/agent-core/src/harness/session/session.js";
import { SYSTEM_PROMPT_UPDATE_HEADER } from "../../../packages/agent-core/src/operator-messages.js";
import { readRecentSessionConversationTextAsync } from "../../gateway/session-transcript-readers.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { contextBudgetStatusFixture } from "./context-budget.test-support.js";
import {
  bindSessionTranscriptStoreScope,
  resolveSessionKeyBySessionIdAsync,
  resolveSessionTranscriptReadTarget,
  resolveSessionTranscriptRuntimeTarget,
} from "./session-accessor.transcript-target.js";
import { trimSessionTranscriptForManualCompact } from "./session-accessor.transcript.js";
import type { TranscriptEvent } from "./session-accessor.types.js";
import type { SessionActorAuthority } from "./session-actor-contract.js";
import * as historyNavigation from "./session-actor-memory-history-navigation.js";
import { memorySessionActorOwners } from "./session-actor-memory-owner.js";
import { runWithSessionActorStorage } from "./session-actor-storage-binding.js";
import type { SessionActorStorageOutcome } from "./session-actor-storage-contract.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import type { SessionSourceAssertion } from "./session-source-authority.js";
import { readSessionTranscriptAnchorsAsync } from "./session-transcript-anchor-read.js";
import { readLatestTranscriptAssistantTextAsync as latestAssistant } from "./session-transcript-assistant-read.js";
import { readSessionTranscriptModelContextAsync } from "./session-transcript-context-read.js";
import { withSessionTranscriptDeltaReader } from "./session-transcript-delta-read.js";
import { loadSessionTranscriptEvents as readEvents } from "./session-transcript-events.js";
import { prepareSessionTranscriptHydration as prepareHydration } from "./session-transcript-hydration.js";
import { hasSessionTranscriptMessage } from "./session-transcript-message-presence.js";
import { runWithSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import { readTranscriptStatsAsync } from "./session-transcript-stats.js";
import { readSessionTranscriptWatermarkAsync } from "./session-transcript-watermark.js";
import { readRecentUserAssistantTextForSession as recentText } from "./transcript.js";
import { SESSION_TOTAL_TOKENS_VERSION, type InternalSessionEntry } from "./types.js";

const memoryIO = await vi.hoisted(
  () => import("../../test-utils/memory-session-io-guard.test-support.js"),
);
vi.mock("node:sqlite", memoryIO.sqlite("Memory transcript read opened SQLite"));
vi.mock("node:worker_threads", memoryIO.worker("Memory transcript read allocated a worker"));

const env = { OPENCLAW_STATE_DIR: "/synthetic/memory-transcript-read" };
const authority: SessionActorAuthority = { assertCurrent() {}, authorize() {} };
const lifetime = { assertCurrent() {}, assertReadable() {} };
afterEach(() => memorySessionActorOwners.reset());

function committed<T>(outcome: SessionActorStorageOutcome<T>): T {
  if (outcome.kind !== "committed") {
    throw new Error(outcome.error.message);
  }
  return outcome.value;
}

function message(id: string, parentId: string | null, role: string, content: string) {
  return {
    type: "message" as const,
    id,
    parentId,
    timestamp: "2026-10-11T00:00:00.000Z",
    message: { role, content },
  };
}
function control(type: string, id: string, parentId: string, fields: Record<string, unknown>) {
  return { type, id, parentId, timestamp: "2026-10-11T00:00:00.000Z", ...fields };
}

const accounting = {
  inputTokens: 10,
  outputTokens: 20,
  cacheRead: 30,
  cacheWrite: 40,
  estimatedCostUsd: 0.5,
  totalTokens: 100,
  totalTokensFresh: true,
  totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
  contextBudgetStatus: contextBudgetStatusFixture({ route: "compact_only", shouldCompact: true }),
  cliSessionIds: { synthetic: "old" },
  cliSessionBindings: { synthetic: { sessionId: "old" } },
  claudeCliSessionId: "old",
} satisfies Partial<InternalSessionEntry>;
const ids = (events: readonly unknown[]) =>
  events.flatMap((event) => (isRecord(event) ? [event.id] : []));

async function fixture(sessionId = "one", agentId = "main", messages?: TranscriptEvent[]) {
  const storePath = resolveIncognitoOpenClawAgentSqlitePath({ agentId, env });
  const owner = memorySessionActorOwners.get({ agentId, path: storePath });
  const sessionKey = `agent:${agentId}:dashboard:incognito-${sessionId}`;
  const actor = await owner.acquire({ database: owner.identity, sessionKey }, lifetime);
  const storage = actor.storage!;
  const events = [
    { type: "session", id: sessionId, version: 3, cwd: "/synthetic" },
    ...(messages ?? [
      message("user", null, "user", "Question"),
      message("answer", "user", "assistant", `Answer ${sessionId}`),
    ]),
  ];
  const mutate = async (command: Parameters<typeof storage.mutate>[0]) =>
    committed(await storage.mutate(command, authority));
  await mutate({
    type: "session.entry.create",
    input: { entry: { sessionId, updatedAt: 1, incognito: true }, transcriptEvents: events },
  });
  const scope = { agentId, sessionKey, sessionId, storePath, env };
  const binding = { actor, authority, agentId, path: storePath };
  const append = async ({ message: payload, ...event }: ReturnType<typeof message>) =>
    mutate({
      type: "session.metadata.append",
      input: {
        scope,
        event,
        message: {
          messageJson: JSON.stringify(payload),
          cwd: "/synthetic",
          validateTurn: false,
        },
        options: {},
      },
    });
  const patch = (value: Partial<InternalSessionEntry>) =>
    mutate({ type: "session.entry.patch", input: { operation: { kind: "fields", patch: value } } });
  return { owner, actor, mutate, scope, binding, events, append, patch };
}

describe("memory transcript read adapters", () => {
  it("does not revive an abandoned branch when admission clips the current active leaf", async () => {
    const { scope, actor, binding } = await fixture("branched-admission", "main", [
      message("root", null, "user", "Root"),
      control("custom_message", "root-carrier", "root", {
        customType: "openclaw.runtime-context",
        content: "Root facts",
        display: false,
      }),
      message("abandoned", "root-carrier", "user", "Wrong branch"),
      control("custom_message", "abandoned-carrier", "abandoned", {
        customType: "openclaw.runtime-context",
        content: "Wrong context",
        display: false,
      }),
      message("current", "root-carrier", "user", "Current input"),
    ]);
    const anchor = actor
      .snapshot(authority)!
      .transcript.anchors.find((entry) => entry.entryId === "current");
    assert(anchor);
    const receipt = { ...anchor, role: "user" as const, logicalTurnId: "branch-turn" };
    const read = () =>
      withSessionTranscriptDeltaReader(scope, (reader) =>
        reader.replayGroups({ entryIds: ["root", "abandoned", "current"] }),
      );
    const result = await runWithSessionActorStorage(binding, () =>
      runWithSessionTranscriptReadFence(receipt, read),
    );
    expect(result).toMatchObject([
      { entryId: "root", message: { content: "Root" }, carriers: [{ content: "Root facts" }] },
      { entryId: "current", message: { content: "Current input" }, carriers: [] },
    ]);
    expect(result).toHaveLength(2);
    await expect(
      runWithSessionTranscriptReadFence({ ...receipt, generation: "stale" }, read),
    ).rejects.toThrow("anchor changed");
  });

  it("reads bounded canonical user/carrier groups from memory without a database or worker", async () => {
    const { scope } = await fixture("replay", "main", [
      message("root", null, "user", "Root"),
      message("abandoned", "root", "user", "Wrong branch"),
      control("custom_message", "abandoned-carrier", "abandoned", {
        customType: "openclaw.runtime-context",
        content: "Wrong context",
        display: false,
      }),
      message("selected", "root", "user", "Selected"),
      control("thinking_level_change", "thinking", "selected", { thinkingLevel: "high" }),
      control("custom", "snapshot", "thinking", {
        customType: "model-snapshot",
        data: { padding: "x".repeat(20_000) },
      }),
      control("custom_message", "runtime", "snapshot", {
        customType: "openclaw.runtime-context",
        content: "Runtime facts",
        display: false,
      }),
      control("session_info", "info", "runtime", { name: "Canonical replay" }),
      control("custom_message", "update", "info", {
        customType: "openclaw.system-update",
        content: "Operator facts",
        display: false,
      }),
      message("assistant", "update", "assistant", "x".repeat(20_000)),
      control("custom_message", "later-carrier", "assistant", {
        customType: "openclaw.runtime-context",
        content: "Later context",
        display: false,
      }),
      {
        ...message("pending", "later-carrier", "assistant", "Background result"),
        message: {
          role: "assistant",
          provider: "openclaw",
          model: "automation-result",
          content: "Background result",
          excludeFromContext: true,
          openclawModelPlacement: "pending",
        },
      },
      message("placed-user", "pending", "user", "Before placement"),
      control("custom", "placement", "placed-user", {
        customType: "openclaw.background-result-placement",
        data: { afterEntryId: "placed-user", resultEntryIds: ["pending"] },
      }),
      control("custom_message", "placed-carrier", "placement", {
        customType: "openclaw.runtime-context",
        content: "After placement",
        display: false,
      }),
    ]);
    await withSessionTranscriptDeltaReader(scope, async (reader) => {
      const result = await reader.replayGroups({
        entryIds: [
          "selected",
          "root",
          "abandoned",
          "assistant",
          "missing",
          "selected",
          "placed-user",
        ],
        maxBytes: 2000,
      });
      expect(result).toMatchObject([
        {
          entryId: "selected",
          message: { role: "user", content: "Selected" },
          carriers: [
            { role: "custom", content: "Runtime facts" },
            { role: "custom", content: "Operator facts" },
          ],
        },
        { entryId: "root", message: { role: "user", content: "Root" }, carriers: [] },
        { entryId: "placed-user", message: { content: "Before placement" }, carriers: [] },
      ]);
      await expect(reader.replayGroups({ entryIds: ["selected"], maxBytes: 100 })).rejects.toThrow(
        "exceeds maxBytes",
      );
    });
  });

  it.each(["restart", "compaction", "reset"] as const)(
    "does not revive prompt updates retired by %s while retaining runtime facts",
    async (boundary) => {
      const carriedUpdate = `${SYSTEM_PROMPT_UPDATE_HEADER}\n\nRetired carried rule`;
      const { scope } = await fixture("retired-update", "main", [
        message("user", null, "user", "Retained input"),
        control("custom_message", "update", "user", {
          customType: "openclaw.system-update",
          content: "Retired override",
          details: { kind: "prompt-update", turnScoped: false },
          display: false,
        }),
        control("custom_message", "runtime", "update", {
          customType: "openclaw.system-update",
          content: "Retained facts",
          details: { kind: "runtime-context", turnScoped: true },
          display: false,
        }),
        control("custom_message", "carrier", "runtime", {
          customType: "openclaw.runtime-context",
          content: `Carrier facts\n\n${carriedUpdate}`,
          details: {
            source: "openclaw-runtime-context",
            runtimeContextCarrier: true,
            fragments: [
              { kind: "conversation-data", text: "Carrier facts" },
              { kind: "runtime-instruction", text: carriedUpdate },
            ],
          },
          display: false,
        }),
        control(
          boundary === "restart" ? "custom" : boundary,
          "boundary",
          "carrier",
          boundary === "restart"
            ? {
                customType: "openclaw.system-prompt",
                data: { restart: true },
              }
            : { reason: "reset", firstKeptEntryId: "user", summary: "Summary", tokensBefore: 10 },
        ),
      ]);
      const context = await readSessionTranscriptModelContextAsync(scope, (value) => value);
      const modelContext = JSON.stringify(
        buildSessionContext(context.events.filter(isIndexedSessionEntry)).messages,
      );
      expect(modelContext).not.toContain("Retired override");
      expect(modelContext).not.toContain("Retired carried rule");
      await withSessionTranscriptDeltaReader(scope, async (reader) => {
        const groups = await reader.replayGroups({ entryIds: ["user"] });
        expect(groups[0]?.carriers).toEqual([
          expect.objectContaining({ role: "custom", content: "Retained facts" }),
          expect.objectContaining({ role: "custom", content: "Carrier facts" }),
        ]);
      });
    },
  );

  it("reads sparse post-reset user context without custom messages during a reply append", async () => {
    const { binding, scope, append } = await fixture("snapshot", "main", [
      message("before", null, "user", "Before reset"),
      control("reset", "boundary", "before", { reason: "reset" }),
      control("custom_message", "notice", "boundary", {
        customType: "notice",
        content: "Visible control",
        display: true,
      }),
      ...Array.from({ length: 300 }, (_, index) =>
        message(
          `snapshot-${index}`,
          index === 0 ? "notice" : `snapshot-${index - 1}`,
          index === 0 || index === 50 ? "user" : "assistant",
          `Context ${index}`,
        ),
      ),
    ]);
    await runWithSessionActorStorage(binding, async () => {
      const [recent] = await Promise.all([
        recentText({ ...scope, role: "user", limit: 3 }),
        append(message("appended", "snapshot-299", "assistant", "Concurrent reply")),
      ]);
      expect(recent).toEqual([
        { id: "snapshot-0", role: "user", text: "Context 0" },
        { id: "snapshot-50", role: "user", text: "Context 50" },
      ]);
      expect(await latestAssistant(scope)).toMatchObject({ text: "Concurrent reply" });
    });
  });

  it("pages Files by matching edits and builds navigation once per unchanged reader", async () => {
    const events = Array.from({ length: 32 }, (_, index) => {
      const id = `row-${index}`;
      const parent = `row-${index - 1}`;
      return index === 8 || index === 24
        ? control("message", id, parent, {
            message: {
              role: "assistant",
              content: [{ type: "toolCall", name: "write", arguments: { path: `${id}.ts` } }],
            },
          })
        : message(id, index === 0 ? null : parent, "toolResult", "x".repeat(6_000));
    });
    const { scope, append } = await fixture("files", "main", events);
    const other = await fixture("files-other", "main", [
      message("o-0", null, "toolResult", "y".repeat(6_000)),
      control("message", "o-1", "o-0", {
        message: {
          role: "assistant",
          content: [{ type: "toolCall", name: "edit", arguments: { path: "o-1.ts" } }],
        },
      }),
    ]);
    const build = vi.spyOn(historyNavigation, "createSessionActorMemoryHistoryNavigation");
    try {
      await withSessionTranscriptDeltaReader(scope, async (reader) => {
        await withSessionTranscriptDeltaReader(other.scope, async (otherReader) => {
          const limits = { projection: "touched-files", maxBytes: 8_192, maxMessages: 16 } as const;
          const empty = await reader.visible({ ...limits, maxMessages: 4 });
          assert(empty.kind === "page");
          expect(empty.events).toEqual([]);
          expect(empty.hasMore).toBe(true);
          const otherFirst = await otherReader.visible(limits);
          assert(otherFirst.kind === "page");
          expect(otherFirst.events.map((row) => row.seq)).toEqual([2]);
          expect(otherFirst.hasMore).toBe(false);
          const first = await reader.visible({ ...limits, cursor: empty.cursor });
          assert(first.kind === "page");
          expect(first.events.map((row) => row.seq)).toEqual([9]);
          expect(first.hasMore).toBe(true);
          const second = await reader.visible({ ...limits, cursor: first.cursor });
          assert(second.kind === "page");
          expect(second.events.map((row) => row.seq)).toEqual([25]);
          expect(second.hasMore).toBe(false);
          expect(await reader.visible({ cursor: second.cursor })).toMatchObject({
            events: [],
            cursor: second.cursor,
            hasMore: false,
          });
          const all = await reader.visible({ ...limits, maxMessages: 32 });
          assert(all.kind === "page");
          expect(all.events.map((row) => row.seq)).toEqual([9, 25]);
          expect(all.cursor).toBe(second.cursor);
          expect(all.hasMore).toBe(false);
          expect(await otherReader.visible({ ...limits, cursor: otherFirst.cursor })).toMatchObject(
            {
              events: [],
              cursor: otherFirst.cursor,
              hasMore: false,
            },
          );
          expect(build).toHaveBeenCalledTimes(2);
          await append(message("next", "row-31", "user", "New turn"));
          build.mockClear();
          expect(await reader.visible({ cursor: second.cursor })).toMatchObject({
            events: [{ seq: 33 }],
          });
          expect(build).toHaveBeenCalledTimes(1);
          expect(await otherReader.visible({ ...limits, cursor: otherFirst.cursor })).toMatchObject(
            {
              events: [],
              cursor: otherFirst.cursor,
              hasMore: false,
            },
          );
          expect(build).toHaveBeenCalledTimes(1);
        });
      });
    } finally {
      build.mockRestore();
    }
  });

  it("reads unbound actor writes through bounded generic readers without SQLite", async () => {
    const { scope, events, append } = await fixture();
    expect(bindSessionTranscriptStoreScope(scope).storePath).toBe(scope.storePath);
    expect(resolveSessionTranscriptReadTarget(scope)).toMatchObject(scope);
    expect(await readEvents(scope)).toEqual(events);
    expect(await recentText({ ...scope, role: "assistant", limit: 2 })).toEqual([
      { id: "answer", role: "assistant", text: "Answer one" },
    ]);
    expect(await readTranscriptStatsAsync(scope)).toMatchObject({ eventCount: 3, maxSeq: 2 });
    expect(await readSessionTranscriptWatermarkAsync(scope)).toMatchObject({ maxSeq: 2 });
    expect(await hasSessionTranscriptMessage(scope)).toBe(true);
    expect(await readSessionTranscriptAnchorsAsync(scope, { entryIds: ["answer"] })).toMatchObject({
      anchors: [{ entryId: "answer" }],
    });
    const context = await readSessionTranscriptModelContextAsync(scope, (value) => value);
    expect(ids(context.events)).toContain("answer");

    await expect(readEvents({ ...scope, maxEventBytes: 1 })).rejects.toThrow("too large");
    expect(await latestAssistant(scope)).toMatchObject({ text: "Answer one" });

    let readAfterClose: (() => Promise<unknown>) | undefined;
    await withSessionTranscriptDeltaReader(scope, async (reader) => {
      const initial = await reader.raw({ maxEvents: 3 });
      expect(initial).toMatchObject({ kind: "page", hasMore: false });
      assert(initial.kind === "page");
      const next = message("next", "answer", "assistant", "New answer");
      await append(next);
      expect(await reader.raw({ cursor: initial.cursor, maxEvents: 1 })).toMatchObject({
        kind: "page",
        events: [{ event: next }],
        hasMore: false,
      });
      const visible = await reader.visible({ maxMessages: 1 });
      expect(visible).toMatchObject({ kind: "page", hasMore: true });
      assert(visible.kind === "page");
      expect(visible.events).toHaveLength(1);
      readAfterClose = () => reader.raw({});
    });
    await expect(readAfterClose!()).rejects.toThrow("no longer active");
    expect(await latestAssistant(scope)).toMatchObject({ text: "New answer" });

    const hydration = prepareHydration(scope, { maxBytes: 16384, maxEvents: 1 });
    const bounded = await hydration.read();
    expect(bounded.kind).toBe("bounded");
    expect(ids(bounded.snapshot.events)).toContain("next");
    expect(bounded.snapshot.events.length).toBeLessThanOrEqual(2);
    const cancelled = new AbortController();
    const stopped = prepareHydration(scope, undefined, cancelled.signal);
    cancelled.abort(new Error("caller cancelled"));
    await expect(stopped.read()).rejects.toThrow("caller cancelled");
  });

  it("selects sibling and retained historical windows without creating missing sessions", async () => {
    const root = await fixture();
    const sibling = await fixture("two");
    const otherAgent = await fixture("other", "helper");
    const previous = sibling.actor.snapshot(authority)!.entry!;
    await sibling.mutate({
      type: "session.entry.replace",
      input: { expected: previous, entry: { ...previous, sessionId: "two-new" } },
    });
    expect(await readEvents(sibling.scope)).toEqual(sibling.events);
    expect(await readEvents({ ...sibling.scope, sessionKey: undefined })).toEqual(sibling.events);
    expect(await resolveSessionKeyBySessionIdAsync(sibling.scope)).toBe(sibling.scope.sessionKey);
    expect(
      await resolveSessionTranscriptRuntimeTarget(sibling.scope, undefined, {
        keyFormat: "agent-qualified",
      }),
    ).toMatchObject({
      sessionKey: sibling.scope.sessionKey,
      sessionId: "two",
      selectedSessionId: "two-new",
    });
    expect(await readEvents({ ...otherAgent.scope, sessionKey: undefined })).toEqual(
      otherAgent.events,
    );
    const before = root.owner.listSessions(authority).length;
    const missing = { ...root.scope, sessionKey: undefined, sessionId: "missing" };
    expect(await readEvents(missing)).toEqual([]);
    expect(
      await readRecentSessionConversationTextAsync(missing, { role: "user", limit: 2 }),
    ).toEqual([]);
    expect(await latestAssistant(missing)).toBeUndefined();
    expect(await withSessionTranscriptDeltaReader(missing, (reader) => reader.raw({}))).toEqual({
      kind: "missing",
    });
    expect(
      await prepareHydration({ ...missing, sessionKey: root.scope.sessionKey }).read(),
    ).toMatchObject({ kind: "full", snapshot: { events: [] } });
    expect(
      await prepareHydration(
        { ...missing, sessionKey: root.scope.sessionKey },
        { maxBytes: 1024, maxEvents: 1 },
      ).read(),
    ).toMatchObject({ kind: "bounded", snapshot: { events: [], totalEvents: 0 } });
    expect(root.owner.listSessions(authority)).toHaveLength(before);
  });

  it("retains owner close and absence across an unbound reader's lifetime", async () => {
    const { scope } = await fixture();
    const captured = prepareHydration(scope);
    memorySessionActorOwners.closeDatabase({ agentId: scope.agentId, path: scope.storePath });
    const absent = prepareHydration(scope);
    await fixture();
    await expect(captured.read()).rejects.toThrow();
    expect(() => captured.assertCurrent()).toThrow();
    expect(await absent.read()).toMatchObject({ kind: "full", snapshot: { events: [] } });
    expect(await readEvents(scope)).toHaveLength(3);
  });

  it("manually compacts current rows and accounting while preserving a newer entry update", async () => {
    const { scope, owner, patch } = await fixture();
    await patch({ ...accounting, compactionCount: 3 });
    const source: SessionSourceAssertion = Object.assign(() => {}, {
      async prepareSessionSource() {
        await patch({ label: "Updated during preparation", model: "synthetic-model" });
        return { checks: [], assertCurrent() {} };
      },
    });
    await expect(
      trimSessionTranscriptForManualCompact(scope, {
        maxLines: 2,
        nowMs: 500,
        authority: {
          source,
          assertHostCurrent() {},
          expectedLifecycleRevision: owner.readSession(scope.sessionKey, authority)?.entry
            ?.lifecycleRevision,
        },
      }),
    ).resolves.toEqual({ compacted: true, kept: 2 });
    expect(await readEvents(scope)).toMatchObject([
      { type: "session", id: "one" },
      { id: "answer", parentId: null },
    ]);
    const entry = owner.readSession(scope.sessionKey, authority)?.entry;
    expect(entry).toMatchObject({
      label: "Updated during preparation",
      model: "synthetic-model",
      updatedAt: 500,
      compactionCount: 3,
    });
    for (const field of Object.keys(accounting)) {
      expect(Reflect.get(entry ?? {}, field), field).toBeUndefined();
    }
  });

  it("preserves transcript and accounting when bound manual-compaction authority rejects", async () => {
    const { scope, owner, binding, events, patch } = await fixture();
    await patch({ inputTokens: 10, totalTokens: 20, cliSessionIds: { synthetic: "preserved" } });
    const before = owner.readSession(scope.sessionKey, authority)?.entry;
    await expect(
      runWithSessionActorStorage(binding, () =>
        trimSessionTranscriptForManualCompact(scope, {
          maxLines: 2,
          authority: {
            source: () => {
              throw new Error("manual compaction permission withdrawn");
            },
            assertHostCurrent() {},
            expectedLifecycleRevision: before?.lifecycleRevision,
          },
        }),
      ),
    ).rejects.toThrow("manual compaction permission withdrawn");
    expect(await readEvents(scope)).toEqual(events);
    expect(owner.readSession(scope.sessionKey, authority)?.entry).toEqual(before);
  });

  it("carries the current-turn admission fence through all generic reader routes", async () => {
    const { actor, binding, scope, append } = await fixture();
    await append(message("current-user", "answer", "user", "Current input"));
    await append(message("future", "current-user", "assistant", "Future answer"));
    const anchor = actor
      .snapshot(authority)!
      .transcript.anchors.find((entry) => entry.entryId === "current-user");
    assert(anchor);
    const receipt = { ...anchor, role: "user" as const, logicalTurnId: "current-turn" };
    await runWithSessionActorStorage(binding, () =>
      runWithSessionTranscriptReadFence(receipt, async () => {
        expect(ids(await readEvents(scope))).toEqual(["one", "user", "answer"]);
        expect(await latestAssistant(scope)).toMatchObject({ text: "Answer one" });
        const hydrated = await prepareHydration(scope).read();
        expect(ids(hydrated.snapshot.events)).toEqual(["one", "user", "answer"]);
        await withSessionTranscriptDeltaReader(scope, async (reader) => {
          const raw = await reader.raw({});
          assert(raw.kind === "page");
          expect(ids(raw.events.map((row) => row.event))).toEqual(["one", "user", "answer"]);
          const visible = await reader.visible({});
          assert(visible.kind === "page");
          expect(ids(visible.events.map((row) => row.event))).toEqual(["user", "answer"]);
          expect(
            await reader.replayGroups({ entryIds: ["user", "current-user", "future"] }),
          ).toEqual([
            expect.objectContaining({
              entryId: "user",
              message: expect.objectContaining({ role: "user", content: "Question" }),
              carriers: [],
            }),
            expect.objectContaining({
              entryId: "current-user",
              message: expect.objectContaining({ role: "user", content: "Current input" }),
              carriers: [],
            }),
          ]);
        });
      }),
    );
  });
});

it("preflights incognito compaction through the explicit memory adapter without SQLite or workers", async () => {
  const { scope, binding, actor } = await fixture("compaction", "main", [
    message("first", null, "user", "Earlier request"),
    message("last", "first", "user", "Current request"),
  ]);
  const { prepareGatewaySessionCompaction } =
    await import("../../gateway/server-methods/sessions-compaction-runner.js");
  const { attachCompactionAccountingRecorder, readCompactionAccountingRecorder } =
    await import("../../agents/embedded-agent-runner/run/compaction-accounting-bridge.js");
  await runWithSessionActorStorage(binding, async () => {
    const entry = actor.storage!.readCurrent({ type: "session.entry.read", input: {} }, authority)!;
    const prepared = await prepareGatewaySessionCompaction({
      ...scope,
      cfg: { agents: { defaults: { model: { primary: "fixture/model" } } } },
      sessionStoreKey: scope.sessionKey,
      entry,
    });
    expect(prepared.reason).toBeUndefined();
    const memory = prepared.preparedSession?.memoryTranscript;
    expect(memory?.sessionManager.getBranch().map((row) => row.id)).toEqual(["first", "last"]);
    expect(memory?.sessionTarget).toMatchObject({
      sessionId: scope.sessionId,
      storePath: scope.storePath,
    });
    const runtimeContext = {};
    attachCompactionAccountingRecorder(runtimeContext, {
      preparedSession: prepared.preparedSession,
    });
    expect(readCompactionAccountingRecorder(runtimeContext)?.memoryTranscript).toBe(memory);
    memory!.assertActive();
  });
});
