/* @vitest-environment jsdom */
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChatPendingInputsDismissResult,
  ChatPendingInputsPage,
} from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { t } from "../../i18n/index.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import {
  captureChatOutboxAdmission,
  storageTargetForComposer,
  subscribeStoredChatOutboxChanges,
} from "../../lib/chat/outbox-store.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { admitQueuedMessageForSession } from "./chat-outbox-admission.test-support.ts";
import { applyChatPendingInputs, mutateChatPendingInput } from "./chat-pending-inputs.ts";
import { resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { createTestTranscript, renderChatInto, renderChatView } from "./chat-view.test-helpers.ts";
import type { ChatProps } from "./chat-view.tsx";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  resizeObservers,
} from "./components/chat-transcript.test-support.ts";

type PageItem = ChatPendingInputsPage["items"][number];

const sessionKey = "agent:main:retired-inputs";
const sessionId = "retired-input-session";
const cancelledInput = (id: string, content: string, acceptedAt: number): PageItem => ({
  id,
  runId: `${id}-run`,
  acceptedAt,
  state: "cancelled",
  message: { role: "user", content, timestamp: acceptedAt },
});
const page: ChatPendingInputsPage = {
  total: 2,
  items: [
    cancelledInput("first-input", "Draft the release notes", 100),
    cancelledInput("cancelled-input", "Rename the staging bucket", 101),
  ],
};
const tombstone = (input: PageItem): PageItem => ({
  ...input,
  state: "cancelled",
  message: { role: "user", content: [], display: false, timestamp: input.acceptedAt },
});
const dismissed = (ids: string[], missingIds: string[] = []): ChatPendingInputsDismissResult => ({
  dismissedIds: ids,
  runIds: ids.map((id) => `${id}-run`),
  missingIds,
});

const admitCopy = (
  host: ReturnType<typeof makeChatHost>,
  id: string,
  sendRunId: string,
  extra: Partial<ChatQueueItem> = {},
) =>
  expect(
    admitQueuedMessageForSession(host, captureChatOutboxAdmission(host, sessionKey), {
      id,
      sendRunId,
      sessionKey,
      text: id,
      createdAt: 1,
      ...extra,
    }),
  ).toBe(true);

beforeEach(() => {
  installTranscriptDomMocks();
  vi.stubGlobal("sessionStorage", createStorageMock());
});
afterEach(resetTranscriptTestDom);

async function setup(
  dismiss: (
    params: unknown,
  ) => ChatPendingInputsDismissResult | Promise<ChatPendingInputsDismissResult>,
  options: {
    canSend?: boolean;
    canDismissPendingInputs?: boolean;
    retained?: ChatPendingInputsPage;
    noticeCount?: number;
  } = {},
) {
  const initial = options.retained ?? page;
  const historyState = makeChatHost({
    sessionKey,
    currentSessionId: sessionId,
    requestHandlers: {
      "chat.pendingInputs.dismiss": dismiss,
      "chat.history": () => ({ sessionId, pendingInputs: initial }),
    },
  });
  applyChatPendingInputs(historyState, initial);
  const transcript = createTestTranscript();
  const overrides: Partial<ChatProps> = {
    transcript,
    historyState,
    sessionKey,
    messages: [{ role: "assistant", content: "Earlier reply", timestamp: 50 }],
    canSend: options.canSend ?? true,
    canDismissPendingInputs: options.canDismissPendingInputs ?? true,
  };
  const container = renderChatView(overrides);
  const viewport = await waitForSolid(() =>
    expectDefined(transcript.scrollElement, "transcript viewport"),
  );
  Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 600 });
  for (const observer of resizeObservers) {
    observer.emitTarget(viewport, 800, 600);
  }
  await vi.waitFor(() =>
    expect(container.querySelectorAll(".chat-notice")).toHaveLength(
      options.noticeCount ?? initial.items.length,
    ),
  );
  const rerender = (messages = overrides.messages) =>
    renderChatInto(container, { ...overrides, messages, error: historyState.chatError });
  const named = (label: string) =>
    container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  const expectDismiss = (inputIds: string[]) =>
    expect(historyState.request).toHaveBeenCalledWith("chat.pendingInputs.dismiss", {
      sessionKey,
      agentId: "main",
      sessionId,
      inputIds,
    });
  const refreshed = () =>
    vi.waitFor(() =>
      expect(historyState.request).toHaveBeenCalledWith(
        "chat.history",
        expect.objectContaining({ sessionKey }),
      ),
    );
  return {
    historyState,
    container,
    rerender,
    named,
    admitCopy: (id: string, runId: string) => admitCopy(historyState, id, runId),
    expectDismiss,
    refreshed,
    outboxIds: () => listStoredChatOutboxes(historyState).flatMap((o) => o.queue.map((i) => i.id)),
    text: () => container.textContent ?? "",
    hasRow: (id: string) =>
      container.querySelector(`[data-chat-row-key="pending-input:${id}:state"]`) !== null,
    dismissButtons: () => container.querySelectorAll(".chat-notice button[aria-label^='Dismiss ']"),
    rowButton: (label: string) => expectDefined(named(label), label),
  };
}

