// @vitest-environment jsdom
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import * as payloadRead from "../../lib/chat/outbox-payload-read.runtime.ts";
import * as outboxPayloadStore from "../../lib/chat/outbox-payload-store.runtime.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import {
  readStoredOutboxStore,
  storageTargetForComposer,
  subscribeStoredChatOutboxChanges,
} from "../../lib/chat/outbox-store.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { getChatAttachmentDataUrl } from "./attachment-payload-store.ts";
import {
  createDeliveryAttachmentBatch,
  createStagedAttachment,
} from "./chat-delivery-attachments.test-support.ts";
import { makeChatHost, requireRecord } from "./chat-host.test-support.ts";
import { resumeStoredChatOutboxes } from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { moveQueuedChatMessage } from "./chat-send-actions.ts";
import { chatOutboxDrainDependencies } from "./chat-send-delivery.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { prepareOutboxPayload } from "./outbox-payloads.ts";

useChatSendBrowserFixture();

function admissionFixture(
  chatMessage: string,
  overrides: NonNullable<Parameters<typeof makeChatHost>[0]> = {},
) {
  const batch = createDeliveryAttachmentBatch();
  const host = makeChatHost({
    connected: false,
    chatMessage,
    chatAttachments: batch.attachments,
    ...overrides,
    requestHandlers: overrides.requestHandlers ?? {},
  });
  return { ...batch, host };
}

async function enteredBeforeSettling(entered: Promise<unknown>, sending: Promise<unknown>) {
  await Promise.race([
    entered,
    sending.then(() => {
      throw new Error("Submission ended before payload access");
    }),
  ]);
}

const writePayload = outboxPayloadStore.writeOutboxPayload;
function holdPayloadWrite(fail = false) {
  const entered = createDeferred();
  const release = createDeferred();
  vi.spyOn(outboxPayloadStore, "writeOutboxPayload").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    return fail ? { status: "failed", reason: "unavailable" } : writePayload(...args);
  });
  return { entered, release };
}

async function duringAdmission(
  host: ReturnType<typeof makeChatHost>,
  fail: boolean,
  change: () => void,
) {
  const gate = holdPayloadWrite(fail);
  const sending = handleSendChat(host);
  try {
    await enteredBeforeSettling(gate.entered.promise, sending);
    change();
  } finally {
    gate.release.resolve();
    await sending;
  }
}

async function expectPayload(
  host: ReturnType<typeof makeChatHost>,
  item: Parameters<typeof prepareOutboxPayload>[1] | undefined,
  dataUrls: string[],
) {
  const hydrated = await prepareOutboxPayload(host, expectDefined(item, "stored input"));
  expect(
    hydrated.status === "ready" ? hydrated.update.attachments?.map(getChatAttachmentDataUrl) : [],
  ).toEqual(dataUrls);
}

it.each([false, true])(
  "reconciles an offline attachment when the same account reconnects during payload admission (click: %s)",
  async (click) => {
    const send = vi.fn((p: unknown) => ({
      runId: requireRecord(p, "send").idempotencyKey,
      status: "started",
    }));
    const { host } = admissionFixture("Captured offline", {
      currentSessionId: "first-session",
      chatDisplayedLeafEntryId: "first-leaf",
      requestHandlers: { "chat.send": send },
    });
    const gate = holdPayloadWrite();
    const submission = handleSendChat(
      host,
      undefined,
      undefined,
      click ? new MouseEvent("click") : undefined,
    );
    try {
      await enteredBeforeSettling(gate.entered.promise, submission);
      host.client = createTestGatewayClient(host.request);
      host.connectionEpoch = (host.connectionEpoch ?? 0) + 1;
      host.connected = true;
    } finally {
      gate.release.resolve();
      await submission;
    }
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      message: "Captured offline",
      queueMode: "followup",
      sessionId: "first-session",
      expectedSessionId: "first-session",
      expectedLeafEntryId: "first-leaf",
    });
    expect(listStoredChatOutboxes(host)).toEqual([]);
  },
);

