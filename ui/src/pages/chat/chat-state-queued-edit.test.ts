/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import {
  registerControlUiReloadGuard as registerGuard,
  canReloadControlUiDocument,
} from "../../app/document-reload-guard.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import {
  getChatAttachmentDataUrl,
  registerChatAttachmentPayload,
  releaseChatAttachmentPayload,
} from "./attachment-payload-store.ts";
import { createInitializationContext } from "./chat-application-context.test-support.ts";
import { storeChatComposerMemoryFallback } from "./chat-composer-memory-fallback.ts";
import { enqueueChatMessage } from "./chat-queue.ts";
import { chatOfflineQueueStorageError as storageError } from "./chat-send-support.ts";
import { createChatState } from "./chat-state-controller.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { createPageState } from "./chat-state-page.ts";
import type { reviewPrivateComposerDraft } from "./components/private-composer-recovery-dialog.tsx";
import { QUEUED_MESSAGE_EDIT_CONFLICT_ERROR as conflict } from "./queued-message-edit.ts";

const recovery = vi.hoisted(() => ({
  review: vi.fn<typeof reviewPrivateComposerDraft>(),
  toast: vi.fn<(options: { onAction?: () => void; message: string }) => boolean>(() => true),
}));
const historyError = "History could not be refreshed";
const noop = () => {};
vi.mock("./components/private-composer-recovery-dialog.tsx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./components/private-composer-recovery-dialog.tsx")>()),
  reviewPrivateComposerDraft: recovery.review,
}));
vi.mock("../../lib/toast.ts", () => ({ showToast: recovery.toast }));

beforeEach(() => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  recovery.review.mockReset();
  recovery.toast.mockClear();
});

afterEach(() => vi.unstubAllGlobals());

function createControllerFixture(withClient = false) {
  const controller = createChatState<ChatPageHost>({ awaitDomCommit: async () => true });
  onTestFinished(controller.dispose);
  const state = createPageState(createInitializationContext(), controller.createRenderLifecycle(), {
    dispatchEvent: () => true,
  });
  if (withClient) {
    state.client = createTestGatewayClient(async () => ({}));
  }
  controller.attach(state);
  return { state, controller, dispose: controller.dispose };
}

it.each([
  [conflict, conflict, null, null],
  [conflict, storageError(), null, storageError()],
  [historyError, storageError(), historyError, storageError()],
] as const)(
  "clears only edit feedback (%s, %s)",
  (lastError, chatError, expectedLastError, expectedChatError) => {
    const { state, dispose } = createControllerFixture(true);
    const queued = enqueueChatMessage(state, "queued")!;
    Object.assign(state, { chatMessage: "draft", lastError, chatError });

    state.editQueuedChatMessage(queued.id);

    expect(state).toMatchObject({ chatQueuedEdit: { draftText: "queued" }, chatMessage: "draft" });
    state.chatMessage = "";
    expect(canReloadControlUiDocument()).toBe(false);
    expect(state).toMatchObject({ lastError: expectedLastError, chatError: expectedChatError });
    dispose();
    expect(canReloadControlUiDocument()).toBe(true);
  },
);

it.each(["edit", "guard", "discard", "fallback"] as const)(
  "keeps private-draft discard scoped during %s",
  async (scenario) => {
    const { state, dispose } = createControllerFixture();
    const sessionKey = "agent:main:dashboard:incognito-private-review";
    state.sessionKey = sessionKey;
    state.chatMessage = "captured private text";
    const hidden = registerChatAttachmentPayload({
      attachment: { id: "private-goal-original", mimeType: "text/plain" },
      dataUrl: "data:text/plain;base64,a2VlcA==",
      file: new File(["keep"], "keep.txt", { type: "text/plain" }),
    });
    onTestFinished(() => releaseChatAttachmentPayload(hidden.id));
    const goalMode = {
      action: "edit" as const,
      goalId: "goal",
      previousDraft: {
        chatMessage: "Unsent private caption",
        chatAttachments: [hidden],
      },
    };
    if (scenario === "fallback") {
      const fallback = { message: "fallback", attachments: [], goalMode };
      storeChatComposerMemoryFallback(state, { sessionKey }, fallback);
      state.chatMessage = "";
    } else {
      state.chatGoalDraftMode = goalMode;
    }
    const pending = createDeferred<boolean>();
    recovery.review.mockReturnValue(pending.promise);
    const reload = vi.fn(async () => canReloadControlUiDocument());
    state.captureComposerRecoveryReload = () => reload;
    const releaseOther = scenario === "guard" ? registerGuard(() => false, noop) : noop;
    onTestFinished(releaseOther);
    expect(canReloadControlUiDocument(true)).toBe(false);
    recovery.toast.mock.lastCall?.[0].onAction?.();
    await vi.waitFor(() => {
      expect(recovery.review).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ attachments: [hidden] }),
      );
    });
    if (scenario === "edit") {
      state.handleChatDraftChange("newer private edit", []);
    }
    pending.resolve(true);
    await pending.promise;
    expect(state.chatMessage).toBe(scenario === "edit" ? "newer private edit" : "");
    expect(getChatAttachmentDataUrl(hidden) !== null).toBe(scenario === "edit");
    if (scenario === "fallback") {
      expect(state.chatComposerFallbackByScope).toEqual({});
    }
    const outcomes = await Promise.all(reload.mock.results.map(({ value }) => value));
    expect(outcomes).toEqual(scenario === "edit" ? [] : [scenario !== "guard"]);
    if (scenario === "edit") {
      await vi.waitFor(() =>
        expect(recovery.toast.mock.lastCall?.[0].message).toContain("draft changed"),
      );
    }
    releaseOther();
    dispose();
    expect(canReloadControlUiDocument()).toBe(true);
  },
);