const firstLabel = "Dismiss unsent message: Draft the release notes";
const cancelledLabel = "Dismiss unsent message: Rename the staging bucket";

describe("cancelled pending input dismissal", () => {
  it("dismisses a revoked host update through the shared session action", async () => {
    const update = cancelledInput("revoked-update", "The garden check could not run.", 100);
    const view = await setup(() => dismissed([update.id]), {
      retained: {
        total: 1,
        items: [
          {
            ...update,
            endCause: "revoked",
            message: {
              ...update.message,
              provenance: { kind: "internal_system", sourceTool: "cron" },
            },
          },
        ],
      },
    });
    expect(view.text()).toContain("The garden check could not run.");
    view.rowButton("Dismiss unsent message: The garden check could not run.").click();
    await view.refreshed();
    view.expectDismiss([update.id]);
    expect(view.historyState.request).not.toHaveBeenCalledWith(
      "chat.pendingInputs.own",
      expect.anything(),
    );
    view.rerender();
    expect(view.hasRow(update.id)).toBe(false);
  });

  it("keeps individual dismissal available to a writer when sending is unavailable", async () => {
    const writer = await setup(() => dismissed([]), {
      canSend: false,
      noticeCount: 2,
      retained: {
        total: page.items.length + 1,
        items: [
          ...page.items,
          {
            ...cancelledInput("user-stopped", "Keep my stopped request", 104),
            endCause: "user-stop",
          },
        ],
      },
    });
    expect(writer.dismissButtons()).toHaveLength(2);
    expect(writer.text()).toContain("Keep my stopped request");
    expect(writer.named(firstLabel)).not.toBeNull();
    expect(writer.text()).not.toContain("Dismiss all");
    const viewer = await setup(() => dismissed([]), {
      canSend: false,
      canDismissPendingInputs: false,
    });
    expect(viewer.dismissButtons()).toHaveLength(0);
    expect(viewer.text()).toContain("Canceled");
    expect(viewer.text()).not.toMatch(/send it again/i);
  });

  it("hides a dismissed row at once and keeps it hidden after the Gateway confirms", async () => {
    const reply = createDeferred<ChatPendingInputsDismissResult>();
    const requested = createDeferred();
    const view = await setup(() => {
      requested.resolve();
      return reply.promise;
    });
    view.rowButton(firstLabel).click();
    view.rerender();
    expect(view.hasRow("first-input")).toBe(false);
    expect(view.hasRow("cancelled-input")).toBe(true);
    await requested.promise;
    view.expectDismiss(["first-input"]);
    reply.resolve(dismissed(["first-input"]));
    await view.refreshed();
    applyChatPendingInputs(view.historyState, page);
    view.rerender();
    expect(view.hasRow("first-input")).toBe(false);
    expect(view.dismissButtons()).toHaveLength(1);
  });

  it("restores only the row whose dismissal failed", async () => {
    const first = createDeferred<ChatPendingInputsDismissResult>();
    const second = createDeferred<ChatPendingInputsDismissResult>();
    const view = await setup((params) =>
      (params as { inputIds: string[] }).inputIds[0] === "first-input"
        ? first.promise
        : second.promise,
    );
    view.rowButton(firstLabel).click();
    view.rowButton(cancelledLabel).click();
    view.rerender();
    expect(view.dismissButtons()).toHaveLength(0);
    await vi.waitFor(() => view.expectDismiss(["first-input"]));
    await vi.waitFor(() => view.expectDismiss(["cancelled-input"]));
    first.reject(new Error("Dismissal failed"));
    await vi.waitFor(() => {
      view.rerender();
      expect(view.text()).toContain("Dismissal failed");
    });
    expect(view.hasRow("first-input")).toBe(true);
    expect(view.hasRow("cancelled-input")).toBe(false);
    second.resolve(dismissed(["cancelled-input"]));
    await view.refreshed();
  });

  it("does not retire a replacement connection's outbox from a stale dismissal", async () => {
    const reply = createDeferred<ChatPendingInputsDismissResult>();
    const view = await setup(() => reply.promise);
    view.admitCopy("replacement-copy", "first-input-run");
    view.rowButton(firstLabel).click();
    await vi.waitFor(() => view.expectDismiss(["first-input"]));
    view.historyState.client = createTestGatewayClient(view.historyState.request);
    reply.resolve(dismissed(["first-input"]));
    await vi.waitFor(() => expect(view.historyState.chatPendingInputs?.dismissing?.size).toBe(0));
    expect(view.outboxIds()).toEqual(["replacement-copy"]);
  });

  it("does not dispatch a dismissal after its connection changes while loading the action", async () => {
    const view = await setup(() => dismissed(["first-input"]));
    view.rowButton(firstLabel).click();
    view.historyState.client = createTestGatewayClient(view.historyState.request);
    await vi.waitFor(() => expect(view.historyState.chatPendingInputs?.dismissing?.size).toBe(0));
    expect(
      view.historyState.request.mock.calls.some(
        ([method]) => method === "chat.pendingInputs.dismiss",
      ),
    ).toBe(false);
    view.rerender();
    expect(view.hasRow("first-input")).toBe(true);
  });

  it("restores the row and shows an action module loading failure", async () => {
    // mock-isolation: fail the lazy import without evaluating the real request module.
    vi.doMock("./chat-pending-inputs.runtime.ts", () => {
      throw new Error("Could not load pending input actions");
    });
    try {
      const view = await setup(() => dismissed(["first-input"]));
      view.rowButton(firstLabel).click();
      await vi.waitFor(() => {
        view.rerender();
        expect(view.text()).toContain("Could not load pending input actions");
      });
      expect(view.hasRow("first-input")).toBe(true);
    } finally {
      vi.doUnmock("./chat-pending-inputs.runtime.ts");
    }
  });

  it("does not resend a copy after history confirms another client dismissed it", async () => {
    const host = makeChatHost({
      sessionKey,
      currentSessionId: sessionId,
      requestHandlers: {
        "chat.history": () => ({
          sessionId,
          messages: [],
          pendingInputs: { total: 1, items: [tombstone(page.items[0]!)] },
          inputReceipts: [{ runId: "first-input-run", state: "pending", cancelled: true }],
          sessionInfo: { key: sessionKey, sessionId, status: "done", hasActiveRun: false },
        }),
      },
    });
    admitCopy(host, "stale-copy", "first-input-run", {
      sessionId,
      sendAttempts: 1,
      sendState: "waiting-reconnect",
    });
    await loadChatHistory(host);
    await resumeStoredChatOutboxes(host);
    expect(listStoredChatOutboxes(host)).toEqual([]);
    expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
  });
});