it.each(["visible first", "background first", "background only"] as const)(
  "sends an offline message once when two conversations resume on the same client (%s)",
  async (order) => {
    const key = "agent:main:delivery";
    const send = vi.fn((params: unknown) => ({
      runId: requireRecord(params, "delivery").idempotencyKey,
      status: "started",
      messageSeq: 1,
    }));
    const { host } = admissionFixture("Destination offline", {
      sessionKey: key,
      currentSessionId: "destination",
      chatDisplayedLeafEntryId: "branch",
      chatAttachments: [],
      requestHandlers: { "chat.send": send },
    });
    await handleSendChat(host);
    const item = expectDefined(host.chatQueue[0], "queued destination");
    host.connected = true;
    const other = makeChatHost({
      sessionKey: "agent:main:other",
      currentSessionId: "other",
      client: host.client,
      sessions: host.sessions,
      hello: host.hello,
    });
    onTestFinished(chatOutboxOwner(other).subscribe(other));
    const resume = () => {
      onTestFinished(chatOutboxOwner(host).subscribe(host));
      return resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    };
    let active = order === "visible first" ? resume() : undefined;
    const background = resumeStoredChatOutboxes(other, chatOutboxDrainDependencies);
    if (order === "background first") {
      active = resume();
    }
    await Promise.all([active, background]);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: key,
      expectedSessionId: "destination",
      expectedLeafEntryId: "branch",
      idempotencyKey: item.sendRunId,
    });
    expect(other.chatRunId).toBeNull();
    if (order !== "background only") {
      expect(host.chatRunId).toBe(item.sendRunId);
    }
    expect(listStoredChatOutboxes(other)).toEqual([]);
  },
);

it.each([false, true])(
  "hands an offline attachment to a live pane only (successor: %s)",
  async (successor) => {
    const entered = createDeferred();
    const release = createDeferred();
    const target = { currentSessionId: "physical", chatDisplayedLeafEntryId: "anchor" };
    const send = vi.fn((params: unknown) => ({
      runId: requireRecord(params, "send").idempotencyKey,
      status: "started",
      messageSeq: 1,
    }));
    const { host } = admissionFixture("Offline attachment", {
      ...target,
      requestHandlers: {
        "chat.send": send,
      },
    });
    await handleSendChat(host);
    const item = expectDefined(host.chatQueue[0], "retained input");
    host.connected = true;
    const detach = chatOutboxOwner(host).subscribe(host);
    const next = makeChatHost({
      ...target,
      client: host.client,
      sessions: host.sessions,
      hello: host.hello,
    });
    if (successor) {
      onTestFinished(chatOutboxOwner(next).subscribe(next));
    }
    const read = payloadRead.readOutboxPayload;
    vi.spyOn(payloadRead, "readOutboxPayload").mockImplementationOnce(async (...args) => {
      const result = await read(...args);
      entered.resolve();
      await release.promise;
      return result;
    });
    const draining = resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    let joined: Promise<void> | undefined;
    try {
      await enteredBeforeSettling(entered.promise, draining);
      detach();
      if (successor) {
        joined = resumeStoredChatOutboxes(next, chatOutboxDrainDependencies);
      }
      expect(send).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await Promise.all([draining, joined]);
    }
    expect(host.chatRunId).toBeNull();
    if (successor) {
      expect(send).toHaveBeenCalledOnce();
      expect(next.chatRunId).toBe(item.sendRunId);
      expect(send.mock.calls[0]?.[0]).toMatchObject({
        idempotencyKey: item.sendRunId,
        expectedLeafEntryId: "anchor",
        expectedSessionId: "physical",
      });
      expect(listStoredChatOutboxes(next)).toEqual([]);
    } else {
      expect(send).not.toHaveBeenCalled();
      expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([
        { id: item.id, sendAttempts: 0 },
      ]);
    }
  },
);

