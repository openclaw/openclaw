// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  captureChatOutboxRecoveryDestination as captureDestination,
  discardChatOutboxRecovery,
  restoreChatOutboxRecovery as restoreRecovery,
} from "../../lib/chat/outbox-recovery-mutations.runtime.ts";
import { readChatOutboxRecovery as readRecovery } from "../../lib/chat/outbox-recovery.ts";
import {
  MAX_STORED_SESSIONS,
  normalizeStoredQueueItem,
  sameQueuedDeliveryVersion,
} from "../../lib/chat/outbox-store-codec.ts";
import { listStoredChatOutboxes as listOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { retireStoredComposerDrafts } from "../../lib/chat/outbox-store-retirement.ts";
import { outboxStorageScope, storedChatDraftScopeKey } from "../../lib/chat/outbox-store-scope.ts";
import {
  captureChatOutboxAdmission as captureAdmission,
  readStoredOutboxStore,
  storageTargetForComposer,
  storageTargetForGateway,
  subscribeStoredChatOutboxChanges as subscribeOutbox,
} from "../../lib/chat/outbox-store.ts";
import { collectGarbageForTest } from "../../test-helpers/garbage-collection.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import {
  readQueuedMessageById as readQueued,
  removeQueuedMessage as removeQueued,
  updateQueuedMessage as updateQueued,
} from "./chat-queue.ts";
import {
  loadChatComposerState as loadComposer,
  persistChatComposerState as persistComposer,
} from "./composer-draft-storage.ts";
import {
  admitStoredChatComposerQueueItemResult as admitQueueItem,
  updateStoredChatComposerQueueItems as updateQueueItems,
} from "./composer-queue-persistence.ts";

const gatewayUrl = "ws://outbox.test";
const globalScope = "global\u0000agent:selected";
const mainScope = "main\u0000agent:selected";
const qualifiedScope = "agent:selected:main\u0000agent:selected";
const state = {
  settings: { gatewayUrl },
  connected: true,
  client: { recoveryScope: "credential", recoveryScopeReady: true },
  assistantAgentId: "selected",
  agentsList: { defaultId: "default", mainKey: "workspace", scope: "per-sender" },
  sessionKey: "agent:default:workspace",
  chatMessage: "draft",
  chatQueue: new Array<ChatQueueItem>(),
};

function seed(
  version: 1 | 2 | 3 | 4,
  sessions: Record<string, unknown>,
  key = `openclaw.control.chatComposer.v${version}:${encodeURIComponent(gatewayUrl)}`,
  recovery?: Record<string, unknown>,
) {
  const raw = JSON.stringify({ version, gatewayOwner: gatewayUrl, sessions, recovery });
  sessionStorage.setItem(key, raw);
  return { key, raw };
}

function destinationFor(sessionKey = state.sessionKey, agentId = "default") {
  return captureDestination(state, { sessionKey, agentId })!;
}

function queueItem(overrides: Partial<ChatQueueItem> = {}): ChatQueueItem {
  return { id: "queued", text: "keep target", createdAt: 1, ...overrides };
}

function admit(host: typeof state, item: ChatQueueItem) {
  expect(admitQueueItem(host, captureAdmission(host, host.sessionKey), item)).toBe("admitted");
}

function expectedOutbox(item: ChatQueueItem, sessionKey = state.sessionKey, agentId = "default") {
  const identity = { sessionKey, agentId };
  const queue = [{ ...item, storageScope: outboxStorageScope(state), ...identity }];
  return { ...identity, queue };
}

beforeEach(() => vi.stubGlobal("sessionStorage", createStorageMock()));
afterEach(() => vi.unstubAllGlobals());

function admittedSubmission(options = { inline: true, isCurrent: () => true }) {
  const host = { ...state, hello: null, chatQueue: new Array<ChatQueueItem>() };
  admit(
    host,
    queueItem({
      id: "submitted",
      text: "@Alex review this",
      mentions: [{ profileId: "first-recipient", start: 0, end: 5 }],
      sendRunId: "submitted-run",
      sessionId: "submitted-session",
      sendAttempts: 0,
      sendState: "waiting-idle",
    }),
  );
  const stored = listOutboxes(host)[0]!.queue[0]!;
  const owner = chatOutboxOwner(host);
  const submission = owner.beginSubmission(host, stored.id, options);
  expect(submission).toBeDefined();
  return { host, stored, owner, submission: submission! };
}

it("releases an unrelated pane during a pending submission", async () => {
  const { host, owner, stored, submission } = admittedSubmission();
  try {
    const detached = (() => {
      const pane = { ...state, sessionKey: "agent:default:other", chatQueue: [] };
      const unsubscribe = owner.subscribe(pane);
      unsubscribe();
      return new WeakRef(pane);
    })();
    const control = new WeakRef({});
    await collectGarbageForTest();
    expect(control.deref()).toBeUndefined();
    expect(readQueued(host, stored.id)?.sendState).toBe("submitting");
    expect(detached.deref()).toBeUndefined();
  } finally {
    submission.release();
  }
});

