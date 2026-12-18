import { createComponent } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { SESSION_ABORT_KEEPS_QUEUE } from "../../../../packages/gateway-protocol/src/server-capabilities.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { BROWSER_ANNOTATION_EVENT } from "../../components/browser/browser-annotation-event.ts";
import { dispatchBrowserAnnotation } from "../../components/browser/browser-annotation.ts";
import { t } from "../../i18n/index.ts";
import "../toast-host.tsx";
import {
  getChatAttachmentDataUrl,
  getChatAttachmentBlob,
  registerChatAttachmentPayload,
  releaseChatAttachmentPayload,
  releaseChatAttachmentPayloads,
} from "../../pages/chat/attachment-payload-store.ts";
import { rewindChatHistory } from "../../pages/chat/chat-history-actions.ts";
import {
  ChatPaneComposerHandoff,
  preparePaneStagedAttachments,
  replacePaneStagedAttachmentGatewayOwner,
  restorePaneStagedAttachments,
} from "../../pages/chat/chat-pane-attachment-handoff.ts";
import { createChatPaneSessionActionCallbacks } from "../../pages/chat/chat-pane-session-controls.ts";
import { createCapturedChatSession } from "../../pages/chat/chat-pane-session-operations.runtime.ts";
import { createTestChatPane, getPaneTestRuntime } from "../../pages/chat/chat-pane.test-support.ts";
import { handleSendChat } from "../../pages/chat/chat-send-submit.ts";
import { removeDraftAttachment } from "../../pages/chat/components/chat-attachment-draft.ts";
import { AttachmentPreviewStrip } from "../../pages/chat/components/chat-attachment-preview-strip.tsx";
import {
  appendChatAttachmentFiles,
  handleChatAttachmentPaste,
} from "../../pages/chat/components/chat-attachments.ts";
import { persistChatComposerState } from "../../pages/chat/composer-draft-storage.ts";
import * as composer from "../../pages/chat/composer-persistence.ts";
import * as chatPersistence from "../../pages/chat/durable-composer-persistence.ts";
import { recordNonTranscriptInputHistory } from "../../pages/chat/input-history.ts";
import { foldPastedTextAttachments, readPastedText } from "../../pages/chat/pasted-text-card.ts";
import * as newSession from "../../pages/new-session/draft-persistence.ts";
import { createSessionsListResult } from "../../test-helpers/chat-model.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import * as sessionKeys from "../sessions/session-key.ts";
import * as draftApi from "./composer-draft-store.runtime.ts";
import * as databaseApi from "./control-ui-database.runtime.ts";
import * as scopes from "./outbox-store-scope.ts";
import { storageTargetForComposer } from "./outbox-store.ts";

const namespace = `native-composer-draft-store:${crypto.randomUUID()}`;

function browserCapture(modelContext: string, dataUrl: string, fileName = "annotated-page.png") {
  return {
    modelContext,
    dataUrl,
    fileName,
    card: {
      title: "Page",
      displayUrl: "example.com",
      markedRegionCount: 2,
      inspectedElement: true,
    },
  };
}

function receiveBrowserCaptures(pane: ReturnType<typeof createTestChatPane>["pane"]) {
  const receive = (pane as typeof pane & { receiveBrowserAnnotation: (event: Event) => void })
    .receiveBrowserAnnotation;
  window.addEventListener(BROWSER_ANNOTATION_EVENT, receive);
  pane.active = true;
  onTestFinished(() => window.removeEventListener(BROWSER_ANNOTATION_EVENT, receive));
  return () => window.removeEventListener(BROWSER_ANNOTATION_EVENT, receive);
}

function attachmentPreview(view: ReturnType<typeof createTestChatPane>) {
  const owner = getPaneTestRuntime(view.pane).chatState;
  const reads = owner.attachmentReads;
  const entries = reads.project(view.state.chatAttachments).map((read) => ({
    attachment: read.attachment,
    state: read.state,
    errorMessage: read.errorMessage,
    preparation: read.preparation,
    progress: read.progress,
    read,
  }));
  const pane = view.pane as typeof view.pane & {
    removeBrowserAnnotation: (attachment: (typeof view.state.chatAttachments)[number]) => void;
  };
  return mountSolid(() =>
    createComponent(AttachmentPreviewStrip, {
      entries,
      controls: {
        ...owner.attachmentInputProps(view.state),
        onRemoveAttachment: pane.removeBrowserAnnotation,
      },
    }),
  );
}

function holdComposerDraftLookup() {
  const completion = createDeferred<() => void>();
  let lookup: IDBTransaction | null = null;
  const request = vi.spyOn(IDBRequest.prototype, "addEventListener").mockImplementation(function (
    this: IDBRequest,
    type,
    listener,
    options,
  ) {
    if (
      !lookup &&
      type === "success" &&
      this.source instanceof IDBObjectStore &&
      this.source.name === "composerDrafts"
    ) {
      lookup = this.transaction;
    }
    EventTarget.prototype.addEventListener.call(this, type, listener, options);
  });
  const transaction = vi
    .spyOn(IDBTransaction.prototype, "addEventListener")
    .mockImplementation(function (this: IDBTransaction, type, listener, options) {
      if (this === lookup && type === "complete" && typeof listener === "function") {
        EventTarget.prototype.addEventListener.call(
          this,
          type,
          (event) => {
            completion.resolve(() => listener.call(this, event));
          },
          options,
        );
        return;
      }
      EventTarget.prototype.addEventListener.call(this, type, listener, options);
    });
  onTestFinished(() => {
    request.mockRestore();
    transaction.mockRestore();
  });
  return completion.promise.then((release) => {
    request.mockRestore();
    transaction.mockRestore();
    return release;
  });
}

function holdOriginalAttachmentPreviews() {
  const started = createDeferred();
  const releases: Array<() => void> = [];
  const read = Object.getOwnPropertyDescriptor(FileReader.prototype, "readAsDataURL")
    ?.value as FileReader["readAsDataURL"];
  const reader = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (
    this: FileReader,
    blob: Blob,
  ) {
    if (
      (!(blob instanceof File) || blob.name === "original.png") &&
      blob.type === "image/png" &&
      blob.size === "original bytes".length
    ) {
      releases.push(() => read.call(this, blob));
      started.resolve();
      return;
    }
    read.call(this, blob);
  });
  const release = () => {
    reader.mockRestore();
    for (const finish of releases.splice(0)) {
      finish();
    }
  };
  onTestFinished(release);
  return { started: started.promise, allowNewReaders: () => reader.mockRestore(), release };
}