it.each(
  [
    "both stay",
    "unmount during second read",
    "source reconnects",
    "source disconnects",
    "successor unmounts",
    "successor leaves",
    "successor disconnects",
    "successor reconnects",
    "other client",
    "other owner",
  ].flatMap((mode) => [false, true].map((joinFirst) => ({ mode, joinFirst }))),
)(
  "honors the visible owner after offline attachment hydration ($mode, join first: $joinFirst)",
  async ({ mode, joinFirst }) => {
    const target = { currentSessionId: "physical", chatDisplayedLeafEntryId: "anchor" };
    const send = vi.fn((p: unknown) => ({
      runId: requireRecord(p, "send").idempotencyKey,
      status: "started",
      messageSeq: 1,
    }));
    const entered = createDeferred();
    const release = createDeferred();
    const { host, dataUrls } = admissionFixture("Offline attachment", {
      ...target,
      requestHandlers: { "chat.send": send },
    });
    await handleSendChat(host);
    const head = expectDefined(host.chatQueue[0], "offline head");
    host.connected = true;
    const next = makeChatHost({
      ...target,
      client: host.client,
      sessions: host.sessions,
      hello: host.hello,
    });
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    const detach = chatOutboxOwner(next).subscribe(next);
    onTestFinished(detach);
    const leave = (pane: ReturnType<typeof makeChatHost>) => {
      pane.sessionKey = "agent:main:other";
      pane.currentSessionId = "other-physical";
      chatOutboxOwner(pane).syncHost(pane);
    };
    let detachedDuringRead = false;
    const read = payloadRead.readOutboxPayload;
    const reads = vi.spyOn(payloadRead, "readOutboxPayload");
    reads.mockImplementationOnce(async (...args) => {
      const payload = await read(...args);
      entered.resolve();
      await release.promise;
      return payload;
    });
    if (mode === "unmount during second read") {
      reads.mockImplementationOnce(async (...args) => {
        const payload = await read(...args);
        detach();
        detachedDuringRead = true;
        return payload;
      });
    }
    const draining = resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    let joined: Promise<void> | undefined;
    try {
      await enteredBeforeSettling(entered.promise, draining);
      if (!joinFirst) {
        leave(host);
      }
      joined = resumeStoredChatOutboxes(next, chatOutboxDrainDependencies);
      if (joinFirst) {
        leave(host);
      }
      if (mode === "source reconnects") {
        host.connectionEpoch += 1;
      } else if (mode === "source disconnects") {
        host.connected = false;
      } else if (mode === "successor unmounts") {
        detach();
      } else if (mode === "successor leaves") {
        leave(next);
      } else if (mode === "successor disconnects") {
        next.connected = false;
      } else if (mode === "successor reconnects") {
        next.connectionEpoch += 1;
      } else if (mode === "other client") {
        next.client = createTestGatewayClient(host.request);
      } else if (mode === "other owner") {
        next.settings = { ...next.settings, gatewayUrl: "ws://replacement.invalid" };
      }
      expect(send).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await Promise.all([draining, joined]);
    }
    expect(host.chatRunId).toBeNull();
    expect(detachedDuringRead).toBe(mode === "unmount during second read");
    if (!["both stay", "source reconnects", "source disconnects"].includes(mode)) {
      expect(host.request).not.toHaveBeenCalled();
      expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([
        { id: head.id, sendAttempts: 0 },
      ]);
      return;
    }
    expect(send).toHaveBeenCalledOnce();
    expect(next.chatRunId).toBe(head.sendRunId);
    const params = requireRecord(send.mock.calls[0]?.[0], "handoff");
    expect(params).toMatchObject({
      idempotencyKey: head.sendRunId,
      sessionKey: head.sessionKey,
      expectedSessionId: "physical",
      sessionId: "physical",
      expectedLeafEntryId: "anchor",
    });
    expect(params.attachments).toMatchObject(
      dataUrls.map((url) => ({ content: url.split(",")[1] })),
    );
    expect(listStoredChatOutboxes(host)).toEqual([]);
  },
);

