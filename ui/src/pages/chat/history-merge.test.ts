// @vitest-environment node
import {
  createSessionProjection,
  readSessionMessageIdentity,
  reduceSessionProjection,
  type SessionProjectionScope,
} from "@openclaw/gateway-client/browser";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { createChatSubmissions } from "../../app/chat-submissions.ts";
import { chatOutboxDeliveryKey } from "../../lib/chat/outbox-store.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import {
  admitChatSubmission,
  getChatRunOwner,
  getChatSessionProjection as projectionFor,
  readChatSessionProjectionScope as scopeFor,
  reconcileChatInputCustody,
  reduceChatSessionProjection as reduceChat,
  setChatRunOwner,
  publishChatSessionProjection as publish,
  publishChatSessionProjectionMessages as publishMessages,
  retireChatPrivateDisplay,
} from "./history-merge.ts";
import type { CompactionStatus } from "./tool-stream-contract.ts";
import { buildInitialChatSubmission } from "./user-message-content.ts";

const imageDataUrl = "data:image/png;base64,iVBORw0KGgo=";

function message(role: "assistant" | "user", text: string, metadata?: Record<string, unknown>) {
  return {
    role,
    content: [{ type: "text", text }],
    ...(metadata === undefined ? {} : { __openclaw: metadata }),
  };
}

function projectLiveMessage(
  owner: { sessionKey: string; chatMessages: unknown[] },
  liveMessage: unknown,
  scope: SessionProjectionScope,
) {
  const projection = reduceSessionProjection(projectionFor(owner, scope), {
    type: "messagePersisted",
    message: liveMessage,
    scope,
  });
  publish(owner, projection);
  return projection;
}

function runningPane(scope: SessionProjectionScope) {
  const runId = "live-run";
  const owner = emptyPane();
  const live = projectLiveMessage(owner, persistedMessage("user", "live", "user", 1), scope);
  const running = reduceSessionProjection(live, { type: "runDelta", runId, scope });
  publish(owner, running);
  setChatRunOwner(owner, runId);
  return { owner, running };
}

function emptyPane() {
  return { sessionKey: "agent:main:shared", chatMessages: [] as unknown[] };
}
function branchScope(activeLeafEntryId: string | null): SessionProjectionScope {
  return { sessionKey: "agent:main:shared", sessionId: "shared-session", activeLeafEntryId };
}
function snapshot(
  owner: Parameters<typeof reduceChat>[0],
  messages: unknown[],
  options?: Parameters<typeof reduceChat>[2],
) {
  return reduceChat(owner, { type: "snapshotLoaded", messages }, options);
}
function persistedMessage(
  role: "assistant" | "user",
  text: string,
  id: string,
  seq: number,
  timestamp?: number,
) {
  const value = message(role, text, { id, seq });
  return timestamp === undefined ? value : { ...value, timestamp };
}
function initialFixture(retain = true, sessionKey = "agent:main:initial-image") {
  const client = {};
  const chatSubmissions = createChatSubmissions();
  const owner = {
    sessionKey,
    assistantAgentId: "main",
    client,
    chatSubmissions,
    chatMessages: [] as unknown[],
    currentSessionId: "initial-session",
  };
  const initial = expectDefined(
    buildInitialChatSubmission(
      sessionKey,
      {
        text: "inspect this image",
        attachments: [{ id: "image-1", mimeType: "image/png", dataUrl: imageDataUrl }],
        createdAt: 123,
        sender: {
          id: "local",
          name: "Local",
          identity: { type: "profile", id: "local" },
          profileAvatarUrl: "/api/users/local/avatar",
        },
      },
      client,
      "initial-run",
    ),
    "initial input",
  );
  if (retain) {
    chatSubmissions.retain(initial);
  }
  const deliver = (deliveredMessage = initial.message) =>
    expectDefined(
      chatSubmissions.retain({
        kind: "delivered",
        owner: client,
        sessionKey,
        sessionId: owner.currentSessionId,
        deliveryKey: chatOutboxDeliveryKey(
          owner,
          resolveStoredUiConversationIdentity(owner, sessionKey, "main"),
          "initial-run",
        ),
        pendingRunId: "initial-run",
        message: deliveredMessage,
      }),
      "delivered source",
    );
  return {
    client,
    chatSubmissions,
    owner,
    sessionKey,
    initial,
    deliver,
    admit: () => admitChatSubmission(owner, undefined),
    reset: () => reduceChat(owner, { type: "sessionReset" }),
    read: () => chatSubmissions.readInitial(sessionKey, client),
  };
}

function authoritativeMessage() {
  return {
    role: "user",
    content: "Inspect this persisted image",
    timestamp: 456,
    serverField: "authoritative",
    __openclaw: {
      id: "persisted-initial-user",
      idempotencyKey: "initial-run:user",
      runId: "initial-execution",
      seq: 1,
      media: [{ url: "media://inbound/image-1.png", contentType: "image/png" }],
      mediaImageLayout: { slots: [{ kind: "inline", factIndex: 0 }] },
    },
  };
}

