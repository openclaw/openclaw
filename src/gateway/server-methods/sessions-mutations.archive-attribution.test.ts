import { afterEach, expect, it, vi } from "vitest";
import type {
  SessionsPatchParams,
  SessionsPatchManyParams,
} from "../../../packages/gateway-protocol/src/schema/sessions-patch.js";
import { awaitGateBeforeSettlement, withinTest } from "../../../test/helpers/promise.js";
import { subagentRuns } from "../../agents/subagents/registry/subagent-registry-memory.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { SessionEntry } from "../../config/sessions.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { appendTranscriptMessage } from "../../config/sessions/session-accessor.sqlite-transcript-write.js";
import { readSessionColdTranscript } from "../../config/sessions/session-cold-storage-state.js";
import {
  restoreSessionColdTranscript,
  runSessionColdStorageMaintenance,
} from "../../config/sessions/session-cold-storage.js";
import { setTranscriptActivity } from "../../config/sessions/session-cold-storage.test-support.js";
import { waitForSessionTranscriptIndexReconcile } from "../../config/sessions/session-transcript-reconcile.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { runOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withReadySessionRows } from "../session-row-prepared-read.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createSessionRowProjection } from "../session-row-projection.js";
import * as lifecycleDrain from "./sessions-lifecycle-drain.js";
import { sessionMutationHandlers } from "./sessions-mutations.js";
import { createSessionMutationTestClient } from "./sessions-mutations.owner.test-support.js";
import * as archivePreparation from "./sessions-patch-archive.js";
import type { GatewayClient, GatewayRequestContext, RespondFn } from "./types.js";

afterEach(() => closeOpenClawAgentDatabasesForTest());
const scopeFor = (sessionKey: string) => ({ agentId: "main", sessionKey });
const readSession = (key: string) => loadSessionEntry(scopeFor(key));
const seedSession = (key: string, entry: Partial<SessionEntry> = {}) =>
  upsertSessionEntryCore(scopeFor(key), { sessionId: key, updatedAt: 1, ...entry });
const replyOperation = (key: string, sessionId = key) =>
  createReplyOperation({
    ...scopeFor(key),
    sessionId,
    target: captureSessionTarget({
      storeScope: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      sessionKey: key,
      agentId: "main",
      incarnation: sessionId,
    }),
    resetTriggered: false,
  });
const organizationTarget = (key: string, expectedSessionId = key) => ({
  key,
  expectedSessionId,
  expectedSidebarRoot: false,
  expectedCategory: null,
  expectedArchived: false,
});
const expectUnarchived = (key: string, operation: ReturnType<typeof replyOperation>) =>
  expect([readSession(key)?.archivedAt, operation.abortSignal.aborted]).toEqual([undefined, false]);
const expectChanged = (responses: Parameters<RespondFn>[]) => {
  expect(responses[0]?.[0]).toBe(false);
  expect(responses[0]?.[2]?.message).toContain("changed before patch");
};

function client(profileId?: string, displayName?: string): GatewayClient {
  const requestClient = createSessionMutationTestClient(profileId);
  requestClient.connect.scopes = ["operator.read", "operator.write"];
  if (requestClient.authenticatedUserProfile) {
    requestClient.authenticatedUserProfile.displayName = displayName ?? null;
  }
  return requestClient;
}

async function patchSession(
  key: string,
  requestClient = client(),
  expectedSessionId = key,
  archived = true,
) {
  const responses = await invokePatchSession({ key, archived, expectedSessionId }, requestClient);
  expect(responses).toHaveLength(1);
  expect(responses[0]?.[0]).toBe(true);
}

async function invokePatchSession(
  params: SessionsPatchParams | SessionsPatchManyParams,
  requestClient = client(),
  method: "sessions.patch" | "sessions.patchMany" = "sessions.patch",
  projection?: Awaited<ReturnType<typeof createSessionRowProjection>>,
) {
  const responses: Parameters<RespondFn>[] = [];
  const context = {
    getRuntimeConfig: () => ({}),
    loadGatewayModelCatalogSnapshot: vi.fn(async () => ({ entries: [], routeVariants: [] })),
    broadcastToConnIds: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set(),
    dedupe: new Map(),
  } as unknown as GatewayRequestContext;
  if (projection) {
    bindSessionRowProjection(context, () => projection);
  }
  await sessionMutationHandlers[method]?.({
    req: { type: "req", id: method, method, params },
    params,
    client: requestClient,
    context,
    respond: (...response: Parameters<RespondFn>) => responses.push(response),
  } as never);
  return responses;
}