it("holds foreground rows only while the owner is current", () => {
  let current = true;
  const { host, stored, owner, submission } = admittedSubmission({
    inline: false,
    isCurrent: () => current,
  });
  const scope = listOutboxes(host)[0]!;
  expect(owner.hasPendingSubmission(scope, stored)).toBe(true);
  expect(readQueued(host, stored.id)).toEqual(stored);
  current = false;
  expect(owner.hasPendingSubmission(scope, stored)).toBe(false);
  expect(listOutboxes(host)[0]?.queue).toEqual([stored]);
  submission.release();
  expect(readQueued(host, stored.id)).toEqual(stored);
});

it.each(["delivery", "navigation"] as const)("keeps durable custody after %s", (change) => {
  const { host, stored, submission } = admittedSubmission();
  const sending = { sendState: "sending" as const, sendAttempts: 1 };
  expect(readQueued(host, stored.id)?.sendState).toBe("submitting");
  expect(listOutboxes(host)[0]?.queue).toEqual([stored]);
  if (change === "delivery") {
    expect(updateQueued(host, stored.id, (item) => ({ ...item, ...sending }))).toMatchObject(
      sending,
    );
  } else {
    host.sessionKey = "agent:default:other";
  }
  submission.release();
  if (change === "navigation") {
    expect(host.chatQueue).toEqual([]);
    expect(listOutboxes(host)[0]?.queue).toEqual([stored]);
    host.sessionKey = stored.sessionKey!;
    expect(readQueued(host, stored.id)).toEqual(stored);
  } else {
    expect(readQueued(host, stored.id)).toMatchObject(sending);
    expect(listOutboxes(host)[0]?.queue[0]).toMatchObject({
      sendState: "waiting-reconnect",
      sendAttempts: 1,
    });
  }
});

it.each(["recipient", "position"] as const)("shares %s replacements with peers", (change) => {
  const { host, stored, submission } = admittedSubmission();
  const peer = { ...host, chatQueue: [...host.chatQueue] };
  const replacement = {
    ...stored,
    ...(change === "recipient"
      ? { mentions: [{ profileId: "new-recipient", start: 0, end: 5 }] }
      : { orderKey: 2 }),
  };
  const changes = [{ expected: stored, next: replacement }];
  expect(updateQueueItems(host, host.sessionKey, changes, stored.agentId)).toBe("committed");
  expect(readQueued(peer, stored.id)).toEqual(replacement);
  expect(removeQueued(peer, stored.id)).toBe("removed");
  submission.release();
  expect(readQueued(host, stored.id)).toBeNull();
});

it.each([
  ["main", "agent:default:workspace", "default"],
  ["agent:other:main", "agent:other:workspace", "other"],
  ["global", "global", "selected"],
  ["agent:bad agent:notes", "agent:bad agent:notes", "bad-agent"],
])("retains %s across reload and agent changes", (input, sessionKey, agentId) => {
  const host = { ...state, sessionKey: input };
  const queued = queueItem({ text: "follow up", sendState: "waiting-idle" });
  expect(persistComposer(host)).toBe(true);
  admit(host, queued);
  const reloaded = { ...state, assistantAgentId: "different" };
  expect(listOutboxes(reloaded)).toEqual([expectedOutbox(queued, sessionKey, agentId)]);
  expect(loadComposer(reloaded, sessionKey, agentId).snapshot?.draft).toBe("draft");
});

it("never restores a sole global agent draft into unresolved main", () => {
  expect(persistComposer({ ...state, sessionKey: "global" })).toBe(true);
  expect(
    loadComposer({ settings: { gatewayUrl }, connected: true, client: state.client }, "main")
      .snapshot,
  ).toBeNull();
});

const queue = Array.from({ length: 60 }, (_, i) => ({
  id: `saved-${i}`,
  text: `message ${i}`,
  createdAt: i + 1,
  sendRunId: `attempt-${i}`,
  sendAttempts: i === 0 ? 1 : 0,
  sendState: "waiting-reconnect",
  attachments: [
    { id: `attachment-${i}`, mimeType: "text/plain", dataUrl: "data:text/plain;base64,YQ==" },
  ],
}));
const legacy = {
  draft: "saved objective",
  goalMode: { action: "start" },
  draftRevision: 42,
  updatedAt: 50,
  queue,
};
const recoveredLegacy = {
  ...legacy,
  queue: [{ ...queue[0]!, sendState: "held" }, ...queue.slice(1)],
};