it("retains a private command through canonical history only in its requesting connection", () => {
  const owner = emptyPane();
  const scope = branchScope("reply");
  const canonical = persistedMessage("assistant", "Setup code: [login code redacted]", "reply", 2);
  const privateMessage = {
    ...canonical,
    content: [{ type: "text", text: "Setup code: synthetic-requester-code" }],
    openclawPrivateCommand: {
      content: canonical.content,
      text: "Setup code: [login code redacted]",
    },
  };
  projectLiveMessage(owner, privateMessage, scope);
  snapshot(owner, [canonical], { scope });
  expect(JSON.stringify(owner.chatMessages)).toContain("synthetic-requester-code");
  const otherReader = emptyPane();
  snapshot(otherReader, [canonical], { scope });
  expect(JSON.stringify(otherReader.chatMessages)).not.toContain("synthetic-requester-code");
  retireChatPrivateDisplay(owner);
  snapshot(owner, [canonical], { scope });
  expect(owner.chatMessages).toEqual([canonical]);
});

it.each(["message", "user", "imported", "session", "agent", "lifecycle"])(
  "does not transfer a pairing QR across a different %s identity",
  (change) => {
    const owner = { sessionKey: "agent:main:one", chatMessages: [] as unknown[] };
    const scope = {
      sessionKey: owner.sessionKey,
      sessionId: "one",
      agentId: "main",
      lifecycleRevision: 1,
    };
    const saved = message("assistant", "Pairing details", { id: "pair-reply" });
    projectLiveMessage(
      owner,
      {
        ...saved,
        content: [...saved.content, { type: "openclaw_pairing_qr", image_url: imageDataUrl }],
      },
      scope,
    );
    const incoming = {
      ...saved,
      ...(change === "user" ? { role: "user" } : {}),
      __openclaw: {
        id: change === "message" ? "another-reply" : "pair-reply",
        ...(change === "imported"
          ? { importedFrom: "claude-cli", cliSessionId: "external", externalId: "pair-reply" }
          : {}),
      },
    };
    publish(
      owner,
      createSessionProjection(
        {
          ...scope,
          ...(change === "session" ? { sessionId: "two" } : {}),
          ...(change === "agent" ? { agentId: "other" } : {}),
          ...(change === "lifecycle" ? { lifecycleRevision: 2 } : {}),
        },
        [incoming],
      ),
    );
    expect(owner.chatMessages).toEqual([incoming]);
  },
);

it.each(["reset", "session", "branch"] as const)(
  "retires the compaction marker's live state on %s changes",
  (change) => {
    const owner = {
      sessionKey: "agent:main:one",
      chatMessages: [] as unknown[],
      compactionStatus: null as CompactionStatus | null,
    };
    const scope = { sessionKey: owner.sessionKey, activeLeafEntryId: "first" };
    projectionFor(owner, scope);
    owner.compactionStatus = {
      phase: "complete",
      runId: "compact-one",
      startedAt: 1_000,
      completedAt: 2_000,
    };
    reduceChat(
      owner,
      change === "reset" ? { type: "sessionReset" } : { type: "snapshotLoaded", messages: [] },
      {
        scope: {
          ...scope,
          ...(change === "session" ? { sessionKey: "agent:main:two" } : {}),
          ...(change === "branch" ? { activeLeafEntryId: "other" } : {}),
        },
      },
    );
    expect(owner.compactionStatus).toBeNull();
  },
);

it.each(["messagePersisted", "snapshotLoaded"] as const)(
  "sender provenance does not survive authoritative omission in %s",
  (type) => {
    const { owner, initial: handoff } = initialFixture();
    expect(handoff.message["__openclaw"]).toHaveProperty("senderIdentity", {
      type: "profile",
      id: "local",
    });
    admitChatSubmission(owner, undefined);
    const authoritative = authoritativeMessage();
    reduceChat(
      owner,
      type === "messagePersisted"
        ? { type, message: authoritative }
        : { type, messages: [authoritative] },
    );
    const metadata = (owner.chatMessages[0] as { __openclaw: Record<string, unknown> })[
      "__openclaw"
    ];
    for (const key of ["senderIdentity", "senderId", "senderProfileAvatarUrl"]) {
      expect(metadata).not.toHaveProperty(key);
    }
  },
);

it("uses one canonical identity for an explicitly unbranched pane", () => {
  const owner = {
    sessionKey: "agent:main:shared",
    currentSessionId: "shared-session",
    chatDisplayedLeafEntryId: undefined,
    chatMessages: [],
  };

  expect(scopeFor(owner)).toEqual({
    sessionKey: "agent:main:shared",
    sessionId: "shared-session",
    activeLeafEntryId: null,
  });
  expect(
    scopeFor(owner, {
      agentId: "main",
      sessionId: null,
      activeLeafEntryId: "selected-leaf",
    }),
  ).toEqual({
    sessionKey: "agent:main:shared",
    agentId: "main",
    activeLeafEntryId: "selected-leaf",
  });
});