it.aroundEach((runTest) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    await runTest();
  }),
);
it("drains an archive behind an unrelated writer, then commits after that writer settles", async ({
  signal,
}) => {
  const key = "agent:main:dashboard:archive-writer-wait";
  await seedSession(key, { sessionId: "archive-writer-wait" });
  const entered = createDeferredCore();
  const resume = createDeferredCore();
  const drained = createDeferredCore();
  let writer: Promise<void> | undefined;
  const prepareOwner = archivePreparation.prepareSessionPatchArchives;
  const drainOwner = lifecycleDrain.prepareSessionLifecycleDrain;
  const prepare = vi
    .spyOn(archivePreparation, "prepareSessionPatchArchives")
    .mockImplementationOnce(async (params) => {
      writer = runOpenClawAgentWriteAdmission(
        { agentId: "main", path: params.targets[0]!.initialTarget.readSource!.path },
        async () => {
          entered.resolve();
          await resume.promise;
        },
      );
      await entered.promise;
      return prepareOwner(params);
    });
  const drain = vi
    .spyOn(lifecycleDrain, "prepareSessionLifecycleDrain")
    .mockImplementationOnce(async (params) => {
      const result = await drainOwner(params);
      drained.resolve();
      return result;
    });
  const patch = invokePatchSession({
    key,
    archived: true,
    expectedSessionId: "archive-writer-wait",
  });
  try {
    await withinTest(
      awaitGateBeforeSettlement(drained.promise, patch, "Archive settled before draining"),
      signal,
    );
    expect(readSession(key)?.archivedAt).toBeUndefined();
    resume.resolve();
    expect((await patch)[0]?.[0]).toBe(true);
    expect(readSession(key)?.archivedAt).toEqual(expect.any(Number));
  } finally {
    resume.resolve();
    await Promise.allSettled([patch, ...(writer ? [writer] : [])]);
    prepare.mockRestore();
    drain.mockRestore();
  }
});

it.each([
  { change: { sidebarRoot: true }, name: "promotion" },
  {
    change: { sidebarParentKey: "agent:main:dashboard:destination" },
    name: "move under another chat",
  },
  { change: { category: "Independent" }, name: "category" },
  { change: { archivedAt: 42 }, name: "archive" },
])("rejects a $name race before drain and in the drain's live guard", async ({ change }) => {
  const key = "agent:main:dashboard:archive-cas";
  const entry = { sessionId: "archive-cas", updatedAt: 1, lifecycleRevision: "unchanged" };
  const patch = {
    ...organizationTarget(key, entry.sessionId),
    expectedSidebarParentKey: null,
    expectedLifecycleRevision: entry.lifecycleRevision,
    archived: true,
  };
  const operation = replyOperation(key, entry.sessionId);
  operation.abortSignal.addEventListener("abort", () => operation.complete(), { once: true });
  const drainOwner = lifecycleDrain.prepareSessionLifecycleDrain;
  const drain = vi.spyOn(lifecycleDrain, "prepareSessionLifecycleDrain");
  try {
    await seedSession(key, { ...entry, ...change });
    const before = readSession(key);
    expectChanged(await invokePatchSession(patch));
    expect(drain).not.toHaveBeenCalled();
    expect(operation.abortSignal.aborted).toBe(false);
    expect(readSession(key)).toEqual(before);

    await replaceSessionEntry(scopeFor(key), entry);
    let racedEntry: Awaited<ReturnType<typeof upsertSessionEntryCore>> = null;
    drain.mockImplementationOnce(async (params) => {
      racedEntry = await seedSession(key, { ...entry, ...change });
      return drainOwner(params);
    });
    const raced = await invokePatchSession(patch);
    expect(drain).toHaveBeenCalledOnce();
    expectChanged(raced);
    expect(operation.abortSignal.aborted).toBe(false);
    expect(racedEntry).not.toBeNull();
    expect(readSession(key)).toEqual(racedEntry);
    expect(readSession(key)?.archivedAt).toBe(
      "archivedAt" in change ? change.archivedAt : undefined,
    );
  } finally {
    drain.mockRestore();
    operation.complete();
  }
});