it("preserves v1 global and qualified-main recovery separately", () => {
  const source = seed(1, {
    [globalScope]: legacy,
    [qualifiedScope]: { ...legacy, queue: [queue[0]] },
  });
  expect(listOutboxes(state)).toEqual([]);
  expect(loadComposer(state, "global", "selected").snapshot).toBeNull();
  const entries = readRecovery(state).entries;
  const scopes = entries.map((entry) => entry.sourceScopeKey).toSorted();
  expect(scopes).toEqual([qualifiedScope, globalScope]);
  expect(entries.find((entry) => entry.sourceScopeKey === globalScope)?.session).toEqual({
    ...recoveredLegacy,
    queue: recoveredLegacy.queue.map((item) => ({
      ...item,
      sessionKey: "global",
      agentId: "selected",
    })),
  });
  expect(entries.find((entry) => entry.sourceScopeKey === qualifiedScope)?.session.queue).toEqual([
    { ...recoveredLegacy.queue[0], sessionKey: "agent:selected:main", agentId: "selected" },
  ]);
  expect(sessionStorage.getItem(source.key)).toBeNull();
  expect(sessionStorage.getItem(storageTargetForComposer(state).key)).toBeNull();
  const migrated = JSON.parse(sessionStorage.getItem(storageTargetForGateway(gatewayUrl).key)!);
  expect(migrated.sessions[globalScope].draftRevision).toBe(42);
});

it("restores collapsed entries unsent into a confirmed empty target", () => {
  const source = seed(2, { [globalScope]: legacy });
  const [entry] = readRecovery(state).entries;
  expect(entry?.session).toEqual(recoveredLegacy);
  expect(listOutboxes(state)).toEqual([]);
  const destination = destinationFor("agent:selected:review", "selected");
  expect(restoreRecovery(state, entry!, destination)).toBe("restored");
  expect(readRecovery(state).entries).toEqual([]);
  const restored = listOutboxes(state)[0]!;
  expect(
    restored.queue.map((item) => [item.id, item.sendRunId, item.sendAttempts, item.attachments]),
  ).toEqual(queue.map((item) => [item.id, undefined, 0, item.attachments]));
  expect(restored.queue.every((item) => item.sendState === "failed")).toBe(true);
  expect(loadComposer(state, restored.sessionKey).snapshot?.goalMode).toEqual(legacy.goalMode);
  expect(sessionStorage.getItem(source.key)).toBeNull();
  expect(restoreRecovery(state, entry!, destination)).toBe("conflict");
});

it.each([2, 3] as const)("keeps v%s source bytes when migration exceeds quota", (version) => {
  const source = seed(version, { [mainScope]: legacy });
  const write = vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
    throw new DOMException("quota", "QuotaExceededError");
  });
  expect(readRecovery(state).entries[0]?.session.queue).toHaveLength(60);
  expect(sessionStorage.getItem(source.key)).toBe(source.raw);
  expect(listOutboxes(state)).toEqual([]);
  write.mockRestore();
  expect(readRecovery(state).entries).toHaveLength(1);
  expect(sessionStorage.getItem(source.key)).toBeNull();
});

it.each(["newer text", "quote-only"] as const)("preserves %s recovery conflicts", (input) => {
  seed(2, { [globalScope]: legacy });
  const entry = readRecovery(state).entries[0]!;
  const before = destinationFor();
  const replyTarget = { messageId: "selected-message", text: "Keep this quote" };
  const next =
    input === "newer text"
      ? { ...state, chatMessage: "newer input" }
      : { ...state, chatMessage: "", chatReplyTarget: replyTarget };
  expect(persistComposer(next)).toBe(true);
  const destination = input === "newer text" ? before : destinationFor();
  expect(restoreRecovery(state, entry, destination)).toBe("conflict");
  const stored = loadComposer(state, state.sessionKey).snapshot;
  const field = input === "newer text" ? "draft" : "replyTarget";
  expect(stored?.[field]).toEqual(input === "newer text" ? "newer input" : replyTarget);
  expect(readRecovery(state).entries[0]).toEqual(entry);
});

it("recovers later legacy writes after migration", () => {
  const source = seed(1, { [mainScope]: legacy });
  const first = readRecovery(state).entries[0]!;
  const later = { ...legacy, draft: "written after downgrade", draftRevision: 99 };
  seed(1, { [mainScope]: later });
  const entries = readRecovery(state).entries;
  expect(entries.map((entry) => entry.session.draft)).toEqual([
    first.session.draft,
    "written after downgrade",
  ]);
  expect(listOutboxes(state)).toEqual([]);
  expect(sessionStorage.getItem(source.key)).toBeNull();
});

it("does not reimport after failed legacy deletion", () => {
  const source = seed(3, { [mainScope]: legacy });
  const remove = vi.spyOn(sessionStorage, "removeItem").mockImplementation(() => {
    throw new Error("blocked legacy deletion");
  });
  const entry = readRecovery(state).entries[0]!;
  const destination = destinationFor();
  expect(restoreRecovery(state, entry, destination)).toBe("restored");
  expect(sessionStorage.getItem(source.key) || null).toBeNull();
  expect(readRecovery(state).entries).toEqual([]);
  expect(listOutboxes(state)[0]?.queue).toHaveLength(60);
  remove.mockRestore();
});

function pendingRecovery(length: number) {
  return Object.fromEntries(
    Array.from({ length }, (_, i) => [
      `old-${i}`,
      {
        sourceVersion: 2,
        sourceScopeKey: `old-${i}`,
        session: { draft: `draft ${i}`, draftRevision: i + 1, updatedAt: i + 1 },
      },
    ]),
  );
}