function sendPendingCorrections(owner: Parameters<typeof reduceChat>[0]) {
  return ["A", "B"].map((runId) => {
    const edit = message("user", runId, {
      idempotencyKey: runId + ":user",
      steerTargetRunId: "original",
      kind: "pending-send",
      state: "sending",
    });
    reduceChat(owner, { type: "sendPending", runId, message: edit });
    return edit;
  });
}

it.each(["prompt", "reply"])(
  "keeps visible corrections in order when only the %s remains in history",
  (anchor) => {
    const owner = emptyPane();
    const prompt = message("user", "Prompt", { idempotencyKey: "original:user", seq: 1 });
    const reply = message("assistant", "Reply", { runId: "original", id: "answer", seq: 2 });
    const next = message("user", "Next", { idempotencyKey: "next:user", seq: 4 });
    snapshot(owner, [prompt]);
    const edits = sendPendingCorrections(owner);
    const retained = anchor === "prompt" ? prompt : reply;
    snapshot(owner, [retained, next]);
    expect(owner.chatMessages).toEqual([retained, ...edits, next]);
  },
);

it("preserves the order of corrections when a snapshot confirms the later one first", () => {
  const owner = emptyPane();
  const edits = sendPendingCorrections(owner);
  const saved = message("user", "B", {
    idempotencyKey: "B:user",
    steerTargetRunId: "original",
    seq: 3,
  });
  snapshot(owner, [saved]);
  expect(owner.chatMessages).toEqual([edits[0], saved]);
});

it("does not revive a consumed delivered copy from the cache or consume foreign provenance", () => {
  const { owner, sessionKey, initial, deliver } = initialFixture(false);
  const delivered = deliver();
  delivered.pending = false;
  const imported = {
    ...initial.message,
    __openclaw: { ...initial.message["__openclaw"], importedFrom: "cli", externalId: "peer" },
  };
  snapshot(owner, [structuredClone(initial.message), imported]);
  expect(owner.chatMessages).toEqual([imported]);

  snapshot(owner, [initial.message], {
    scope: { sessionKey, sessionId: "replacement-session" },
  });
  expect(owner.chatMessages).toEqual([initial.message]);
});

it("publishes each pane reducer transition and displayed transcript together", () => {
  const owner = emptyPane();
  const liveUser = persistedMessage("user", "shared prompt", "shared-user", 1);

  const projection = reduceChat(owner, { type: "messagePersisted", message: liveUser });

  expect(owner.chatMessages).toEqual([liveUser]);
  expect(projectionFor(owner, projection.scope)).toBe(projection);
  owner.chatMessages = [];
  expect(projectionFor(owner)).toBe(projection);
  publishMessages(owner, [liveUser, liveUser]);
  const composed = projectionFor(owner);
  expect(owner.chatMessages).toEqual([liveUser, liveUser]);
  expect(composed.entries[0]).toBe(projection.entries[0]);
  expect(composed.entries[1]?.message).toBe(liveUser);
  expect(composed.entries[1]?.live).toBe(false);
  publishMessages(owner, [liveUser, liveUser]);
  expect(projectionFor(owner).entries).toEqual(composed.entries);
});

it.each([false, true])("owns initial adoption with cached seed: %s", (cached) => {
  const f = initialFixture();
  const { owner, initial: handoff } = f;
  if (cached) {
    owner.chatMessages = [handoff.message];
    expect(f.admit()).toBe(!cached);
    expect(projectionFor(owner).entries[0]?.pending).toBe(true);
    const admittedMessage = owner.chatMessages[0];
    f.reset();
    expect(f.admit()).toBe(true);
    expect(owner.chatMessages).toEqual([admittedMessage]);
    f.reset();
    snapshot(owner, [], { scope: scopeFor(owner, { sessionId: "rebound-session" }) });
    expect(owner.chatMessages).toEqual([admittedMessage]);
    owner.currentSessionId = "rebound-session";
    const previousUser = persistedMessage("user", "Earlier prompt", "earlier-user", 1, 120);
    const previousReply = persistedMessage("assistant", "Earlier reply", "earlier-reply", 2, 121);
    const output = persistedMessage("assistant", "Preparing reply", "early-output", 3, 124);
    snapshot(owner, [previousUser, previousReply, output], { runActive: true });
    expect(owner.chatMessages).toEqual([previousUser, previousReply, handoff.message, output]);
    snapshot(owner, [], { runActive: true });
    expect(owner.chatMessages).toEqual([handoff.message]);
  }
  const authoritative = authoritativeMessage();
  const event = cached
    ? ({ type: "messagePersisted", message: authoritative } as const)
    : ({ type: "snapshotLoaded", messages: [authoritative] } as const);
  const projection = reduceChat(owner, event, { runActive: cached });

  expect(owner.chatMessages).toEqual([authoritative]);
  expect(projection.messages[0]).toBe(authoritative);

  if (cached) {
    expect(f.read()).not.toBeNull();
    f.reset();
    expect(f.admit()).toBe(false);
    expect(owner.chatMessages).toEqual([]);
    snapshot(owner, [authoritative], { runActive: false });
  }
  expect(f.read()).toMatchObject({ pending: false, message: null });
  if (!cached) {
    expect(f.admit()).toBe(false);
  }
});

