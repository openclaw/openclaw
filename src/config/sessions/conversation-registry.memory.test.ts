import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { assertConversationAuthority } from "./conversation-authority.js";
import * as deliveryStore from "./conversation-delivery-store.js";
import {
  conversationEntry,
  conversationRef,
  importedForumThread,
  recordForumMessage,
} from "./conversation-delivery-store.test-support.js";
import { buildConversationIdentity } from "./conversation-identity.js";
import * as registry from "./conversation-registry.js";
import { resolveConversationRouteFingerprint } from "./conversation-route-fingerprint.js";
import { updateSessionLastRouteInScope } from "./session-accessor.sqlite-entry.js";
import { withTranscriptWriteSequence } from "./session-accessor.sqlite-transcript-write.js";
import type { SessionActor, SessionActorAuthority } from "./session-actor-contract.js";
import { memorySessionActorOwners } from "./session-actor-memory-owner.js";
import {
  commitMemory,
  failSessionActorMemoryPublication,
} from "./session-actor-memory-publication.test-support.js";
import { acquireSessionActorStorage } from "./session-actor-storage-acquisition.js";
import { runWithSessionActorStorage } from "./session-actor-storage-binding.js";
import type { SessionActorStorageWrites } from "./session-actor-storage-contract.js";
import { readSessionActorStorageResult } from "./session-actor-storage-result.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

function mutate<Key extends keyof SessionActorStorageWrites>(
  actor: SessionActor,
  type: Key,
  input: SessionActorStorageWrites[Key]["input"],
) {
  return actor.storage!.mutate({ type, input }, authority);
}
async function commit<Key extends keyof SessionActorStorageWrites>(
  ...args: Parameters<typeof mutate<Key>>
) {
  return readSessionActorStorageResult(await mutate(...args));
}
const patch = (actor: SessionActor, fields: Partial<SessionEntry>) =>
  commit(actor, "session.entry.patch", { operation: { kind: "fields", patch: fields } });

vi.mock("node:sqlite", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:sqlite")>()),
  DatabaseSync: vi.fn(function () {
    throw new Error("Memory conversation opened SQLite");
  }),
}));
vi.mock("node:worker_threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:worker_threads")>()),
  Worker: vi.fn(function () {
    throw new Error("Memory conversation allocated a worker");
  }),
}));

const authority: SessionActorAuthority = { assertCurrent() {}, authorize() {} };
const lifetime = { assertCurrent() {}, assertReadable() {} };
const env = { OPENCLAW_STATE_DIR: "/synthetic/memory-conversation-registry" };
const scope = {
  agentId: "main",
  env,
  storePath: resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env }),
};
const sessionKey = "agent:main:dashboard:incognito-conversation-registry";
const read = (ref: string) => registry.readConversation(scope, ref);
const register = registry.registerConversationAddresses.bind(null, scope);
const current = (ref: string) => registry.resolveCurrentConversationSession(scope, ref);
const list = () => registry.listConversations(scope);
const ownerTarget = { agentId: scope.agentId, path: scope.storePath };
const readOwner = () => memorySessionActorOwners.read(ownerTarget)!;
afterEach(() => memorySessionActorOwners.reset());
const primary = (sessionId: string) =>
  registry.resolveCurrentSessionPrimaryConversation({ ...scope, sessionKey, sessionId });
const address = (peerId: string) =>
  buildConversationIdentity({
    channel: "reef",
    kind: "direct",
    peerId,
    deliveryTarget: `reef:${peerId}`,
  })!;

function entry(target: string, updatedAt = 1): SessionEntry {
  return {
    sessionId: "first",
    updatedAt,
    chatType: "channel",
    delivery: {
      kind: "external",
      route: { channel: "discord", target: { to: target } },
      context: { channel: "discord", accountId: "default", to: target },
      origin: { provider: "discord", accountId: "default", chatType: "channel", to: target },
    },
  };
}
async function createMemoryConversation(
  key: string,
  input: SessionActorStorageWrites["session.entry.create"]["input"],
) {
  const acquireBinding = async () =>
    (await acquireSessionActorStorage(
      { ...scope, sessionKey: key },
      { authority, lifetime, create: true },
    ))!;
  const binding = await acquireBinding();
  const { actor } = binding;
  const created = await commitMemory(actor.storage!, "session.entry.create", input, authority);
  return {
    binding,
    actor,
    created,
    owner: readOwner(),
    acquire: async () => (await acquireBinding()).actor,
  };
}
const fixture = () =>
  createMemoryConversation(sessionKey, {
    entry: entry("channel:ops"),
    routeContext: { peerId: "canonical-ops", guildId: "guild-a" },
  });