it.each([
  [79, 1],
  [80, 2],
])("keeps the outbox writable with %i recoveries and two old Matrix drafts", (count, deferred) => {
  const sessions = Object.fromEntries(
    ["$ab", "$cd"].map((id) => [
      `agent:main:matrix:direct:@alice:example.org:thread:${id}\u0000agent:main`,
      { draft: id, draftRevision: 1, updatedAt: 1 },
    ]),
  );
  seed(4, sessions, storageTargetForComposer(state).key, pendingRecovery(count));

  const before = readRecovery(state);
  expect(before.entries).toHaveLength(80);
  expect(before.blocked).toBe(true);
  expect([...before.folded!.values()].filter((entry) => entry === "deferred")).toHaveLength(
    deferred,
  );
  const item = queueItem();
  admit(state, item);
  for (const entry of before.entries.slice(0, deferred)) {
    expect(discardChatOutboxRecovery(state, entry)).toBe("discarded");
    expect(readRecovery(state).entries).toHaveLength(80);
  }
  const resumed = readRecovery(state);
  expect(resumed.blocked).toBe(false);
  expect(resumed.entries.slice(-2).map(({ session }) => session.draft)).toEqual(["$ab", "$cd"]);
  expect(listOutboxes(state)).toEqual([expectedOutbox(item)]);
});

it.each([false, true])("keeps Matrix revisions and staged drafts with a queue (%s)", (queued) => {
  const retired = "agent:main:main:thread:$ab\u0000agent:main";
  const unmarked = "agent:main:main:thread:$cd\u0000agent:main";
  const staged = "agent:main:main:thread:$ef\u0000agent:main";
  const pending = queued ? { queue: [queueItem()] } : {};
  const marker = { draftRevision: 2, updatedAt: 2 };
  const held = { ...marker, draft: "Pending caption", draftAttachmentVersion: "file" };
  seed(
    4,
    {
      [retired]: { ...marker, ...pending },
      [unmarked]: { updatedAt: 2, queue: [queueItem()] },
      [staged]: { ...marker, ...pending },
    },
    storageTargetForComposer(state).key,
    { "draft:held": { sourceVersion: 4, sourceScopeKey: staged, session: held } },
  );

  const folded = readRecovery(state).folded;
  expect(folded?.get(retired)).toMatchObject(marker);
  expect(folded?.has(unmarked)).toBe(false);
  expect(folded?.get(staged)).toEqual(held);
});

function otherDrafts(count: number) {
  return Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `agent:main:kept-${i}\u0000agent:main`,
      { draft: `kept ${i}`, draftRevision: i + 1, updatedAt: i + 1 },
    ]),
  );
}

const matrixThreadKey = (id: string) => `agent:main:matrix:direct:@alice:example.org:thread:${id}`;
const threadStoreKey = (id: string) => `${matrixThreadKey(id.toLowerCase())}\u0000agent:main`;
const pendingThreadMessage = (id: string, agentId = "main") =>
  queueItem({
    id,
    agentId,
    sessionKey: matrixThreadKey(id.toLowerCase()),
    routingSessionKey: matrixThreadKey(id),
    sendState: "waiting-reconnect",
    sendRunId: `pending-${id}`,
    storageScope: outboxStorageScope(state),
  });

it.each([
  { others: 18, route: "$Ab", result: "restored" },
  { others: 19, route: "$Ab", result: "restored" },
  { others: 18, route: "$Ab", paired: "$Cd", result: "restored" },
  { others: 19, route: "$ab", result: "storage-failed" },
  { others: 19, route: undefined, result: "storage-failed" },
  { others: 19, route: undefined, restoreTo: "$ab", result: "restored" },
  { others: 19, route: undefined, restoreTo: "$ab", agentId: "other", result: "storage-failed" },
  { others: 19, route: "", restoreTo: "$ab", result: "storage-failed" },
  { others: 19, route: "$Ab", agentId: "other", result: "storage-failed" },
  { others: 19, route: "$Ab", paired: "$ab", result: "storage-failed" },
])(
  "restores the twentieth Matrix draft alongside its submitted queue %j",
  ({ others, route, paired, agentId: routeAgent, restoreTo = "$Ab", result }) => {
    const kept = otherDrafts(others);
    const submitted = [
      route
        ? pendingThreadMessage(route, routeAgent)
        : { ...pendingThreadMessage("$ab", routeAgent), routingSessionKey: route },
    ];
    const sessions: Record<string, unknown> = {
      ...kept,
      [threadStoreKey("$Ab")]: {
        queue: submitted,
        draft: "Legacy caption",
        draftRevision: 21,
        updatedAt: 21,
      },
    };
    if (paired) {
      sessions[storedChatDraftScopeKey({ sessionKey: matrixThreadKey(paired) })] = {
        draft: "Other",
        updatedAt: 1,
      };
      if (threadStoreKey(paired) === threadStoreKey("$Ab")) {
        submitted.push(pendingThreadMessage(paired));
      } else {
        sessions[threadStoreKey(paired)] = { queue: [pendingThreadMessage(paired)], updatedAt: 1 };
      }
    }
    const target = storageTargetForComposer(state);
    seed(4, sessions, target.key, {});
    const before = listOutboxes(state);
    const entry = readRecovery(state).entries[0]!;
    const destination = matrixThreadKey(restoreTo);
    const scope = { sessionKey: destination, agentId: "main" };
    const captured = captureDestination(state, scope);
    expect(captureDestination(state, scope, { text: "Durable caption" })).toEqual(
      result === "restored" ? captured : null,
    );
    expect(restoreRecovery(state, entry, captured!)).toBe(result);
    if (result === "restored") {
      expect(loadComposer(state, destination).snapshot?.draft).toBe("Legacy caption");
      expect(persistComposer(state, destination, { draft: "Edited" })).toBe(true);
      expect(loadComposer(state, destination).snapshot?.draft).toBe("Edited");
    } else {
      expect(readRecovery(state).entries).toEqual([entry]);
    }
    if (paired) {
      expect(loadComposer(state, matrixThreadKey(paired)).snapshot?.draft).toBe("Other");
    }
    expect(readStoredOutboxStore(sessionStorage, target).sessions).toMatchObject(kept);
    expect(listOutboxes(state)).toEqual(before);
  },
);

