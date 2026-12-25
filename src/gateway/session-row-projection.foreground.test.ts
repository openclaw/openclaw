import { symlinkSync } from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { ACTIVITY_SUMMARY_FORMAT_REVISION } from "../config/sessions/activity-summary.js";
import { updateSessionEntry } from "../config/sessions/session-accessor.entry-mutation.js";
import * as sessions from "../config/sessions/session-accessor.js";
import {
  bindPreparedSessionEntryPublication,
  readPreparedSessionEntryChange,
} from "../config/sessions/session-accessor.sqlite-entry-cache-publication.js";
import { projectSessionSharingEntry } from "../config/sessions/session-accessor.sqlite-entry-cache.types.js";
import {
  addSessionMember,
  removeSessionMember,
} from "../config/sessions/session-sharing-store.native.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { emitSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import {
  openOpenClawAgentDatabase,
  resolveOpenClawAgentSqlitePath,
} from "../state/openclaw-agent-db.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { gatewayWithRole } from "./operator-role.test-support.js";
import { sessionByKeyReadHandlers } from "./server-methods/sessions-read-by-key.js";
import {
  identifiedClient,
  listSessions,
  requestContext,
} from "./server-methods/sessions-read-cache.test-support.js";
import { gatewayConnect } from "./server/client-fixtures.test-support.js";
import { withPreparedEventRow } from "./session-event-prepared-row.js";
import {
  clearStoredSessionRowTranscriptForTest,
  observeSessionRowBackfill,
} from "./session-row-backfill.test-support.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import * as relations from "./session-row-projection-ancestors.js";
import * as records from "./session-row-projection-record.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import { watchRowFacts as observeRowFacts } from "./session-row-projection.read-fixture.test-support.js";
import {
  requestSessionRow,
  seedProjectionRow,
  withSessionRowProjectionState,
} from "./session-row-projection.test-support.js";
import { listProjectedSessions } from "./session-utils-list.js";

afterEach(() => {
  vi.restoreAllMocks();
  resetGatewayWorkAdmission();
});

const cfg = { agents: { entries: { main: {} } } };
async function seedPreview(sessionId: string, content: string, config?: OpenClawConfig) {
  const scope = { agentId: "main", sessionKey: `agent:main:${sessionId}`, sessionId };
  sessions.replaceSessionEntrySync(scope, { sessionId, updatedAt: 1 });
  await sessions.persistSessionTranscriptTurn(scope, {
    ...(config ? { config } : {}),
    messages: [{ message: { role: "user", content } }],
    touchSessionEntry: false,
    updateMode: "none",
  });
  return { scope, query: { agentId: scope.agentId, key: scope.sessionKey } };
}
const snapshot = (
  projection: SessionRowProjection,
  query: Parameters<SessionRowProjection["snapshot"]>[0],
) => projection.snapshot(query, { includeLastMessage: true }).row;
const preview = (...args: Parameters<typeof snapshot>) => snapshot(...args)?.lastMessagePreview;

function observeLinkedWork() {
  const work = { calls: 0, visits: 0, keys: new Map<string, number>() };
  let counting = false;
  const createRelations = relations.createSessionRowRelationReads;
  const spy = vi.spyOn(relations, "createSessionRowRelationReads").mockImplementation((owner) => {
    const get = owner.rows.get.bind(owner.rows);
    owner.rows.get = (id) => {
      const row = get(id);
      if (counting) {
        work.visits++;
        if (row) {
          work.keys.set(row.key, (work.keys.get(row.key) ?? 0) + 1);
        }
      }
      return row;
    };
    const read = createRelations(owner);
    const pending = read.pendingLinkedRows;
    read.pendingLinkedRows = function* (...args) {
      work.calls++;
      counting = true;
      try {
        yield* pending(...args);
      } finally {
        counting = false;
      }
    };
    return read;
  });
  return { work, [Symbol.dispose]: () => spy.mockRestore() };
}

