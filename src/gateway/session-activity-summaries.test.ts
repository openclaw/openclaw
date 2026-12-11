import { afterEach, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { ACTIVITY_SUMMARY_FORMAT_REVISION } from "../config/sessions/activity-summary.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  appendTranscriptEvent,
  loadSessionEntryReadOnly,
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { withSessionActor } from "../config/sessions/session-actor-scope.js";
import { waitForSessionTranscriptProjection } from "../config/sessions/session-transcript-reconcile.js";
import { readSessionTranscriptWatermarkAsync } from "../config/sessions/session-transcript-watermark.js";
import { createSessionActivitySummaries } from "./session-activity-summaries.js";
import {
  createActivityRecapSessionFixture,
  messages,
  scope,
  target,
} from "./session-activity-summaries.test-support.js";
import * as activitySource from "./session-activity-summary-source.js";
import { readActivitySummarySource } from "./session-activity-summary-source.js";

afterEach(() => clearRuntimeConfigSnapshot());

it("reads an existing recap without a utility model and supplies cumulative turn context", async () => {
  const state = await createActivityRecapSessionFixture();
  try {
    await messages(2);
    const source = await readActivitySummarySource({ scope, assertCurrent() {} });
    expect(source).toBeDefined();
    const previous = {
      version: 1 as const,
      formatRevision: ACTIVITY_SUMMARY_FORMAT_REVISION,
      text: "Implemented the repair. Approval is still pending.",
      updatedAt: 1,
      sessionId: scope.sessionId,
      lifecycleRevision: "lifecycle-1",
      generation: source!.watermark.generation,
      maxSeq: source!.watermark.maxSeq,
      leafEntryId: source!.snapshot.activeLeafEntryId ?? null,
      coveredMessages: 2,
      totalMessages: 2,
      omittedContent: false,
    };
    await upsertSessionEntryCore(scope, { activitySummary: previous });
    const service = createSessionActivitySummaries({ getConfig: () => ({}) });
    expect(await service.ensure(target, loadSessionEntryReadOnly(scope))).toMatchObject({
      text: previous.text,
      state: "current",
    });
    await messages(1, 2);
    let completion: Awaited<ReturnType<typeof service.beginCompletion>>;
    {
      using excerpt = vi
        .spyOn(activitySource, "readActivitySummarySourceFacts")
        .mockRejectedValue(new Error("normal turns must not prepare summary excerpts"));
      completion = await service.beginCompletion(
        { ...target, storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }) },
        loadSessionEntryReadOnly(scope),
        () => {},
      );
      expect(excerpt).not.toHaveBeenCalled();
    }
    expect(completion?.context).toContainEqual({
      kind: "conversation-data",
      text: `Previous cumulative Activity recap:\n${previous.text}`,
    });
    expect(completion?.context[0]?.kind).toBe("runtime-instruction");
    expect(Buffer.byteLength(completion!.context[0]!.text, "utf8")).toBeLessThanOrEqual(350);
    completion?.release();
    expect(await service.ensure(target, loadSessionEntryReadOnly(scope))).toMatchObject({
      text: previous.text,
      state: "stale",
    });
    expect(loadSessionEntryReadOnly(scope)?.activitySummary).toEqual(previous);
    await upsertSessionEntryCore(scope, {
      activitySummary: { ...previous, formatRevision: 2, omittedContent: true, coveredMessages: 1 },
    });
    const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
    const refreshed = await service.beginCompletion(
      { ...target, storePath },
      loadSessionEntryReadOnly(scope),
      () => {},
    );
    const refreshedReply = {
      disposition: "silent" as const,
      activityRecap: "Retained the repair and pending approval.",
    };
    const omission = await withSessionActor(
      { ...scope, storePath },
      { assertCurrent() {}, assertReadable() {} },
      async (actor) => {
        const authority = { assertCurrent() {}, authorize() {} };
        return (
          await refreshed?.take(
            actor.snapshot(authority) ?? (await actor.read(authority)),
            refreshedReply,
          )
        )?.omittedContent;
      },
    );
    expect(omission).toBe(false);
    refreshed?.release();
    const watermark = await readSessionTranscriptWatermarkAsync(scope);
    for (const append of [
      () =>
        persistSessionTranscriptTurn(scope, {
          expectedSessionId: scope.sessionId,
          messages: [
            {
              eventId: "recap-divergent-branch",
              parentId: "message-0",
              message: { role: "assistant", content: "Alternative branch outcome." },
            },
          ],
          touchSessionEntry: false,
        }),
      () =>
        appendTranscriptEvent(scope, {
          type: "leaf",
          id: "recap-rewind",
          parentId: "message-0",
          targetId: "message-0",
        }),
    ]) {
      await upsertSessionEntryCore(scope, { activitySummary: previous });
      const activityBefore = loadSessionEntryReadOnly(scope)?.updatedAt;
      await append();
      expect((await readSessionTranscriptWatermarkAsync(scope)).generation).toBe(
        watermark.generation,
      );
      const rewound = loadSessionEntryReadOnly(scope);
      expect(rewound?.updatedAt).toBe(activityBefore);
      expect(rewound?.activitySummary).toEqual(previous);
      expect(await service.ensure(target, rewound)).toEqual({
        state: "unavailable",
      });
    }
  } finally {
    try {
      await waitForSessionTranscriptProjection(scope);
    } finally {
      await state.cleanup();
    }
  }
});

it("keeps the explicitly selected agent for an unqualified session completion", async () => {
  const cfg = { agents: { entries: { main: {}, other: {} } } };
  const fixture = await createActivityRecapSessionFixture(cfg);
  const selected = { agentId: "other", sessionKey: "global", sessionId: "selected-agent-recap" };
  try {
    await upsertSessionEntryCore(selected, { sessionId: selected.sessionId, updatedAt: 1 });
    await persistSessionTranscriptTurn(selected, {
      messages: [
        {
          eventId: "selected-request",
          message: { role: "user", content: "Verify the requested work." },
        },
      ],
      touchSessionEntry: false,
    });
    const storePath = resolveSessionStorePathCore(undefined, { agentId: selected.agentId });
    const service = createSessionActivitySummaries({ getConfig: () => cfg });
    const completion = await service.beginCompletion(
      { key: selected.sessionKey, agentId: selected.agentId, storePath },
      loadSessionEntryReadOnly(selected),
      () => {},
    );
    expect(completion).toBeDefined();
    await persistSessionTranscriptTurn(selected, {
      messages: [
        {
          eventId: "selected-answer",
          parentId: "selected-request",
          message: { role: "assistant", content: "Verified the requested work." },
        },
      ],
      touchSessionEntry: false,
    });
    const completedReply = {
      disposition: "silent" as const,
      activityRecap: "Verified the requested work. Approval remains pending.",
    };
    const recap = await withSessionActor(
      { ...selected, storePath },
      { assertCurrent() {}, assertReadable() {} },
      async (actor) => {
        const authority = { assertCurrent() {}, authorize() {} };
        return completion!.take(
          actor.snapshot(authority) ?? (await actor.read(authority)),
          completedReply,
        );
      },
    );
    expect(recap).toMatchObject({
      sessionId: selected.sessionId,
      text: "Verified the requested work. Approval remains pending.",
    });
    completion!.release();
  } finally {
    await waitForSessionTranscriptProjection(selected);
    await fixture.cleanup();
  }
});