it.each([
  ["$Ab", "$ab", "edit"],
  ["$ab", "$Ab", "edit"],
  ["$Ab", "$ab", "restore"],
  ["$ab", "$Ab", "restore"],
])("keeps drafts after settling %s with %s queued on %s", (id, sibling, action) => {
  const target = storageTargetForComposer(state);
  const kept = otherDrafts(18);
  const destination = matrixThreadKey(id);
  const submitted = [pendingThreadMessage(id), pendingThreadMessage(sibling)];
  const key = threadStoreKey("$ab");
  seed(
    4,
    {
      ...kept,
      [key]: { queue: submitted, draft: "Legacy caption", updatedAt: 21 },
      [threadStoreKey("$Cd")]: {
        queue: [pendingThreadMessage("$Cd")],
        draft: action === "restore" ? "Follow up" : undefined,
        updatedAt: 1,
      },
    },
    target.key,
    {},
  );
  const entry = readRecovery(state).entries.find(
    (item) => item.session.draft === "Legacy caption",
  )!;
  expect(restoreRecovery(state, entry, destinationFor(destination, "main"))).toBe("restored");
  const before = listOutboxes(state);
  const [first, second] = before.find((box) => box.sessionKey === matrixThreadKey("$ab"))!.queue;
  expect(
    updateQueueItems(state, matrixThreadKey("$ab"), [{ expected: first!, next: null }], "main"),
  ).toBe("committed");
  expect(loadComposer(state, destination).snapshot?.draft).toBe("Legacy caption");
  expect(readStoredOutboxStore(sessionStorage, target).sessions).toMatchObject(kept);
  expect(persistComposer(state, destination, { draft: "Edited" })).toBe(true);
  expect(readStoredOutboxStore(sessionStorage, target).sessions).toMatchObject(kept);
  const next = matrixThreadKey("$Cd");
  if (action === "restore") {
    const nextEntry = readRecovery(state).entries[0]!;
    const incoming = { text: "Follow up" };
    const siblingScope = { sessionKey: matrixThreadKey("$cd"), agentId: "main" };
    expect(captureDestination(state, siblingScope, incoming)).toBeNull();
    expect(restoreRecovery(state, nextEntry, captureDestination(state, siblingScope)!)).toBe(
      "storage-failed",
    );
    expect(readRecovery(state).entries).toContainEqual(nextEntry);
    const scope = { sessionKey: next, agentId: "main" };
    const captured = captureDestination(state, scope);
    expect(captureDestination(state, scope, incoming)).toEqual(captured);
    expect(restoreRecovery(state, nextEntry, captured!)).toBe("restored");
    expect(readRecovery(state).entries).toEqual([]);
  } else {
    expect(persistComposer(state, next, { draft: "Follow up" })).toBe(true);
  }
  expect(readStoredOutboxStore(sessionStorage, target).sessions).toMatchObject(kept);
  expect(loadComposer(state, destination).snapshot?.draft).toBe("Edited");
  expect(loadComposer(state, next).snapshot?.draft).toBe("Follow up");
  const remaining = listOutboxes(state).flatMap((box) => box.queue);
  expect(remaining).toHaveLength(2);
  expect(remaining).toEqual(expect.arrayContaining([second, pendingThreadMessage("$Cd")]));
});