it.each([{ sidebarRoot: true }, { category: "Independent" }, { archivedAt: 42 }])(
  "checks organization CAS in the admitted writer for ordinary patches: %j",
  async (change) => {
    const key = "agent:main:dashboard:writer-cas";
    await seedSession(key, { label: "Original", ...change });
    const before = readSession(key);
    const responses = await invokePatchSession({
      ...organizationTarget(key),
      label: "Must not overwrite",
    });
    expectChanged(responses);
    expect(readSession(key)).toEqual(before);
  },
);

it("moves a persistent chat without rerouting work and archives only through its chosen branch", async () => {
  const original = "agent:main:dashboard:origin";
  const chosen = "agent:main:dashboard:chosen";
  const key = "agent:main:dashboard:moved";
  const child = "agent:main:dashboard:descendant";
  const lineage = {
    parentSessionKey: original,
    spawnedBy: original,
    completionOwnerSessionKey: original,
  };
  await seedSession(original);
  await seedSession(chosen);
  await seedSession(key, { ...lineage, sidebarRoot: true, category: "Social", pinnedAt: 1 });
  await seedSession(child, { parentSessionKey: key });
  const move = (session: string, sidebarParentKey: string | null) =>
    invokePatchSession({ key: session, expectedSessionId: session, sidebarParentKey });
  expect((await move(key, chosen))[0]?.[0]).toBe(true);
  const moved = readSession(key);
  expect(moved).toMatchObject({ sessionId: key, ...lineage, sidebarParentKey: chosen });
  expect(moved?.category).toBeUndefined();
  expect(moved?.pinnedAt).toBeUndefined();
  expect(moved?.sidebarRoot).not.toBe(true);
  expect((await move(chosen, child))[0]?.[0]).toBe(false);
  expect((await move(key, key))[0]?.[0]).toBe(false);
  expect((await move(key, "agent:main:dashboard:absent"))[0]?.[0]).toBe(false);
  const archive = (ancestor: string) =>
    invokePatchSession({
      ...organizationTarget(key),
      archived: true,
      expectedSidebarAncestors: [
        {
          key: ancestor,
          expectedSessionId: ancestor,
          expectedSidebarRoot: false,
          expectedCategory: null,
        },
      ],
    });
  expectChanged(await archive(original));
  expectChanged(
    await invokePatchSession({
      ...organizationTarget(key),
      expectedSidebarParentKey: null,
      archived: true,
    }),
  );
  expect(readSession(key)).toEqual(moved);
  expect((await archive(chosen))[0]?.[0]).toBe(true);
  expect(readSession(key)?.archivedAt).toEqual(expect.any(Number));
  await patchSession(key, client(), key, false);
  expect(readSession(key)?.sidebarParentKey).toBe(chosen);
  expect(
    (await invokePatchSession({ key, expectedSessionId: key, sidebarRoot: true }))[0]?.[0],
  ).toBe(true);
  expect(readSession(key)?.sidebarParentKey).toBeUndefined();
  expect((await move(key, original))[0]?.[0]).toBe(true);
  expect((await move(key, null))[0]?.[0]).toBe(true);
  expect(readSession(key)).toMatchObject(lineage);
  expect(readSession(key)?.sidebarParentKey).toBeUndefined();
});

it("rejects archived destinations and keeps surviving chats outside the archived branch", async () => {
  const key = "agent:main:dashboard:child";
  const archived = "agent:main:dashboard:archived";
  const root = "agent:main:dashboard:active";
  const run = "agent:main:subagent:run";
  await seedSession(root);
  await seedSession(archived, { archivedAt: 42, sidebarParentKey: root });
  await seedSession(run, { spawnedBy: root });
  await seedSession(key, { sidebarParentKey: archived });
  for (const sidebarParentKey of [run, archived]) {
    expect(
      (await invokePatchSession({ key, expectedSessionId: key, sidebarParentKey }))[0]?.[0],
    ).toBe(false);
    expect(readSession(key)?.sidebarParentKey).toBe(archived);
  }
  const result = await invokePatchSession({
    ...organizationTarget(key),
    archived: true,
    expectedSidebarParentKey: archived,
    expectedSidebarAncestors: [
      { key: root, expectedSessionId: root, expectedSidebarRoot: false, expectedCategory: null },
    ],
  });
  expectChanged(result);
  expect(readSession(key)?.archivedAt).toBeUndefined();
});