it("does not revive an initial handoff delivered after its canonical user message", () => {
  const { chatSubmissions, owner, initial: handoff } = initialFixture(false);
  const authoritative = authoritativeMessage();
  snapshot(owner, [authoritative]);
  chatSubmissions.retain(handoff);

  expect(admitChatSubmission(owner, undefined)).toBe(false);
  expect(owner.chatMessages).toEqual([authoritative]);
  for (let refresh = 0; refresh < 2; refresh++) {
    snapshot(owner, [], { runActive: true });
    expect(owner.chatMessages).toEqual([]);
  }
});

it("binds learned session and branch identity without reclassifying live runs", () => {
  const initialScope = { sessionKey: "agent:main:shared" };
  const { owner, running } = runningPane(initialScope);
  const learnedScope = {
    ...initialScope,
    sessionId: "learned-session",
    activeLeafEntryId: "learned-leaf",
  };

  const projection = projectionFor(owner, learnedScope);

  expect(projection.scope).toEqual(learnedScope);
  expect(projection.entries).toBe(running.entries);
  expect(projection.entries[0]?.live).toBe(true);
  expect(projection.runs).toBe(running.runs);
  expect(projection.runs["live-run"]?.status).toBe("streaming");
  expect(getChatRunOwner(owner)).toBe("live-run");
  expect(getChatRunOwner({})).toBeUndefined();
});

it.each<[string, SessionProjectionScope, SessionProjectionScope]>([
  [
    "session",
    { sessionKey: "agent:main:previous", sessionId: "previous-session" },
    { sessionKey: "agent:main:next", sessionId: "next-session" },
  ],
  ["active branch", branchScope("previous-leaf"), branchScope("next-leaf")],
  ["cleared branch", branchScope("previous-leaf"), branchScope(null)],
  [
    "lifecycle",
    { sessionKey: "agent:main:shared", lifecycleRevision: 1 },
    { sessionKey: "agent:main:shared", lifecycleRevision: 2 },
  ],
  ["agent", { sessionKey: "main", agentId: "first" }, { sessionKey: "main", agentId: "second" }],
])("drops stale live and run provenance when the %s changes", (_, previous, next) => {
  const { owner } = runningPane(previous);

  const projection = snapshot(owner, [], { scope: next });

  expect([projection.messages, projection.runs, projection.scope]).toEqual([[], {}, next]);
  expect(getChatRunOwner(owner)).toBeUndefined();
});

it("retires every materialized local assistant when its pending send fails", () => {
  const owner = emptyPane();
  const pendingUser = message("user", "prompt", {
    idempotencyKey: "pending-run:user",
  });
  const first = message("assistant", "first part");
  const second = message("assistant", "second part");
  const canonical = persistedMessage("assistant", "persisted boundary", "reply", 1);
  const afterBoundary = message("assistant", "after boundary");
  publishMessages(owner, [pendingUser, first]);
  publishMessages(owner, [pendingUser, first, second, canonical, afterBoundary]);

  reduceChat(owner, { type: "sendFailed", runId: "pending-run" });

  expect(owner.chatMessages).toEqual([canonical, afterBoundary]);
});

it("keeps a retained live prefix across a later empty snapshot", () => {
  const owner = emptyPane();
  const prefix = message("assistant", "causal prefix", { runId: "same-run" });
  const tail = message("assistant", "terminal tail", { runId: "same-run" });
  reduceChat(owner, { type: "messagePersisted", message: prefix });
  publishMessages(owner, [prefix, tail], {
    event: { type: "messagePersisted", message: tail },
  });

  snapshot(owner, []);

  expect(owner.chatMessages).toEqual([prefix, tail]);
});