it.each(
  [false, true].flatMap((navigate) =>
    [false, true].map((replacement) => ({ navigate, replacement })),
  ),
)(
  "retires a dismissed Matrix copy by its captured stored address (navigation: $navigate, replacement: $replacement)",
  async ({ navigate, replacement }) => {
    const route = "agent:main:matrix:direct:alice:thread:$Ab";
    const requested = createDeferred();
    const reply = createDeferred<ChatPendingInputsDismissResult>();
    const host = makeChatHost({
      sessionKey: route,
      currentSessionId: sessionId,
      requestHandlers: {
        "chat.pendingInputs.dismiss": () => {
          requested.resolve();
          return reply.promise;
        },
        "chat.history": { sessionId, pendingInputs: { total: 0, items: [] } },
      },
    });
    applyChatPendingInputs(host, page);
    expect(
      admitQueuedMessageForSession(host, captureChatOutboxAdmission(host, route, "main"), {
        id: "dismissed-copy",
        text: "Retained copy",
        createdAt: 1,
        sendRunId: "first-input-run",
        sessionKey: route,
        routingSessionKey: route,
        sessionId: replacement ? "replacement-physical" : sessionId,
        sendState: "waiting-reconnect",
        sendAttempts: 1,
      }),
    ).toBe(true);
    expect(listStoredChatOutboxes(host)[0]?.sessionKey).toBe(route.toLowerCase());
    const action = mutateChatPendingInput(host, { kind: "dismiss", inputId: "first-input" });
    try {
      await requested.promise;
      expect(host.request).toHaveBeenCalledWith("chat.pendingInputs.dismiss", {
        sessionKey: route,
        agentId: "main",
        sessionId,
        inputIds: ["first-input"],
      });
      if (navigate) {
        host.sessionKey = "agent:main:matrix:direct:alice:thread:$ab";
        host.currentSessionId = "selected-other-physical";
      }
      reply.resolve(dismissed(["first-input"]));
      await action;
      expect(
        listStoredChatOutboxes(host).flatMap((outbox) => outbox.queue.map(({ id }) => id)),
      ).toEqual(replacement ? ["dismissed-copy"] : []);
    } finally {
      reply.resolve(dismissed(["first-input"]));
      await action;
    }
  },
);