it("keeps pending link preparation flat as unrelated dirty rows grow", async () => {
  for (const size of [8, 2_048]) {
    await withSessionRowProjectionState(async (create) => {
      const config = {
        agents: { ownership: "explicit", entries: { main: {}, other: {} } },
      } as const;
      setRuntimeConfigSnapshot(config);
      const { query } = seedProjectionRow("parent", { updatedAt: 2 });
      const child = seedProjectionRow("subagent:linked", { spawnedBy: query.key }, "other");
      for (let index = 0; index < size; index++) {
        seedProjectionRow(`unrelated-${index}`, {}, "other");
      }
      using observed = observeLinkedWork();
      const { work } = observed;
      const projection = await create({ cfg: config, modelCatalog: [] });
      const context = bindSessionRowProjection(requestContext(config), () => projection);
      await projection.ensureMaterialized();
      await projection.withSelectionPreparation(async () => {
        sessionChanges.emit({ all: true, scope: { agentId: "other" } });
        expect(projection.dirtyRowCount).toBe(size + 1);
        for (let sample = 0; sample < 5; sample++) {
          work.calls = work.visits = 0;
          const { sessions: rows } = await listSessions({
            client: { connect: gatewayConnect(["operator.admin"]) },
            context,
            request: { agentId: "main", rowMode: "sidebar", limit: 1 },
          });
          expect(rows.map((row) => [row.key, row.childSessions])).toEqual([
            [query.key, [child.query.key]],
          ]);
          expect(work.calls).toBeGreaterThan(0);
          expect(work.calls).toBeLessThanOrEqual(2);
          expect(
            work.visits,
            `${size} unrelated dirty rows, sample ${sample + 1}`,
          ).toBeLessThanOrEqual(work.calls * 3);
          work.calls = work.visits = 0;
          const respond = vi.fn();
          await requestSessionRow(
            sessionByKeyReadHandlers["sessions.describe"]!,
            context,
            "sessions.describe",
            { key: query.key },
            respond,
          );
          expect(respond).toHaveBeenCalledWith(
            true,
            expect.objectContaining({ session: expect.objectContaining({ key: query.key }) }),
          );
          expect([work.calls, work.visits]).toEqual([0, 0]);
          work.calls = work.visits = 0;
          const published = vi.fn();
          await withPreparedEventRow(projection, query, published);
          expect(published).toHaveBeenCalledExactlyOnceWith(
            expect.anything(),
            [],
            expect.objectContaining({ key: query.key }),
          );
          expect([work.calls, work.visits]).toEqual([0, 0]);
        }
      });
    }, true);
  }
});

it("prepares a dirty descendant without visiting its prepared siblings", async () => {
  await withSessionRowProjectionState(async (create) => {
    const config = {
      agents: { ownership: "explicit", entries: { main: {}, other: {} } },
    } as const;
    setRuntimeConfigSnapshot(config);
    const { query } = seedProjectionRow("parent", { updatedAt: 2 });
    const middle = seedProjectionRow("subagent:middle", { spawnedBy: query.key }, "other");
    const child = seedProjectionRow("subagent:child", { spawnedBy: middle.query.key }, "other");
    const siblings = Array.from({ length: 256 }, (_, index) =>
      seedProjectionRow(`subagent:sibling-${index}`, { spawnedBy: query.key }, "other"),
    );
    const unrelatedRoot = seedProjectionRow("unrelated", {}, "other");
    const unrelatedParent = seedProjectionRow(
      "subagent:unrelated-parent",
      { spawnedBy: unrelatedRoot.query.key },
      "other",
    );
    const unrelatedChildren = Array.from({ length: 16 }, (_, index) =>
      seedProjectionRow(
        `subagent:unrelated-child-${index}`,
        { spawnedBy: unrelatedParent.query.key },
        "other",
      ),
    );
    using observed = observeLinkedWork();
    const projection = await create({ cfg: config, modelCatalog: [] });
    const context = bindSessionRowProjection(requestContext(config), () => projection);
    const client = { connect: gatewayConnect(["operator.admin"]) };
    const request = { agentId: "main", rowMode: "sidebar" as const, limit: 1 };
    await projection.ensureMaterialized();
    const readKeys = new Set<string>();
    observeRowFacts((worker) => async (input) => {
      for (const key of input.sessionKeys ?? []) {
        readKeys.add(key);
      }
      return worker.readRowFacts(input);
    });
    await projection.withSelectionPreparation(async () => {
      for (const pending of [child, ...unrelatedChildren]) {
        sessionChanges.emit({
          agentId: pending.query.agentId,
          sessionKey: pending.query.key,
          storePath: resolveOpenClawAgentSqlitePath({ agentId: pending.query.agentId }),
          factsInvalidated: true,
        });
      }
      const { sessions: rows } = await listSessions({ client, context, request });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.key).toBe(query.key);
      expect(rows[0]?.childSessions).toEqual(
        [middle, ...siblings].map((descendant) => descendant.query.key).toSorted(),
      );
      expect(readKeys.has(child.query.key)).toBe(true);
      expect(siblings.filter((sibling) => observed.work.keys.has(sibling.query.key))).toEqual([]);
      const unrelatedRootVisits = observed.work.keys.get(unrelatedRoot.query.key) ?? 0;
      expect(unrelatedRootVisits).toBeGreaterThan(0);
      expect(unrelatedRootVisits).toBeLessThanOrEqual(observed.work.calls);
    });
  }, true);
});