it.each(["page", "receipt", "custody-first"] as const)(
  "retires optimistic steering only for deferred %s custody",
  (source) => {
    const { owner, initial, deliver } = initialFixture(false);
    const steeringMessage = {
      ...initial.message,
      __openclaw: { ...initial.message["__openclaw"], steerTargetRunId: "active-run" },
    };
    const delivered = deliver(steeringMessage);
    const input = {
      id: "deferred-input",
      runId: "initial-run",
      acceptedAt: 123,
      state: "queued" as const,
      message: steeringMessage,
      queued: true as const,
    };
    if (source === "custody-first") {
      expect(admitChatSubmission(owner, [input], delivered)).toBe(false);
    } else {
      expect(admitChatSubmission(owner, undefined, delivered)).toBe(true);
      reconcileChatInputCustody(owner, { items: [{ ...input, queued: undefined }], total: 1 });
      expect(owner.chatMessages).toEqual([steeringMessage]);
      reconcileChatInputCustody(
        owner,
        source === "page" ? { items: [input], total: 1 } : undefined,
        source === "receipt" ? [{ runId: "initial-run", state: "pending", queued: true }] : [],
      );
    }
    expect(delivered.pending).toBe(false);
    expect(delivered.message).toBe(steeringMessage);
    expect(owner.chatMessages).toEqual([]);
    expect(admitChatSubmission(owner, undefined, delivered)).toBe(false);
  },
);

it("reads a retained global submission using the explicit projection agent", () => {
  const fixture = initialFixture(false);
  const owner = { ...fixture.owner, sessionKey: "global", assistantAgentId: "other" };
  const delivered = expectDefined(
    owner.chatSubmissions.retain({
      kind: "delivered",
      owner: owner.client,
      sessionKey: "global",
      agentId: "main",
      sessionId: owner.currentSessionId,
      deliveryKey: chatOutboxDeliveryKey(
        owner,
        { sessionKey: "global", agentId: "main" },
        "initial-run",
      ),
      pendingRunId: "initial-run",
      message: fixture.initial.message,
    }),
    "retained global input",
  );
  snapshot(owner, [authoritativeMessage()], {
    scope: { sessionKey: "global", agentId: "main", sessionId: owner.currentSessionId },
  });
  expect(delivered.pending).toBe(false);
});

it("does not consume a retained correction for a case-distinct sibling thread", () => {
  const { owner, initial, deliver } = initialFixture(false, "agent:main:main:thread:$Ab");
  const correction = {
    ...initial.message,
    __openclaw: {
      ...initial.message["__openclaw"],
      kind: "pending-send" as const,
      state: "sending" as const,
    },
  };
  const delivered = deliver(correction);
  const sibling = {
    ...owner,
    sessionKey: "agent:main:main:thread:$ab",
    currentSessionId: null,
    chatMessages: [] as unknown[],
  };
  reconcileChatInputCustody(sibling, undefined, [
    { runId: "initial-run", state: "consumed", consumedByEventId: "sibling-event" },
  ]);
  expect(delivered.pending).toBe(true);
  expect(expectDefined(delivered.message, "retained correction")["__openclaw"].state).toBe(
    "sending",
  );
  expect(sibling.chatMessages).toEqual([]);
});

it("keeps a local-presentation usage card across a same-thread history reload", () => {
  const owner = emptyPane();
  const scope: SessionProjectionScope = {
    sessionKey: "agent:main:shared",
    sessionId: "shared-session",
  };
  const card = {
    role: "system",
    content: "Usage cost (partial)",
    timestamp: 1,
    __openclaw: { id: "usage-card-1", localPresentation: true },
  };
  const cardPresent = () =>
    owner.chatMessages.some((msg) => readSessionMessageIdentity(msg)?.id === "usage-card-1");

  publishMessages(owner, [card], { scope });
  expect(cardPresent()).toBe(true);

  snapshot(owner, [persistedMessage("user", "hello", "srv-1", 1)], { scope });
  expect(cardPresent()).toBe(true);
});

it("keeps a local-presentation usage card above a later same-thread message across a history reload", () => {
  const owner = emptyPane();
  const scope: SessionProjectionScope = {
    sessionKey: "agent:main:shared",
    sessionId: "shared-session",
  };
  const card = {
    role: "system",
    content: "Usage cost (partial)",
    timestamp: 1,
    __openclaw: { id: "usage-card-1", localPresentation: true },
  };
  const indexOfId = (id: string) =>
    owner.chatMessages.findIndex((msg) => readSessionMessageIdentity(msg)?.id === id);

  snapshot(owner, [persistedMessage("user", "earlier", "srv-earlier", 1)], { scope });
  publishMessages(owner, [...owner.chatMessages, card], { scope });
  expect(indexOfId("usage-card-1")).toBeGreaterThan(indexOfId("srv-earlier"));

  snapshot(
    owner,
    [
      persistedMessage("user", "earlier", "srv-earlier", 1),
      persistedMessage("user", "later", "srv-later", 2),
    ],
    { scope },
  );

  expect(indexOfId("usage-card-1")).toBeLessThan(indexOfId("srv-later"));
});