it("checks a hidden parent without disclosing its key when archiving a readable branch", async () => {
  const key = "agent:main:dashboard:surviving-branch";
  const child = "agent:main:dashboard:surviving-child";
  await seedSession(key, { sidebarParentKey: "agent:main:dashboard:hidden", updatedAt: 25 });
  await seedSession(child, { parentSessionKey: key });
  const archive = (hiddenAt: number) =>
    invokePatchSession(
      {
        targets: [
          {
            ...organizationTarget(child),
            expectedSidebarAncestors: [
              {
                key,
                expectedSessionId: key,
                expectedSidebarRoot: false,
                expectedSidebarParentKey: { hiddenAt },
                expectedCategory: null,
              },
            ],
          },
          { ...organizationTarget(key), expectedSidebarParentKey: { hiddenAt } },
        ],
        patch: { archived: true },
      },
      client(),
      "sessions.patchMany",
    );
  const stamp = readSession(key)!.updatedAt;
  expect(stamp).toEqual(expect.any(Number));
  const stale = await archive(stamp - 1);
  expect(stale[0]).toMatchObject([true, { outcomes: [{ ok: false }, { ok: false }] }, undefined]);
  expect(readSession(key)?.archivedAt).toBeUndefined();
  expect(readSession(child)?.archivedAt).toBeUndefined();
  const fresh = await archive(stamp);
  expect(fresh[0]).toMatchObject([true, { outcomes: [{ ok: true }, { ok: true }] }, undefined]);
  expect(readSession(key)?.archivedAt).toEqual(expect.any(Number));
  expect(readSession(child)?.archivedAt).toEqual(expect.any(Number));
});

it("allows promotion but not reattachment to an inherited parent managed by another profile", async () => {
  const key = "agent:main:dashboard:child-return";
  const parent = "agent:main:dashboard:parent-return";
  const caller = client("child-owner");
  await seedSession(parent, {
    createdActor: { type: "human", source: "profile", id: "parent-owner" },
    visibility: "shared",
  });
  await seedSession(key, {
    createdActor: { type: "human", source: "profile", id: "child-owner" },
    parentSessionKey: parent,
  });
  const move = (sidebarRoot: boolean) =>
    invokePatchSession({ key, expectedSessionId: key, sidebarRoot }, caller);
  expect((await move(true))[0]?.[0]).toBe(true);
  expect((await move(false))[0]?.[0]).toBe(false);
  expect(readSession(key)?.sidebarRoot).toBe(true);
});

it.each(["draft", "shared"] as const)(
  "projects a %s parent for the recipient of a child edit",
  async (visibility) => {
    const key = "agent:main:dashboard:receipt-child";
    const sidebarParentKey = "agent:main:dashboard:receipt-parent";
    await seedSession(sidebarParentKey, {
      createdActor: { type: "human", source: "profile", id: "parent-owner" },
      visibility,
    });
    await seedSession(key, {
      createdActor: { type: "human", source: "profile", id: "child-owner" },
      sidebarParentKey,
    });
    const projection = await createSessionRowProjection({ cfg: {} });
    try {
      await withReadySessionRows(
        projection,
        () => [{ key: sidebarParentKey, agentId: "main" }],
        () => true,
        { metadataOnly: true },
      );
      const [response] = await invokePatchSession(
        { key, expectedSessionId: key, label: "Updated" },
        client("child-owner"),
        "sessions.patch",
        projection,
      );
      expect(response?.[0]).toBe(true);
      expect(response?.[1]).toHaveProperty("entry.label", "Updated");
      if (visibility === "draft") {
        expect(response?.[1]).not.toHaveProperty("entry.sidebarParentKey");
      } else {
        expect(response?.[1]).toHaveProperty("entry.sidebarParentKey", sidebarParentKey);
      }
      expect(readSession(key)?.sidebarParentKey).toBe(sidebarParentKey);
    } finally {
      projection.dispose();
    }
  },
);