it.each(["alone", "sibling", "different conversation"])(
  "does not start delivery on a pane retired during the initial attachment write (%s)",
  async (mode) => {
    const send = vi.fn((p: unknown) => ({
      runId: requireRecord(p, "send").idempotencyKey,
      status: "started",
      messageSeq: 1,
    }));
    const target = { currentSessionId: "original", chatDisplayedLeafEntryId: "anchor" };
    const { host, dataUrls } = admissionFixture("Retain the upload", {
      ...target,
      requestHandlers: { "chat.send": send },
    });
    const stop = chatOutboxOwner(host).subscribe(host);
    onTestFinished(stop);
    const gate = holdPayloadWrite();
    const submission = handleSendChat(host, undefined, undefined, new MouseEvent("click"));
    let next: ReturnType<typeof makeChatHost> | undefined;
    try {
      await enteredBeforeSettling(gate.entered.promise, submission);
      host.client = createTestGatewayClient(host.request);
      host.connectionEpoch += 1;
      host.connected = true;
      if (mode !== "alone") {
        next = makeChatHost({
          ...target,
          client: host.client,
          sessions: host.sessions,
          hello: host.hello,
          ...(mode === "different conversation"
            ? { sessionKey: "agent:main:other", currentSessionId: "other" }
            : {}),
        });
        onTestFinished(chatOutboxOwner(next).subscribe(next));
        await resumeStoredChatOutboxes(next, chatOutboxDrainDependencies);
      }
      stop();
    } finally {
      gate.release.resolve();
    }
    expect(await submission).toBe(true);
    expect(host.chatRunId).toBeNull();
    if (mode === "sibling") {
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0]?.[0]).toMatchObject({
        idempotencyKey: next?.chatRunId,
        expectedSessionId: "original",
        sessionId: "original",
        expectedLeafEntryId: "anchor",
        attachments: dataUrls.map((url) => ({ content: url.split(",")[1] })),
      });
      expect(listStoredChatOutboxes(host)).toEqual([]);
    } else {
      expect(send).not.toHaveBeenCalled();
      const queue = listStoredChatOutboxes(host)[0]?.queue;
      expect(queue).toMatchObject([
        { sendAttempts: 0, sessionId: "original", expectedLeafEntryId: "anchor" },
      ]);
      await expectPayload(host, queue?.[0], dataUrls);
    }
  },
);

it("does not reacquire a retired pane when the offline head is reordered during hydration", async () => {
  const send = vi.fn((p: unknown) => ({
    runId: requireRecord(p, "send").idempotencyKey,
    status: "started",
    messageSeq: 1,
  }));
  const { host } = admissionFixture("first", {
    currentSessionId: "physical",
    chatDisplayedLeafEntryId: "anchor",
    requestHandlers: { "chat.send": send },
  });
  const stop = chatOutboxOwner(host).subscribe(host);
  onTestFinished(stop);
  await handleSendChat(host);
  host.chatMessage = "second";
  await handleSendChat(host);
  const [first, second] = host.chatQueue;
  const entered = createDeferred();
  const release = createDeferred();
  const read = payloadRead.readOutboxPayload;
  vi.spyOn(payloadRead, "readOutboxPayload").mockImplementationOnce(async (...args) => {
    const result = await read(...args);
    entered.resolve();
    await release.promise;
    return result;
  });
  host.connected = true;
  const draining = resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
  try {
    await enteredBeforeSettling(entered.promise, draining);
    expect(moveQueuedChatMessage(host, second!.id, first!.id)).toBe("moved");
    stop();
  } finally {
    release.resolve();
    await draining;
  }
  expect(send).not.toHaveBeenCalled();
  expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([
    { id: second!.id, sendAttempts: 0 },
    { id: first!.id, sendAttempts: 0 },
  ]);
  const fresh = makeChatHost({
    client: host.client,
    hello: host.hello,
    currentSessionId: "physical",
  });
  onTestFinished(chatOutboxOwner(fresh).subscribe(fresh));
  await resumeStoredChatOutboxes(fresh, chatOutboxDrainDependencies);
  expect(send.mock.calls.map(([params]) => params)).toMatchObject([
    { message: "second", idempotencyKey: second!.sendRunId },
    { message: "first", idempotencyKey: first!.sendRunId },
  ]);
  expect(listStoredChatOutboxes(fresh)).toEqual([]);
});

