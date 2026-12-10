import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { ACTIVITY_SUMMARY_FORMAT_REVISION } from "../config/sessions/activity-summary.js";
import {
  appendTranscriptEvent,
  loadSessionEntryReadOnly,
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { withSessionActor } from "../config/sessions/session-actor-scope.js";
import { waitForSessionTranscriptProjection } from "../config/sessions/session-transcript-reconcile.js";
import { readSessionTranscriptWatermarkAsync } from "../config/sessions/session-transcript-watermark.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { sessionByKeyReadHandlers } from "./server-methods/sessions-read-by-key.js";
import { listSessions } from "./server-methods/sessions-read-cache.test-support.js";
import { gatewayConnect } from "./server/client-fixtures.test-support.js";
import { createSessionActivitySummaries } from "./session-activity-summaries.js";
import { recapRpc } from "./session-activity-summaries.test-support.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import { watchRowFacts } from "./session-row-projection.read-fixture.test-support.js";
import {
  requestSessionRow,
  withSessionRowProjectionState,
} from "./session-row-projection.test-support.js";

it("validates legacy recap ancestry during first row preparation and retains only matching proof", async () => {
  await withSessionRowProjectionState(async (create, state, cleanup) => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const target = { key: "agent:main:recap-compatibility", agentId: "main" };
    const scope = {
      ...target,
      sessionKey: target.key,
      sessionId: "legacy-recap",
      env: state.env,
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const message = (eventId: string, parentId: string | null, role: "user" | "assistant") =>
      persistSessionTranscriptTurn(scope, {
        messages: [{ eventId, parentId, message: { role, content: eventId } }],
        touchSessionEntry: false,
      });
    await message("root", null, "user");
    const rootWatermark = await readSessionTranscriptWatermarkAsync(scope);
    await message("discarded", "root", "assistant");
    const discardedWatermark = await readSessionTranscriptWatermarkAsync(scope);
    await appendTranscriptEvent(scope, {
      type: "leaf",
      id: "legacy-rewind",
      parentId: "discarded",
      targetId: "root",
    });
    await waitForSessionTranscriptProjection(scope);
    await message("current", "root", "assistant");
    expect((await readSessionTranscriptWatermarkAsync(scope)).generation).toBe(
      discardedWatermark.generation,
    );
    const incompatible = {
      version: 1 as const,
      formatRevision: ACTIVITY_SUMMARY_FORMAT_REVISION,
      text: "Discarded outcome must not appear.",
      updatedAt: 1,
      sessionId: scope.sessionId,
      ...discardedWatermark,
      leafEntryId: "discarded",
      coveredMessages: 2,
      totalMessages: 2,
      omittedContent: false,
    };
    await upsertSessionEntryCore(scope, { activitySummary: incompatible });
    await withSessionActor(scope, { assertCurrent() {}, assertReadable() {} }, async (actor) => {
      const snapshot = await actor.read({ assertCurrent() {}, authorize() {} });
      expect(snapshot.transcript.projection?.state?.activeMessageCount).toBe(2);
    });
    let rowReads = 0;
    cleanup.use(
      watchRowFacts((owner) => async (input) => {
        rowReads++;
        return owner.readRowFacts(input);
      }),
    );
    const projection = await create({ cfg, modelCatalog: [] });
    const context = createDirectChatContext({
      getRuntimeConfig: () => cfg,
      sessionActivitySummaries: createSessionActivitySummaries({ getConfig: () => cfg }),
    });
    bindSessionRowProjection(context, () => projection);
    const client = { connect: gatewayConnect(["operator.admin"]) };
    const expectViews = async (text: string | undefined, readContext = context) => {
      const listed = await listSessions({
        client,
        context: readContext,
        request: { includeActivitySummary: true },
      });
      const row = listed.sessions.find((entry) => entry.key === target.key);
      expect(row).toBeDefined();
      expect(row?.activitySummary?.text).toBe(text);
      const respond = vi.fn();
      await requestSessionRow(
        sessionByKeyReadHandlers["sessions.describe"]!,
        readContext,
        "sessions.describe",
        { key: target.key },
        respond,
        client,
      );
      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ session: expect.any(Object) }),
      );
      const payload: unknown = respond.mock.calls[0]?.[1];
      if (
        !isRecord(payload) ||
        !isRecord(payload.session) ||
        !isRecord(payload.session.activitySummary)
      ) {
        throw new Error("Expected described recap state");
      }
      expect(payload.session.activitySummary.text).toBe(text);
    };
    await expectViews(undefined);
    const rpc = recapRpc("sessions.activitySummary.ensure", context, "legacy-recap", client);
    await rpc.invoke({ sessions: [target] });
    expect(rpc.respond).toHaveBeenCalledWith(true, {
      sessions: [{ ...target, activitySummary: { state: "unavailable", canEnsure: false } }],
    });
    const initialReads = rowReads;
    await expectViews(undefined);
    expect(rowReads).toBe(initialReads);
    await upsertSessionEntryCore(scope, { label: "Legacy metadata only" });
    await expectViews(undefined);
    expect(rowReads).toBe(initialReads);
    const compatible = {
      ...incompatible,
      ...rootWatermark,
      text: "Earlier requested work remains pending.",
      leafEntryId: "root",
      coveredMessages: 1,
      totalMessages: 1,
    };
    await upsertSessionEntryCore(scope, { activitySummary: compatible });
    await expectViews(compatible.text);
    const provenReads = rowReads;
    await upsertSessionEntryCore(scope, { label: "Metadata only" });
    await expectViews(compatible.text);
    expect(rowReads).toBe(provenReads);
    await message("continued", "current", "assistant");
    await expectViews(compatible.text);
    expect(rowReads).toBe(provenReads);
    rpc.respond.mockClear();
    await rpc.invoke({ sessions: [target] });
    expect(rpc.respond).toHaveBeenCalledWith(true, {
      sessions: [
        {
          ...target,
          activitySummary: expect.objectContaining({
            text: compatible.text,
            state: "stale",
            canEnsure: false,
          }),
        },
      ],
    });
    await upsertSessionEntryCore(scope, {
      activitySummary: {
        ...compatible,
        text: incompatible.text,
        leafEntryId: incompatible.leafEntryId,
      },
    });
    await expectViews(undefined);
    await upsertSessionEntryCore(scope, {
      activitySummary: { ...compatible, leafEntryId: null, coveredMessages: 0, totalMessages: 2 },
    });
    await expectViews(compatible.text);
    await waitForSessionTranscriptProjection(scope);

    await upsertSessionEntryCore(scope, { activitySummary: compatible });
    const coldStorage = await import("../config/sessions/session-cold-storage.js");
    const { readSessionColdTranscript } =
      await import("../config/sessions/session-cold-storage-state.js");
    const { openOpenClawAgentDatabase } = await import("../state/openclaw-agent-db.js");
    const { executeSqliteQuerySync, getNodeSqliteKysely } = await import("../infra/kysely-sync.js");
    {
      using clock = vi.spyOn(Date, "now");
      clock.mockReturnValue(Date.now() + 60 * 86_400_000);
      await expect(
        coldStorage.runSessionColdStorageMaintenance({
          config: {
            ...cfg,
            session: { maintenance: { coldStorage: { enabled: true, afterDays: 30 } } },
          },
        }),
      ).resolves.toEqual({ archivedTranscripts: 1, externalizedTranscripts: 0 });
    }
    projection.dispose();
    const database = openOpenClawAgentDatabase(scope);
    const archive = readSessionColdTranscript(database.db, scope.sessionId);
    expect(archive).toBeDefined();
    const payloadMarkers = () =>
      executeSqliteQuerySync(
        database.db,
        getNodeSqliteKysely<DB>(database.db)
          .selectFrom("transcript_events")
          .select(["seq", "event_json", "event_zstd"])
          .where("session_id", "=", scope.sessionId)
          .where("message_role", "in", ["user", "assistant"])
          .orderBy("seq"),
      ).rows;
    const coldPayloads = payloadMarkers();
    expect(coldPayloads.length).toBeGreaterThan(0);
    for (const row of coldPayloads) {
      expect(row.event_json).toBeNull();
      expect(row.event_zstd).toBeNull();
    }
    await withSessionActor(scope, { assertCurrent() {}, assertReadable() {} }, async (actor) => {
      const snapshot = await actor.read({ assertCurrent() {}, authorize() {} });
      expect(snapshot.transcript.projection).toMatchObject({
        cold: true,
        hasUnclassified: false,
        state: { needsRebuild: false },
      });
      expect(snapshot.transcript.projection?.state?.indexedSeq).toBe(
        snapshot.transcript.projection?.latestSeq,
      );
    });
    using restoration = vi.spyOn(coldStorage, "restoreSessionColdTranscript");
    for (const leafEntryId of [
      compatible.leafEntryId,
      incompatible.leafEntryId,
      "missing-cold-leaf",
    ]) {
      if (leafEntryId !== compatible.leafEntryId) {
        await upsertSessionEntryCore(scope, {
          activitySummary: { ...compatible, leafEntryId },
        });
      }
      const beforeRead = loadSessionEntryReadOnly(scope);
      const readsBeforeCold = rowReads;
      const coldProjection = await create({ cfg, modelCatalog: [] });
      const coldContext = createDirectChatContext({
        getRuntimeConfig: () => cfg,
        sessionActivitySummaries: createSessionActivitySummaries({ getConfig: () => cfg }),
      });
      bindSessionRowProjection(coldContext, () => coldProjection);
      const expectedText = leafEntryId === compatible.leafEntryId ? compatible.text : undefined;
      await expectViews(expectedText, coldContext);
      expect(rowReads).toBeGreaterThan(readsBeforeCold);
      const coldRpc = recapRpc(
        "sessions.activitySummary.ensure",
        coldContext,
        "cold-recap",
        client,
      );
      await coldRpc.invoke({ sessions: [target] });
      expect(coldRpc.respond).toHaveBeenCalledWith(true, {
        sessions: [
          {
            ...target,
            activitySummary:
              expectedText === undefined
                ? { state: "unavailable", canEnsure: false }
                : expect.objectContaining({ text: expectedText, state: "stale", canEnsure: false }),
          },
        ],
      });
      expect(restoration).not.toHaveBeenCalled();
      expect(readSessionColdTranscript(database.db, scope.sessionId)).toEqual(archive);
      expect(payloadMarkers()).toEqual(coldPayloads);
      expect(loadSessionEntryReadOnly(scope)).toEqual(beforeRead);
      coldProjection.dispose();
    }
  });
});
