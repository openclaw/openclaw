/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import {
  registerControlUiReloadGuard as registerGuard,
  canReloadControlUiDocument,
} from "../../app/document-reload-guard.ts";
import { chatQueueOrderKey } from "../../lib/chat/chat-queue-order.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { createInitializationContext } from "./chat-application-context.test-support.ts";
import { storeChatComposerMemoryFallback } from "./chat-composer-memory-fallback.ts";
import { enqueueChatMessage, readChatQueueForScope, updateQueuedMessage } from "./chat-queue.ts";
import { chatOfflineQueueStorageError as storageError } from "./chat-send-support.ts";
import { createChatState } from "./chat-state-controller.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { createPageState } from "./chat-state-page.ts";
import { QUEUED_MESSAGE_EDIT_CONFLICT_ERROR as conflict } from "./queued-message-edit.ts";

const recovery = vi.hoisted(() => ({
  review: vi.fn<() => Promise<boolean>>(),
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
  return { state, dispose: controller.dispose };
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
    if (scenario === "fallback") {
      const fallback = { message: "fallback", attachments: [] };
      storeChatComposerMemoryFallback(state, { sessionKey }, fallback);
      state.chatMessage = "";
    }
    const pending = createDeferred<boolean>();
    recovery.review.mockReturnValue(pending.promise);
    const reload = vi.fn(async () => canReloadControlUiDocument());
    state.captureComposerRecoveryReload = () => reload;
    const releaseOther = scenario === "guard" ? registerGuard(() => false, noop) : noop;
    onTestFinished(releaseOther);
    expect(canReloadControlUiDocument(true)).toBe(false);
    recovery.toast.mock.lastCall?.[0].onAction?.();
    expect(recovery.review).toHaveBeenCalledOnce();
    if (scenario === "edit") {
      state.handleChatDraftChange("newer private edit", []);
    }
    pending.resolve(true);
    await pending.promise;
    expect(state.chatMessage).toBe(scenario === "edit" ? "newer private edit" : "");
    if (scenario === "fallback") {
      expect(state.chatComposerFallbackByScope).toEqual({});
    }
    const outcomes = await Promise.all(reload.mock.results.map(({ value }) => value));
    expect(outcomes).toEqual(scenario === "edit" ? [] : [scenario !== "guard"]);
    if (scenario === "edit") {
      expect(recovery.toast.mock.lastCall?.[0].message).toContain("draft changed");
    }
    releaseOther();
    dispose();
    expect(canReloadControlUiDocument()).toBe(true);
  },
);

it.each(["remove", "move source", "move target"] as const)(
  "rejects a stale foreground queue %s from another opaque thread",
  (action) => {
    const { state } = createControllerFixture(true);
    const first = "agent:main:main:thread:$Ab";
    const second = "agent:main:main:thread:$ab";
    state.sessionKey = first;
    const older = enqueueChatMessage(state, "First thread older")!;
    const newer = enqueueChatMessage(state, "First thread newer")!;
    state.sessionKey = second;
    const own = enqueueChatMessage(state, "Second thread own")!;
    const before = structuredClone(readChatQueueForScope(state, first));
    if (action === "remove") {
      state.removeQueuedMessage(older.id);
    } else if (action === "move source") {
      state.moveQueuedChatMessage(older.id, newer.id);
    } else {
      state.moveQueuedChatMessage(own.id, older.id);
    }
    expect(readChatQueueForScope(state, first)).toEqual(before);
    state.removeQueuedMessage(own.id);
    expect(readChatQueueForScope(state, first).map((item) => item.id)).toEqual([
      older.id,
      newer.id,
    ]);
  },
);

it.each([
  { siblingState: "held", equalTime: false },
  { siblingState: "waiting-reconnect", equalTime: false },
  { siblingState: "held", equalTime: true },
  { siblingState: "waiting-reconnect", equalTime: true },
] as const)(
  "reorders visible queued rows without rewriting a hidden sibling ($siblingState, equal time $equalTime)",
  ({ siblingState, equalTime }) => {
    const { state } = createControllerFixture(true);
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    onTestFinished(() => {
      clock.mockRestore();
    });
    const first = "agent:main:main:thread:$Ab";
    const second = "agent:main:main:thread:$ab";
    state.sessionKey = first;
    const older = enqueueChatMessage(state, "First thread older")!;
    clock.mockReturnValue(equalTime ? 1000 : 1001);
    state.sessionKey = second;
    const hidden = enqueueChatMessage(state, "Second thread hidden")!;
    expect(
      updateQueuedMessage(state, hidden.id, (entry) => ({ ...entry, sendState: siblingState })),
    ).not.toBeNull();
    clock.mockReturnValue(equalTime ? 1000 : 1002);
    state.sessionKey = first;
    const newer = enqueueChatMessage(state, "First thread newer")!;
    if (equalTime) {
      for (const id of [older.id, hidden.id, newer.id]) {
        expect(
          updateQueuedMessage(state, id, (entry) => ({
            ...entry,
            createdAt: 1000,
            orderKey: 1000,
          })),
        ).not.toBeNull();
      }
      expect(readChatQueueForScope(state, first).map(chatQueueOrderKey)).toEqual([
        1000, 1000, 1000,
      ]);
    }
    const hiddenBefore = structuredClone(
      readChatQueueForScope(state, first).find((item) => item.id === hidden.id),
    );
    expect(hiddenBefore).toBeDefined();
    expect(state.chatQueue.map((item) => item.id)).toEqual([older.id, newer.id]);

    state.moveQueuedChatMessage(newer.id, older.id);

    const all = readChatQueueForScope(state, first);
    expect(all.filter((item) => item.routingSessionKey === first).map((item) => item.id)).toEqual([
      newer.id,
      older.id,
    ]);
    expect(all.find((item) => item.id === hidden.id)).toEqual(hiddenBefore);
    expect(state.chatQueue.map((item) => item.id)).toEqual([newer.id, older.id]);
  },
);