it.each(["read", "write"])(
  "shows a local storage failure after the Gateway accepts a dismissal (%s)",
  async (failure) => {
    const reply = createDeferred<ChatPendingInputsDismissResult>();
    const view = await setup(() => reply.promise);
    view.admitCopy("retained-dismissed-copy", "first-input-run");
    view.rowButton(firstLabel).click();
    await vi.waitFor(() => view.expectDismiss(["first-input"]));
    const key = storageTargetForComposer(view.historyState).key;
    const originalGet = sessionStorage.getItem.bind(sessionStorage);
    const originalSet = sessionStorage.setItem.bind(sessionStorage);
    const originalRemove = sessionStorage.removeItem.bind(sessionStorage);
    const get = vi.spyOn(sessionStorage, "getItem").mockImplementation((target) => {
      if (target === key && failure === "read") {
        throw new Error("Storage unavailable");
      }
      return originalGet(target);
    });
    const set = vi.spyOn(sessionStorage, "setItem").mockImplementation((target, value) => {
      if (target === key && failure === "write") {
        throw new Error("Storage unavailable");
      }
      originalSet(target, value);
    });
    const remove = vi.spyOn(sessionStorage, "removeItem").mockImplementation((target) => {
      if (target === key && failure === "write") {
        throw new Error("Storage unavailable");
      }
      originalRemove(target);
    });
    const stop = subscribeStoredChatOutboxChanges(() => {});
    if (failure === "read") {
      const event = new StorageEvent("storage", { key });
      Object.defineProperty(event, "storageArea", { value: sessionStorage });
      window.dispatchEvent(event);
    }
    try {
      reply.resolve(dismissed(["first-input"]));
      await view.refreshed();
      const error = t("chat.pendingInputs.dismissStorageFailed");
      expect(error).toContain("Dismissed on the Gateway");
      expect(error).toContain("Reload, then review your saved messages");
      expect(view.historyState.chatError).toBe(error);
      view.rerender();
      await waitForSolid(() => expect(view.text()).toContain(error));
      expect(view.hasRow("first-input")).toBe(false);
      get.mockRestore();
      expect(view.outboxIds()).toEqual(["retained-dismissed-copy"]);
    } finally {
      stop();
      get.mockRestore();
      set.mockRestore();
      remove.mockRestore();
      reply.resolve(dismissed(["first-input"]));
    }
  },
);