it("resumes the original offline head after the last pane is replaced", async () => {
  const target = { currentSessionId: "physical", chatDisplayedLeafEntryId: "anchor" };
  const gate = createDeferred();
  const release = createDeferred();
  const send = vi.fn((p: unknown) => ({
    runId: requireRecord(p, "send").idempotencyKey,
    status: "started",
    messageSeq: 1,
  }));
  const { host } = admissionFixture("Reopened input", {
    ...target,
    requestHandlers: { "chat.send": send },
  });
  await handleSendChat(host);
  const head = expectDefined(host.chatQueue[0], "offline head");
  host.connected = true;
  const read = payloadRead.readOutboxPayload;
  vi.spyOn(payloadRead, "readOutboxPayload").mockImplementationOnce(async (...args) => {
    const result = await read(...args);
    gate.resolve();
    await release.promise;
    return result;
  });
  const first = chatOutboxOwner(host);
  const stop = first.subscribe(host);
  onTestFinished(stop);
  const draining = resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
  let joined: Promise<void> | undefined;
  let next: ReturnType<typeof makeChatHost>;
  try {
    await enteredBeforeSettling(gate.promise, draining);
    stop();
    await Promise.resolve();
    next = makeChatHost({
      ...target,
      client: host.client,
      sessions: host.sessions,
      hello: host.hello,
    });
    const current = chatOutboxOwner(next);
    expect(current === first, "released last pane before reopening").toBe(false);
    onTestFinished(current.subscribe(next));
    joined = resumeStoredChatOutboxes(next, chatOutboxDrainDependencies);
    expect(send).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await Promise.all([draining, joined]);
  }
  expect(send).toHaveBeenCalledOnce();
  expect(host.chatRunId).toBeNull();
  expect(next.chatRunId).toBe(head.sendRunId);
  expect(send.mock.calls[0]?.[0]).toMatchObject({
    idempotencyKey: head.sendRunId,
    sessionId: "physical",
    expectedSessionId: "physical",
    expectedLeafEntryId: "anchor",
  });
  expect(listStoredChatOutboxes(next)).toEqual([]);
});

it("sends an attachment draft once when Send is clicked again before it is stored", async () => {
  const { host } = admissionFixture("Send the photo");
  const gate = holdPayloadWrite();
  const click = () => handleSendChat(host, undefined, undefined, new MouseEvent("click"));
  const first = click();
  try {
    await enteredBeforeSettling(gate.entered.promise, first);
    await click();
  } finally {
    gate.release.resolve();
    await first;
  }
  expect(host.chatQueue.map((item) => item.text)).toEqual(["Send the photo"]);
  expect(host.chatMessage).toBe("");

  host.chatMessage = "Send the photo";
  host.chatAttachments = createDeliveryAttachmentBatch().attachments;
  await click();
  expect(host.chatQueue).toHaveLength(2);
});

it("sends the same attachment draft again when it now replies to another message", async () => {
  const { host, dataUrls } = admissionFixture("See photo");
  const gate = holdPayloadWrite();
  const click = () => handleSendChat(host, undefined, undefined, new MouseEvent("click"));
  const first = click();
  try {
    await enteredBeforeSettling(gate.entered.promise, first);
    host.chatReplyTarget = { messageId: "quote", sourceMessageId: "entry", text: "Quote" };
    await click();
  } finally {
    gate.release.resolve();
    await first;
  }
  expect(host.chatQueue).toHaveLength(2);
  expect(new Set(host.chatQueue.map((item) => item.replyToId))).toEqual(
    new Set([undefined, "entry"]),
  );
  for (const item of host.chatQueue) {
    await expectPayload(host, item, dataUrls);
  }
});