it.each(["rewind", "retry", "retry without tab"] as const)(
  "settles saved attachment hydration with %s and reopens the expected bytes",
  async (operation) => {
    const client = createTestGatewayClient(async () => ({ messages: [] }));
    const dataUrl = (text: string) => `data:image/png;base64,${btoa(text)}`;
    const open = () => {
      const { pane, state, sessions } = createTestChatPane({ client });
      state.settings = { ...state.settings, gatewayUrl: `${namespace}:${operation}` };
      const owner = getPaneTestRuntime(pane).chatState;
      const persistence = owner.composerPersistence;
      persistence.restore();
      persistence.start();
      return { state, sessions, owner, persistence };
    };
    const original = dataUrl("original bytes");
    const replacement = dataUrl("replacement bytes");
    const first = open();
    await first.persistence.restoring;
    const scope = first.persistence.durableScope!;
    first.state.chatAttachments = [{ id: "original", mimeType: "image/png", dataUrl: original }];
    first.state.handleChatDraftChange("Original caption");
    first.persistence.persistNow();
    const waitForBytes = (files: string[]) =>
      expect
        .poll(async () => {
          const result = await draftApi.readDurableComposerDraft(scope);
          return result.status === "found"
            ? Promise.all(result.draft.attachments.map(({ blob }) => blob.text()))
            : result.status;
        })
        .toEqual(files);
    await waitForBytes(["original bytes"]);
    first.persistence.stop();
    if (operation === "retry without tab") {
      sessionStorage.removeItem(storageTargetForComposer(first.state).key);
    }

    const held = createDeferred<() => void>();
    const read = Object.getOwnPropertyDescriptor(FileReader.prototype, "readAsDataURL")
      ?.value as FileReader["readAsDataURL"];
    const intercept = vi
      .spyOn(FileReader.prototype, "readAsDataURL")
      .mockImplementationOnce(function (this: FileReader, blob: Blob) {
        held.resolve(() => {
          if (operation !== "rewind") {
            this.dispatchEvent(new ProgressEvent("error"));
          } else {
            read.call(this, blob);
          }
        });
      });
    onTestFinished(() => intercept.mockRestore());
    const { sessions, state, owner, persistence } = open();
    const settle = await held.promise;
    expect(state.chatAttachments).toEqual([]);
    if (operation === "rewind") {
      vi.spyOn(sessions, "rewind").mockResolvedValue({
        editorText: "Rewound caption",
        editorAttachments: [{ mimeType: "image/png", data: btoa("replacement bytes") }],
      });
      try {
        await expect(
          rewindChatHistory(state, "entry", owner.attachmentReads),
        ).resolves.toMatchObject({ editorText: "Rewound caption" });
        await waitForBytes(["replacement bytes"]);
      } finally {
        settle();
      }
    } else {
      settle();
      await persistence.restoring;
      state.chatAttachments = [{ id: "added", mimeType: "image/png", dataUrl: replacement }];
      state.handleChatDraftChange("Updated caption");
      persistence.persistNow();
    }
    await persistence.restoring;
    const expected = operation === "rewind" ? [replacement] : [original, replacement];
    expect(state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(expected);
    await waitForBytes(
      operation === "rewind" ? ["replacement bytes"] : ["original bytes", "replacement bytes"],
    );
    persistence.stop();
    const reloaded = open();
    await reloaded.persistence.restoring;
    expect(reloaded.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(expected);
  },
);

const pendingRecoveryCases = [
  "handoff",
  "checkpoint",
  "send",
  "send without tab",
  "rotation",
  "checkpoint retirement",
  "send after recall",
  "first lookup",
  "staged remount",
  "preview order",
  "known-empty send",
  "unavailable first lookup",
  "restored goal exit order",
  "completed file before reload",
  "completed file before released-shape reload",
  "completed file before no-tab reload",
  "caption before hydration reload",
  "live goal exit order",
  "staged Goal read restart",
  "commands without draft storage",
  "ordinary creation and durable reload",
  "ordinary creation with an unread Goal original",
  "ordinary creation with a locally captured Goal during a storage outage",
  "file completed before metadata",
  "reserved original before preview",
  "Cancel before attachment metadata",
  "ordinary selection before attachment metadata",
  "selection after connection epoch change",
  "no-tab selection under a recovered batch budget",
  "legacy lookup before callback reload",
  "first file before callback reload",
  "first file after a caption before callback reload",
  "known-empty draft before callback reload",
  "live attachment during a storage outage",
  "live Goal attachment during a storage outage",
  "browser annotation before attachment metadata",
  "waiting annotations checkpointed by Edit Goal",
  "waiting annotations checkpointed by Edit Goal with later hidden",
  "newer membership during a caption edit",
  "waiting file across authenticated owner replacement",
  "waiting file across same-owner client reconnect",
  "waiting files checkpointed by Edit Goal",
  "accepted capture across no-peer eviction",
  "new selection during Send recovery",
  "ordinary copy during unknown metadata",
  "restored unknown Goal after Cancel and reload",
  "restored unknown Goal during storage recovery",
  "restored unknown Goal after Cancel during storage recovery",
  "hidden Goal annotation card limit",
  "hidden Goal annotation context limit",
  "hidden Goal annotation metadata before preview",
  "hidden Goal annotation read restart",
  "waiting selection direct handoff",
  "Goal exit after removing an original waiting for metadata",
  "Goal exit after removing an original admitted after metadata",
  "toolbar Stop during Send recovery",
] as const;

it.each(pendingRecoveryCases)(
  "keeps the original bytes through %s while durable recovery is pending",
  async (flow) => {
    const request = vi.fn(async (method: string, _params?: unknown) => {
      if (method === "chat.send") {
        return { status: "started", runId: "sent" };
      }
      if (method === "agents.list") {
        return { agents: [{ id: "main" }], defaultId: "main", mainKey: "main" };
      }
      return method.endsWith(".abort") ? { aborted: true } : { messages: [] };
    });
    const client = createTestGatewayClient(request);
    const open = (restore = true, browserClient = client) => {
      const { pane, state } = createTestChatPane({ client: browserClient });
      state.settings = { ...state.settings, gatewayUrl: `${namespace}:${flow}` };
      const owner = getPaneTestRuntime(pane).chatState;
      const persistence = owner.composerPersistence;
      if (restore) {
        persistence.restore();
        persistence.start();
      }
      return { pane, state, owner, persistence };
    };
    const enterGoal = (view: ReturnType<typeof open>) => {
      view.owner.setGoalDraftMode({
        action: "edit",
        goalId: "goal",
        previousDraft: { chatMessage: view.state.chatMessage },
      });
      view.state.handleChatDraftChange("Goal objective");
      view.persistence.persistNow();
    };
    const original = `data:image/png;base64,${btoa("original bytes")}`;
    const added = `data:image/png;base64,${btoa("added bytes")}`;
    const first = open();
    await first.persistence.restoring;
    const scope = first.persistence.durableScope!;
    if (flow.startsWith("waiting file across")) {
      first.persistence.stop();
      const lookup = holdComposerDraftLookup();
      const view = open();
      const release = await lookup;
      const file = new File(["Owner A file"], "owner-a.pdf", { type: "application/pdf" });
      expect(appendChatAttachmentFiles([file], view.owner.attachmentInputProps(view.state))).toBe(
        1,
      );
      expect(view.owner.attachmentReads.pendingReads).toBe(1);
      const replacement = createTestGatewayClient(request);
      const changed = flow.includes("authenticated");
      if (changed) {
        Object.defineProperty(replacement, "recoveryScope", { value: "replacement-owner" });
        Object.defineProperty(replacement, "offlineRecoveryScope", { value: "replacement-owner" });
      }
      view.pane.applyGatewaySnapshot({
        ...view.pane.context.gateway.snapshot,
        client: replacement,
        phase: "connected",
      });
      view.persistence.persistChangedState();
      release();
      await view.persistence.restoring;
      await expect.poll(() => view.owner.attachmentReads.pendingReads).toBe(0);
      expect(view.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(
        changed ? [] : ["data:application/pdf;base64," + btoa("Owner A file")],
      );
      expect(
        view.owner.attachmentReads
          .project(view.state.chatAttachments)
          .some(({ selection }) => selection?.file === file),
      ).toBe(false);
      return;
    }
    if (flow === "newer membership during a caption edit") {
      first.state.chatAttachments = [{ id: "original", mimeType: "image/png", dataUrl: original }];
      first.state.handleChatDraftChange("Original caption");
      first.persistence.persistNow();
      await expect
        .poll(() => draftApi.readDurableComposerDraft(scope))
        .toMatchObject({
          status: "found",
          draft: { attachments: [expect.anything()] },
        });
      first.persistence.stop();
      const saved = await draftApi.readDurableComposerDraft(scope);
      expect(saved.status).toBe("found");
      if (saved.status !== "found") {
        throw new Error("Missing saved draft");
      }
      const newer = await draftApi.writeDurableComposerDraft(
        scope,
        {
          ...saved.draft,
          revision: saved.draft.revision + 1,
          attachmentVersion: "newer-membership",
          attachments: [
            ...saved.draft.attachments,
            {
              draftId: "added",
              blob: new Blob(["added bytes"], { type: "image/png" }),
              mimeType: "image/png",
            },
          ],
          attachmentManifest: { visible: [...saved.draft.attachmentManifest!.visible, "added"] },
        },
        { expectedRevision: saved.draft.revision, writeId: "newer-membership" },
      );
      expect(newer.status).toBe("persisted");
      const lookup = holdComposerDraftLookup();
      const view = open();
      const release = await lookup;
      view.state.handleChatDraftChange("Edited caption");
      release();
      await view.persistence.restoring;
      expect(view.state.chatMessage).toBe("Edited caption");
      expect(view.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([original, added]);
      view.persistence.persistNow();
      await expect
        .poll(async () => {
          const result = await draftApi.readDurableComposerDraft(scope);
          return result.status === "found"
            ? {
                text: result.draft.text,
                bytes: await Promise.all(result.draft.attachments.map(({ blob }) => blob.text())),
              }
            : result.status;
        })
        .toEqual({ text: "Edited caption", bytes: ["original bytes", "added bytes"] });
      view.persistence.stop();
      const reopened = open();
      await reopened.persistence.restoring;
      expect(reopened.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([
        original,
        added,
      ]);
      return;
    }
    if (
      flow === "legacy lookup before callback reload" ||
      flow === "first file before callback reload" ||
      flow === "first file after a caption before callback reload" ||
      flow === "known-empty draft before callback reload"
    ) {
      first.persistence.stop();
      const legacy = flow === "legacy lookup before callback reload";
      const knownEmpty = flow === "known-empty draft before callback reload";
      const caption = legacy ? "Legacy draft with an attachment" : "Draft with an attachment";
      if (legacy || knownEmpty) {
        const membership = knownEmpty
          ? { attachmentVersion: "empty", attachmentManifest: { visible: [] } }
          : {};
        const revision = first.persistence.draftRevision + 1;
        expect(
          await draftApi.writeDurableComposerDraft(
            scope,
            {
              revision,
              text: "Legacy draft",
              attachments: [],
              ...membership,
            },
            { expectedRevision: 0, writeId: "legacy" },
          ),
        ).toMatchObject({ status: "persisted" });
        expect(
          persistChatComposerState(first.state, first.state.sessionKey, {
            draft: "Legacy draft",
            draftRevision: revision,
            ...membership,
          }),
        ).toBe(true);
      } else {
        expect(await draftApi.readDurableComposerDraft(scope)).toMatchObject({
          status: "not-found",
        });
        expect(sessionStorage.getItem(storageTargetForComposer(first.state).key)).toBeNull();
      }
      const view = open(false);
      const add = () =>
        appendChatAttachmentFiles(
          [new File(["added bytes"], "added.png", { type: "image/png" })],
          view.owner.attachmentInputProps(view.state),
        );
      const deferred = createDeferred<() => void>();
      const nativeRead = Object.getOwnPropertyDescriptor(FileReader.prototype, "readAsDataURL")
        ?.value as FileReader["readAsDataURL"];
      const read = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementationOnce(function (
        this: FileReader,
        blob: Blob,
      ) {
        deferred.resolve(() => nativeRead.call(this, blob));
      });
      onTestFinished(() => read.mockRestore());
      if (!knownEmpty) {
        expect(add()).toBe(1);
      }
      const lookup = holdComposerDraftLookup();
      view.persistence.restore();
      view.persistence.start();
      const releaseLookup = await lookup;
      try {
        if (flow === "first file after a caption before callback reload") {
          view.state.handleChatDraftChange(caption);
          view.persistence.persistNow();
        }
        if (knownEmpty) {
          expect(add()).toBe(1);
        }
        const complete = await deferred.promise;
        complete();
        await expect
          .poll(() => view.state.chatAttachments.map(getChatAttachmentDataUrl))
          .toEqual([added]);
        view.state.handleChatDraftChange(caption);
        view.persistence.persistNow();
        view.persistence.stop();
        const reopened = open();
        await reopened.persistence.restoring;
        expect(reopened.state.chatMessage).toBe(caption);
        expect(reopened.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([added]);
      } finally {
        releaseLookup();
      }
      return;
    }
    if (
      flow === "file completed before metadata" ||
      flow === "reserved original before preview" ||
      flow === "Cancel before attachment metadata" ||
      flow === "ordinary selection before attachment metadata" ||
      flow === "selection after connection epoch change" ||
      flow === "no-tab selection under a recovered batch budget"
    ) {
      const goal =
        flow === "reserved original before preview" || flow === "Cancel before attachment metadata";
      const deferredSelection =
        flow === "Cancel before attachment metadata" ||
        flow === "ordinary selection before attachment metadata" ||
        flow === "selection after connection epoch change" ||
        flow === "no-tab selection under a recovered batch budget";
      const noTabBudget = flow === "no-tab selection under a recovered batch budget";
      first.state.chatAttachments = [{ id: "original", mimeType: "image/png", dataUrl: original }];
      first.state.handleChatDraftChange("Original caption");
      if (goal) {
        enterGoal(first);
        first.owner.attachmentInputProps(first.state).onAttachmentsChange([]);
      }
      first.persistence.persistNow();
      await expect
        .poll(async () => {
          const result = await draftApi.readDurableComposerDraft(scope);
          return result.status === "found"
            ? Promise.all(
                [...result.draft.attachments, ...(result.draft.goalAttachments ?? [])].map(
                  ({ blob }) => blob.text(),
                ),
              )
            : result.status;
        })
        .toEqual(["original bytes"]);
      if (goal) {
        await expect
          .poll(() => draftApi.readDurableComposerDraft(scope))
          .toMatchObject({
            status: "found",
            draft: {
              goalMode: { action: "edit" },
              attachments: [],
              goalAttachments: [expect.anything()],
            },
          });
      }
      first.persistence.stop();
      if (flow === "file completed before metadata" || noTabBudget) {
        sessionStorage.removeItem(storageTargetForComposer(first.state).key);
      }
      const view = open(false);
      const completing = createDeferred<() => void>();
      if (flow === "file completed before metadata") {
        const nativeRead = Object.getOwnPropertyDescriptor(FileReader.prototype, "readAsDataURL")
          ?.value as FileReader["readAsDataURL"];
        const reader = vi
          .spyOn(FileReader.prototype, "readAsDataURL")
          .mockImplementationOnce(function (this: FileReader, blob: Blob) {
            completing.resolve(() => nativeRead.call(this, blob));
          });
        onTestFinished(() => reader.mockRestore());
        expect(
          appendChatAttachmentFiles(
            [new File(["added bytes"], "added.png", { type: "image/png" })],
            view.owner.attachmentInputProps(view.state),
          ),
        ).toBe(1);
      }
      const lookup = holdComposerDraftLookup();
      view.persistence.restore();
      view.persistence.start();
      const releaseLookup = await lookup;
      const bytes = () => view.state.chatAttachments.map(getChatAttachmentDataUrl);
      const add = (text: string, name: string) =>
        appendChatAttachmentFiles(
          [new File([text], name, { type: "image/png" })],
          view.owner.attachmentInputProps(view.state),
        );
      if (flow === "file completed before metadata") {
        const finish = await completing.promise;
        finish();
        await expect.poll(bytes).toEqual([added]);
        view.state.chatReplyTarget = { messageId: "new-reply", text: "Newest reply" };
        view.state.handleChatDraftChange("Newest caption");
        view.persistence.persistNow();
      } else {
        view.state.hello = {
          ...view.state.hello!,
          policy: { maxPayload: 256 * 1024 + 34, attachments: { maxBytes: 25, maxImageBytes: 25 } },
        };
      }
      if (deferredSelection) {
        if (goal) {
          expect(view.state.chatGoalDraftMode?.action).toBe("edit");
          view.owner.setGoalDraftMode(null);
          expect(view.state.chatMessage).toBe("Original caption");
        }
        const reader = vi.spyOn(FileReader.prototype, "readAsDataURL");
        try {
          add("individually fits", "too-big.png");
          add("added bytes", "added.png");
          expect(reader).not.toHaveBeenCalled();
        } finally {
          reader.mockRestore();
        }
      }
      const preview = holdOriginalAttachmentPreviews();
      if (flow === "selection after connection epoch change") {
        view.state.connectionEpoch += 1;
      }
      releaseLookup();
      await preview.started;
      try {
        if (flow === "reserved original before preview") {
          expect(add("individually fits", "too-big.png")).toBe(0);
          expect(add("added bytes", "added.png")).toBe(1);
        }
        if (flow !== "file completed before metadata") {
          await expect.poll(bytes).toEqual([added]);
          expect(add("x", "overflow.png")).toBe(0);
          view.persistence.persistNow();
        }
        view.persistence.stop();
        preview.allowNewReaders();
        let reopened = open();
        await reopened.persistence.restoring;
        if (flow === "file completed before metadata") {
          expect(reopened.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([
            original,
            added,
          ]);
          reopened.persistence.stop();
          sessionStorage.removeItem(storageTargetForComposer(view.state).key);
          reopened = open();
          await reopened.persistence.restoring;
        }
        if (flow === "reserved original before preview") {
          expect(reopened.state.chatGoalDraftMode?.action).toBe("edit");
          reopened.owner.setGoalDraftMode(null);
        } else if (flow === "file completed before metadata") {
          expect(reopened.state.chatMessage).toBe("Newest caption");
          expect(reopened.state.chatReplyTarget).toEqual({
            messageId: "new-reply",
            text: "Newest reply",
          });
        } else {
          expect(reopened.state.chatGoalDraftMode).toBeNull();
          expect(reopened.state.chatMessage).toBe("Original caption");
        }
        expect(reopened.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([
          original,
          added,
        ]);
        if (noTabBudget) {
          reopened.state.hello = view.state.hello;
          await handleSendChat(reopened.state);
          expect(request).toHaveBeenCalledWith(
            "chat.send",
            expect.objectContaining({
              message: "Original caption",
              attachments: [
                expect.objectContaining({ content: btoa("original bytes") }),
                expect.objectContaining({ content: btoa("added bytes") }),
              ],
            }),
            expect.anything(),
          );
        }
      } finally {
        preview.release();
      }
      return;
    }
    if (
      flow === "ordinary creation and durable reload" ||
      flow === "ordinary creation with an unread Goal original" ||
      flow === "ordinary creation with a locally captured Goal during a storage outage"
    ) {
      const outage =
        flow === "ordinary creation with a locally captured Goal during a storage outage";
      let source = first;
      let restoreStorage: (() => void) | undefined;
      if (outage) {
        first.persistence.stop();
        const blocked = vi.spyOn(IDBIndex.prototype, "getAll").mockImplementation(() => {
          throw new DOMException("Recovery unavailable", "UnknownError");
        });
        restoreStorage = () => blocked.mockRestore();
        onTestFinished(() => restoreStorage?.());
        source = open();
        await source.persistence.restoring;
      }
      const pasted = "original notes";
      const pastedUrl = "data:text/plain;base64," + btoa(pasted);
      source.state.chatAttachments = [
        { id: "original-card", mimeType: "text/plain", origin: "paste", dataUrl: pastedUrl },
      ];
      source.state.handleChatDraftChange("Review these notes");
      let originalRead: (() => void) | undefined;
      if (outage) {
        const nativeRead: FileReader["readAsDataURL"] = Object.getOwnPropertyDescriptor(
          FileReader.prototype,
          "readAsDataURL",
        )?.value;
        const held = createDeferred<() => void>();
        const reader = vi
          .spyOn(FileReader.prototype, "readAsDataURL")
          .mockImplementationOnce(function (this: FileReader, blob: Blob) {
            held.resolve(() => nativeRead.call(this, blob));
          });
        onTestFinished(() => reader.mockRestore());
        expect(
          appendChatAttachmentFiles(
            [new File(["pending original bytes"], "original.txt", { type: "text/plain" })],
            source.owner.attachmentInputProps(source.state),
          ),
        ).toBe(1);
        originalRead = await held.promise;
        reader.mockRestore();
      }
      enterGoal(source);
      if (outage) {
        const pending = source.owner.attachmentReads
          .project(source.state.chatAttachments)
          .find(({ state }) => state === "reading")!;
        source.owner.attachmentReads.remove(pending);
      }
      expect(
        appendChatAttachmentFiles(
          [new File(["added bytes"], "added.png", { type: "image/png" })],
          source.owner.attachmentInputProps(source.state),
        ),
      ).toBe(1);
      await expect
        .poll(() => source.state.chatAttachments.map(getChatAttachmentDataUrl))
        .toEqual([pastedUrl, added]);
      let releasePreview: (() => void) | undefined;
      if (flow === "ordinary creation with an unread Goal original") {
        source.owner
          .attachmentInputProps(source.state)
          .onAttachmentsChange(
            source.state.chatAttachments.filter(({ id }) => id !== "original-card"),
          );
        source.persistence.persistNow();
        await expect
          .poll(() => draftApi.readDurableComposerDraft(scope))
          .toMatchObject({
            status: "found",
            draft: {
              attachments: [expect.objectContaining({ fileName: "added.png" })],
              goalAttachments: [expect.anything()],
            },
          });
        source.persistence.stop();
        const lookup = holdComposerDraftLookup();
        source = open();
        const releaseLookup = await lookup;
        const preview = createDeferred<() => void>();
        const read = Object.getOwnPropertyDescriptor(FileReader.prototype, "readAsDataURL")
          ?.value as FileReader["readAsDataURL"];
        const reader = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (
          this: FileReader,
          blob: Blob,
        ) {
          if (blob.type === "text/plain") {
            preview.resolve(() => read.call(this, blob));
          } else {
            read.call(this, blob);
          }
        });
        onTestFinished(() => reader.mockRestore());
        releaseLookup();
        releasePreview = await preview.promise;
        reader.mockRestore();
      }
      const nextKey = "agent:main:created-goal-draft";
      const sessions = source.pane.context.sessions;
      const create = vi.spyOn(sessions, "create").mockResolvedValue(nextKey);
      onTestFinished(() => create.mockRestore());
      const onSessionChange = vi.fn();
      const confirmed = createDeferred();
      const creating = createCapturedChatSession({
        state: source.state,
        context: source.pane.context,
        sessions,
        paneId: source.pane.paneId,
        previousSessionKey: source.state.sessionKey,
        expiredIncognito: false,
        preservesBoard: false,
        createParams: { agentId: "main", currentSessionKey: source.state.sessionKey },
        readCreateAccess: () => ({ allowed: true, requiredScope: "operator.write" }),
        confirmReset: async () => {
          confirmed.resolve();
          return true;
        },
        isCurrent: () => true,
        signal: new AbortController().signal,
        onSessionChange,
      });
      await confirmed.promise;
      await Promise.resolve();
      try {
        if (create.mock.calls.length) {
          await creating;
        }
      } finally {
        releasePreview?.();
      }
      await expect(creating).resolves.toBe(true);
      expect(onSessionChange).toHaveBeenCalledExactlyOnceWith(nextKey);
      source.pane.sessionKey = nextKey;
      getPaneTestRuntime(source.pane).synchronizeInputs({ sessionKey: true });
      expect(source.state.sessionKey).toBe(nextKey);
      const destination = source.persistence.durableScope!;
      expect(destination.scopeKey).not.toBe(scope.scopeKey);
      if (outage) {
        source.owner.setGoalDraftMode(null);
        originalRead?.();
        await expect.poll(() => source.owner.attachmentReads.pendingReads).toBe(0);
        expect(source.state.chatMessage).toBe("Review these notes");
        expect(
          await Promise.all(
            source.state.chatAttachments.map(async (attachment) =>
              getChatAttachmentBlob(attachment)?.text(),
            ),
          ),
        ).toEqual([pasted, "pending original bytes", "added bytes"]);
        expect(new Set(source.state.chatAttachments.map(({ id }) => id)).size).toBe(3);
        restoreStorage?.();
        return;
      }
      source.persistence.persistChangedState();
      await expect
        .poll(() => draftApi.readDurableComposerDraft(destination))
        .toMatchObject({
          status: "found",
          draft: { text: "Goal objective", goalMode: { action: "edit" } },
        });
      source.persistence.stop();
      sessionStorage.removeItem(storageTargetForComposer(source.state).key);
      const reopened = open(false);
      reopened.state.sessionKey = nextKey;
      reopened.persistence.restore();
      reopened.persistence.start();
      await reopened.persistence.restoring;
      expect(reopened.state.chatGoalDraftMode?.action).toBe("edit");
      reopened.owner.setGoalDraftMode(null);
      const submitted = foldPastedTextAttachments(
        reopened.state.chatMessage,
        reopened.state.chatAttachments,
      );
      expect(submitted.text).toBe("Review these notes\n\n" + pasted);
      expect(submitted.attachments.map(getChatAttachmentDataUrl)).toEqual([added]);
      expect(reopened.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([
        pastedUrl,
        added,
      ]);
      return;
    }
    if (
      flow === "hidden Goal annotation card limit" ||
      flow === "hidden Goal annotation context limit"
    ) {
      receiveBrowserCaptures(first.pane);
      const context = flow === "hidden Goal annotation context limit";
      const originalCapture = browserCapture(
        context ? "o".repeat(4_500) : "Original page",
        original,
      );
      expect(dispatchBrowserAnnotation(originalCapture)).toBe("accepted");
      const retained = first.state.chatAttachments[0]!;
      enterGoal(first);
      first.owner.attachmentInputProps(first.state).onAttachmentsChange([]);
      if (context) {
        expect(dispatchBrowserAnnotation(browserCapture("n".repeat(4_500), added))).toBe(
          "rejected",
        );
      }
      const additions = context ? ["n".repeat(3_500)] : ["Page 1", "Page 2", "Page 3"];
      for (const text of additions) {
        expect(dispatchBrowserAnnotation(browserCapture(text, added))).toBe("accepted");
      }
      expect(dispatchBrowserAnnotation(browserCapture("x", added))).toBe("rejected");
      first.owner.setGoalDraftMode(null);
      expect(
        first.state.chatAttachments.map(({ browserAnnotation }) => browserAnnotation?.modelContext),
      ).toEqual([originalCapture.modelContext, ...additions]);
      expect(first.state.chatAttachments[0]).toMatchObject(retained);
      expect(first.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([
        original,
        ...additions.map(() => added),
      ]);
      return;
    }
    if (
      flow === "hidden Goal annotation metadata before preview" ||
      flow === "hidden Goal annotation read restart"
    ) {
      const restart = flow === "hidden Goal annotation read restart";
      const stopReceiving = receiveBrowserCaptures(first.pane);
      expect(
        dispatchBrowserAnnotation(browserCapture("o".repeat(4_500), original, "original.png")),
      ).toBe("accepted");
      first.state.handleChatDraftChange("Original caption");
      if (!restart) {
        enterGoal(first);
        first.owner.attachmentInputProps(first.state).onAttachmentsChange([]);
      }
      first.persistence.persistNow();
      await expect
        .poll(() => draftApi.readDurableComposerDraft(scope))
        .toMatchObject({
          status: "found",
          draft: restart
            ? { attachments: [{ browserAnnotation: { modelContext: "o".repeat(4_500) } }] }
            : {
                attachments: [],
                goalAttachments: [{ browserAnnotation: { modelContext: "o".repeat(4_500) } }],
              },
        });
      first.persistence.stop();
      stopReceiving();
      sessionStorage.removeItem(storageTargetForComposer(first.state).key);
      const lookup = holdComposerDraftLookup();
      const previews = holdOriginalAttachmentPreviews();
      const view = open();
      receiveBrowserCaptures(view.pane);
      const releaseLookup = await lookup;
      if (restart) {
        expect(dispatchBrowserAnnotation(browserCapture("c".repeat(3_000), added))).toBe(
          "accepted",
        );
        const reads = view.owner.attachmentReads;
        const selected = reads.project(view.state.chatAttachments)[0]!;
        expect(selected.state).toBe("waiting");
        enterGoal(view);
        const preview = attachmentPreview(view);
        preview
          .getByRole("button", {
            name: t("chat.composer.removeBrowserAnnotation", { name: "Page" }),
          })
          .click();
        preview.unmount();
        expect(
          reads
            .project(view.state.chatAttachments)
            .some(({ attachment }) => attachment.id === selected.attachment.id),
        ).toBe(false);
        expect(dispatchBrowserAnnotation(browserCapture("n".repeat(5_001), added))).toBe(
          "rejected",
        );
      } else {
        expect(dispatchBrowserAnnotation(browserCapture("n".repeat(3_500), added))).toBe(
          "accepted",
        );
        expect(dispatchBrowserAnnotation(browserCapture("x", added))).toBe("accepted");
        expect(view.owner.attachmentReads.pendingReads).toBe(2);
      }
      releaseLookup();
      await previews.started;
      if (!restart) {
        await expect.poll(() => view.owner.attachmentReads.pendingReads).toBe(0);
        expect(
          view.state.chatAttachments.map(
            ({ browserAnnotation }) => browserAnnotation?.modelContext,
          ),
        ).toEqual(["n".repeat(3_500)]);
        const refused = view.owner.attachmentReads
          .project(view.state.chatAttachments)
          .find(({ attachment }) => attachment.browserAnnotation?.modelContext === "x");
        expect(refused?.state).toBe("error");
        expect(await refused?.selection?.file?.text()).toBe("added bytes");
        const preview = attachmentPreview(view);
        expect(preview.getByRole("status").textContent).toContain("Remove it to continue");
        expect(await view.state.waitForSubmissionAttachments?.("live")).toBe(false);
        preview
          .getAllByRole("button", {
            name: t("chat.composer.removeBrowserAnnotation", { name: "Page" }),
          })
          .at(-1)!
          .click();
        preview.unmount();
        expect(
          view.owner.attachmentReads
            .project(view.state.chatAttachments)
            .some(({ attachment }) => attachment.browserAnnotation?.modelContext === "x"),
        ).toBe(false);
        expect(dispatchBrowserAnnotation(browserCapture("x", added))).toBe("rejected");
      }
      previews.release();
      await view.persistence.restoring;
      if (restart) {
        const held = createDeferred<() => void>();
        const nativeRead = Object.getOwnPropertyDescriptor(FileReader.prototype, "readAsDataURL")
          ?.value as FileReader["readAsDataURL"];
        const reader = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (
          this: FileReader,
          blob: Blob,
        ) {
          held.resolve(() => nativeRead.call(this, blob));
        });
        onTestFinished(() => reader.mockRestore());
        view.owner.setGoalDraftMode(null);
        const finish = await held.promise;
        enterGoal(view);
        const selected = view.owner.attachmentReads
          .project(view.state.chatAttachments)
          .find(
            ({ attachment }) => attachment.browserAnnotation?.modelContext === "c".repeat(3_000),
          )!;
        expect(selected.state).toBe("reading");
        const preview = attachmentPreview(view);
        preview
          .getAllByRole("button", {
            name: t("chat.composer.removeBrowserAnnotation", { name: "Page" }),
          })
          .at(-1)!
          .click();
        preview.unmount();
        expect(
          view.owner.attachmentReads
            .project(view.state.chatAttachments)
            .some(({ attachment }) => attachment.id === selected.attachment.id),
        ).toBe(false);
        expect(dispatchBrowserAnnotation(browserCapture("n".repeat(501), added))).toBe("rejected");
        reader.mockRestore();
        finish();
      }
      view.owner.setGoalDraftMode(null);
      await expect
        .poll(() =>
          view.state.chatAttachments.map(
            ({ browserAnnotation }) => browserAnnotation?.modelContext,
          ),
        )
        .toEqual(["o".repeat(4_500), restart ? "c".repeat(3_000) : "n".repeat(3_500)]);
      expect(view.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([original, added]);
      return;
    }
    if (flow === "ordinary copy during unknown metadata") {
      first.state.chatAttachments = [{ id: "original", mimeType: "image/png", dataUrl: original }];
      first.state.handleChatDraftChange("Original caption");
      first.persistence.persistNow();
      await expect
        .poll(() => draftApi.readDurableComposerDraft(scope))
        .toMatchObject({ status: "found", draft: { attachments: [expect.anything()] } });
      first.persistence.stop();
      sessionStorage.removeItem(storageTargetForComposer(first.state).key);
      const lookup = holdComposerDraftLookup();
      const source = open();
      const release = await lookup;
      const sessions = source.pane.context.sessions;
      const nextKey = "agent:main:copied-draft";
      const create = vi.spyOn(sessions, "create").mockResolvedValue(nextKey);
      onTestFinished(() => create.mockRestore());
      const confirmed = createDeferred();
      const creating = createCapturedChatSession({
        state: source.state,
        context: source.pane.context,
        sessions,
        paneId: source.pane.paneId,
        previousSessionKey: source.state.sessionKey,
        expiredIncognito: false,
        preservesBoard: false,
        createParams: { agentId: "main", currentSessionKey: source.state.sessionKey },
        readCreateAccess: () => ({ allowed: true, requiredScope: "operator.write" }),
        confirmReset: async () => {
          confirmed.resolve();
          return true;
        },
        isCurrent: () => true,
        signal: new AbortController().signal,
        onSessionChange: vi.fn(),
      });
      await confirmed.promise;
      await Promise.resolve();
      try {
        expect(create).not.toHaveBeenCalled();
      } finally {
        release();
      }
      await expect(creating).resolves.toBe(true);
      source.pane.sessionKey = nextKey;
      getPaneTestRuntime(source.pane).synchronizeInputs({ sessionKey: true });
      await source.persistence.restoring;
      expect(source.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([original]);
      return;
    }
    if (flow === "waiting files checkpointed by Edit Goal") {
      first.state.chatAttachments = [
        {
          id: "original",
          mimeType: "application/pdf",
          dataUrl: "data:application/pdf;base64," + btoa("123456"),
        },
      ];
      first.state.handleChatDraftChange("Original caption");
      first.persistence.persistNow();
      await expect
        .poll(() => draftApi.readDurableComposerDraft(scope))
        .toMatchObject({ status: "found", draft: { attachments: [expect.anything()] } });
      first.persistence.stop();
      sessionStorage.removeItem(storageTargetForComposer(first.state).key);
      const lookup = holdComposerDraftLookup();
      const view = open();
      const release = await lookup;
      const props = {
        ...view.owner.attachmentInputProps(view.state),
        attachmentLimits: { maxBytes: 10, maxImageBytes: 10, maxBatchBytes: 10 },
      };
      expect(
        appendChatAttachmentFiles(
          [
            new File(["1234"], "first.pdf", { type: "application/pdf" }),
            new File(["5678"], "later.pdf", { type: "application/pdf" }),
          ],
          props,
        ),
      ).toBe(2);
      enterGoal(view);
      release();
      await view.persistence.restoring;
      await expect.poll(() => view.owner.attachmentReads.pendingReads).toBe(0);
      expect(view.state.chatAttachments.map(({ fileName }) => fileName)).toEqual([
        undefined,
        "first.pdf",
      ]);
      const refused = view.owner.attachmentReads
        .project(view.state.chatAttachments)
        .find(({ state }) => state === "error");
      expect(refused?.attachment.fileName).toBe("later.pdf");
      expect(await refused?.selection?.file?.text()).toBe("5678");
      view.owner.setGoalDraftMode(null);
      expect(view.state.chatAttachments.map(({ fileName }) => fileName)).toEqual([
        undefined,
        "first.pdf",
      ]);
      return;
    }
    if (flow === "accepted capture across no-peer eviction") {
      const lookup = holdComposerDraftLookup();
      first.persistence.stop();
      const view = open();
      const release = await lookup;
      const stopReceiving = receiveBrowserCaptures(view.pane);
      expect(dispatchBrowserAnnotation(browserCapture("Retained context", added))).toBe("accepted");
      expect(view.owner.attachmentReads.pendingReads).toBe(1);
      const context = view.pane.context;
      preparePaneStagedAttachments(
        context,
        "p1",
        view.state,
        client,
        view.persistence.draftRevision,
        view.persistence.presentationOwner,
        view.persistence,
        view.owner.attachmentReads,
      );
      stopReceiving();
      view.owner.dispose();
      release();
      const next = open(false);
      next.persistence.restore();
      const staged = restorePaneStagedAttachments(context, "p1", next.state, client);
      next.persistence.start(staged?.attachmentCustody);
      expect(staged?.attachmentReads).toHaveLength(1);
      next.state.chatAttachments = next.owner.attachmentReads.restoreCheckpoint(
        staged!.attachmentReads!,
        next.state.chatAttachments,
        new Set(),
        next.owner.attachmentInputProps(next.state),
      );
      await next.persistence.restoring;
      await expect.poll(() => next.owner.attachmentReads.pendingReads).toBe(0);
      expect(next.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([added]);
      expect(next.state.chatAttachments[0]?.browserAnnotation?.modelContext).toBe(
        "Retained context",
      );
      return;
    }
    if (flow.startsWith("waiting annotations checkpointed by Edit Goal")) {
      const stopReceiving = receiveBrowserCaptures(first.pane);
      for (const context of ["original one", "original two", "original three"]) {
        expect(dispatchBrowserAnnotation(browserCapture(context, original))).toBe("accepted");
      }
      await expect.poll(() => first.state.chatAttachments.length).toBe(3);
      first.persistence.persistNow();
      await expect
        .poll(() => draftApi.readDurableComposerDraft(scope))
        .toMatchObject({
          status: "found",
          draft: { attachments: [expect.anything(), expect.anything(), expect.anything()] },
        });
      first.persistence.stop();
      stopReceiving();
      sessionStorage.removeItem(storageTargetForComposer(first.state).key);
      const lookup = holdComposerDraftLookup();
      const view = open();
      receiveBrowserCaptures(view.pane);
      const release = await lookup;
      for (const context of ["first waiting", "later waiting"]) {
        expect(dispatchBrowserAnnotation(browserCapture(context, added, `${context}.png`))).toBe(
          "accepted",
        );
      }
      enterGoal(view);
      if (flow.endsWith("with later hidden")) {
        const preview = attachmentPreview(view);
        const later = view.owner.attachmentReads
          .project(view.state.chatAttachments)
          .find(
            ({ attachment }) => attachment.browserAnnotation?.modelContext === "later waiting",
          )!;
        const remove = preview.container.querySelector<HTMLButtonElement>(
          `[data-attachment-id="${later.attachment.id}"] .chat-attachment-remove`,
        );
        expect(remove).not.toBeNull();
        remove!.click();
      }
      release();
      await view.persistence.restoring;
      await expect.poll(() => view.owner.attachmentReads.pendingReads).toBe(0);
      expect(
        view.state.chatAttachments.map(({ browserAnnotation }) => browserAnnotation?.modelContext),
      ).toEqual(["original one", "original two", "original three", "first waiting"]);
      const refused = view.owner.attachmentReads
        .project(view.state.chatAttachments)
        .find(({ state }) => state === "error");
      if (!flow.endsWith("with later hidden")) {
        expect(await refused?.selection?.file?.text()).toBe("added bytes");
      }
      view.owner.setGoalDraftMode(null);
      expect(
        view.state.chatAttachments.map(({ browserAnnotation }) => browserAnnotation?.modelContext),
      ).toContain("first waiting");
      return;
    }
    if (
      flow === "restored unknown Goal during storage recovery" ||
      flow === "restored unknown Goal after Cancel during storage recovery" ||
      flow === "restored unknown Goal after Cancel and reload"
    ) {
      first.state.chatAttachments = [{ id: "original", mimeType: "image/png", dataUrl: original }];
      first.state.handleChatDraftChange("Original caption");
      enterGoal(first);
      await expect
        .poll(() => draftApi.readDurableComposerDraft(scope))
        .toMatchObject({
          status: "found",
          draft: { goalMode: { action: "edit" }, attachments: [expect.anything()] },
        });
      first.persistence.stop();
      expect(
        persistChatComposerState(first.state, first.state.sessionKey, {
          draft: first.state.chatMessage,
          goalMode: first.state.chatGoalDraftMode,
          draftRevision: first.persistence.draftRevision + 1,
        }),
      ).toBe(true);
      const blocked = vi.spyOn(IDBIndex.prototype, "getAll").mockImplementation(() => {
        throw new DOMException("Recovery unavailable", "UnknownError");
      });
      onTestFinished(() => blocked.mockRestore());
      let view = open();
      const reload = flow === "restored unknown Goal after Cancel and reload";
      if (!reload) {
        expect(
          appendChatAttachmentFiles(
            [new File(["added bytes"], "added.png", { type: "image/png" })],
            view.owner.attachmentInputProps(view.state),
          ),
        ).toBe(1);
      }
      expect(await view.persistence.restoring).toBe("unavailable");
      if (flow.includes("after Cancel")) {
        view.owner.setGoalDraftMode(null);
        if (reload) {
          view.persistence.persistNow();
          view.owner.dispose();
          view = open();
          expect(await view.persistence.restoring).toBe("unavailable");
        }
        expect(await view.persistence.waitForSubmissionAttachments("live")).toBe(false);
        expect(await view.persistence.waitForSubmissionAttachments("copy")).toBe(false);
      }
      blocked.mockRestore();
      view.persistence.persistChangedState();
      await view.persistence.restoring;
      await expect.poll(() => view.owner.attachmentReads.pendingReads).toBe(0);
      expect(view.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(
        reload ? [original] : [original, added],
      );
      return;
    }
    if (flow === "browser annotation before attachment metadata") {
      first.state.chatAttachments = [{ id: "original", mimeType: "image/png", dataUrl: original }];
      first.state.handleChatDraftChange("Original caption");
      first.persistence.persistNow();
      await expect
        .poll(() => draftApi.readDurableComposerDraft(scope))
        .toMatchObject({
          status: "found",
          draft: { attachments: [expect.objectContaining({ mimeType: "image/png" })] },
        });
      first.persistence.stop();
      sessionStorage.removeItem(storageTargetForComposer(first.state).key);
      const lookup = holdComposerDraftLookup();
      const view = open();
      receiveBrowserCaptures(view.pane);
      const toastHost = document.createElement("openclaw-toast-host");
      document.body.append(toastHost);
      onTestFinished(() => {
        toastHost.remove();
      });
      const annotation = {
        modelContext: "Generated page context",
        fileName: "annotated-page.png",
        dataUrl: added,
        card: {
          title: "Page",
          displayUrl: "example.com",
          markedRegionCount: 2,
          inspectedElement: true,
        },
      };
      const releaseLookup = await lookup;
      try {
        expect(dispatchBrowserAnnotation(annotation)).toBe("accepted");
        expect(view.owner.attachmentReads.pendingReads).toBe(1);
        expect(view.state.chatAttachments).toEqual([]);
      } finally {
        releaseLookup();
      }
      await expect
        .poll(() => view.state.chatAttachments.map(getChatAttachmentDataUrl))
        .toEqual([original, added]);
      expect(view.state.chatAttachments[1]).toMatchObject({
        fileName: annotation.fileName,
        browserAnnotation: { modelContext: annotation.modelContext, ...annotation.card },
      });
      expect(toastHost.textContent).not.toContain(t("chat.composer.preparingAttachments"));
      return;
    }
    if (
      flow === "live attachment during a storage outage" ||
      flow === "live Goal attachment during a storage outage"
    ) {
      first.persistence.stop();
      const blocked = vi.spyOn(IDBIndex.prototype, "getAll").mockImplementation(() => {
        throw new DOMException("Recovery unavailable", "UnknownError");
      });
      onTestFinished(() => blocked.mockRestore());
      const view = open();
      const goal = flow === "live Goal attachment during a storage outage";
      if (goal) {
        enterGoal(view);
        expect(await view.persistence.restoring).toBe("unavailable");
      }
      expect(
        appendChatAttachmentFiles(
          [new File(["added bytes"], "added.png", { type: "image/png" })],
          view.owner.attachmentInputProps(view.state),
        ),
      ).toBe(1);
      await expect
        .poll(() => view.state.chatAttachments.map(getChatAttachmentDataUrl))
        .toEqual([added]);
      if (goal) {
        view.owner.setGoalDraftMode(null);
        expect(view.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([added]);
      }
      view.state.handleChatDraftChange("Send available file");
      await handleSendChat(view.state);
      expect(request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({
          message: "Send available file",
          attachments: [expect.objectContaining({ content: btoa("added bytes") })],
        }),
        expect.anything(),
      );
      return;
    }
    if (flow === "commands without draft storage") {
      first.persistence.stop();
      const saved = await draftApi.writeDurableComposerDraft(
        scope,
        {
          text: "Unread draft",
          revision: 1,
          attachments: [
            { draftId: "unread", blob: new Blob(["original bytes"]), mimeType: "text/plain" },
          ],
          attachmentManifest: { visible: ["unread"] },
        },
        { expectedRevision: 0, writeId: "unread" },
      );
      expect(saved.status).toBe("persisted");
      const blockLookup = () => {
        const blocked = vi.spyOn(IDBIndex.prototype, "getAll").mockImplementation(() => {
          throw new DOMException("Recovery unavailable", "UnknownError");
        });
        onTestFinished(() => blocked.mockRestore());
        return blocked;
      };
      const blocked = blockLookup();
      const { state, owner, persistence } = open();
      await persistence.restoring;
      state.chatRunId = "active-run";
      state.handleChatDraftChange("/approve approval-1 allow-once");
      await handleSendChat(state);
      expect(request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({
          message: "/approve approval-1 allow-once",
          attachments: undefined,
        }),
        expect.anything(),
      );
      state.chatRunId = null;
      const createChatSession = vi.fn(async () => true);
      state.createChatSession = createChatSession;
      state.handleChatDraftChange("/new");
      await handleSendChat(state);
      expect(createChatSession).toHaveBeenCalledOnce();
      state.handleChatDraftChange("/status");
      await handleSendChat(state);
      expect(request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({ message: "/status", attachments: undefined }),
        expect.anything(),
      );
      expect(
        appendChatAttachmentFiles(
          [new File(["added bytes"], "added.png", { type: "image/png" })],
          owner.attachmentInputProps(state),
        ),
      ).toBe(1);
      const readyBytes = () => state.chatAttachments.map(getChatAttachmentDataUrl);
      await expect.poll(readyBytes).toEqual([added]);
      const openSessionCompanion = vi.fn(async () => {});
      const forkChatSession = vi.fn(async () => "completed" as const);
      state.openSessionCompanion = openSessionCompanion;
      state.forkChatSession = forkChatSession;
      state.handleChatDraftChange("/btw What changed?");
      await handleSendChat(state);
      state.handleChatDraftChange("/fork Follow-up");
      await handleSendChat(state);
      expect({
        companion: openSessionCompanion.mock.calls,
        fork: forkChatSession.mock.calls,
      }).toEqual({
        companion: [["What changed?"]],
        fork: [["Follow-up"]],
      });
      expect(readyBytes()).toEqual([added]);
      blocked.mockRestore();
      const lookup = holdComposerDraftLookup();
      persistence.persistChangedState();
      const releaseLookup = await lookup;
      state.handleChatDraftChange("/btw While the lookup is held?");
      const companion = handleSendChat(state);
      try {
        await expect
          .poll(() => openSessionCompanion.mock.calls)
          .toEqual([["What changed?"], ["While the lookup is held?"]]);
        expect(readyBytes()).toEqual([added]);
      } finally {
        releaseLookup();
        await companion;
      }
      await persistence.restoring;
      const restoredBytes = ["data:text/plain;base64," + btoa("original bytes"), added];
      expect(readyBytes()).toEqual(restoredBytes);
      await expect
        .poll(async () => {
          const result = await draftApi.readDurableComposerDraft(scope);
          return result.status === "found"
            ? Promise.all(result.draft.attachments.map(({ blob }) => blob.text()))
            : result.status;
        })
        .toEqual(["original bytes", "added bytes"]);
      state.handleChatDraftChange("/export-session");
      persistence.stop();
      const blockedKnown = blockLookup();
      const reopened = open();
      await reopened.persistence.restoring;
      const exportCurrentChat = vi.fn(() => "downloaded" as const);
      reopened.state.exportCurrentChat = exportCurrentChat;
      await handleSendChat(reopened.state);
      expect(exportCurrentChat).toHaveBeenCalledOnce();
      reopened.state.openSessionCompanion = openSessionCompanion;
      reopened.state.forkChatSession = forkChatSession;
      reopened.state.handleChatDraftChange("/btw Still protected?");
      await handleSendChat(reopened.state);
      reopened.state.handleChatDraftChange("/fork Still protected");
      await handleSendChat(reopened.state);
      expect(openSessionCompanion).toHaveBeenCalledTimes(2);
      expect(forkChatSession).toHaveBeenCalledOnce();
      reopened.state.handleChatDraftChange("An ordinary send with known missing files");
      await handleSendChat(reopened.state);
      expect(reopened.state.chatMessage).toBe("An ordinary send with known missing files");
      reopened.state.chatRunId = "active-run-with-unread-files";
      reopened.state.handleChatDraftChange("/approve approval-2 allow-once");
      await handleSendChat(reopened.state);
      expect(reopened.state.chatMessage).toBe("/approve approval-2 allow-once");
      expect(request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(2);
      blockedKnown.mockRestore();
      reopened.persistence.persistChangedState();
      await reopened.persistence.restoring;
      expect(reopened.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(restoredBytes);
      return;
    }
    first.state.chatAttachments = [
      flow === "preview order"
        ? {
            id: "original",
            mimeType: "text/plain",
            origin: "paste",
            dataUrl: `data:text/plain;base64,${btoa("original bytes")}`,
          }
        : { id: "original", mimeType: "image/png", dataUrl: original },
    ];
    if (flow === "rotation" || flow === "checkpoint retirement") {
      first.state.chatAttachments.push({
        id: "annotation",
        fileName: "annotation.png",
        mimeType: "image/png",
        dataUrl: added,
        browserAnnotation: {
          modelContext: "Old browser context",
          title: "Page",
          displayUrl: "example.test",
          inspectedElement: false,
          markedRegionCount: 1,
        },
      });
    }
    const caption = flow === "send after recall" ? "@Rina Original caption" : "Original caption";
    const savedReply = {
      messageId: "reply-existing",
      sourceMessageId: "saved-reply",
      text: "Saved reply",
    };
    if (
      flow === "completed file before no-tab reload" ||
      flow === "caption before hydration reload"
    ) {
      first.state.chatReplyTarget = savedReply;
    }
    const mentions = flow === "send after recall" ? [{ profileId: "rina", start: 0, end: 5 }] : [];
    if (flow === "completed file before released-shape reload") {
      first.persistence.stop();
      const revision = first.persistence.draftRevision + 1;
      const saved = await draftApi.writeDurableComposerDraft(
        scope,
        {
          text: caption,
          revision,
          attachments: [
            { blob: new Blob(["original bytes"], { type: "image/png" }), mimeType: "image/png" },
          ],
        },
        { expectedRevision: 0, writeId: "released-write" },
      );
      expect(saved.status).toBe("persisted");
      expect(
        persistChatComposerState(first.state, first.state.sessionKey, {
          draft: caption,
          draftRevision: revision,
          attachmentVersion: "released-write",
        }),
      ).toBe(true);
    } else {
      first.state.handleChatDraftChange(caption, mentions);
      first.persistence.persistNow();
    }
    const waitForAttachments = (names: string[]) =>
      expect
        .poll(async () => {
          const result = await draftApi.readDurableComposerDraft(scope);
          return result.status === "found"
            ? Promise.all(result.draft.attachments.map(({ blob }) => blob.text()))
            : result.status;
        })
        .toEqual(names);
    await waitForAttachments(
      flow === "rotation" || flow === "checkpoint retirement"
        ? ["original bytes", "added bytes"]
        : ["original bytes"],
    );
    if (flow === "checkpoint retirement") {
      enterGoal(first);
      first.owner
        .attachmentInputProps(first.state)
        .onAttachmentsChange(first.state.chatAttachments.filter((item) => !item.browserAnnotation));
      first.persistence.persistNow();
      const hidden = async () => {
        const result = await draftApi.readDurableComposerDraft(scope);
        return result.status === "found"
          ? (result.draft.goalAttachments?.map(({ fileName }) => fileName) ?? [])
          : null;
      };
      await expect.poll(hidden).toEqual(["annotation.png"]);
      const next = createTestGatewayClient(request);
      replacePaneStagedAttachmentGatewayOwner(
        first.pane.context,
        first.pane.paneId,
        first.state,
        client,
        next,
        first.persistence,
      );
      first.state.client = next;
      await expect.poll(hidden).toEqual([]);
      first.persistence.stop();
      const reloaded = open(true, next);
      await reloaded.persistence.restoring;
      reloaded.owner.setGoalDraftMode(null);
      expect(reloaded.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([original]);
      return;
    }
    if (flow === "send" || flow === "restored goal exit order") {
      enterGoal(first);
      await expect
        .poll(() => draftApi.readDurableComposerDraft(scope))
        .toMatchObject({ status: "found", draft: { goalMode: { action: "edit" } } });
    }
    first.persistence.stop();
    if (flow === "staged Goal read restart") {
      first.persistence.start();
      await first.persistence.restoring;
      const oldReader = createDeferred();
      const spy = vi
        .spyOn(FileReader.prototype, "readAsDataURL")
        .mockImplementationOnce(() => oldReader.resolve());
      onTestFinished(() => spy.mockRestore());
      appendChatAttachmentFiles(
        [new File(["staged bytes"], "staged.txt", { type: "text/plain" })],
        first.owner.attachmentInputProps(first.state),
      );
      await oldReader.promise;
      enterGoal(first);
      const pending = first.owner.attachmentReads
        .project(first.state.chatAttachments)
        .find(({ state }) => state === "reading")!;
      first.owner.attachmentReads.remove(pending);
      const savedRevision = first.persistence.draftRevision;
      await expect
        .poll(() => draftApi.readDurableComposerDraft(scope))
        .toMatchObject({
          status: "found",
          draft: { revision: savedRevision, goalMode: { action: "edit" } },
        });
      first.persistence.restore({ preserveCurrent: true });
      const context = first.pane.context;
      preparePaneStagedAttachments(
        context,
        "p1",
        first.state,
        client,
        first.persistence.draftRevision,
        first.persistence.presentationOwner,
        first.persistence,
      );
      first.owner.dispose();
      const reopened = open(false);
      reopened.persistence.restore({ preserveCurrent: true });
      const custody = restorePaneStagedAttachments(context, "p1", reopened.state, client);
      const lookup = holdComposerDraftLookup();
      reopened.persistence.start(custody?.attachmentCustody);
      const releaseLookup = await lookup;
      try {
        expect(reopened.persistence.draftRevision).toBe(savedRevision);
        appendChatAttachmentFiles(
          [new File(["added bytes"], "added.png", { type: "image/png" })],
          reopened.owner.attachmentInputProps(reopened.state),
        );
        await expect
          .poll(() => reopened.state.chatAttachments.map(getChatAttachmentDataUrl))
          .toContain(added);
        reopened.persistence.persistNow();
        expect(reopened.persistence.draftRevision).toBeGreaterThan(savedRevision);
      } finally {
        releaseLookup();
      }
      await reopened.persistence.restoring;
      expect(reopened.state.chatGoalDraftMode?.action).toBe("edit");
      reopened.owner.setGoalDraftMode(null);
      await expect
        .poll(() => reopened.state.chatAttachments.map(({ fileName }) => fileName))
        .toContain("staged.txt");
      expect(reopened.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([
        original,
        `data:text/plain;base64,${btoa("staged bytes")}`,
        added,
      ]);
      return;
    }
    if (
      flow === "send without tab" ||
      flow === "first lookup" ||
      flow === "staged remount" ||
      flow === "unavailable first lookup" ||
      flow === "completed file before no-tab reload"
    ) {
      sessionStorage.removeItem(storageTargetForComposer(first.state).key);
    }
    if (
      flow === "Goal exit after removing an original waiting for metadata" ||
      flow === "Goal exit after removing an original admitted after metadata"
    ) {
      const lookup = holdComposerDraftLookup();
      const view = open();
      const releaseLookup = await lookup;
      const waiting = flow === "Goal exit after removing an original waiting for metadata";
      view.state.hello = {
        ...view.state.hello!,
        policy: { maxPayload: 256 * 1024 + 44, attachments: { maxBytes: 33, maxImageBytes: 33 } },
      };
      const props = view.owner.attachmentInputProps(view.state);
      const reads = view.owner.attachmentReads;
      const held = createDeferred();
      const complete: Array<() => void> = [];
      const nativeRead = Object.getOwnPropertyDescriptor(FileReader.prototype, "readAsDataURL")
        ?.value as FileReader["readAsDataURL"];
      const reader = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (
        this: FileReader,
        blob: Blob,
      ) {
        if (blob instanceof File && blob.name === "added.png") {
          complete.push(() => nativeRead.call(this, blob));
          held.resolve();
        } else {
          nativeRead.call(this, blob);
        }
      });
      onTestFinished(() => reader.mockRestore());
      expect(
        appendChatAttachmentFiles(
          [new File(["added bytes"], "added.png", { type: "image/png" })],
          props,
        ),
      ).toBe(1);
      const selection = reads
        .project(view.state.chatAttachments)
        .find(({ attachment }) => attachment.fileName === "added.png")!;
      expect(selection.state).toBe("waiting");
      expect(reader).not.toHaveBeenCalled();
      enterGoal(view);
      if (!waiting) {
        releaseLookup();
        await held.promise;
        expect(selection.state).toBe("reading");
        await view.persistence.restoring;
      }
      reads.remove(selection);
      removeDraftAttachment(selection.attachment, props);
      expect(
        reads
          .project(view.state.chatAttachments)
          .some(({ attachment }) => attachment.fileName === "added.png"),
      ).toBe(false);
      if (waiting) {
        expect(reader).not.toHaveBeenCalled();
        releaseLookup();
        await view.persistence.restoring;
      }
      expect(
        appendChatAttachmentFiles(
          [new File(["new file"], "new.txt", { type: "text/plain" })],
          props,
        ),
      ).toBe(1);
      expect(
        appendChatAttachmentFiles([new File(["x"], "overflow.txt", { type: "text/plain" })], props),
      ).toBe(0);
      view.owner.setGoalDraftMode(null);
      await expect.poll(() => complete.length).toBe(waiting ? 1 : 2);
      const restarts = complete.splice(0);
      restarts.at(-1)?.();
      await expect
        .poll(() => view.state.chatAttachments.map(getChatAttachmentDataUrl))
        .toEqual([original, added, "data:text/plain;base64," + btoa("new file")]);
      expect(view.state.chatGoalDraftMode).toBeNull();
      return;
    }
    if (flow === "waiting selection direct handoff") {
      const lookup = holdComposerDraftLookup();
      const source = open();
      const releaseLookup = await lookup;
      const register = (view: typeof source, region: "page" | "dock") => {
        const handoff = new ChatPaneComposerHandoff(source.pane.context, {
          state: () => view.state,
          owner: () => client,
          persistence: view.persistence,
          region: () => region,
          presented: () => true,
          takeAttachmentReads: () => view.owner.takeAttachmentReads(),
          adoptAttachmentReads: (reads) => view.owner.adoptAttachmentReads(reads, view.state),
        });
        onTestFinished(() => handoff.dispose());
        return handoff;
      };
      const reader = vi.spyOn(FileReader.prototype, "readAsDataURL");
      const target = open(false);
      try {
        register(source, "page");
        expect(
          appendChatAttachmentFiles(
            [new File(["added bytes"], "added.png", { type: "image/png" })],
            source.owner.attachmentInputProps(source.state),
          ),
        ).toBe(1);
        expect(reader).not.toHaveBeenCalled();
        register(target, "dock").claim();
      } finally {
        reader.mockRestore();
        releaseLookup();
      }
      await target.persistence.restoring;
      await expect
        .poll(() => target.state.chatAttachments.map(getChatAttachmentDataUrl))
        .toEqual([original, added]);
      expect(source.state.chatAttachments).toEqual([]);
      target.persistence.persistNow();
      await waitForAttachments(["original bytes", "added bytes"]);
      return;
    }
    if (flow === "first lookup") {
      const initial = open();
      initial.state.handleChatDraftChange("Edited before lookup");
      initial.persistence.persistNow();
      initial.persistence.stop();
      const reloaded = open();
      await reloaded.persistence.restoring;
      expect(reloaded.state.chatMessage).toBe("Edited before lookup");
      expect(reloaded.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([original]);
      await waitForAttachments(["original bytes"]);
      return;
    }

    if (flow === "unavailable first lookup") {
      const blocked = vi.spyOn(IDBIndex.prototype, "getAll").mockImplementation(() => {
        throw new DOMException("Recovery unavailable", "UnknownError");
      });
      onTestFinished(() => blocked.mockRestore());
      const fresh = open();
      fresh.state.chatReplyTarget = {
        messageId: "reply",
        sourceMessageId: "prior-message",
        text: "Prior prompt",
      };
      fresh.state.handleChatDraftChange("New plain text");
      await handleSendChat(fresh.state);
      expect(request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({
          message: "New plain text",
          replyToId: "prior-message",
          attachments: undefined,
        }),
        expect.anything(),
      );
      expect(fresh.state.chatReplyTarget).toBeNull();
      blocked.mockRestore();
      fresh.persistence.persistChangedState();
      await fresh.persistence.restoring;
      await waitForAttachments(["original bytes"]);
      expect(fresh.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([original]);
      expect(fresh.state.chatMessage).toBe("");
      expect(fresh.state.chatReplyTarget).toBeNull();
      expect(request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(1);
      return;
    }
    if (flow === "known-empty send") {
      first.persistence.start();
      await first.persistence.restoring;
      first.owner.attachmentInputProps(first.state).onAttachmentsChange([]);
      first.persistence.persistNow();
      await waitForAttachments([]);
      first.persistence.stop();
      const recovery = vi.spyOn(IDBIndex.prototype, "getAll").mockImplementation(() => {
        throw new DOMException("Recovery unavailable", "UnknownError");
      });
      onTestFinished(() => recovery.mockRestore());
      const reloaded = open();
      await reloaded.persistence.restoring;
      await handleSendChat(reloaded.state);
      expect(request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({ message: "Original caption", attachments: undefined }),
        expect.anything(),
      );
      return;
    }

    const held = createDeferred<() => void>();
    const read = Object.getOwnPropertyDescriptor(FileReader.prototype, "readAsDataURL")
      ?.value as FileReader["readAsDataURL"];
    const intercept = vi
      .spyOn(FileReader.prototype, "readAsDataURL")
      .mockImplementationOnce(function (this: FileReader, blob: Blob) {
        held.resolve(() => read.call(this, blob));
      });
    onTestFinished(() => intercept.mockRestore());
    let view = open();
    const release = await held.promise;
    expect(view.state.chatAttachments).toEqual([]);
    if (flow === "new selection during Send recovery") {
      view.state.handleChatDraftChange("Original caption");
      const sent = handleSendChat(view.state);
      const later = createDeferred<() => void>();
      const reader = vi
        .spyOn(FileReader.prototype, "readAsDataURL")
        .mockImplementationOnce(function (this: FileReader, blob: Blob) {
          later.resolve(() => read.call(this, blob));
        });
      onTestFinished(() => reader.mockRestore());
      expect(
        appendChatAttachmentFiles(
          [new File(["later file"], "later.pdf", { type: "application/pdf" })],
          view.owner.attachmentInputProps(view.state),
        ),
      ).toBe(1);
      const finish = await later.promise;
      release();
      await sent;
      expect(request.mock.calls.filter(([method]) => method === "chat.send")).toEqual([]);
      expect(view.state.chatMessage).toBe("Original caption");
      finish();
      await expect.poll(() => view.owner.attachmentReads.pendingReads).toBe(0);
      await handleSendChat(view.state);
      expect(request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({
          message: "Original caption",
          attachments: [
            expect.objectContaining({ content: btoa("original bytes") }),
            expect.objectContaining({ fileName: "later.pdf", content: btoa("later file") }),
          ],
        }),
        expect.anything(),
      );
      return;
    }
    if (flow === "toolbar Stop during Send recovery") {
      const { state, pane, persistence } = view;
      state.chatRunId = "active-test-run";
      const hello = sessionMutationGatewayHello(["operator.write"]);
      hello.features = { ...hello.features, capabilities: [SESSION_ABORT_KEEPS_QUEUE] };
      state.hello = hello;
      state.sessionsResult = {
        ...createSessionsListResult(),
        sessions: [
          {
            key: state.sessionKey,
            kind: "direct",
            sessionId: "stop-session",
            sharingRole: "owner",
            hasActiveRun: true,
            activeRunIds: ["active-test-run"],
            status: "running",
            updatedAt: 1,
          },
        ],
      };
      const stop = createChatPaneSessionActionCallbacks({
        getSnapshot: () => ({ ...pane.context.gateway.snapshot, hello }),
        state,
        sessionParticipationBlocked: false,
        onDenied: vi.fn(),
        onRewind: vi.fn(async () => true),
        onFork: vi.fn(async () => {}),
      }).onAbort;
      const send = handleSendChat(state);
      try {
        expect(stop).toBeTypeOf("function");
        stop?.();
        await expect
          .poll(() => request.mock.calls.some(([method]) => method.endsWith(".abort")))
          .toBe(true);
        state.chatRunId = null;
        state.sessionsResult = { ...createSessionsListResult(), sessions: [] };
      } finally {
        release();
      }
      await persistence.restoring;
      await send;
      expect(state.chatQueue).toEqual([]);
      expect(request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
      expect(state.chatMessage).toBe("Original caption");
      expect(state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([original]);
      return;
    }
    if (flow === "caption before hydration reload") {
      try {
        view.state.chatReplyTarget = null;
        view.state.handleChatDraftChange("New caption before decoding");
        view.persistence.persistNow();
        view.persistence.stop();
        sessionStorage.removeItem(storageTargetForComposer(view.state).key);
        const reopened = open();
        await reopened.persistence.restoring;
        expect(reopened.state.chatMessage).toBe("New caption before decoding");
        expect(reopened.state.chatReplyTarget).toBeNull();
        expect(reopened.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([original]);
      } finally {
        release();
      }
      return;
    }
    if (flow === "restored goal exit order") {
      release();
      await view.persistence.restoring;
      expect(view.state.chatGoalDraftMode?.action).toBe("edit");
      const slow = createDeferred<() => void>();
      intercept.mockImplementationOnce(function (this: FileReader, blob: Blob) {
        slow.resolve(() => read.call(this, blob));
      });
      appendChatAttachmentFiles(
        [
          new File(["slow bytes"], "slow.txt", { type: "text/plain" }),
          new File(["fast bytes"], "fast.txt", { type: "text/plain" }),
        ],
        view.owner.attachmentInputProps(view.state),
      );
      const finish = await slow.promise;
      try {
        await expect
          .poll(() => view.state.chatAttachments.map(({ fileName }) => fileName))
          .toContain("fast.txt");
        view.owner.setGoalDraftMode(null);
      } finally {
        finish();
      }
      await expect.poll(() => view.owner.attachmentReads.pendingReads).toBe(0);
      expect(
        view.owner.attachmentReads
          .project(view.state.chatAttachments)
          .slice(1)
          .map(({ attachment }) => readPastedText(attachment)),
      ).toEqual(["slow bytes", "fast bytes"]);
      await handleSendChat(view.state);
      expect(request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({
          message: "Original caption",
          attachments: [
            expect.objectContaining({ content: btoa("original bytes") }),
            expect.objectContaining({ content: btoa("slow bytes") }),
            expect.objectContaining({ content: btoa("fast bytes") }),
          ],
        }),
        expect.anything(),
      );
      return;
    }
    if (
      flow === "completed file before reload" ||
      flow === "completed file before released-shape reload" ||
      flow === "completed file before no-tab reload"
    ) {
      const noTab = flow === "completed file before no-tab reload";
      const committed = createDeferred();
      const initialRestore = view.persistence.restoring;
      let acknowledge: (() => void) | undefined;
      let holdAcknowledgment = true;
      const commit = noTab
        ? vi.spyOn(IDBTransaction.prototype, "addEventListener").mockImplementation(function (
            this: IDBTransaction,
            type,
            listener,
            options,
          ) {
            if (
              holdAcknowledgment &&
              this.mode === "readwrite" &&
              type === "complete" &&
              typeof listener === "function"
            ) {
              holdAcknowledgment = false;
              EventTarget.prototype.addEventListener.call(
                this,
                type,
                (event) => {
                  acknowledge = () => listener.call(this, event);
                  committed.resolve();
                },
                options,
              );
              return;
            }
            EventTarget.prototype.addEventListener.call(this, type, listener, options);
          })
        : undefined;
      try {
        appendChatAttachmentFiles(
          [new File(["added bytes"], "added.png", { type: "image/png" })],
          view.owner.attachmentInputProps(view.state),
        );
        await expect
          .poll(() => view.state.chatAttachments.map(getChatAttachmentDataUrl))
          .toEqual([added]);
        view.persistence.persistNow();
        const expectedUrls = [original, added];
        const expectedBytes = ["original bytes", "added bytes"];
        if (noTab) {
          await committed.promise;
          commit?.mockRestore();
          await waitForAttachments(expectedBytes);
          expect(view.persistence.restoring).toBe(initialRestore);
          appendChatAttachmentFiles(
            [new File(["second addition"], "second.png", { type: "image/png" })],
            view.owner.attachmentInputProps(view.state),
          );
          const second = `data:image/png;base64,${btoa("second addition")}`;
          await expect
            .poll(() => view.state.chatAttachments.map(getChatAttachmentDataUrl))
            .toContain(second);
          view.persistence.persistNow();
          await expect.poll(() => view.persistence.restoring !== initialRestore).toBe(true);
          await view.persistence.restoring;
          expectedUrls.push(second);
          expectedBytes.push("second addition");
          await waitForAttachments(expectedBytes);
          expect(view.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(expectedUrls);
          expect(view.state.chatMessage).toBe(caption);
          expect(view.state.chatReplyTarget).toEqual(savedReply);
        }
        view.persistence.stop();
        if (noTab) {
          sessionStorage.removeItem(storageTargetForComposer(view.state).key);
        }
        const reloaded = open();
        await reloaded.persistence.restoring;
        expect(reloaded.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual(expectedUrls);
        await waitForAttachments(expectedBytes);
        if (noTab) {
          expect(reloaded.state.chatMessage).toBe(caption);
          expect(reloaded.state.chatReplyTarget).toEqual(savedReply);
        }
      } finally {
        commit?.mockRestore();
        acknowledge?.();
        release();
      }
      return;
    }
    if (flow === "live goal exit order") {
      const slow = createDeferred<() => void>();
      intercept.mockImplementationOnce(function (this: FileReader, blob: Blob) {
        slow.resolve(() => read.call(this, blob));
      });
      appendChatAttachmentFiles(
        [new File(["slow bytes"], "slow.txt", { type: "text/plain" })],
        view.owner.attachmentInputProps(view.state),
      );
      const complete = await slow.promise;
      try {
        enterGoal(view);
        release();
        await view.persistence.restoring;
        view.owner.setGoalDraftMode(null);
      } finally {
        complete();
      }
      await expect.poll(() => view.owner.attachmentReads.pendingReads).toBe(0);
      expect(
        view.owner.attachmentReads
          .project(view.state.chatAttachments)
          .map(({ attachment }) => getChatAttachmentDataUrl(attachment)),
      ).toEqual([original, `data:text/plain;base64,${btoa("slow bytes")}`]);
      await handleSendChat(view.state);
      expect(request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({
          message: "Original caption",
          attachments: [
            expect.objectContaining({ content: btoa("original bytes") }),
            expect.objectContaining({ content: btoa("slow bytes") }),
          ],
        }),
        expect.anything(),
      );
      return;
    }
    if (flow === "preview order") {
      view.owner.attachmentInputProps(view.state).onAttachmentsChange([
        {
          id: "added",
          mimeType: "text/plain",
          origin: "paste",
          dataUrl: `data:text/plain;base64,${btoa("added bytes")}`,
        },
      ]);
      view.owner.attachmentReads.project(view.state.chatAttachments);
      const pendingFile = createDeferred<() => void>();
      intercept.mockImplementationOnce(function (this: FileReader, blob: Blob) {
        pendingFile.resolve(() => read.call(this, blob));
      });
      appendChatAttachmentFiles(
        [new File(["pending bytes"], "pending.txt", { type: "text/plain" })],
        view.owner.attachmentInputProps(view.state),
      );
      const complete = await pendingFile.promise;
      view.owner.attachmentInputProps(view.state).onAttachmentsChange([
        ...view.state.chatAttachments,
        {
          id: "later",
          mimeType: "text/plain",
          origin: "paste",
          dataUrl: `data:text/plain;base64,${btoa("later bytes")}`,
        },
      ]);
      view.owner.attachmentReads.project(view.state.chatAttachments);
      release();
      await view.persistence.restoring;
      complete();
      await expect.poll(() => view.owner.attachmentReads.pendingReads).toBe(0);
      const preview = view.owner.attachmentReads.project(view.state.chatAttachments);
      expect(preview.map(({ attachment }) => readPastedText(attachment))).toEqual([
        "original bytes",
        "added bytes",
        "pending bytes",
        "later bytes",
      ]);
      await handleSendChat(view.state);
      expect(request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({
          message: "Original caption\n\noriginal bytes\n\nadded bytes\n\nlater bytes",
          attachments: [
            expect.objectContaining({ fileName: "pending.txt", content: btoa("pending bytes") }),
          ],
        }),
        expect.anything(),
      );
      return;
    }
    if (flow === "send after recall") {
      recordNonTranscriptInputHistory(view.state, "Recalled prompt");
      const recalled = (key: "ArrowUp" | "ArrowDown") =>
        view.state.handleChatInputHistoryKey({ key, selectionStart: 0, selectionEnd: 0 });
      expect(view.state.chatMentions).toEqual(mentions);
      const sent = handleSendChat(view.state);
      try {
        expect(await recalled("ArrowUp")).toBe(true);
        expect(view.state.chatMessage).toBe("Recalled prompt");
      } finally {
        release();
      }
      await sent;
      expect(request.mock.calls.filter(([method]) => method === "chat.send")).toEqual([]);
      expect(await recalled("ArrowDown")).toBe(true);
      await handleSendChat(view.state);
      expect(request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({
          message: caption,
          mentions,
          attachments: [expect.objectContaining({ content: btoa("original bytes") })],
        }),
        expect.anything(),
      );
      return;
    }
    if (flow === "send" || flow === "send without tab") {
      if (flow === "send") {
        expect(view.state.chatGoalDraftMode?.action).toBe("edit");
        view.owner.setGoalDraftMode(null);
      } else {
        view.state.handleChatDraftChange("Original caption");
      }
      const sent = handleSendChat(view.state);
      release();
      await sent;
      expect(request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({
          message: "Original caption",
          attachments: [expect.objectContaining({ content: btoa("original bytes") })],
        }),
        expect.anything(),
      );
      return;
    }
    if (flow === "rotation") {
      const next = createTestGatewayClient(request);
      replacePaneStagedAttachmentGatewayOwner(
        view.pane.context,
        view.pane.paneId,
        view.state,
        client,
        next,
        view.persistence,
      );
      view.state.client = next;
      release();
      await view.persistence.restoring;
      expect(view.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([original]);
      await waitForAttachments(["original bytes"]);
      return;
    }
    try {
      appendChatAttachmentFiles(
        [new File(["added bytes"], "added.png", { type: "image/png" })],
        view.owner.attachmentInputProps(view.state),
      );
      await expect
        .poll(() => view.state.chatAttachments.map(getChatAttachmentDataUrl))
        .toEqual([added]);
      if (flow === "staged remount") {
        const context = view.pane.context;
        preparePaneStagedAttachments(
          context,
          "p1",
          view.state,
          client,
          view.persistence.draftRevision,
          view.persistence.presentationOwner,
          view.persistence,
        );
        view.persistence.stop();
        view = open(false);
        view.persistence.restore({ preserveCurrent: true });
        const staged = restorePaneStagedAttachments(context, "p1", view.state, client);
        view.persistence.start(staged?.attachmentCustody);
      } else if (flow === "handoff") {
        const context = view.pane.context;
        const register = (mounted: typeof view, region: "page" | "dock") => {
          const handoff = new ChatPaneComposerHandoff(context, {
            state: () => mounted.state,
            owner: () => client,
            persistence: mounted.persistence,
            region: () => region,
            presented: () => true,
            takeAttachmentReads: () => mounted.owner.takeAttachmentReads(),
            adoptAttachmentReads: (reads) =>
              mounted.owner.adoptAttachmentReads(reads, mounted.state),
          });
          onTestFinished(() => handoff.dispose());
          return handoff;
        };
        register(view, "page");
        view = open(false);
        register(view, "dock").claim();
      } else {
        enterGoal(view);
      }
    } finally {
      release();
    }
    await view.persistence.restoring;
    if (flow === "checkpoint") {
      const file = view.state.chatAttachments.find(({ fileName }) => fileName === "added.png")!;
      releaseChatAttachmentPayload(file.id);
      view.owner
        .attachmentInputProps(view.state)
        .onAttachmentsChange(view.state.chatAttachments.filter((item) => item !== file));
      view.owner.setGoalDraftMode(null);
    }
    expect(view.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([original, added]);
    view.persistence.persistNow();
    await waitForAttachments(["original bytes", "added bytes"]);
    view.persistence.stop();
    const reloaded = open();
    await reloaded.persistence.restoring;
    expect(reloaded.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([original, added]);
  },
);

it("atomically consumes pending dictation with the draft across competing tabs", async () => {
  const scope = {
    gatewayOwner: namespace,
    recoveryScope: "dictation-owner",
    scopeKey: "chat:v3:agent:main:dictation",
  };
  for (const id of ["first", "second", "discarded"]) {
    await expect(
      draftApi.updatePendingComposerDictation(scope, { add: id, isCurrent: () => true }),
    ).resolves.toEqual({ status: "persisted" });
  }
  await expect(draftApi.readDurableComposerDraft(scope)).resolves.toMatchObject({
    status: "not-found",
    pendingDictationIds: ["first", "second", "discarded"],
  });
  await expect(
    draftApi.readDurableComposerDraft({ ...scope, recoveryScope: "other-account" }),
  ).resolves.toEqual({ status: "not-found" });
  const write = (revision: number, text: string, expectedRevision: number, consume?: string) =>
    draftApi.writeDurableComposerDraft(
      scope,
      { revision, text, attachments: [] },
      {
        expectedRevision,
        writeId: text || "clear",
        ...(consume ? { consumeDictation: { recordingId: consume, isCurrent: () => true } } : {}),
      },
    );
  await write(1, "Other tab's edit", 0);
  await expect(write(2, "Stale transcript overwrite", 0, "first")).resolves.toEqual({
    status: "conflict",
  });
  await expect(draftApi.readDurableComposerDraft(scope)).resolves.toMatchObject({
    status: "found",
    draft: { text: "Other tab's edit" },
    pendingDictationIds: ["first", "second", "discarded"],
  });
  const outcomes = await Promise.all([
    write(2, "Other tab's edit\n\nOne transcript", 1, "first"),
    write(3, "Duplicate transcript", 1, "first"),
  ]);
  expect(outcomes.map(({ status }) => status)).toEqual(["persisted", "dictation-missing"]);
  await expect(draftApi.readDurableComposerDraft(scope)).resolves.toMatchObject({
    status: "found",
    draft: { text: "Other tab's edit\n\nOne transcript" },
    pendingDictationIds: ["second", "discarded"],
  });
  await draftApi.updatePendingComposerDictation(scope, { remove: "discarded" });
  await write(4, "", 2);
  await expect(draftApi.readDurableComposerDraft(scope)).resolves.toMatchObject({
    status: "not-found",
    pendingDictationIds: ["second"],
  });
  await draftApi.retireDurableComposerDraft(scope, 4);
  expect(await draftApi.readDurableComposerDraft(scope)).not.toHaveProperty("pendingDictationIds");
});

it("reconciles recovery against the winning tab and inserts after an explicit choice", async () => {
  type State = NonNullable<
    ReturnType<ConstructorParameters<typeof composer.ChatComposerPersistence>[0]>
  >;
  const state: State = {
    settings: { gatewayUrl: namespace + ":dictation-reconcile" },
    sessionKey: "agent:main:dictation-reconcile",
    chatMessage: "",
    chatAttachments: [],
    chatQueue: [],
    client: { recoveryScope: "dictation-owner", recoveryScopeReady: true },
    connected: true,
    selectedChatSessionIncognito: false,
  };
  const persistence = new composer.ChatComposerPersistence(() => state);
  persistence.start();
  onTestFinished(() => persistence.stop());
  await persistence.restoring;
  const recovery = persistence.dictationRecovery("session", () => true)!;
  const scope = persistence.durableScope!;
  await recovery.track("first", () => true);
  await recovery.track("second", () => true);
  const first = (draft: string) => (draft ? draft + "\n\nFirst recovery" : "First recovery");
  await draftApi.writeDurableComposerDraft(
    scope,
    { revision: 1, text: "Newer draft from another tab", attachments: [] },
    {
      expectedRevision: 0,
      writeId: "other-tab",
    },
  );
  await expect(recovery.commit("first", first, () => true)).resolves.toBeUndefined();
  await persistence.restoring;
  expect(state.chatMessage).toBe("Newer draft from another tab");
  await expect(recovery.commit("first", first, () => true)).resolves.toBe("saved");
  expect(state.chatMessage).toBe("Newer draft from another tab\n\nFirst recovery");
  await expect(recovery.commit("first", first, () => true)).resolves.toBe("handled");
  expect(await recovery.list()).toEqual(["second"]);
  state.chatMessage = "";
  persistence.schedule();
  await expect(
    recovery.commit(
      "second",
      () => "Second recovery",
      () => true,
    ),
  ).resolves.toBe("saved");
  expect(state.chatMessage).toBe("Second recovery");
  expect(await recovery.list()).toEqual([]);
  await recovery.track("normal", () => true);
  await expect(
    recovery.commit(
      "normal",
      () => "Second recovery and live dictated text",
      () => true,
    ),
  ).resolves.toBe("saved");
  expect(state.chatMessage).toBe("Second recovery and live dictated text");
  expect(await recovery.list()).toEqual([]);
  const settled = await draftApi.readDurableComposerDraft(scope);
  expect(settled).toMatchObject({ status: "found", draft: { text: state.chatMessage } });
  persistence.persistNow();
  expect(persistence.draftRevision).toBe(settled.status === "found" ? settled.draft.revision : -1);
  expect(await draftApi.readDurableComposerDraft(scope)).toEqual(settled);
});

it.each(["oversized", "missing payload"])(
  "keeps live attachments when dictation consumes its ID with %s",
  async (kind) => {
    type State = NonNullable<
      ReturnType<ConstructorParameters<typeof composer.ChatComposerPersistence>[0]>
    >;
    const state: State = {
      settings: { gatewayUrl: namespace + ":dictation-attachment:" + kind },
      sessionKey: "agent:main:dictation-attachment",
      chatMessage: "",
      chatAttachments: [],
      chatQueue: [],
      client: { recoveryScope: "dictation-owner", recoveryScopeReady: true },
      connected: true,
      selectedChatSessionIncognito: false,
    };
    const persistence = new composer.ChatComposerPersistence(() => state);
    persistence.start();
    onTestFinished(() => persistence.stop());
    await persistence.restoring;
    const recovery = persistence.dictationRecovery("session", () => true)!;
    expect(await recovery.track("recording", () => true)).toBe(true);
    const attachment = { id: "live-attachment-" + kind, mimeType: "image/png" };
    if (kind === "oversized") {
      registerChatAttachmentPayload({
        attachment,
        dataUrl: "data:image/png;base64,AA==",
        file: new File([new Uint8Array(26 * 1024 * 1024)], "large.png", { type: "image/png" }),
      });
      onTestFinished(() => releaseChatAttachmentPayloads([attachment]));
    }
    state.chatAttachments = [attachment];
    const prepare = () => "Keep this dictated text";
    await expect(recovery.commit("recording", prepare, () => true)).resolves.toBe("saved");
    expect(state.chatMessage).toBe(prepare());
    expect(state.chatAttachments).toEqual([attachment]);
    await expect(
      draftApi.readDurableComposerDraft(persistence.durableScope!),
    ).resolves.toMatchObject({
      status: "found",
      draft: { text: prepare(), attachments: [] },
    });
    expect(await recovery.list()).toEqual([]);
    await expect(recovery.commit("recording", prepare, () => true)).resolves.toBe("handled");
  },
);

it.each(["entry", "remove", "exit", "early cancel"])(
  "recovers committed payloads after an interrupted goal %s",
  async (phase) => {
    type State = NonNullable<
      ReturnType<ConstructorParameters<typeof composer.ChatComposerPersistence>[0]>
    >;
    const gatewayUrl = namespace + ":goal-checkpoint-reload:" + phase;
    const scope = {
      gatewayOwner: gatewayUrl,
      recoveryScope: "goal-checkpoint-owner",
      scopeKey: "chat:v3:agent:main:goal-checkpoint\u0000agent:main",
    };
    const file = (name: string) => ({
      blob: new Blob([name + " bytes"]),
      mimeType: "text/plain",
      fileName: name + ".txt",
    });
    await draftApi.writeDurableComposerDraft(
      scope,
      {
        revision: 1,
        text: "Chat draft",
        attachments: [file("original")],
      },
      { expectedRevision: 0, writeId: "legacy-attachments" },
    );
    const open = () => {
      const state: State = {
        settings: { gatewayUrl },
        sessionKey: "agent:main:goal-checkpoint",
        chatMessage: "",
        chatAttachments: [],
        chatQueue: [],
        client: { recoveryScope: scope.recoveryScope, recoveryScopeReady: true },
        connected: true,
        selectedChatSessionIncognito: false,
      };
      let mounted = true;
      const persistence = new composer.ChatComposerPersistence(() => (mounted ? state : undefined));
      const close = () => {
        mounted = false;
        persistence.stop();
      };
      onTestFinished(close);
      persistence.restore();
      persistence.start();
      return { state, persistence, close };
    };
    const first = open();
    await first.persistence.restoring;
    expect(first.state.chatAttachments?.map(({ fileName }) => fileName)).toEqual(["original.txt"]);
    const original = first.state.chatAttachments ?? [];
    first.state.chatGoalDraftMode = {
      action: "edit",
      goalId: "goal",
      previousDraft: {
        chatMessage: first.state.chatMessage,
        chatAttachments: original,
      },
    };
    first.state.chatMessage = "Goal objective";
    const persist = (opened: ReturnType<typeof open>) => {
      opened.persistence.schedule();
      opened.persistence.persistNow();
    };
    if (phase !== "entry") {
      const [added] = await chatPersistence.hydrateDurableComposerAttachments([file("added")]);
      first.state.chatAttachments = [...original, added];
      persist(first);
      await expect
        .poll(() => draftApi.readDurableComposerDraft(scope))
        .toMatchObject({
          status: "found",
          draft: {
            text: "Goal objective",
            attachments: [{ fileName: "original.txt" }, { fileName: "added.txt" }],
          },
        });
    }
    if (phase === "exit" || phase === "early cancel") {
      first.state.chatAttachments = first.state.chatAttachments?.slice(1);
      persist(first);
      await expect
        .poll(() => draftApi.readDurableComposerDraft(scope))
        .toMatchObject({ status: "found", draft: { revision: first.persistence.draftRevision } });
    }
    if (phase === "early cancel") {
      first.close();
      const reloaded = open();
      const mode = reloaded.state.chatGoalDraftMode;
      expect(mode?.action).toBe("edit");
      expect(reloaded.state.chatAttachments).toEqual([]);
      reloaded.persistence.setUnresolvedGoalAttachmentVisibility?.(false);
      reloaded.state.chatGoalDraftMode = null;
      reloaded.state.chatMessage = "Chat draft";
      persist(reloaded);
      await reloaded.persistence.restoring;
      expect(reloaded.state.chatGoalDraftMode).toBeNull();
      expect(reloaded.state.chatMessage).toBe("Chat draft");
      expect(reloaded.state.chatAttachments?.map(({ fileName }) => fileName)).toEqual([
        "original.txt",
        "added.txt",
      ]);
      return;
    }
    const put = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, "put")
      ?.value as IDBObjectStore["put"];
    let interrupted = false;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === "composerDrafts" && value.scopeKey === scope.scopeKey) {
        interrupted = true;
        this.transaction.abort();
        throw new DOMException("Interrupted draft write", "AbortError");
      }
      return key === undefined ? put.call(this, value) : put.call(this, value, key);
    };
    onTestFinished(() => {
      IDBObjectStore.prototype.put = put;
    });
    if (phase === "exit") {
      first.state.chatAttachments = [...original, ...(first.state.chatAttachments ?? [])];
      first.state.chatGoalDraftMode = null;
      first.state.chatMessage = "Chat draft";
    } else {
      first.state.chatAttachments = first.state.chatAttachments?.slice(1);
    }
    persist(first);
    await expect.poll(() => interrupted).toBe(true);
    first.close();
    IDBObjectStore.prototype.put = put;
    const reloaded = open();
    await reloaded.persistence.restoring;
    expect(reloaded.state.chatMessage).toBe(phase === "exit" ? "Chat draft" : "Goal objective");
    const names = reloaded.state.chatAttachments?.map(({ fileName }) => fileName);
    expect(names).toEqual(
      phase === "exit" ? ["original.txt", "added.txt"] : phase === "remove" ? ["added.txt"] : [],
    );
    const mode = reloaded.state.chatGoalDraftMode;
    if (phase === "exit") {
      expect(mode).toBeNull();
      expect(reloaded.state.chatAttachments?.[0]?.dataUrl).toBe(
        "data:text/plain;base64," + btoa("original bytes"),
      );
    } else {
      expect(mode?.action === "edit" && mode.previousDraft.chatAttachments?.[0]?.dataUrl).toBe(
        "data:text/plain;base64," + btoa("original bytes"),
      );
    }
  },
);

it.each(["reload", "same tab"])("keeps removals after a failed write (%s)", async (recovery) => {
  type State = NonNullable<
    ReturnType<ConstructorParameters<typeof composer.ChatComposerPersistence>[0]>
  >;
  const gatewayUrl = `${namespace}:caption-reload:${recovery}`;
  const scope = {
    gatewayOwner: gatewayUrl,
    recoveryScope: "caption-reload-owner",
    scopeKey: "chat:v3:agent:main:caption-reload\u0000agent:main",
  };
  await draftApi.writeDurableComposerDraft(
    scope,
    {
      revision: 1,
      text: "Review this",
      attachments: [
        { blob: new Blob(["saved bytes"]), mimeType: "text/plain", fileName: "saved.txt" },
      ],
    },
    { expectedRevision: 0, writeId: "saved" },
  );
  const open = () => {
    const state: State = {
      settings: { gatewayUrl },
      sessionKey: "agent:main:caption-reload",
      chatMessage: "",
      chatAttachments: [],
      chatQueue: [],
      client: { recoveryScope: scope.recoveryScope, recoveryScopeReady: true },
      connected: true,
      selectedChatSessionIncognito: false,
    };
    let owner: State | undefined = state;
    const persistence = new composer.ChatComposerPersistence(() => owner);
    const close = () => {
      owner = undefined;
      persistence.stop();
      releaseChatAttachmentPayloads(state.chatAttachments);
    };
    onTestFinished(close);
    persistence.restore();
    persistence.start();
    return { state, persistence, close };
  };
  const first = open();
  await expect
    .poll(() => first.state.chatAttachments?.map((file) => file.fileName))
    .toEqual(["saved.txt"]);
  const put = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, "put")
    ?.value as IDBObjectStore["put"];
  let interrupt = true;
  let interrupted = 0;
  IDBObjectStore.prototype.put = function (value, key) {
    if (interrupt && this.name === "composerDrafts" && value.scopeKey === scope.scopeKey) {
      interrupted += 1;
      this.transaction.abort();
      throw new DOMException("Interrupted draft write", "AbortError");
    }
    return key === undefined ? put.call(this, value) : put.call(this, value, key);
  };
  onTestFinished(() => {
    IDBObjectStore.prototype.put = put;
  });
  first.state.chatMessage = "Review this!";
  first.persistence.schedule();
  first.persistence.persistNow();
  await expect.poll(() => interrupted).toBe(1);
  expect(await draftApi.readDurableComposerDraft(scope)).toMatchObject({
    status: "found",
    draft: { text: "Review this" },
  });
  first.close();
  interrupt = false;

  const reloaded = open();
  await expect
    .poll(() => reloaded.state.chatAttachments?.map((file) => file.fileName))
    .toEqual(["saved.txt"]);
  expect(reloaded.state.chatMessage).toBe("Review this!");
  expect(reloaded.state.chatAttachments?.[0]?.dataUrl).toBe(
    "data:text/plain;base64,c2F2ZWQgYnl0ZXM=",
  );
  await expect
    .poll(() => draftApi.readDurableComposerDraft(scope))
    .toMatchObject({ status: "found", draft: { text: "Review this!" } });

  interrupt = true;
  releaseChatAttachmentPayloads(reloaded.state.chatAttachments);
  reloaded.state.chatAttachments = [];
  reloaded.persistence.schedule();
  reloaded.persistence.persistNow();
  await expect.poll(() => interrupted).toBe(2);
  interrupt = false;
  if (recovery === "same tab") {
    reloaded.state.chatMessage = "Edited after removal";
    reloaded.persistence.schedule();
    reloaded.persistence.persistNow();
    await expect
      .poll(() => draftApi.readDurableComposerDraft(scope))
      .toMatchObject({
        status: "found",
        draft: { text: "Edited after removal", attachments: [] },
      });
    expect(reloaded.state.chatAttachments).toEqual([]);
    return;
  }
  reloaded.close();
  const removed = open();
  await expect
    .poll(() => draftApi.readDurableComposerDraft(scope))
    .toMatchObject({ status: "found", draft: { text: "Review this!", attachments: [] } });
  expect(removed.state.chatAttachments).toEqual([]);
  expect(removed.state.chatMessage).toBe("Review this!");
});

it("keeps a committed original when the combined goal draft exceeds the attachment cap", async () => {
  const scope = {
    gatewayOwner: namespace,
    recoveryScope: "attachment-cap",
    scopeKey: "chat:v3:agent:main:cap",
  };
  const attachment = (draftId: string) => ({
    draftId,
    mimeType: "application/octet-stream",
    fileName: draftId,
    blob: new Blob([new Uint8Array(13 * 1024 * 1024), draftId]),
  });
  const original = attachment("original");
  const added = attachment("added");
  const save = (
    revision: number,
    expectedRevision: number,
    attachments: (typeof original)[],
    attachmentManifest: { visible: string[]; original?: string[] },
  ) =>
    draftApi.writeDurableComposerDraft(
      scope,
      { revision, attachments, attachmentManifest, text: "Keep the caption" },
      { expectedRevision, writeId: String(revision) },
    );
  await expect(save(1, 0, [original], { visible: ["original"] })).resolves.toMatchObject({
    status: "persisted",
  });
  await expect(
    save(2, 1, [added, original], { visible: ["added"], original: ["original"] }),
  ).resolves.toMatchObject({ status: "payload-too-large" });
  const recovered = await draftApi.readDurableComposerDraft(scope);
  expect(recovered).toMatchObject({
    status: "found",
    draft: {
      text: "Keep the caption",
      attachments: [],
      goalAttachments: [{ fileName: "original" }],
    },
  });
  if (recovered.status === "found") {
    expect(await recovered.draft.goalAttachments?.[0]?.blob.slice(-8).text()).toBe("original");
  }
  await expect(draftApi.retireDurableComposerDraft(scope, 2)).resolves.toMatchObject({
    status: "persisted",
  });
  const database = await databaseApi.openControlUiDatabase();
  const transaction = database.transaction("composerDrafts", "readonly");
  const retired = await databaseApi.requestResult<unknown>(
    transaction
      .objectStore("composerDrafts")
      .get(JSON.stringify([scope.gatewayOwner, scope.recoveryScope, scope.scopeKey])),
  );
  expect(retired).toMatchObject({ attachments: [] });
  expect(retired).not.toHaveProperty("goalAttachments");
});

const store = {
  read: draftApi.readDurableComposerDraft,
  write: draftApi.writeDurableComposerDraft,
  retire: draftApi.retireDurableComposerDraft,
  restore: draftApi.restoreDurableComposerRecovery,
  prepare: draftApi.prepareDurableComposerRecovery,
  seed(
    scope: Parameters<typeof draftApi.writeDurableComposerDraft>[0],
    text: string,
    revision: number,
    writeId: string,
    attachments: Parameters<typeof draftApi.writeDurableComposerDraft>[1]["attachments"] = [],
  ) {
    return draftApi.writeDurableComposerDraft(
      scope,
      { text, revision, attachments },
      { expectedRevision: 0, writeId },
    );
  },
};

async function expireDraft(scope: Parameters<typeof store.read>[0]) {
  const database = await databaseApi.requestResult(indexedDB.open("openclaw-control-ui"));
  const transaction = database.transaction("composerDrafts", "readwrite");
  const records = transaction.objectStore("composerDrafts");
  const key = JSON.stringify([scope.gatewayOwner, scope.recoveryScope, scope.scopeKey]);
  const record = await databaseApi.requestResult(records.get(key));
  records.put({ ...record, updatedAt: Date.now() - 8 * 24 * 60 * 60 * 1_000 });
  await databaseApi.transactionComplete(transaction);
  database.close();
}

it("does not reuse a cached composer owner while reconnect authentication is unresolved", async () => {
  const draftStore = store;
  const client = { recoveryScope: "credential-a", recoveryScopeReady: true };
  const state = {
    settings: { gatewayUrl: `${namespace}:owner-fence-gateway` },
    hello: null,
    sessionKey: "agent:main:owner-fence",
    chatMessage: "",
    chatAttachments: [],
    chatQueue: [],
    client,
    connected: true,
    selectedChatSessionIncognito: false,
  };
  const scope = {
    gatewayOwner: state.settings.gatewayUrl,
    recoveryScope: client.recoveryScope,
    scopeKey: `chat:v3:${scopes.storedChatOutboxScopeKey(
      sessionKeys.resolveUiConversationIdentity(state, state.sessionKey),
    )}`,
  };
  const persistence = new composer.ChatComposerPersistence(() => state);
  persistence.start();
  onTestFinished(() => persistence.stop());
  state.connected = false;
  client.recoveryScopeReady = false;
  state.chatMessage = "authenticated offline draft";
  persistence.persistChangedState();
  let offlineStored = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const stored = await draftStore.read(scope);
    if (stored.status === "found" && stored.draft.text === state.chatMessage) {
      offlineStored = true;
      break;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  if (!offlineStored) {
    throw new Error("offline composer draft did not settle");
  }

  state.connected = true;
  state.chatMessage = "unresolved reconnect draft";
  persistence.persistChangedState();
  await Promise.resolve();
  await draftStore.seed(
    { ...scope, recoveryScope: "credential-b", scopeKey: "reconnect-barrier" },
    "barrier",
    1,
    "reconnect-barrier",
  );
  const result = await draftStore.read(scope);

  expect(result).toMatchObject({
    status: "found",
    draft: { text: "authenticated offline draft" },
  });
});

it("migrates identifiable attachment drafts and atomically retains failed or conflicting recovery", async () => {
  const owner = {
    gatewayOwner: `${namespace}:migration-gateway`,
    recoveryScope: "migration-account",
  };
  const qualified = { ...owner, scopeKey: "agent:work:main\u0000agent:work" };
  const ambiguous = { ...owner, scopeKey: "global\u0000agent:work" };
  const attachment = {
    blob: new Blob(["preserve these bytes"], { type: "text/plain" }),
    mimeType: "text/plain",
    fileName: "saved.txt",
  };
  for (const scope of [qualified, ambiguous]) {
    await store.seed(scope, "saved attachment draft", 42, "legacy", [attachment]);
  }
  const migrated = await store.prepare(owner);
  if (migrated.status !== "ready" || migrated.entries.length !== 1) {
    throw new Error("Expected one ambiguous draft");
  }
  const entry = migrated.entries[0]!;
  const canonical = { ...owner, scopeKey: "chat:v3:agent:work:main\u0000agent:work" };
  const identified = await store.read(canonical);
  const destination = { ...owner, scopeKey: "chat:v3:agent:work:review\u0000agent:work" };
  const originalPut = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, "put")
    ?.value as IDBObjectStore["put"];
  onTestFinished(() => {
    IDBObjectStore.prototype.put = originalPut;
  });
  IDBObjectStore.prototype.put = function (value, key) {
    if (value.scopeKey === ambiguous.scopeKey) {
      throw new DOMException("quota", "QuotaExceededError");
    }
    return key === undefined ? originalPut.call(this, value) : originalPut.call(this, value, key);
  };
  const failed = await store.restore(destination, entry, 0, undefined, () => true, 0);
  IDBObjectStore.prototype.put = originalPut;
  const afterFailure = await store.read(ambiguous);
  const failedDestination = await store.read(destination);
  await store.seed(destination, "newer destination", 50, "newer");
  const conflict = await store.restore(destination, entry, 0, undefined, () => true, 0);
  const newer = await store.read(destination);
  const fence = await store.retire(destination, 50);
  if (fence.status !== "persisted" || fence.revision === undefined) {
    throw new Error("Missing destination fence");
  }
  const staleOwner = await store.restore(
    destination,
    entry,
    fence.revision!,
    fence.writeId,
    () => false,
    0,
  );
  const restored = await store.restore(
    destination,
    entry,
    fence.revision!,
    fence.writeId,
    () => true,
    fence.revision!,
  );
  const recovered = await store.read(destination);
  const sourceAfter = await store.read(ambiguous);
  const oldFence = await store.read(qualified);
  if (oldFence.status !== "not-found" || oldFence.revision === undefined) {
    throw new Error("Missing legacy fence");
  }
  await store.write(
    qualified,
    {
      revision: oldFence.revision + 1,
      text: "older UI new draft",
      attachments: [attachment],
    },
    {
      expectedRevision: oldFence.revision,
      expectedWriteId: oldFence.writeId,
      writeId: "downgraded",
    },
  );
  const reopened = await store.prepare(owner);
  const result = {
    identified:
      identified.status === "found"
        ? {
            text: identified.draft.text,
            revision: identified.draft.revision,
            writeId: identified.draft.writeId,
            bytes: await identified.draft.attachments[0]!.blob.text(),
          }
        : null,
    failed: failed.status,
    afterFailure: afterFailure.status,
    failedDestination: failedDestination.status,
    conflict: conflict.status,
    newer: newer.status === "found" ? newer.draft.text : null,
    staleOwner: staleOwner.status,
    restored: restored.status,
    sourceAfter: sourceAfter.status,
    recovered:
      recovered.status === "found" ? await recovered.draft.attachments[0]!.blob.text() : null,
    reopened: reopened.status === "ready" ? reopened.entries.map((row) => row.text) : null,
  };

  expect(result).toEqual({
    identified: {
      text: "saved attachment draft",
      revision: 42,
      writeId: "legacy",
      bytes: "preserve these bytes",
    },
    failed: "storage-failed",
    afterFailure: "found",
    failedDestination: "not-found",
    conflict: "conflict",
    newer: "newer destination",
    staleOwner: "conflict",
    restored: "persisted",
    sourceAfter: "not-found",
    recovered: "preserve these bytes",
    reopened: ["older UI new draft"],
  });
});

it("retires context-only comments with their conversation without resurrecting stale edits", async () => {
  const parent = {
    gatewayOwner: `${namespace}:comments-fixture`,
    recoveryScope: "person-a",
    scopeKey: "chat:v3:agent:main:one\0agent:main",
  };
  const scope = { ...parent, scopeKey: `comments:v1:${parent.scopeKey}` };
  const draft = {
    revision: 1,
    text: "",
    attachments: [],
    selectionAnnotations: [
      {
        text: "quoted text",
        comment: "unsent comment",
        start: 0,
        end: 11,
        sessionKey: "agent:main:one",
        messageId: "message-one",
        entryId: "entry-one",
      },
    ],
  };
  await store.write(scope, draft, { expectedRevision: 0, writeId: "first" });
  const recovery = await store.prepare(parent);
  const read = await store.read(scope);
  const other = await store.read({ ...scope, recoveryScope: "person-b" });
  await store.retire(parent);
  const result = {
    recovery,
    read,
    other,
    retired: await store.read(scope),
    stale: await store.write(
      scope,
      { ...draft, revision: 2 },
      { expectedRevision: 1, writeId: "late" },
    ),
  };

  expect(result.recovery).toEqual({ status: "ready", entries: [] });
  expect(result.read).toMatchObject({
    status: "found",
    draft: {
      attachments: [],
      selectionAnnotations: [
        {
          text: "quoted text",
          comment: "unsent comment",
          start: 0,
          end: 11,
          messageId: "message-one",
          entryId: "entry-one",
        },
      ],
    },
  });
  expect(result.other.status).toBe("not-found");
  expect(result.retired.status).toBe("not-found");
  expect(result.stale.status).toBe("conflict");
});

it("keeps question drafts scoped, bounded, and retired with their conversation", async () => {
  const parent = {
    gatewayOwner: `${namespace}:question-fixture`,
    recoveryScope: "person-a",
    scopeKey: "chat:v3:agent:main:one\u0000agent:main",
  };
  const scope = { ...parent, scopeKey: `questions:v1:${parent.scopeKey}` };
  const payload = {
    text: "",
    attachments: [],
    questionDrafts: [
      {
        itemId: "audience",
        signature: "fixture",
        edited: true,
        answers: [{ selected: [], freeText: "My team" }],
      },
    ],
  };
  await store.write(scope, { ...payload, revision: 1 }, { expectedRevision: 0, writeId: "first" });
  const recovery = await store.prepare(parent);
  const read = await store.read(scope);
  const other = await store.read({ ...scope, recoveryScope: "person-b" });
  await store.retire(parent);
  const retired = await store.read(scope);
  const stale = await store.write(
    scope,
    { ...payload, revision: 2 },
    { expectedRevision: 1, writeId: "late" },
  );
  const boundedScopes = Array.from({ length: 21 }, (_, index) => ({
    ...scope,
    scopeKey: `questions:v1:chat:v3:agent:main:bounded-${index}\u0000agent:main`,
  }));
  const originalNow = Date.now;
  onTestFinished(() => {
    Date.now = originalNow;
  });
  let now = originalNow();
  const writes = [];
  try {
    Date.now = () => ++now;
    for (const [index, boundedScope] of boundedScopes.entries()) {
      writes.push(
        await store.write(
          boundedScope,
          { ...payload, revision: index + 10 },
          { expectedRevision: 0, writeId: `bounded-${index}` },
        ),
      );
    }
  } finally {
    Date.now = originalNow;
  }
  const bounded = await Promise.all(boundedScopes.map((boundedScope) => store.read(boundedScope)));
  const result = {
    recovery,
    read,
    other,
    retired,
    stale,
    oldest: bounded[0],
    active: bounded.filter((storedDraft) => storedDraft.status === "found").length,
    writes: writes.map((write) => write.status),
    expireScope: boundedScopes[20]!,
  };

  expect(result.recovery).toEqual({ status: "ready", entries: [] });
  expect(result.read).toMatchObject({
    status: "found",
    draft: { questionDrafts: [{ answers: [{ freeText: "My team" }] }] },
  });
  expect(result.other.status).toBe("not-found");
  expect(result.retired.status).toBe("not-found");
  expect(result.stale.status).toBe("conflict");
  expect(result.writes).toEqual(Array.from({ length: 21 }, () => "persisted"));
  expect(result.active).toBe(20);
  expect(result.oldest?.status).toBe("not-found");
  await expireDraft(result.expireScope);
  const expired = await store.read(result.expireScope);
  expect(expired.status).toBe("not-found");
});

it("fences stale writes and expires or evicts bounded durable drafts", async () => {
  const draftStore = store;
  type DraftState = ReturnType<
    ConstructorParameters<typeof newSession.NewSessionDraftPersistence>[0]
  >;
  const draftState = (message = ""): DraftState => ({
    message,
    attachments: [],
    incognito: false,
  });
  const write = (
    scope: Parameters<typeof draftStore.write>[0],
    revision: number,
    text: string,
    options: Parameters<typeof draftStore.write>[2],
  ) => draftStore.write(scope, { revision, text, attachments: [] }, options);
  const draftText = (read: Awaited<ReturnType<typeof draftStore.read>>) =>
    read.status === "found" ? read.draft.text : null;
  const activate = (
    scope: Parameters<typeof draftStore.read>[0],
    state: DraftState,
    select = false,
  ) => {
    const persistence = new newSession.NewSessionDraftPersistence(
      () => state,
      (draft) => Object.assign(state, draft),
      () => undefined,
    );
    onTestFinished(() => persistence.disconnect());
    persistence.setOwner(scope.gatewayOwner, scope.recoveryScope);
    persistence[select ? "selectRoute" : "activateRoute"](scope.scopeKey);
    return persistence;
  };
  const waitFor = async (predicate: () => Promise<boolean>) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (await predicate()) {
        return;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
    }
    throw new Error("durable draft state did not settle");
  };
  const scope = (scopeKey: string, owner = "test") => ({
    gatewayOwner: `${namespace}:${owner}-gateway`,
    recoveryScope: owner + "-credential",
    scopeKey,
  });
  const statuses = (...records: { status: string }[]) => records.map((record) => record.status);
  const waitForText = (key: Parameters<typeof draftStore.read>[0], text: () => string) =>
    waitFor(async () => draftText(await draftStore.read(key)) === text());
  const loadDraft = async (...seed: Parameters<typeof draftStore.seed>) => {
    await draftStore.seed(...seed);
    const state = draftState();
    const persistence = activate(seed[0], state);
    await waitFor(async () => state.message === seed[1]);
    return { state, persistence };
  };
  const staleScope = scope("stale");
  const initial = await draftStore.seed(staleScope, "newer draft", 10, "initial");
  const fenced = await draftStore.retire(staleScope, 0, 10);
  const retired = await draftStore.retire(staleScope, 20);
  const stale = await write(staleScope, 15, "stale draft", {
    expectedRevision: 10,
    writeId: "stale",
  });
  const retiredRead = await draftStore.read(staleScope);

  const isolationScope = scope("isolation");
  await draftStore.seed(isolationScope, "credential-private", 25, "isolation");
  const wrongCredential = await draftStore.read({
    ...isolationScope,
    recoveryScope: "other-credential",
  });
  const wrongGateway = await draftStore.read({
    ...isolationScope,
    gatewayOwner: `${namespace}:other-gateway`,
  });

  const lineageScope = scope("write-lineage");
  await draftStore.seed(lineageScope, "first writer", 26, "first-writer");
  const wrongLineage = await write(lineageScope, 27, "unrelated writer", {
    expectedRevision: 26,
    expectedWriteId: "different-writer",
    writeId: "unrelated-writer",
  });
  const matchingLineage = await write(lineageScope, 28, "matching writer", {
    expectedRevision: 26,
    expectedWriteId: "first-writer",
    writeId: "matching-writer",
  });
  const localLineage = await write(lineageScope, 29, "local successor", {
    expectedRevision: 0,
    expectedWriteIds: ["matching-writer"],
    writeId: "local-successor",
  });
  const lineageRead = await draftStore.read(lineageScope);
  const missingPredecessor = await write(scope("missing-predecessor"), 90, "must conflict", {
    expectedRevision: 89,
    writeId: "missing-predecessor",
  });

  const tooLargeBlob = new Blob([new Uint8Array(25 * 1024 * 1024 + 1)]);
  const oversizedAttachments = [{ blob: tooLargeBlob, mimeType: "application/octet-stream" }];
  const mentions = [{ profileId: "profile-alex", start: 0, end: 5 }];
  const oversizedScope = scope("oversized");
  const oversized = await draftStore.write(
    oversizedScope,
    {
      revision: 30,
      text: "@Alex oversized",
      mentions,
      attachments: oversizedAttachments,
    },
    { expectedRevision: 0, writeId: "oversized" },
  );
  const oversizedRead = await draftStore.read(oversizedScope);
  const oversizedState = { ...draftState(), mentions };
  const oversizedPersistence = activate(oversizedScope, oversizedState);
  await waitFor(async () => oversizedState.message === "@Alex oversized");
  oversizedState.attachments =
    await chatPersistence.hydrateDurableComposerAttachments(oversizedAttachments);
  const oversizedSubmission = oversizedPersistence.captureSubmission();
  oversizedPersistence.disconnect();
  await oversizedPersistence.clearSubmittedDraft(oversizedSubmission);
  const oversizedCleared = await draftStore.read(oversizedScope);

  const oversizeConflictScope = scope("oversized-conflict");
  await draftStore.seed(oversizeConflictScope, "newer record", 50, "newer-record");
  const oversizeConflict = await draftStore.seed(
    oversizeConflictScope,
    "stale oversized record",
    49,
    "stale-oversized",
    oversizedAttachments,
  );
  const oversizeConflictRead = await draftStore.read(oversizeConflictScope);

  const missingPayloadScope = scope("missing-payload-conflict");
  await draftStore.seed(missingPayloadScope, "newer attachment", 60, "newer-attachment");
  let missingPayloadErrors = 0;
  let missingPayloadConflicts = 0;
  const missingPayloadPersistence = new chatPersistence.DurableChatComposerPersistence(
    () => {
      missingPayloadErrors += 1;
    },
    () => {
      missingPayloadConflicts += 1;
    },
  );
  await missingPayloadPersistence.persist({
    scope: missingPayloadScope,
    expectedRevision: 0,
    revision: 59,
    text: "stale attachment draft",
    storedAttachments: null,
    writeId: "stale-missing-payload",
  });
  const missingPayloadRead = await draftStore.read(missingPayloadScope);

  const incognitoScope = scope("incognito-route", "incognito");
  const incognitoState = draftState("before incognito");
  const realNow = Date.now;
  onTestFinished(() => {
    Date.now = realNow;
  });
  const frozenNow = realNow();
  Date.now = () => frozenNow;
  await draftStore.retire({ ...incognitoScope, scopeKey: "fence-seed" }, frozenNow + 1_000);
  const incognitoPersistence = activate(incognitoScope, incognitoState, true);
  incognitoPersistence.noteUserMutation();
  await waitForText(incognitoScope, () => "before incognito");
  incognitoState.incognito = true;
  await incognitoPersistence.setIncognito(true);
  await waitFor(async () => {
    const read = await draftStore.read(incognitoScope);
    return read.status === "not-found" && read.revision !== undefined;
  });
  incognitoState.incognito = false;
  await incognitoPersistence.setIncognito(false);
  const incognitoAfterToggle = await draftStore.read(incognitoScope);
  const incognitoRetainedMessage = incognitoState.message;
  if (incognitoRetainedMessage) {
    incognitoState.message = "after incognito";
    incognitoPersistence.noteUserMutation();
    await waitForText(incognitoScope, () => incognitoState.message);
  }
  const incognitoRead = await draftStore.read(incognitoScope);
  Date.now = realNow;

  const clearScope = scope("clear-route", "clear");
  const clear = await loadDraft(clearScope, "submitted draft", 70, "submitted-draft");
  clear.state.message = "conflicted submission";
  clear.persistence.noteUserMutation();
  await write(clearScope, 71, "other tab write", {
    expectedRevision: 70,
    writeId: "concurrent-writer",
  });
  const submittedDraft = clear.persistence.captureSubmission();
  await waitForText(clearScope, () => clear.state.message);
  clear.persistence.disconnect();
  clear.persistence.selectRoute("another-route");
  clear.state.message = "new route draft";
  await clear.persistence.clearSubmittedDraft(submittedDraft);
  const clearRead = await draftStore.read(clearScope);

  const staleClearScope = scope("stale-clear-route", "stale-clear");
  const staleClear = await loadDraft(staleClearScope, "stale", 80, "stale-submission");
  await write(staleClearScope, 81, "newer tab draft", {
    expectedRevision: 80,
    writeId: "newer-tab",
  });
  await staleClear.persistence.clearSubmittedDraft(staleClear.persistence.captureSubmission());
  const staleClearRead = await draftStore.read(staleClearScope);

  const resetLineageScope = scope("reset-lineage-route", "reset-lineage");
  const resetLineage = await loadDraft(resetLineageScope, "cached", 90, "cached");
  const database = await databaseApi.requestResult(indexedDB.open("openclaw-control-ui"));
  const deleteTransaction = database.transaction("composerDrafts", "readwrite");
  deleteTransaction
    .objectStore("composerDrafts")
    .delete(chatPersistence.durableComposerScopeIdentity(resetLineageScope));
  await databaseApi.transactionComplete(deleteTransaction);
  database.close();
  resetLineage.state.message = "after deletion";
  resetLineage.persistence.noteUserMutation();
  await waitForText(resetLineageScope, () => resetLineage.state.message);
  const resetLineageRead = await draftStore.read(resetLineageScope);

  const originalNow = Date.now;
  onTestFinished(() => {
    Date.now = originalNow;
  });
  let now = originalNow();
  const expiringScope = scope("expiring");
  await draftStore.seed(expiringScope, "expired", 40, "expiring");
  Date.now = () => now + 8 * 24 * 60 * 60 * 1_000;
  const expiredRead = await draftStore.read(expiringScope);

  Date.now = () => ++now;
  const retainedScopes = Array.from({ length: 21 }, (_, index) => scope(`active-${index}`));
  for (const [index, activeScope] of retainedScopes.entries()) {
    await draftStore.seed(activeScope, `draft ${index}`, 100 + index, `active-${index}`);
  }
  const retained = await Promise.all(
    retainedScopes.map((activeScope) => draftStore.read(activeScope)),
  );
  Date.now = originalNow;
  const result = {
    fences: statuses(initial, fenced, retired, stale, retiredRead),
    isolation: statuses(wrongCredential, wrongGateway),
    lineage: statuses(wrongLineage, matchingLineage, localLineage, missingPredecessor),
    lineageText: draftText(lineageRead),
    oversized: statuses(oversized, oversizedRead, oversizedCleared),
    oversizedDraft:
      oversizedRead.status === "found"
        ? [
            oversizedRead.draft.text,
            oversizedRead.draft.mentions,
            oversizedRead.draft.attachments.length,
          ]
        : null,
    oversizeConflict: statuses(oversizeConflict, oversizeConflictRead),
    oversizeConflictText: draftText(oversizeConflictRead),
    missingPayload: [missingPayloadErrors, missingPayloadConflicts, missingPayloadRead.status],
    missingPayloadText: draftText(missingPayloadRead),
    incognito: statuses(incognitoAfterToggle, incognitoRead),
    incognitoMessages: [incognitoRetainedMessage, incognitoState.message, draftText(incognitoRead)],
    clear: clearRead.status,
    staleClear: [staleClearRead.status, draftText(staleClearRead)],
    resetLineage: [resetLineageRead.status, draftText(resetLineageRead)],
    expired: expiredRead.status,
    active: retained.filter((entry) => entry.status === "found").length,
  };

  expect(result).toEqual({
    fences: ["persisted", "conflict", "persisted", "conflict", "not-found"],
    isolation: ["not-found", "not-found"],
    lineage: ["conflict", "persisted", "persisted", "conflict"],
    lineageText: "local successor",
    oversized: ["payload-too-large", "found", "not-found"],
    oversizedDraft: ["@Alex oversized", [{ profileId: "profile-alex", start: 0, end: 5 }], 0],
    oversizeConflict: ["conflict", "found"],
    oversizeConflictText: "newer record",
    missingPayload: [1, 1, "found"],
    missingPayloadText: "newer attachment",
    incognito: ["not-found", "found"],
    incognitoMessages: ["before incognito", "after incognito", "after incognito"],
    clear: "not-found",
    staleClear: ["found", "newer tab draft"],
    resetLineage: ["found", "after deletion"],
    expired: "not-found",
    active: 20,
  });
});

it.each(["caption", "new paste", "attachment only", "remote command", "waiting file"])(
  "keeps missing saved payload membership after the default store cap is reached: %s",
  async (operation) => {
    const request = vi.fn(async (method: string) =>
      method === "chat.send" ? { status: "started", runId: "status-run" } : { messages: [] },
    );
    const client = createTestGatewayClient(request);
    const open = () => {
      const view = createTestChatPane({ client });
      view.state.settings = {
        ...view.state.settings,
        gatewayUrl: `${namespace}:storage-cap:${operation}`,
      };
      const owner = getPaneTestRuntime(view.pane).chatState;
      owner.composerPersistence.restore();
      owner.composerPersistence.start();
      return { ...view, owner, persistence: owner.composerPersistence };
    };
    const first = open();
    await first.persistence.restoring;
    first.state.handleChatDraftChange("Compare these logs");
    const paste = (text: string) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      const event = new ClipboardEvent("paste", { clipboardData, cancelable: true });
      handleChatAttachmentPaste(event, {
        ...first.owner.attachmentInputProps(first.state),
        getDraft: () => first.state.chatMessage,
      });
      expect(event.defaultPrevented).toBe(true);
      first.persistence.persistNow();
    };
    const original = "a".repeat(13 * 1024 * 1024);
    paste(original);
    const scope = first.persistence.durableScope!;
    await expect
      .poll(() => draftApi.readDurableComposerDraft(scope))
      .toMatchObject({
        status: "found",
        draft: { attachments: [{ blob: expect.any(Blob) }] },
      });
    paste("b".repeat(13 * 1024 * 1024));
    await expect
      .poll(() => draftApi.readDurableComposerDraft(scope))
      .toMatchObject({
        status: "found",
        draft: {
          attachmentManifest: { visible: [expect.any(String), expect.any(String)] },
          attachments: [expect.anything()],
        },
      });
    first.persistence.stop();
    const reopened = open();
    if (operation === "waiting file") {
      expect(
        appendChatAttachmentFiles(
          [new File(["waiting bytes"], "waiting.txt", { type: "text/plain" })],
          reopened.owner.attachmentInputProps(reopened.state),
        ),
      ).toBe(1);
    }
    await reopened.persistence.restoring;
    expect(await reopened.persistence.waitForSubmissionAttachments("live")).toBe(false);
    expect(readPastedText(reopened.state.chatAttachments[0]!)).toBe(original);
    if (operation === "new paste") {
      const text = "New material ".repeat(100);
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      handleChatAttachmentPaste(new ClipboardEvent("paste", { clipboardData, cancelable: true }), {
        ...reopened.owner.attachmentInputProps(reopened.state),
        getDraft: () => reopened.state.chatMessage,
      });
      reopened.persistence.persistNow();
      await expect
        .poll(async () => {
          const result = await draftApi.readDurableComposerDraft(scope);
          return result.status === "found"
            ? Promise.all(result.draft.attachments.map(({ blob }) => blob.text()))
            : result.status;
        })
        .toEqual([original, text]);
      reopened.persistence.stop();
      const again = open();
      await again.persistence.restoring;
      expect(again.state.chatAttachments.map(readPastedText)).toEqual([original, null, text]);
      return;
    }
    if (operation === "attachment only") {
      reopened.owner
        .attachmentInputProps(reopened.state)
        .onAttachmentsChange(reopened.state.chatAttachments.slice(1));
      reopened.state.handleChatDraftChange("");
      reopened.persistence.persistNow();
      await expect
        .poll(() => draftApi.readDurableComposerDraft(scope))
        .toMatchObject({
          status: "found",
          draft: {
            text: "",
            attachments: [],
            attachmentManifest: { visible: [expect.any(String)] },
          },
        });
      reopened.persistence.stop();
      const again = open();
      await again.persistence.restoring;
      expect(again.state.chatAttachments).toHaveLength(1);
      expect(await again.state.waitForSubmissionAttachments?.("live")).toBe(false);
      return;
    }
    if (operation === "remote command") {
      reopened.owner
        .attachmentInputProps(reopened.state)
        .onAttachmentsChange(reopened.state.chatAttachments.slice(1));
      const missing = [...reopened.state.chatAttachments];
      reopened.state.handleChatDraftChange("/status");
      await handleSendChat(reopened.state);
      expect(request.mock.calls.filter(([method]) => method === "chat.send")).toEqual([]);
      expect(reopened.state.chatMessage).toBe("/status");
      expect(reopened.state.chatAttachments).toEqual(missing);
      reopened.state.handleChatDraftChange("Send my files");
      await handleSendChat(reopened.state);
      expect(reopened.state.chatMessage).toBe("Send my files");
      expect(request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(0);
      return;
    }
    reopened.state.handleChatDraftChange("Changed caption");
    reopened.persistence.persistNow();
    await expect
      .poll(() => draftApi.readDurableComposerDraft(scope))
      .toMatchObject({
        status: "found",
        draft: {
          text: "Changed caption",
          attachmentManifest: { visible: [expect.any(String), expect.any(String)] },
        },
      });
    const preview = attachmentPreview(reopened);
    expect(preview.getByRole("status").textContent).toContain("reattach");
    preview.getByRole("button", { name: "Remove attachment" }).click();
    preview.unmount();
    if (operation === "waiting file") {
      await expect.poll(() => reopened.owner.attachmentReads.pendingReads).toBe(0);
      expect(reopened.state.chatAttachments.map(getChatAttachmentDataUrl)).toEqual([
        "data:text/plain;base64," + btoa(original),
        "data:text/plain;base64," + btoa("waiting bytes"),
      ]);
      return;
    }
    expect(await reopened.persistence.waitForSubmissionAttachments("live")).not.toBe(false);
    reopened.persistence.persistNow();
    await expect
      .poll(() => draftApi.readDurableComposerDraft(scope))
      .toMatchObject({
        status: "found",
        draft: { attachmentManifest: { visible: [expect.any(String)] } },
      });
  },
);