it("keeps a local-presentation usage card above the first message when the thread starts empty", () => {
  const owner = emptyPane();
  const scope: SessionProjectionScope = {
    sessionKey: "agent:main:shared",
    sessionId: "shared-session",
  };
  const card = {
    role: "system",
    content: "Usage cost (partial)",
    timestamp: 1,
    __openclaw: { id: "usage-card-1", localPresentation: true },
  };
  const indexOfId = (id: string) =>
    owner.chatMessages.findIndex((msg) => readSessionMessageIdentity(msg)?.id === id);

  publishMessages(owner, [card], { scope });
  expect(indexOfId("usage-card-1")).toBe(0);

  snapshot(owner, [persistedMessage("user", "hello", "srv-1", 1)], { scope });

  expect(indexOfId("usage-card-1")).toBeLessThan(indexOfId("srv-1"));
});

it("retains the local-presentation usage card when the same session advances to a new leaf", () => {
  const owner = emptyPane();
  const scope: SessionProjectionScope = {
    sessionKey: "agent:main:shared",
    sessionId: "shared-session",
    activeLeafEntryId: "leaf-1",
  };
  const card = {
    role: "system",
    content: "Usage cost (partial)",
    timestamp: 1,
    __openclaw: { id: "usage-card-1", localPresentation: true },
  };
  const indexOfId = (id: string) =>
    owner.chatMessages.findIndex((msg) => readSessionMessageIdentity(msg)?.id === id);

  snapshot(owner, [persistedMessage("user", "earlier", "srv-earlier", 1)], { scope });
  publishMessages(owner, [...owner.chatMessages, card], { scope });
  expect(indexOfId("usage-card-1")).toBeGreaterThan(indexOfId("srv-earlier"));

  snapshot(
    owner,
    [
      persistedMessage("user", "earlier", "srv-earlier", 1),
      persistedMessage("user", "later", "srv-later", 2),
    ],
    { scope: { ...scope, activeLeafEntryId: "leaf-2" } },
  );

  expect(indexOfId("usage-card-1")).toBeGreaterThan(-1);
  expect(indexOfId("usage-card-1")).toBeLessThan(indexOfId("srv-later"));
});

it("keeps the local-presentation usage card when a later scope omits the agent", () => {
  const owner = emptyPane();
  const scope: SessionProjectionScope = {
    sessionKey: "agent:main:shared",
    sessionId: "shared-session",
    agentId: "main",
    activeLeafEntryId: "leaf-1",
  };
  const card = {
    role: "system",
    content: "Usage cost (partial)",
    timestamp: 1,
    __openclaw: { id: "usage-card-1", localPresentation: true },
  };
  const indexOfId = (id: string) =>
    owner.chatMessages.findIndex((msg) => readSessionMessageIdentity(msg)?.id === id);

  snapshot(owner, [persistedMessage("user", "earlier", "srv-earlier", 1)], { scope });
  publishMessages(owner, [...owner.chatMessages, card], { scope });
  expect(indexOfId("usage-card-1")).toBeGreaterThan(indexOfId("srv-earlier"));

  snapshot(
    owner,
    [
      persistedMessage("user", "earlier", "srv-earlier", 1),
      persistedMessage("user", "later", "srv-later", 2),
    ],
    {
      scope: {
        sessionKey: "agent:main:shared",
        sessionId: "shared-session",
        activeLeafEntryId: "leaf-2",
      },
    },
  );

  expect(indexOfId("usage-card-1")).toBeGreaterThan(-1);
  expect(indexOfId("usage-card-1")).toBeLessThan(indexOfId("srv-later"));
});

it("keeps prior-branch live rows out of the rebuilt history when the leaf advances", () => {
  const owner = emptyPane();
  const scope = branchScope("leaf-1");
  const card = {
    role: "system",
    content: "Usage cost (partial)",
    timestamp: 1,
    __openclaw: { id: "usage-card-1", localPresentation: true },
  };
  const indexOfId = (id: string) =>
    owner.chatMessages.findIndex((msg) => readSessionMessageIdentity(msg)?.id === id);

  snapshot(owner, [persistedMessage("user", "earlier", "srv-earlier", 1)], { scope });
  projectLiveMessage(owner, persistedMessage("user", "old-branch", "old-user", 2), scope);
  publishMessages(owner, [...owner.chatMessages, card], { scope });
  expect(indexOfId("usage-card-1")).toBeGreaterThan(indexOfId("old-user"));

  snapshot(
    owner,
    [
      persistedMessage("user", "earlier", "srv-earlier", 1),
      persistedMessage("user", "new-branch", "srv-new", 2),
    ],
    { scope: branchScope("leaf-2") },
  );

  expect(indexOfId("usage-card-1")).toBeGreaterThan(-1);
  expect(indexOfId("old-user")).toBe(-1);
});