it.each([18, 19])("counts a sibling draft separately beside %i other drafts", (count) => {
  const target = storageTargetForComposer(state);
  const submitted = [pendingThreadMessage("$ab")];
  const key = threadStoreKey("$ab");
  seed(4, { ...otherDrafts(count), [key]: { queue: submitted, updatedAt: 1 } }, target.key, {});
  if (count === 18) {
    expect(persistComposer(state, matrixThreadKey("$Ab"), { draft: "First" })).toBe(true);
    expect(persistComposer(state, "agent:main:next", { draft: "Next" })).toBe(true);
  }
  expect(persistComposer(state, matrixThreadKey("$Ab"), { draft: "New" })).toBe(true);
  expect(Object.keys(readStoredOutboxStore(sessionStorage, target).sessions)).toHaveLength(
    MAX_STORED_SESSIONS,
  );
  expect(loadComposer(state, matrixThreadKey("$Ab")).snapshot?.draft).toBe("New");
  expect(listOutboxes(state)[0]?.queue).toEqual(submitted);
});

it.each([
  ["$ab", "$Ab"],
  ["$Ab", "$ab"],
])("retires only older messages addressed to the deleted Matrix thread %s", (id, sibling) => {
  const target = storageTargetForComposer(state);
  const key = matrixThreadKey(id);
  const old = pendingThreadMessage(id);
  const submitted = [
    pendingThreadMessage(sibling),
    old,
    { ...old, id: "legacy", sendRunId: "legacy", routingSessionKey: undefined },
    { ...old, id: "foreign", sendRunId: "foreign", routingSessionKey: undefined, agentId: "other" },
    { ...old, id: "held", sendRunId: "held", routingSessionKey: "" },
    { ...old, id: "concurrent", sendRunId: "concurrent", createdAt: 2 },
    { ...old, id: "later", sendRunId: "later", createdAt: 3 },
  ];
  seed(
    4,
    {
      [threadStoreKey("$ab")]: { updatedAt: 1, queue: submitted },
      [storedChatDraftScopeKey({ sessionKey: key })]: { draft: "Newer", updatedAt: 3 },
    },
    target.key,
    {},
  );
  const before = listOutboxes(state)[0]!.queue;
  expect(before.map((item) => item.id)).toEqual(submitted.map((item) => item.id));
  expect(before.find((item) => item.id === "foreign")?.sendState).toBe("held");
  const result = retireStoredComposerDrafts(state, [
    { key, agentId: "main", retireBeforeRevision: 2 },
  ]);
  expect(result.storageFailed).toBe(false);
  expect(loadComposer(state, key).snapshot?.draft).toBe("Newer");
  expect(listOutboxes(state)[0]?.queue).toEqual(
    before.filter((item) => item.id !== id && (id !== "$ab" || item.id !== "legacy")),
  );
});

it("notifies when deleting the last queued message with full draft history", ({
  onTestFinished,
}) => {
  const target = storageTargetForComposer(state);
  const key = matrixThreadKey("$Ab");
  const markers = Object.fromEntries(
    Array.from({ length: MAX_STORED_SESSIONS }, (_, i) => [
      `agent:main:other-${i}\u0000agent:main`,
      { draftRevision: i + 2, updatedAt: i + 2 },
    ]),
  );
  seed(
    4,
    {
      ...markers,
      [threadStoreKey("$ab")]: {
        draftRevision: 1,
        updatedAt: 1,
        queue: [pendingThreadMessage("$Ab")],
      },
      [storedChatDraftScopeKey({ sessionKey: key })]: { draft: "Delete me", updatedAt: 1 },
    },
    target.key,
    {},
  );
  const notify = vi.fn();
  onTestFinished(subscribeOutbox(notify));
  const result = retireStoredComposerDrafts(state, [
    { key, agentId: "main", retireBeforeRevision: 2 },
  ]);
  expect(result.storageFailed).toBe(false);
  expect(listOutboxes(state)).toEqual([]);
  expect(loadComposer(state, key).snapshot?.draft).toBeFalsy();
  expect(notify).toHaveBeenCalledTimes(1);
});

it("keeps a deferred Matrix draft when restoring a queue frees a recovery slot", () => {
  const thread = "agent:main:main:thread:$Ab";
  const key = `${thread.toLowerCase()}\u0000agent:main`;
  const draft = { draft: "Deferred caption", draftRevision: 2, updatedAt: 2 };
  seed(4, { [key]: draft }, storageTargetForComposer(state).key, {
    ...pendingRecovery(79),
    queued: {
      sourceVersion: 4,
      sourceScopeKey: key,
      session: { queue: [queueItem({ routingSessionKey: thread })], updatedAt: 1 },
    },
  });
  const recovery = readRecovery(state);
  expect(recovery.blocked).toBe(true);
  const entry = recovery.entries.find((row) => row.id === "queued")!;
  expect(restoreRecovery(state, entry, destinationFor(thread, "main"))).toBe("restored");

  const resumed = readRecovery(state);
  expect(resumed.entries).toHaveLength(80);
  expect(resumed.entries.at(-1)?.session).toMatchObject(draft);
  expect(listOutboxes(state)[0]?.queue).toMatchObject([
    { id: "queued", routingSessionKey: thread },
  ]);
});