it("prepares a sidebar page's linked child from another agent before disclosure", ({ signal }) =>
  withSessionRowProjectionState(async (create) => {
    const config: OpenClawConfig = {
      agents: { ownership: "explicit", entries: { main: {}, other: {} } },
      gateway: gatewayWithRole("guest", {
        agents: "*",
        scopes: ["operator.read"],
        sessions: { others: "invited" },
      }),
    };
    setRuntimeConfigSnapshot(config);
    const viewer = ensureProfileForEmail("viewer@linked.test");
    const owner = ensureProfileForEmail("owner@linked.test");
    const parent = { agentId: "main", sessionKey: "agent:main:parent" };
    const nextParent = { agentId: "main", sessionKey: "agent:main:next-parent" };
    const child = { agentId: "other", sessionKey: "agent:other:subagent:child" };
    sessions.replaceSessionEntrySync(parent, {
      sessionId: "parent",
      updatedAt: 1,
      createdActor: { type: "human", source: "profile", id: viewer.id },
    });
    sessions.replaceSessionEntrySync(nextParent, {
      sessionId: "next-parent",
      updatedAt: 2,
      createdActor: { type: "human", source: "profile", id: viewer.id },
    });
    sessions.replaceSessionEntrySync(child, {
      sessionId: "child",
      updatedAt: 1,
      createdActor: { type: "human", source: "profile", id: owner.id },
    });
    addSessionMember(child, { identityId: viewer.id, addedBy: owner.id, addedAt: 1 });
    const projection = await create({ cfg: config, modelCatalog: [] });
    const client = identifiedClient(viewer.id);
    const list = () =>
      listProjectedSessions({
        projection,
        client,
        opts: {
          source: "sidebar",
          rowMode: "sidebar",
          configuredAgentsOnly: true,
          agentId: parent.agentId,
          limit: 200,
        },
      });
    const children = (result: Awaited<ReturnType<typeof list>>, key = parent.sessionKey) =>
      result.sessions.find((row) => row.key === key)?.childSessions;
    await projection.ensureMaterialized();
    expect(children(await list())).toBeUndefined();
    await projection.withSelectionPreparation(async () => {
      const stop = sessionChanges.subscribeFacts((change) => {
        if (!("sessionKey" in change) || change.sessionKey !== child.sessionKey) {
          return;
        }
        const prepared = readPreparedSessionEntryChange(change, child.sessionKey);
        if (prepared?.entry?.spawnedBy === parent.sessionKey) {
          bindPreparedSessionEntryPublication(change, {
            kind: "metadata",
            sharingChange: "changed",
            prepared: {
              source: prepared.source,
              entries: new Map(),
              sharing: new Map([[child.sessionKey, projectSessionSharingEntry(prepared.entry)]]),
            },
          });
        }
      });
      try {
        await updateSessionEntry(child, () => ({ spawnedBy: parent.sessionKey }));
      } finally {
        stop();
      }
      const pending = projection.capture({ agentId: child.agentId, key: child.sessionKey });
      expect(pending?.sharingEntry?.spawnedBy).toBe(parent.sessionKey);
      expect(pending?.storedEntry?.spawnedBy).toBeUndefined();
      expect(children(await list())).toEqual([child.sessionKey]);
    });
    expect(children(await list())).toEqual([child.sessionKey]);

    const gate = createEnteredGate();
    observeRowFacts((worker) => async (input) => {
      if (input.sessionKeys?.includes(child.sessionKey)) {
        await gate.hold();
      }
      return worker.readRowFacts(input);
    });
    const storePath = resolveOpenClawAgentSqlitePath({ agentId: child.agentId });
    sessionChanges.emit({ ...child, storePath, factsInvalidated: true });
    const reading = list();
    try {
      await gate.waitForEntry(reading, "Sidebar replied before linked read", signal);
      await updateSessionEntry(child, () => ({ spawnedBy: nextParent.sessionKey }));
      expect(removeSessionMember(child, viewer.id)).not.toBeNull();
    } finally {
      gate.release();
      await reading.catch(() => {});
    }
    const removed = await reading;
    expect(children(removed)).toBeUndefined();
    expect(children(removed, nextParent.sessionKey)).toBeUndefined();
    addSessionMember(child, { identityId: viewer.id, addedBy: owner.id, addedAt: 2 });
    const restored = await list();
    expect(children(restored)).toBeUndefined();
    expect(children(restored, nextParent.sessionKey)).toEqual([child.sessionKey]);
  }));