it("moves under a surviving chat and restores an orphaned origin without accepting a missing destination", async () => {
  const key = "agent:main:dashboard:orphan";
  const parent = "agent:main:dashboard:survivor";
  const missing = "agent:main:dashboard:removed";
  await seedSession(key, { parentSessionKey: missing });
  await seedSession(parent, { parentSessionKey: missing });
  const move = (sidebarParentKey: string | null) =>
    invokePatchSession({ key, expectedSessionId: key, sidebarParentKey });
  expect((await move(parent))[0]?.[0]).toBe(true);
  expect((await move(null))[0]?.[0]).toBe(true);
  expect((await move(missing))[0]?.[0]).toBe(false);
  expect(readSession(key)?.sidebarParentKey).toBeUndefined();
});

it("does not restore a creation link that would cycle through a chosen parent", async () => {
  const parent = "agent:main:dashboard:former-parent";
  const key = "agent:main:dashboard:promoted";
  await seedSession(key, { parentSessionKey: parent, sidebarRoot: true });
  await seedSession(parent, { sidebarParentKey: key });
  expect(
    (await invokePatchSession({ key, expectedSessionId: key, sidebarRoot: false }))[0]?.[0],
  ).toBe(false);
  expect(readSession(key)?.sidebarRoot).toBe(true);
});

it("preserves a grandchild through hidden runs when its persistent ancestor becomes independent", async () => {
  const root = "agent:main:dashboard:tree-root";
  const child = "agent:main:dashboard:tree-child";
  const hidden = "agent:main:subagent:tree-bridge";
  const grandchild = "agent:main:dashboard:tree-grandchild";
  for (const [key, parentSessionKey] of [
    [root, undefined],
    [child, root],
    [hidden, child],
    [grandchild, hidden],
  ]) {
    await seedSession(key!, { parentSessionKey });
  }
  const ancestors = [child, root].map((key) => ({
    key,
    expectedSessionId: key,
    expectedSidebarRoot: false,
    expectedCategory: null,
  }));
  const patch = {
    key: grandchild,
    expectedSessionId: grandchild,
    archived: true,
    expectedSidebarAncestors: ancestors,
  };
  const operation = replyOperation(grandchild);
  operation.abortSignal.addEventListener("abort", () => operation.complete(), { once: true });
  const drainOwner = lifecycleDrain.prepareSessionLifecycleDrain;
  const drain = vi.spyOn(lifecycleDrain, "prepareSessionLifecycleDrain");
  try {
    await upsertSessionEntryCore(scopeFor(child), { sidebarRoot: true });
    expect((await invokePatchSession(patch))[0]?.[0]).toBe(false);
    expect(drain).not.toHaveBeenCalled();
    expectUnarchived(grandchild, operation);

    await upsertSessionEntryCore(scopeFor(child), { sidebarRoot: undefined });
    drain.mockImplementationOnce(async (params) => {
      await upsertSessionEntryCore(scopeFor(child), { category: "Independent" });
      return drainOwner(params);
    });
    const raced = await invokePatchSession(patch);
    expect(drain).toHaveBeenCalledOnce();
    expectChanged(raced);
    expectUnarchived(grandchild, operation);

    drain.mockRestore();
    await upsertSessionEntryCore(scopeFor(child), { category: undefined });
    for (const ancestor of [child, hidden]) {
      await upsertSessionEntryCore(scopeFor(ancestor), { archivedAt: 42 });
      expectChanged(await invokePatchSession(patch));
      expectUnarchived(grandchild, operation);
      await upsertSessionEntryCore(scopeFor(ancestor), { archivedAt: undefined });
    }
    operation.complete();
    expect((await invokePatchSession(patch))[0]?.[0]).toBe(true);
    expect(readSession(grandchild)?.archivedAt).toEqual(expect.any(Number));
  } finally {
    drain.mockRestore();
    operation.complete();
  }
});

