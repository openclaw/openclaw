// @vitest-environment jsdom
import { expectDefined } from "@openclaw/normalization-core";
import { within } from "@solidjs/testing-library";
import { createComponent, createSignal } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred, withinTest } from "../../../../test/helpers/promise.js";
import type { HumanMention } from "../../lib/chat/chat-types.ts";
import { readDurableComposerDraft } from "../../lib/chat/composer-draft-store.runtime.ts";
import * as draftReads from "../../lib/chat/composer-draft-store.ts";
import {
  draftRecordKey,
  openControlUiDatabase,
  requestResult,
} from "../../lib/chat/control-ui-database.runtime.ts";
import * as payloadRead from "../../lib/chat/outbox-payload-read.runtime.ts";
import * as outboxPayloadStore from "../../lib/chat/outbox-payload-store.runtime.ts";
import { INTERRUPTED_SETTINGS_WAIT_ERROR } from "../../lib/chat/outbox-store-codec.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import {
  captureChatOutboxAdmission,
  readStoredOutboxStore,
  storageTargetForComposer,
  subscribeStoredChatOutboxChanges,
} from "../../lib/chat/outbox-store.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../../test-helpers/gateway-client.ts";
import {
  gatewayHelloForMethods,
  sessionMutationGatewayHello,
} from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { restorePropertyDescriptor } from "../../test-helpers/property-descriptor.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import {
  getChatAttachmentDataUrl,
  registerChatAttachmentPayload,
  releaseChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import { chatItemGroups } from "./chat-agent-run-grouping.ts";
import { createInitializationContext } from "./chat-application-context.test-support.ts";
import { selectFile } from "./chat-attachment-picker.test-support.ts";
import { findPrimaryButton, renderComposerFixture } from "./chat-composer.test-support.ts";
import {
  createDeliveryAttachmentBatch,
  createStagedAttachment,
  interruptQueueReadback,
  reloadChatDocumentStorage,
} from "./chat-delivery-attachments.test-support.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost, requireRecord } from "./chat-host.test-support.ts";
import { resumeStoredChatOutboxes } from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { idleChatHistory, row as sessionRow } from "./chat-outbox-recovery.test-support.ts";
import { createChatPageNavigationContext, showSession } from "./chat-page.test-support.ts";
import { createMountedPanes } from "./chat-pane-mounted.test-support.ts";
import { isChatQueueShelfItem } from "./chat-progress.ts";
import { parkedChatQueueRows } from "./chat-queue-pause.ts";
import { removeQueuedMessage, updateQueuedMessage } from "./chat-queue.ts";
import {
  clearChatQueue,
  moveQueuedChatMessage,
  resumeChatQueue,
  retryQueuedChatMessage,
  steerQueuedChatMessage,
} from "./chat-send-actions.ts";
import type { ChatHost, ChatSendSubmitOptions } from "./chat-send-contract.ts";
import { chatOutboxDrainDependencies } from "./chat-send-delivery.ts";
import { chatQueueRetryPositions } from "./chat-send-presentation.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { getPendingChatPickerPatch } from "./chat-settings-patches.ts";
import * as pageState from "./chat-state-page.ts";
import { buildChatItems } from "./chat-thread-build.ts";
import { readPendingSendStatus } from "./chat-thread-items.ts";
import { createPasteEvent } from "./chat-view.test-helpers.ts";
import { ChatSendStatus } from "./components/chat-message-send-status-view.tsx";
import { emitTranscriptResize } from "./components/chat-transcript-fixture.test-support.tsx";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import { createChatWorkContextAttachment } from "./components/chat-work-context-attachment.ts";
import { resolveChatComposerDurableScope } from "./composer-persistence-state.ts";
import { ChatComposerPersistence } from "./composer-persistence.ts";
import { admitStoredChatComposerQueueItemResult } from "./composer-queue-persistence.ts";
import { handleChatDraftChange } from "./input-history.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { prepareOutboxPayload } from "./outbox-payloads.ts";
import {
  activeQueuedMessageEdit,
  beginQueuedMessageEdit,
  cancelQueuedMessageEdit,
  QUEUED_MESSAGE_EDIT_CONFLICT_ERROR,
  QUEUED_MESSAGE_REMOVAL_CONFLICT_ERROR,
  QUEUED_MESSAGE_RETRY_CONFLICT_ERROR,
  updateQueuedMessageEdit,
} from "./queued-message-edit.ts";
import { handleAbortChat, reconcileChatRunLifecycle } from "./run-lifecycle.ts";

const PickerBlob = window.Blob;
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
  const finished = createDeferred();
  vi.spyOn(outboxPayloadStore, "writeOutboxPayload").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    try {
      return fail ? { status: "failed", reason: "unavailable" } : await writePayload(...args);
    } finally {
      finished.resolve();
    }
  });
  return { entered, release, finished };
}

async function duringAdmission(
  host: Parameters<typeof handleSendChat>[0],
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
  host: Parameters<typeof prepareOutboxPayload>[0],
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
      host.hello = { ...host.hello!, features: { capabilities: ["chat.send.requireIdle"] } };
      host.connected = true;
    } finally {
      gate.release.resolve();
      await submission;
    }
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      message: "Captured offline",
      requireIdle: true,
      sessionId: "first-session",
      expectedSessionId: "first-session",
      expectedLeafEntryId: "first-leaf",
    });
    expect(listStoredChatOutboxes(host)).toEqual([]);
  },
);

it.each(["visible first", "background first", "history in flight", "background only"] as const)(
  "keeps the guard when two conversations resume on the same client (%s)",
  async (order) => {
    const entered = createDeferred();
    const release = createDeferred();
    const key = "agent:main:delivery";
    const history = idleChatHistory(key);
    history.sessionInfo.sessionId = "destination";
    const read = vi.fn(async () => {
      entered.resolve();
      await release.promise;
      return history;
    });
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
      requestHandlers: { "chat.history": read, "chat.send": send },
    });
    await handleSendChat(host);
    const item = expectDefined(host.chatQueue[0], "queued destination");
    host.connected = true;
    host.hello = { ...host.hello!, features: { capabilities: ["chat.send.requireIdle"] } };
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
    try {
      if (order === "history in flight") {
        await enteredBeforeSettling(entered.promise, background);
      }
      if (order === "background first" || order === "history in flight") {
        active = resume();
      }
    } finally {
      release.resolve();
      await Promise.all([active, background]);
    }
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: key,
      expectedSessionId: "destination",
      expectedLeafEntryId: "branch",
      idempotencyKey: item.sendRunId,
    });
    expect(other.chatRunId).toBeNull();
    if (order === "background only") {
      expect(read).toHaveBeenCalledOnce();
    } else {
      expect(send.mock.calls[0]?.[0]).toMatchObject({ requireIdle: true });
      expect(host.chatRunId).toBe(item.sendRunId);
      expect(read).toHaveBeenCalledTimes(order === "history in flight" ? 1 : 0);
    }
    expect(listStoredChatOutboxes(other)).toEqual([]);
  },
);