it("defers new recovery while full, then resumes after restoration", () => {
  seed(4, {}, storageTargetForGateway(gatewayUrl).key, pendingRecovery(80));
  const source = seed(2, { [globalScope]: legacy });
  const recovery = readRecovery(state);
  expect(recovery.entries).toHaveLength(80);
  expect(sessionStorage.getItem(source.key)).toBe(source.raw);
  const destination = destinationFor();
  expect(restoreRecovery(state, recovery.entries[0]!, destination)).toBe("restored");
  const resumed = readRecovery(state);
  expect(resumed.blocked).toBe(false);
  expect(resumed.entries).toHaveLength(80);
  expect(resumed.entries.at(-1)?.session).toEqual(recoveredLegacy);
  expect(loadComposer(state, state.sessionKey).snapshot?.draft).toBe("draft 0");
  expect(sessionStorage.getItem(source.key)).toBeNull();
  expect(recovery.blocked).toBe(true);
});

it("recovers targeted legacy rows separately from ambiguous drafts", () => {
  const exactItem = queueItem({
    id: "exact",
    text: "qualified",
    sessionKey: "agent:other:thread",
    agentId: "other",
    sendAttempts: 1,
    sendRunId: "original",
    sendState: "waiting-reconnect",
  });
  seed(2, {
    [globalScope]: {
      draft: "ambiguous draft",
      updatedAt: 1,
      queue: [
        exactItem,
        { id: "ambiguous", text: "collapsed", createdAt: 2, sessionKey: "global" },
      ],
    },
  });
  expect(listOutboxes(state)).toEqual([]);
  expect(loadComposer(state, "agent:other:thread").snapshot).toBeNull();
  const entries = readRecovery(state).entries;
  expect(entries).toHaveLength(2);
  const exact = entries.find((entry) => entry.session.queue?.[0]?.id === "exact")!;
  expect(exact.session.queue).toMatchObject([{ ...exactItem, sendState: "held" }]);
  expect(entries.find((entry) => entry !== exact)?.session).toMatchObject({
    draft: "ambiguous draft",
    queue: [{ id: "ambiguous" }],
  });
  const destination = destinationFor("agent:other:thread", "other");
  expect(restoreRecovery(state, exact, destination!)).toBe("restored");
  expect(listOutboxes(state)[0]).toMatchObject(
    expectedOutbox({ ...exactItem, sendState: "held" }, "agent:other:thread", "other"),
  );
  expect(readRecovery(state).entries).toHaveLength(1);
});

it("keeps only row data when a durable row becomes a local model wait", () => {
  const host = { ...state, hello: null };
  const item = queueItem({ id: "model-wait" });
  admit(host, item);
  const stored = listOutboxes(host)[0]!.queue[0]!;

  updateQueued(host, item.id, (current) => ({ ...current, sendState: "waiting-model" }));

  expect(readQueued(host, item.id)).toEqual({ ...stored, sendState: "waiting-model" });
  expect(removeQueued(host, item.id)).toBe("removed");
  expect(host.chatQueue).toEqual([]);
  expect(readQueued(host, item.id)).toBeNull();
});
it("pins admission despite notification-driven default changes", () => {
  const host = { ...state, agentsList: { ...state.agentsList } };
  const unsubscribe = subscribeOutbox(() => {
    host.agentsList.mainKey = "changed";
  });
  try {
    const item = queueItem({ id: "captured-admission" });
    const admitted = admitQueueItem(host, captureAdmission(host, "main"), item) === "admitted";
    expect(listOutboxes(host)).toEqual([expectedOutbox(item)]);
    expect(admitted).toBe(true);
  } finally {
    unsubscribe();
  }
});
it("mutates captured scopes after mainKey changes", () => {
  const initial = {
    ...state,
    sessionKey: "agent:main:main",
    agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender" },
  };
  admit(initial, queueItem({ id: "captured" }));
  const changed = { ...initial, agentsList: { ...initial.agentsList, mainKey: "workspace" } };
  const original = listOutboxes(changed)[0]!;
  const { sessionKey, agentId } = original;
  const item = original.queue[0]!;
  const next = {
    ...item,
    sendState: "waiting-reconnect" as const,
    sendAttempts: 1,
    sendRunId: "captured-attempt",
    sessionId: "captured-session",
  };
  const changes = [{ expected: item, next }];
  expect(updateQueueItems(changed, sessionKey, changes, "other")).toBe("stale");
  expect(updateQueueItems(changed, sessionKey, [{ expected: item, next: null }], "other")).toBe(
    "committed",
  );
  expect(listOutboxes(changed)).toEqual([original]);
  expect(updateQueueItems(changed, sessionKey, changes, agentId)).toBe("committed");
  expect(listOutboxes(changed)[0]).toMatchObject({
    sessionKey: initial.sessionKey,
    queue: [next],
  });
  expect(updateQueueItems(changed, sessionKey, [{ expected: next, next: null }], agentId)).toBe(
    "committed",
  );
  expect(listOutboxes(changed)).toEqual([]);
});
it.each(["bucket", "item"])("quarantines conflicting %s agents", (conflict) => {
  const scopeKey = `agent:main:notes\u0000agent:${conflict === "bucket" ? "work" : "main"}`;
  const identity = {
    id: "conflicting",
    agentId: "work",
    sessionKey: "agent:main:notes",
  };
  const items = [queueItem({ ...identity, text: "preserve me" })];
  sessionStorage.setItem(
    storageTargetForGateway(gatewayUrl).legacyKey,
    JSON.stringify({
      version: 1,
      sessions: { [scopeKey]: { updatedAt: 1, queue: items } },
    }),
  );
  expect(listOutboxes(state)).toEqual([]);
  expect(readRecovery(state).entries[0]?.session.queue?.[0]).toMatchObject(identity);
});