it.each(["same owner", "same-account reconnect", "gateway", "recovery owner", "selected agent"])(
  "settles overlapping attachment admissions with %s",
  async (changedOwner) => {
    const { host, attachments, dataUrls } = admissionFixture("Stale submission");
    if (changedOwner === "selected agent") {
      host.sessionKey = "global";
      host.assistantAgentId = "main";
      host.agentsList = { defaultId: "main", mainKey: "main", scope: "global" };
    }
    const firstGate = holdPayloadWrite();
    const secondGate = holdPayloadWrite();
    const stale = handleSendChat(host);
    let current: ReturnType<typeof handleSendChat> | undefined;
    try {
      await enteredBeforeSettling(firstGate.entered.promise, stale);
      if (changedOwner === "same-account reconnect") {
        host.client = createTestGatewayClient(host.request);
        host.connectionEpoch = (host.connectionEpoch ?? 0) + 1;
      } else if (changedOwner === "gateway") {
        host.settings = { ...host.settings, gatewayUrl: "ws://replacement.invalid" };
      } else if (changedOwner === "selected agent") {
        host.assistantAgentId = "other";
      } else if (changedOwner === "recovery owner") {
        vi.spyOn(expectDefined(host.client, "client"), "recoveryScope", "get").mockReturnValue(
          "new-synthetic-principal",
        );
      }
      host.chatMessage = "Current submission";
      current = handleSendChat(host);
      await enteredBeforeSettling(secondGate.entered.promise, current);
      if (changedOwner !== "same owner") {
        host.chatMessage = "Newer draft";
        secondGate.release.resolve();
        await current;
        expect(host).toMatchObject({
          chatMessage: "Newer draft",
          chatAttachments: changedOwner === "same-account reconnect" ? attachments : [],
        });
      }
    } finally {
      firstGate.release.resolve();
      secondGate.release.resolve();
      await Promise.all([stale, current]);
    }
    const queued = listStoredChatOutboxes(host)[0]?.queue ?? [];
    expect(queued).toHaveLength(host.chatQueue.length);
    expect(host.chatQueue.map((item) => item.text)).toEqual(
      changedOwner === "same owner" || changedOwner === "same-account reconnect"
        ? ["Stale submission", "Current submission"]
        : ["Current submission"],
    );
    expect(host.chatMessage).toBe(changedOwner === "same owner" ? "" : "Newer draft");
    expect(host.chatAttachments).toEqual([]);
    await expectPayload(host, host.chatQueue.at(-1), dataUrls);
    expect(host.request).not.toHaveBeenCalled();
  },
);