it.each([
  { pause: "history", successor: false },
  { pause: "history", successor: true },
  { pause: "payload", successor: false },
  { pause: "payload", successor: true },
])(
  "hands legacy history recovery to a live pane only (pause: $pause, successor: $successor)",
  async ({ pause, successor }) => {
    const entered = createDeferred();
    const release = createDeferred();
    const target = { currentSessionId: "physical", chatDisplayedLeafEntryId: "anchor" };
    const send = vi.fn((params: unknown) => ({
      runId: requireRecord(params, "send").idempotencyKey,
      status: "started",
      messageSeq: 1,
    }));
    const history = idleChatHistory();
    history.sessionInfo.sessionId = "physical";
    const { host } = admissionFixture("Offline attachment", {
      ...target,
      requestHandlers: {
        "sessions.describe": { session: null },
        "chat.history": async () => {
          if (pause === "history") {
            entered.resolve();
            await release.promise;
          }
          return history;
        },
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
    if (pause === "payload") {
      const read = payloadRead.readOutboxPayload;
      vi.spyOn(payloadRead, "readOutboxPayload").mockImplementationOnce(async (...args) => {
        const result = await read(...args);
        entered.resolve();
        await release.promise;
        return result;
      });
    }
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
    "guarded",
    "described",
    "describing text",
    "describing attachments",
    "describing on disconnect",
    "describing on epoch change",
    "describing into busy",
    "describing with nobody left",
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
    const session = {
      ...idleChatHistory().sessionInfo,
      sessionId: "physical",
      activeLeafEntryId: "anchor",
    };
    let descriptions = 0;
    const describing = mode.startsWith("describing ");
    const guarded = !describing && mode !== "described";
    const entered = createDeferred();
    const release = createDeferred();
    const { host, dataUrls } = admissionFixture("Offline attachment", {
      ...target,
      ...(mode === "describing text" ? { chatAttachments: [] } : {}),
      requestHandlers: {
        "sessions.describe": async () => {
          descriptions++;
          if (describing) {
            entered.resolve();
            await release.promise;
          }
          return mode === "describing into busy" && descriptions > 1
            ? { session: { ...session, hasActiveRun: true } }
            : { session };
        },
        "chat.history": { ...idleChatHistory(), sessionInfo: { ...session, hasActiveRun: true } },
        "chat.send": send,
      },
    });
    await handleSendChat(host);
    const head = expectDefined(host.chatQueue[0], "offline head");
    if (describing) {
      host.chatMessage = "Second offline input";
      await handleSendChat(host);
      expect(host.chatQueue).toHaveLength(2);
    }
    host.connected = true;
    if (guarded) {
      host.hello = { ...host.hello!, features: { capabilities: ["chat.send.requireIdle"] } };
    }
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
    if (!describing) {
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
      if (mode === "source reconnects" || mode === "describing on epoch change") {
        host.connectionEpoch += 1;
      } else if (mode === "describing with nobody left") {
        host.connected = false;
        detach();
      } else if (
        mode === "source disconnects" ||
        mode === "describing on disconnect" ||
        mode === "describing into busy"
      ) {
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
    if (describing) {
      expect(descriptions).toBe(mode === "describing with nobody left" ? 1 : 2);
    }
    if (mode === "describing into busy" || mode === "describing with nobody left") {
      expect(send).not.toHaveBeenCalled();
      expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([
        { id: head.id, sendAttempts: 0 },
        { text: "Second offline input", sendAttempts: 0 },
      ]);
      return;
    }
    if (
      !describing &&
      !["guarded", "described", "source reconnects", "source disconnects"].includes(mode)
    ) {
      expect(host.request).not.toHaveBeenCalled();
      expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([
        { id: head.id, sendAttempts: 0 },
      ]);
      return;
    }
    expect(send).toHaveBeenCalledOnce();
    expect(next.chatRunId).toBe(head.sendRunId);
    const params = requireRecord(send.mock.calls[0]?.[0], "handoff");
    expect(params.requireIdle).toBe(guarded ? true : undefined);
    expect(params).toMatchObject({
      idempotencyKey: head.sendRunId,
      sessionKey: head.sessionKey,
      expectedSessionId: "physical",
      sessionId: "physical",
      expectedLeafEntryId: "anchor",
    });
    if (mode === "describing text") {
      expect(params.attachments).toBeUndefined();
    } else {
      expect(params.attachments).toMatchObject(
        dataUrls.map((url) => ({ content: url.split(",")[1] })),
      );
    }
    if (describing) {
      expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([
        { text: "Second offline input", sendAttempts: 0 },
      ]);
    } else {
      expect(listStoredChatOutboxes(host)).toEqual([]);
    }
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
      host.hello = { ...host.hello!, features: { capabilities: ["chat.send.requireIdle"] } };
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
        requireIdle: true,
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
  host.hello = { ...host.hello!, features: { capabilities: ["chat.send.requireIdle"] } };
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
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      message: "second",
      requireIdle: true,
      idempotencyKey: second!.sendRunId,
    }),
  );
  expect(fresh.chatRunId).toBe(second!.sendRunId);
  expect(listStoredChatOutboxes(fresh)[0]?.queue).toMatchObject([
    { id: first!.id, sendAttempts: 0 },
  ]);
});

it.each(["guarded", "described"])(
  "resumes the original offline head after the last pane is replaced (%s)",
  async (mode) => {
    const target = { currentSessionId: "physical", chatDisplayedLeafEntryId: "anchor" };
    const session = {
      ...idleChatHistory().sessionInfo,
      sessionId: "physical",
      activeLeafEntryId: "anchor",
    };
    const gate = createDeferred();
    const release = createDeferred();
    const send = vi.fn((p: unknown) => ({
      runId: requireRecord(p, "send").idempotencyKey,
      status: "started",
      messageSeq: 1,
    }));
    const { host } = admissionFixture("Reopened input", {
      ...target,
      requestHandlers: {
        "sessions.describe": async () => {
          gate.resolve();
          await release.promise;
          return { session };
        },
        "chat.send": send,
      },
    });
    await handleSendChat(host);
    const head = expectDefined(host.chatQueue[0], "offline head");
    host.connected = true;
    if (mode === "guarded") {
      host.hello = { ...host.hello!, features: { capabilities: ["chat.send.requireIdle"] } };
      const read = payloadRead.readOutboxPayload;
      vi.spyOn(payloadRead, "readOutboxPayload").mockImplementationOnce(async (...args) => {
        const result = await read(...args);
        gate.resolve();
        await release.promise;
        return result;
      });
    }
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
  },
);

it("preserves attachment and text submission order while payload storage is pending", async () => {
  const send = vi.fn((params: unknown) => ({
    runId: requireRecord(params, "send").idempotencyKey,
    status: "ok",
    messageSeq: 1,
  }));
  const history = idleChatHistory();
  history.sessionInfo.sessionId = "conversation";
  const { host, attachments, dataUrls } = admissionFixture("Read the files", {
    connected: true,
    currentSessionId: "conversation",
    requestHandlers: { "chat.send": send, "chat.history": history },
  });
  const target = storageTargetForComposer(host);
  const rawQueue = () =>
    Object.values(readStoredOutboxStore(sessionStorage, target).sessions).flatMap(
      (session) => session.queue ?? [],
    );
  const firstStored = new Set<string>();
  onTestFinished(
    subscribeStoredChatOutboxChanges(() => {
      for (const item of rawQueue()) {
        firstStored.add(item.text);
      }
    }),
  );
  const click = () => handleSendChat(host, undefined, undefined, new MouseEvent("click"));
  const gate = holdPayloadWrite();
  const first = click();
  let second: ReturnType<typeof click> | undefined;
  try {
    await enteredBeforeSettling(gate.entered.promise, first);
    host.chatAttachments = [];
    host.chatMessage = "Then summarize";
    const { container } = renderComposerFixture({
      draft: host.chatMessage,
      getDraft: () => host.chatMessage,
      onDraftChange: (text: string, mentions?: readonly HumanMention[]) =>
        handleChatDraftChange(host, text, mentions),
      onSend: (followUpMode, action) => {
        second = handleSendChat(host, undefined, { followUpMode }, action);
        return second;
      },
    });
    document.body.append(container);
    onTestFinished(() => container.remove());
    const input = expectDefined(container.querySelector("textarea"), "composer textarea");
    expect(input.value).toBe("Then summarize");
    findPrimaryButton(container).click();
    expect(input.value).toBe("");
    input.value += "Not submitted";
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    expect(host.chatMessage).toBe("Not submitted");
    expect.soft([...firstStored]).toEqual([]);
  } finally {
    gate.release.resolve();
    await Promise.all([first, second]);
  }
  await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
  expect([...firstStored]).toEqual(["Read the files", "Then summarize"]);
  const received = send.mock.calls.map(([params]) => requireRecord(params, "send"));
  expect(received.map((params) => params.message)).toEqual(["Read the files", "Then summarize"]);
  expect(received[0]?.attachments).toMatchObject(
    attachments.map(({ fileName, mimeType }, index) => ({
      fileName,
      mimeType,
      content: dataUrls[index]!.split(",")[1],
    })),
  );
  expect(received[1]?.attachments).toBeUndefined();
  expect(rawQueue()).toEqual([]);
  expect(host.chatMessage).toBe("Not submitted");
});

it.each(["preceding upload", "unrelated run", "unrelated message"] as const)(
  "checks the first queued follow-up in an empty conversation (%s)",
  async (change) => {
    const initial = idleChatHistory();
    initial.sessionInfo.sessionId = "conversation";
    initial.sessionInfo.activeLeafEntryId = null;
    const history = vi.fn().mockResolvedValue(initial);
    const send = vi.fn((params: unknown) => {
      if (change === "unrelated run") {
        handleChatGatewayEvent(host, {
          state: "delta",
          sessionKey: host.sessionKey,
          runId: "other-run",
          message: { role: "assistant", content: "Other reply" },
        });
      } else if (change === "unrelated message") {
        handleChatGatewayEvent(host, {
          state: "final",
          sessionKey: host.sessionKey,
          runId: "inject-other-message",
          seq: 0,
          message: { role: "assistant", content: "Unrelated message" },
        });
      }
      return {
        runId: requireRecord(params, "send").idempotencyKey,
        status: "started",
        messageSeq: 1,
      };
    });
    const { host } = admissionFixture("Read the files", {
      connected: true,
      chatFollowUpMode: "queue",
      requestHandlers: { "chat.send": send, "chat.history": history },
    });
    await loadChatHistory(host, { deferBranches: true });
    let second: ReturnType<typeof handleSendChat> | undefined;
    await duringAdmission(host, false, () => {
      host.chatAttachments = [];
      handleChatDraftChange(host, "Then summarize");
      second = handleSendChat(host);
      expect(host.chatMessage).toBe("");
      handleChatDraftChange(host, "Not submitted");
      expect(send).not.toHaveBeenCalled();
    });
    await second;
    expect(send).toHaveBeenCalledOnce();
    const first = requireRecord(send.mock.calls[0]?.[0], "first send");
    expect(first).toMatchObject({ message: "Read the files", expectedLeafEntryId: null });
    const queued = expectDefined(listStoredChatOutboxes(host)[0]?.queue[0], "queued follow-up");
    expect(queued).toMatchObject({
      text: "Then summarize",
      sendAttempts: 0,
      sessionId: "conversation",
      sendRunId: expect.any(String),
      sendState: change === "preceding upload" ? "waiting-idle" : "failed",
    });
    expect(host.chatMessage).toBe("Not submitted");
    if (change !== "preceding upload") {
      expect(host.chatRunId).toBe(change === "unrelated run" ? "other-run" : first.idempotencyKey);
      expect(queued.sendError).toContain("conversation changed");
      return;
    }
    const runId = expectDefined(host.chatRunId, "first run");
    expect(runId).toBe(first.idempotencyKey);
    expect(host.chatMessages).toMatchObject([
      { role: "user", __openclaw: { idempotencyKey: runId + ":user" } },
    ]);
    expect(queued.sendRunId).not.toBe(runId);
    const prompt = {
      role: "user",
      content: "Read the files",
      __openclaw: { id: "prompt", seq: 1, idempotencyKey: runId + ":user" },
    };
    const reply = { role: "assistant", content: "Read", __openclaw: { id: "reply", seq: 2 } };
    handleChatGatewayEvent(host, {
      state: "final",
      runId,
      sessionKey: host.sessionKey,
      message: reply,
    });
    history.mockResolvedValue({
      messages: [prompt, reply],
      sessionInfo: { ...initial.sessionInfo, lastRunId: runId, activeLeafEntryId: "reply" },
    });
    await loadChatHistory(host, { deferBranches: true });
    await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toMatchObject({
      message: "Then summarize",
      sessionId: "conversation",
      idempotencyKey: queued.sendRunId,
      expectedLeafEntryId: "reply",
    });
    expect(listStoredChatOutboxes(host)).toEqual([]);
    expect(host.chatMessage).toBe("Not submitted");
  },
);

it("delivers two attachments in submission order when the second payload finishes first", async () => {
  const send = vi.fn((params: unknown) => ({
    runId: requireRecord(params, "send").idempotencyKey,
    status: "ok",
    messageSeq: 1,
  }));
  const history = idleChatHistory();
  history.sessionInfo.sessionId = "conversation";
  const { host, attachments, dataUrls } = admissionFixture("First file", {
    connected: true,
    currentSessionId: "conversation",
    requestHandlers: { "chat.send": send, "chat.history": history },
  });
  const seen = new Set<string>();
  const target = storageTargetForComposer(host);
  onTestFinished(
    subscribeStoredChatOutboxChanges(() => {
      for (const session of Object.values(readStoredOutboxStore(sessionStorage, target).sessions)) {
        session.queue?.forEach((item) => seen.add(item.text));
      }
    }),
  );
  const firstWrite = holdPayloadWrite();
  const secondWrite = holdPayloadWrite();
  host.chatAttachments = [attachments[0]!];
  const first = handleSendChat(host);
  let second: ReturnType<typeof handleSendChat> | undefined;
  try {
    await enteredBeforeSettling(firstWrite.entered.promise, first);
    host.chatAttachments = [attachments[1]!];
    handleChatDraftChange(host, "Second file");
    second = handleSendChat(host);
    await enteredBeforeSettling(secondWrite.entered.promise, second);
    secondWrite.release.resolve();
    await secondWrite.finished.promise;
    expect([...seen]).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  } finally {
    firstWrite.release.resolve();
    secondWrite.release.resolve();
    await Promise.all([first, second]);
  }
  await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
  expect([...seen]).toEqual(["First file", "Second file"]);
  const received = send.mock.calls.map(([params]) => requireRecord(params, "send"));
  expect(received.map(({ message }) => message)).toEqual(["First file", "Second file"]);
  expect(new Set(received.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(2);
  for (const [i, { fileName, mimeType }] of attachments.entries()) {
    expect(received[i]?.attachments).toMatchObject([
      { fileName, mimeType, content: dataUrls[i]!.split(",")[1] },
    ]);
  }
  expect(listStoredChatOutboxes(host)).toEqual([]);
});

function displayedPausedIds(host: Parameters<typeof clearChatQueue>[0]) {
  const parked = parkedChatQueueRows(host);
  return host.chatQueue
    .filter((row) => parked?.has(row.id) && isChatQueueShelfItem(row))
    .map((row) => row.id);
}

function stopFileFixture(
  caption: string,
  activeRun = true,
  mode: "queue" | "steer" = "queue",
  acknowledge?: (message: unknown) => Promise<void>,
) {
  const send = vi.fn((params: unknown) => {
    const row = requireRecord(params, "send");
    const response = { runId: row.idempotencyKey, status: "ok", messageSeq: 1 };
    return acknowledge
      ? acknowledge(row.message).then(() => ({ ...response, status: "started" }))
      : response;
  });
  const history = idleChatHistory();
  const { host, attachments, dataUrls } = admissionFixture(caption, {
    connected: true,
    chatRunId: activeRun ? "active-run" : null,
    chatFollowUpMode: mode,
    requestHandlers: {
      "chat.history": history,
      "chat.send": send,
      "sessions.abort": { status: "aborted" },
    },
  });
  const wire = () => send.mock.calls.map(([params]) => requireRecord(params, "send"));
  return { host, attachments, dataUrls, wire, send, history };
}

it.each([
  ["Ctrl+Enter", "queue", true],
  ["Cmd+Enter", "queue", true],
  ["Enter", "steer", true],
  ["Enter", "queue", false],
  ["Ctrl+Enter", "steer", false],
  ["Enter", "inherited", false],
  ["initial turn", "queue", false],
  ["earlier Steer", "queue", false],
  ["widget", "steer", false],
  ["Ask", "queue", true],
] as const)(
  "orders %s with %s preference against a saving PDF",
  async (action, preference, priority) => {
    const { host, attachments, dataUrls, wire } = stopFileFixture("First PDF");
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    host.settings.chatFollowUpMode = preference === "inherited" ? undefined : preference;
    host.chatFollowUpMode = host.settings.chatFollowUpMode ?? "steer";
    host.chatAttachments = [attachments[1]!];
    const gate = holdPayloadWrite();
    const first = handleSendChat(host, undefined, {
      followUpMode: action === "earlier Steer" ? "steer" : "queue",
    });
    let second: ReturnType<typeof handleSendChat> | undefined;
    onTestFinished(async () => {
      gate.release.resolve();
      await Promise.all([first, second]);
    });
    await enteredBeforeSettling(gate.entered.promise, first);
    const pdf = expectDefined([...owner.admissions.waitingRows()][0], "saving PDF");
    host.chatAttachments = [];
    const text = "Use the shorter version";
    handleChatDraftChange(host, text);
    if (action === "Ask") {
      second = handleSendChat(host, text, { followUpMode: "steer", asyncQuestionItemId: "ask" });
    } else if (action === "widget") {
      second = handleSendChat(host, text, { widgetPrompt: true });
    } else if (action === "initial turn" || action === "earlier Steer") {
      host.hasPendingInitialTurn = () => action === "initial turn";
      second = handleSendChat(host, undefined, { followUpMode: "steer" });
    } else {
      const { container } = renderComposerFixture({
        canAbort: true,
        onAbort: vi.fn(),
        sendShortcut: "enter",
        followUpMode: host.chatFollowUpMode,
        draft: text,
        getDraft: () => host.chatMessage,
        onDraftChange: (value: string) => handleChatDraftChange(host, value),
        onSend: (followUpMode, event) => {
          second = handleSendChat(host, undefined, { followUpMode }, event);
          return second;
        },
      });
      document.body.append(container);
      onTestFinished(() => container.remove());
      const input = expectDefined(container.querySelector("textarea"), "composer");
      const enter = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        metaKey: action === "Cmd+Enter",
        ctrlKey: action === "Ctrl+Enter",
      });
      expect(input.dispatchEvent(enter)).toBe(false);
      expect(input.value).toBe("");
    }
    const submitted = expectDefined(second, "submitted follow-up");
    handleChatDraftChange(host, "Newer draft");
    const stored = () => listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
    expect(stored().map((row) => row.text)).toEqual(priority ? [text] : []);
    if (priority) {
      const row = expectDefined(stored()[0], "admitted Steer");
      expect(await submitted).toBe(true);
      expect(wire()).toMatchObject([
        { message: text, queueMode: "steer", idempotencyKey: row.sendRunId },
      ]);
      expect(wire()[0]?.attachments).toBeUndefined();
    } else {
      const waiting = [...owner.admissions.waitingRows()];
      expect(waiting.map((item) => item.text)).toEqual(["First PDF", text]);
      expect(waiting[1]?.queueMode).toBe(
        action === "earlier Steer" || action === "widget" ? "steer" : undefined,
      );
      expect(wire()).toEqual([]);
    }
    host.hasPendingInitialTurn = () => false;
    host.chatRunId = null;
    gate.release.resolve();
    expect(await Promise.all([first, submitted])).toEqual([true, true]);
    await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    const file = {
      message: "First PDF",
      idempotencyKey: pdf.sendRunId,
      attachments: [{ fileName: "brief.pdf", content: dataUrls[1]!.split(",")[1] }],
    };
    const correction = { message: text };
    expect(wire()).toMatchObject(priority ? [correction, file] : [file, correction]);
    if (!priority && action !== "earlier Steer" && action !== "widget") {
      expect(wire()[1]?.queueMode).toBeUndefined();
    }
    expect(new Set(wire().map(({ idempotencyKey }) => idempotencyKey)).size).toBe(2);
    expect(stored()).toEqual([]);
    expect(host.chatMessage).toBe("Newer draft");
  },
);

it("delivers a Goal during the active reply with an earlier saving PDF", async ({ signal }) => {
  const { host, attachments, dataUrls, wire, send } = stopFileFixture("First PDF");
  const owner = chatOutboxOwner(host);
  onTestFinished(owner.subscribe(host));
  host.currentSessionId = "incarnation-a";
  host.chatAttachments = [attachments[1]!];
  const gate = holdPayloadWrite();
  const first = handleSendChat(host, undefined, { followUpMode: "queue" });
  onTestFinished(async () => {
    gate.release.resolve();
    await first;
  });
  await enteredBeforeSettling(gate.entered.promise, first);
  const pdf = expectDefined([...owner.admissions.waitingRows()][0], "saving PDF");
  host.chatAttachments = [];
  const text = "Verify the release checklist";
  handleChatDraftChange(host, text);
  const intent = { kind: "session-goal-start", version: 1, issuedAtMs: 1_788_000_000_000 } as const;
  send.mockImplementationOnce((params) => ({
    runId: requireRecord(params, "Goal").idempotencyKey,
    status: "started",
    messageSeq: 1,
  }));
  const goal = handleSendChat(
    host,
    undefined,
    { intent, followUpMode: "queue" },
    new Event("click"),
  );
  expect(await withinTest(goal, signal)).toBe(true);
  expect(wire()).toMatchObject([{ message: text, intent, sessionId: "incarnation-a" }]);
  expect(wire()[0]).not.toHaveProperty("queueMode");
  expect(wire()[0]?.attachments).toBeUndefined();
  handleChatDraftChange(host, "Keep drafting");
  gate.release.resolve();
  expect(await withinTest(first, signal)).toBe(true);
  expect(host.chatRunId).toBe("active-run");
  expect(wire()).toHaveLength(1);
  host.chatRunId = null;
  await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
  expect(wire()).toMatchObject([
    { message: text, intent },
    {
      message: "First PDF",
      idempotencyKey: pdf.sendRunId,
      attachments: [{ fileName: "brief.pdf", content: dataUrls[1]!.split(",")[1] }],
    },
  ]);
  expect(listStoredChatOutboxes(host)).toEqual([]);
  expect(host.chatMessage).toBe("Keep drafting");
});

it.for([
  "active",
  "idle",
  "replaced",
  "row active",
  "row replaced",
  "active during history",
  "idle during history",
  "replaced during history",
  "active during settings",
  "replaced during settings",
] as const)(
  "rechecks a Goal behind a saving PDF Steer when the reply is %s",
  async (reply, { signal }) => {
    const rowOnly = reply === "row active" || reply === "row replaced";
    const duringHistory = reply.endsWith(" during history");
    const duringSettings = reply.endsWith(" during settings");
    const afterSelection = duringHistory || duringSettings;
    const active = reply.startsWith("active") || reply === "row active";
    const { host, attachments, dataUrls, wire, send, history } = stopFileFixture(
      "First PDF",
      !rowOnly,
    );
    const model = "sample-model";
    const observe = (runId?: string) => {
      history.sessionInfo = runId
        ? sessionRow(host.sessionKey, { hasActiveRun: true, activeRunIds: [runId] })
        : idleChatHistory(host.sessionKey).sessionInfo;
      if (afterSelection) {
        history.sessionInfo.sessionId = "original-session";
      }
      if (duringSettings) {
        history.sessionInfo.model = model;
        history.sessionInfo.modelProvider = "openai";
        history.sessionInfo.cyberAccessProgram = "standard";
      }
      host.sessionsResult = sessionsResult([history.sessionInfo]);
    };
    if (afterSelection) {
      host.currentSessionId = "original-session";
    }
    if (rowOnly || afterSelection) {
      observe("active-run");
    }
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    const stored = () => listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
    const drain = () => resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    host.chatAttachments = [];
    expect(await handleSendChat(host, "After the reply", { followUpMode: "queue" })).toBe(true);
    const ordinary = expectDefined(stored()[0], "queued follow-up");
    handleChatDraftChange(host, "First PDF");
    host.chatAttachments = [attachments[1]!];
    const gate = holdPayloadWrite();
    const dispatched = createDeferred();
    const ack = createDeferred();
    send.mockImplementationOnce(async (params) => {
      dispatched.resolve();
      await ack.promise;
      return {
        runId: requireRecord(params, "Steer").idempotencyKey,
        status: reply === "idle" ? "ok" : "started",
        messageSeq: 1,
      };
    });
    const first = handleSendChat(host, undefined, { followUpMode: "steer" });
    onTestFinished(async () => {
      gate.release.resolve();
      ack.resolve();
      await first;
    });
    await enteredBeforeSettling(gate.entered.promise, first);
    const pdf = expectDefined([...owner.admissions.waitingRows()][0], "saving Steer");
    host.chatAttachments = [];
    const text = "Verify the release checklist";
    handleChatDraftChange(host, text);
    const intent = {
      kind: "session-goal-start",
      version: 1,
      issuedAtMs: 1_788_000_000_000,
    } as const;
    const goal = handleSendChat(
      host,
      undefined,
      { intent, followUpMode: "queue" },
      new Event("click"),
    );
    expect(await withinTest(goal, signal)).toBe(true);
    const waiting = expectDefined(
      stored().find((item) => item.intent),
      "waiting Goal",
    );
    expect(waiting).toMatchObject({ text, intent, sendAttempts: 0 });
    expect(waiting.queueMode).toBeUndefined();
    handleChatDraftChange(host, "Keep drafting");
    await drain();
    expect(wire()).toEqual([]);
    gate.release.resolve();
    await withinTest(enteredBeforeSettling(dispatched.promise, first), signal);
    await vi.dynamicImportSettled();
    expect(wire().map((request) => request.message)).toEqual(["First PDF"]);
    if (active) {
      send.mockImplementation((params) => ({
        runId: requireRecord(params, "send").idempotencyKey,
        status: "started",
        messageSeq: 1,
      }));
    }
    if (afterSelection) {
      const requested = createDeferred();
      const held = createDeferred();
      const method = duringHistory ? "chat.history" : "sessions.patch";
      const respond = expectDefined(host.request.getMockImplementation(), "Gateway fixture");
      host.request.mockImplementation(async (...args) => {
        if (args[0] === method) {
          requested.resolve();
          await held.promise;
          if (duringSettings) {
            return { ok: true, path: "", key: host.sessionKey, entry: history.sessionInfo };
          }
        }
        return args[0] === "sessions.list" ? host.sessionsResult : respond(...args);
      });
      const deliver = chatOutboxDrainDependencies.sendQueuedChatMessage;
      const selected = vi
        .spyOn(chatOutboxDrainDependencies, "sendQueuedChatMessage")
        .mockImplementationOnce((...args) => {
          if (duringHistory) {
            void loadChatHistory(host, { deferBranches: true });
          } else {
            host.sessionsResult = sessionsResult([
              { ...history.sessionInfo, cyberAccessProgram: "daybreak_blue" },
            ]);
            host.chatModelCatalog = [
              {
                id: model,
                name: "Sample model",
                provider: "openai",
                available: true,
                availableAccessPrograms: { cyber: ["standard"] },
                cyberAccessProgramDefault: "daybreak_blue",
              },
            ];
          }
          return deliver(...args);
        });
      try {
        ack.resolve();
        await withinTest(enteredBeforeSettling(requested.promise, first), signal);
        expect(selected.mock.calls[0]?.[1]).toBe(waiting.id);
        expect(host.chatLoading).toBe(duringHistory);
        expect(host.chatRunId).toBe("active-run");
        expect(wire()).toHaveLength(1);
        if (!active) {
          host.chatRunId = reply === "idle during history" ? null : "next-reply";
        }
        observe(host.chatRunId ?? undefined);
      } finally {
        held.resolve();
        selected.mockRestore();
      }
    } else {
      if (rowOnly) {
        expect(host.chatRunId).toBeNull();
        observe(active ? "active-run" : "next-reply");
      } else if (!active) {
        host.chatRunId = reply === "idle" ? null : "next-reply";
      }
      ack.resolve();
    }
    expect(await withinTest(first, signal)).toBe(true);
    await vi.dynamicImportSettled();
    if (!afterSelection) {
      await drain();
    }
    const steer = {
      message: "First PDF",
      queueMode: "steer",
      idempotencyKey: pdf.sendRunId,
      attachments: [{ fileName: "brief.pdf", content: dataUrls[1]!.split(",")[1] }],
    };
    const objective = { message: text, intent, idempotencyKey: waiting.sendRunId };
    const followUp = { message: "After the reply", idempotencyKey: ordinary.sendRunId };
    if (reply === "idle during history") {
      expect(wire()).toMatchObject([steer, followUp, objective]);
      expect(stored()).toEqual([]);
    } else if (active) {
      expect(wire()).toMatchObject([steer, objective]);
      expect(stored()).toEqual([ordinary]);
      expect(host.chatRunId).toBe(rowOnly ? null : "active-run");
    } else if (reply !== "idle") {
      expect(wire()).toMatchObject([steer]);
      expect(stored()).toEqual([ordinary, waiting]);
      expect(host.chatRunId).toBe(rowOnly ? null : "next-reply");
    }
    if (rowOnly || afterSelection) {
      observe();
    }
    if (afterSelection) {
      host.sessions.reconcile(history.sessionInfo);
    }
    if (duringSettings) {
      const current = expectDefined(host.chatRunId, "active reply before completion");
      host.sessions.reconcileRunTerminal({
        sessionKeys: [host.sessionKey],
        runId: active ? "unrelated" : "active-run",
        status: "done",
        endedAt: 5,
      });
      expect(host.sessions.state.result?.sessions[0]?.activeRunIds).toEqual([current]);
      expect(wire()).toHaveLength(active ? 2 : 1);
      reconcileChatRunLifecycle(host, {
        runId: current,
        sessionKey: host.sessionKey,
        outcome: "done",
        clearLocalRun: true,
        publishRunStatus: false,
        publishRunState: false,
      });
      expect(host.sessions.state.result?.sessions[0]?.hasActiveRun).toBe(false);
    }
    host.chatRunId = null;
    await drain();
    expect(wire()).toMatchObject(
      active ? [steer, objective, followUp] : [steer, followUp, objective],
    );
    const sentGoal = expectDefined(
      wire().find((request) => request.intent),
      "sent Goal",
    );
    expect(sentGoal).not.toHaveProperty("queueMode");
    expect(sentGoal.attachments).toBeUndefined();
    expect(stored()).toEqual([]);
    expect(host.chatMessage).toBe("Keep drafting");
  },
);

function submitComposerSteer(
  host: ChatHost,
  onOutboxAdmitted?: ChatSendSubmitOptions["onOutboxAdmitted"],
) {
  let submitted: ReturnType<typeof handleSendChat> | undefined;
  const { container } = renderComposerFixture({
    canAbort: true,
    onAbort: vi.fn(),
    sendShortcut: "enter",
    followUpMode: "queue",
    draft: host.chatMessage,
    getDraft: () => host.chatMessage,
    getAttachments: () => host.chatAttachments,
    onSend: (followUpMode, event) => {
      expect(followUpMode).toBe("steer");
      expect(event).toBeInstanceOf(KeyboardEvent);
      expect(submitted).toBeUndefined();
      submitted = handleSendChat(host, undefined, { followUpMode, onOutboxAdmitted }, event);
      return submitted;
    },
  });
  document.body.append(container);
  onTestFinished(() => container.remove());
  const input = expectDefined(container.querySelector("textarea"), "composer");
  const enter = new KeyboardEvent("keydown", {
    key: "Enter",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  expect(input.dispatchEvent(enter)).toBe(false);
  return expectDefined(submitted, "submitted Steer");
}

it.for(["PDF then Ask", "PDF then composer", "text then Ask", "PDF verified by Ask"] as const)(
  "hands off a rendered Steer before the next Steer without waiting for an ack: %s",
  async (scenario, { signal }) => {
    const file = scenario.startsWith("PDF");
    const firstText = file ? "Review the PDF" : "Use the revised totals";
    const answer = "Use the short version";
    const ack = createDeferred();
    const dispatched = createDeferred();
    const admitted = createDeferred<string>();
    const onOutboxAdmitted = ({ runId }: { runId: string }) => admitted.resolve(runId);
    const send = vi.fn(async (params: unknown) => {
      const row = requireRecord(params, "Steer");
      dispatched.resolve();
      await ack.promise;
      return { runId: row.idempotencyKey, status: "started", messageSeq: 1 };
    });
    const { host, attachments, dataUrls } = admissionFixture(firstText, {
      connected: true,
      chatRunId: "live-reply",
      chatFollowUpMode: "queue",
      requestHandlers: { "chat.send": send },
    });
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    host.chatAttachments = file ? [attachments[1]!] : [];
    const gate = file ? holdPayloadWrite() : undefined;
    const submitted: ReturnType<typeof handleSendChat>[] = [];
    onTestFinished(async () => {
      gate?.release.resolve();
      ack.resolve();
      await Promise.all(submitted);
    });
    const first = submitComposerSteer(host);
    submitted.push(first);
    if (gate) {
      await enteredBeforeSettling(gate.entered.promise, first);
      if (scenario === "PDF verified by Ask") {
        const recover = interruptQueueReadback(host, firstText);
        gate.release.resolve();
        expect(await first).toBe(false);
        expect(host.chatError).toContain("Keep this tab open");
        recover();
      }
    }
    host.chatAttachments = [];
    if (scenario === "PDF then composer") {
      handleChatDraftChange(host, answer);
      submitted.push(submitComposerSteer(host, onOutboxAdmitted));
    } else {
      submitted.push(
        handleSendChat(host, answer, {
          followUpMode: "steer",
          asyncQuestionItemId: "format",
          onOutboxAdmitted,
        }),
      );
    }
    expect(submitted).toHaveLength(2);
    handleChatDraftChange(host, "Newer draft");
    expect(send).not.toHaveBeenCalled();
    gate?.release.resolve();
    const stored = () => listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
    await withinTest(dispatched.promise, signal);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ message: firstText, queueMode: "steer" });
    const answerId = await withinTest(admitted.promise, signal);
    const rows = stored();
    expect(rows.map((item) => item.text)).toEqual([firstText, answer]);
    expect(rows[1]?.sendRunId).toBe(answerId);
    expect(rows[0]?.sendRunId).not.toBe(answerId);
    expect(send).toHaveBeenCalledOnce();
    expect(host.chatRunId).toBe("live-reply");
    ack.resolve();
    expect(await Promise.all(submitted)).toEqual([scenario !== "PDF verified by Ask", true]);
    await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    const sent = send.mock.calls.map(([params]) => requireRecord(params, "Steer"));
    expect(sent).toMatchObject([
      { message: firstText, queueMode: "steer", idempotencyKey: rows[0]?.sendRunId },
      { message: answer, queueMode: "steer", idempotencyKey: answerId },
    ]);
    if (file) {
      expect(sent[0]?.attachments).toMatchObject([
        { fileName: "brief.pdf", content: dataUrls[1]!.split(",")[1] },
      ]);
    }
    expect(sent[1]?.attachments).toBeUndefined();
    expect(stored()).toEqual([]);
    expect(host.chatRunId).toBe("live-reply");
    expect(host.chatMessage).toBe("Newer draft");
  },
);

it("keeps a Steer recoverable when its own save is unconfirmed ahead of a PDF", async () => {
  const { host, attachments, wire } = stopFileFixture("First PDF");
  const owner = chatOutboxOwner(host);
  onTestFinished(owner.subscribe(host));
  host.chatAttachments = [attachments[1]!];
  const gate = holdPayloadWrite();
  const first = handleSendChat(host);
  onTestFinished(async () => {
    gate.release.resolve();
    await first;
  });
  await enteredBeforeSettling(gate.entered.promise, first);
  host.chatAttachments = [];
  const text = "Correct the total";
  handleChatDraftChange(host, text);
  const recover = interruptQueueReadback(host, text, true);
  const steer = handleSendChat(host, undefined, { followUpMode: "steer" });
  expect(host.chatError).toContain("Keep this tab open");
  expect(await steer).toBe(false);
  const item = expectDefined(
    [...owner.admissions.waitingRows()].find((row) => row.text === text),
    "unverified Steer",
  );
  expect(removeQueuedMessage(host, item.id, { discard: true })).toBe("rejected");
  handleChatDraftChange(host, "Newer draft");
  recover();
  owner.syncHost(host);
  expect(owner.failedDraft(item.id)?.draftText).toBe(text);
  expect(wire()).toEqual([]);
  expect(removeQueuedMessage(host, item.id, { discard: true })).toBe("removed");
  host.chatRunId = null;
  gate.release.resolve();
  await first;
  expect(wire()).toMatchObject([{ message: "First PDF" }]);
  expect(host.chatMessage).toBe("Newer draft");
});

async function clickQueuedSteer(host: ChatHost, id: string, signal: AbortSignal) {
  let steering: Promise<void> | undefined;
  const { container } = renderComposerFixture({
    canAbort: true,
    onAbort: vi.fn(),
    queue: host.chatQueue,
    pausedQueueIds: parkedChatQueueRows(host),
    draft: host.chatMessage,
    onQueueSteer: (selected) => {
      expect(selected).toBe(id);
      steering = steerQueuedChatMessage(host, selected);
    },
  });
  document.body.append(container);
  onTestFinished(() => container.remove());
  const button = await waitForSolid(() => {
    const row = expectDefined(
      [...container.querySelectorAll<HTMLElement>("[data-chat-queue-item]")].find(
        (item) => item.dataset.chatQueueItem === id,
      ),
      "queued text",
    );
    return within(row).getByRole("button", { name: "Steer queued message" });
  });
  button.click();
  await withinTest(expectDefined(steering, "queued Steer"), signal);
}

it.for(["intervening text", "single PDF", "still parked", "reordered during PDF send"] as const)(
  "orders a fresh queued Steer against a saving PDF Steer: %s",
  async (scenario, { signal }) => {
    const dispatched = createDeferred();
    const ack = createDeferred();
    const { host, attachments, dataUrls, wire } = stopFileFixture(
      "First PDF",
      true,
      "queue",
      async (message) => {
        if (message === "First PDF") {
          dispatched.resolve();
          await ack.promise;
        }
      },
    );
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    const stop = () => handleAbortChat(host, { scope: "session", preserveDraft: true });
    const stored = () => listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
    const drain = () => resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    const gate = holdPayloadWrite();
    host.chatAttachments = [attachments[1]!];
    const first = submitComposerSteer(host);
    onTestFinished(async () => {
      gate.release.resolve();
      ack.resolve();
      await first;
    });
    await enteredBeforeSettling(gate.entered.promise, first);
    await stop();
    const pdf = expectDefined([...owner.admissions.waitingRows()][0], "saving PDF");
    host.chatAttachments = [];
    const reorder = scenario === "reordered during PDF send";
    const intervening = scenario === "intervening text" || reorder;
    if (intervening) {
      expect(await withinTest(handleSendChat(host, "After the reply"), signal)).toBe(true);
      await stop();
    }
    const ordinary = stored();
    expect(ordinary.map((row) => row.text)).toEqual(intervening ? ["After the reply"] : []);
    expect([...(parkedChatQueueRows(host) ?? [])]).toEqual([
      pdf.id,
      ...ordinary.map((row) => row.id),
    ]);
    host.chatRunId = null;
    expect(await withinTest(handleSendChat(host, "Fresh correction"), signal)).toBe(true);
    expect(wire()).toMatchObject([{ message: "Fresh correction" }]);
    const reply = host.chatRunId;
    expect(reply).toBe(wire()[0]?.idempotencyKey);
    handleChatDraftChange(host, "Use the shorter version");
    expect(await withinTest(handleSendChat(host), signal)).toBe(true);
    const text = expectDefined(stored().at(-1), "fresh text");
    expect(text.text).toBe("Use the shorter version");
    expect(text.queueMode).toBeUndefined();
    expect(parkedChatQueueRows(host)?.has(text.id)).toBe(false);
    if (reorder) {
      expect(await withinTest(handleSendChat(host, "Another follow-up"), signal)).toBe(true);
    }
    handleChatDraftChange(host, "Keep drafting");
    const parked = scenario === "still parked";
    if (!parked) {
      resumeChatQueue(host);
      await drain();
    }
    await clickQueuedSteer(host, text.id, signal);
    await drain();
    const selected = {
      message: "Use the shorter version",
      idempotencyKey: text.sendRunId,
      queueMode: "steer",
    };
    expect(wire().slice(1)).toMatchObject(parked ? [selected] : []);
    if (parked) {
      resumeChatQueue(host);
    } else {
      expect(stored().find((row) => row.id === text.id)).toMatchObject({
        queueMode: "steer",
        sendAttempts: 0,
      });
    }
    gate.release.resolve();
    await withinTest(enteredBeforeSettling(dispatched.promise, first), signal);
    const file = {
      message: "First PDF",
      idempotencyKey: pdf.sendRunId,
      queueMode: "steer",
      attachments: [{ fileName: "brief.pdf", content: dataUrls[1]!.split(",")[1] }],
    };
    expect(wire().slice(1)).toMatchObject(parked ? [selected, file] : [file]);
    if (reorder) {
      const last = expectDefined(stored().at(-1), "last follow-up");
      expect(last.text).toBe("Another follow-up");
      expect(moveQueuedChatMessage(host, text.id, last.id)).toBe("moved");
    }
    ack.resolve();
    expect(await withinTest(first, signal)).toBe(true);
    if (reorder) {
      await drain();
      expect(wire().slice(1)).toMatchObject([file]);
      expect(stored().map((row) => row.text)).toEqual([
        "After the reply",
        "Another follow-up",
        text.text,
      ]);
      expect(host.chatMessage).toBe("Keep drafting");
      return;
    }
    expect(wire().slice(1)).toMatchObject(parked ? [selected, file] : [file, selected]);
    expect(wire()[parked ? 1 : 2]?.attachments).toBeUndefined();
    await drain();
    expect(wire()).toHaveLength(3);
    expect(new Set(wire().map(({ idempotencyKey }) => idempotencyKey)).size).toBe(3);
    expect(stored()).toEqual(ordinary);
    expect(host.chatRunId).toBe(reply);
    if (intervening) {
      host.chatRunId = null;
      await drain();
      await drain();
      expect(wire().slice(3)).toMatchObject([
        { message: "After the reply", idempotencyKey: ordinary[0]!.sendRunId },
      ]);
      expect(wire()[3]?.queueMode).toBeUndefined();
      expect(stored()).toEqual([]);
    }
    expect(host.chatMessage).toBe("Keep drafting");
  },
);

it.for(["single PDF", "PDF Steer", "paused companion", "tied submissions"] as const)(
  "keeps fresh ordinary text behind a resumed save on the idle wake: %s",
  async (scenario, { signal }) => {
    const { host, attachments, dataUrls, wire, send } = stopFileFixture("First PDF");
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    const stop = () => handleAbortChat(host, { scope: "session", preserveDraft: true });
    const stored = () => listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
    const idle = () =>
      resumeStoredChatOutboxes(host, chatOutboxDrainDependencies, {
        type: "event",
        event: "sessions.changed",
        payload: { sessionKey: host.sessionKey, hasActiveRun: false },
      });
    const gate = holdPayloadWrite();
    const clock =
      scenario === "tied submissions"
        ? vi.spyOn(performance, "now").mockReturnValue(performance.now())
        : undefined;
    host.chatAttachments = [attachments[1]!];
    const first = scenario === "PDF Steer" ? submitComposerSteer(host) : handleSendChat(host);
    onTestFinished(async () => {
      clock?.mockRestore();
      gate.release.resolve();
      await first;
    });
    await enteredBeforeSettling(gate.entered.promise, first);
    await stop();
    const file = expectDefined([...owner.admissions.waitingRows()][0], "saving PDF");
    host.chatAttachments = [];
    if (scenario === "paused companion") {
      expect(await withinTest(handleSendChat(host, "Also paused"), signal)).toBe(true);
      await stop();
    }
    const paused = stored();
    expect([...(parkedChatQueueRows(host) ?? [])]).toEqual([
      file.id,
      ...paused.map(({ id }) => id),
    ]);
    host.chatRunId = null;
    send.mockImplementationOnce((params) => ({
      runId: requireRecord(params, "correction").idempotencyKey,
      status: "started",
      messageSeq: 1,
    }));
    expect(await withinTest(handleSendChat(host, "Fresh correction"), signal)).toBe(true);
    expect(wire()).toMatchObject([{ message: "Fresh correction" }]);
    expect(host.chatRunId).toBe(wire()[0]?.idempotencyKey);
    handleChatDraftChange(host, "Fresh follow-up");
    expect(await withinTest(handleSendChat(host), signal)).toBe(true);
    clock?.mockRestore();
    const queued = stored();
    expect(queued.map(({ text }) => text)).toEqual(
      scenario === "paused companion" ? ["Also paused", "Fresh follow-up"] : ["Fresh follow-up"],
    );
    const fresh = expectDefined(queued.at(-1), "fresh ordinary text");
    expect(fresh.queueMode).toBeUndefined();
    expect(parkedChatQueueRows(host)?.has(fresh.id)).toBe(false);
    if (clock) {
      expect(fresh.createdAt).toBe(file.createdAt);
    }
    handleChatDraftChange(host, "Keep drafting");
    resumeChatQueue(host);
    expect(parkedChatQueueRows(host)).toBeUndefined();
    if (scenario === "paused companion") {
      const companion = expectDefined(paused[0], "resumed companion");
      expect(removeQueuedMessage(host, companion.id, { discard: true })).toBe("removed");
    }
    host.chatRunId = null;
    await idle();
    await idle();
    expect(wire()).toHaveLength(1);
    expect(stored()).toEqual([fresh]);
    gate.release.resolve();
    expect(await withinTest(first, signal)).toBe(true);
    expect(wire().slice(1)).toMatchObject([
      {
        message: "First PDF",
        idempotencyKey: file.sendRunId,
        attachments: [{ fileName: "brief.pdf", content: dataUrls[1]!.split(",")[1] }],
      },
      { message: "Fresh follow-up", idempotencyKey: fresh.sendRunId },
    ]);
    expect(wire().at(-1)?.attachments).toBeUndefined();
    expect(wire().at(-1)?.queueMode).toBeUndefined();
    await idle();
    expect(wire()).toHaveLength(3);
    expect(new Set(wire().map(({ idempotencyKey }) => idempotencyKey)).size).toBe(3);
    expect(stored()).toEqual([]);
    expect(owner.allItems(host)).toEqual([]);
    expect(host.chatMessage).toBe("Keep drafting");
  },
);

it.for([
  "retry",
  "opaque route",
  "Stop",
  "changed route",
  "changed row",
  "automatic",
  "reply then idle",
  "reply then opaque idle",
  "reply then Stop",
  "reply then disconnect",
  "reply then changed row",
  "reply then detach",
  "reply then changed route",
  "reply without consent",
  "reply active before Retry",
  "reply active before two clicks",
  "reply active before Retry then Stop",
  "reply active before Retry then session change",
  "reply active before Retry then replacement",
  "reply active but replaced before Retry",
] as const)(
  "keeps a stopped offline Retry behind a resumed PDF save: %s",
  async (scenario, { signal }) => {
    const succeeds = scenario.startsWith("reply");
    const route =
      scenario === "retry" || scenario === "reply then idle"
        ? "agent:main"
        : "agent:main:matrix:direct:@alice:example.test:thread:$Ab";
    const retryAbortedAttempt = crypto.randomUUID();
    const send = vi.fn((params: unknown) => {
      const {
        idempotencyKey: runId,
        retryAbortedAttempt: retry,
        message,
      } = requireRecord(params, "send");
      return retry || message === "First PDF"
        ? { runId, status: "started" }
        : {
            runId,
            status: "timeout",
            summary: "aborted",
            stopReason: "rpc",
            endedAt: Date.now(),
            retryAbortedAttempt,
          };
    });
    const host = makeChatHost({
      chatMessage: "First PDF",
      chatAttachments: [createStagedAttachment("pending-pdf")],
      sessionKey: route,
      chatRunId: "active-run",
      chatFollowUpMode: "queue",
      currentSessionId: "original",
      chatDisplayedLeafEntryId: "anchor",
      requestHandlers: { "chat.send": send, "sessions.abort": { status: "aborted" } },
    });
    host.hello = { ...host.hello!, features: { capabilities: ["chat.send.requireIdle"] } };
    const owner = chatOutboxOwner(host);
    const detach = owner.subscribe(host);
    const stop = () => handleAbortChat(host, { scope: "session", preserveDraft: true });
    const drain = () =>
      withinTest(resumeStoredChatOutboxes(host, chatOutboxDrainDependencies), signal);
    const gate = holdPayloadWrite(!succeeds);
    const saving = handleSendChat(host);
    const pending: Promise<unknown>[] = [saving];
    onTestFinished(async () => {
      gate.release.resolve();
      detach();
      await Promise.all(pending);
    });
    await enteredBeforeSettling(gate.entered.promise, saving);
    await stop();
    expect(parkedChatQueueRows(host)?.size).toBe(1);
    const pdf = expectDefined([...owner.admissions.waitingRows()][0], "saving PDF");
    host.chatRunId = null;
    host.connected = false;
    expect(await withinTest(handleSendChat(host, "Offline follow-up"), signal)).toBe(true);
    const offline = expectDefined(host.chatQueue[0], "offline follow-up");
    host.connected = true;
    await drain();
    const original = expectDefined(send.mock.calls[0]?.[0], "guarded send");
    expect(original).not.toHaveProperty("retryAbortedAttempt");
    expect(original).toMatchObject({
      sessionKey: route,
      message: "Offline follow-up",
      idempotencyKey: offline.sendRunId,
      requireIdle: true,
      expectedSessionId: "original",
      expectedLeafEntryId: "anchor",
    });
    const held = {
      id: offline.id,
      sendRunId: offline.sendRunId,
      sendState: "held",
      retryAbortedAttempt,
    };
    expect(host.chatQueue[0]).toMatchObject(held);
    resumeChatQueue(host);
    expect(parkedChatQueueRows(host)).toBeUndefined();
    const late = scenario.startsWith("reply active");
    const click = () =>
      retryQueuedChatMessage(
        host,
        offline.id,
        scenario === "automatic" || scenario === "reply without consent"
          ? { source: "automatic", canDispatch: () => true }
          : { source: "user" },
      );
    let retry: Promise<unknown> = late ? Promise.resolve() : click();
    pending.push(retry);
    await vi.dynamicImportSettled();
    await drain();
    expect(send).toHaveBeenCalledOnce();
    if (succeeds) {
      handleChatDraftChange(host, "Keep drafting");
      gate.release.resolve();
      expect(await withinTest(saving, signal)).toBe(true);
      await drain();
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1]?.[0]).toMatchObject({
        sessionKey: route,
        message: "First PDF",
        idempotencyKey: pdf.sendRunId,
        attachments: [{ fileName: "brief.pdf", content: "JVBERi0xLjQK" }],
      });
      expect(host.chatRunId).toBe(pdf.sendRunId);
      expect(host.chatQueue[0]).toMatchObject(held);
      if (late) {
        expect([...owner.admissions.waitingRows()]).toEqual([]);
        const unrelated = scenario === "reply active but replaced before Retry";
        if (unrelated) {
          host.chatRunId = "unrelated";
        }
        retry =
          scenario === "reply active before two clicks" ? Promise.all([click(), click()]) : click();
        pending.push(retry);
        if (unrelated) {
          await withinTest(retry, signal);
        }
        await vi.dynamicImportSettled();
        await drain();
        expect(send).toHaveBeenCalledTimes(2);
        expect(host.chatQueue[0]).toMatchObject(held);
      }
      const replaced =
        scenario === "reply then changed row" ||
        scenario === "reply active before Retry then replacement";
      if (scenario === "reply then Stop" || scenario === "reply active before Retry then Stop") {
        await stop();
        await withinTest(retry, signal);
      } else if (scenario === "reply then detach") {
        detach();
        await withinTest(retry, signal);
      } else if (scenario === "reply then disconnect") {
        host.connected = false;
        host.connectionEpoch += 1;
        host.connected = true;
      } else if (scenario === "reply active before Retry then session change") {
        host.currentSessionId = "different";
      } else if (replaced) {
        expect(
          updateQueuedMessage(host, offline.id, (row) => ({ ...row, text: "Replacement" })),
        ).toBeTruthy();
      } else if (scenario === "reply then changed route") {
        host.sessionKey = route.toLowerCase();
      }
      host.chatRunId = null;
      const idle = () =>
        resumeStoredChatOutboxes(host, chatOutboxDrainDependencies, {
          type: "event",
          event: "sessions.changed",
          payload: { sessionKey: route, hasActiveRun: false },
        });
      await withinTest(Promise.all([idle(), idle(), retry]), signal);
      host.sessionKey = route;
      await idle();
      expect(owner.admissions.hasRequests).toBe(false);
      if (
        scenario === "reply then idle" ||
        scenario === "reply then opaque idle" ||
        scenario === "reply active before Retry" ||
        scenario === "reply active before two clicks"
      ) {
        expect(send.mock.calls.slice(2)).toEqual([
          [{ ...requireRecord(original, "original"), retryAbortedAttempt }],
        ]);
        expect(listStoredChatOutboxes(host)).toEqual([]);
      } else {
        expect(send).toHaveBeenCalledTimes(2);
        expect(listStoredChatOutboxes(host)[0]?.queue[0]).toMatchObject({
          ...held,
          text: replaced ? "Replacement" : "Offline follow-up",
        });
      }
      expect(host.chatMessage).toBe("Keep drafting");
      return;
    }
    if (scenario === "Stop") {
      await stop();
      await withinTest(retry, signal);
    } else if (scenario === "changed route") {
      host.sessionKey = route.toLowerCase();
    } else if (scenario === "changed row") {
      expect(
        updateQueuedMessage(host, offline.id, (row) => ({ ...row, text: "Replacement" })),
      ).toBeTruthy();
    }
    gate.release.resolve();
    expect(await withinTest(saving, signal)).toBe(false);
    await withinTest(retry, signal);
    host.sessionKey = route;
    await drain();
    if (scenario === "retry" || scenario === "opaque route") {
      expect(send.mock.calls).toEqual([
        [original],
        [{ ...requireRecord(original, "original"), retryAbortedAttempt }],
      ]);
      expect(listStoredChatOutboxes(host)).toEqual([]);
    } else {
      expect(send).toHaveBeenCalledOnce();
      expect(listStoredChatOutboxes(host)[0]?.queue[0]).toMatchObject({
        ...held,
        text: scenario === "changed row" ? "Replacement" : "Offline follow-up",
      });
    }
    expect(host.chatMessage).toBe("First PDF");
  },
);

