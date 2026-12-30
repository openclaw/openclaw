import assert from "node:assert/strict";
import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { Logger } from "tslog";
import { expect, it, vi } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import {
  makeAgentAssistantMessage,
  makeAgentUserMessage,
} from "../../agents/test-helpers/agent-message-fixtures.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  upsertSessionEntryCore,
  waitForSessionTranscriptProjection,
} from "./session-accessor.js";
import { readSessionTranscriptBoundedActiveContextCore } from "./session-accessor.sqlite-active-context.js";
import {
  readSessionTranscriptContextMessages,
  readSessionTranscriptModelContext,
} from "./session-accessor.sqlite-model-context.js";
import { loadTranscriptEventsSync } from "./session-accessor.sqlite-read.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";

async function seedScope(state: { statePath(name: string): string }, sessionId: string) {
  const scope = {
    agentId: "main",
    sessionId,
    sessionKey: `agent:main:${sessionId}`,
    storePath: state.statePath("transcript.sqlite"),
  };
  await upsertSessionEntryCore(scope, { sessionId, updatedAt: 1 });
  return scope;
}

it("streams long full-fidelity contexts and closes early readers", () =>
  withOpenClawTestState({ label: "context-payload-cursors" }, async (state) => {
    const scope = await seedScope(state, "cursors");
    const messages = Array.from({ length: 820 }, (_, index) => ({
      role: "user" as const,
      content: `Question ${index}`,
      timestamp: index,
    }));
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      ...messages.map((message, index) => ({
        type: "message",
        id: `entry-${index}`,
        parentId: index ? `entry-${index - 1}` : null,
        message,
      })),
    ]);
    expect(readSessionTranscriptContextMessages(scope, (context) => [...context])).toEqual(
      messages,
    );
    await appendTranscriptEvent(scope, {
      type: "custom",
      id: "bad-placement",
      parentId: "entry-819",
      customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
      data: { afterEntryId: "entry-819", resultEntryIds: ["missing-result"] },
    });
    let retained: Iterator<unknown> | undefined;
    readSessionTranscriptContextMessages(scope, (context) => {
      retained = context[Symbol.iterator]();
      expect(retained.next().value).toEqual(messages[0]);
    });
    expect(retained?.next().done).toBe(true);
    expect(readSessionTranscriptContextMessages(scope, (context) => [...context])).toEqual(
      messages,
    );
  }));

it("keeps later reads working when a background-result placement payload is unavailable", () =>
  withOpenClawTestState({ label: "dangling-placement-recovery" }, async (state) => {
    const scope = await seedScope(state, "dangling");
    const manager = await SessionManager.openAsync(scope);
    let lastEntryId: string | undefined;
    for (const [index, content] of ["First", "Second", "Third"].entries()) {
      const entryId = await manager.appendMessageAsync(
        makeAgentUserMessage({ content, timestamp: index + 1 }),
      );
      assert(entryId);
      lastEntryId = entryId;
    }
    await manager.appendCustomEntryAsync(BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE, {
      afterEntryId: lastEntryId ?? null,
      resultEntryIds: ["never-persisted-result"],
    });
    const finalEntryId = await manager.appendMessageAsync(
      makeAgentUserMessage({ content: "Continue", timestamp: 4 }),
    );
    assert(finalEntryId);
    const expectedRoles = ["user", "user", "user", "user"];
    const full = readSessionTranscriptContextMessages(scope, (context) => [...context]);
    expect(full.map((message) => message.role)).toEqual(expectedRoles);
    const bounded = await SessionManager.openBoundedAsync(scope, {
      maxBytes: 16384,
      maxEvents: 10,
    });
    expect(bounded.buildSessionContext().messages.map(({ role }) => role)).toEqual(expectedRoles);
    expect(
      (await SessionManager.openModelContextAsync(scope)).buildSessionContext().messages,
    ).toHaveLength(4);
    expect(
      (await SessionManager.openModelContextAsync(scope)).buildSessionContext().messages,
    ).toHaveLength(4);
  }));

it("reports an unavailable background-result placement on the synchronous read paths", () =>
  withOpenClawTestState({ label: "dangling-placement-reporting" }, async (state) => {
    const scope = await seedScope(state, "dangling-reporting");
    const manager = await SessionManager.openAsync(scope);
    const entryId = await manager.appendMessageAsync(
      makeAgentUserMessage({ content: "First", timestamp: 1 }),
    );
    assert(entryId);
    await manager.appendCustomEntryAsync(BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE, {
      afterEntryId: entryId,
      resultEntryIds: ["never-persisted-result"],
    });
    await manager.appendMessageAsync(makeAgentUserMessage({ content: "Second", timestamp: 2 }));
    await waitForSessionTranscriptProjection(scope);
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    try {
      readSessionTranscriptContextMessages(scope, (context) => [...context]);
      readSessionTranscriptBoundedActiveContextCore(scope, {
        maxBytes: 16384,
        maxEvents: 10,
      });
      const reports = warn.mock.calls
        .map(([record]) => record as { event?: string })
        .filter((record) => record?.event === "background-result-placement-unavailable");
      expect(reports.length).toBeGreaterThanOrEqual(2);
      for (const report of reports) {
        expect(report).toEqual({
          event: "background-result-placement-unavailable",
          resultEntryIdHash: redactIdentifier("never-persisted-result"),
        });
      }
    } finally {
      warn.mockRestore();
    }
  }));