it.each(["committed", "payload failure", "metadata failure", "unrelated send"])(
  "preserves a newer draft while settling submitted attachment ownership (%s)",
  async (outcome) => {
    const olderStarted = createDeferred();
    const olderAck = createDeferred<{ runId: string; status: string }>();
    const { host, attachments, dataUrls } = admissionFixture("First prompt", {
      requestHandlers: {
        "chat.send": () => {
          olderStarted.resolve();
          return olderAck.promise;
        },
      },
    });
    const added = createStagedAttachment("newer-draft-file");
    const replacement = { ...attachments[1]!, fileName: "replacement.pdf" };
    const newerReply = { messageId: "newer-quote", text: "Newer quote" };
    const newerMentions = [{ profileId: "alex", start: 0, end: 5 }];
    if (outcome === "unrelated send") {
      host.chatFollowUpMode = "queue";
      host.connected = true;
      host.chatMessage = "Older text-only send";
      host.chatAttachments = [];
      const older = handleSendChat(host);
      onTestFinished(async () => {
        olderAck.resolve({ runId: "older-run", status: "started" });
        await older;
      });
      await enteredBeforeSettling(olderStarted.promise, older);
      host.connected = false;
      host.chatMessage = "First prompt";
      host.chatAttachments = attachments;
    }
    await duringAdmission(host, outcome === "payload failure", () => {
      host.chatMessage = "@Alex newer input";
      host.chatMentions = newerMentions;
      host.chatReplyTarget = newerReply;
      host.chatAttachments = [attachments[0]!, replacement, added];
      expect(
        listStoredChatOutboxes(host).flatMap((outbox) => outbox.queue.map((item) => item.text)),
      ).toEqual(outcome === "unrelated send" ? ["Older text-only send"] : []);
      expect(host.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([
        ...dataUrls,
        getChatAttachmentDataUrl(added),
      ]);
      if (outcome === "metadata failure") {
        const write = sessionStorage.setItem.bind(sessionStorage);
        const target = storageTargetForComposer(host);
        vi.spyOn(sessionStorage, "setItem").mockImplementation((key, value) => {
          if (key === target.key) {
            throw new DOMException("quota exceeded", "QuotaExceededError");
          }
          write(key, value);
        });
      }
    });
    expect(host.chatMessage).toBe("@Alex newer input");
    expect(host.chatMentions).toEqual(newerMentions);
    expect(host.chatReplyTarget).toEqual(newerReply);
    expect(host.request).toHaveBeenCalledTimes(outcome === "unrelated send" ? 1 : 0);
    if (outcome === "payload failure" || outcome === "metadata failure") {
      expect(host.chatAttachments).toEqual([attachments[0], replacement, added]);
      expect(listStoredChatOutboxes(host)).toEqual([]);
      return;
    }
    expect(host.chatAttachments).toEqual([replacement, added]);
    const first = expectDefined(
      listStoredChatOutboxes(host)[0]?.queue.find((item) => item.text === "First prompt"),
      "first submission",
    );
    await expectPayload(host, first, dataUrls);
    await handleSendChat(host);
    const queue =
      listStoredChatOutboxes(host)[0]?.queue.filter(
        (item) => item.text !== "Older text-only send",
      ) ?? [];
    expect(queue.map((item) => item.id)).toEqual([first.id, expect.any(String)]);
    expect(queue[1]?.id).not.toBe(first.id);
    expect(queue[1]?.text).toContain("@Alex newer input");
    expect(queue[1]?.attachments?.map((attachment) => attachment.id)).toEqual([
      replacement.id,
      added.id,
    ]);
  },
);

it.each(["defaults", "route", "recovery owner", "reply"])(
  "keeps the creation-time destination and input while payload admission awaits changed %s",
  async (change) => {
    const replyTarget = {
      messageId: "original-quote",
      sourceMessageId: "original-entry",
      text: "Original quote",
    };
    const newerReply = { messageId: "newer-quote", text: "Newer quote" };
    const { host, attachments, dataUrls } = admissionFixture("original destination", {
      sessionKey: "main",
      agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender" },
      chatReplyTarget: replyTarget,
    });
    await duringAdmission(host, false, () => {
      if (change === "defaults") {
        host.agentsList = { defaultId: "main", mainKey: "current", scope: "per-sender" };
      } else if (change === "route") {
        host.sessionKey = "agent:main:elsewhere";
      } else if (change === "recovery owner") {
        vi.spyOn(
          expectDefined(host.client, "payload client"),
          "recoveryScope",
          "get",
        ).mockReturnValue("different-owner");
      } else {
        host.chatReplyTarget = newerReply;
      }
      if (change !== "reply") {
        host.chatMessage = "newer input";
      }
    });
    const expectedDraft = change === "reply" ? "original destination" : "newer input";
    expect(host.chatMessage).toBe(expectedDraft);
    expect(host.chatReplyTarget).toEqual(change === "reply" ? newerReply : replyTarget);
    expect(host.request).not.toHaveBeenCalled();
    if (change !== "defaults" && change !== "reply") {
      expect(listStoredChatOutboxes(host)).toEqual([]);
      expect(host.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(dataUrls);
      return;
    }
    const stored = expectDefined(listStoredChatOutboxes(host)[0], "captured outbox");
    expect(stored).toMatchObject({ sessionKey: "agent:main:main", agentId: "main" });
    expect(stored.queue[0]).toMatchObject({
      sessionKey: "agent:main:main",
      sendAttempts: 0,
      replyToId: "original-entry",
    });
    await expectPayload(host, stored.queue[0], dataUrls);
    expect(host.chatMessage).toBe(expectedDraft);
    expect(host.chatAttachments).toEqual(change === "defaults" ? attachments : []);
    expect(host.request).not.toHaveBeenCalled();
  },
);

it("keeps a verified Blob admission when its notification changes recovery owner", async () => {
  const { host, dataUrls } = admissionFixture("committed input");
  const client = expectDefined(host.client, "recovery client");
  const target = storageTargetForComposer(host);
  const recovery = vi.spyOn(client, "recoveryScope", "get");
  const originalRecovery = client.recoveryScope;
  const cleanup = vi.spyOn(outboxPayloadStore, "removeOutboxPayloads");
  const stop = subscribeStoredChatOutboxChanges(() => {
    recovery.mockReturnValue("new-synthetic-principal");
    host.chatMessage = "newer input";
  });
  try {
    await handleSendChat(host);
  } finally {
    stop();
  }
  const raw = readStoredOutboxStore(sessionStorage, target);
  const queued = expectDefined(
    Object.values(raw.sessions).flatMap((session) => session.queue ?? [])[0],
    "verified committed input",
  );
  expect(queued).toMatchObject({ text: "committed input", sendAttempts: 0 });
  expect(listStoredChatOutboxes(host)).toEqual([]);
  expect(cleanup).not.toHaveBeenCalled();
  recovery.mockReturnValue(originalRecovery);
  await expectPayload(host, queued, dataUrls);
  expect(host.chatMessage).toBe("newer input");
  expect(host.request).not.toHaveBeenCalled();
});