it.for(["Steer", "Resume only", "unverified Steer", "earlier Steer"] as const)(
  "prioritizes only a verified explicit Steer over a resumed PDF: %s",
  async (action, { signal }) => {
    const { host, attachments, dataUrls, wire, send } = stopFileFixture("First PDF");
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    const stop = () => handleAbortChat(host, { scope: "session", preserveDraft: true });
    const stored = () => listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
    const drain = () => resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    const gate = holdPayloadWrite();
    host.chatAttachments = [attachments[1]!];
    const earlierSteer = action === "earlier Steer";
    const first = earlierSteer ? submitComposerSteer(host) : handleSendChat(host);
    onTestFinished(async () => {
      gate.release.resolve();
      await first;
    });
    await enteredBeforeSettling(gate.entered.promise, first);
    await stop();
    const pdf = expectDefined([...owner.admissions.waitingRows()][0], "saving PDF");
    expect(parkedChatQueueRows(host)?.has(pdf.id)).toBe(true);
    host.chatAttachments = [];
    handleChatDraftChange(host, "Use the shorter version");
    expect(await withinTest(handleSendChat(host), signal)).toBe(true);
    const text = expectDefined(stored()[0], "saved text");
    await stop();
    expect([...(parkedChatQueueRows(host) ?? [])]).toEqual([pdf.id, text.id]);
    host.chatRunId = null;
    const started = (params: unknown) => ({
      runId: requireRecord(params, "correction").idempotencyKey,
      status: "started",
      messageSeq: 1,
    });
    if (earlierSteer) {
      send.mockImplementation(started);
    } else {
      send.mockImplementationOnce(started);
    }
    expect(await withinTest(handleSendChat(host, "Fresh correction"), signal)).toBe(true);
    expect(wire()).toMatchObject([{ message: "Fresh correction" }]);
    expect(host.chatRunId).toBe(wire()[0]?.idempotencyKey);
    handleChatDraftChange(host, "Keep drafting");
    resumeChatQueue(host);
    await drain();
    expect(parkedChatQueueRows(host)).toBeUndefined();
    expect(wire()).toHaveLength(1);
    expect(host.chatRunId).toBe(wire()[0]?.idempotencyKey);
    if (earlierSteer) {
      expect(pdf.queueMode).toBe("steer");
      expect(text.queueMode).toBeUndefined();
      await clickQueuedSteer(host, text.id, signal);
      await drain();
      expect(wire().slice(1)).toEqual([]);
      expect(stored()[0]?.queueMode).toBe("steer");
    } else if (action !== "Resume only") {
      const recover =
        action === "unverified Steer" ? interruptQueueReadback(host, text.text) : undefined;
      await withinTest(steerQueuedChatMessage(host, text.id), signal);
      recover?.();
      await drain();
      if (recover) {
        expect(stored()[0]?.queueMode).toBe("steer");
        await retryQueuedChatMessage(host, text.id, {
          source: "automatic",
          canDispatch: () => true,
        });
      }
    }
    const steered = action === "Steer";
    const selected = { message: "Use the shorter version", idempotencyKey: text.sendRunId };
    if (steered) {
      expect(wire().slice(1)).toMatchObject([{ ...selected, queueMode: "steer" }]);
      expect(wire()[1]?.attachments).toBeUndefined();
      expect(stored()).toEqual([]);
    } else {
      expect(wire()).toHaveLength(1);
      expect(stored()).toMatchObject([{ id: text.id, sendRunId: text.sendRunId, sendAttempts: 0 }]);
    }
    expect(host.chatMessage).toBe("Keep drafting");
    if (!earlierSteer) {
      host.chatRunId = null;
    }
    gate.release.resolve();
    expect(await withinTest(first, signal)).toBe(true);
    if (earlierSteer) {
      expect(
        wire()
          .slice(1)
          .map(({ queueMode }) => queueMode),
      ).toEqual(["steer", "steer"]);
      expect(wire()[2]?.attachments).toBeUndefined();
      expect(host.chatRunId).toBe(wire()[0]?.idempotencyKey);
    }
    await drain();
    const file = {
      message: "First PDF",
      idempotencyKey: pdf.sendRunId,
      attachments: [{ fileName: "brief.pdf", content: dataUrls[1]!.split(",")[1] }],
    };
    expect(wire().slice(1)).toMatchObject(steered ? [selected, file] : [file, selected]);
    expect(new Set(wire().map(({ idempotencyKey }) => idempotencyKey)).size).toBe(3);
    expect(stored()).toEqual([]);
    expect(owner.allItems(host)).toEqual([]);
    expect(host.chatMessage).toBe("Keep drafting");
  },
);

it.for(["durable text", "file finishes first", "failed first file", "clear after Resume"] as const)(
  "preserves submission order across separate Stops: %s",
  async (scenario, { signal }) => {
    const { host, attachments, dataUrls, wire } = stopFileFixture("First file");
    const owner = chatOutboxOwner(host);
    const detach = owner.subscribe(host);
    onTestFinished(detach);
    const failed = scenario === "failed first file";
    const clear = scenario === "clear after Resume";
    const firstWrite = holdPayloadWrite(failed);
    const secondWrite = scenario === "file finishes first" ? holdPayloadWrite() : undefined;
    const stop = () => handleAbortChat(host, { scope: "session", preserveDraft: true });
    const messages = () => wire().map(({ message }) => message);
    host.chatAttachments = [attachments[0]!];
    const first = handleSendChat(host);
    const pending = [first];
    onTestFinished(async () => {
      firstWrite.release.resolve();
      secondWrite?.release.resolve();
      await Promise.all(pending);
    });
    await enteredBeforeSettling(firstWrite.entered.promise, first);
    await stop();
    expect(parkedChatQueueRows(host)?.size).toBe(1);

    host.chatAttachments = secondWrite ? [attachments[1]!] : [];
    handleChatDraftChange(host, "Second input");
    const second = handleSendChat(host);
    pending.push(second);
    if (secondWrite) {
      await enteredBeforeSettling(secondWrite.entered.promise, second);
    } else {
      expect(await withinTest(second, signal)).toBe(true);
      expect(
        listStoredChatOutboxes(host).flatMap(({ queue }) => queue.map((row) => row.text)),
      ).toEqual(["Second input"]);
    }
    await stop();
    expect(parkedChatQueueRows(host)?.size).toBe(2);
    host.chatRunId = null;
    resumeChatQueue(host);
    expect(parkedChatQueueRows(host)).toBeUndefined();
    secondWrite?.release.resolve();
    expect(await withinTest(second, signal)).toBe(true);
    await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    expect(messages()).toEqual([]);

    detach();
    const pane = makeChatHost({
      client: createTestGatewayClient(host.request),
      sessions: host.sessions,
      hello: host.hello,
    });
    onTestFinished(chatOutboxOwner(pane).subscribe(pane));
    await resumeStoredChatOutboxes(pane, chatOutboxDrainDependencies);
    const rows = listStoredChatOutboxes(pane).flatMap(({ queue }) => queue);
    expect(rows.map(({ text, sendAttempts }) => [text, sendAttempts])).toEqual([
      ["Second input", 0],
    ]);
    const follower = rows[0]!;
    if (secondWrite) {
      await expectPayload(pane, follower, [dataUrls[1]!]);
    }
    expect(messages()).toEqual([]);
    if (clear) {
      await handleAbortChat(pane, { scope: "session", preserveDraft: true });
      expect(await withinTest(handleSendChat(pane, "Fresh correction"), signal)).toBe(true);
      expect(messages()).toEqual(["Fresh correction"]);
      expect(displayedPausedIds(pane)).toEqual([follower.id]);
      clearChatQueue(pane, [follower.id]);
      expect(parkedChatQueueRows(pane)?.size).toBe(1);
    }
    const secondSent = createDeferred();
    onTestFinished(
      subscribeStoredChatOutboxChanges(() => {
        if (messages().includes("Second input")) {
          secondSent.resolve();
        }
      }),
    );
    firstWrite.release.resolve();
    expect(await withinTest(first, signal)).toBe(!failed);
    if (clear) {
      const remaining = listStoredChatOutboxes(pane).flatMap(({ queue }) => queue);
      expect(remaining.map(({ text }) => text)).toEqual(["First file"]);
      await expectPayload(pane, remaining[0], [dataUrls[0]!]);
      expect(displayedPausedIds(pane)).toEqual([remaining[0]!.id]);
      clearChatQueue(pane, [remaining[0]!.id]);
    }
    if (!clear) {
      await withinTest(secondSent.promise, signal);
    }
    await resumeStoredChatOutboxes(pane, chatOutboxDrainDependencies);
    expect(messages()).toEqual(
      clear ? ["Fresh correction"] : failed ? ["Second input"] : ["First file", "Second input"],
    );
    expect(new Set(wire().map(({ idempotencyKey }) => idempotencyKey)).size).toBe(wire().length);
    if (!failed && !clear) {
      expect(wire()[0]?.attachments).toMatchObject([{ content: dataUrls[0]!.split(",")[1] }]);
    }
    if (!clear) {
      const sent = wire().at(-1)!;
      expect(sent.idempotencyKey).toBe(follower.sendRunId);
      if (secondWrite) {
        expect(sent.attachments).toMatchObject([{ content: dataUrls[1]!.split(",")[1] }]);
      } else {
        expect(sent.attachments).toBeUndefined();
      }
    }
    expect(parkedChatQueueRows(pane)).toBeUndefined();
    expect(listStoredChatOutboxes(pane)).toEqual([]);
    if (failed) {
      const remaining = owner.allItems(pane);
      expect(remaining.map(({ text, sendState }) => [text, sendState])).toEqual([
        ["First file", "failed"],
      ]);
      expect(removeQueuedMessage(pane, remaining[0]!.id, { discard: true })).toBe("removed");
    }
    expect(owner.allItems(pane)).toEqual([]);
  },
);

it.for(["Discard", "Edit", "unverified Edit", "missing Edit", "revised Edit"] as const)(
  "releases only the failed file allocation on %s after its metadata write is refused",
  async (action, { signal }) => {
    const { host, attachments, dataUrls, wire } = stopFileFixture("First file", false);
    let waiting = true;
    host.hasPendingInitialTurn = () => waiting;
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    const firstWrite = holdPayloadWrite();
    host.chatAttachments = [attachments[0]!];
    const pending = [handleSendChat(host)];
    onTestFinished(async () => {
      firstWrite.release.resolve();
      await Promise.all(pending);
    });
    await enteredBeforeSettling(firstWrite.entered.promise, pending[0]!);

    const cleared = createDeferred();
    host.composerDraftChanged = () => {
      if (!host.chatMessage && !host.chatAttachments.length) {
        cleared.resolve();
      }
    };
    host.chatAttachments = [attachments[1]!];
    handleChatDraftChange(host, "Second file");
    pending.push(handleSendChat(host));
    await withinTest(cleared.promise, signal);
    const database = await openControlUiDatabase();
    const keys = () =>
      requestResult(
        database
          .transaction(outboxPayloadStore.OUTBOX_PAYLOAD_STORE)
          .objectStore(outboxPayloadStore.OUTBOX_PAYLOAD_STORE)
          .getAllKeys(),
      );
    const original = await keys();
    expect(original).toHaveLength(1);
    expect(listStoredChatOutboxes(host)).toEqual([]);
    expect(wire()).toEqual([]);
    const newer = createStagedAttachment("newer-file");
    host.chatAttachments = [newer];
    handleChatDraftChange(host, "Newer draft");
    const target = storageTargetForComposer(host);
    const write = sessionStorage.setItem.bind(sessionStorage);
    const fault = vi.spyOn(sessionStorage, "setItem").mockImplementation((key, value) => {
      if (key === target.key && value.includes('"text":"Second file"')) {
        throw new DOMException("Metadata unavailable", "QuotaExceededError");
      }
      write(key, value);
    });
    firstWrite.release.resolve();
    expect(await withinTest(Promise.all(pending), signal)).toEqual([true, false]);
    fault.mockRestore();

    const failed = expectDefined(
      host.chatQueue.find((row) => row.sendState === "failed"),
      "row",
    );
    expect(failed.text).toBe("Second file");
    expect(owner.failedDraft(failed.id)?.attachments.map(getChatAttachmentDataUrl)).toEqual([
      dataUrls[1],
    ]);
    const stored = () => listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
    expect(stored().map(({ text }) => text)).toEqual(["First file"]);
    const removals = vi.spyOn(outboxPayloadStore, "removeOutboxPayloads");
    if (action === "Discard") {
      expect(removeQueuedMessage(host, failed.id, { discard: true })).toBe("removed");
    } else {
      expect(beginQueuedMessageEdit(host, failed.id)).toBe("started");
      expect(updateQueuedMessageEdit(host, "Corrected file")).toBe(true);
      const edit = expectDefined(activeQueuedMessageEdit(host), "failed input editor");
      const submit = () => {
        const current = expectDefined(activeQueuedMessageEdit(host), "active correction");
        return handleSendChat(host, current.draftText, {
          attachmentsOverride: [...current.attachments],
          resumeQueuedMessageEditId: current.id,
        });
      };
      if (action === "Edit") {
        expect(await submit()).toBe(true);
      } else {
        const missing = action === "missing Edit";
        const recover = interruptQueueReadback(host, "Corrected file", missing);
        expect(await submit()).toBe(false);
        expect(activeQueuedMessageEdit(host)).toBe(edit);
        expect(edit.draftText).toBe("Corrected file");
        expect(host.chatQueue.some((row) => row.text === "Corrected file")).toBe(false);
        expect(owner.failedDraft(failed.id)?.draftText).toBe("Second file");
        const writes = vi.mocked(outboxPayloadStore.writeOutboxPayload).mock.calls.length;
        expect(await submit()).toBe(false);
        expect(outboxPayloadStore.writeOutboxPayload).toHaveBeenCalledTimes(writes);
        expect(removals).not.toHaveBeenCalled();
        if (action === "revised Edit") {
          expect(updateQueuedMessageEdit(host, "Revised file")).toBe(true);
        }
        recover();
        const replacement = stored().find((item) => item.text === "Corrected file");
        expect(Boolean(replacement)).toBe(!missing);
        owner.syncHost(host);
        owner.syncHost(host);
        if (missing) {
          expect(activeQueuedMessageEdit(host)).toBe(edit);
          expect(owner.failedDraft(failed.id)?.attachments.map(getChatAttachmentDataUrl)).toEqual([
            dataUrls[1],
          ]);
          expect(await submit()).toBe(true);
        } else if (action === "revised Edit") {
          expect(activeQueuedMessageEdit(host)).toMatchObject({
            id: replacement?.id,
            draftText: "Revised file",
          });
          expect(await submit()).toBe(true);
        } else {
          expect(stored()[1]?.sendRunId).toBe(replacement?.sendRunId);
          expect(outboxPayloadStore.writeOutboxPayload).toHaveBeenCalledTimes(writes);
        }
      }
      expect(activeQueuedMessageEdit(host)).toBeNull();
    }
    expect(owner.hasVolatile(host, failed.id)).toBe(false);
    expect(owner.failedDraft(failed.id)).toBeUndefined();
    const rows = stored();
    const correction = action === "revised Edit" ? "Revised file" : "Corrected file";
    const messages = action === "Discard" ? ["First file"] : ["First file", correction];
    expect(rows.map(({ text }) => text)).toEqual(messages);
    const refs = rows.map((row) => expectDefined(row.attachmentPayload, "retained file").key);
    expect(refs).not.toContain(original[0]);
    const settleRetirement = () => Promise.all(removals.mock.results.map(({ value }) => value));
    await settleRetirement();
    expect(new Set(await keys())).toEqual(new Set(refs));
    expect(wire()).toEqual([]);

    waiting = false;
    await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    expect(wire().map(({ message, idempotencyKey }) => [message, idempotencyKey])).toEqual(
      rows.map(({ text, sendRunId }) => [text, sendRunId]),
    );
    for (const [i, sent] of wire().entries()) {
      expect(sent.attachments).toMatchObject([
        {
          fileName: attachments[i]!.fileName,
          mimeType: attachments[i]!.mimeType,
          content: dataUrls[i]!.split(",")[1],
        },
      ]);
    }
    expect(stored()).toEqual([]);
    await settleRetirement();
    expect(await keys()).toEqual([]);
    expect(host.chatMessage).toBe("Newer draft");
    expect(host.chatAttachments).toEqual([newer]);
    expect(getChatAttachmentDataUrl(newer)).toBe(dataUrls[1]);
  },
);

it.for([
  ["Resume", "before"],
  ["Resume", "after"],
  ["Clear", "before"],
  ["Clear", "after"],
] as const)(
  "parks both file submissions on Stop: %s %s storage settles",
  async ([action, when], { signal }) => {
    const { host, attachments, dataUrls, wire } = stopFileFixture("First file");
    const firstWrite = holdPayloadWrite();
    const secondWrite = holdPayloadWrite();
    const click = () => handleSendChat(host, undefined, undefined, new MouseEvent("click"));
    host.chatAttachments = [attachments[0]!];
    const submissions = [click()];
    onTestFinished(async () => {
      firstWrite.release.resolve();
      secondWrite.release.resolve();
      await Promise.all(submissions);
    });
    await enteredBeforeSettling(firstWrite.entered.promise, submissions[0]!);
    host.chatAttachments = [attachments[1]!];
    handleChatDraftChange(host, "Second file");
    submissions.push(click());
    await enteredBeforeSettling(secondWrite.entered.promise, submissions[1]!);
    const draftFile = createStagedAttachment("draft-c");
    host.chatAttachments = [attachments[1]!, draftFile];
    handleChatDraftChange(host, "Newer draft");
    await handleAbortChat(host, { scope: "session", preserveDraft: true });
    const parkedIds = [...(parkedChatQueueRows(host) ?? [])];
    expect(parkedIds).toHaveLength(2);
    expect(listStoredChatOutboxes(host)).toEqual([]);
    expect(wire()).toEqual([]);
    host.chatRunId = null;
    const early = when === "before";
    const earlyResume = early && action === "Resume";
    expect(displayedPausedIds(host)).toEqual([]);
    if (earlyResume) {
      resumeChatQueue(host);
      expect(parkedChatQueueRows(host)).toBeUndefined();
      expect(wire()).toEqual([]);
    }
    if (!early || action === "Resume") {
      const fresh = handleSendChat(host, "Fresh input");
      submissions.push(fresh);
      if (!early) {
        expect(await withinTest(fresh, signal)).toBe(true);
        expect(wire().map(({ message }) => message)).toEqual(["Fresh input"]);
        expect([...(parkedChatQueueRows(host) ?? [])]).toEqual(parkedIds);
      }
    }
    secondWrite.release.resolve();
    await secondWrite.finished.promise;
    expect(wire().map(({ message }) => message)).toEqual(early ? [] : ["Fresh input"]);
    expect(listStoredChatOutboxes(host)).toEqual([]);
    firstWrite.release.resolve();
    expect(await Promise.all(submissions)).toEqual(
      early && action === "Clear" ? [true, true] : [true, true, true],
    );
    if (!earlyResume) {
      await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
      expect(wire().map(({ message }) => message)).toEqual(early ? [] : ["Fresh input"]);
      const rows = listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
      expect(rows.map(({ id }) => id)).toEqual(parkedIds);
      expect(rows.map(({ text, sendAttempts }) => [text, sendAttempts])).toEqual([
        ["First file", 0],
        ["Second file", 0],
      ]);
      for (const [i, row] of rows.entries()) {
        await expectPayload(host, row, [dataUrls[i]!]);
      }
      expect(displayedPausedIds(host)).toEqual(parkedIds);
      if (action === "Clear") {
        clearChatQueue(host, displayedPausedIds(host));
      } else {
        resumeChatQueue(host);
      }
    }
    await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    const messages = wire().map(({ message }) => message);
    if (action === "Resume") {
      expect(messages).toEqual(
        early
          ? ["First file", "Second file", "Fresh input"]
          : ["Fresh input", "First file", "Second file"],
      );
      expect(new Set(wire().map(({ idempotencyKey }) => idempotencyKey)).size).toBe(3);
      const fileSends = early ? wire() : wire().slice(1);
      for (const [i, { fileName, mimeType }] of attachments.entries()) {
        expect(fileSends[i]?.attachments).toMatchObject([
          { fileName, mimeType, content: dataUrls[i]!.split(",")[1] },
        ]);
      }
    } else {
      expect(messages).toEqual(early ? [] : ["Fresh input"]);
    }
    expect(host.chatMessage).toBe("Newer draft");
    expect(host.chatAttachments).toEqual([draftFile]);
    expect(parkedChatQueueRows(host)).toBeUndefined();
    expect(listStoredChatOutboxes(host)).toEqual([]);
    expect(chatOutboxOwner(host).allItems(host)).toEqual([]);
  },
);

it.each(["Resume", "Clear", "Resume after switching chats"] as const)(
  "parks a lone active-turn file on Stop until %s without replacing the newer draft",
  async (action) => {
    const { host, attachments, dataUrls, wire } = stopFileFixture("Only file");
    host.chatAttachments = [attachments[0]!];
    const gate = holdPayloadWrite();
    const sending = handleSendChat(host);
    onTestFinished(async () => {
      gate.release.resolve();
      await sending;
    });
    await enteredBeforeSettling(gate.entered.promise, sending);
    const next = createStagedAttachment("draft-c");
    host.chatAttachments = [attachments[0]!, next];
    handleChatDraftChange(host, "Draft C");
    await handleAbortChat(host, { scope: "session", preserveDraft: true });
    const parked = [...(parkedChatQueueRows(host) ?? [])];
    expect(parked).toHaveLength(1);
    host.chatRunId = null;
    const original = host.sessionKey;
    if (action === "Resume after switching chats") {
      host.sessionKey = "agent:main:elsewhere";
      host.chatAttachments = [next];
    } else if (action === "Clear") {
      expect(displayedPausedIds(host)).toEqual([]);
    }
    gate.release.resolve();
    expect(await sending).toBe(true);
    if (action === "Resume after switching chats") {
      expect(host.chatQueue).toEqual([]);
      expect(host.chatMessage).toBe("Draft C");
      expect(host.chatAttachments).toEqual([next]);
      host.sessionKey = original;
      chatOutboxOwner(host).syncHost(host);
    }
    const drain = () => resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    await drain();
    expect(wire()).toEqual([]);
    const rows = listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
    expect(rows.map(({ id }) => id)).toEqual(parked);
    await expectPayload(host, rows[0], [dataUrls[0]!]);
    if (action === "Clear") {
      expect(displayedPausedIds(host)).toEqual(parked);
      clearChatQueue(host, displayedPausedIds(host));
    } else {
      resumeChatQueue(host);
      await drain();
      expect(wire()).toMatchObject([
        {
          message: "Only file",
          sessionKey: original,
          idempotencyKey: rows[0]!.sendRunId,
          attachments: [{ content: dataUrls[0]!.split(",")[1] }],
        },
      ]);
    }
    expect(host.chatMessage).toBe("Draft C");
    expect(host.chatAttachments).toEqual([next]);
    expect(getChatAttachmentDataUrl(next)).toBe("data:application/pdf;base64,JVBERi0xLjQK");
    expect(parkedChatQueueRows(host)).toBeUndefined();
    expect(listStoredChatOutboxes(host)).toEqual([]);
    expect(chatOutboxOwner(host).allItems(host)).toEqual([]);
  },
);

async function stopWithTextBehindFile(
  activeRun: boolean,
  followUpMode: "queue" | "steer" = "queue",
) {
  const { host, dataUrls, wire } = stopFileFixture("File first", activeRun, followUpMode);
  const click = () => handleSendChat(host, undefined, undefined, new MouseEvent("click"));
  const gate = holdPayloadWrite();
  const first = click();
  const pending = [first];
  onTestFinished(async () => {
    gate.release.resolve();
    await Promise.all(pending);
  });
  await enteredBeforeSettling(gate.entered.promise, first);
  host.chatAttachments = [];
  handleChatDraftChange(host, "Text second");
  const second = click();
  pending.push(second);
  expect(host.chatMessage).toBe("");
  const draftFile = createStagedAttachment("unsent-file");
  host.chatAttachments = [draftFile];
  handleChatDraftChange(host, "Keep drafting");
  await handleAbortChat(host, { scope: "session", preserveDraft: true });
  host.chatRunId = null;
  return { host, dataUrls, gate, first, second, draftFile, wire };
}