it("reviews the reserved Incognito draft during prompt recall", async () => {
  const { state } = createControllerFixture();
  state.sessionKey = "agent:main:dashboard:incognito-private-review";
  const earlier = "earlier prompt";
  state.chatMessages = [{ role: "user", content: [{ type: "text", text: earlier }] }];
  const draft = "@Alex keep this draft";
  const mentions = [{ profileId: "alex", start: 0, end: 5 }];
  state.handleChatDraftChange(draft, mentions);
  expect(
    state.handleChatInputHistoryKey({ key: "ArrowUp", selectionStart: 0, selectionEnd: 0 }),
  ).toBe(true);
  expect(state.chatMessage).toBe(earlier);

  const pending = createDeferred<boolean>();
  recovery.review.mockReturnValue(pending.promise);
  expect(canReloadControlUiDocument(true)).toBe(false);
  recovery.toast.mock.lastCall?.[0].onAction?.();
  await vi.waitFor(() => expect(recovery.review).toHaveBeenCalledOnce());
  const [review] = recovery.review.mock.lastCall!;
  expect(review.text).toBe(draft);

  expect(
    state.handleChatInputHistoryKey({ key: "ArrowDown", selectionStart: 0, selectionEnd: 0 }),
  ).toBe(true);
  expect(state).toMatchObject({ chatMessage: draft, chatMentions: mentions });
  expect(review.isCurrent()).toBe(true);
  expect(
    state.handleChatInputHistoryKey({ key: "ArrowUp", selectionStart: 0, selectionEnd: 0 }),
  ).toBe(true);
  expect(state.chatMessage).toBe(earlier);
  expect(review.isCurrent()).toBe(true);
  state.handleChatDraftChange(draft, []);
  expect(review.isCurrent()).toBe(false);
  pending.resolve(false);
  await pending.promise;
});

it.each(["mention edit and undo", "goal edit and cancel"] as const)(
  "does not open a stale private review after a %s during loading",
  async (change) => {
    const { state, controller } = createControllerFixture();
    state.sessionKey = "agent:main:dashboard:incognito-private-review";
    const text = "@Alex keep this private draft";
    const mention = { profileId: "alex", start: 0, end: 5 };
    const objective = "earlier goal objective";
    const goalEdit = change === "goal edit and cancel";
    state.handleChatDraftChange(text, [mention]);
    if (goalEdit) {
      state.chatMessages = [{ role: "user", content: [{ type: "text", text: objective }] }];
      expect(
        state.handleChatInputHistoryKey({ key: "ArrowUp", selectionStart: 0, selectionEnd: 0 }),
      ).toBe(true);
      expect(state.chatMessage).toBe(objective);
    }
    recovery.review.mockResolvedValue(false);
    expect(canReloadControlUiDocument(true)).toBe(false);
    recovery.toast.mock.lastCall?.[0].onAction?.();
    if (goalEdit) {
      controller.setGoalDraftMode({
        action: "edit",
        goalId: "goal-one",
        previousDraft: { chatMessage: objective },
      });
      expect(state).toMatchObject({
        chatMessage: objective,
        chatGoalDraftMode: { action: "edit" },
      });
      controller.setGoalDraftMode(null);
      expect(state).toMatchObject({ chatMessage: objective, chatGoalDraftMode: null });
    } else {
      state.handleChatDraftChange(text, []);
      state.handleChatDraftChange(text, [{ ...mention }]);
    }
    await vi.dynamicImportSettled();
    expect(recovery.review).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(recovery.toast.mock.lastCall?.[0].message).toContain("draft changed"),
    );
    if (goalEdit) {
      expect(
        state.handleChatInputHistoryKey({ key: "ArrowDown", selectionStart: 0, selectionEnd: 0 }),
      ).toBe(true);
    }
    expect(state).toMatchObject({ chatMessage: text, chatMentions: [mention] });
  },
);