it("keeps a valid placed result reachable across an injected compaction and an omitted parent", () =>
  withOpenClawTestState({ label: "bounded-placed-result" }, async (state) => {
    const scope = await seedScope(state, "bounded-placement");
    const manager = await SessionManager.openAsync(scope);
    const result = makeAgentAssistantMessage({
      provider: "openclaw",
      model: "automation-result",
      content: [{ type: "text", text: "Deferred result" }],
    });
    const pending = { ...result, excludeFromContext: true, openclawModelPlacement: "pending" };
    const id = await manager.appendMessageAsync(pending);
    const kept = await manager.appendMessageAsync(
      makeAgentUserMessage({ content: "Question", timestamp: 1 }),
    );
    assert(id && kept);
    await manager.appendCompactionAsync("Summary", kept, 100);
    await manager.appendCustomEntryAsync(BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE, {
      afterEntryId: kept,
      resultEntryIds: ["missing", id, id],
    });
    const next = makeAgentUserMessage({ content: "Continue", timestamp: 2 });
    await manager.appendMessageAsync(next);
    await waitForSessionTranscriptProjection(scope);

    const limits = { maxBytes: 16384, maxEvents: 2 };
    const snapshot = readSessionTranscriptBoundedActiveContextCore(scope, limits);
    expect(snapshot.opaqueParents.get(kept)).toBe(id);
    const bounded = await SessionManager.openBoundedAsync(scope, limits);
    expect(bounded.getBranch().some((entry) => entry.id === id)).toBe(true);
    expect(bounded.buildSessionContext().messages).toEqual([
      expect.objectContaining({ role: "compactionSummary", summary: "Summary" }),
      result,
      next,
    ]);
    expect(manager.getEntry(id)).toMatchObject({ message: pending });
  }));

it("retains accepted background artifacts across bounded placement and compaction without rewriting legacy history", () =>
  withOpenClawTestState({ label: "background-result-placement" }, async (state) => {
    const scope = await seedScope(state, "placement");
    const manager = await SessionManager.openAsync(scope);
    const legacy = makeAgentAssistantMessage({
      provider: "openclaw",
      model: "automation-result",
      content: [{ type: "text", text: "Legacy result" }],
    });
    await manager.appendMessageAsync(legacy);
    const pending = {
      ...legacy,
      content: [{ type: "text" as const, text: "Deferred result" }],
      excludeFromContext: true,
      openclawModelPlacement: "pending",
    };
    const resultId = await manager.appendMessageAsync(pending);
    assert(resultId);
    const signed = makeAgentAssistantMessage({
      content: [{ type: "text", text: "Provider output" }],
    });
    const afterEntryId = await manager.appendMessageAsync(signed);
    assert(afterEntryId);
    for (const round of [0, 1]) {
      for (const limits of [undefined, { maxBytes: 16384, maxEvents: 1 }]) {
        const recovered = await SessionManager.openModelContextAsync(scope, { limits });
        const artifact = recovered.getEntry(resultId);
        assert(artifact?.type === "message");
        expect(artifact.message).toEqual(pending);
        expect(recovered.buildSessionContext().messages).toEqual(
          limits ? [signed] : [legacy, signed],
        );
      }
      if (round === 0) {
        // An ordinary append refreshes the warm navigation cache before recovery places the result.
        await manager.appendCustomEntryAsync("recovery-checkpoint", {});
      }
    }
    const before = JSON.stringify(loadTranscriptEventsSync(scope));
    const bounded = await SessionManager.openBoundedAsync(scope, { maxBytes: 16384, maxEvents: 2 });
    expect(bounded.getBranch().some((entry) => entry.id === resultId)).toBe(true);
    expect(bounded.buildSessionContext().messages).toEqual([signed]);
    expect((await SessionManager.openAsync(scope)).buildSessionContext().messages).toEqual([
      legacy,
      signed,
    ]);
    expect(JSON.stringify(loadTranscriptEventsSync(scope))).toBe(before);
    const marker = await manager.appendCustomEntryAsync(BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE, {
      afterEntryId,
      resultEntryIds: [resultId],
    });
    const next = { role: "user" as const, content: "Continue", timestamp: 1 };
    await manager.appendMessageAsync(next);
    const placed = { ...legacy, content: pending.content };
    for (const read of [
      () => SessionManager.openAsync(scope),
      () => SessionManager.openModelContextAsync(scope),
      () =>
        SessionManager.openModelContextAsync(scope, {
          limits: { maxBytes: 16384, maxEvents: 100 },
        }),
    ]) {
      expect((await read()).buildSessionContext().messages).toEqual([legacy, signed, placed, next]);
    }
    expect(readSessionTranscriptContextMessages(scope, (messages) => [...messages])).toEqual([
      legacy,
      signed,
      placed,
      next,
    ]);
    const tail = { maxBytes: 16384, maxEvents: 2 };
    // The second model-context read reuses the navigation cache after the source's physical row
    // left its retained suffix.
    for (const read of [
      () => SessionManager.openBoundedAsync(scope, tail),
      () => SessionManager.openModelContextAsync(scope, { limits: tail }),
      () => SessionManager.openModelContextAsync(scope, { limits: tail }),
    ]) {
      expect((await read()).buildSessionContext().messages).toEqual([placed, next]);
    }
    await manager.appendCompactionAsync("Earlier conversation", marker, 100);
    const compacted = (await SessionManager.openModelContextAsync(scope)).buildSessionContext()
      .messages;
    expect(compacted.slice(1)).toEqual([placed, next]);
    expect(readSessionTranscriptContextMessages(scope, (messages) => [...messages])).toEqual(
      compacted,
    );
    expect(
      JSON.stringify(loadTranscriptEventsSync(scope).slice(0, JSON.parse(before).length)),
    ).toBe(before);
  }));