it("keeps the cost card above a later pending row when the refresh ends at the card anchor", () => {
  const owner = emptyPane();
  const scope: SessionProjectionScope = {
    sessionKey: "agent:main:shared",
    sessionId: "shared-session",
  };
  const card = {
    role: "system",
    content: "Usage cost (partial)",
    timestamp: 1,
    __openclaw: { id: "usage-card-1", localPresentation: true },
  };
  const pendingMsg = message("user", "pending-probe", { idempotencyKey: "pending-run:user" });
  const indexOfId = (id: string) =>
    owner.chatMessages.findIndex((msg) => readSessionMessageIdentity(msg)?.id === id);

  snapshot(owner, [persistedMessage("user", "anchor", "srv-anchor", 1)], { scope });
  publishMessages(owner, [...owner.chatMessages, card], { scope });
  reduceChat(owner, { type: "sendPending", runId: "pending-run", message: pendingMsg });

  snapshot(owner, [persistedMessage("user", "anchor", "srv-anchor", 1)], { scope });

  const cardIndex = indexOfId("usage-card-1");
  const pendingIndex = owner.chatMessages.indexOf(pendingMsg);
  expect(cardIndex).toBeGreaterThan(-1);
  expect(pendingIndex).toBeGreaterThan(-1);
  expect(cardIndex).toBeLessThan(pendingIndex);
});

it("keeps the card after a live-subscription message that the snapshot confirms across a leaf advance", () => {
  const owner = emptyPane();
  const scope = branchScope("leaf-1");
  const card = {
    role: "system",
    content: "Usage cost (partial)",
    timestamp: 1,
    __openclaw: { id: "usage-card-1", localPresentation: true },
  };
  const indexOfId = (id: string) =>
    owner.chatMessages.findIndex((msg) => readSessionMessageIdentity(msg)?.id === id);

  snapshot(owner, [persistedMessage("user", "seq-one", "srv-1", 1)], { scope });
  projectLiveMessage(owner, persistedMessage("user", "seq-two", "srv-2", 2), scope);
  publishMessages(owner, [...owner.chatMessages, card], { scope });
  expect(indexOfId("usage-card-1")).toBeGreaterThan(indexOfId("srv-2"));

  snapshot(
    owner,
    [
      persistedMessage("user", "seq-one", "srv-1", 1),
      persistedMessage("user", "seq-two", "srv-2", 2),
      persistedMessage("user", "seq-three", "srv-3", 3),
    ],
    { scope: branchScope("leaf-2") },
  );

  expect(indexOfId("usage-card-1")).toBeGreaterThan(indexOfId("srv-2"));
  expect(indexOfId("usage-card-1")).toBeLessThan(indexOfId("srv-3"));
});

it("keeps the card after a pending row that preceded it when the refresh ends at the card anchor", () => {
  const owner = emptyPane();
  const scope: SessionProjectionScope = {
    sessionKey: "agent:main:shared",
    sessionId: "shared-session",
  };
  const card = {
    role: "system",
    content: "Usage cost (partial)",
    timestamp: 1,
    __openclaw: { id: "usage-card-1", localPresentation: true },
  };
  const pendingMsg = message("user", "pending-pre", { idempotencyKey: "pending-pre:user" });
  const indexOfId = (id: string) =>
    owner.chatMessages.findIndex((msg) => readSessionMessageIdentity(msg)?.id === id);

  snapshot(owner, [persistedMessage("user", "anchor", "srv-anchor", 1)], { scope });
  reduceChat(owner, { type: "sendPending", runId: "pending-pre", message: pendingMsg });
  publishMessages(owner, [...owner.chatMessages, card], { scope });
  expect(owner.chatMessages.indexOf(pendingMsg)).toBeLessThan(indexOfId("usage-card-1"));

  snapshot(owner, [persistedMessage("user", "anchor", "srv-anchor", 1)], { scope });

  expect(owner.chatMessages.indexOf(pendingMsg)).toBeLessThan(indexOfId("usage-card-1"));
});

it("keeps the card below an earlier send once a full history response confirms it", () => {
  const owner = emptyPane();
  const scope: SessionProjectionScope = {
    sessionKey: "agent:main:shared",
    sessionId: "shared-session",
  };
  const card = {
    role: "system",
    content: "Usage cost (partial)",
    timestamp: 1,
    __openclaw: { id: "usage-card-1", localPresentation: true },
  };
  const pendingSend = message("user", "pending-send", { idempotencyKey: "run-9:user" });
  const indexOfId = (id: string) =>
    owner.chatMessages.findIndex((msg) => readSessionMessageIdentity(msg)?.id === id);
  const indexOfSend = () =>
    owner.chatMessages.findIndex(
      (msg) => readSessionMessageIdentity(msg)?.idempotencyKey === "run-9:user",
    );

  snapshot(owner, [persistedMessage("user", "row-one", "srv-1", 1)], { scope });
  reduceChat(owner, { type: "sendPending", runId: "run-9", message: pendingSend });
  publishMessages(owner, [...owner.chatMessages, card], { scope });
  expect(indexOfSend()).toBeLessThan(indexOfId("usage-card-1"));

  snapshot(
    owner,
    [
      persistedMessage("user", "row-one", "srv-1", 1),
      message("user", "pending-send", { id: "srv-2", seq: 2, idempotencyKey: "run-9:user" }),
    ],
    { scope },
  );

  expect(indexOfId("srv-2")).toBeLessThan(indexOfId("usage-card-1"));
});