it("serves a legacy transcript preview from the page's exact read without a background publication", async () => {
  await withSessionRowProjectionState(async (create) => {
    setRuntimeConfigSnapshot(cfg);
    const { scope, query } = await seedPreview(
      "preview-exact-read",
      "Read-only transcript preview",
    );
    clearStoredSessionRowTranscriptForTest(scope);
    const stored = structuredClone(sessions.loadSessionEntry(scope));
    const publications = vi.spyOn(records, "publishTranscriptFields");
    const projection = await create({ cfg, modelCatalog: [] });
    const list = await listProjectedSessions({ projection, opts: { includeLastMessage: true } });
    expect(list.sessions[0]?.lastMessagePreview).toBe("Read-only transcript preview");
    expect(preview(projection, query)).toBe("Read-only transcript preview");
    const calls = publications.mock.calls.length;
    await nextTurn();
    await projection.ensureMaterialized();
    expect(publications.mock.calls.length).toBe(calls);
    expect(sessions.loadSessionEntry(scope)).toEqual(stored);
  });
});

it("retains transcript previews across metadata edits and consumes committed alias appends without reads", async () => {
  await withSessionRowProjectionState(async (create, state) => {
    setRuntimeConfigSnapshot(cfg);
    const { scope, query } = await seedPreview("metadata-preview", "Original preview", cfg);
    const storePath = resolveOpenClawAgentSqlitePath({ agentId: scope.agentId, env: state.env });
    const aliasDirectory = state.path("transcript-alias");
    symlinkSync(
      path.dirname(storePath),
      aliasDirectory,
      process.platform === "win32" ? "junction" : "dir",
    );
    const aliasPath = path.join(aliasDirectory, path.basename(storePath));
    openOpenClawAgentDatabase({ agentId: scope.agentId, path: aliasPath });
    const projection = await create({ cfg, modelCatalog: [] });

    await projection.ensureMaterialized();
    projection.describe(query);
    await listProjectedSessions({ projection, opts: { includeLastMessage: true } });
    for (let edit = 0; edit < 10; edit++) {
      await sessions.patchSessionEntryCore(scope, () => ({
        displayName: `Renamed ${edit}`,
        pinnedAt: edit % 2 === 0 ? edit + 1 : undefined,
        sidebarRoot: edit % 2 === 0 ? true : undefined,
        updatedAt: edit + 2,
      }));
      await projection.ensureMaterialized();
      await nextTurn();
      expect(snapshot(projection, query)).toMatchObject({
        displayName: `Renamed ${edit}`,
        sidebarRoot: edit % 2 === 0,
        lastMessagePreview: "Original preview",
      });
    }
    const reads = vi.fn();
    observeRowFacts((owner) => async (input) => {
      reads();
      return owner.readRowFacts(input);
    });
    const appended = observeSessionRowBackfill([scope.sessionKey]);
    const append = sessions.appendTranscriptMessageSync(
      { ...scope, storePath: aliasPath },
      { config: cfg, message: { role: "assistant", content: "Appended preview" } },
    );
    expect(append).toMatchObject({ ok: true, value: { appended: true } });
    const aliasQuery = { ...query, storePath: aliasPath };
    await appended;
    expect(preview(projection, query)).toBe("Appended preview");
    const refreshed = vi.fn();
    projection.onFactsChange(refreshed);
    emitSessionTranscriptUpdate({ target: { ...scope, storePath: aliasPath } });
    await projection.ensureMaterialized();
    await nextTurn();
    expect(refreshed).toHaveBeenCalledWith({ kind: "row", key: scope.sessionKey });
    expect(preview(projection, aliasQuery)).toBe("Appended preview");
    expect(reads).not.toHaveBeenCalled();
    await sessions.patchSessionEntryCore(scope, () => ({ displayName: "After append" }));
    await projection.ensureMaterialized();
    await nextTurn();
    expect(snapshot(projection, query)).toMatchObject({
      displayName: "After append",
      lastMessagePreview: "Appended preview",
    });
    expect(reads).not.toHaveBeenCalled();
  });
});