it.each([
  ["Resume", "before", "queue"],
  ["Resume", "after", "queue"],
  ["Clear", "before", "queue"],
  ["Clear", "after", "queue"],
  ["Clear", "before", "steer"],
] as const)(
  "parks mixed follow-ups on Stop: %s %s storage settles (%s)",
  async (action, when, mode) => {
    const { host, dataUrls, gate, first, second, draftFile, wire } = await stopWithTextBehindFile(
      true,
      mode,
    );
    const parked = [...(parkedChatQueueRows(host) ?? [])];
    expect(parked).toHaveLength(2);
    expect(wire()).toEqual([]);
    const earlyResume = when === "before" && action === "Resume";
    expect(displayedPausedIds(host)).toEqual([]);
    if (earlyResume) {
      resumeChatQueue(host);
      expect(wire()).toEqual([]);
    }
    const fresh = when === "after" ? handleSendChat(host, "After Stop") : undefined;
    gate.release.resolve();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    await fresh;
    const drain = () => resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    if (!earlyResume) {
      await drain();
      expect(wire().map(({ message }) => message)).toEqual(fresh ? ["After Stop"] : []);
      const rows = listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
      expect(rows.map(({ id }) => id)).toEqual(parked);
      expect(rows.map(({ text, sendAttempts }) => [text, sendAttempts])).toEqual([
        ["File first", 0],
        ["Text second", 0],
      ]);
      await expectPayload(host, rows[0], dataUrls);
      expect(displayedPausedIds(host)).toEqual(parked);
      if (action === "Clear") {
        clearChatQueue(host, displayedPausedIds(host));
      } else {
        resumeChatQueue(host);
      }
    }
    await drain();
    const sent = wire().slice(when === "after" ? 1 : 0);
    if (action === "Resume") {
      expect(sent.map(({ message }) => message)).toEqual(["File first", "Text second"]);
      expect(new Set(sent.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(2);
      expect(sent[0]?.attachments).toMatchObject(
        dataUrls.map((url) => ({ content: url.split(",")[1] })),
      );
      expect(sent[1]?.attachments).toBeUndefined();
    } else {
      expect(sent).toEqual([]);
    }
    expect(parkedChatQueueRows(host)).toBeUndefined();
    expect(chatOutboxOwner(host).allItems(host)).toEqual([]);
    expect(host.chatMessage).toBe("Keep drafting");
    expect(host.chatAttachments).toEqual([draftFile]);
  },
);

it.for(["Resume", "early Clear", "late Clear"] as const)(
  "settles stopped text independently of its interrupted initial file: %s",
  async (action, { signal }) => {
    const { host, dataUrls, gate, first, second, draftFile, wire } =
      await stopWithTextBehindFile(false);
    expect(await withinTest(second, signal)).toBe(true);
    expect(wire()).toEqual([]);
    const drain = () => resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    if (action === "Resume") {
      resumeChatQueue(host);
      await drain();
      expect(wire().map(({ message }) => message)).toEqual(["Text second"]);
    } else if (action === "early Clear") {
      expect(displayedPausedIds(host)).toHaveLength(1);
      clearChatQueue(host, displayedPausedIds(host));
    }
    gate.release.resolve();
    expect(await first).toBe(false);
    await drain();
    const owner = chatOutboxOwner(host);
    const file = expectDefined(
      host.chatQueue.find(({ text }) => text === "File first"),
      "interrupted file",
    );
    expect(file.sendState).toBe("failed");
    if (action === "late Clear") {
      expect(displayedPausedIds(host)).toHaveLength(1);
      clearChatQueue(host, displayedPausedIds(host));
    }
    const draft = owner.failedDraft(file.id);
    expect(draft?.draftText).toBe("File first");
    expect(draft?.attachments.map(getChatAttachmentDataUrl)).toEqual(dataUrls);
    if (action === "Resume") {
      expect(wire().map(({ message }) => message)).toEqual(["Text second"]);
      await retryQueuedChatMessage(host, file.id, { source: "user" });
      expect(wire()[1]?.attachments).toMatchObject(
        dataUrls.map((url) => ({ content: url.split(",")[1] })),
      );
    } else {
      expect(host.chatQueue.map(({ id }) => id)).toEqual([file.id]);
      expect(parkedChatQueueRows(host)).toBeUndefined();
      expect(wire()).toEqual([]);
      expect(removeQueuedMessage(host, file.id, { discard: true })).toBe("removed");
    }
    await drain();
    expect(owner.allItems(host)).toEqual([]);
    expect(listStoredChatOutboxes(host)).toEqual([]);
    expect(parkedChatQueueRows(host)).toBeUndefined();
    expect(wire().map(({ message }) => message)).toEqual(
      action === "Resume" ? ["Text second", "File first"] : [],
    );
    expect(host.chatMessage).toBe("Keep drafting");
    expect(host.chatAttachments).toEqual([draftFile]);
  },
);

it("leaves a stopped lone file in the composer without reviving it after a draft edit", async () => {
  const { host, attachments } = admissionFixture("Initial file", {
    connected: true,
    requestHandlers: { "sessions.abort": { status: "aborted" } },
  });
  let stopping: Promise<void> | undefined;
  await duringAdmission(host, false, () => {
    stopping = handleAbortChat(host, { scope: "session", preserveDraft: true });
    expect(parkedChatQueueRows(host)).toBeUndefined();
    expect(host.chatMessage).toBe("Initial file");
    expect(host.chatAttachments).toEqual(attachments);
    host.chatAttachments = [];
    handleChatDraftChange(host, "Replacement draft");
  });
  await stopping;
  expect(host.chatMessage).toBe("Replacement draft");
  expect(host.chatAttachments).toEqual([]);
  expect(chatOutboxOwner(host).allItems(host)).toEqual([]);
  expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toEqual([]);
});

it("accepts retyped identical text clicks and keeps an identical unsent draft", async () => {
  const { host } = admissionFixture("With files");
  const gate = holdPayloadWrite();
  const click = () => handleSendChat(host, undefined, undefined, new MouseEvent("click"));
  const first = click();
  const submissions = [first];
  try {
    await enteredBeforeSettling(gate.entered.promise, first);
    host.chatAttachments = [];
    for (let i = 0; i < 2; i++) {
      handleChatDraftChange(host, "Again");
      submissions.push(click());
      expect(host.chatMessage).toBe("");
    }
    handleChatDraftChange(host, "Again");
  } finally {
    gate.release.resolve();
    await Promise.all(submissions);
  }
  const queued = listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
  expect(queued.map(({ text }) => text)).toEqual(["With files", "Again", "Again"]);
  expect(new Set(queued.map(({ id }) => id)).size).toBe(3);
  expect(host.chatMessage).toBe("Again");
});

it.each([
  ["hold", ""],
  ["hold", "Newer draft"],
  ["storage failure", ""],
  ["storage failure", "Newer draft"],
] as const)("recovers waiting text after %s without replacing %j", async (failure, nextDraft) => {
  const { host } = admissionFixture("With files");
  let second: ReturnType<typeof handleSendChat> | undefined;
  await duringAdmission(host, true, () => {
    host.chatAttachments = [];
    host.chatMessage = "Without files";
    second = handleSendChat(host);
    expect(host.chatMessage).toBe("");
    host.chatMessage += nextDraft;
    if (failure === "hold") {
      host.isRouteSessionPending = () => true;
    } else {
      vi.spyOn(chatOutboxOwner(host), "admit").mockReturnValueOnce("storage-failed");
    }
  });
  expect(await second).toBe(false);
  expect(host.chatMessage).toBe(nextDraft || "Without files");
  expect(host.chatLocalInputHistoryBySession[host.sessionKey]?.[0]?.text).toBe("Without files");
  expect(listStoredChatOutboxes(host)).toEqual([]);
  expect(host.request).not.toHaveBeenCalled();
});

it.each(["missing", "committed", "recovery copy"] as const)(
  "keeps the durable PDF through an unverified same-tab edit: %s",
  async (outcome) => {
    const { host, attachments, dataUrls, wire } = stopFileFixture("Original PDF");
    let waiting = true;
    host.hasPendingInitialTurn = () => waiting;
    host.chatAttachments = [attachments[1]!];
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    expect(await handleSendChat(host)).toBe(true);
    const stored = () => listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
    const original = expectDefined(stored()[0], "durable PDF");
    const source = expectDefined(original.attachmentPayload, "source payload");
    const shared = outcome === "recovery copy";
    if (shared) {
      const target = storageTargetForComposer(host);
      const store = readStoredOutboxStore(sessionStorage, target);
      const sourceScopeKey = Object.keys(store.sessions)[0]!;
      store.recovery.retained = {
        sourceVersion: 4,
        sourceScopeKey,
        session: store.sessions[sourceScopeKey]!,
      };
      sessionStorage.setItem(target.key, JSON.stringify(store));
    }
    handleChatDraftChange(host, "Newer draft");
    expect(beginQueuedMessageEdit(host, original.id)).toBe("started");
    const correction = "Corrected PDF";
    expect(updateQueuedMessageEdit(host, correction)).toBe(true);
    const edit = expectDefined(activeQueuedMessageEdit(host), "PDF editor");
    const submit = () =>
      handleSendChat(host, edit.draftText, {
        attachmentsOverride: [...edit.attachments],
        resumeQueuedMessageEditId: edit.id,
      });
    const cleanup = vi.spyOn(outboxPayloadStore, "removeOutboxPayloads");
    const settleCleanup = () => Promise.all(cleanup.mock.results.map(({ value }) => value));
    const missing = outcome === "missing";
    const recover = interruptQueueReadback(host, correction, missing);
    expect(await submit()).toBe(false);
    expect(activeQueuedMessageEdit(host)).toBe(edit);
    expect(await submit()).toBe(false);
    expect(wire()).toEqual([]);
    await settleCleanup();
    await expectPayload(host, original, [dataUrls[1]!]);
    recover();
    const beforeRetry = expectDefined(stored()[0], "saved input");
    expect(beforeRetry.text).toBe(missing ? original.text : correction);
    if (missing) {
      expect(beforeRetry.attachmentPayload).toEqual(source);
    }
    await expectPayload(host, beforeRetry, [dataUrls[1]!]);
    expect(await submit()).toBe(missing);
    expect(activeQueuedMessageEdit(host)).toBeNull();
    expect(stored()).toMatchObject([{ text: correction }]);
    const saved = expectDefined(stored()[0], "saved correction");
    expect(expectDefined(saved.attachmentPayload, "replacement payload").key).not.toBe(source.key);
    if (!missing) {
      expect(saved.sendRunId).toBe(beforeRetry.sendRunId);
    }
    await settleCleanup();
    if (shared) {
      await expectPayload(host, original, [dataUrls[1]!]);
    } else {
      expect(await prepareOutboxPayload(host, original)).toEqual({
        status: "failed",
        reason: "missing",
      });
    }
    await expectPayload(host, saved, [dataUrls[1]!]);
    waiting = false;
    host.chatRunId = null;
    await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    expect(wire()).toMatchObject([
      {
        message: correction,
        idempotencyKey: saved.sendRunId,
        attachments: [{ fileName: "brief.pdf", content: "JVBERi0xLjQK" }],
      },
    ]);
    expect(host.chatMessage).toBe("Newer draft");
    expect(stored()).toEqual([]);
  },
);

async function failedTextEdit(missing = false) {
  const { host, wire } = stopFileFixture("Missing upload", false);
  let followUp: ReturnType<typeof handleSendChat> | undefined;
  const owner = chatOutboxOwner(host);
  const detach = owner.subscribe(host);
  onTestFinished(detach);
  const target = storageTargetForComposer(host).key;
  const write = sessionStorage.setItem.bind(sessionStorage);
  const fail = vi.spyOn(sessionStorage, "setItem").mockImplementation((key, value) => {
    if (key === target && value.includes('"text":"Original text"')) {
      throw new DOMException("Metadata unavailable", "QuotaExceededError");
    }
    write(key, value);
  });
  await duringAdmission(host, true, () => {
    host.chatAttachments = [];
    handleChatDraftChange(host, "Original text");
    followUp = handleSendChat(host);
    handleChatDraftChange(host, "Newer draft");
  });
  expect(await followUp).toBe(false);
  fail.mockRestore();
  const failed = expectDefined(
    host.chatQueue.find((row) => row.text === "Original text"),
    "row",
  );
  expect(beginQueuedMessageEdit(host, failed.id)).toBe("started");
  const correction = "Corrected text";
  expect(updateQueuedMessageEdit(host, correction)).toBe(true);
  const submit = () => handleSendChat(host, correction, { resumeQueuedMessageEditId: failed.id });
  const recover = interruptQueueReadback(host, correction, missing);
  expect(await submit()).toBe(false);
  return { host, wire, owner, failed, correction, submit, recover, detach };
}

it("verifies a failed text edit on repeat Send without admitting another correction", async () => {
  const { host, wire, owner, failed, correction, submit, recover } = await failedTextEdit();
  expect(host.chatError).toBe(
    "Couldn’t confirm whether your edit was saved. Keep this tab open. Choose Send message in the editor to check again.",
  );
  expect(activeQueuedMessageEdit(host)?.draftText).toBe(correction);
  expect(owner.failedDraft(failed.id)?.draftText).toBe("Original text");
  expect(host.chatQueue.some((row) => row.text === correction)).toBe(false);
  expect(await submit()).toBe(false);
  expect(cancelQueuedMessageEdit(host)).toBe(false);
  await retryQueuedChatMessage(host, failed.id, { source: "user" });
  expect(host.chatError).toBe(QUEUED_MESSAGE_RETRY_CONFLICT_ERROR);
  expect(wire()).toEqual([]);
  recover();
  const [saved] = listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
  expect(saved).toMatchObject({ text: correction, sendRunId: expect.any(String) });
  await submit();
  await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
  expect(activeQueuedMessageEdit(host)).toBeNull();
  expect(owner.failedDraft(failed.id)).toBeUndefined();
  expect(wire()).toMatchObject([{ message: correction, idempotencyKey: saved?.sendRunId }]);
  expect(host.chatMessage).toBe("Newer draft");
});

it.each(["committed", "missing", "revised"] as const)(
  "settles an uncertain edit after the editing pane closes: %s",
  async (outcome) => {
    const { host, wire, owner, failed, correction, recover, detach } = await failedTextEdit(
      outcome === "missing",
    );
    const revised = "Later correction";
    if (outcome === "revised") {
      expect(updateQueuedMessageEdit(host, revised)).toBe(true);
    }
    detach();
    if (outcome === "revised") {
      const account = vi
        .spyOn(host.client!, "recoveryScope", "get")
        .mockReturnValue("other-account");
      const other = makeChatHost({ client: host.client });
      const close = chatOutboxOwner(other).subscribe(other);
      expect(other.chatQueue).toEqual([]);
      expect(activeQueuedMessageEdit(other)).toBeNull();
      close();
      account.mockRestore();
    }
    const next = makeChatHost({ client: host.client, chatMessage: "Another draft" });
    onTestFinished(chatOutboxOwner(next).subscribe(next));
    if (outcome === "missing") {
      expect(beginQueuedMessageEdit(next, failed.id)).toBe("unavailable");
      await retryQueuedChatMessage(next, failed.id, { source: "user" });
    }
    expect(wire()).toEqual([]);
    recover();
    const saved = listStoredChatOutboxes(next).flatMap(({ queue }) => queue);
    const drain = () => resumeStoredChatOutboxes(next, chatOutboxDrainDependencies);
    await drain();
    if (outcome !== "committed") {
      expect(wire()).toEqual([]);
      const edit = expectDefined(activeQueuedMessageEdit(next), "retained edit");
      expect(edit.id).toBe(outcome === "missing" ? failed.id : saved[0]?.id);
      expect(edit.draftText).toBe(outcome === "missing" ? correction : revised);
      await handleSendChat(next, edit.draftText, { resumeQueuedMessageEditId: edit.id });
    } else {
      expect(saved).toMatchObject([{ text: correction, sendRunId: expect.any(String) }]);
      expect(wire()[0]?.idempotencyKey).toBe(saved[0]?.sendRunId);
    }
    await drain();
    expect(owner.failedDraft(failed.id)).toBeUndefined();
    expect(next.chatQueue.some((item) => item.id === failed.id)).toBe(false);
    await retryQueuedChatMessage(next, failed.id, { source: "user" });
    expect(wire().map(({ message }) => message)).toEqual([
      outcome === "revised" ? revised : correction,
    ]);
    expect(next.chatMessage).toBe("Another draft");
    expect(host.chatMessage).toBe("Newer draft");
  },
);

it.each(["committed", "missing"] as const)(
  "verifies an edit after the submitting client retires: %s",
  async (outcome) => {
    const missing = outcome === "missing";
    const { host, wire, owner, failed, correction, recover, detach } =
      await failedTextEdit(missing);
    detach();
    const retired = expectDefined(host.client, "submitting client");
    retired.retireOfflineRecoveryScope();
    const retiredRequests = vi.spyOn(retired, "request");
    recover();
    const next = makeChatHost({
      client: createTestGatewayClient(host.request),
      chatMessage: "Another draft",
    });
    const client = expectDefined(next.client, "returning client");
    const account = vi.spyOn(client, "recoveryScope", "get").mockReturnValue("other-account");
    onTestFinished(chatOutboxOwner(next).subscribe(next));
    const drain = () => resumeStoredChatOutboxes(next, chatOutboxDrainDependencies);
    await drain();
    expect(next.chatQueue).toEqual([]);
    expect(activeQueuedMessageEdit(next)).toBeNull();
    account.mockRestore();
    const ready = vi.spyOn(client, "recoveryScopeReady", "get").mockReturnValue(false);
    await drain();
    expect(next.chatQueue).toEqual([]);
    ready.mockRestore();
    const saved = listStoredChatOutboxes(next).flatMap(({ queue }) => queue);
    expect(saved.map((item) => item.text)).toEqual(missing ? [] : [correction]);
    next.sessionKey = "agent:main:other";
    await drain();
    expect(wire()).toEqual([]);
    expect(activeQueuedMessageEdit(next)).toBeNull();
    next.sessionKey = host.sessionKey;
    for (const connected of [false, true]) {
      next.connected = connected;
      next.hello = connected ? null : gatewayHelloForMethods([]);
      await drain();
      expect(wire()).toEqual([]);
      expect(activeQueuedMessageEdit(next)).toBeNull();
      expect(owner.failedDraft(failed.id)?.draftText).toBe("Original text");
    }
    next.hello = sessionMutationGatewayHello(["operator.read"]);
    const settingsWrites = host.request.mock.calls.filter(
      ([method]) => method === "sessions.patch",
    ).length;
    await drain();
    await drain();
    expect(wire()).toEqual([]);
    expect(host.request.mock.calls.filter(([method]) => method === "sessions.patch")).toHaveLength(
      settingsWrites,
    );
    expect(activeQueuedMessageEdit(next)).toBeNull();
    expect(owner.admissions.hasWaitingInput).toBe(missing);
    if (missing) {
      expect(owner.failedDraft(failed.id)?.draftText).toBe("Original text");
      expect(listStoredChatOutboxes(next).flatMap(({ queue }) => queue)).toEqual([]);
    } else {
      expect(owner.failedDraft(failed.id)).toBeUndefined();
      expect(listStoredChatOutboxes(next).flatMap(({ queue }) => queue)).toMatchObject(saved);
    }
    expect(next.chatMessage).toBe("Another draft");
    next.hello = sessionMutationGatewayHello(["operator.write"]);
    await drain();
    if (missing) {
      expect(wire()).toEqual([]);
      expect(activeQueuedMessageEdit(next)).toMatchObject({ id: failed.id, draftText: correction });
      await handleSendChat(next, correction, { resumeQueuedMessageEditId: failed.id });
    } else {
      expect(wire()[0]?.idempotencyKey).toBe(saved[0]?.sendRunId);
    }
    await drain();
    expect(wire()).toMatchObject([{ message: correction, sessionKey: host.sessionKey }]);
    expect(retiredRequests).not.toHaveBeenCalled();
    expect(owner.failedDraft(failed.id)).toBeUndefined();
    expect(next.chatQueue.map((item) => item.text)).toEqual(["Missing upload"]);
    expect(listStoredChatOutboxes(next)).toEqual([]);
    expect(next.chatMessage).toBe("Another draft");
    expect(host.chatMessage).toBe("Newer draft");
  },
);

it.each(["committed", "missing", "revised"] as const)(
  "settles a correction with the returning editor occupied: %s",
  async (outcome) => {
    const { host, wire, owner, failed, correction, recover, detach } = await failedTextEdit(
      outcome === "missing",
    );
    const revised = "Later correction";
    if (outcome === "revised") {
      expect(updateQueuedMessageEdit(host, revised)).toBe(true);
    }
    detach();
    expectDefined(host.client, "submitting client").retireOfflineRecoveryScope();
    const client = createTestGatewayClient(host.request);
    const busy = makeChatHost({ client, chatMessage: "Another draft" });
    onTestFinished(chatOutboxOwner(busy).subscribe(busy));
    const other = expectDefined(
      busy.chatQueue.find((row) => row.text === "Missing upload"),
      "unrelated input",
    );
    expect(beginQueuedMessageEdit(busy, other.id)).toBe("started");
    expect(updateQueuedMessageEdit(busy, "My other edit")).toBe(true);
    recover();
    const saved = listStoredChatOutboxes(busy).flatMap(({ queue }) => queue);
    const drain = () => resumeStoredChatOutboxes(busy, chatOutboxDrainDependencies);
    await drain();
    if (outcome === "committed") {
      expect(saved).toMatchObject([{ text: correction, sendRunId: expect.any(String) }]);
      expect(wire()).toMatchObject([{ message: correction, idempotencyKey: saved[0]?.sendRunId }]);
    } else {
      expect(wire()).toEqual([]);
      const free = makeChatHost({ client, hello: sessionMutationGatewayHello(["operator.read"]) });
      onTestFinished(chatOutboxOwner(free).subscribe(free));
      await resumeStoredChatOutboxes(free, chatOutboxDrainDependencies);
      expect(activeQueuedMessageEdit(free)).toBeNull();
      expect(owner.failedDraft(failed.id)?.draftText).toBe("Original text");
      free.hello = sessionMutationGatewayHello(["operator.write"]);
      free.sessionKey = "agent:main:other";
      await drain();
      expect(activeQueuedMessageEdit(free)).toBeNull();
      expect(owner.failedDraft(failed.id)?.draftText).toBe("Original text");
      free.sessionKey = host.sessionKey;
      await drain();
      const edit = expectDefined(activeQueuedMessageEdit(free), "recovered edit");
      expect(edit.id).toBe(outcome === "missing" ? failed.id : saved[0]?.id);
      expect(edit.draftText).toBe(outcome === "missing" ? correction : revised);
      expect(wire()).toEqual([]);
      await handleSendChat(free, edit.draftText, { resumeQueuedMessageEditId: edit.id });
    }
    await drain();
    expect(wire().map((item) => item.message)).toEqual([
      outcome === "revised" ? revised : correction,
    ]);
    expect(owner.failedDraft(failed.id)).toBeUndefined();
    expect(activeQueuedMessageEdit(busy)).toMatchObject({
      id: other.id,
      draftText: "My other edit",
    });
    expect(busy.chatMessage).toBe("Another draft");
    expect(host.chatMessage).toBe("Newer draft");
  },
);

async function submitUnverifiedFollowUp(
  host: Parameters<typeof handleSendChat>[0],
  missing = false,
) {
  const owner = chatOutboxOwner(host);
  onTestFinished(owner.subscribe(host));
  const recover = interruptQueueReadback(host, "Then summarize", missing);
  let second: ReturnType<typeof handleSendChat> | undefined;
  await duringAdmission(host, false, () => {
    host.chatAttachments = [];
    handleChatDraftChange(host, "Then summarize");
    second = handleSendChat(host);
    expect(host.chatMessage).toBe("");
    handleChatDraftChange(host, "Newer draft");
  });
  expect(await second).toBe(false);
  expect(host.chatError).toContain("Keep this tab open");
  const followUp = expectDefined(
    host.chatQueue.find((item) => item.text === "Then summarize"),
    "pending follow-up",
  );
  return { owner, recover, followUp };
}

async function uncertainFollowUp(missing = false) {
  const { host, wire, attachments, dataUrls } = stopFileFixture("Read the file");
  host.chatAttachments = [attachments[0]!];
  let waiting = true;
  host.hasPendingInitialTurn = () => waiting;
  const hold = (value: boolean) => {
    waiting = value;
  };
  return { host, wire, dataUrls, hold, ...(await submitUnverifiedFollowUp(host, missing)) };
}

it.each(["same-account reconnect", "replacement pane"] as const)(
  "settles ordinary Send after a read-only %s without delivering until write access returns",
  async (scenario) => {
    const { host, owner, wire, dataUrls, recover, followUp, hold } = await uncertainFollowUp();
    host.connectionEpoch += 1;
    let next: Parameters<typeof resumeStoredChatOutboxes>[0] = host;
    if (scenario === "replacement pane") {
      expectDefined(host.client, "submitting client").retireOfflineRecoveryScope();
      next = makeChatHost({
        client: createTestGatewayClient(host.request),
        settings: host.settings,
        sessionKey: host.sessionKey,
        currentSessionId: host.currentSessionId,
        chatMessage: "Replacement draft",
        hello: sessionMutationGatewayHello(["operator.read"]),
      });
      expect(chatOutboxOwner(next)).toBe(owner);
      onTestFinished(owner.subscribe(next));
    } else {
      next.hello = sessionMutationGatewayHello(["operator.read"]);
    }
    recover();
    hold(false);
    next.chatRunId = null;
    const saved = listStoredChatOutboxes(next).flatMap(({ queue }) => queue);
    expect(saved.map(({ text }) => text)).toEqual(["Read the file", "Then summarize"]);
    expect(owner.admissions.pending(followUp.id)).toBeDefined();
    const settingsWrites = host.request.mock.calls.filter(
      ([method]) => method === "sessions.patch",
    ).length;
    const drain = () => resumeStoredChatOutboxes(next, chatOutboxDrainDependencies);
    await drain();
    await vi.waitFor(() => expect(owner.admissions.pending(followUp.id)).toBeUndefined());
    await drain();
    expect(owner.admissions.hasWaitingInput).toBe(false);
    expect(wire()).toEqual([]);
    expect(host.request.mock.calls.filter(([method]) => method === "sessions.patch")).toHaveLength(
      settingsWrites,
    );
    expect(listStoredChatOutboxes(next).flatMap(({ queue }) => queue)).toMatchObject(saved);
    expect(next.chatMessage).toBe(
      scenario === "replacement pane" ? "Replacement draft" : "Newer draft",
    );
    const previousSessions = next.sessionsResult;
    next.sessionsResult = sessionsResult([
      sessionRow(next.sessionKey, { sharingRole: "viewer", invitedAccess: "read" }),
    ]);
    next.hello = gatewayHelloForMethods([], ["operator.write"]);
    await drain();
    expect(wire()).toEqual([]);
    next.hello = sessionMutationGatewayHello(["operator.write"]);
    await drain();
    expect(wire()).toEqual([]);
    expect(listStoredChatOutboxes(next).flatMap(({ queue }) => queue)).toEqual(saved);
    next.sessionsResult = previousSessions;
    next.hello = gatewayHelloForMethods([], ["operator.read"]);
    await drain();
    expect(wire()).toEqual([]);
    next.hello = { ...sessionMutationGatewayHello(["operator.read"]), features: {} };
    await drain();
    expect(wire()).toEqual([]);
    expect(listStoredChatOutboxes(next).flatMap(({ queue }) => queue)).toEqual(saved);
    next.hello =
      scenario === "replacement pane"
        ? gatewayHelloForMethods(["chat.startup", "sessions.create"], ["operator.write"])
        : sessionMutationGatewayHello(["operator.write"]);
    await drain();
    await drain();
    expect(wire().map(({ message, idempotencyKey }) => [message, idempotencyKey])).toEqual(
      saved.map(({ text, sendRunId }) => [text, sendRunId]),
    );
    expect(wire()[0]?.attachments).toMatchObject([{ content: dataUrls[0]!.split(",")[1] }]);
    expect(owner.allItems(next)).toEqual([]);
    expect(host.chatMessage).toBe("Newer draft");
    expect(next.chatMessage).toBe(
      scenario === "replacement pane" ? "Replacement draft" : "Newer draft",
    );
  },
);

async function unverifiedFollowUpPage(missing = false) {
  const client = createTestGatewayClient(async () => ({}));
  const page = pageState.createPageState(
    createInitializationContext(client),
    { afterCommit: () => () => {} },
    { dispatchEvent: () => true, sessionKey: "agent:main:queued" },
  );
  page.client = client;
  page.connected = true;
  page.hello = sessionMutationGatewayHello();
  page.hasPendingInitialTurn = () => true;
  page.chatMessage = "Read the file";
  page.chatAttachments = [createStagedAttachment("pending-edit")];
  return { client, page, ...(await submitUnverifiedFollowUp(page, missing)) };
}

it("distinguishes a pending save from a peer conflict when choosing Edit", async () => {
  const { client, page, owner, followUp, recover } = await unverifiedFollowUpPage();
  page.editQueuedChatMessage(followUp.id);
  expect(page.chatError).toBe(
    "Your browser hasn’t confirmed this message was saved. Keep this tab open and try Edit again shortly.",
  );
  expect(activeQueuedMessageEdit(page)).toBeNull();
  recover();
  page.editQueuedChatMessage(followUp.id);
  expect(activeQueuedMessageEdit(page)?.id).toBe(followUp.id);
  expect(page.chatError).toBeNull();
  expect(cancelQueuedMessageEdit(page)).toBe(true);
  const peer = makeChatHost({ client, settings: page.settings, sessionKey: page.sessionKey });
  onTestFinished(owner.subscribe(peer));
  expect(beginQueuedMessageEdit(peer, followUp.id)).toBe("started");
  page.editQueuedChatMessage(followUp.id);
  expect(page.chatError).toBe(QUEUED_MESSAGE_EDIT_CONFLICT_ERROR);
  expect(activeQueuedMessageEdit(page)).toBeNull();
  expect(page.chatMessage).toBe("Newer draft");
});

it("opens a missing follow-up on the first Edit click after reads recover", async () => {
  const { page, followUp, recover } = await unverifiedFollowUpPage(true);
  recover();
  page.editQueuedChatMessage(followUp.id);
  expect(page.chatError).toBeNull();
  expect(activeQueuedMessageEdit(page)).toMatchObject({
    id: followUp.id,
    draftText: "Then summarize",
    source: { sendState: "failed" },
  });
  const correction = "Summarize the changes";
  page.updateQueuedChatMessageEdit(correction);
  await handleSendChat(page, correction, { resumeQueuedMessageEditId: followUp.id });
  expect(activeQueuedMessageEdit(page)).toBeNull();
  expect(page.chatQueue.map((item) => item.text)).toEqual(["Read the file", correction]);
  expect(page.chatMessage).toBe("Newer draft");
});

it("keeps a missing follow-up restored to the empty composer on the first Edit click", async () => {
  const { page, followUp, recover } = await unverifiedFollowUpPage(true);
  handleChatDraftChange(page, "");
  recover();
  page.editQueuedChatMessage(followUp.id);
  expect(page.chatError).toBeNull();
  expect(activeQueuedMessageEdit(page)).toBeNull();
  expect(page.chatMessage).toBe("Then summarize");
  expect(page.chatQueue.map((item) => item.text)).toEqual(["Read the file"]);
});

it.each(["Steer", "reorder", "Edit"] as const)(
  "verifies the ordered follow-up before %s changes its stored version",
  async (action) => {
    const { host, wire, dataUrls, owner, recover, hold, followUp } = await uncertainFollowUp();
    expect(wire()).toEqual([]);
    if (action === "Edit") {
      expect(beginQueuedMessageEdit(host, followUp.id)).toBe("unavailable");
    } else if (action === "Steer") {
      await steerQueuedChatMessage(host, followUp.id);
      expect(wire()).toEqual([]);
      expect(owner.admissions.hasWaitingInput).toBe(true);
    }
    recover();
    if (action === "Steer") {
      expect(listStoredChatOutboxes(host)[0]?.queue[1]?.queueMode).toBeUndefined();
      await steerQueuedChatMessage(host, followUp.id);
      expect(listStoredChatOutboxes(host)[0]?.queue[1]).toMatchObject({ queueMode: "steer" });
    } else if (action === "reorder") {
      const first = expectDefined(listStoredChatOutboxes(host)[0]?.queue[0], "uploaded file");
      expect(moveQueuedChatMessage(host, first.id, followUp.id)).toBe("moved");
    } else {
      expect(beginQueuedMessageEdit(host, followUp.id)).toBe("started");
      const correction = "Summarize the changes";
      expect(updateQueuedMessageEdit(host, correction)).toBe(true);
      expect(
        await handleSendChat(host, correction, { resumeQueuedMessageEditId: followUp.id }),
      ).toBe(true);
    }
    expect(wire()).toEqual([]);
    hold(false);
    host.chatRunId = null;
    await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    const messages = wire().map(({ message }) => message);
    expect(messages).toEqual(
      action === "reorder"
        ? ["Then summarize", "Read the file"]
        : ["Read the file", action === "Edit" ? "Summarize the changes" : "Then summarize"],
    );
    const file = wire().find((row) => row.message === "Read the file");
    expect(file?.attachments).toMatchObject([{ content: dataUrls[0]!.split(",")[1] }]);
    if (action !== "Edit") {
      expect(wire().find((row) => row.message === "Then summarize")?.idempotencyKey).toBe(
        followUp.sendRunId,
      );
    }
    expect(host.chatMessage).toBe("Newer draft");
    expect(owner.allItems(host)).toEqual([]);
  },
);

it.each(["committed", "missing"] as const)(
  "recovers an unverified ordered follow-up after a newer draft: %s",
  async (outcome) => {
    const missing = outcome === "missing";
    const { host, wire, dataUrls, owner, recover, followUp, hold } =
      await uncertainFollowUp(missing);
    const drain = () => resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    host.chatRunId = null;
    hold(false);
    await drain();
    expect(wire()).toEqual([]);
    expect(owner.hasVolatile(host, followUp.id)).toBe(false);
    hold(missing);
    recover();
    owner.syncHost(host);
    owner.syncHost(host);
    const messages = ["Read the file", "Then summarize"];
    expect(host.chatQueue.map((item) => item.text)).toEqual(messages);
    if (missing) {
      expect(owner.failedDraft(followUp.id)?.draftText).toBe("Then summarize");
      expect(beginQueuedMessageEdit(host, followUp.id)).toBe("started");
      const correction = "Summarize the changes";
      expect(updateQueuedMessageEdit(host, correction)).toBe(true);
      expect(
        await handleSendChat(host, correction, { resumeQueuedMessageEditId: followUp.id }),
      ).toBe(true);
      messages[1] = correction;
    }
    const saved = listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
    expect(saved.map((row) => row.text)).toEqual(messages);
    if (!missing) {
      expect(saved[1]).toMatchObject({ id: followUp.id, sendRunId: followUp.sendRunId });
    }
    expect(wire()).toEqual([]);
    hold(false);
    await drain();
    await drain();
    expect(wire().map(({ message, idempotencyKey }) => [message, idempotencyKey])).toEqual(
      saved.map(({ text, sendRunId }) => [text, sendRunId]),
    );
    expect(wire()[0]?.attachments).toMatchObject([{ content: dataUrls[0]!.split(",")[1] }]);
    expect(host.chatMessage).toBe("Newer draft");
    expect(owner.allItems(host)).toEqual([]);
  },
);

it.each(["missing", "committed", "missing then discard"] as const)(
  "protects a failed PDF through unconfirmed Retry: %s",
  async (outcome) => {
    const { text, mentions, reply } = waitingDrafts[0]!;
    const { host, attachments, wire, dataUrls } = stopFileFixture(text);
    host.chatMentions = mentions;
    host.chatReplyTarget = reply;
    host.chatAttachments = [attachments[1]!];
    const owner = chatOutboxOwner(host);
    const detach = owner.subscribe(host);
    onTestFinished(detach);
    const gate = holdPayloadWrite();
    const sending = handleSendChat(host);
    onTestFinished(async () => {
      gate.release.resolve();
      await sending;
    });
    await enteredBeforeSettling(gate.entered.promise, sending);
    await handleAbortChat(host, { scope: "session", preserveDraft: true });
    host.chatRunId = null;
    const dropped = interruptQueueReadback(host, text.trim(), true);
    gate.release.resolve();
    expect(await sending).toBe(false);
    host.chatAttachments = [];
    handleChatDraftChange(host, "Newer draft");
    dropped();
    owner.syncHost(host);
    const row = expectDefined(host.chatQueue[0], "failed PDF");
    expect(row.sendState).toBe("failed");
    const reference = expectDefined(row.attachmentPayload, "original file");
    const draft = expectDefined(owner.failedDraft(row.id), "editable input");
    expect(draft).toMatchObject({ draftText: text, mentions, replyTarget: reply });
    const missing = outcome !== "committed";
    const recover = interruptQueueReadback(host, row.text, missing);
    const retry = (pane: Parameters<typeof retryQueuedChatMessage>[0]) =>
      retryQueuedChatMessage(pane, row.id, { source: "user" });
    const removals = vi.spyOn(outboxPayloadStore, "removeOutboxPayloads");
    await retry(host);
    expect(host.chatError).toContain("Keep this tab open");
    expect(owner.admissions.hasWaitingInput).toBe(true);
    expect(owner.failedDraft(row.id)).toBe(draft);
    expect(beginQueuedMessageEdit(host, row.id)).toBe("unavailable");
    expect(removeQueuedMessage(host, row.id, { discard: true })).toBe("rejected");
    await retry(host);
    expect(wire()).toEqual([]);
    detach();
    expectDefined(host.client, "original client").retireOfflineRecoveryScope();
    const next = makeChatHost({
      client: createTestGatewayClient(host.request),
      chatMessage: "Another draft",
      hello: sessionMutationGatewayHello(["operator.read"]),
    });
    onTestFinished(chatOutboxOwner(next).subscribe(next));
    expect(next.chatQueue).toMatchObject([{ id: row.id, attachmentPayload: reference }]);
    expect(owner.admissions.hasWaitingInput).toBe(true);
    recover();
    const drain = () => resumeStoredChatOutboxes(next, chatOutboxDrainDependencies);
    const settingsWrites = host.request.mock.calls.filter(
      ([method]) => method === "sessions.patch",
    ).length;
    await drain();
    expect(owner.admissions.hasWaitingInput).toBe(false);
    expect(owner.failedDraft(row.id)).toBe(missing ? draft : undefined);
    expect(owner.hasVolatile(next, row.id)).toBe(missing);
    expect(host.request.mock.calls.filter(([method]) => method === "sessions.patch")).toHaveLength(
      settingsWrites,
    );
    expect(next.chatQueue).toMatchObject([
      { id: row.id, sendRunId: row.sendRunId, sendState: "failed", attachmentPayload: reference },
    ]);
    await expectPayload(next, next.chatQueue[0], [dataUrls[1]!]);
    expect(removals).not.toHaveBeenCalled();
    expect(wire()).toEqual([]);
    next.hello = sessionMutationGatewayHello(["operator.write"]);
    await drain();
    expect(wire()).toEqual([]);
    expect(removals).not.toHaveBeenCalled();
    const stored = () => listStoredChatOutboxes(next).flatMap(({ queue }) => queue);
    expect(stored().map((entry) => entry.id)).toEqual(missing ? [] : [row.id]);
    expect(next.chatQueue).toMatchObject([
      { id: row.id, sendRunId: row.sendRunId, sendState: "failed", attachmentPayload: reference },
    ]);
    await expectPayload(next, next.chatQueue[0], [dataUrls[1]!]);
    expect(owner.admissions.hasWaitingInput).toBe(false);
    expect(owner.hasVolatile(next, row.id)).toBe(missing);
    if (missing) {
      expect(beginQueuedMessageEdit(next, row.id)).toBe("started");
      const edit = expectDefined(activeQueuedMessageEdit(next), "recovered editor");
      expect(edit).toMatchObject({ draftText: text, mentions, replyTarget: reply });
      expect(edit.attachments.map(getChatAttachmentDataUrl)).toEqual([dataUrls[1]]);
      expect(cancelQueuedMessageEdit(next)).toBe(true);
    }
    if (outcome === "missing then discard") {
      expect(removeQueuedMessage(next, row.id, { discard: true })).toBe("removed");
      expect(removals).toHaveBeenCalledExactlyOnceWith([reference]);
      expect(wire()).toEqual([]);
    } else {
      await retry(next);
      await drain();
      await retry(next);
      expect(wire()).toMatchObject([
        {
          ...expectedFollowUp({ text, mentions, reply }),
          attachments: [{ fileName: "brief.pdf", content: "JVBERi0xLjQK" }],
        },
      ]);
      expect(wire()[0]?.idempotencyKey).not.toBe(row.sendRunId);
    }
    expect(outboxPayloadStore.writeOutboxPayload).toHaveBeenCalledOnce();
    expect(owner.allItems(next)).toEqual([]);
    expect(stored()).toEqual([]);
    expect(host.chatMessage).toBe("Newer draft");
    expect(next.chatMessage).toBe("Another draft");
  },
);

it.each(["Retry", "Discard"] as const)(
  "retains a missing paused PDF after the draft changes: %s",
  async (action) => {
    const { host, attachments, dataUrls, wire } = stopFileFixture("Review the PDF");
    host.chatAttachments = [attachments[1]!];
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    const gate = holdPayloadWrite();
    const sending = handleSendChat(host);
    onTestFinished(async () => {
      gate.release.resolve();
      await sending;
    });
    await enteredBeforeSettling(gate.entered.promise, sending);
    await handleAbortChat(host, { scope: "session", preserveDraft: true });
    host.chatRunId = null;
    const recover = interruptQueueReadback(host, "Review the PDF", true);
    gate.release.resolve();
    expect(await sending).toBe(false);
    host.chatAttachments = [];
    handleChatDraftChange(host, "Newer draft");
    resumeChatQueue(host);
    expect(host.chatError).toContain("Keep this tab open");
    expect(wire()).toEqual([]);
    const removals = vi.spyOn(outboxPayloadStore, "removeOutboxPayloads");
    recover();
    owner.syncHost(host);
    owner.syncHost(host);
    expect(parkedChatQueueRows(host)).toBeUndefined();
    expect(host.chatQueue).toMatchObject([{ text: "Review the PDF", sendState: "failed" }]);
    const failed = host.chatQueue[0]!;
    expect(failed.attachmentPayload).toBeDefined();
    expect(owner.failedDraft(failed.id)?.attachments.map(getChatAttachmentDataUrl)).toEqual([
      dataUrls[1],
    ]);
    expect(removals).not.toHaveBeenCalled();
    await expectPayload(host, failed, [dataUrls[1]!]);
    await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    expect(wire()).toEqual([]);
    if (action === "Retry") {
      await retryQueuedChatMessage(host, failed.id, { source: "user" });
      expect(wire()).toMatchObject([
        {
          message: "Review the PDF",
          attachments: [{ fileName: "brief.pdf", content: "JVBERi0xLjQK" }],
        },
      ]);
    } else {
      expect(removeQueuedMessage(host, failed.id, { discard: true })).toBe("removed");
      expect(removals).toHaveBeenCalledExactlyOnceWith([failed.attachmentPayload]);
      expect(wire()).toEqual([]);
    }
    await Promise.all(removals.mock.results.map(({ value }) => value));
    expect(outboxPayloadStore.writeOutboxPayload).toHaveBeenCalledOnce();
    expect(host.chatMessage).toBe("Newer draft");
    expect(host.chatAttachments).toEqual([]);
    expect(owner.allItems(host)).toEqual([]);
  },
);

it("does not retry a waiting input from memory after an unverified write", async () => {
  const { host, wire } = stopFileFixture("With files", false);
  const recover = interruptQueueReadback(host, "Unconfirmed follow-up");
  let second: ReturnType<typeof handleSendChat> | undefined;
  await duringAdmission(host, true, () => {
    host.chatAttachments = [];
    handleChatDraftChange(host, "Unconfirmed follow-up");
    second = handleSendChat(host);
    expect(host.chatMessage).toBe("");
    handleChatDraftChange(host, "A newer draft");
  });
  expect(await second).toBe(false);
  expect(host.chatMessage).toBe("A newer draft");
  expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toEqual([]);
  recover();
  const saved = listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
  expect(saved.map(({ text }) => text)).toEqual(["Unconfirmed follow-up"]);
  expect(chatOutboxOwner(host).hasVolatile(host, saved[0]!.id)).toBe(false);
  await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
  expect(wire()).toMatchObject([
    { message: "Unconfirmed follow-up", idempotencyKey: saved[0]!.sendRunId },
  ]);
  expect(host.chatMessage).toBe("A newer draft");
});

it.each([
  "write fails",
  "conversation changes",
  "account changes",
  "gateway changes",
  "selected agent changes",
  "submission is cancelled",
] as const)("settles a waiting text submission when the %s", async (outcome) => {
  const { host } = admissionFixture(
    "With files",
    outcome === "selected agent changes"
      ? {
          sessionKey: "global",
          assistantAgentId: "main",
          agentsList: { defaultId: "main", mainKey: "main", scope: "global" },
        }
      : {},
  );
  const original = host.sessionKey;
  const originalScope = captureChatOutboxAdmission(host, original).scope;
  const admissions = chatOutboxOwner(host).admissions;
  const gate = holdPayloadWrite(outcome === "write fails");
  const first = handleSendChat(host);
  let second: ReturnType<typeof handleSendChat> | undefined;
  try {
    await enteredBeforeSettling(gate.entered.promise, first);
    host.chatMessage = "Without files";
    host.chatAttachments = [];
    second = handleSendChat(host);
    expect(host.chatMessage).toBe("");
    if (outcome === "conversation changes") {
      host.sessionKey = "agent:main:elsewhere";
    } else if (outcome === "account changes") {
      vi.spyOn(expectDefined(host.client, "client"), "recoveryScope", "get").mockReturnValue(
        "other-account",
      );
    } else if (outcome === "gateway changes") {
      host.settings = { ...host.settings, gatewayUrl: "ws://other.example.test" };
    } else if (outcome === "selected agent changes") {
      host.assistantAgentId = "other";
    } else if (outcome === "submission is cancelled") {
      admissions.cancelRequests(host, { sessionKey: host.sessionKey });
    }
    if (outcome !== "write fails" && outcome !== "conversation changes") {
      expect(host.chatMessage).toBe("");
    }
    host.chatMessage += "Newer draft";
  } finally {
    gate.release.resolve();
    await Promise.all([first, second]);
  }
  const stored = listStoredChatOutboxes(host);
  if (outcome === "conversation changes") {
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject(originalScope);
    expect(stored[0]?.queue.map(({ text }) => text)).toEqual(["With files", "Without files"]);
    expect(host.chatQueue).toEqual([]);
    expect(host.chatComposerFallbackByScope).toEqual({});
    expect(await second).toBe(true);
  } else {
    expect(stored.flatMap(({ queue }) => queue.map(({ text }) => text))).toEqual(
      outcome === "write fails" ? ["Without files"] : [],
    );
    expect(await second).toBe(outcome === "write fails");
  }
  expect(host.chatMessage).toBe("Newer draft");
  expect(host.request).not.toHaveBeenCalled();
  if (outcome !== "write fails") {
    expect(
      host.chatLocalInputHistoryBySession[original]?.map(({ text }) => text) ?? [],
    ).not.toContain("Without files");
  }
});

function mountedAdmissionFixture(extraSessions: readonly string[] = [], keyboardRecall = false) {
  const rects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
  if (!rects) {
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: () => [],
    });
    onTestFinished(() => restorePropertyDescriptor(Range.prototype, "getClientRects", rects));
  }
  const style = document.documentElement.getAttribute("style");
  onTestFinished(() => {
    if (style === null) {
      document.documentElement.removeAttribute("style");
    } else {
      document.documentElement.setAttribute("style", style);
    }
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(performance.now()), 0),
  );
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
  const original = "agent:main:original";
  const elsewhere = "agent:main:elsewhere";
  const model = { id: "fixture-model", name: "Fixture model", provider: "test", available: true };
  const send = createGatewayRequestMock((_method, params) => ({
    runId: requireRecord(params, "send").idempotencyKey,
    status: "ok",
    messageSeq: 1,
  }));
  const { context, reconnect } = createMountedPanes(
    [original, elsewhere, ...extraSessions].map((key) => ({
      key,
      sessionId: `id-${key}`,
      agentId: "main",
      kind: "direct",
      updatedAt: 1,
      hasActiveRun: false,
      status: "done",
      model: keyboardRecall && key === original ? model.id : undefined,
      modelProvider: keyboardRecall && key === original ? model.provider : undefined,
    })),
    "main",
    undefined,
    {
      "chat.send": send,
      ...(keyboardRecall
        ? {
            "models.list": () => ({ models: [model] }),
            "models.authStatus": () => ({ ts: 1, providers: [] }),
          }
        : {}),
    },
  );
  if (keyboardRecall) {
    const webPush: typeof context.webPush = {
      snapshot: {
        supported: false,
        canManage: false,
        canReadPreferences: false,
        permission: "unsupported",
        subscription: "unknown",
        loading: false,
      },
      subscribe: () => () => {},
      run: async () => {},
      dispose: () => {},
    };
    Object.assign(context, { webPush });
    context.agents.state.agentsList = {
      defaultId: "main",
      mainKey: "main",
      scope: "per-sender",
      agents: [{ id: "main", model: { primary: `${model.provider}/${model.id}` } }],
    };
  }
  const { router, navigate, replace } = createChatPageNavigationContext().context;
  Object.assign(context, { router, navigate, replace });
  const provider = document.body.appendChild(createApplicationContextProvider(context));
  onTestFinished(() => provider.remove());
  const states = vi.spyOn(pageState, "createPageState");
  const mountPage = (sessionKey: string) => {
    const page = document.createElement("openclaw-chat-page");
    page.data = { sessionKey };
    return provider.appendChild(page);
  };
  const visit = async (
    page: ReturnType<typeof mountPage>,
    sessionKey: string,
    waitForRestore = true,
  ) => {
    await showSession(page, sessionKey);
    const pane = await vi.waitFor(() =>
      expectDefined(
        [...page.querySelectorAll("openclaw-chat-pane")].find(
          (candidate) =>
            candidate.active &&
            candidate.presented &&
            candidate.sessionKey === sessionKey &&
            candidate.composerReady,
        ),
        "visible composer",
      ),
    );
    if (waitForRestore) {
      await pane.composerRestored;
    }
    const state = expectDefined(
      states.mock.results
        .flatMap((result) => (result.type === "return" ? [result.value] : []))
        .findLast((host) => host.sessionKey === sessionKey && host.isSubmitPanePresented?.()),
      "chat state",
    );
    return { pane, state };
  };
  return { original, elsewhere, send, context, mountPage, visit, reconnect };
}