it("keeps an inactive transcript eligible for cold storage after a guarded batch archive", async () => {
  const config = {
    session: {
      maintenance: { mode: "warn" as const, coldStorage: { enabled: true, afterDays: 7 } },
    },
  };
  setRuntimeConfigSnapshot(config);
  const options = { agentId: "main" };
  const scope = (sessionId: string) => ({
    ...options,
    sessionId,
    sessionKey: `agent:main:dashboard:${sessionId}`,
  });
  const inactive = scope("inactive");
  const recent = scope("recent");
  const targets = [inactive, recent];
  for (const target of targets) {
    await seedSession(target.sessionKey, { sessionId: target.sessionId });
    await appendTranscriptMessage(target, {
      eventId: "message",
      message: { role: "user", content: target.sessionId, timestamp: Date.now() },
    });
  }
  await waitForSessionTranscriptIndexReconcile(options);
  const original = await loadTranscriptEvents(inactive);
  expect(original).toContainEqual(expect.objectContaining({ id: "message" }));
  const twoWeeksAgo = Date.now() - 14 * 24 * 60 * 60 * 1000;
  await replaceSessionEntry(inactive, { sessionId: inactive.sessionId, updatedAt: twoWeeksAgo });
  setTranscriptActivity(options, inactive.sessionId, twoWeeksAgo);

  const responses = await invokePatchSession(
    {
      targets: targets.map((target) => organizationTarget(target.sessionKey, target.sessionId)),
      patch: { archived: true },
    },
    client(),
    "sessions.patchMany",
  );
  expect(responses[0]?.[1]).toMatchObject({ outcomes: [{ ok: true }, { ok: true }] });
  await runSessionColdStorageMaintenance({ config });
  const { db } = openOpenClawAgentDatabase(options);
  expect(readSessionColdTranscript(db, inactive.sessionId)).toBeDefined();
  expect(readSessionColdTranscript(db, recent.sessionId)).toBeUndefined();
  await restoreSessionColdTranscript(inactive);
  expect(readSessionColdTranscript(db, inactive.sessionId)).toBeUndefined();
  expect(await loadTranscriptEvents(inactive)).toEqual(original);
});

it("returns per-target batch outcomes without acquiring independently archived rows", async () => {
  const keys = ["agent:main:dashboard:cas-independent", "agent:main:dashboard:cas-selected"];
  for (const [index, key] of keys.entries()) {
    await seedSession(key, index === 0 ? { archivedAt: 42 } : {});
  }
  const responses = await invokePatchSession(
    {
      targets: keys.map((key) => organizationTarget(key)),
      patch: { archived: true },
    },
    client(),
    "sessions.patchMany",
  );
  expect(responses).toHaveLength(1);
  expect(responses[0]?.[0]).toBe(true);
  expect(responses[0]?.[1]).toMatchObject({
    outcomes: [
      {
        key: keys[0],
        ok: false,
        error: { message: expect.stringContaining("changed before patch") },
      },
      { key: keys[1], ok: true },
    ],
  });
  expect(readSession(keys[0]!)?.archivedAt).toBe(42);
  expect(readSession(keys[1]!)?.archivedAt).toEqual(expect.any(Number));
});

it("prepares an idle archive without traversing unrelated subagent history", async () => {
  const key = "agent:main:idle-archive";
  await seedSession(key);
  const history = Array.from({ length: 64 }, (_, index) => ({
    runId: `unrelated-history-${index}`,
    requesterSessionKey: `agent:main:unrelated-owner-${index}`,
    requesterAgentId: "main",
    requesterDisplayKey: "Unrelated owner",
    childSessionKey: `agent:main:subagent:unrelated-history-${index}`,
    task: "Completed synthetic work",
    cleanup: "keep" as const,
    createdAt: 1,
    execution: { status: "terminal" as const, startedAt: 1, endedAt: 2 },
  }));
  for (const run of history) {
    subagentRuns.set(run.runId, run);
  }
  const prepare = lifecycleDrain.prepareSessionLifecycleDrain;
  const drain = vi.spyOn(lifecycleDrain, "prepareSessionLifecycleDrain");
  const values = subagentRuns.values.bind(subagentRuns);
  let visited = 0;
  drain.mockImplementationOnce(async (params) => {
    const traversal = vi.spyOn(subagentRuns, "values").mockImplementation(function* () {
      for (const entry of values()) {
        visited++;
        yield entry;
      }
      return undefined;
    });
    try {
      return await prepare(params);
    } finally {
      traversal.mockRestore();
    }
  });
  try {
    await patchSession(key);
    expect(readSession(key)?.archivedAt).toEqual(expect.any(Number));
    expect(drain).toHaveBeenCalledTimes(1);
    expect(visited).toBe(0);
  } finally {
    drain.mockRestore();
    for (const run of history) {
      subagentRuns.delete(run.runId);
    }
  }
});