it("keeps the card below an earlier send confirmed as a sequenced row on a leaf-advancing reload", () => {
  const owner = emptyPane();
  const scope: SessionProjectionScope = {
    sessionKey: "agent:main:shared",
    sessionId: "shared-session",
    activeLeafEntryId: "leaf-1",
  };
  const card = {
    role: "system",
    content: "Usage cost (partial)",
    timestamp: 1,
    __openclaw: { id: "usage-card-1", localPresentation: true },
  };
  const pendingSend = message("user", "pending-send", { idempotencyKey: "run-9:user" });
  const indexOfId = (id: string) =>
    owner.chatMessages.findIndex((msg) => readSessionMessageIdentity(msg)?.id === id);
  const indexOfSend = () =>
    owner.chatMessages.findIndex(
      (msg) => readSessionMessageIdentity(msg)?.idempotencyKey === "run-9:user",
    );

  snapshot(owner, [persistedMessage("user", "row-one", "srv-1", 1)], { scope });
  reduceChat(owner, { type: "sendPending", runId: "run-9", message: pendingSend });
  publishMessages(owner, [...owner.chatMessages, card], { scope });
  expect(indexOfSend()).toBeLessThan(indexOfId("usage-card-1"));

  snapshot(
    owner,
    [
      persistedMessage("user", "row-one", "srv-1", 1),
      message("user", "pending-send", { id: "srv-2", seq: 2, idempotencyKey: "run-9:user" }),
    ],
    { scope: { ...scope, activeLeafEntryId: "leaf-2" } },
  );

  expect(indexOfId("srv-2")).toBeLessThan(indexOfId("usage-card-1"));
});

it("keeps the card below a still-pending send when history adds another client's row", () => {
  const owner = emptyPane();
  const scope: SessionProjectionScope = {
    sessionKey: "agent:main:shared",
    sessionId: "shared-session",
  };
  const card = {
    role: "system",
    content: "Usage cost (partial)",
    timestamp: 1,
    __openclaw: { id: "usage-card-1", localPresentation: true },
  };
  const pendingSend = message("user", "pending-send", { idempotencyKey: "run-8:user" });
  const indexOfId = (id: string) =>
    owner.chatMessages.findIndex((msg) => readSessionMessageIdentity(msg)?.id === id);

  snapshot(owner, [persistedMessage("user", "row-one", "srv-1", 1)], { scope });
  reduceChat(owner, { type: "sendPending", runId: "run-8", message: pendingSend });
  publishMessages(owner, [...owner.chatMessages, card], { scope });
  expect(owner.chatMessages.indexOf(pendingSend)).toBeLessThan(indexOfId("usage-card-1"));

  snapshot(
    owner,
    [
      persistedMessage("user", "row-one", "srv-1", 1),
      persistedMessage("user", "other-client", "srv-2", 2),
    ],
    { scope },
  );

  expect(owner.chatMessages.indexOf(pendingSend)).toBeLessThan(indexOfId("usage-card-1"));
});

it("keeps a prior-branch pending send out of the rebuilt transcript when the leaf advances", () => {
  const owner = emptyPane();
  const scope: SessionProjectionScope = {
    sessionKey: "agent:main:shared",
    sessionId: "shared-session",
    activeLeafEntryId: "leaf-1",
  };
  const card = {
    role: "system",
    content: "Usage cost (partial)",
    timestamp: 1,
    __openclaw: { id: "usage-card-1", localPresentation: true },
  };
  const pendingSend = message("user", "pending-send", { idempotencyKey: "run-9:user" });
  const indexOfId = (id: string) =>
    owner.chatMessages.findIndex((msg) => readSessionMessageIdentity(msg)?.id === id);
  const indexOfSend = () =>
    owner.chatMessages.findIndex(
      (msg) => readSessionMessageIdentity(msg)?.idempotencyKey === "run-9:user",
    );

  snapshot(owner, [persistedMessage("user", "row-one", "srv-1", 1)], { scope });
  reduceChat(owner, { type: "sendPending", runId: "run-9", message: pendingSend });
  publishMessages(owner, [...owner.chatMessages, card], { scope });
  expect(indexOfSend()).toBeLessThan(indexOfId("usage-card-1"));

  snapshot(
    owner,
    [
      persistedMessage("user", "row-one", "srv-1", 1),
      persistedMessage("user", "other-branch", "srv-2", 2),
    ],
    { scope: { ...scope, activeLeafEntryId: "leaf-2" } },
  );

  expect(indexOfSend()).toBe(-1);
  expect(indexOfId("usage-card-1")).toBeGreaterThan(-1);
});