it("keeps pending Worker metadata, membership, and summary facts across a pending row read", ({
  onTestFinished,
}) => {
  const run = withSessionRowProjectionState(async (create, _, cleanup) => {
    const summaryConfig = {
      agents: {
        entries: { main: {} },
        defaults: { utilityModel: "unit-test/small" },
      },
    };
    setRuntimeConfigSnapshot(summaryConfig);
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:backfill-facts",
      sessionId: "backfill-facts",
    };
    const query = { agentId: scope.agentId, key: scope.sessionKey };
    const owner = ensureProfileForEmail("projection-owner@example.test");
    const viewer = ensureProfileForEmail("projection-viewer@example.test");
    const entry: SessionEntry = {
      sessionId: scope.sessionId,
      updatedAt: 1,
      label: "Original label",
      visibility: "read-only",
      createdActor: { type: "human", source: "profile", id: owner.id },
    };
    sessions.replaceSessionEntrySync(scope, entry);
    addSessionMember(scope, { identityId: viewer.id, addedBy: owner.id, addedAt: 1 });
    await sessions.persistSessionTranscriptTurn(scope, {
      messages: [{ message: { role: "user", content: "Read-only preview" } }],
      touchSessionEntry: false,
      updateMode: "none",
    });
    const watermark = sessions.readSessionTranscriptWatermark(scope);
    clearStoredSessionRowTranscriptForTest(scope);
    const gate = createEnteredGate();
    const projection = await create({ cfg: summaryConfig, modelCatalog: [] });
    const context = bindSessionRowProjection(requestContext(summaryConfig), () => projection);
    const client = identifiedClient(viewer.id);
    const request = {
      agentId: scope.agentId,
      includeActivitySummary: true,
      includeLastMessage: true,
    };
    await projection.ensureMaterialized();
    expect((await listSessions({ client, context, request })).sessions[0]).toMatchObject({
      label: "Original label",
      sharingRole: "member",
    });
    let reads = 0;
    observeRowFacts((database) => async (input) => {
      const reply = await database.readRowFacts(input);
      if (++reads === 1) {
        await gate.hold();
      }
      return reply;
    });
    sessions.replaceSessionEntrySync(scope, {
      ...entry,
      updatedAt: 2,
      label: "Intermediate label",
    });
    sessionChanges.emit({ ...scope, factsInvalidated: true });
    const reading = listSessions({ client, context, request });
    cleanup.defer(async () => {
      gate.release();
      await Promise.allSettled([reading]);
    });
    await Promise.race([
      gate.entered,
      reading.then(() => {
        throw new Error("List bypassed pending row facts");
      }),
    ]);
    sessions.replaceSessionEntrySync(scope, {
      ...entry,
      updatedAt: 3,
      label: "Current label",
      activitySummary: {
        version: 1,
        formatRevision: ACTIVITY_SUMMARY_FORMAT_REVISION,
        text: "Current summary",
        updatedAt: 3,
        sessionId: scope.sessionId,
        generation: watermark.generation,
        maxSeq: watermark.maxSeq,
        leafEntryId: null,
        coveredMessages: 1,
        totalMessages: 1,
        omittedContent: false,
      },
    });
    expect(removeSessionMember(scope, viewer.id)).not.toBeNull();
    expect(projection.dirtyRowCount).toBe(1);
    gate.release();
    const inFlight = await reading;
    expect(reads).toBe(2);
    expect(inFlight.sessions.map((row) => row.key)).toEqual([scope.sessionKey]);
    const result = await listSessions({ client, context, request });
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      key: scope.sessionKey,
      label: "Current label",
      sharingRole: "viewer",
      activitySummary: { text: "Current summary", updatedAt: 3, state: "current" },
    });
    expect(result.sessions[0]?.lastMessagePreview).toBe("Read-only preview");
    expect(projection.dirtyRowCount).toBe(0);
    expect(snapshot(projection, query)).toMatchObject({
      label: "Current label",
      lastMessagePreview: "Read-only preview",
      activitySummary: { text: "Current summary", updatedAt: 3, state: "current" },
    });
    expect(projection.describe(query)?.membership.has(viewer.id)).toBe(false);
    expect(reads).toBe(2);
  });
  onTestFinished(() => run);
  return run;
});