it("archives only the selected conversation, preserving nested and promoted child work", async () => {
  const parent = "agent:main:dashboard:archive-parent";
  await seedSession(parent, { sessionId: "parent" });
  const children = [];
  for (const sidebarRoot of [false, true]) {
    const key = parent + (sidebarRoot ? "-promoted" : "-nested");
    const committed = await seedSession(key, {
      parentSessionKey: parent,
      spawnedBy: parent,
      sidebarRoot,
    });
    expect(committed).not.toBeNull();
    children.push({ key, entry: committed, operation: replyOperation(key) });
  }
  try {
    await patchSession(parent, client(), "parent");
    expect(readSession(parent)?.archivedAt).toEqual(expect.any(Number));
    for (const { key, entry, operation } of children) {
      expect(readSession(key)).toEqual(entry);
      expectUnarchived(key, operation);
    }
  } finally {
    for (const { operation } of children) {
      operation.complete();
    }
  }
});
it.each([
  { endedAt: undefined, identified: true },
  { endedAt: 20, identified: true },
  { endedAt: 20, identified: false },
])(
  "retains terminal state and attribution (identified=$identified, endedAt=$endedAt)",
  async ({ endedAt, identified }) => {
    const sessionKey = identified ? "agent:main:archive-attribution" : "agent:main:solo-archive";
    const sessionId = identified ? "session-archive-attribution" : "session-solo-archive";
    const retained = identified
      ? {
          pendingFinalDelivery: {
            kind: "replayable" as const,
            text: "Retained final",
            createdAt: 15,
          },
          lastRunId: "previous-terminal-client-run",
          abortedLastRun: true,
        }
      : { abortedLastRun: false, lastRunId: "failed-run", lastRunError: "Execution failed" };
    const terminal = {
      ...retained,
      status: identified ? ("interrupted" as const) : ("failed" as const),
      startedAt: 10,
      ...(endedAt === undefined ? {} : { endedAt, runtimeMs: 10 }),
    };
    await seedSession(sessionKey, {
      sessionId,
      ...terminal,
      ...(identified ? { pinnedAt: 2 } : {}),
    });
    await patchSession(sessionKey, identified ? client("profile-ada", "Ada") : client(), sessionId);
    const archived = readSession(sessionKey);
    expect(archived).toMatchObject({ ...terminal, archivedAt: expect.any(Number) });
    if (identified) {
      const ada = { type: "human", id: "profile-ada", label: "Ada" };
      expect(archived).toMatchObject({ archivedBy: ada });
      expect([archived?.lifecycleRunId, archived?.endedAt, archived?.runtimeMs]).toEqual([
        undefined,
        endedAt,
        endedAt === undefined ? undefined : 10,
      ]);

      await patchSession(sessionKey, client("profile-bob", "Bob"), sessionId);
      expect(readSession(sessionKey)?.archivedBy).toEqual(ada);

      await patchSession(sessionKey, client("profile-bob", "Bob"), sessionId, false);
      const restored = readSession(sessionKey);
      expect([restored?.archivedAt, restored?.archivedBy]).toEqual([undefined, undefined]);
      expect(restored).toMatchObject(terminal);
    } else {
      expect(archived?.archivedBy).toBeUndefined();
    }
    expect(await loadTranscriptEvents({ agentId: "main", sessionId, sessionKey })).toEqual([]);
  },
);

it("archives through an alias with attribution", async () => {
  const canonicalKey = "agent:main:alias-happy-archive";
  const aliasKey = "alias-happy-archive";
  await seedSession(canonicalKey, { sessionId: "session-canonical-happy-archive" });
  await seedSession(aliasKey, { sessionId: "session-alias-happy-archive", updatedAt: 2 });

  const projection = await createSessionRowProjection({ cfg: {} });
  try {
    await patchSession(aliasKey, client("profile-ada", "Ada"), "session-alias-happy-archive");
    const query = { key: canonicalKey, agentId: "main" };
    await withReadySessionRows(
      projection,
      () => [query],
      () =>
        expect(projection.snapshot(query).row).toMatchObject({
          archived: true,
          archivedAt: expect.any(Number),
          archivedBy: { type: "human", id: "profile-ada" },
        }),
    );
  } finally {
    projection.dispose();
  }
});
