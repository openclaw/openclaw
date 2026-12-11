import { afterEach, expect, it } from "vitest";
import { clearRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { ACTIVITY_SUMMARY_FORMAT_REVISION } from "../config/sessions/activity-summary.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  appendTranscriptEvent,
  loadTranscriptEvents,
  loadSessionEntryReadOnly,
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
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
import { readActivitySummarySource } from "./session-activity-summary-source.js";

afterEach(() => clearRuntimeConfigSnapshot());

it.each(["branch", "generation"] as const)(
  "rejects a turn recap after %s replacement without trusting message count",
  async (replacement) => {
    const fixture = await createActivityRecapSessionFixture();
    try {
      await messages(3);
      const storePath = resolveSessionStorePathCore(undefined, { agentId: scope.agentId });
      const service = createSessionActivitySummaries({ getConfig: () => ({}) });
      const completion = await service.beginCompletion(
        { ...target, storePath },
        loadSessionEntryReadOnly(scope),
        () => {},
      );
      const before = await readSessionTranscriptWatermarkAsync(scope);
      if (replacement === "branch") {
        await persistSessionTranscriptTurn(scope, {
          expectedSessionId: scope.sessionId,
          messages: [
            {
              eventId: "alternate-one",
              parentId: "message-0",
              message: { role: "assistant", content: "Alternative work." },
            },
            {
              eventId: "alternate-two",
              parentId: "alternate-one",
              message: { role: "user", content: "Continue the alternative." },
            },
          ],
          touchSessionEntry: false,
        });
      } else if (replacement === "generation") {
        await replaceTranscriptEvents(scope, await loadTranscriptEvents(scope));
      }
      await waitForSessionTranscriptProjection(scope);
      const after = await readSessionTranscriptWatermarkAsync(scope);
      if (replacement === "generation") {
        expect(after.generation).not.toBe(before.generation);
      } else {
        expect(after.generation).toBe(before.generation);
      }
      expect(completion).toBeDefined();
      const rejectedReply = {
        disposition: "silent" as const,
        activityRecap: "Discarded branch outcome must not become current.",
      };
      const result = await withSessionActor(
        { ...scope, storePath },
        { assertCurrent() {}, assertReadable() {} },
        async (actor) => {
          const authority = { assertCurrent() {}, authorize() {} };
          const current = actor.snapshot(authority) ?? (await actor.read(authority));
          expect(current.transcript.projection?.state?.activeMessageCount).toBe(3);
          return completion!.take(current, rejectedReply);
        },
      );
      expect(result).toBeUndefined();
      completion!.release();
    } finally {
      await waitForSessionTranscriptProjection(scope);
      await fixture.cleanup();
    }
  },
);

it("retains a compatible saved recap when rewinding newer unsummarized messages", async () => {
  const fixture = await createActivityRecapSessionFixture();
  try {
    await messages(2);
    const source = await readActivitySummarySource({ scope, assertCurrent() {} });
    const previous = {
      version: 1 as const,
      formatRevision: ACTIVITY_SUMMARY_FORMAT_REVISION,
      text: "Verified earlier work. Approval remains pending.",
      updatedAt: 1,
      sessionId: scope.sessionId,
      lifecycleRevision: "lifecycle-1",
      ...source!.watermark,
      leafEntryId: "message-1",
      coveredMessages: 2,
      totalMessages: 2,
      omittedContent: false,
    };
    await upsertSessionEntryCore(scope, { activitySummary: previous });
    await messages(1, 2);
    await appendTranscriptEvent(scope, {
      type: "leaf",
      id: "retain-recap-rewind",
      parentId: "message-2",
      targetId: "message-1",
    });
    await waitForSessionTranscriptProjection(scope);
    expect(loadSessionEntryReadOnly(scope)?.activitySummary).toEqual(previous);
    const service = createSessionActivitySummaries({ getConfig: () => ({}) });
    expect(await service.ensure(target, loadSessionEntryReadOnly(scope))).toMatchObject({
      text: previous.text,
    });
  } finally {
    await waitForSessionTranscriptProjection(scope);
    await fixture.cleanup();
  }
});

it("reads the latest committed recap when ensure receives an older entry", async () => {
  const fixture = await createActivityRecapSessionFixture();
  try {
    await messages(2);
    const source = await readActivitySummarySource({ scope, assertCurrent() {} });
    const previous = {
      version: 1 as const,
      formatRevision: ACTIVITY_SUMMARY_FORMAT_REVISION,
      text: "Earlier repair awaiting verification.",
      updatedAt: 1,
      sessionId: scope.sessionId,
      lifecycleRevision: "lifecycle-1",
      ...source!.watermark,
      leafEntryId: "message-1",
      coveredMessages: 2,
      totalMessages: 2,
      omittedContent: false,
    };
    await upsertSessionEntryCore(scope, { activitySummary: previous });
    const requestedEntry = loadSessionEntryReadOnly(scope)!;
    const latest = { ...previous, text: "Repair verified; approval pending.", updatedAt: 2 };
    await upsertSessionEntryCore(scope, { activitySummary: latest });
    const service = createSessionActivitySummaries({ getConfig: () => ({}) });
    expect(await service.ensure(target, requestedEntry)).toMatchObject({
      state: "current",
      text: latest.text,
      updatedAt: latest.updatedAt,
    });
    expect(loadSessionEntryReadOnly(scope)?.activitySummary).toEqual(latest);
  } finally {
    await waitForSessionTranscriptProjection(scope);
    await fixture.cleanup();
  }
});
