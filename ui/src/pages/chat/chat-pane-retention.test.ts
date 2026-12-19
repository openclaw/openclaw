import { describe, expect, it, vi } from "vitest";
/* @vitest-environment jsdom */
import type { BoardProvider } from "../../lib/board/provider.ts";
import { sessionListResult } from "../../test-helpers/chat-model.ts";
import { collectGarbageForTest } from "../../test-helpers/garbage-collection.ts";
import { createGatewayBrowserClientFixture } from "./chat-application-context.test-support.ts";
import { getChatBranchesQueryState, loadChatBranches } from "./chat-history-branches.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { createRefreshChatPane } from "./chat-pane-history.test-support.ts";
import { createSidebarFullMessageLoader } from "./chat-pane-sidebar-layout.ts";

describe("settled chat branch queries", () => {
  async function settledState(status: "ready" | "error") {
    // The capability must not capture the client whose branch receipt is tested.
    const state = makeChatHost({ client: null });
    state.client = createGatewayBrowserClientFixture();
    const retired = new WeakRef(state.client);
    const listBranches = vi.spyOn(state.sessions, "listBranches");
    if (status === "error") {
      listBranches.mockRejectedValue(new Error("Branch read unavailable"));
    } else {
      listBranches.mockResolvedValue([]);
    }
    await loadChatBranches(state);
    return { state, retired };
  }

  it.each(["ready", "error"] as const)(
    "releases the retired client while its %s receipt and chat state remain live",
    async (status) => {
      const { state, retired } = await settledState(status);
      const receipt = chatHistoryRequests(state).branchQuery;
      expect(receipt?.query.status).toBe(status);
      state.client = createGatewayBrowserClientFixture();
      state.connectionEpoch += 1;
      const current = new WeakRef(state.client);
      const control = new WeakRef({ unowned: true });

      await collectGarbageForTest();

      expect(control.deref()).toBeUndefined();
      expect(retired.deref()).toBeUndefined();
      expect(current.deref()).toBe(state.client);
      expect(chatHistoryRequests(state).branchQuery).toBe(receipt);
      expect(receipt?.query.status).toBe(status);
      expect(getChatBranchesQueryState(state).status).toBe("idle");
    },
  );
});

describe("chat pane retained full messages", () => {
  it.each(["session lifecycle", "authenticated owner"] as const)(
    "releases cached full messages when the %s changes",
    async (boundary) => {
      class FullMessage {
        role = "assistant";
        content = "The retained full answer";
      }
      let retained: WeakRef<FullMessage> | undefined;
      let requests = 0;
      const client = createGatewayBrowserClientFixture({
        request: async (method) => {
          if (method !== "chat.message.get") {
            return {};
          }
          requests += 1;
          const message = new FullMessage();
          retained ??= new WeakRef(message);
          return { ok: true, message };
        },
      });
      const { state, context } = createRefreshChatPane(client);
      state.sessionKey = "agent:main:example";
      state.currentSessionId = "physical-session";
      const session = {
        key: state.sessionKey,
        kind: "direct" as const,
        updatedAt: 1,
        sessionId: state.currentSessionId,
        lifecycleRevision: "revision-1",
      };
      state.sessionsResult = sessionListResult(1, [session]);
      context.gateway.snapshot.selfUser = { id: "alice", name: "Alice" };
      const load = createSidebarFullMessageLoader(state, context.gateway)!;
      const request = { sessionKey: "agent:main:example", messageId: "answer" };
      await load(request);
      state.connectionEpoch += 1;
      await load(request);
      const retainedControl = new WeakRef({ unowned: true });
      await collectGarbageForTest();
      expect(retainedControl.deref()).toBeUndefined();
      expect(retained!.deref()).toBeDefined();
      expect(requests).toBe(1);

      if (boundary === "session lifecycle") {
        session.lifecycleRevision = "revision-2";
      } else {
        context.gateway.snapshot.selfUser = { id: "bob", name: "Bob" };
      }
      await load(request);
      const retiredControl = new WeakRef({ unowned: true });
      await collectGarbageForTest();
      expect(retiredControl.deref()).toBeUndefined();
      expect(retained!.deref()).toBeUndefined();
      expect(requests).toBe(2);
    },
  );
});

describe("chat pane empty boards", () => {
  it("releases replaced session providers while keeping the current fallback", async () => {
    const { pane: base, state } = createRefreshChatPane();
    // SAFETY: The existing runtime fixture forwards protected board operations.
    const pane = base as typeof base & { resolveBoardProvider(): BoardProvider };
    const retired = ["first", "second"].map((session) => {
      state.sessionKey = `agent:main:retired-board-${session}`;
      return new WeakRef(pane.resolveBoardProvider());
    });
    state.sessionKey = "agent:main:current-board";
    const current = new WeakRef(pane.resolveBoardProvider());
    const collectionControl = new WeakRef({ unowned: true });

    await collectGarbageForTest();

    expect(collectionControl.deref()).toBeUndefined();
    expect(retired.map((reference) => reference.deref())).toEqual([undefined, undefined]);
    expect(current.deref()).toBe(pane.resolveBoardProvider());
  });
});