it.each(["missing", "unknown"] as const)(
  "honors resets with %s identity facts when bounding background results",
  (identity) =>
    withOpenClawTestState({ label: `background-reset-${identity}` }, async (state) => {
      const scope = await seedScope(state, "placement");
      await SessionManager.openAsync(scope);
      await appendTranscriptMessage(scope, {
        eventId: "pending",
        message: {
          ...makeAgentAssistantMessage({
            provider: "openclaw",
            model: "automation-result",
            content: [{ type: "text", text: "Result before reset" }],
          }),
          excludeFromContext: true,
          openclawModelPlacement: "pending",
        },
      });
      await appendTranscriptEvent(scope, {
        type: "reset",
        id: identity === "unknown" ? "reset" : undefined,
        reason: "new",
      });
      await appendTranscriptMessage(scope, {
        eventId: "tail",
        message: { role: "user", content: "Later request", timestamp: 1 },
      });
      await waitForSessionTranscriptProjection(scope);
      if (identity === "unknown") {
        runOpenClawAgentWriteTransaction(
          ({ db }) => {
            const changed = db
              .prepare(
                "UPDATE transcript_event_identities SET event_type=NULL WHERE session_id=? AND event_id=?",
              )
              .run(scope.sessionId, "reset");
            expect(changed.changes).toBe(1);
          },
          toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
        );
      }
      const context = readSessionTranscriptBoundedActiveContextCore(scope, {
        maxBytes: 16_384,
        maxEvents: 1,
      });
      expect(context.events).toMatchObject([{ type: "session" }, { id: "tail" }]);
      expect(context.totalEvents).toBe(3);
    }),
);

it("keeps stored and subsequent model contexts detached from caller mutations", () =>
  withOpenClawTestState({ label: "model-context-payload-ownership" }, async (state) => {
    const scope = await seedScope(state, "payload-ownership");
    const manager = await SessionManager.openAsync(scope);
    const retainedId = await manager.appendMessageAsync({
      role: "user",
      content: "retained question",
      timestamp: 1,
    });
    assert(retainedId);
    const compactionId = await manager.appendCompactionAsync("earlier context", retainedId, 100);
    const latestId = await manager.appendMessageAsync({
      role: "user",
      content: "latest question",
      timestamp: 2,
    });
    const stored = JSON.stringify(loadTranscriptEventsSync(scope));
    const context = readSessionTranscriptModelContext(scope, undefined, {
      maxBytes: 8192,
      maxEvents: 2,
    });
    expect(context.events.slice(1)).toMatchObject([
      {
        type: "compaction",
        id: compactionId,
        parentId: null,
        firstKeptEntryId: compactionId,
        summary: "earlier context",
      },
      {
        type: "message",
        id: latestId,
        parentId: compactionId,
        message: { role: "user", content: "latest question", timestamp: 2 },
      },
    ]);
    const serialized = JSON.stringify(context);
    const message = context.events.at(-1);
    assert(message && typeof message === "object" && "message" in message);
    assert(message.message && typeof message.message === "object");
    Object.assign(message.message, { content: "caller mutation" });
    expect(
      JSON.stringify(
        readSessionTranscriptModelContext(scope, undefined, { maxBytes: 8192, maxEvents: 2 }),
      ),
    ).toBe(serialized);
    expect(JSON.stringify(loadTranscriptEventsSync(scope))).toBe(stored);
  }));