it("retains a recorded opaque destination through stored updates and reload", () => {
  const first = "agent:main:main:thread:$Ab";
  const host = { ...state, sessionKey: first };
  const item = { ...queueItem(), routingSessionKey: first };
  admit(host, item);
  const stored = listOutboxes(host)[0]!;
  expect(stored.sessionKey).toBe(first.toLowerCase());
  expect(stored.queue[0]).toMatchObject({ routingSessionKey: first });
  const next = {
    ...stored.queue[0]!,
    sendRunId: "recorded-attempt",
    sendAttempts: 1,
    sessionId: "recorded-session",
    sendState: "waiting-reconnect" as const,
  };
  expect(
    updateQueueItems(
      host,
      stored.sessionKey,
      [{ expected: stored.queue[0]!, next }],
      stored.agentId,
    ),
  ).toBe("committed");
  const raw = sessionStorage.getItem(storageTargetForComposer(host).key)!;
  expect(
    JSON.parse(raw).sessions[`${first.toLowerCase()}\u0000agent:main`].queue[0].routingSessionKey,
  ).toBe(first);
  const freshStorage = createStorageMock();
  const target = storageTargetForComposer(host);
  freshStorage.setItem(target.key, raw);
  const reopened = readStoredOutboxStore(freshStorage, target);
  expect(Object.values(reopened.sessions).flatMap((session) => session.queue ?? [])).toMatchObject([
    next,
  ]);
});

it("treats destination and physical-session changes as different delivery versions", () => {
  const item = {
    ...queueItem(),
    sessionKey: "agent:main:main:thread:$ab",
    routingSessionKey: "agent:main:main:thread:$Ab",
    sessionId: "first-session",
  };
  expect(
    sameQueuedDeliveryVersion(item, { ...item, routingSessionKey: "agent:main:main:thread:$ab" }),
  ).toBe(false);
  expect(sameQueuedDeliveryVersion(item, { ...item, sessionId: "second-session" })).toBe(false);
});

it("holds a conflicting recorded destination instead of converting it to legacy fallback", () => {
  const item = normalizeStoredQueueItem({
    ...queueItem(),
    sessionKey: "agent:main:main:thread:$ab",
    routingSessionKey: "agent:other:main:thread:$Ab",
    agentId: "main",
  });
  expect(item).toMatchObject({
    routingSessionKey: "agent:other:main:thread:$Ab",
    sendState: "held",
    sendError: expect.any(String),
  });
  expect(normalizeStoredQueueItem({ ...item, sendState: "waiting-idle" })).toMatchObject({
    sendState: "held",
    routingSessionKey: "agent:other:main:thread:$Ab",
  });
});

it("checks a recorded destination against the containing stored bucket", () => {
  const host = { ...state, sessionKey: "agent:main:main:thread:$ab" };
  const target = storageTargetForComposer(host);
  seed(
    4,
    {
      "agent:main:main:thread:$ab\u0000agent:main": {
        updatedAt: 1,
        queue: [
          {
            ...queueItem(),
            storageScope: outboxStorageScope(host),
            sessionKey: "agent:other:main",
            routingSessionKey: "agent:other:main",
            agentId: "other",
          },
        ],
      },
    },
    target.key,
    {},
  );
  expect(listOutboxes(host)[0]?.queue[0]).toMatchObject({
    sendState: "held",
    routingSessionKey: "agent:other:main",
    sendError: expect.any(String),
  });
});

it.each([null, "", 42])(
  "holds a present malformed target %s without inventing legacy provenance",
  (routingSessionKey) => {
    const item = normalizeStoredQueueItem({
      ...queueItem(),
      sessionKey: "agent:main:main",
      routingSessionKey,
      sendState: "waiting-idle",
    });
    expect(item).toMatchObject({ sendState: "held", routingSessionKey: "" });
    expect(normalizeStoredQueueItem(item)).toMatchObject({
      sendState: "held",
      routingSessionKey: "",
    });
  },
);

it("leaves an older missing routing target absent", () => {
  const item = normalizeStoredQueueItem({
    ...queueItem(),
    sessionKey: "agent:main:main",
    sendState: "waiting-idle",
  });
  expect(item).toMatchObject({ sendState: "waiting-idle" });
  expect(item).not.toHaveProperty("routingSessionKey");
});
