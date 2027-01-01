import fs from "node:fs";
import path from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import {
  emptySqliteCounts,
  observeParentSqlite,
} from "../../../test/helpers/sqlite-parent-observer.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import * as admissionTurn from "../../infra/sqlite-database-admission-turn.js";
import { SQLITE_WORKER_MAX_MESSAGE_BYTES } from "../../infra/sqlite-worker-contract.js";
import { withAgentDatabaseCloseFence } from "../../state/openclaw-agent-db-resources.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import * as executionOwner from "../../state/openclaw-agent-execution.js";
import { runOpenClawAgentWorkerWrite } from "../../state/openclaw-agent-write-admission.js";
import {
  importedForumThread,
  recordForumMessage,
} from "./conversation-delivery-store.test-support.js";
import { buildConversationIdentity } from "./conversation-identity.js";
import {
  listConversations,
  registerConversationAddresses,
  readConversation,
  resolveCurrentConversationByDelivery,
  resolveCurrentSessionPrimaryConversation,
  withConversationAuthority,
} from "./conversation-registry.js";
import {
  commitReplySessionInitialization,
  deleteSessionEntryLifecycle,
  loadReplySessionInitializationSnapshot,
  updateSessionLastRouteInScope,
  upsertSessionEntryCore as upsertSessionEntry,
} from "./session-accessor.js";
import {
  conversationPublication,
  type ConversationPublication,
} from "./session-accessor.sqlite-conversation-publication.js";
import {
  linkSessionConversation,
  prepareConversationIdentities,
  upsertConversationIdentities,
} from "./session-accessor.sqlite-conversation.js";
import {
  getSessionKysely,
  resolveSqliteReadScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import type { SessionEntry } from "./types.js";

describe("conversation registry", () => {
  let tempDir: string;
  let storePath: string;
  const subscriptions: (() => void)[] = [];
  const observe = (unsubscribe: () => void) => subscriptions.push(unsubscribe);
  const watchFacts = (onReceipt = () => {}) => {
    const receipts: ConversationPublication[] = [];
    observe(
      conversationPublication.subscribeFacts((receipt) => {
        if ("facts" in receipt) {
          receipts.push(receipt);
          onReceipt();
        }
      }),
    );
    return receipts;
  };

  const registryScope = () => ({ agentId: "main", storePath });
  const sessionScope = (sessionKey: string) => ({ ...registryScope(), sessionKey });
  const read = (ref: string) => readConversation(registryScope(), ref);
  const list = (options: Parameters<typeof listConversations>[1] = {}) =>
    listConversations(registryScope(), options);
  const primary = (
    scope: Omit<Parameters<typeof resolveCurrentSessionPrimaryConversation>[0], "sessionId">,
    sessionId: string,
  ) => resolveCurrentSessionPrimaryConversation({ ...scope, sessionId });
  const expectUnbound = (record: Awaited<ReturnType<typeof read>>) => {
    expect(record).toBeDefined();
    expect([record?.sessionId, record?.sessionKey, record?.role]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  };
  const routedEntry = (
    sessionId: string,
    to: string,
    channel = "reef",
    updatedAt = 100,
  ): SessionEntry => ({
    sessionId,
    updatedAt,
    chatType: channel === "reef" ? "direct" : "channel",
    delivery: {
      kind: "external",
      route: { channel, accountId: "default", target: { to } },
      context: { channel, accountId: "default", to },
      origin: { provider: channel, accountId: "default", to },
    },
  });
  const address = (
    peerId: string,
    deliveryTarget = peerId,
    options: Partial<Parameters<typeof buildConversationIdentity>[0]> = {},
  ) =>
    buildConversationIdentity({
      channel: "reef",
      accountId: "default",
      kind: "direct",
      peerId,
      deliveryTarget,
      ...options,
    });
  type InitializationOptions = {
    routeContext?: Parameters<typeof commitReplySessionInitialization>[0]["routeContext"];
    entry?: Partial<SessionEntry>;
  };
  async function commitInitialization(
    scope: { agentId: string; sessionKey: string; storePath: string },
    { entry, ...options }: InitializationOptions = {},
  ) {
    const snapshot = await loadReplySessionInitializationSnapshot(scope);
    const result = await commitReplySessionInitialization({
      ...scope,
      activeSessionKey: scope.sessionKey,
      expectedRevision: snapshot.revision,
      snapshotEntry: snapshot.currentEntry,
      sessionEntry: { ...snapshot.currentEntry!, ...entry },
      ...options,
    });
    expect(result.ok).toBe(true);
  }
  const seed = async (peer = "peer-a", channel = "reef", sessionId = `${peer}-session`) => {
    const kind = channel === "reef" ? "direct" : "channel";
    const scope = sessionScope(`agent:main:${channel}:${kind}:${peer}`);
    await upsertSessionEntry(
      scope,
      routedEntry(sessionId, `${channel === "reef" ? "reef" : "channel"}:${peer}`, channel),
    );
    return scope;
  };
  const openDatabase = (scope: Parameters<typeof resolveSqliteReadScope>[0]) =>
    openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteReadScope(scope)));
  const reopenDatabase = async (scope: Parameters<typeof resolveSqliteReadScope>[0]) => {
    await closeOpenClawAgentDatabasesAsync(tempDir);
    return openDatabase(scope);
  };
  const changeRows = async (
    query: (
      db: ReturnType<typeof getSessionKysely>,
    ) => Parameters<typeof executeSqliteQuerySync>[1],
  ) => {
    const database = await reopenDatabase(registryScope());
    return executeSqliteQuerySync(database.db, query(getSessionKysely(database.db)));
  };
  const tempDirs = createTempDirTracker();
  afterEach(async () => {
    for (const unsubscribe of subscriptions.splice(0)) {
      unsubscribe();
    }
    for (const dir of tempDirs.dirs) {
      await closeOpenClawAgentDatabasesAsync(dir);
      closeOpenClawAgentDatabasesForTest(dir);
    }
    tempDirs.cleanup();
  });

  beforeEach(() => {
    tempDir = tempDirs.make("openclaw-conversations-");
    storePath = path.join(tempDir, "sessions.json");
  });

  it("inserts only missing directory addresses during backfill and preserves newer facts after restart", async () => {
    const first = address("reef:peer-a", undefined, { label: "Current" })!;
    const other = address("reef:peer-b")!;
    const historical = { ...first, label: "Stale title" };
    await registerConversationAddresses(registryScope(), [first], 100);
    const backfill = (now: number) =>
      registerConversationAddresses(registryScope(), [historical, other], now, undefined, {
        preserveExisting: true,
      });
    const receipts = watchFacts();
    await backfill(200);
    await closeOpenClawAgentDatabasesAsync(tempDir);
    await backfill(300);
    const key = (ref: string) => JSON.stringify(["catalogue", ref]);
    expect(
      receipts.map(({ facts }) => [
        facts.size,
        facts.get(key(first.conversationRef))?.kind,
        facts.get(key(other.conversationRef))?.kind,
      ]),
    ).toEqual([
      [2, "unchanged", "postimage"],
      [2, "unchanged", "unchanged"],
    ]);
    expect(await read(first.conversationRef)).toMatchObject({
      label: "Current",
      firstSeenAt: 100,
      lastSeenAt: 100,
    });
    const added = await read(other.conversationRef);
    expect(added).toMatchObject({ firstSeenAt: 200, lastSeenAt: 200 });
    expectUnbound(added);
  });

  it("selects requested thread aliases before reading session details after a database restart", async () => {
    const topic = (peerId: string, deliveryTarget: string, threadId?: string, accountId = "work") =>
      buildConversationIdentity({
        channel: "reef",
        accountId,
        kind: "direct",
        peerId,
        deliveryTarget,
        threadId,
      })!;
    const matching = [
      topic("chat", "chat", "77"),
      topic("chat/78", "reef:alias"),
      topic("third", "chat/79"),
    ];
    await registerConversationAddresses(
      registryScope(),
      [...matching, topic("chat", "chat", "84"), topic("chat/78", "chat/78", undefined, "other")],
      100,
    );
    await closeOpenClawAgentDatabasesAsync(tempDir);
    const rows = await list({
      channel: "reef",
      threadAddresses: {
        accountId: "work",
        threadIds: ["77", "78", "79"],
        targets: ["chat/77", "chat/78", "chat/79"],
      },
    });
    expect(rows.map((row) => row.conversationRef).toSorted()).toEqual(
      matching.map((row) => row.conversationRef).toSorted(),
    );
  });

  const ownedThread = (threadOwnerId: string, label?: string) =>
    buildConversationIdentity({
      channel: "reef",
      kind: "direct",
      peerId: "peer-a",
      deliveryTarget: "reef:peer-a/topic",
      threadId: "23",
      label,
      metadata: label ? { threadOwnerId, threadSource: "imported" } : { threadOwnerId },
    })!;

  it("isolates imported thread titles and first-seen times when the owner changes across restart", async () => {
    const save = async (at: number, threadOwnerId: string, label?: string) => {
      const identity = ownedThread(threadOwnerId, label);
      await registerConversationAddresses(registryScope(), [identity], at, undefined, {
        preserveExisting: Boolean(label),
      });
      await closeOpenClawAgentDatabasesAsync(tempDir);
      return read(identity.conversationRef);
    };
    await save(100, "first", "Invoices");
    expect(await save(110, "first", "Renamed")).toMatchObject({
      threadOwnerId: "first",
      label: "Invoices",
      firstSeenAt: 100,
      lastSeenAt: 100,
    });
    expect(await save(120, "first")).toMatchObject({
      threadOwnerId: "first",
      label: "Invoices",
      firstSeenAt: 100,
      lastSeenAt: 120,
    });
    expect(await save(200, "second", "Orders")).toMatchObject({
      threadOwnerId: "second",
      label: "Orders",
      firstSeenAt: 200,
      lastSeenAt: 200,
    });
    expect(await save(300, "third")).toMatchObject({
      threadOwnerId: "third",
      firstSeenAt: 300,
      lastSeenAt: 300,
    });
    expect((await read(ownedThread("third").conversationRef))?.label).toBeUndefined();
    expect(await read(ownedThread("first").conversationRef)).toMatchObject({
      label: "Invoices",
      firstSeenAt: 100,
    });
  });

  it("keeps the generated name on a new forum session across a database restart", async () => {
    const { identity, route, sessionKey: key } = importedForumThread();
    const session = sessionScope(key);
    const entry = await updateSessionLastRouteInScope(session, route);
    expect(entry?.displayName).toBeTruthy();
    await updateSessionLastRouteInScope(session, route);
    await closeOpenClawAgentDatabasesAsync(tempDir);
    const saved = await read(identity.conversationRef);
    expect(saved).toMatchObject({ sessionKey: key, label: entry?.displayName, threadId: "82" });
    expect(saved).not.toHaveProperty("importedThread");
    expect(saved).not.toHaveProperty("fallbackLabel");
  });

  it("reads candidate addresses without hydrating unrelated sessions across a database restart", async () => {
    const { identity, route, sessionKey: key } = importedForumThread();
    await updateSessionLastRouteInScope(sessionScope(key), route);
    await closeOpenClawAgentDatabasesAsync(tempDir);
    const observer = observeParentSqlite();
    observe(observer.restore);
    const rows = await list({
      channel: "telegram",
      threadAddresses: { accountId: "work", threadIds: ["82"], targets: ["-1008:topic:82"] },
    });
    expect(rows).toMatchObject([{ conversationRef: identity.conversationRef, threadId: "82" }]);
    expect(rows[0]).not.toHaveProperty("sessionKey");
    expect(rows[0]).not.toHaveProperty("observedFromSession");
    const matches = await list({
      channel: "telegram",
      conversationRefs: rows.map((row) => row.conversationRef),
    });
    expect(matches).toMatchObject([{ conversationRef: identity.conversationRef, sessionKey: key }]);
    expect(await read(identity.conversationRef)).toMatchObject({ sessionKey: key });
    expect(observer.counts).toEqual(emptySqliteCounts());
  });

  it("keeps an imported forum title when only the parent is named across a database restart", async () => {
    const { identity, sessionKey: key } = importedForumThread();
    const session = sessionScope(key);
    await registerConversationAddresses(registryScope(), [identity], 100, undefined, {
      preserveExisting: true,
    });
    const first = await recordForumMessage(session, "Build Team");
    expect(first?.displayName).toBe("telegram:g-build-team");
    expect(first?.topicName).toBeUndefined();
    const imported = {
      sessionKey: key,
      label: "Build history",
      importedThread: true,
      role: "primary",
    };
    expect(await read(identity.conversationRef)).toMatchObject(imported);
    const next = await recordForumMessage(session, "Release Team");
    expect(next?.displayName).toBe("telegram:g-release-team");
    await closeOpenClawAgentDatabasesAsync(tempDir);
    expect(await read(identity.conversationRef)).toMatchObject(imported);
    const renamed = await recordForumMessage(session, "Release Team", "Deployments");
    expect(renamed?.topicName).toBe("Deployments");
    const current = await read(identity.conversationRef);
    expect(current?.label).toBe(renamed?.displayName);
    expect(current).not.toHaveProperty("importedThread");
  });

  it("refreshes a generated forum name without an import across a database restart", async () => {
    const { identity, sessionKey: key } = importedForumThread();
    const session = sessionScope(key);
    await recordForumMessage(session, "Build Team");
    const next = await recordForumMessage(session, "Release Team");
    await closeOpenClawAgentDatabasesAsync(tempDir);
    expect(next?.displayName).toBe("telegram:g-release-team");
    expect(await read(identity.conversationRef)).toMatchObject({
      sessionKey: key,
      label: next?.displayName,
    });
  });

  it("retains an imported title on the first outbound forum session across a database restart", async () => {
    const { identity, route, sessionKey: key } = importedForumThread();
    await registerConversationAddresses(registryScope(), [identity], 100, undefined, {
      preserveExisting: true,
    });
    const session = sessionScope(key);
    const entry = await updateSessionLastRouteInScope(session, route);
    expect(entry?.displayName).toBeTruthy();
    expect(entry?.topicName).toBeUndefined();
    await updateSessionLastRouteInScope(session, route);
    await closeOpenClawAgentDatabasesAsync(tempDir);
    expect(await read(identity.conversationRef)).toMatchObject({
      sessionKey: key,
      role: "primary",
      label: "Build history",
      importedThread: true,
      accountId: "work",
      observedFromSession: true,
    });
  });

  it("preserves explicit default ownership without claiming inbound activity after restart", async () => {
    const { identity, route, sessionKey: key } = importedForumThread(null);
    const session = sessionScope(key);
    const delivery = {
      channel: route.channel,
      accountId: route.accountId,
      target: route.to,
      threadId: String(route.threadId),
    };
    const current = () => resolveCurrentConversationByDelivery(registryScope(), delivery);
    await updateSessionLastRouteInScope(session, { ...route, threadOwnerId: undefined });
    const before = await current();
    expect(before).toMatchObject({ conversation: { sessionKey: key } });
    expect(before).not.toHaveProperty("conversation.threadOwnerId");
    const entry = await updateSessionLastRouteInScope(session, route);
    assert(entry);
    await updateSessionLastRouteInScope(session, { ...route, threadOwnerId: undefined });
    await closeOpenClawAgentDatabasesAsync(tempDir);
    const owner = await resolveCurrentSessionPrimaryConversation({
      ...session,
      sessionId: entry.sessionId,
    });
    expect(owner).toMatchObject({ conversationRef: identity.conversationRef, threadOwnerId: null });
    expect(owner).not.toHaveProperty("routeContextObserved");
    expect(await current()).toMatchObject({
      conversation: { sessionKey: key, threadOwnerId: null },
    });
  });

  it("retains the default owner of an inbound forum route after a restart", async () => {
    const { identity, route, sessionKey } = importedForumThread();
    const session = sessionScope(sessionKey);
    const entry = await updateSessionLastRouteInScope(session, route);
    assert(entry);
    const routeContext = { peerId: identity.peerId, threadOwnerId: null };
    await commitInitialization(session, { routeContext });
    await closeOpenClawAgentDatabasesAsync(tempDir);
    expect(await primary(session, entry.sessionId)).toMatchObject({
      conversationRef: identity.conversationRef,
      threadOwnerId: null,
      routeContextObserved: true,
      routeContext,
    });
  });

  it("links the outbound session only to the selected forum endpoint after restart", async () => {
    const { identity, route, sessionKey: key } = importedForumThread("first");
    const other = { ...importedForumThread("second").identity, label: "Other forum" };
    await registerConversationAddresses(registryScope(), [identity, other], 100, undefined, {
      preserveExisting: true,
    });
    await updateSessionLastRouteInScope(sessionScope(key), route);
    await closeOpenClawAgentDatabasesAsync(tempDir);
    expect(await read(identity.conversationRef)).toMatchObject({
      sessionKey: key,
      label: "Build history",
      threadOwnerId: "first",
      importedThread: true,
    });
    const separate = await read(other.conversationRef);
    expect(separate).toMatchObject({ label: "Other forum", threadOwnerId: "second" });
    expect(separate).not.toHaveProperty("sessionKey");
    expect(await read(identity.conversationRef)).not.toHaveProperty("routeContextObserved");
    const unscoped = importedForumThread(null);
    expect(await read(unscoped.identity.conversationRef)).toBeUndefined();
    // The session key, chat and topic number are unchanged. Only the endpoint moves.
    for (const [owner, selected] of [
      ["second", other],
      [null, unscoped.identity],
      ["first", identity],
    ] as const) {
      await updateSessionLastRouteInScope(sessionScope(key), { ...route, threadOwnerId: owner });
      expect(await read(selected.conversationRef)).toMatchObject({
        sessionKey: key,
        role: "primary",
      });
    }
    expect(await read(identity.conversationRef)).toMatchObject({
      label: "Build history",
      importedThread: true,
    });
    expect(await read(other.conversationRef)).toMatchObject({
      label: "Other forum",
      importedThread: true,
    });
  });

  it("retains another endpoint's import after a native topic rename across a database restart", async () => {
    const { identity, route, sessionKey: key } = importedForumThread("first");
    const other = { ...importedForumThread("second").identity, label: "Other forum" };
    const session = sessionScope(key);
    await registerConversationAddresses(registryScope(), [identity, other], 100, undefined, {
      preserveExisting: true,
    });
    await updateSessionLastRouteInScope(session, route);
    const renamed = await recordForumMessage(session, "Build Team", "Launch plan");
    expect(renamed?.topicName).toBe("Launch plan");
    expect(await read(identity.conversationRef)).toMatchObject({ label: renamed?.displayName });
    await updateSessionLastRouteInScope(session, { ...route, threadOwnerId: "second" });
    await closeOpenClawAgentDatabasesAsync(tempDir);
    expect(await read(other.conversationRef)).toMatchObject({
      role: "primary",
      label: "Other forum",
      importedThread: true,
    });
    await commitInitialization(session, { entry: { updatedAt: 300 } });
    expect(await read(other.conversationRef)).toMatchObject({
      label: "Other forum",
      importedThread: true,
    });
    const published = importedForumThread(null);
    await updateSessionLastRouteInScope(session, published.route);
    const fresh = await read(published.identity.conversationRef);
    expect(fresh).toMatchObject({ sessionKey: key, role: "primary" });
    expect(fresh?.label).toBeUndefined();
    await updateSessionLastRouteInScope(session, route);
    expect(await read(identity.conversationRef)).toMatchObject({
      role: "primary",
      label: renamed?.displayName,
    });
    await updateSessionLastRouteInScope(session, { ...route, threadOwnerId: "second" });
    const second = await recordForumMessage(session, "New team", "Shipment");
    const saved = await read(other.conversationRef);
    expect(saved?.label).toBe(second?.displayName);
    expect(saved).not.toHaveProperty("importedThread");
    expect((await read(identity.conversationRef))?.label).toBe(renamed?.displayName);
  });

  it("keeps a linked session with the original private thread owner across a database restart", async () => {
    const first = ownedThread("first", "Invoices");
    const second = ownedThread("second", "Orders");
    const add = (identity: typeof first, at: number) =>
      registerConversationAddresses(registryScope(), [identity], at, undefined, {
        preserveExisting: true,
      });
    await add(first, 100);
    const to = first.deliveryTarget;
    const message: SessionEntry = {
      sessionId: "original",
      updatedAt: 120,
      chatType: "direct",
      delivery: {
        kind: "external",
        route: { channel: "reef", accountId: "default", target: { to }, thread: { id: "23" } },
        context: { channel: "reef", accountId: "default", to, threadId: "23" },
        origin: { provider: "reef", accountId: "default", to },
      },
    };
    const routeContext = { peerId: first.peerId, threadOwnerId: "first" };
    const sessionKey = "agent:main:reef:direct:peer-a";
    const session = sessionScope(sessionKey);
    await upsertSessionEntry(session, { sessionId: "original", updatedAt: 110 });
    await commitInitialization(session, { entry: message, routeContext });
    const original = await read(first.conversationRef);
    expect(original).toMatchObject({
      sessionKey,
      sessionId: "original",
      role: "primary",
      routeContext,
      observedFromSession: true,
      threadOwnerId: "first",
      label: "Invoices",
    });
    await add(second, 200);
    await closeOpenClawAgentDatabasesAsync(tempDir);
    expect(await read(first.conversationRef)).toEqual(original);
    expect(await primary(session, "original")).toEqual(original);
    const replacement = await read(second.conversationRef);
    expect(replacement).toMatchObject({
      label: "Orders",
      threadOwnerId: "second",
      firstSeenAt: 200,
      lastSeenAt: 200,
    });
    expect([
      replacement?.sessionKey,
      replacement?.sessionId,
      replacement?.role,
      replacement?.observedFromSession,
    ]).toEqual([undefined, undefined, undefined, undefined]);
    expect(second.conversationRef).not.toBe(first.conversationRef);
  });

  it("preserves imported details during address rediscovery across restart", async () => {
    const base = address("reef:peer-a", "reef:peer-a/topic", { threadId: "23" })!;
    const imported = { ...base, label: "Builds", metadata: { threadSource: "imported" } };
    const register = (identity: typeof base, now: number) =>
      registerConversationAddresses(registryScope(), [identity], now);
    await register(imported, 100);
    await closeOpenClawAgentDatabasesAsync(tempDir);
    await register(base, 200);
    await closeOpenClawAgentDatabasesAsync(tempDir);
    expect(await read(base.conversationRef)).toMatchObject({
      label: "Builds",
      importedThread: true,
      firstSeenAt: 100,
      lastSeenAt: 200,
    });
    await register({ ...base, label: "Releases" }, 300);
    const updated = await read(base.conversationRef);
    expect(updated?.label).toBe("Releases");
    expect(updated).not.toHaveProperty("importedThread");
  });

  it("catalogs a directory address without inventing a model-context session", async () => {
    const identity = address("reef:peer-a", undefined, { nativeDirectUserId: "peer-a" });
    await registerConversationAddresses(registryScope(), [identity!], 100);
    const second = address("peer-b", "reef:peer-b");
    const label = "last\u0000literal\\u0000";
    await registerConversationAddresses(
      registryScope(),
      [identity!, second!, { ...identity!, label, nativeDirectUserId: undefined }],
      200,
    );
    const updated = await read(identity!.conversationRef);
    expect(updated).toMatchObject({
      target: "reef:peer-a",
      label,
      firstSeenAt: 100,
      lastSeenAt: 200,
    });
    expect(updated?.nativeDirectUserId).toBeUndefined();
    expectUnbound(updated);
    expect(await read(second!.conversationRef)).toMatchObject({
      target: "reef:peer-b",
      firstSeenAt: 200,
      lastSeenAt: 200,
    });
  });

  it.each(["registration", "authority"] as const)(
    "releases %s resources when a queued database target is replaced",
    async (operation) => {
      const databasePath = path.join(tempDir, "registry.sqlite");
      fs.writeFileSync(databasePath, "");
      const scope = {
        agentId: "main",
        databaseAgentId: "main",
        storePath: databasePath,
        env: { OPENCLAW_STATE_DIR: tempDir },
      };
      const entered = createDeferred();
      const release = createDeferred();
      const held = runOpenClawAgentWorkerWrite(
        { agentId: "main", path: databasePath, env: scope.env },
        async () => {
          entered.resolve();
          await release.promise;
        },
      );
      let pending: Promise<unknown> | undefined;
      const captured = createDeferred();
      const queued = createDeferred();
      const capture = executionOwner.captureOpenClawAgentDatabaseExecutionAsync;
      const enqueue = admissionTurn.runWithSqliteDatabaseAdmissionTurn;
      try {
        await awaitGateBeforeSettlement(entered.promise, held, "Writer did not acquire its lane");
        const captureSpy = vi
          .spyOn(executionOwner, "captureOpenClawAgentDatabaseExecutionAsync")
          .mockImplementation(async (...args) => {
            const execution = await capture(...args);
            captured.resolve();
            return execution;
          });
        const queueSpy = vi
          .spyOn(admissionTurn, "runWithSqliteDatabaseAdmissionTurn")
          .mockImplementation((...args) => {
            const result = enqueue(...args);
            queued.resolve();
            return result;
          });
        onTestFinished(() => {
          captureSpy.mockRestore();
          queueSpy.mockRestore();
        });
        const identity = address("peer-a", "reef:peer-a", { accountId: undefined });
        pending =
          operation === "registration"
            ? registerConversationAddresses(scope, [identity!])
            : withConversationAuthority(
                scope,
                { conversationRef: identity!.conversationRef },
                () => {
                  throw new Error("A replaced target must not grant conversation authority");
                },
              );
        const rejected = expect(pending).rejects.toThrow(
          "Agent database target changed before write admission",
        );
        await awaitGateBeforeSettlement(
          Promise.all([captured.promise, queued.promise]),
          pending,
          "Conversation operation settled before capturing and queuing its target",
        );
        fs.renameSync(databasePath, `${databasePath}.previous`);
        fs.writeFileSync(databasePath, "");
        release.resolve();
        await rejected;
        await held;
        await withAgentDatabaseCloseFence({ path: databasePath }, async (resources) => {
          expect(resources).toEqual([]);
        });
      } finally {
        release.resolve();
        await Promise.allSettled([held, pending]);
      }
    },
  );

  it("rejects an empty conversation reference instead of widening the lookup", async () => {
    const identity = address("reef:peer-b");
    await registerConversationAddresses(registryScope(), [identity!], 100);

    for (const conversationRef of ["", "   "]) {
      await expect(read(conversationRef)).rejects.toThrow(/Invalid conversationRef/);
    }
  });

  it("finds only the live owner matching every delivery coordinate", async () => {
    const scope = { agentId: "main", storePath };
    const sessionKey = "agent:main:googlechat:group:space-a";
    const delivery = {
      channel: "googlechat",
      accountId: "work",
      target: "spaces/space-a",
      threadId: "thread-a",
    };
    await upsertSessionEntry(
      { ...scope, sessionKey },
      {
        sessionId: "space-session",
        updatedAt: 100,
        chatType: "group",
        delivery: {
          kind: "external",
          route: {
            channel: delivery.channel,
            accountId: delivery.accountId,
            target: { to: delivery.target },
            thread: { id: delivery.threadId },
          },
          context: {
            channel: delivery.channel,
            accountId: delivery.accountId,
            to: delivery.target,
            threadId: delivery.threadId,
          },
          origin: {
            provider: delivery.channel,
            accountId: delivery.accountId,
            to: delivery.target,
          },
        },
      },
    );
    expect(await resolveCurrentConversationByDelivery(scope, delivery)).toMatchObject({
      conversation: { sessionKey, sessionId: "space-session", kind: "group" },
    });
    for (const changed of [
      { channel: "slack" },
      { accountId: "personal" },
      { target: "spaces/space-b" },
      { threadId: "thread-b" },
      { threadId: undefined },
    ]) {
      expect(
        await resolveCurrentConversationByDelivery(scope, { ...delivery, ...changed }),
      ).toEqual({ conversation: undefined });
    }
  });

  it("a related Telegram hint preserves only a different primary in the same window", async () => {
    const scope = await seed("original", "discord", "session");
    const original = await primary(scope, "session");
    expect(original).toHaveProperty("role", "primary");
    const hint = {
      ...routedEntry("session", "telegram:group:@roomname", "telegram", 101),
      chatType: "direct" as const,
    };
    await upsertSessionEntry(scope, hint);
    expect((await primary(scope, "session"))?.conversationRef).toBe(original!.conversationRef);
    await upsertSessionEntry(scope, { ...hint, chatType: "group", updatedAt: 102 });
    expect(await primary(scope, "session")).toMatchObject({
      role: "primary",
      kind: "group",
      target: "telegram:group:@roomname",
    });
    await upsertSessionEntry(scope, { ...hint, updatedAt: 103 });
    expect(await primary(scope, "session")).toBeUndefined();
  });

  it("reports ambiguous live owners instead of selecting the newest session", async () => {
    const scope = { agentId: "main", storePath };
    const delivery = { channel: "googlechat", accountId: "default", target: "spaces/shared" };
    for (const index of [1, 2]) {
      await upsertSessionEntry(
        { ...scope, sessionKey: `agent:main:shared-${index}` },
        {
          sessionId: `shared-session-${index}`,
          updatedAt: index * 100,
          chatType: "group",
          delivery: {
            kind: "external",
            route: {
              channel: delivery.channel,
              accountId: delivery.accountId,
              target: { to: delivery.target },
            },
            context: {
              channel: delivery.channel,
              accountId: delivery.accountId,
              to: delivery.target,
            },
            origin: {
              provider: delivery.channel,
              accountId: delivery.accountId,
              to: delivery.target,
            },
          },
        },
      );
    }
    expect(await resolveCurrentConversationByDelivery(scope, delivery)).toEqual({
      ambiguous: true,
    });
  });

  it("round-trips authoritative route context on its conversation association", async () => {
    const scope = await seed("ops", "discord");
    const routeContext = {
      peerId: "canonical-ops",
      guildId: "guild-a",
      parentPeerId: "parent-a",
      memberRoleIds: ["support", "admin"],
    };
    await commitInitialization(scope, { routeContext, entry: { updatedAt: 100 } });
    const canonicalConversation = (await list()).find(
      (conversation) => conversation.peerId === "canonical-ops",
    );
    const conversationRef = canonicalConversation!.conversationRef;
    expect(await primary(scope, "ops-session")).toEqual(canonicalConversation);
    expect(await primary(scope, "another-session")).toBeUndefined();
    expect(
      await primary({ ...scope, sessionKey: "agent:main:discord:channel:another" }, "ops-session"),
    ).toBeUndefined();
    expect(await read(conversationRef)).toMatchObject({
      peerId: "canonical-ops",
      observedFromSession: true,
      routeContextObserved: true,
      routeContext: { ...routeContext, memberRoleIds: ["admin", "support"] },
    });

    await commitInitialization(scope, { entry: { updatedAt: 200 } });
    const resumed = await read(conversationRef);
    expect(resumed!.lastSeenAt).toBe(200);
    expect(resumed).toEqual({ ...canonicalConversation, lastSeenAt: resumed!.lastSeenAt });

    await upsertSessionEntry(scope, {
      totalTokens: 42,
      updatedAt: 300,
    });
    expect(await read(conversationRef)).toEqual(resumed);
    expect(await primary(scope, "ops-session")).toEqual(resumed);

    await commitInitialization(scope, {
      routeContext: { peerId: "canonical-ops", guildId: "guild-b" },
      entry: { updatedAt: 400 },
    });
    const observed = await read(conversationRef);
    expect(observed).toMatchObject({ routeContext: { guildId: "guild-b" } });
    expect(observed!.lastSeenAt).toBe(400);

    await upsertSessionEntry(scope, { label: "generic current write", updatedAt: 200 });
    expect((await list()).filter((conversation) => conversation.role === "primary")).toEqual([
      expect.objectContaining({ conversationRef, peerId: "canonical-ops" }),
    ]);
    const afterCurrentWrite = await read(conversationRef);
    expect(afterCurrentWrite).toMatchObject({
      label: "generic current write",
      routeContextObserved: true,
      routeContext: { guildId: "guild-b" },
    });

    const updatedAssociation = await changeRows((db) =>
      db
        .updateTable("session_conversations")
        .set({ last_seen_at: afterCurrentWrite!.lastSeenAt })
        .where("session_id", "=", "ops-session")
        .where("conversation_id", "=", conversationRef)
        .where("role", "=", "primary"),
    );
    expect(Number(updatedAssociation.numAffectedRows)).toBe(1);
    await closeOpenClawAgentDatabasesAsync(tempDir);
    closeOpenClawAgentDatabasesForTest();

    expect(await read(conversationRef)).not.toMatchObject({ routeContextObserved: true });
    const unobserved = await primary(scope, "ops-session");
    expect(unobserved).toMatchObject({
      conversationRef,
      sessionId: "ops-session",
      role: "primary",
    });
    expect(unobserved?.routeContext).toBeUndefined();
    await upsertSessionEntry(scope, {
      label: "after older writer",
      updatedAt: afterCurrentWrite!.lastSeenAt + 1,
    });
    expect(await read(conversationRef)).not.toMatchObject({ routeContextObserved: true });
  });

  it("keeps route context with each conversation when a shared session changes primary", async () => {
    const scope = sessionScope("agent:main:discord:channel:shared");
    const writeRoute = async (target: string, guildId: string, updatedAt: number) => {
      await upsertSessionEntry(scope, routedEntry("shared-session", target, "discord", updatedAt));
      await commitInitialization(scope, { routeContext: { guildId } });
    };

    await writeRoute("channel:alpha", "guild-alpha", 100);
    await writeRoute("channel:beta", "guild-beta", 200);

    expect(
      (await list({ channel: "discord" }))
        .map(({ target, routeContext }) => ({ target, routeContext }))
        .toSorted((left, right) => left.target.localeCompare(right.target)),
    ).toEqual([
      { target: "channel:alpha", routeContext: { guildId: "guild-alpha" } },
      { target: "channel:beta", routeContext: { guildId: "guild-beta" } },
    ]);
    await changeRows((db) =>
      db
        .updateTable("session_conversations")
        .set({ last_seen_at: 500 })
        .where("session_id", "=", "shared-session")
        .where("role", "=", "related"),
    );
    expect(await primary(scope, "shared-session")).toMatchObject({
      target: "channel:beta",
      routeContext: { guildId: "guild-beta" },
    });
  });

  it("preserves context across an unobserved rollover and clears it on observed-empty ingress", async () => {
    const scope = await seed("rollover", "discord", "before-rollover");
    const routeContext = { guildId: "guild-a", memberRoleIds: ["support"] };
    await commitInitialization(scope, { routeContext });
    await commitInitialization(scope, { entry: { sessionId: "after-rollover", updatedAt: 200 } });
    expect((await list())[0]).toMatchObject({
      sessionId: "after-rollover",
      routeContextObserved: true,
      routeContext,
    });
    expect(await primary(scope, "before-rollover")).toBeUndefined();
    expect(await primary(scope, "after-rollover")).toMatchObject({
      routeContext: { guildId: "guild-a" },
    });

    await commitInitialization(scope, { routeContext: null });
    const cleared = (await list())[0];
    expect(cleared).toMatchObject({
      sessionId: "after-rollover",
      routeContextObserved: true,
    });
    expect(cleared?.routeContext).toBeUndefined();
    expect((await primary(scope, "after-rollover"))?.routeContext).toBeUndefined();
  });

  it.each([
    { entry_valid: 0 },
    { entry_json: JSON.stringify({ sessionId: "wrong-session", updatedAt: 100 }) },
  ])("does not bind an invalid current entry to its primary address: %j", async (invalid) => {
    const scope = await seed();
    await changeRows((db) =>
      db.updateTable("session_nodes").set(invalid).where("session_key", "=", scope.sessionKey),
    );
    expect(await primary(scope, "peer-a-session")).toBeUndefined();
    if (invalid.entry_json !== undefined) {
      const [conversation] = await list();
      expect(conversation).toMatchObject({ target: "reef:peer-a" });
      expect([conversation?.sessionId, conversation?.sessionKey]).toEqual([undefined, undefined]);
    }
  });

  it("orders fresh directory addresses with session-backed conversation activity", async () => {
    await seed();
    const freshIdentity = address("reef:peer-b");
    const freshAt = Date.now() + 1_000;
    await registerConversationAddresses(registryScope(), [freshIdentity!], freshAt);

    expect(await list({ channel: "reef", limit: 1 })).toEqual([
      expect.objectContaining({
        conversationRef: freshIdentity?.conversationRef,
        target: "reef:peer-b",
        lastSeenAt: freshAt,
      }),
    ]);
  });

  it("keeps a live binding when newer historical activity has no current entry", async () => {
    const liveSessionKey = "agent:main:reef:direct:peer-a-live";
    const staleSessionKey = "agent:main:reef:direct:peer-a-stale";
    for (const [sessionKey, sessionId] of [
      [liveSessionKey, "live-session"],
      [staleSessionKey, "stale-session"],
    ] as const) {
      await upsertSessionEntry(sessionScope(sessionKey), routedEntry(sessionId, "reef:peer-a"));
    }
    const database = await reopenDatabase(registryScope());
    const db = getSessionKysely(database.db);
    for (const [sessionId, lastSeenAt] of [
      ["live-session", 100],
      ["stale-session", 200],
    ] as const) {
      executeSqliteQuerySync(
        database.db,
        db
          .updateTable("session_conversations")
          .set({ last_seen_at: lastSeenAt })
          .where("session_id", "=", sessionId),
      );
    }
    executeSqliteQuerySync(
      database.db,
      db.deleteFrom("session_nodes").where("session_key", "=", staleSessionKey),
    );

    expect((await list({ channel: "reef", limit: 1 }))[0]).toMatchObject({
      target: "reef:peer-a",
      sessionId: "live-session",
      sessionKey: liveSessionKey,
      lastSeenAt: 100,
    });
  });

  it("retains a deleted session's address without exposing a stale binding", async () => {
    const scope = await seed("peer-a", "reef", "deleted-session");
    const [linked] = await list({ channel: "reef" });

    await deleteSessionEntryLifecycle({
      ...registryScope(),
      target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] },
      archiveTranscript: false,
    });
    expect(await primary(scope, "deleted-session")).toBeUndefined();

    const retained = await read(linked?.conversationRef ?? "missing");
    expect(retained).toMatchObject({
      conversationRef: linked?.conversationRef,
      target: "reef:peer-a",
    });
    expectUnbound(retained);
  });

  it("keeps native association roles and publications atomic across rollback", async () => {
    const scope = sessionScope("agent:main:receipt");
    const sessionId = "receipt-session";
    await upsertSessionEntry(scope, { sessionId, updatedAt: 1 });
    const options = toDatabaseOptions(resolveSqliteReadScope(scope));
    const identities = ["first", "second"].map((peerId) =>
      address(peerId, undefined, { channel: "fixture", kind: "channel" })!,
    );
    const write = (index: number, updatedAt: number, routeContext?: { guildId: string }) =>
      runOpenClawAgentWriteTransaction((database) => {
        const identity = identities[index]!;
        upsertConversationIdentities(
          database,
          prepareConversationIdentities([identity]),
          updatedAt,
        );
        linkSessionConversation({
          database,
          sessionId,
          conversation: { identity, role: "primary", routeContext },
          updatedAt,
        });
      }, options);
    const first = { guildId: "first-guild" };
    const second = { guildId: "second-guild" };
    const readLinks = () =>
      Promise.all(identities.map(({ conversationRef }) => read(conversationRef)));
    write(0, 10, first);
    const receipts = watchFacts();
    write(1, 20, second);
    const committed = await readLinks();
    expect(committed).toMatchObject([
      { role: "related", lastSeenAt: 20, routeContext: first },
      { role: "primary", lastSeenAt: 20, routeContext: second },
    ]);
    const committedReceipts = [...receipts];
    expect(() =>
      runOpenClawAgentWriteTransaction(() => {
        write(0, 30, { guildId: "rolled-back" });
        throw new Error("rollback conversation");
      }, options),
    ).toThrow("rollback conversation");
    expect(receipts).toEqual(committedReceipts);
    expect(await readLinks()).toEqual(committed);
    write(0, 40);
    expect(await readLinks()).toMatchObject([
      { role: "primary", lastSeenAt: 40, routeContext: first },
      { role: "related", lastSeenAt: 40, routeContext: second },
    ]);
  });

  it("publishes binding facts without transporting large catalogue metadata", async () => {
    const scope = registryScope();
    const identity = address("large-catalogue", undefined, { channel: "fixture" })!;
    identity.metadata = {
      payload: "\0".repeat(Math.floor(SQLITE_WORKER_MAX_MESSAGE_BYTES / 6) + 1),
    };
    const events: string[] = [];
    const receipts = watchFacts(() => {
      events.push("facts");
    });
    await expect(registerConversationAddresses(scope, [identity], 100)).resolves.toBeUndefined();
    events.push("reply");
    const database = openDatabase(scope);
    expect(
      database.db
        .prepare(
          "SELECT length(metadata_json) AS bytes, updated_at FROM conversations WHERE conversation_id = ?",
        )
        .get(identity.conversationRef),
    ).toEqual({
      bytes: JSON.stringify(identity.metadata).length,
      updated_at: 100,
    });
    expect(events).toEqual(["facts", "reply"]);
    expect(receipts).toHaveLength(1);
  });
});