describe("memory conversation registry", () => {
  it("observes a memory owner created after capturing absent conversation authority", async () => {
    const identity = buildConversationIdentity({
      channel: "discord",
      accountId: "default",
      kind: "channel",
      peerId: "canonical-ops",
      deliveryTarget: "channel:ops",
    })!;
    const captured = await registry.captureConversationBindingFacts(scope, [
      identity.conversationRef,
    ]);
    try {
      expect(captured.currentSessionKey(identity.conversationRef)).toBeNull();
      await fixture();
      expect(captured.currentSessionKey(identity.conversationRef)).toBe(sessionKey);
    } finally {
      captured.release();
    }
  });

  it("registers an address catalogue without manufacturing a session", async () => {
    const identity = address("catalogue");
    await register([identity], 1);
    expect(await read(identity.conversationRef)).toHaveProperty("target", "reef:catalogue");
    expect(readOwner().listSessions(authority)).toEqual([]);
  });

  it("returns preserved and newly discovered addresses together without refreshing old labels", async () => {
    const first = { ...address("first"), label: "Current" };
    const next = address("next");
    const options = { preserveExisting: true, query: { channel: "reef" } };
    await register([first], 100, undefined, options);
    const replay = (at: number) =>
      register([{ ...first, label: "Historical" }, next], at, undefined, options);
    for (const at of [200, 300]) {
      expect(await replay(at)).toMatchObject([
        { target: "reef:next", firstSeenAt: 200, lastSeenAt: 200 },
        { target: "reef:first", label: "Current", firstSeenAt: 100, lastSeenAt: 100 },
      ]);
    }
    expect(readOwner().listSessions(authority)).toEqual([]);
  });

  it("selects requested thread aliases before reading session details in memory", async () => {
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
    await register(
      [...matching, topic("chat", "chat", "84"), topic("chat/78", "chat/78", undefined, "other")],
      100,
    );

    const rows = await registry.listConversations(scope, {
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

  it("isolates imported thread titles and first-seen times when the owner changes in memory", async () => {
    const save = async (at: number, threadOwnerId: string, label?: string) => {
      const identity = ownedThread(threadOwnerId, label);
      await register([identity], at, undefined, {
        preserveExisting: Boolean(label),
      });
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

  it("keeps the generated name on a new forum session in memory", async () => {
    const { identity, route, sessionKey: key } = importedForumThread();
    const session = { ...scope, sessionKey: key };
    const firstRoute = await updateSessionLastRouteInScope(session, route);
    expect(firstRoute?.displayName).toBeTruthy();
    await updateSessionLastRouteInScope(session, route);
    const saved = await read(identity.conversationRef);
    expect(saved).toMatchObject({
      sessionKey: key,
      label: firstRoute?.displayName,
      threadId: "82",
    });
    expect(saved).not.toHaveProperty("importedThread");
    expect(saved).not.toHaveProperty("fallbackLabel");
  });

  it("reads candidate addresses without hydrating unrelated sessions in memory", async () => {
    const { identity, route, sessionKey: key } = importedForumThread();
    await updateSessionLastRouteInScope({ ...scope, sessionKey: key }, route);
    const rows = await registry.listConversations(scope, {
      channel: "telegram",
      threadAddresses: { accountId: "work", threadIds: ["82"], targets: ["-1008:topic:82"] },
    });
    expect(rows).toMatchObject([{ conversationRef: identity.conversationRef, threadId: "82" }]);
    expect(rows[0]).not.toHaveProperty("sessionKey");
    expect(rows[0]).not.toHaveProperty("observedFromSession");
    expect(await read(identity.conversationRef)).toMatchObject({ sessionKey: key });
  });

  it("keeps an imported forum title when only the parent is named in memory", async () => {
    const { identity, sessionKey: key } = importedForumThread();
    const session = { ...scope, sessionKey: key };
    await register([identity], 100, undefined, { preserveExisting: true });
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
    expect(await read(identity.conversationRef)).toMatchObject(imported);
    const renamed = await recordForumMessage(session, "Release Team", "Deployments");
    expect(renamed?.topicName).toBe("Deployments");
    const renamedRow = await read(identity.conversationRef);
    expect(renamedRow?.label).toBe(renamed?.displayName);
    expect(renamedRow).not.toHaveProperty("importedThread");
  });

  it("refreshes a generated forum name without an import in memory", async () => {
    const { identity, sessionKey: key } = importedForumThread();
    const session = { ...scope, sessionKey: key };
    await recordForumMessage(session, "Build Team");
    const next = await recordForumMessage(session, "Release Team");
    expect(next?.displayName).toBe("telegram:g-release-team");
    expect(await read(identity.conversationRef)).toMatchObject({
      sessionKey: key,
      label: next?.displayName,
    });
  });

  it("refuses a locked mirror after the same session moves to another owner in memory", async () => {
    const { identity, route, sessionKey: key } = importedForumThread("first");
    const session = { ...scope, sessionKey: key };
    const routedSession = await updateSessionLastRouteInScope(session, route);
    assert(routedSession);
    const selected = { ...session, sessionId: routedSession.sessionId };
    expect(await registry.resolveCurrentSessionPrimaryConversation(selected)).toMatchObject({
      conversationRef: identity.conversationRef,
    });
    await updateSessionLastRouteInScope(session, { ...route, threadOwnerId: "second" });
    const events = () => withTranscriptWriteSequence(selected, (locked) => locked.readEvents());
    const before = await events();
    const message = { role: "assistant", content: "stale" };
    await expect(
      withTranscriptWriteSequence(
        { ...selected, expectedPrimaryConversationRef: identity.conversationRef },
        (locked) => locked.appendMessage({ message }),
      ),
    ).rejects.toMatchObject({ name: "SessionTranscriptWriterClaimReboundError" });
    expect(await events()).toEqual(before);
  });

  it("retains an imported title on the first outbound forum session in memory", async () => {
    const { identity, route, sessionKey: key } = importedForumThread();
    await register([identity], 100, undefined, { preserveExisting: true });
    const session = { ...scope, sessionKey: key };
    const firstRoute = await updateSessionLastRouteInScope(session, route);
    expect(firstRoute?.displayName).toBeTruthy();
    expect(firstRoute?.topicName).toBeUndefined();
    await updateSessionLastRouteInScope(session, route);
    expect(await read(identity.conversationRef)).toMatchObject({
      sessionKey: key,
      role: "primary",
      label: "Build history",
      importedThread: true,
      accountId: "work",
      observedFromSession: true,
    });
  });

  it("preserves explicit default ownership without claiming inbound activity in memory", async () => {
    const { identity, route, sessionKey: key } = importedForumThread(null);
    const session = { ...scope, sessionKey: key };
    const delivery = {
      channel: route.channel,
      accountId: route.accountId,
      target: route.to,
      threadId: String(route.threadId),
    };
    const lookupDelivery = () => registry.resolveCurrentConversationByDelivery(scope, delivery);
    await updateSessionLastRouteInScope(session, { ...route, threadOwnerId: undefined });
    const before = await lookupDelivery();
    expect(before).toMatchObject({ conversation: { sessionKey: key } });
    expect(before).not.toHaveProperty("conversation.threadOwnerId");
    const routedSession = await updateSessionLastRouteInScope(session, route);
    assert(routedSession);
    await updateSessionLastRouteInScope(session, { ...route, threadOwnerId: undefined });
    const owner = await registry.resolveCurrentSessionPrimaryConversation({
      ...session,
      sessionId: routedSession.sessionId,
    });
    expect(owner).toMatchObject({ conversationRef: identity.conversationRef, threadOwnerId: null });
    expect(owner).not.toHaveProperty("routeContextObserved");
    expect(await lookupDelivery()).toMatchObject({
      conversation: { sessionKey: key, threadOwnerId: null },
    });
  });

  it("links the outbound session only to the selected forum endpoint in memory", async () => {
    const { identity, route, sessionKey: key } = importedForumThread("first");
    const other = { ...importedForumThread("second").identity, label: "Other forum" };
    await register([identity, other], 100, undefined, {
      preserveExisting: true,
    });
    await updateSessionLastRouteInScope({ ...scope, sessionKey: key }, route);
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
      await updateSessionLastRouteInScope(
        { ...scope, sessionKey: key },
        { ...route, threadOwnerId: owner },
      );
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

  it("retains another endpoint's import after a native topic rename in memory", async () => {
    const { identity, route, sessionKey: key } = importedForumThread("first");
    const other = { ...importedForumThread("second").identity, label: "Other forum" };
    const session = { ...scope, sessionKey: key };
    await register([identity, other], 100, undefined, { preserveExisting: true });
    await updateSessionLastRouteInScope(session, route);
    const renamed = await recordForumMessage(session, "Build Team", "Launch plan");
    expect(renamed?.topicName).toBe("Launch plan");
    expect(await read(identity.conversationRef)).toMatchObject({ label: renamed?.displayName });
    await updateSessionLastRouteInScope(session, { ...route, threadOwnerId: "second" });
    expect(await read(other.conversationRef)).toMatchObject({
      role: "primary",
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

  it("keeps a linked session with the original private thread owner in memory", async () => {
    const first = ownedThread("first", "Invoices");
    const second = ownedThread("second", "Orders");
    const add = (identity: typeof first, at: number) =>
      register([identity], at, undefined, { preserveExisting: true });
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
    await createMemoryConversation(sessionKey, { entry: message, routeContext });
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
    expect(await read(first.conversationRef)).toEqual(original);
    expect(await primary("original")).toEqual(original);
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

  it("preserves imported details during address rediscovery in memory", async () => {
    const known = address("current");
    const base = address("archive");
    const imported = { ...base, label: "Builds", metadata: { threadSource: "imported" } };
    await register([known], 1);
    await register([{ ...known, metadata: imported.metadata }, imported], 2, undefined, {
      preserveExisting: true,
    });
    await register([base], 3);
    expect(await read(base.conversationRef)).toMatchObject({
      target: "reef:archive",
      label: "Builds",
      importedThread: true,
      firstSeenAt: 2,
      lastSeenAt: 3,
    });
    expect(await read(known.conversationRef)).not.toHaveProperty("importedThread");
    await register([{ ...base, label: "Releases" }], 4);
    const updated = await read(base.conversationRef);
    expect(updated?.label).toBe("Releases");
    expect(updated).not.toHaveProperty("importedThread");
  });

  it("filters exact delivery coordinates without hiding ambiguous owners or changing catalogue deduplication", async () => {
    const { binding } = await fixture();
    await runWithSessionActorStorage(binding, async () => {
      const delivery = { channel: "discord", accountId: "default", target: "channel:ops" };
      expect(await registry.resolveCurrentConversationByDelivery(scope, delivery)).toMatchObject({
        conversation: { sessionKey, sessionId: "first", target: delivery.target },
      });
      for (const changed of [
        { channel: "slack" },
        { accountId: "other" },
        { target: "channel:other" },
        { threadId: "thread-a" },
      ]) {
        expect(
          await registry.resolveCurrentConversationByDelivery(scope, { ...delivery, ...changed }),
        ).toEqual({ conversation: undefined });
      }
      const secondKey = `${sessionKey}-second`;
      await createMemoryConversation(secondKey, {
        entry: { ...entry(delivery.target, 2), sessionId: "second" },
        routeContext: { peerId: "canonical-ops", guildId: "guild-a" },
      });
      expect(await registry.resolveCurrentConversationByDelivery(scope, delivery)).toEqual({
        ambiguous: true,
      });
      expect(await registry.listConversations(scope)).toMatchObject([
        { target: delivery.target, sessionKey: secondKey, sessionId: "second" },
      ]);
    });
  });

  it("keeps its primary through an unrelated group hint but not a demotion of that primary", async () => {
    const { actor, created } = await fixture();
    const original = await primary(created.sessionId);
    expect(original).toMatchObject({ role: "primary", target: "channel:ops" });
    const to = "telegram:staff:-100123:topic:7";
    const hint = {
      chatType: "direct" as const,
      delivery: {
        kind: "external" as const,
        context: { channel: "telegram", to },
        route: { channel: "telegram", target: { to } },
        origin: { provider: "telegram", to },
      },
    };
    await patch(actor, hint);
    expect(await primary(created.sessionId)).toEqual(original);
    expect(await list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "group", role: "related", target: to }),
      ]),
    );
    await patch(actor, { chatType: "group" });
    expect(await primary(created.sessionId)).toMatchObject({ role: "primary", target: to });
    await patch(actor, hint);
    expect(await primary(created.sessionId)).toBeUndefined();
  });

  it("keeps both owners of canonical Telegram General in an alias lookup", async () => {
    const target = "telegram:-100123:topic:1";
    for (const index of [1, 2]) {
      await createMemoryConversation(`${sessionKey}-${index}`, {
        entry: {
          sessionId: `general-${index}`,
          updatedAt: index,
          chatType: "group",
          delivery: {
            kind: "external",
            context: { channel: "telegram", to: target, threadId: 1 },
            route: { channel: "telegram", target: { to: target }, thread: { id: "1" } },
            origin: { provider: "telegram", to: target, chatType: "group", threadId: 1 },
          },
        },
      });
    }
    expect(
      await registry.resolveCurrentConversationByDelivery(scope, {
        channel: "telegram",
        accountId: "default",
        target,
        threadId: "1",
      }),
    ).toEqual({ ambiguous: true });
  });

  it("retains observed identity through generic writes and changes current bindings at rebind/reset", async () => {
    const { actor, acquire, created } = await fixture();
    const initial = await primary(created.sessionId);
    expect(initial).toMatchObject({
      peerId: "canonical-ops",
      routeContext: { guildId: "guild-a" },
      routeContextObserved: true,
    });
    await commit(actor, "session.lifecycle.reset", {
      expected: created,
      nextEntry: { ...created, updatedAt: 2 },
    });
    const resumed = await read(initial!.conversationRef);
    expect(resumed).toEqual({ ...initial, lastSeenAt: 2 });
    await patch(actor, { totalTokens: 42, updatedAt: 3 });
    expect(await read(initial!.conversationRef)).toEqual(resumed);
    expect(await primary(created.sessionId)).toEqual(resumed);
    const updated = await patch(actor, { label: "renamed", updatedAt: 2 });
    expect(await read(initial!.conversationRef)).toMatchObject({
      conversationRef: initial!.conversationRef,
      peerId: "canonical-ops",
      label: "renamed",
      routeContext: { guildId: "guild-a" },
    });
    const rebound = await commit(actor, "session.entry.replace", {
      expected: updated,
      entry: entry("channel:other", 3),
    });
    expect(current(initial!.conversationRef)).toBeUndefined();
    const reboundConversation = await primary("first");
    expect(reboundConversation).toMatchObject({ target: "channel:other", role: "primary" });
    expect(await read(initial!.conversationRef)).toHaveProperty("role", "related");
    await commit(actor, "session.lifecycle.reset", {
      expected: rebound,
      nextEntry: { ...rebound!, sessionId: "second", updatedAt: 4 },
    });
    await acquire();
    expect(current(reboundConversation!.conversationRef)).toEqual({
      sessionKey,
      sessionId: "second",
    });
    expect(await primary("first")).toBeUndefined();
  });

  it("uses stored associations for source predicates and the route fingerprint at external effects", async () => {
    const { actor, owner } = await fixture();
    const conversation = (await list())[0]!;
    const expected = {
      conversationRef: conversation.conversationRef,
      expectedRouteFingerprint: resolveConversationRouteFingerprint(conversation),
      expectedSessionId: "first",
      expectedSessionKey: sessionKey,
    };
    const source = {
      source: {
        agentId: scope.agentId,
        path: scope.storePath,
        databaseIdentity: owner.identity.incarnation,
      },
      sessionKey,
      fields: ["sessionId" as const],
      expected: { sessionId: "first" },
      conversationAlternatives: [[{ conversationRef: conversation.conversationRef, sessionKey }]],
    };
    const guardedPatch = () =>
      mutate(actor, "session.entry.patch", {
        operation: { kind: "fields", patch: { label: "allowed" } },
        guards: { sources: [source] },
      });
    expect((await guardedPatch()).kind).toBe("committed");
    const sent = vi.fn();
    const send = () =>
      registry.withConversationAuthority(
        scope,
        { conversationRef: conversation.conversationRef },
        (facts) => {
          assertConversationAuthority(facts.conversation, expected);
          return () => sent();
        },
      );
    await send();
    expect(sent).toHaveBeenCalledOnce();
    await patch(actor, { delivery: entry("channel:new").delivery });
    expect(await guardedPatch()).toMatchObject({
      kind: "rolled-back",
      error: { message: "Session source changed before entry mutation" },
    });
    const changedAddress = buildConversationIdentity({
      channel: conversation.channel,
      accountId: conversation.accountId,
      kind: conversation.kind,
      peerId: conversation.peerId,
      deliveryTarget: "channel:retargeted",
    })!;
    await register([changedAddress], 20);
    expect(
      await mutate(actor, "session.entry.patch", {
        operation: { kind: "fields", patch: { label: "stale" } },
        guards: { conversation: expected },
      }),
    ).toMatchObject({ kind: "rolled-back", error: { name: "ConversationAuthorityError" } });
    await expect(send()).rejects.toThrow("Conversation is no longer available");
    expect(sent).toHaveBeenCalledOnce();
  });

  it("selects eligible addresses once at registration and never exposes mutable owner records", async () => {
    const { actor } = await fixture();
    const eligible = address("yes");
    const excluded = address("no");
    const select = vi.fn(() => [true, false]);
    const registered = await register([eligible, excluded], 100, select, {
      query: { channel: "reef" },
    });
    expect(select).toHaveBeenCalledOnce();
    expect(registered).toHaveLength(1);
    registered![0]!.target = "changed-by-reader";
    expect(await read(eligible.conversationRef)).toHaveProperty("target", "reef:yes");
    expect(await read(excluded.conversationRef)).toBeUndefined();
    await expect(read(" ")).rejects.toThrow("Invalid conversationRef");
    const pending = register([excluded], 200, () => {
      throw new Error("transport closed");
    });
    await expect(pending).rejects.toThrow("transport closed");
    expect(await read(excluded.conversationRef)).toBeUndefined();
    expect((await actor.read(authority)).entry?.sessionId).toBe("first");
    await commit(actor, "session.lifecycle.delete", {});
    expect(await read(eligible.conversationRef)).toHaveProperty("target", "reef:yes");
    expect(current(eligible.conversationRef)).toBeUndefined();
    memorySessionActorOwners.closeDatabase(ownerTarget);
    expect(await list()).toEqual([]);
  });
});

describe("memory conversation delivery", () => {
  const key = "agent:main:dashboard:incognito-conversation";
  const sessionId = "conversation-1";
  const sendInput = {
    operationKind: "send" as const,
    conversationRef,
    sourceSessionKey: key,
    message: "hello",
    preparedMessageId: "prepared-1",
  };
  const turnInput = { operationKind: "turn" as const, conversationRef, message: "question" };
  const delivery = {
    get: deliveryStore.getConversationDeliveryOperation.bind(null, scope),
    begin: deliveryStore.beginConversationDeliveryOperation.bind(null, scope),
    queue: deliveryStore.markConversationDeliveryQueued.bind(null, scope),
    send: deliveryStore.markConversationDeliverySent.bind(null, scope),
    reply: deliveryStore.markConversationDeliveryReplied.bind(null, scope),
    find: (replyToId: string) =>
      deliveryStore.findConversationTurnDeliveryByReplyTarget(scope, {
        conversationRef,
        replyToId,
      }),
  };

  const deliveryFixture = () =>
    createMemoryConversation(key, { entry: conversationEntry(sessionId, 1), cwd: "/synthetic" });

  it("reports a bound publication failure while retaining the delivery receipt", async () => {
    const { binding } = await deliveryFixture();
    const input = { ...sendInput, operationId: "send", preparedMessageId: "prepared" };
    const stop = failSessionActorMemoryPublication(key);
    try {
      await expect(
        runWithSessionActorStorage(binding, () => delivery.begin(input)),
      ).rejects.toMatchObject({ name: "SessionActorStorageCommittedError" });
    } finally {
      stop();
    }
    const receipt = await delivery.get(input.operationId);
    expect(receipt).toMatchObject({ status: "created", preparedMessageId: "prepared" });
    expect(await delivery.begin(input)).toMatchObject({ created: false });
  });

  it("shares one receipt across retries and rejects reused input without changing it", async () => {
    await deliveryFixture();
    const input = { ...sendInput, operationId: "send-1" };
    expect(await delivery.get("send-1")).toBeUndefined();
    const [first, retry] = await Promise.all([
      delivery.begin(input),
      delivery.begin({ ...input, operationId: " send-1 " }),
    ]);
    expect(first).toMatchObject({ created: true, record: { status: "created", channel: "reef" } });
    expect(retry).toEqual({ created: false, record: first.record });
    await expect(delivery.begin({ ...input, message: "different" })).rejects.toBeInstanceOf(
      deliveryStore.ConversationDeliveryInputError,
    );
    await expect(delivery.get("send-1", { ...input, message: "different" })).rejects.toBeInstanceOf(
      deliveryStore.ConversationDeliveryInputError,
    );
    expect(await delivery.get("send-1", input)).toEqual(first.record);
    first.record.status = "replied";
    expect(await delivery.get("send-1")).toMatchObject({ status: "created" });
  });

  it("publishes transitions immediately and keeps a late send callback from regressing a reply", async () => {
    const { actor } = await deliveryFixture();
    await delivery.begin({ ...turnInput, operationId: "turn-1", preparedMessageId: "prepared-1" });
    const queued = await delivery.queue("turn-1", "queue-1");
    expect(await delivery.find("prepared-1")).toEqual(queued);
    const sent = await delivery.send("turn-1", "platform-1");
    expect(await delivery.get("turn-1")).toEqual(sent);
    const replied = await delivery.reply({
      operationId: "turn-1",
      session: { sessionKey: key, sessionId },
      reply: { messageId: "reply-1", replyToId: "platform-1", text: "answer", timestamp: 100 },
    });
    expect(replied).toMatchObject({ status: "replied", reply: { text: "answer" } });
    expect(await delivery.send("turn-1", "late-platform")).toEqual(replied);
    expect(await delivery.find("platform-1")).toEqual(replied);
    expect(queued.status).toBe("queued");
    await commitMemory(actor.storage, "session.lifecycle.delete", {}, authority);
    expect(await delivery.get("turn-1")).toEqual(replied);
    memorySessionActorOwners.closeDatabase({ agentId: scope.agentId, path: scope.storePath });
    expect(await delivery.get("turn-1")).toBeUndefined();
  });

  it("refuses captured replies to a replaced conversation and retains effect-time authority", async () => {
    const { actor, created: currentEntry } = await deliveryFixture();
    await delivery.begin({ ...turnInput, operationId: "turn-reset" });
    await delivery.queue("turn-reset", "queue-reset");
    await commit(actor, "session.lifecycle.reset", {
      expected: currentEntry,
      nextEntry: { ...currentEntry, sessionId: "conversation-2", lifecycleRevision: "reset-2" },
    });
    const params = {
      operationId: "turn-reset",
      reply: { messageId: "reply-reset", text: "answer", timestamp: 200 },
    };
    await expect(
      delivery.reply({ ...params, session: { sessionKey: key, sessionId } }),
    ).rejects.toThrow("session changed before captured reply persistence");
    await expect(
      delivery.reply(params, () => {
        throw new Error("transport authority revoked");
      }),
    ).rejects.toThrow("transport authority revoked");
    expect(await delivery.get("turn-reset")).toMatchObject({ status: "queued" });
    expect(
      await delivery.reply({
        ...params,
        session: { sessionKey: key, sessionId: "conversation-2", lifecycleRevision: "reset-2" },
      }),
    ).toMatchObject({ status: "replied", reply: { messageId: "reply-reset" } });
  });
});