function typeComposerDraft(editor: HTMLTextAreaElement, value: string) {
  editor.select();
  const input = { bubbles: true, inputType: "insertText", data: value };
  expect(editor.dispatchEvent(new InputEvent("beforeinput", { ...input, cancelable: true }))).toBe(
    true,
  );
  editor.value = value;
  editor.dispatchEvent(new InputEvent("input", input));
}

type MountedAdmissionPane = Awaited<
  ReturnType<ReturnType<typeof mountedAdmissionFixture>["visit"]>
>;
async function replaceRestoredPdf({ pane, state }: MountedAdmissionPane) {
  within(pane).getByRole("button", { name: "Remove brief.pdf" }).click();
  const picker = await vi.waitFor(() => {
    expect(pane.presented && pane.active).toBe(true);
    expect(state.chatAttachments).toHaveLength(0);
    expect(pane.querySelectorAll(".chat-attachment-thumb")).toHaveLength(0);
    const input = expectDefined(
      pane.querySelector<HTMLInputElement>("input.agent-chat__file-input"),
      "file picker",
    );
    expect(input.disabled).toBe(false);
    return input;
  });
  const replacement = new File(["%PDF-2.0\n"], "brief.pdf", { type: "application/pdf" });
  const readable = new PickerBlob([await replacement.arrayBuffer()], {
    type: replacement.type,
  });
  const readerBlob = vi.fn((selected: Blob) => (selected === replacement ? readable : selected));
  vi.stubGlobal(
    "FileReader",
    class extends FileReader {
      override readAsDataURL(selected: Blob) {
        super.readAsDataURL(readerBlob(selected));
      }
    },
  );
  picker.click();
  selectFile(picker, replacement);
  expect(readerBlob).toHaveBeenCalledWith(replacement);
  await vi.waitFor(() => {
    expect(state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([
      "data:application/pdf;base64,JVBERi0yLjAK",
    ]);
  });
}

it("keeps an unsent plugin reference when a parked PDF retires an evicted draft", async () => {
  vi.stubGlobal("localStorage", createStorageMock());
  const extra = ["agent:main:third", "agent:main:fourth"];
  const { original, elsewhere, mountPage, visit, send } = mountedAdmissionFixture(extra);
  const page = mountPage(original);
  const { state } = await visit(page, original);
  const origin = expectDefined(state.captureComposerRecoveryOwner?.(), "original composer");
  const context = { page: "workboard", title: "Report card" };
  const reference = createChatWorkContextAttachment(context);
  onTestFinished(() => releaseChatAttachmentPayloads([reference]));
  const referenceBytes = getChatAttachmentDataUrl(reference);
  const file = createStagedAttachment("report");
  const bytes = getChatAttachmentDataUrl(file)!;
  state.chatRunId = "active-run";
  state.chatAttachments = [file, reference];
  state.handleChatDraftChange("/review-this");
  state.composerDraftChanged?.();
  const scope = expectDefined(resolveChatComposerDurableScope(state), "original draft scope");
  await vi.waitFor(async () => {
    expect(await readDurableComposerDraft(scope)).toMatchObject({
      status: "found",
      draft: {
        text: "/review-this",
        attachments: [{ fileName: "brief.pdf" }, { workContext: context }],
      },
    });
  });
  const gate = holdPayloadWrite();
  const saving = handleSendChat(state, undefined, { followUpMode: "queue" });
  try {
    await enteredBeforeSettling(gate.entered.promise, saving);
    await state.handleAbortChat({ scope: "session", preserveDraft: true });
    state.chatRunId = null;
    for (const route of [elsewhere, ...extra]) {
      await visit(page, route);
    }
    await vi.waitFor(() => expect(origin.resolveOwner()).toBeUndefined());
  } finally {
    gate.release.resolve();
    await saving;
  }
  expect(await saving).toBe(true);
  const { state: restored, pane } = await visit(page, original);
  const rows = listStoredChatOutboxes(restored).flatMap(({ queue }) => queue);
  expect(rows).toMatchObject([{ text: "/review-this" }]);
  expect(rows[0]?.workContext).toBeUndefined();
  await expectPayload(restored, rows[0], [bytes]);
  expect(pane.composerElement?.value).toBe("");
  expect(restored.chatAttachments).toMatchObject([{ workContext: context }]);
  expect(restored.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([referenceBytes]);
  expect(send).not.toHaveBeenCalled();
  clearChatQueue(restored, displayedPausedIds(restored));
});

it.each([
  "matching",
  "evicted matching",
  "mounted keyboard recall",
  "evicted keyboard recall",
  "returned before admission",
  "returned before admission with failed write",
  "returned before admission with retyped caption",
  "returned before admission with replacement file",
  "returned before admission with keyboard recall",
  "evicted newer",
  "new caption",
  "retyped caption",
  "new file",
  "failed write",
  "rejected admission",
  "account changed",
] as const)(
  "settles only the captured composer after a parked upload finishes offscreen: %s",
  async (outcome) => {
    vi.stubGlobal("localStorage", createStorageMock());
    const returnedEarly = outcome.startsWith("returned before admission");
    const recalled = outcome.endsWith("keyboard recall");
    const evicted = returnedEarly || outcome.startsWith("evicted ");
    const extraSessions = evicted ? ["agent:main:third", "agent:main:fourth"] : [];
    const { original, elsewhere, context, mountPage, visit, send } = mountedAdmissionFixture(
      extraSessions,
      recalled || returnedEarly,
    );
    const page = mountPage(original);
    const { state, pane } = await visit(page, original);
    const origin = expectDefined(
      state.captureComposerRecoveryOwner?.(),
      "original composer custody",
    );
    const caption = "Send this report";
    const originalDraft = recalled ? "@Alex keep these notes" : caption;
    const mentions = recalled
      ? [{ profileId: "alex", start: 0, end: 5, access: "read" as const }]
      : undefined;
    const file = createStagedAttachment("submitted-report");
    const bytes = getChatAttachmentDataUrl(file)!;
    state.chatRunId = "active-run";
    state.chatAttachments = [file];
    state.handleChatDraftChange(originalDraft, mentions);
    state.composerDraftChanged?.();
    const scope = expectDefined(resolveChatComposerDurableScope(state), "original draft scope");
    await vi.waitFor(async () => {
      const draft = await readDurableComposerDraft(scope);
      expect(draft.status === "found" && draft.draft.text).toBe(originalDraft);
      if (recalled) {
        expect(draft.status === "found" && draft.draft.mentions).toEqual(mentions);
      }
      expect(draft.status === "found" && draft.draft.attachments.length).toBe(1);
      expect(pane.composerElement?.value).toBe(originalDraft);
      expect(
        pane.querySelectorAll(".chat-attachments-preview .chat-attachment-thumb"),
      ).toHaveLength(1);
    });
    const failedWrite = outcome.endsWith("failed write");
    const gate = holdPayloadWrite(failedWrite);
    let sending: ReturnType<typeof state.handleSendChat>;
    if (recalled || returnedEarly) {
      state.settings = { ...state.settings, chatFollowUpMode: "queue", chatSendShortcut: "enter" };
      if (recalled) {
        state.chatMessages = [{ role: "user", content: caption }];
      }
      const textarea = expectDefined(pane.composerElement, "composer textarea");
      const press = (key: string) =>
        textarea.dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
        );
      if (recalled) {
        textarea.setSelectionRange(0, 0);
        expect(press("ArrowUp")).toBe(false);
      }
      await vi.waitFor(() => {
        expect(textarea.value).toBe(caption);
        const primary = findPrimaryButton(pane);
        expect(primary.getAttribute("aria-label")).toMatch(/^(Send|Queue) message$/);
        expect(primary.disabled).toBe(false);
      });
      const submit = vi.spyOn(state, "handleSendChat");
      expect(press("Enter")).toBe(false);
      const result = expectDefined(submit.mock.results[0], "keyboard submission");
      expect(result.type).toBe("return");
      sending = expectDefined(result.value, "keyboard submission");
    } else {
      sending = handleSendChat(
        state,
        undefined,
        { followUpMode: "queue" },
        new MouseEvent("click"),
      );
    }
    onTestFinished(async () => {
      gate.release.resolve();
      await sending;
    });
    await enteredBeforeSettling(gate.entered.promise, sending);
    await state.handleAbortChat({ scope: "session", preserveDraft: true });
    const parked = [...(parkedChatQueueRows(state) ?? [])];
    expect(parked).toHaveLength(1);
    state.chatRunId = null;
    const revised = "Unsent revision";
    const newBytes = "data:application/pdf;base64,bmV3";
    if (outcome === "new caption" || outcome === "evicted newer" || outcome === "retyped caption") {
      const editor = expectDefined(pane.composerElement, "original composer");
      typeComposerDraft(editor, revised);
      expect(state.chatMessage).toBe(revised);
      if (outcome === "retyped caption") {
        typeComposerDraft(editor, caption);
        expect(state.chatMessage).toBe(caption);
      }
    } else if (outcome === "new file") {
      const replacement = registerChatAttachmentPayload({
        attachment: { ...file, id: "replacement-report", sizeBytes: 3 },
        dataUrl: newBytes,
        file: new File(["new"], "brief.pdf", { type: file.mimeType }),
      });
      onTestFinished(() => releaseChatAttachmentPayloads([replacement]));
      state.chatAttachments = [replacement];
      state.composerDraftChanged?.();
    }
    let other = await visit(page, elsewhere);
    for (const route of extraSessions) {
      other = await visit(page, route);
    }
    if (outcome === "mounted keyboard recall") {
      expect(origin.resolveOwner()).toBe(state);
    }
    if (evicted) {
      await vi.waitFor(() => {
        expect(origin.resolveOwner()).toBeUndefined();
        expect(
          [...page.querySelectorAll("openclaw-chat-pane")].some(
            (cached) => cached.sessionKey === original,
          ),
        ).toBe(false);
      });
    }
    const otherFile = createStagedAttachment("other-conversation");
    other.state.chatAttachments = [otherFile];
    typeComposerDraft(expectDefined(other.pane.composerElement, "other composer"), caption);
    other.state.composerDraftChanged?.();
    const verifyOtherComposer = () => {
      const editor = expectDefined(other.pane.composerElement, "other composer");
      expect(other.pane.contains(editor)).toBe(true);
      expect(editor.value).toBe(caption);
      expect(other.state.chatMessage).toBe(caption);
      expect(other.state.chatAttachments).toEqual([otherFile]);
    };
    await vi.waitFor(verifyOtherComposer);
    const switched =
      outcome === "account changed"
        ? vi
            .spyOn(expectDefined(context.gateway.snapshot.client, "client"), "recoveryScope", "get")
            .mockReturnValue("other-account")
        : undefined;
    const rejected = outcome === "rejected admission";
    let restoreWrite: (() => void) | undefined;
    if (rejected) {
      const target = storageTargetForComposer(state);
      const write = sessionStorage.setItem.bind(sessionStorage);
      const spy = vi.spyOn(sessionStorage, "setItem").mockImplementation((key, value) => {
        if (key === target.key && value.includes('"text":"Send this report"')) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        write(key, value);
      });
      restoreWrite = () => spy.mockRestore();
    }
    const coldReturn = returnedEarly && outcome !== "returned before admission";
    if (coldReturn) {
      const { UI_COMMAND_EVENT } = await import("../../components/panel-toggle-contract.ts");
      const split = new CustomEvent(UI_COMMAND_EVENT, {
        cancelable: true,
        detail: { command: { kind: "split", direction: "right", sessionKey: original } },
      });
      expect(window.dispatchEvent(split)).toBe(false);
    }
    const early = returnedEarly ? await visit(page, original) : undefined;
    if (early) {
      expect(early.state).not.toBe(state);
      expect(early.pane).not.toBe(pane);
      const editor = expectDefined(early.pane.composerElement, "returned composer");
      await vi.waitFor(() => {
        expect(editor.value).toBe(originalDraft);
        expect(early.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([bytes]);
        if (coldReturn) {
          expect(early.pane.paneId).not.toBe(pane.paneId);
          expect(early.state.chatAttachments[0]?.id).not.toBe(file.id);
        }
      });
      if (outcome === "returned before admission with retyped caption") {
        for (const next of [revised, caption]) {
          typeComposerDraft(editor, next);
          expect(early.state.chatMessage).toBe(next);
        }
      } else if (outcome === "returned before admission with replacement file") {
        await replaceRestoredPdf(early);
      }
    }
    const admitted = !rejected && !failedWrite && outcome !== "account changed";
    try {
      gate.release.resolve();
      expect(await sending).toBe(admitted);
      if (early) {
        expect(other.state.chatMessage).toBe(caption);
      } else {
        await vi.waitFor(verifyOtherComposer);
      }
      expect(other.state.chatAttachments).toEqual([otherFile]);
      expect(send).not.toHaveBeenCalled();
    } finally {
      restoreWrite?.();
      switched?.mockRestore();
    }
    const cleared =
      outcome === "matching" ||
      outcome === "evicted matching" ||
      outcome === "returned before admission";
    const consumedFile = cleared || recalled;
    const expectedText = cleared
      ? ""
      : outcome === "new caption" || outcome === "evicted newer"
        ? revised
        : originalDraft;
    if (evicted) {
      const bucket = storageTargetForComposer(other.state);
      const session = Object.values(readStoredOutboxStore(sessionStorage, bucket).sessions).find(
        (entry) => entry.queue?.some((item) => item.id === parked[0]),
      );
      if (admitted) {
        expect(session?.draft ?? "").toBe(expectedText);
      }
      if (recalled) {
        expect(session?.draftMentions).toEqual(mentions);
      }
      await vi.waitFor(async () => {
        const saved = await readDurableComposerDraft(scope);
        if (cleared) {
          expect(saved.status).toBe("not-found");
        } else {
          expect(saved.status === "found" && saved.draft.text).toBe(expectedText);
          expect(saved.status === "found" && saved.draft.attachments.length).toBe(
            consumedFile ? 0 : 1,
          );
          if (recalled) {
            expect(saved.status === "found" && saved.draft.mentions).toEqual(mentions);
          }
        }
      });
    }
    const returned = early ?? (await visit(page, original));
    await vi.waitFor(() => {
      expect(returned.pane.composerElement?.value).toBe(expectedText);
      expect(
        returned.pane.querySelectorAll(".chat-attachments-preview .chat-attachment-thumb"),
      ).toHaveLength(consumedFile ? 0 : 1);
    });
    const expectedFiles = consumedFile
      ? []
      : [
          outcome === "new file"
            ? newBytes
            : outcome === "returned before admission with replacement file"
              ? "data:application/pdf;base64,JVBERi0yLjAK"
              : bytes,
        ];
    expect(returned.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(expectedFiles);
    if (recalled) {
      expect(returned.state.chatMentions).toEqual(mentions);
    }
    const rows = listStoredChatOutboxes(returned.state).flatMap(({ queue }) => queue);
    expect(rows.map(({ id }) => id)).toEqual(admitted ? parked : []);
    if (!admitted) {
      if (failedWrite || rejected) {
        expect(chatOutboxOwner(returned.state).allItems(returned.state)).toEqual([]);
        expect(parkedChatQueueRows(returned.state)).toBeUndefined();
      }
      return;
    }
    await expectPayload(returned.state, rows[0], [bytes]);
    const resume = await vi.waitFor(() =>
      expectDefined(
        returned.pane.querySelector<HTMLButtonElement>("button.chat-queue__resume:not(:disabled)"),
        "Resume",
      ),
    );
    resume.click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await resumeStoredChatOutboxes(returned.state, chatOutboxDrainDependencies);
    expect(send.mock.calls).toMatchObject([
      [
        "chat.send",
        {
          sessionKey: original,
          message: caption,
          idempotencyKey: rows[0]!.sendRunId,
          attachments: [{ fileName: file.fileName, content: bytes.split(",")[1] }],
        },
        {
          onSent: expect.any(Function),
          resentOnReconnect: true,
          retainSentResultOnAbort: true,
          signal: expect.any(AbortSignal),
          timeoutMs: 300_000,
        },
      ],
    ]);
    if (recalled) {
      expect(send.mock.calls[0]?.[1]).not.toHaveProperty("mentions");
    }
    expect(listStoredChatOutboxes(returned.state)).toEqual([]);
    expect(returned.pane.composerElement?.value).toBe(expectedText);
    if (consumedFile || returnedEarly) {
      await vi.waitFor(async () => {
        const saved = await readDurableComposerDraft(scope);
        if (recalled) {
          expect(saved).toMatchObject({
            status: "found",
            draft: { text: originalDraft, mentions, attachments: [] },
          });
        } else if (consumedFile) {
          expect(saved.status).toBe("not-found");
        } else {
          expect(saved.status === "found" && saved.draft.text).toBe(expectedText);
          expect(saved.status === "found" && saved.draft.attachments.length).toBe(1);
        }
      });
      page.remove();
      reloadChatDocumentStorage([file]);
      const reloaded = await visit(mountPage(original), original);
      await vi.waitFor(() => expect(reloaded.pane.composerElement?.value).toBe(expectedText));
      if (recalled) {
        expect(reloaded.state.chatMentions).toEqual(mentions);
      }
      expect(reloaded.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(expectedFiles);
      expect(reloaded.state.chatQueue).toEqual([]);
      expect(send).toHaveBeenCalledTimes(1);
    }
  },
);

async function clickAdmissionSend({ state, pane }: MountedAdmissionPane, action: string) {
  const button = await vi.waitFor(() => {
    const primary = findPrimaryButton(pane);
    expect(primary.getAttribute("aria-label")).toMatch(/^(Send|Queue) message$/);
    expect(primary.disabled, action).toBe(false);
    return primary;
  });
  const submit = vi.spyOn(state, "handleSendChat");
  const index = submit.mock.calls.length;
  button.click();
  const call = await vi.waitFor(() => expectDefined(submit.mock.results[index], "Send click"));
  if (call.type === "throw") {
    throw call.value;
  }
  return { completion: expectDefined(call.value, "submission") };
}

it.each(["committed", "missing", "newer draft", "missing with newer draft"] as const)(
  "settles a restored paused PDF after the submitting client retires: %s",
  async (outcome) => {
    const caption = "Read this brief";
    const { host, attachments, dataUrls, wire } = stopFileFixture("");
    host.chatAttachments = [];
    const source = new ChatComposerPersistence(() => host);
    host.getComposerPersistence = () => source;
    host.captureComposerRecoveryOwner = () => ({
      resolveOwner: () => (source.active ? host : undefined),
      retainedAttachmentIds: () => new Set<string>(),
    });
    source.start();
    onTestFinished(() => source.stop());
    await source.restoring;
    const detach = chatOutboxOwner(host).subscribe(host);
    onTestFinished(detach);
    host.chatAttachments = [attachments[1]!];
    handleChatDraftChange(host, caption);
    source.persistNow();
    const scope = expectDefined(source.durableScope, "draft scope");
    await vi.waitFor(async () => {
      const saved = await readDurableComposerDraft(scope);
      expect(saved.status === "found" && saved.draft.text).toBe(caption);
    });
    const gate = holdPayloadWrite();
    const sending = handleSendChat(host);
    onTestFinished(async () => {
      gate.release.resolve();
      await sending;
    });
    await enteredBeforeSettling(gate.entered.promise, sending);
    await handleAbortChat(host, { scope: "session", preserveDraft: true });
    host.chatRunId = null;
    const missing = outcome.startsWith("missing");
    const newer = outcome.endsWith("newer draft");
    const recover = interruptQueueReadback(host, caption, missing);
    gate.release.resolve();
    expect(await sending).toBe(false);
    expect(host.chatMessage).toBe(caption);
    source.stop();
    detach();
    expectDefined(host.client, "submitting client").retireOfflineRecoveryScope();
    recover();
    const next = makeChatHost({ client: createTestGatewayClient(host.request) });
    const restored = new ChatComposerPersistence(() => next);
    next.getComposerPersistence = () => restored;
    next.composerDraftChanged = () => restored.persistChangedState();
    restored.restore();
    restored.start();
    onTestFinished(() => restored.stop());
    await restored.restoring;
    expect(next.chatMessage).toBe(caption);
    expect(next.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([dataUrls[1]]);
    const saved = listStoredChatOutboxes(next).flatMap(({ queue }) => queue);
    expect(saved.map((row) => row.text)).toEqual(missing ? [] : [caption]);
    if (newer) {
      handleChatDraftChange(next, "Keep this instead");
      restored.persistNow();
    }
    next.hello = sessionMutationGatewayHello(["operator.read"]);
    const owner = chatOutboxOwner(next);
    onTestFinished(owner.subscribe(next));
    const drain = () => resumeStoredChatOutboxes(next, chatOutboxDrainDependencies);
    const settingsWrites = host.request.mock.calls.filter(
      ([method]) => method === "sessions.patch",
    ).length;
    await drain();
    await vi.waitFor(() => expect(owner.admissions.hasWaitingInput).toBe(missing));
    expect(host.request.mock.calls.filter(([method]) => method === "sessions.patch")).toHaveLength(
      settingsWrites,
    );
    expect(wire()).toEqual([]);
    if (!missing) {
      const retainedDraft = newer ? "Keep this instead" : "";
      expect(next.chatMessage).toBe(retainedDraft);
      expect(next.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(
        retainedDraft ? [dataUrls[1]] : [],
      );
      expect(listStoredChatOutboxes(next).flatMap(({ queue }) => queue)).toMatchObject(saved);
      await vi.waitFor(async () => {
        const stored = await readDurableComposerDraft(scope);
        expect(stored.status).toBe(newer ? "found" : "not-found");
        if (stored.status === "found") {
          expect(stored.draft.text).toBe("Keep this instead");
          expect(stored.draft.attachments).toHaveLength(1);
        }
      });
    }
    next.hello = sessionMutationGatewayHello(["operator.write"]);
    if (outcome === "committed") {
      expect(next.chatMessage).toBe("");
      expect(next.chatAttachments).toEqual([]);
      expect(await handleSendChat(next)).toBeUndefined();
      expect(outboxPayloadStore.writeOutboxPayload).toHaveBeenCalledTimes(1);
      expect(listStoredChatOutboxes(next).flatMap(({ queue }) => queue)).toEqual(saved);
      expect(wire()).toEqual([]);
    }
    await drain();
    await vi.waitFor(() => expect(owner.admissions.hasWaitingInput).toBe(false));
    expect(wire()).toEqual([]);
    const expected = newer ? "Keep this instead" : missing ? caption : "";
    expect(next.chatMessage).toBe(expected);
    expect(next.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(
      expected ? [dataUrls[1]] : [],
    );
    await vi.waitFor(async () => {
      const stored = await readDurableComposerDraft(scope);
      expect(stored.status).toBe(expected ? "found" : "not-found");
      if (stored.status === "found") {
        expect(stored.draft.text).toBe(expected);
        expect(stored.draft.attachments).toHaveLength(1);
      }
    });
    if (missing) {
      if (newer) {
        expect(next.chatQueue).toMatchObject([{ text: caption, sendState: "failed" }]);
        const failed = expectDefined(next.chatQueue[0], "recovered file");
        expect(owner.failedDraft(failed.id)?.attachments.map(getChatAttachmentDataUrl)).toEqual([
          dataUrls[1],
        ]);
      } else {
        expect(next.chatQueue).toEqual([]);
      }
      expect(parkedChatQueueRows(next)).toBeUndefined();
      return;
    }
    resumeChatQueue(next);
    await vi.waitFor(() => expect(wire()).toHaveLength(1));
    await drain();
    expect(wire()).toMatchObject([
      {
        message: caption,
        idempotencyKey: saved[0]?.sendRunId,
        attachments: [{ fileName: "brief.pdf", content: "JVBERi0xLjQK" }],
      },
    ]);
    expect(next.chatMessage).toBe(expected);
  },
);

async function pauseUnverifiedPdf(
  source: MountedAdmissionPane,
  signal: AbortSignal,
  missing = false,
) {
  const { state, pane } = source;
  const caption = "Read this brief";
  const file = createStagedAttachment("unverified-pdf");
  const bytes = "JVBERi0xLjQK";
  state.settings = { ...state.settings, chatFollowUpMode: "queue" };
  state.chatRunId = "active-run";
  state.chatAttachments = [file];
  state.handleChatDraftChange(caption);
  state.composerDraftChanged?.();
  const scope = expectDefined(resolveChatComposerDurableScope(state), "draft scope");
  await vi.waitFor(async () => {
    const saved = await readDurableComposerDraft(scope);
    expect(saved.status === "found" && saved.draft.text).toBe(caption);
    expect(saved.status === "found" && saved.draft.attachments.length).toBe(1);
  });
  const gate = holdPayloadWrite();
  const { completion } = await clickAdmissionSend(source, "original Send");
  onTestFinished(async () => {
    gate.release.resolve();
    await completion;
  });
  await enteredBeforeSettling(gate.entered.promise, completion);
  await state.handleAbortChat({ scope: "session", preserveDraft: true });
  state.chatRunId = null;
  const parked = [...(parkedChatQueueRows(state) ?? [])];
  expect(parked).toHaveLength(1);
  const recover = interruptQueueReadback(state, caption, missing);
  gate.release.resolve();
  expect(await withinTest(completion, signal)).toBe(false);
  const editor = expectDefined(pane.composerElement, "paused composer");
  expect(editor.value).toBe(caption);
  expect(state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([
    "data:application/pdf;base64," + bytes,
  ]);
  return { caption, bytes, editor, scope, parked, recover };
}

it.for(["unchanged", "changed caption", "removed file"] as const)(
  "settles a paused PDF after closing the split pane during read failure: %s",
  async (scenario, { signal }) => {
    vi.stubGlobal("localStorage", createStorageMock());
    const fixture = mountedAdmissionFixture([], true);
    const { original, elsewhere, context, mountPage, visit, send } = fixture;
    const page = mountPage(elsewhere);
    const other = await visit(page, elsewhere);
    other.state.handleChatDraftChange("Unrelated notes");
    other.state.composerDraftChanged?.();
    const { UI_COMMAND_EVENT } = await import("../../components/panel-toggle-contract.ts");
    const split = new CustomEvent(UI_COMMAND_EVENT, {
      cancelable: true,
      detail: { command: { kind: "split", direction: "right", sessionKey: original } },
    });
    expect(window.dispatchEvent(split)).toBe(false);
    const source = await visit(page, original);
    expect(source.pane.paneId).not.toBe(other.pane.paneId);
    const paused = await pauseUnverifiedPdf(source, signal);
    const { caption, bytes, editor, scope, parked, recover } = paused;
    const removed = scenario === "removed file";
    const changed = scenario === "changed caption";
    const revised = "Keep this draft";
    if (removed) {
      within(source.pane).getByRole("button", { name: "Remove brief.pdf" }).click();
      await vi.waitFor(() => expect(source.state.chatAttachments).toHaveLength(0));
    } else if (changed) {
      typeComposerDraft(editor, revised);
    }
    const before = await vi.waitFor(async () => {
      const saved = await readDurableComposerDraft(scope);
      expect(saved.status === "found" && saved.draft.text).toBe(changed ? revised : caption);
      expect(saved.status === "found" && saved.draft.attachments).toHaveLength(removed ? 0 : 1);
      return saved;
    });
    expectDefined(source.pane.onClosePane, "Close pane")(source.pane.paneId);
    const surviving = await visit(page, elsewhere);
    await vi.waitFor(() => expect(source.pane.isConnected).toBe(false));
    expect(surviving.pane.composerElement?.value).toBe("Unrelated notes");
    expect(await readDurableComposerDraft(scope)).toEqual(before);
    const retired = expectDefined(context.gateway.snapshot.client, "submitting client");
    retired.retireOfflineRecoveryScope();
    const client = fixture.reconnect();
    expect(client).not.toBe(retired);
    const retiredRequests = vi.spyOn(retired, "request");
    recover();
    const { state, pane } = await visit(page, original);
    expect(state.client).toBe(client);
    const stored = () => listStoredChatOutboxes(state).flatMap(({ queue }) => queue);
    const rows = stored();
    expect(rows.map(({ id }) => id)).toEqual(parked);
    const expected = changed ? revised : removed ? caption : "";
    const files = changed ? ["data:application/pdf;base64," + bytes] : [];
    const resume = await vi.waitFor(() => {
      expect(pane.composerElement?.value).toBe(expected);
      expect(state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(files);
      return expectDefined(
        pane.querySelector<HTMLButtonElement>("button.chat-queue__resume:not(:disabled)"),
        "Resume",
      );
    });
    expect(send).not.toHaveBeenCalled();
    resume.click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await resumeStoredChatOutboxes(state, chatOutboxDrainDependencies);
    expect(send.mock.calls.map(([, params]) => params)).toMatchObject([
      {
        sessionKey: original,
        idempotencyKey: rows[0]?.sendRunId,
        message: caption,
        attachments: [{ fileName: "brief.pdf", content: bytes }],
      },
    ]);
    expect(stored()).toEqual([]);
    expect(retiredRequests.mock.calls.map(([method]) => method)).not.toContain("chat.send");
    expect(pane.composerElement?.value).toBe(expected);
    expect(state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(files);
    const saved = await readDurableComposerDraft(scope);
    expect(saved.status).toBe(expected ? "found" : "not-found");
    if (saved.status === "found") {
      expect(saved.draft.text).toBe(expected);
      expect(saved.draft.attachments).toHaveLength(files.length);
    }
  },
);

it.for(["repeat", "Resume first", "changed caption", "missing row"] as const)(
  "resolves an unverified paused PDF before another delivery: %s",
  async (scenario, { signal }) => {
    vi.stubGlobal("localStorage", createStorageMock());
    const { original, mountPage, visit, send } = mountedAdmissionFixture([], true);
    const source = await visit(mountPage(original), original);
    const { state, pane } = source;
    const missing = scenario === "missing row";
    const changed = scenario === "changed caption";
    const revised = "Read the updated brief";
    const paused = await pauseUnverifiedPdf(source, signal, missing);
    const { caption, bytes, editor, parked, recover } = paused;
    if (scenario === "repeat") {
      const blocked = await clickAdmissionSend(source, "Send during read failure");
      expect(await withinTest(blocked.completion, signal)).toBe(false);
      expect(outboxPayloadStore.writeOutboxPayload).toHaveBeenCalledTimes(1);
      expect(editor.value).toBe(caption);
    }
    const resume = () =>
      vi.waitFor(() =>
        expectDefined(
          pane.querySelector<HTMLButtonElement>("button.chat-queue__resume:not(:disabled)"),
          "Resume",
        ),
      );
    if (scenario === "Resume first") {
      (await resume()).click();
      expect([...(parkedChatQueueRows(state) ?? [])]).toEqual(parked);
      expect(editor.value).toBe(caption);
    }
    if (changed) {
      typeComposerDraft(editor, revised);
    }
    recover();
    const stored = () => listStoredChatOutboxes(state).flatMap(({ queue }) => queue);
    const rows = stored();
    expect(rows.map(({ id }) => id)).toEqual(missing ? [] : parked);
    expect(send).not.toHaveBeenCalled();
    if (scenario !== "Resume first") {
      const next = await clickAdmissionSend(source, "Send after read recovery");
      expect(await withinTest(next.completion, signal)).toBe(changed || missing);
    }
    const wire = () => send.mock.calls.map(([, params]) => requireRecord(params, "delivery"));
    const request = (message: string) => ({
      message,
      sessionKey: original,
      attachments: [{ fileName: "brief.pdf", mimeType: "application/pdf", content: bytes }],
    });
    const fresh = changed || missing ? [request(changed ? revised : caption)] : [];
    await vi.waitFor(() => expect(wire()).toMatchObject(fresh));
    expect(outboxPayloadStore.writeOutboxPayload).toHaveBeenCalledTimes(1 + fresh.length);
    if (!missing) {
      expect(stored().map(({ id }) => id)).toEqual(parked);
      (await resume()).click();
    }
    await vi.waitFor(() => {
      expect(wire()).toMatchObject(
        missing ? fresh : [...fresh, { ...request(caption), idempotencyKey: rows[0]!.sendRunId }],
      );
      expect(pane.composerElement?.value).toBe("");
      expect(state.chatAttachments).toEqual([]);
    });
    await resumeStoredChatOutboxes(state, chatOutboxDrainDependencies);
    expect(wire()).toHaveLength(changed ? 2 : 1);
    expect(parkedChatQueueRows(state)).toBeUndefined();
    expect(stored()).toEqual([]);
  },
);

it.for([
  "staged repeat",
  "unpaused repeat",
  "restoring repeat",
  "cold repeat",
  "changed caption",
  "retyped caption",
  "replacement PDF",
  "recall backing draft",
] as const)(
  "guards only the original pending PDF when Send is clicked after remount: %s",
  async (scenario, { signal }) => {
    vi.stubGlobal("localStorage", createStorageMock());
    const routes = ["agent:main:third", "agent:main:fourth"];
    const { original, elsewhere, send, mountPage, visit, context } = mountedAdmissionFixture(
      routes,
      true,
    );
    const backing = scenario === "recall backing draft";
    if (backing) {
      context.gateway.snapshot.selfUser = {
        id: "sender",
        identity: { type: "profile", id: "sender" },
      };
    }
    const page = mountPage(original);
    const source = await visit(page, original);
    const caption = "Send this report";
    const edited = "Send the revised report";
    const file = createStagedAttachment("pending-report");
    const firstBytes = "JVBERi0xLjQK";
    const paused = scenario !== "unpaused repeat";
    const restoring = scenario === "restoring repeat";
    const cold = paused && !restoring && scenario !== "staged repeat";
    const originalText = backing ? "@Alex keep this draft" : caption;
    const mentions = backing
      ? [{ profileId: "alex", start: 0, end: 5, access: "read" as const }]
      : undefined;
    const changed = !scenario.endsWith("repeat");
    const editedText = scenario === "changed caption" ? edited : originalText;
    const editedBytes = scenario === "replacement PDF" ? "JVBERi0yLjAK" : firstBytes;

    if (paused) {
      source.state.chatRunId = "active-run";
    }
    source.state.settings = { ...source.state.settings, chatFollowUpMode: "queue" };
    source.state.chatAttachments = [file];
    source.state.handleChatDraftChange(originalText, mentions);
    source.state.composerDraftChanged?.();
    const scope = expectDefined(resolveChatComposerDurableScope(source.state), "original draft");
    await vi.waitFor(async () => {
      const saved = await readDurableComposerDraft(scope);
      expect(saved.status === "found" && saved.draft.text).toBe(originalText);
      expect(saved.status === "found" && saved.draft.attachments.length).toBe(1);
    });
    if (backing) {
      source.state.chatMessages = [{ role: "user", content: caption }];
      const input = expectDefined(source.pane.composerElement, "original composer");
      input.setSelectionRange(0, 0);
      expect(
        input.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "ArrowUp",
            bubbles: true,
            cancelable: true,
          }),
        ),
      ).toBe(false);
      await vi.waitFor(() => expect(input.value).toBe(caption));
    }
    const gate = holdPayloadWrite();
    const restore = createDeferred();
    const { completion } = await clickAdmissionSend(source, "original Send");
    onTestFinished(async () => {
      restore.resolve();
      gate.release.resolve();
      await completion;
    });
    await enteredBeforeSettling(gate.entered.promise, completion);
    if (paused) {
      await source.state.handleAbortChat({ scope: "session", preserveDraft: true });
      source.state.chatRunId = null;
    }
    const parked = [...(parkedChatQueueRows(source.state) ?? [])];
    expect(parked).toHaveLength(paused ? 1 : 0);
    for (const route of [elsewhere, ...routes]) {
      await visit(page, route);
    }
    await vi.waitFor(() => expect(source.pane.isConnected).toBe(false));
    if (cold) {
      const { UI_COMMAND_EVENT } = await import("../../components/panel-toggle-contract.ts");
      expect(
        window.dispatchEvent(
          new CustomEvent(UI_COMMAND_EVENT, {
            cancelable: true,
            detail: { command: { kind: "split", direction: "right", sessionKey: original } },
          }),
        ),
      ).toBe(false);
    }
    if (restoring) {
      const read = draftReads.readInitialChatDraft;
      vi.spyOn(draftReads, "readInitialChatDraft").mockImplementation(async (key) => {
        const result = await read(key);
        if (key === draftRecordKey(scope)) {
          await restore.promise;
        }
        return result;
      });
    }
    const returned = await visit(page, original, !restoring);
    if (restoring) {
      expect(draftReads.readInitialChatDraft).toHaveBeenCalledWith(draftRecordKey(scope));
      expect(returned.state.chatAttachments[0]).toBe(file);
    }
    expect(returned.state).not.toBe(source.state);
    const editor = expectDefined(returned.pane.composerElement, "restored composer");
    await vi.waitFor(() => {
      expect(editor.value).toBe(originalText);
      expect(returned.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([
        "data:application/pdf;base64," + firstBytes,
      ]);
      if (cold) {
        expect(returned.state.chatAttachments[0]?.id).not.toBe(file.id);
      }
    });
    if (scenario === "replacement PDF") {
      await replaceRestoredPdf(returned);
    } else if (changed && !backing) {
      typeComposerDraft(editor, edited);
      if (scenario === "retyped caption") {
        typeComposerDraft(editor, caption);
      }
    }
    const second = await clickAdmissionSend(returned, "restored Send");
    if (!paused) {
      gate.release.resolve();
    }
    const accepted = await withinTest(second.completion, signal);
    expect(accepted).toBe(changed);
    if (restoring) {
      restore.resolve();
      await returned.pane.composerRestored;
    }
    const wire = () => send.mock.calls.map(([, params]) => requireRecord(params, "send"));
    const expectedRequest = (message: string, content: string) => ({
      sessionKey: original,
      message,
      attachments: [{ fileName: "brief.pdf", mimeType: "application/pdf", content }],
    });
    const fresh = changed ? [expectedRequest(editedText, editedBytes)] : [];
    if (paused) {
      await vi.waitFor(() => expect(wire()).toMatchObject(fresh));
      expect([...(parkedChatQueueRows(returned.state) ?? [])]).toEqual(parked);
      expect(
        listStoredChatOutboxes(returned.state)
          .flatMap(({ queue }) => queue)
          .map(({ id }) => id),
      ).not.toContain(parked[0]);
      gate.release.resolve();
    }
    expect(outboxPayloadStore.writeOutboxPayload).toHaveBeenCalledTimes(changed ? 2 : 1);
    if (backing) {
      expect(wire()[0]?.mentions).toEqual(mentions);
    }
    expect(await completion).toBe(true);
    const rows = listStoredChatOutboxes(returned.state).flatMap(({ queue }) => queue);
    if (paused) {
      expect(rows.map(({ id }) => id)).toEqual(parked);
      const resume = await vi.waitFor(() =>
        expectDefined(
          returned.pane.querySelector<HTMLButtonElement>(
            "button.chat-queue__resume:not(:disabled)",
          ),
          "Resume",
        ),
      );
      resume.click();
    }
    const expected = [
      ...fresh,
      {
        ...expectedRequest(caption, firstBytes),
        ...(paused ? { idempotencyKey: rows[0]!.sendRunId } : {}),
      },
    ];
    await vi.waitFor(() => {
      expect(wire()).toMatchObject(expected);
      expect(returned.pane.composerElement?.value).toBe("");
      expect(returned.state.chatAttachments).toEqual([]);
    });
    await resumeStoredChatOutboxes(returned.state, chatOutboxDrainDependencies);
    expect(wire()).toHaveLength(expected.length);
    expect(new Set(wire().map(({ idempotencyKey }) => idempotencyKey)).size).toBe(expected.length);
    expect(listStoredChatOutboxes(returned.state)).toEqual([]);
    expect(parkedChatQueueRows(returned.state)).toBeUndefined();
  },
);

it.each(["saving", "admitted before repaint", "displayed"] as const)(
  "clears only the displayed paused rows when the file follow-up is %s",
  async (when) => {
    const { original, mountPage, visit, send } = mountedAdmissionFixture();
    const { pane, state } = await visit(mountPage(original), original);
    state.chatRunId = "active-run";
    state.handleChatDraftChange("Text first");
    expect(await handleSendChat(state, undefined, { followUpMode: "queue" })).toBe(true);
    const textId = expectDefined(state.chatQueue[0], "queued text").id;
    const displayed = () =>
      [...pane.querySelectorAll<HTMLElement>("[data-chat-queue-item]")].map(
        (row) => row.dataset.chatQueueItem,
      );
    const clear = () =>
      expectDefined(
        pane.querySelector<HTMLButtonElement>('button[aria-label="Clear paused messages"]'),
        "Clear paused",
      );
    const clearText = () => {
      expect(displayed()).toEqual([textId]);
      clear().click();
    };
    const attachment = createStagedAttachment("file-follow-up");
    state.chatAttachments = [attachment];
    state.handleChatDraftChange("File second");
    const gate = holdPayloadWrite();
    const submission = handleSendChat(state, undefined, {
      followUpMode: "queue",
      onOutboxAdmitted: () => {
        if (when === "admitted before repaint") {
          expect(state.chatQueue.map((item) => item.text)).toEqual(["Text first", "File second"]);
          clearText();
        }
      },
    });
    onTestFinished(async () => {
      gate.release.resolve();
      await submission;
    });
    await enteredBeforeSettling(gate.entered.promise, submission);
    await state.handleAbortChat({ scope: "session", preserveDraft: true });
    state.chatRunId = null;
    await vi.waitFor(clear);
    expect(displayed()).toEqual([textId]);
    expect(parkedChatQueueRows(state)?.size).toBe(2);
    if (when === "saving") {
      clearText();
      expect(state.chatQueue).toEqual([]);
      expect(parkedChatQueueRows(state)?.size).toBe(1);
    }
    gate.release.resolve();
    expect(await submission).toBe(true);
    await resumeStoredChatOutboxes(state, chatOutboxDrainDependencies);
    const rows = listStoredChatOutboxes(state).flatMap(({ queue }) => queue);
    const file = expectDefined(
      rows.find((item) => item.text === "File second"),
      "stored file",
    );
    expect(file.sendAttempts).toBe(0);
    await expectPayload(state, file, ["data:application/pdf;base64,JVBERi0xLjQK"]);
    const ids = when === "displayed" ? [textId, file.id] : [file.id];
    expect(rows.map((row) => row.id)).toEqual(ids);
    expect(parkedChatQueueRows(state)).toEqual(new Set(ids));
    await vi.waitFor(() => expect(displayed()).toEqual(ids));
    clear().click();
    await vi.waitFor(() => expect(displayed()).toEqual([]));
    expect(parkedChatQueueRows(state)).toBeUndefined();
    expect(listStoredChatOutboxes(state)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  },
);

const waitingDrafts = [
  {
    text: "  Ask @Alex tomorrow  ",
    mentions: [{ profileId: "alex", start: 6, end: 11, access: "read" as const }],
    reply: { messageId: "quote-b", sourceMessageId: "entry-b", text: "Earlier B" },
  },
  {
    text: "  Tell @Sam today ",
    mentions: [{ profileId: "sam", start: 7, end: 11, access: "read" as const }],
    reply: { messageId: "quote-c", sourceMessageId: "entry-c", text: "Earlier C" },
  },
];

function expectedFollowUp({ text, mentions, reply }: (typeof waitingDrafts)[number]) {
  const offset = text.length - text.trimStart().length;
  return {
    message: text.trim(),
    mentions: mentions.map(({ profileId, access, start, end }) => ({
      profileId,
      access,
      start: start - offset,
      end: end - offset,
    })),
    replyToId: reply.sourceMessageId,
  };
}

async function switchWithWaitingDrafts(failPayload = false) {
  const fixture = mountedAdmissionFixture();
  const { original, elsewhere, mountPage, visit } = fixture;
  const page = mountPage(original);
  const { state: source } = await visit(page, original);
  const owner = expectDefined(source.captureComposerRecoveryOwner?.(), "source composer owner");
  expect(owner.resolveOwner()).toBe(source);
  const target = storageTargetForComposer(source);
  const firstStored = new Map<string, string | undefined>();
  onTestFinished(
    subscribeStoredChatOutboxChanges(() => {
      for (const session of Object.values(readStoredOutboxStore(sessionStorage, target).sessions)) {
        for (const item of session.queue ?? []) {
          firstStored.set(item.text, item.sendRunId);
        }
      }
    }),
  );
  const batch = createDeliveryAttachmentBatch();
  source.chatAttachments = batch.attachments;
  source.handleChatDraftChange("With files");
  const gate = holdPayloadWrite(failPayload);
  const submissions = [handleSendChat(source)];
  onTestFinished(async () => {
    gate.release.resolve();
    await Promise.all(submissions);
  });
  await enteredBeforeSettling(gate.entered.promise, submissions[0]!);
  source.chatAttachments = [];
  for (const { text, mentions, reply } of waitingDrafts) {
    source.handleChatDraftChange(text, mentions);
    source.chatReplyTarget = reply;
    submissions.push(handleSendChat(source, undefined, undefined, new MouseEvent("click")));
    expect(source).toMatchObject({ chatMessage: "", chatMentions: [], chatReplyTarget: null });
  }
  source.handleChatDraftChange("A newer draft");
  source.composerDraftChanged?.();
  const { state: other } = await visit(page, elsewhere);
  expect(other.chatMessage).toBe("");
  expect(other.chatMentions ?? []).toEqual([]);
  expect(other.chatReplyTarget).toBeNull();
  expect(other.chatQueue).toEqual([]);
  other.handleChatDraftChange("Other conversation's draft");
  other.composerDraftChanged?.();
  page.remove();
  await vi.waitFor(() => expect(owner.resolveOwner()).toBeUndefined());
  return { ...fixture, source, target, firstStored, batch, gate, submissions };
}

it("admits all four submissions in click order across a pane switch and remount", async () => {
  const { original, send, mountPage, visit, source, firstStored, batch, gate, submissions } =
    await switchWithWaitingDrafts();
  const { pane, state } = await visit(mountPage(original), original);
  expect(state).not.toBe(source);
  expect(state.chatMessage).toBe("A newer draft");
  state.handleChatDraftChange("Fourth input");
  submissions.push(handleSendChat(state, undefined, undefined, new MouseEvent("click")));
  expect(state.chatMessage).toBe("");
  state.handleChatDraftChange("Still composing");
  state.composerDraftChanged?.();
  await vi.waitFor(() => expect(pane.composerElement?.value).toBe("Still composing"));
  expect([...firstStored.keys()]).toEqual([]);
  expect(send).not.toHaveBeenCalled();
  gate.release.resolve();
  expect(await Promise.all(submissions)).toEqual([true, true, true, true]);
  await resumeStoredChatOutboxes(state, chatOutboxDrainDependencies);
  const messages = ["With files", ...waitingDrafts.map(({ text }) => text.trim()), "Fourth input"];
  expect([...firstStored.keys()]).toEqual(messages);
  const wire = send.mock.calls.map(([, params]) => requireRecord(params, "send"));
  expect(wire.map((params) => params.message)).toEqual(messages);
  expect(wire.map((params) => params.idempotencyKey)).toEqual([...firstStored.values()]);
  expect(new Set(wire.map((params) => params.idempotencyKey)).size).toBe(4);
  expect(wire.every((params) => params.sessionKey === original)).toBe(true);
  expect(wire[0]?.attachments).toMatchObject(
    batch.attachments.map(({ fileName, mimeType }, i) => ({
      fileName,
      mimeType,
      content: batch.dataUrls[i]!.split(",")[1],
    })),
  );
  waitingDrafts.forEach((draft, i) => expect(wire[i + 1]).toMatchObject(expectedFollowUp(draft)));
  expect(state.chatMessage).toBe("Still composing");
  expect(listStoredChatOutboxes(state)).toEqual([]);
});

it("parks the replacement pane’s waiting submissions until Resume sends each once", async ({
  signal,
}) => {
  const { original, send, mountPage, visit, firstStored, gate, submissions } =
    await switchWithWaitingDrafts();
  const stoppedPage = mountPage(original);
  const stopped = await visit(stoppedPage, original);
  await stopped.state.handleAbortChat({ scope: "session", preserveDraft: true });
  expect(await withinTest(Promise.all(submissions.slice(1)), signal)).toEqual([true, true]);
  expect(send).not.toHaveBeenCalled();
  stoppedPage.remove();
  const { pane, state } = await visit(mountPage(original), original);
  await resumeStoredChatOutboxes(state, chatOutboxDrainDependencies);
  expect(send).not.toHaveBeenCalled();
  const messages = waitingDrafts.map(({ text }) => text.trim());
  expect([...firstStored.keys()]).toEqual(messages);
  const saved = listStoredChatOutboxes(state).flatMap(({ queue }) => queue);
  expect(saved.map(({ text }) => text)).toEqual(messages);
  expect(state.chatQueue.map(({ id }) => id)).toEqual(saved.map(({ id }) => id));
  expect(new Set(saved.map(({ id }) => id)).size).toBe(messages.length);
  waitingDrafts.forEach((draft, i) => {
    const { message, ...metadata } = expectedFollowUp(draft);
    expect(saved[i]).toMatchObject({
      ...metadata,
      text: message,
      sessionKey: original,
      agentId: "main",
      routingSessionKey: original,
      sendAttempts: 0,
      sendRunId: firstStored.get(message),
    });
  });
  const resume = await vi.waitFor(() =>
    expectDefined(
      pane.querySelector<HTMLButtonElement>("button.chat-queue__resume:not(:disabled)"),
      "Resume",
    ),
  );
  resume.click();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(messages.length));
  await resumeStoredChatOutboxes(state, chatOutboxDrainDependencies);
  const wire = send.mock.calls.map(([, params]) => requireRecord(params, "send"));
  waitingDrafts.forEach((draft, i) => {
    expect(wire[i]).toMatchObject({
      ...expectedFollowUp(draft),
      sessionKey: original,
      idempotencyKey: saved[i]!.sendRunId,
    });
  });
  expect(new Set(wire.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(messages.length);
  expect(parkedChatQueueRows(state)).toBeUndefined();
  gate.release.resolve();
  expect(await submissions[0]).toBe(false);
  expect(send).toHaveBeenCalledTimes(messages.length);
  expect(listStoredChatOutboxes(state)).toEqual([]);
  expect(state.chatMessage).toBe("A newer draft");
});

it.for(["Resume", "Clear paused", "failed write"] as const)(
  "applies %s to stopped follow-ups without bypassing pending admission",
  async (action, { signal }) => {
    const { original, send, mountPage, visit, gate, submissions, target, firstStored } =
      await switchWithWaitingDrafts();
    const { state, pane } = await visit(mountPage(original), original);
    if (action === "failed write") {
      const write = sessionStorage.setItem.bind(sessionStorage);
      vi.spyOn(sessionStorage, "setItem").mockImplementation((key, value) => {
        if (key === target.key && value.includes('"sendRunId"')) {
          throw new DOMException("write failed", "QuotaExceededError");
        }
        write(key, value);
      });
    }
    const stopping = state.handleAbortChat({ scope: "session", preserveDraft: true });
    expect(send).not.toHaveBeenCalled();
    expect([...firstStored.keys()]).toEqual([]);
    if (action === "Resume") {
      resumeChatQueue(state);
    }
    await stopping;
    const accepted = action !== "failed write";
    expect(await withinTest(Promise.all(submissions.slice(1)), signal)).toEqual([
      accepted,
      accepted,
    ]);
    const messages = waitingDrafts.map(({ text }) => text.trim());
    if (action === "Resume") {
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(messages.length));
      expect(send.mock.calls.map(([, params]) => requireRecord(params, "send").message)).toEqual(
        messages,
      );
    } else {
      if (action === "Clear paused") {
        const clear = await vi.waitFor(() => {
          expect(pane.querySelectorAll("[data-chat-queue-item]")).toHaveLength(messages.length);
          return within(pane).getByRole("button", { name: "Clear paused messages" });
        });
        clear.click();
      }
      await resumeStoredChatOutboxes(state, chatOutboxDrainDependencies);
      expect(send).not.toHaveBeenCalled();
      expect(state.chatQueue.map(({ text, sendState }) => [text, sendState])).toEqual(
        action === "failed write" ? messages.map((text) => [text, "failed"]) : [],
      );
      const ids = state.chatQueue.map(({ id }) => id);
      expect([...(parkedChatQueueRows(state) ?? [])]).toEqual(ids);
      for (const id of ids) {
        state.removeQueuedMessage(id, "discard");
      }
      expect(parkedChatQueueRows(state)).toBeUndefined();
      resumeChatQueue(state);
      await resumeStoredChatOutboxes(state, chatOutboxDrainDependencies);
      expect(state.chatQueue).toEqual([]);
      expect(send).not.toHaveBeenCalled();
    }
    expect(parkedChatQueueRows(state)).toBeUndefined();
    gate.release.resolve();
    expect(await submissions[0]).toBe(false);
    expect(send).toHaveBeenCalledTimes(action === "Resume" ? messages.length : 0);
    expect(listStoredChatOutboxes(state)).toEqual([]);
    expect(state.chatMessage).toBe("A newer draft");
  },
);

it.for([
  ["confirm", "before"],
  ["confirm", "after"],
  ["confirm", "in-place"],
  ["reject", "before"],
  ["reject", "after"],
  ["reject", "in-place"],
  ["new draft", "after"],
  ["missing", "before"],
] as const)(
  "settles the original picker on unverified paused PDF: %s %s verification",
  async ([outcome, timing], { signal }) => {
    const sessionKey = "agent:main:paused-picker";
    const caption = "Review the PDF";
    const picker = createDeferred<boolean>();
    const send = vi.fn((params: unknown) => ({
      runId: requireRecord(params, "send").idempotencyKey,
      status: "ok",
      messageSeq: 1,
    }));
    const { host } = admissionFixture(caption, {
      connected: true,
      sessionKey,
      chatRunId: "active-run",
      chatFollowUpMode: "queue",
      chatAttachments: [createStagedAttachment("picker-pdf")],
      pendingSettingsPatches: { [sessionKey]: picker.promise },
      requestHandlers: {
        "sessions.abort": { status: "aborted" },
        "chat.history": idleChatHistory(sessionKey),
        "chat.send": send,
      },
    });
    const owner = chatOutboxOwner(host);
    onTestFinished(owner.subscribe(host));
    const selection = expectDefined(getPendingChatPickerPatch(host, sessionKey), "picker");
    const gate = holdPayloadWrite();
    const sending = handleSendChat(host);
    onTestFinished(async () => {
      gate.release.resolve();
      picker.resolve(false);
      await sending;
    });
    await enteredBeforeSettling(gate.entered.promise, sending);
    await handleAbortChat(host, { scope: "session", preserveDraft: true });
    host.chatRunId = null;
    const parked = [...(parkedChatQueueRows(host) ?? [])];
    expect(parked).toHaveLength(1);
    const recover = interruptQueueReadback(host, caption, outcome === "missing");
    gate.release.resolve();
    expect(await withinTest(sending, signal)).toBe(false);
    if (timing !== "in-place") {
      resumeChatQueue(host);
      expect([...(parkedChatQueueRows(host) ?? [])]).toEqual(parked);
      expect(host.chatMessage).toBe(caption);
      expect(await handleSendChat(host)).toBe(false);
    }
    const settlePicker = async () => {
      const confirmed = outcome === "confirm" || outcome === "missing";
      picker.resolve(confirmed);
      expect(await withinTest(selection, signal)).toBe(confirmed);
    };
    if (timing === "before") {
      await settlePicker();
    }
    recover();
    const stored = () => listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
    const [original] = stored();
    if (timing === "in-place") {
      expect(host.chatMessage).toBe(caption);
      await settlePicker();
      await vi.waitFor(() => {
        if (outcome === "confirm") {
          expect(displayedPausedIds(host)).toEqual(parked);
        } else {
          expect(host.chatError).toBe(INTERRUPTED_SETTINGS_WAIT_ERROR);
        }
      });
    } else {
      host.sessionKey = "agent:main:other";
      owner.syncHost(host);
      expect(host.chatMessage).toBe(caption);
      host.sessionKey = sessionKey;
      owner.syncHost(host);
    }
    expect(send).not.toHaveBeenCalled();
    expect(outboxPayloadStore.writeOutboxPayload).toHaveBeenCalledOnce();
    if (outcome === "missing") {
      expect(parkedChatQueueRows(host)).toBeUndefined();
      expect(host.chatMessage).toBe(caption);
      expect(host.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([
        "data:application/pdf;base64,JVBERi0xLjQK",
      ]);
      expect(stored()).toEqual([]);
      expect(host.chatQueue).toEqual([]);
      return;
    }
    expect(original).toMatchObject({
      id: parked[0],
      sendAttempts: 0,
      sendRunId: expect.any(String),
    });
    if (timing !== "in-place" || outcome === "confirm") {
      expect(host.chatMessage).toBe("");
    }
    if (timing === "after") {
      if (outcome === "new draft") {
        handleChatDraftChange(host, "Newer draft");
      }
      resumeChatQueue(host);
      await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
      expect(send).not.toHaveBeenCalled();
      expect(host.chatQueue[0]?.sendState).toBe("waiting-model");
      await settlePicker();
    }
    if (outcome === "new draft") {
      await vi.waitFor(() =>
        expect(host.chatQueue).toMatchObject([
          {
            id: parked[0],
            sendState: "failed",
            sendError: INTERRUPTED_SETTINGS_WAIT_ERROR,
            sendAttempts: 0,
          },
        ]),
      );
      expect(send).not.toHaveBeenCalled();
      await retryQueuedChatMessage(host, parked[0]!, { source: "user" });
      expect(host.chatMessage).toBe("Newer draft");
      expect(send.mock.calls[0]?.[0]).toMatchObject({
        message: caption,
        attachments: [{ fileName: "brief.pdf", content: "JVBERi0xLjQK" }],
      });
    } else if (outcome === "reject") {
      await vi.waitFor(() => expect(host.chatMessage).toBe(caption));
      expect(host.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([
        "data:application/pdf;base64,JVBERi0xLjQK",
      ]);
      expect(host.chatError).toBe(INTERRUPTED_SETTINGS_WAIT_ERROR);
      expect(send).not.toHaveBeenCalled();
    } else {
      if (timing !== "after") {
        await vi.waitFor(() => expect(displayedPausedIds(host)).toEqual(parked));
        expect(host.chatAttachments).toEqual([]);
        expect(send).not.toHaveBeenCalled();
        resumeChatQueue(host);
      }
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      expect(send.mock.calls[0]?.[0]).toMatchObject({
        sessionKey,
        message: caption,
        idempotencyKey: original?.sendRunId,
        attachments: [{ fileName: "brief.pdf", content: "JVBERi0xLjQK" }],
      });
    }
    await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
    expect(send).toHaveBeenCalledTimes(outcome === "reject" ? 0 : 1);
    expect(stored()).toEqual([]);
    expect(parkedChatQueueRows(host)).toBeUndefined();
  },
);

it.for(["confirm", "reject", "clear", "remove"] as const)(
  "settles the model change for a stopped follow-up behind an attachment (%s)",
  async (outcome, { signal }) => {
    const sessionKey = "agent:main:parked-model";
    const draft = "  Send after the file  ";
    const picker = createDeferred<boolean>();
    const dispatched = createDeferred();
    const send = vi.fn((params: unknown) => {
      dispatched.resolve();
      return { runId: requireRecord(params, "send").idempotencyKey, status: "ok", messageSeq: 1 };
    });
    const { host } = admissionFixture("With files", {
      connected: true,
      sessionKey,
      pendingSettingsPatches: { [sessionKey]: picker.promise },
      requestHandlers: {
        "sessions.abort": { status: "aborted" },
        "chat.history": idleChatHistory(sessionKey),
        "chat.send": send,
      },
    });
    const gate = holdPayloadWrite();
    const file = handleSendChat(host);
    let followUp: ReturnType<typeof handleSendChat> | undefined;
    try {
      await enteredBeforeSettling(gate.entered.promise, file);
      host.chatAttachments = [];
      handleChatDraftChange(host, draft);
      const admitted = createDeferred<string>();
      followUp = handleSendChat(host, undefined, {
        onOutboxAdmitted: ({ runId }) => admitted.resolve(runId),
      });
      expect(host.chatMessage).toBe("");
      await handleAbortChat(host, { scope: "session", preserveDraft: true });
      const runId = await withinTest(admitted.promise, signal);
      const item = expectDefined(host.chatQueue[0], "parked follow-up");
      expect(item).toMatchObject({
        text: draft.trim(),
        sendRunId: runId,
        sendState: "waiting-model",
      });
      expect(parkedChatQueueRows(host)?.has(item.id)).toBe(true);
      const stored = () => listStoredChatOutboxes(host).flatMap(({ queue }) => queue);
      expect(stored()).toMatchObject([{ id: item.id, sendRunId: runId, sendAttempts: 0 }]);
      expect(send).not.toHaveBeenCalled();
      if (outcome === "clear") {
        expect(displayedPausedIds(host)).toEqual([]);
      } else if (outcome === "remove") {
        expect(removeQueuedMessage(host, item.id, { discard: true })).toBe("removed");
        expect(stored()).toEqual([]);
      }
      picker.resolve(outcome === "confirm" || outcome === "clear");
      expect(await followUp).toBe(outcome === "confirm" || outcome === "clear");
      if (outcome === "clear") {
        expect(displayedPausedIds(host)).toEqual([item.id]);
        clearChatQueue(host, [item.id]);
        expect(stored()).toEqual([]);
      }
      await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
      expect(send).not.toHaveBeenCalled();
      if (outcome === "confirm") {
        expect(stored()).toMatchObject([
          { id: item.id, sendState: "waiting-idle", sendAttempts: 0 },
        ]);
        expect(parkedChatQueueRows(host)?.has(item.id)).toBe(true);
      } else {
        expect(host.chatQueue).toEqual([]);
        expect(stored()).toEqual([]);
      }
      expect(host.chatMessage).toBe(outcome === "reject" ? draft : "");
      if (outcome === "reject") {
        expect(host.chatError).toBe(INTERRUPTED_SETTINGS_WAIT_ERROR);
      }
      resumeChatQueue(host);
      if (outcome === "confirm") {
        await withinTest(dispatched.promise, signal);
      }
      await resumeStoredChatOutboxes(host, chatOutboxDrainDependencies);
      gate.release.resolve();
      expect(await file).toBe(false);
      expect(send).toHaveBeenCalledTimes(outcome === "confirm" ? 1 : 0);
      if (outcome === "confirm") {
        expect(send.mock.calls[0]?.[0]).toMatchObject({
          message: draft.trim(),
          sessionKey,
          idempotencyKey: runId,
        });
      }
      expect(stored()).toEqual([]);
      expect(parkedChatQueueRows(host)).toBeUndefined();
    } finally {
      picker.resolve(false);
      gate.release.resolve();
      await Promise.all([file, followUp]);
    }
  },
);

function prepareFailedTranscript() {
  installTranscriptDomMocks();
  onTestFinished(resetTranscriptTestDom);
  return async (pane: HTMLElement) => {
    const thread = await vi.waitFor(() =>
      expectDefined(pane.querySelector(".chat-thread"), "transcript viewport"),
    );
    emitTranscriptResize(thread, 800, 600);
  };
}

it.for(["replacement", "detached", "hidden", "returned"] as const)(
  "honors only the presented pane's Retry during a resumed PDF reply: %s pane clicks",
  async (clickIn, { signal }) => {
    const sizeTranscript = prepareFailedTranscript();
    const { original, elsewhere, mountPage, visit, send } = mountedAdmissionFixture();
    const page = mountPage(original);
    const first = await visit(page, original);
    const source = first.state;
    const client = expectDefined(source.client, "connected client");
    const owner = expectDefined(source.captureComposerRecoveryOwner?.(), "source composer owner");
    const sessionId = `id-${original}`;
    await vi.waitFor(() => expect(source.currentSessionId).toBe(sessionId));
    source.chatRunId = "active-run";
    source.chatAttachments = [createStagedAttachment("queued-pdf")];
    source.handleChatDraftChange("First PDF");
    expect(await handleSendChat(source, undefined, { followUpMode: "queue" })).toBe(true);
    const pdf = expectDefined(source.chatQueue[0], "queued PDF");
    await source.handleAbortChat({ scope: "session", preserveDraft: true });
    source.chatRunId = null;
    expect(parkedChatQueueRows(source)).toContain(pdf.id);
    const held = {
      id: "stopped-text",
      text: "Offline follow-up",
      createdAt: (pdf.orderKey ?? pdf.createdAt) + 1,
      routingSessionKey: original,
      sessionId,
      expectedLeafEntryId: "anchor",
      offlineTarget: "guarded",
      sendRunId: crypto.randomUUID(),
      sendState: "held",
      sendAttempts: 1,
      retryAbortedAttempt: crypto.randomUUID(),
    } as const;
    const admission = captureChatOutboxAdmission(source, original);
    expect(admitStoredChatComposerQueueItemResult(source, admission, held)).toBe("admitted");
    send.mockImplementation((_method, params) => ({
      runId: requireRecord(params, "send").idempotencyKey,
      status: "started",
    }));
    resumeChatQueue(source);
    await resumeStoredChatOutboxes(source, chatOutboxDrainDependencies);
    const runId = expectDefined(pdf.sendRunId, "PDF run");
    expect(source.chatRunId).toBe(runId);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[1]).toMatchObject({
      sessionKey: original,
      message: "First PDF",
      idempotencyKey: runId,
      attachments: [{ fileName: "brief.pdf", content: "JVBERi0xLjQK" }],
    });
    const clickRetry = async ({ pane, state }: MountedAdmissionPane) => {
      await sizeTranscript(pane);
      const retry = vi.spyOn(state, "retryQueuedChatMessage");
      const button = await vi.waitFor(() =>
        within(pane).getByRole("button", { name: "Retry queued message" }),
      );
      button.click();
      expect(retry).toHaveBeenCalledExactlyOnceWith(held.id);
      const call = expectDefined(retry.mock.results[0], "Retry click");
      if (call.type === "throw") {
        throw call.value;
      }
      await vi.dynamicImportSettled();
      await resumeStoredChatOutboxes(state, chatOutboxDrainDependencies);
      expect(state.chatRunId).toBe(runId);
      expect(state.chatQueue).toMatchObject([held]);
      expect(send).toHaveBeenCalledOnce();
      return { completion: expectDefined(call.value, "Retry completion") };
    };
    source.handleChatDraftChange("Keep drafting");
    source.composerDraftChanged?.();
    await vi.waitFor(() => expect(first.pane.composerElement?.value).toBe("Keep drafting"));
    const old = clickIn === "replacement" ? undefined : await clickRetry(first);
    const retained = clickIn === "hidden" || clickIn === "returned";
    let next: MountedAdmissionPane;
    if (retained) {
      const unrelated = chatOutboxOwner(source).admissions.beginRequest(
        source,
        { sessionKey: original },
        "unrelated-send",
      );
      onTestFinished(unrelated.release);
      await visit(page, elsewhere);
      await vi.waitFor(() => expect(first.pane.presented).toBe(false));
      expect(first.pane.isConnected).toBe(true);
      expect(unrelated.signal.aborted).toBe(false);
      expect(source.sessionKey).toBe(original);
      expect(source.chatRunId).toBe(runId);
      next = clickIn === "returned" ? await visit(page, original) : first;
      expect(next.pane).toBe(first.pane);
      expect(next.state).toBe(source);
    } else {
      page.remove();
      await vi.waitFor(() => expect(owner.resolveOwner()).toBeUndefined());
      expect(first.pane.isConnected).toBe(false);
      if (old) {
        await withinTest(old.completion, signal);
      }
      next = await visit(mountPage(original), original);
      expect(next.state).not.toBe(source);
    }
    const { pane, state } = next;
    expect(state.client).toBe(client);
    await vi.waitFor(() => expect(state.currentSessionId).toBe(sessionId));
    handleChatGatewayEvent(state, {
      state: "delta",
      runId,
      sessionKey: original,
      message: { role: "assistant", content: "Reading the PDF" },
    });
    if (clickIn === "hidden") {
      expect(pane.presented).toBe(false);
      expect(state.chatMessage).toBe("Keep drafting");
    } else {
      await vi.waitFor(() => expect(pane.composerElement?.value).toBe("Keep drafting"));
    }
    const fresh = clickIn === "replacement" ? await clickRetry(next) : undefined;
    handleChatGatewayEvent(state, {
      state: "final",
      runId,
      sessionKey: original,
      message: { role: "assistant", content: "PDF read" },
    });
    const idle = () =>
      resumeStoredChatOutboxes(state, chatOutboxDrainDependencies, {
        type: "event",
        event: "sessions.changed",
        payload: { sessionKey: original, hasActiveRun: false },
      });
    await withinTest(Promise.all([idle(), idle(), fresh?.completion, old?.completion]), signal);
    if (retained) {
      expect(send).toHaveBeenCalledOnce();
      expect(listStoredChatOutboxes(state)[0]?.queue).toMatchObject([held]);
      const returned = await visit(page, original);
      expect(returned.pane).toBe(first.pane);
      expect(returned.state).toBe(source);
      await sizeTranscript(pane);
      const retry = await vi.waitFor(() =>
        within(pane).getByRole("button", { name: "Retry queued message" }),
      );
      expect(send).toHaveBeenCalledOnce();
      retry.click();
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      await idle();
    }
    if (clickIn === "replacement" || retained) {
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1]?.[1]).toMatchObject({
        sessionKey: original,
        message: held.text,
        idempotencyKey: held.sendRunId,
        expectedSessionId: sessionId,
        expectedLeafEntryId: held.expectedLeafEntryId,
        retryAbortedAttempt: held.retryAbortedAttempt,
        requireIdle: true,
      });
      expect(listStoredChatOutboxes(state)).toEqual([]);
    } else {
      expect(send).toHaveBeenCalledOnce();
      expect(listStoredChatOutboxes(state)[0]?.queue).toMatchObject([held]);
    }
    expect(pane.composerElement?.value).toBe("Keep drafting");
  },
);

async function failedWaitingSubmissionsFixture() {
  const sizeTranscript = prepareFailedTranscript();
  const fixture = await switchWithWaitingDrafts(true);
  const { target, gate, submissions, send } = fixture;
  const failures = new Map<string, { id: unknown; sendRunId: unknown }>();
  const write = sessionStorage.setItem.bind(sessionStorage);
  const fault = vi.spyOn(sessionStorage, "setItem").mockImplementation((key, value) => {
    if (key === target.key) {
      const store = requireRecord(JSON.parse(value), "outbox write");
      for (const session of Object.values(requireRecord(store.sessions, "sessions"))) {
        const { queue } = requireRecord(session, "session");
        for (const item of Array.isArray(queue) ? queue : []) {
          const row = requireRecord(item, "queued input");
          const draft = waitingDrafts.find(({ text }) => row.text === text.trim());
          if (draft) {
            failures.set(draft.text, { id: row.id, sendRunId: row.sendRunId });
            throw new DOMException("quota exceeded", "QuotaExceededError");
          }
        }
      }
    }
    write(key, value);
  });
  gate.release.resolve();
  expect(await Promise.all(submissions)).toEqual([false, false, false]);
  fault.mockRestore();
  expect([...failures.keys()]).toEqual(waitingDrafts.map(({ text }) => text));
  expect(send).not.toHaveBeenCalled();
  return { ...fixture, failures, sizeTranscript };
}

it("keeps Discard available for failed waiting submissions in a read-only transcript", async () => {
  const { original, context, mountPage, visit, sizeTranscript } =
    await failedWaitingSubmissionsFixture();
  const snapshot = context.gateway.snapshot;
  const hello = expectDefined(snapshot.hello, "connected gateway");
  const readOnly = vi.spyOn(context.gateway, "snapshot", "get").mockReturnValue({
    ...snapshot,
    hello: { ...hello, auth: { ...hello.auth, scopes: ["operator.read"] } },
  });
  const page = mountPage(original);
  try {
    const { pane: viewer } = await visit(page, original);
    await sizeTranscript(viewer);
    const viewerControls = within(viewer);
    await vi.waitFor(() => {
      expect(viewerControls.getAllByRole("button", { name: "Discard" })).toHaveLength(3);
    });
  } finally {
    page.remove();
    readOnly.mockRestore();
  }
});

it("recovers two failed waiting submissions separately without replacing a newer draft", async () => {
  const { original, elsewhere, send, mountPage, visit, context, batch, failures, sizeTranscript } =
    await failedWaitingSubmissionsFixture();
  const account = vi
    .spyOn(expectDefined(context.gateway.snapshot.client, "client"), "recoveryScope", "get")
    .mockReturnValue("different-account");
  const foreign = mountPage(original);
  try {
    const { state } = await visit(foreign, original);
    expect(state.chatMessage).toBe("");
    expect(state.chatMentions ?? []).toEqual([]);
    expect(state.chatReplyTarget).toBeNull();
    expect(state.chatQueue).toEqual([]);
  } finally {
    foreign.remove();
    await Promise.resolve();
    account.mockRestore();
  }
  const page = mountPage(elsewhere);
  const { state: other } = await visit(page, elsewhere);
  expect(other.chatMessage).toBe("Other conversation's draft");
  expect(other.chatQueue).toEqual([]);
  const { pane, state } = await visit(page, original);
  const controls = within(pane);
  const expectNewerDraft = () => {
    expect(pane.presented).toBe(true);
    expect(controls.getByRole("textbox", { name: "Chat composer" })).toBe(pane.composerElement);
    expect(pane.composerElement?.value).toBe("A newer draft");
    expect(state.chatMessage).toBe("A newer draft");
    expect(state.chatMentions ?? []).toEqual([]);
    expect(state.chatReplyTarget).toBeNull();
  };
  await vi.waitFor(expectNewerDraft);
  expect(state.chatQueue.map(({ text }) => text)).toEqual([
    "With files",
    ...waitingDrafts.map(({ text }) => text.trim()),
  ]);
  const head = state.chatQueue[0]!;
  expect(head.sendState).toBe("failed");
  expect(head.attachments?.map(getChatAttachmentDataUrl)).toEqual(batch.dataUrls);
  chatOutboxOwner(state).update(state, [
    { id: head.id, update: (item) => ({ ...item, sendAttempts: 1 }) },
  ]);
  await sizeTranscript(pane);
  await vi.waitFor(() => {
    expect(controls.getByRole("button", { name: "Retry queued message 1 of 3" })).toBeDefined();
  });
  state.removeQueuedMessage(head.id, "discard");
  const rows = [...state.chatQueue];
  expect(rows.map(({ text, sendState }) => [text, sendState])).toEqual(
    waitingDrafts.map(({ text }) => [text.trim(), "failed"]),
  );
  expect(rows.map(({ id, sendRunId }) => ({ id, sendRunId }))).toEqual([...failures.values()]);
  expect(new Set(rows.map(({ sendRunId }) => sendRunId)).size).toBe(2);
  for (const [i, { text, mentions, reply }] of waitingDrafts.entries()) {
    const row = rows[i]!;
    state.editQueuedChatMessage(row.id);
    expect(state.chatQueuedEdit).toMatchObject({
      id: row.id,
      draftText: text,
      mentions,
      replyToId: reply.sourceMessageId,
      replyTarget: reply,
    });
    state.cancelQueuedChatMessageEdit();
    await vi.waitFor(() => {
      expect(state.chatQueuedEdit).toBeNull();
      expectNewerDraft();
    });
  }
  state.removeQueuedMessage(rows[0]!.id, "discard");
  expect(state.chatQueue.map(({ id }) => id)).toEqual([rows[1]!.id]);
  await resumeStoredChatOutboxes(state, chatOutboxDrainDependencies);
  expect(send).not.toHaveBeenCalled();
  state.editQueuedChatMessage(rows[1]!.id);
  await state.retryQueuedChatMessage(rows[1]!.id);
  expect(state.chatError).toBe(QUEUED_MESSAGE_RETRY_CONFLICT_ERROR);
  state.removeQueuedMessage(rows[1]!.id, "discard");
  expect(state.chatError).toBe(QUEUED_MESSAGE_REMOVAL_CONFLICT_ERROR);
  expect(state.chatQueue.map(({ id, sendState }) => [id, sendState])).toEqual([
    [rows[1]!.id, "failed"],
  ]);
  expect(send).not.toHaveBeenCalled();
  state.cancelQueuedChatMessageEdit();
  state.removeQueuedMessage(rows[1]!.id, "discard");
  expect(state.chatQueue).toEqual([]);
  expect(listStoredChatOutboxes(state)).toEqual([]);
  expect(chatOutboxOwner(state).allItems(state)).toEqual([]);
  expectNewerDraft();
});

it("retries a failed follow-up with its folded paste and PDF exactly once", async () => {
  const { original, send, mountPage, visit } = mountedAdmissionFixture([], true);
  const { pane, state } = await visit(mountPage(original), original);
  const gate = holdPayloadWrite();
  state.chatAttachments = [createStagedAttachment("pending-pdf")];
  state.handleChatDraftChange("First file");
  const submissions = [handleSendChat(state)];
  onTestFinished(async () => {
    gate.release.resolve();
    await Promise.all(submissions);
  });
  await enteredBeforeSettling(gate.entered.promise, submissions[0]!);

  const pasted = "  Original line\n" + "Remove this line\n".repeat(70) + "End of the note  ";
  const pdf = createStagedAttachment("follow-up-pdf");
  const { text, mentions, reply } = waitingDrafts[1]!;
  state.chatAttachments = [pdf];
  state.handleChatDraftChange(text, mentions);
  state.chatReplyTarget = reply;
  const input = await vi.waitFor(() => {
    const field = expectDefined(pane.composerElement, "follow-up composer");
    expect(field.value).toBe(text);
    return field;
  });
  input.setSelectionRange(text.length, text.length);
  expect(input.dispatchEvent(createPasteEvent(pasted))).toBe(false);
  const card = expectDefined(
    state.chatAttachments.find((item) => item.origin === "paste"),
    "paste card",
  );
  onTestFinished(() => releaseChatAttachmentPayloads([card]));
  const folded = text.trimEnd() + "\n\n" + pasted;
  submissions.push(handleSendChat(state));
  await vi.waitFor(() => expect(state.chatMessage).toBe(""));
  expect(getChatAttachmentDataUrl(card)).toBeNull();
  state.handleChatDraftChange("A newer draft");
  const target = storageTargetForComposer(state);
  const write = sessionStorage.setItem.bind(sessionStorage);
  const fault = vi.spyOn(sessionStorage, "setItem").mockImplementation((key, value) => {
    if (key === target.key && value.includes('"text":' + JSON.stringify(folded.trim()))) {
      throw new DOMException("Metadata unavailable", "QuotaExceededError");
    }
    write(key, value);
  });
  gate.release.resolve();
  expect(await Promise.all(submissions)).toEqual([true, false]);
  fault.mockRestore();
  expect(send.mock.calls.map(([, params]) => requireRecord(params, "send").message)).toEqual([
    "First file",
  ]);

  const failed = expectDefined(state.chatQueue[0], "failed follow-up");
  expect(failed).toMatchObject({ text: folded.trim(), sendState: "failed" });
  const draft = expectDefined(chatOutboxOwner(state).failedDraft(failed.id), "retained input");
  expect(draft).toMatchObject({ draftText: folded, mentions, replyTarget: reply });
  expect(draft.attachments.map((item) => item.id)).toEqual([pdf.id]);
  expect(draft.attachments.map(getChatAttachmentDataUrl)).toEqual([
    "data:application/pdf;base64,JVBERi0xLjQK",
  ]);
  const editorBeforeRetry = state.chatQueuedEdit;
  expect(activeQueuedMessageEdit(state)).toBeNull();
  await state.retryQueuedChatMessage(failed.id);
  await resumeStoredChatOutboxes(state, chatOutboxDrainDependencies);
  const wire = send.mock.calls.map(([, params]) => requireRecord(params, "send"));
  expect(wire.map(({ message }) => message)).toEqual(["First file", folded.trim()]);
  expect(wire[1]).toMatchObject({
    sessionKey: original,
    mentions: [{ profileId: "sam", access: "read", start: 5, end: 9 }],
    replyToId: "entry-c",
    attachments: [{ fileName: "brief.pdf", mimeType: "application/pdf", content: "JVBERi0xLjQK" }],
  });
  expect(state.chatQueue).toEqual([]);
  expect(state.chatQueuedEdit).toBe(editorBeforeRetry);
  expect(activeQueuedMessageEdit(state)).toBeNull();
  expect(listStoredChatOutboxes(state)).toEqual([]);
  expect(pane.composerElement?.value).toBe("A newer draft");
});

it("distinguishes Retry controls for two account-switched messages and retries each original input", async () => {
  const { original, send, mountPage, visit, context, gate, submissions } =
    await switchWithWaitingDrafts();
  const account = vi
    .spyOn(expectDefined(context.gateway.snapshot.client, "client"), "recoveryScope", "get")
    .mockReturnValue("different-account");
  const foreign = mountPage(original);
  try {
    const { state } = await visit(foreign, original);
    gate.release.resolve();
    expect(await Promise.all(submissions)).toEqual([false, false, false]);
    expect(state.chatQueue).toEqual([]);
    expect(state.chatMessage).toBe("");
    expect(send).not.toHaveBeenCalled();
  } finally {
    foreign.remove();
    await Promise.resolve();
    account.mockRestore();
  }
  const { pane, state } = await visit(mountPage(original), original);
  await vi.waitFor(() => expect(pane.transcriptReady).toBe(true));
  const rows = waitingDrafts.map((draft) => {
    const matches = state.chatQueue.filter((item) => item.text === draft.text.trim());
    expect(matches).toHaveLength(1);
    const row = expectDefined(matches[0], "original account's waiting input");
    expect(row.sendState).toBe("failed");
    return row;
  });
  const wanted = rows.map(({ id }) => id);
  for (const item of state.chatQueue.filter((candidate) => !wanted.includes(candidate.id))) {
    state.removeQueuedMessage(item.id, "discard");
  }
  expect(state.chatQueue.map(({ id }) => id)).toEqual(wanted);
  const projectedStatuses = () =>
    buildChatItems({
      paneId: pane.paneId,
      sessionKey: state.sessionKey,
      runId: state.chatRunId,
      messages: state.chatMessages,
      queue: state.chatQueue,
      toolMessages: state.chatToolMessages ?? [],
      streamSegments: state.chatStreamSegments ?? [],
      stream: state.chatStream,
      streamStartedAt: state.chatStreamStartedAt,
      showToolCalls: true,
    })
      .flatMap(chatItemGroups)
      .flatMap(({ messages }) =>
        messages.map(({ message }) => readPendingSendStatus(message, "footer")),
      )
      .filter((entry): entry is NonNullable<typeof entry> => entry?.state === "failed");
  const snapshot = () => ({
    statuses: projectedStatuses(),
    retryPositions: chatQueueRetryPositions(state.chatQueue),
  });
  const [view, setView] = createSignal(snapshot());
  expect(view().statuses.map((entry) => entry.id)).toEqual(wanted);
  const retries: Promise<void>[] = [];
  const recovery = mountSolid(() =>
    rows.map((row) =>
      createComponent(ChatSendStatus, {
        get status() {
          return view().statuses.find((entry) => entry.id === row.id) ?? null;
        },
        actions: {
          connected: state.connected,
          get retryPositions() {
            return view().retryPositions;
          },
          onRetryQueuedMessage: (id) => {
            retries.push(state.retryQueuedChatMessage(id));
          },
        },
      }),
    ),
  );
  onTestFinished(recovery.unmount);
  flush();
  const controls = [1, 2].map((position) =>
    recovery.getByRole("button", { name: `Retry queued message ${position} of 2` }),
  );
  expect(controls[0]).not.toBe(controls[1]);
  for (const control of controls) {
    expect(control.textContent?.trim()).toBe("Retry");
    expect(
      control.closest('.chat-send-status[data-send-state="failed"]')?.getAttribute("title"),
    ).toBe("Couldn’t send your message. Try again.");
  }
  expect(send).not.toHaveBeenCalled();
  for (const [index, draft] of waitingDrafts.entries()) {
    const control =
      index === 0 ? controls[0]! : recovery.getByRole("button", { name: "Retry queued message" });
    control.click();
    expect(retries).toHaveLength(index + 1);
    await expectDefined(retries[index], "rendered Retry started delivery");
    expect(send).toHaveBeenCalledTimes(index + 1);
    expect(state.chatQueue.map(({ id }) => id)).toEqual(wanted.slice(index + 1));
    expect(send.mock.calls[index]?.[1]).toMatchObject({
      sessionKey: original,
      ...expectedFollowUp(draft),
    });
    expect(chatOutboxOwner(state).hasVolatile(state, wanted[index]!)).toBe(false);
    expect(state.chatMessage).toBe("A newer draft");
    setView(snapshot());
    flush();
  }
  expect(recovery.queryAllByRole("button")).toHaveLength(0);
  expect(listStoredChatOutboxes(state)).toEqual([]);
  expect(chatOutboxOwner(state).allItems(state)).toEqual([]);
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
  const secondWrite = holdPayloadWrite();
  const click = () => handleSendChat(host, undefined, undefined, new MouseEvent("click"));
  const first = click();
  let second: ReturnType<typeof click> | undefined;
  try {
    await enteredBeforeSettling(gate.entered.promise, first);
    host.chatReplyTarget = { messageId: "quote", sourceMessageId: "entry", text: "Quote" };
    second = click();
    await enteredBeforeSettling(secondWrite.entered.promise, second);
    secondWrite.release.resolve();
    await secondWrite.finished.promise;
    expect(listStoredChatOutboxes(host)).toEqual([]);
  } finally {
    gate.release.resolve();
    secondWrite.release.resolve();
    await Promise.all([first, second]);
  }
  expect(await second).toBe(true);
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
        if (changedOwner === "same-account reconnect") {
          await secondGate.finished.promise;
          expect(listStoredChatOutboxes(host)).toEqual([]);
        } else {
          await current;
        }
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

it.each(["first", "waiting"] as const)(
  "keeps the %s failed attachment in the live composer only, including after its sibling admits",
  async (failed) => {
    const { host, dataUrls } = admissionFixture("First caption");
    const firstWrite = holdPayloadWrite(failed === "first");
    const secondWrite = holdPayloadWrite(failed === "waiting");
    const first = handleSendChat(host);
    let second: ReturnType<typeof handleSendChat> | undefined;
    const failedCaption = failed === "first" ? "First caption" : "Second caption";
    const admittedCaption = failed === "first" ? "Second caption" : "First caption";
    try {
      await enteredBeforeSettling(firstWrite.entered.promise, first);
      host.chatMessage = "Second caption";
      second = handleSendChat(host);
      await enteredBeforeSettling(secondWrite.entered.promise, second);
      host.chatMessage = failedCaption;
      firstWrite.release.resolve();
      expect(await first).toBe(failed !== "first");
    } finally {
      firstWrite.release.resolve();
      secondWrite.release.resolve();
      await Promise.all([first, second]);
    }
    expect(await second).toBe(failed !== "waiting");
    expect(host.chatMessage).toBe(failedCaption);
    expect(host.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(dataUrls);
    const [admitted] = host.chatQueue;
    expect(host.chatQueue.map(({ text }) => text)).toEqual([admittedCaption]);
    const owner = chatOutboxOwner(host);
    expect(owner.allItems(host).map(({ id }) => id)).toEqual([admitted!.id]);
    expect(owner.hasVolatile(host, admitted!.id)).toBe(false);
    await expectPayload(host, admitted, dataUrls);
  },
);

it.each(["caption", "reply", "mentions", "file", "goal", "detached"] as const)(
  "keeps the original failed attachment apart from a matching or displaced draft (%s)",
  async (change) => {
    const { text, mentions, reply } = waitingDrafts[0]!;
    const { host, attachments, dataUrls } = admissionFixture(text, {
      chatMentions: mentions,
      chatReplyTarget: reply,
    });
    const owner = chatOutboxOwner(host);
    const gate = holdPayloadWrite(change !== "goal");
    const first =
      change === "detached"
        ? handleSendChat(host, text, {
            attachmentsOverride: attachments,
            mentionsOverride: mentions,
          })
        : handleSendChat(host);
    let next: ReturnType<typeof handleSendChat> | undefined;
    const newerReply = { ...reply, sourceMessageId: "another-message" };
    const newerMentions = mentions.map((mention) => ({ ...mention, profileId: "another-person" }));
    const replacement = "data:image/png;base64,YWJj";
    try {
      await enteredBeforeSettling(gate.entered.promise, first);
      next = handleSendChat(host, "Waiting text", { replyTargetOverride: null });
      if (change === "caption") {
        host.chatMessage = text.trim();
      } else if (change === "reply") {
        host.chatReplyTarget = newerReply;
      } else if (change === "mentions") {
        host.chatMentions = newerMentions;
      } else if (change === "file") {
        host.chatAttachments = [{ ...attachments[0]!, dataUrl: replacement }, attachments[1]!];
      } else if (change === "goal") {
        host.chatGoalDraftMode = { action: "start" };
        vi.spyOn(owner, "admit").mockReturnValueOnce("storage-failed");
      }
    } finally {
      gate.release.resolve();
      await Promise.all([first, next]);
    }
    expect(await first).toBe(false);
    expect(await next).toBe(true);
    expect(host.chatMessage).toBe(change === "caption" ? text.trim() : text);
    expect(host.chatReplyTarget).toEqual(change === "reply" ? newerReply : reply);
    expect(host.chatMentions).toEqual(change === "mentions" ? newerMentions : mentions);
    expect(host.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(
      change === "file" ? [replacement, dataUrls[1]] : dataUrls,
    );
    if (change === "goal") {
      expect(host.chatGoalDraftMode).toEqual({ action: "start" });
    }
    const failures = owner.allItems(host).filter(({ sendState }) => sendState === "failed");
    expect(failures).toHaveLength(1);
    const [row] = failures;
    expect(host.chatQueue.filter(({ id }) => id === row!.id)).toHaveLength(1);
    const draft = expectDefined(owner.failedDraft(row!.id), "original failed input");
    expect(draft).toMatchObject({ draftText: text, mentions, replyTarget: reply });
    expect(draft.attachments.map(getChatAttachmentDataUrl)).toEqual(dataUrls);
    expect(
      listStoredChatOutboxes(host).flatMap(({ queue }) => queue.map((item) => item.text)),
    ).toEqual(["Waiting text"]);
    expect(host.request).not.toHaveBeenCalled();
  },
);

it.each(["same-account reconnect", "replacement pane"] as const)(
  "settles ordinary Send with partial methods after a %s",
  async (scenario) => {
    const { host, owner, wire, dataUrls, recover, followUp, hold } = await uncertainFollowUp();
    host.connectionEpoch += 1;
    let next: Parameters<typeof resumeStoredChatOutboxes>[0] = host;
    if (scenario === "replacement pane") {
      expectDefined(host.client, "submitting client").retireOfflineRecoveryScope();
      next = makeChatHost({
        client: createTestGatewayClient(host.request),
        settings: host.settings,
        sessionKey: host.sessionKey,
        currentSessionId: host.currentSessionId,
        chatMessage: "Replacement draft",
      });
      expect(chatOutboxOwner(next)).toBe(owner);
      onTestFinished(owner.subscribe(next));
    }
    next.hello = gatewayHelloForMethods(["chat.history"], ["operator.read"]);
    onTestFinished(() => {
      recover();
      next.hasPendingInitialTurn = () => true;
      next.hello = sessionMutationGatewayHello();
      owner.syncHost(next);
      for (const item of next.chatQueue) {
        removeQueuedMessage(next, item.id, { discard: true });
      }
    });
    recover();
    hold(false);
    next.chatRunId = null;
    const saved = listStoredChatOutboxes(next).flatMap(({ queue }) => queue);
    expect(saved.map(({ text }) => text)).toEqual(["Read the file", "Then summarize"]);
    expect(owner.admissions.pending(followUp.id)).toBeDefined();
    const settingsWrites = host.request.mock.calls.filter(
      ([method]) => method === "sessions.patch",
    ).length;
    const drain = () => resumeStoredChatOutboxes(next, chatOutboxDrainDependencies);
    await drain();
    expect(owner.admissions.pending(followUp.id)).toBeUndefined();
    expect(owner.admissions.hasWaitingInput).toBe(false);
    expect(wire()).toEqual([]);
    expect(host.request.mock.calls.filter(([method]) => method === "sessions.patch")).toHaveLength(
      settingsWrites,
    );
    expect(listStoredChatOutboxes(next).flatMap(({ queue }) => queue)).toMatchObject(saved);
    await expectPayload(next, saved[0], [dataUrls[0]!]);
    expect(next.chatMessage).toBe(
      scenario === "replacement pane" ? "Replacement draft" : "Newer draft",
    );
    next.hello = gatewayHelloForMethods([], ["operator.write"]);
    await drain();
    await drain();
    expect(wire().map(({ message, idempotencyKey }) => [message, idempotencyKey])).toEqual(
      saved.map(({ text, sendRunId }) => [text, sendRunId]),
    );
    expect(wire()[0]?.attachments).toMatchObject([{ content: dataUrls[0]!.split(",")[1] }]);
    expect(owner.allItems(next)).toEqual([]);
    expect(host.chatMessage).toBe("Newer draft");
    expect(next.chatMessage).toBe(
      scenario === "replacement pane" ? "Replacement draft" : "Newer draft",
    );
  },
);

it.each(["committed", "missing", "revised"] as const)(
  "recovers a correction with partial methods after replacement: %s",
  async (outcome) => {
    const { host, wire, owner, failed, correction, recover, detach } = await failedTextEdit(
      outcome === "missing",
    );
    const revised = "Later correction";
    if (outcome === "revised") {
      expect(updateQueuedMessageEdit(host, revised)).toBe(true);
    }
    detach();
    expectDefined(host.client, "submitting client").retireOfflineRecoveryScope();
    const next = makeChatHost({
      client: createTestGatewayClient(host.request),
      settings: host.settings,
      sessionKey: host.sessionKey,
      chatMessage: "Another draft",
      hello: gatewayHelloForMethods(["chat.history"], ["operator.read"]),
    });
    expect(chatOutboxOwner(next)).toBe(owner);
    onTestFinished(owner.subscribe(next));
    onTestFinished(() => {
      recover();
      next.hasPendingInitialTurn = () => true;
      next.sessionsResult = null;
      next.hello = sessionMutationGatewayHello();
      owner.syncHost(next);
      cancelQueuedMessageEdit(next);
      for (const item of next.chatQueue) {
        removeQueuedMessage(next, item.id, { discard: true });
      }
    });
    recover();
    const saved = listStoredChatOutboxes(next).flatMap(({ queue }) => queue);
    const settingsWrites = host.request.mock.calls.filter(
      ([method]) => method === "sessions.patch",
    ).length;
    const drain = () => resumeStoredChatOutboxes(next, chatOutboxDrainDependencies);
    await drain();
    expect(wire()).toEqual([]);
    expect(activeQueuedMessageEdit(next)).toBeNull();
    expect(owner.admissions.hasWaitingInput).toBe(outcome !== "committed");
    expect(owner.failedDraft(failed.id)?.draftText).toBe(
      outcome === "committed" ? undefined : "Original text",
    );
    expect(listStoredChatOutboxes(next).flatMap(({ queue }) => queue)).toMatchObject(saved);
    next.hello = gatewayHelloForMethods([], ["operator.write"]);
    next.sessionsResult = sessionsResult([
      sessionRow(next.sessionKey, { sharingRole: "viewer", invitedAccess: "read" }),
    ]);
    await drain();
    expect(wire()).toEqual([]);
    expect(activeQueuedMessageEdit(next)).toBeNull();
    expect(owner.admissions.hasWaitingInput).toBe(outcome !== "committed");
    expect(host.request.mock.calls.filter(([method]) => method === "sessions.patch")).toHaveLength(
      settingsWrites,
    );
    expect(listStoredChatOutboxes(next).flatMap(({ queue }) => queue)).toMatchObject(saved);
    expect(next.chatMessage).toBe("Another draft");
    expect(host.chatMessage).toBe("Newer draft");
    next.sessionsResult = null;
    await drain();
    if (outcome === "committed") {
      expect(wire()).toMatchObject([{ message: correction, idempotencyKey: saved[0]?.sendRunId }]);
    } else {
      expect(wire()).toEqual([]);
      const edit = expectDefined(activeQueuedMessageEdit(next), "recovered correction");
      expect(edit.id).toBe(outcome === "missing" ? failed.id : saved[0]?.id);
      expect(edit.draftText).toBe(outcome === "missing" ? correction : revised);
      await handleSendChat(next, edit.draftText, { resumeQueuedMessageEditId: edit.id });
    }
    await drain();
    expect(wire().map(({ message }) => message)).toEqual([
      outcome === "revised" ? revised : correction,
    ]);
    expect(owner.admissions.hasWaitingInput).toBe(false);
    expect(owner.failedDraft(failed.id)).toBeUndefined();
    expect(next.chatQueue.map(({ text }) => text)).toEqual(["Missing upload"]);
    expect(listStoredChatOutboxes(next)).toEqual([]);
    expect(next.chatMessage).toBe("Another draft");
    expect(host.chatMessage).toBe("Newer draft");
  },
);
