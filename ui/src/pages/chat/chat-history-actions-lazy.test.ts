// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { createStorageMock } from "../../test-helpers/storage.ts";

afterEach(() => {
  vi.doUnmock("./chat-history-actions.runtime.ts");
  vi.unstubAllGlobals();
});

const actionOwners = (owners: readonly ("route" | "physical")[]) =>
  owners.flatMap((owner) =>
    (["clear", "rewind", "switch"] as const).map((action) => ({ action, owner })),
  );

async function heldActions(takeoverAtEntry?: "route" | "physical") {
  vi.stubGlobal("sessionStorage", createStorageMock());
  const load = createDeferred();
  const started = createDeferred();
  vi.doMock("./chat-history-actions.runtime.ts", async (original) => {
    started.resolve();
    await load.promise;
    const runtime = await original<typeof import("./chat-history-actions.runtime.ts")>();
    if (!takeoverAtEntry) {
      return runtime;
    }
    const takeOver = (state: { sessionKey: string; currentSessionId?: string | null }) => {
      if (takeoverAtEntry === "physical") {
        state.currentSessionId = "successor-physical";
      } else {
        state.sessionKey = "agent:main:successor";
      }
    };
    return {
      ...runtime,
      clearChatHistory: (operation: Parameters<typeof runtime.clearChatHistory>[0]) => {
        takeOver(operation.state);
        return runtime.clearChatHistory(operation);
      },
      rewindChatHistory: (operation: Parameters<typeof runtime.rewindChatHistory>[0]) => {
        takeOver(operation.state);
        return runtime.rewindChatHistory(operation);
      },
      switchChatHistoryBranch: (
        operation: Parameters<typeof runtime.switchChatHistoryBranch>[0],
      ) => {
        takeOver(operation.state);
        return runtime.switchChatHistoryBranch(operation);
      },
    };
  });
  const { makeChatHost } = await import("./chat-host.test-support.ts");
  const actions = await import("./chat-history-actions.ts");
  const { ChatAttachmentReadLifecycle } = await import("./components/chat-attachment-reads.ts");
  const { handleChatDraftChange } = await import("./input-history.ts");
  const state = Object.assign(
    makeChatHost({
      sessionKey: "agent:main:source",
      requestHandlers: { "chat.history": { messages: [] } },
    }),
    {
      chatError: null,
      handleChatDraftChange: (text: string) => handleChatDraftChange(state, text),
    },
  );
  const reset = vi.spyOn(state.sessions, "reset").mockResolvedValue("completed");
  const rewind = vi.spyOn(state.sessions, "rewind").mockResolvedValue({ editorText: "restored" });
  const branch = vi.spyOn(state.sessions, "switchBranch").mockResolvedValue({});
  vi.spyOn(state.sessions, "listBranches").mockResolvedValue([]);
  const reads = new ChatAttachmentReadLifecycle(() => {});
  const start = (action: "clear" | "rewind" | "switch") =>
    action === "clear"
      ? actions.clearChatHistory(state)
      : action === "rewind"
        ? actions.rewindChatHistory(state, "original", reads)
        : actions.switchChatHistoryBranch(state, "branch");
  return { actions, state, reset, rewind, branch, reads, load, started, start };
}

it.each(["run", "queue"] as const)(
  "does not reset a board-preserving New Session after a %s arrives during the cold action load",
  async (arrival) => {
    const { state: host, reset, load, started } = await heldActions();
    const { createCapturedChatSession } = await import("./chat-pane-session-operations.runtime.ts");
    const { createTestChatPane } = await import("./chat-pane.test-support.ts");
    const client = host.client;
    if (!client) {
      throw new Error("Expected a connected Gateway client");
    }
    const { pane, state } = createTestChatPane({ client, sessions: host.sessions });
    state.sessionKey = host.sessionKey;
    pane.sessionKey = host.sessionKey;
    try {
      const operation = createCapturedChatSession({
        state,
        context: pane.context,
        sessions: state.sessions,
        paneId: "new-session",
        isCurrent: () => true,
        onSessionChange: vi.fn(),
        previousSessionKey: state.sessionKey,
        expiredIncognito: false,
        preservesBoard: true,
        createParams: { agentId: "main" },
        readCreateAccess: () => ({ allowed: true, requiredScope: "operator.write" }),
        confirmReset: async () => true,
        signal: new AbortController().signal,
      });
      await started.promise;
      if (arrival === "run") {
        state.chatRunId = "newer-run";
      } else {
        state.chatQueue.push({ id: "queued", text: "Keep this input", createdAt: 1 });
      }
      load.resolve();
      expect(await operation).toBe(false);
      expect(reset).not.toHaveBeenCalled();
      expect(state.chatError).toBeTruthy();
    } finally {
      load.resolve();
      state.sessions.dispose();
    }
  },
);

it("still permits an ordinary Clear while a run is active", async () => {
  const { actions, state, reset, load, started } = await heldActions();
  try {
    state.chatRunId = "active-run";
    const clearing = actions.clearChatHistory(state);
    await started.promise;
    load.resolve();
    expect(await clearing).toBe("completed");
    expect(reset).toHaveBeenCalledOnce();
  } finally {
    state.sessions.dispose();
  }
});

it.each(actionOwners(["route", "physical"]))(
  "does not issue a cold $action against a successor $owner owner",
  async ({ action, owner }) => {
    const { start, state, load, reset, rewind, branch, started } = await heldActions();
    try {
      if (owner === "physical") {
        state.currentSessionId = "original-physical";
      }
      const pending = start(action);
      await started.promise;
      if (owner === "physical") {
        state.currentSessionId = "successor-physical";
      } else {
        state.sessionKey = "agent:main:successor";
      }
      load.resolve();
      expect(await pending).toBe(
        action === "clear" ? "failed" : action === "rewind" ? null : false,
      );
      expect(reset).not.toHaveBeenCalled();
      expect(rewind).not.toHaveBeenCalled();
      expect(branch).not.toHaveBeenCalled();
      expect(state.chatError).toBeNull();
    } finally {
      state.sessions.dispose();
    }
  },
);

it.each(["clear", "rewind", "switch"] as const)(
  "allows a cold %s when the initially unknown physical identity resolves",
  async (action) => {
    const { start, state, load, reset, rewind, branch, started } = await heldActions();
    try {
      state.currentSessionId = null;
      const pending = start(action);
      await started.promise;
      state.currentSessionId = "resolved-physical";
      load.resolve();
      expect(await pending).toEqual(
        action === "clear" ? "completed" : action === "rewind" ? { editorText: "restored" } : true,
      );
      expect(
        action === "clear" ? reset : action === "rewind" ? rewind : branch,
      ).toHaveBeenCalledOnce();
    } finally {
      state.sessions.dispose();
    }
  },
);

it.each(actionOwners(["physical", "route"]))(
  "rechecks a cold $action execution entry after $owner ownership changes",
  async ({ action, owner }) => {
    const { start, state, load, reset, rewind, branch, started } = await heldActions(owner);
    try {
      if (owner === "physical") {
        state.currentSessionId = null;
      }
      const pending = start(action);
      await started.promise;
      if (owner === "physical") {
        state.currentSessionId = "resolved-physical";
      }
      load.resolve();
      expect(await pending).toBe(
        action === "clear" ? "failed" : action === "rewind" ? null : false,
      );
      expect(owner === "physical" ? state.currentSessionId : state.sessionKey).toBe(
        owner === "physical" ? "successor-physical" : "agent:main:successor",
      );
      expect(reset).not.toHaveBeenCalled();
      expect(rewind).not.toHaveBeenCalled();
      expect(branch).not.toHaveBeenCalled();
      if (owner === "physical") {
        expect(state.chatError).toBeNull();
      }
    } finally {
      state.sessions.dispose();
    }
  },
);

it.each(["completed", "uncertain"] as const)(
  "reconciles %s clear after its issued reset changes the physical session",
  async (result) => {
    const { actions, state, load, reset, started } = await heldActions();
    try {
      state.currentSessionId = "original-physical";
      reset.mockImplementation(async () => {
        state.currentSessionId = "reset-physical";
        return result;
      });
      const pending = actions.clearChatHistory(state);
      await started.promise;
      load.resolve();
      expect(await pending).toBe(result);
      expect(reset).toHaveBeenCalledOnce();
      if (result === "uncertain") {
        expect(state.chatError).toContain("Current history was refreshed");
      }
    } finally {
      state.sessions.dispose();
    }
  },
);

it("captures the rewind composer and attachment generation before loading", async () => {
  const { actions, state, reads, load, rewind, started } = await heldActions();
  try {
    state.chatMessage = "old draft";
    const signal = reads.readSignal;
    const pending = actions.rewindChatHistory(state, "original", reads);
    await started.promise;
    state.handleChatDraftChange("new draft");
    reads.abortReads();
    const replacement = reads.readSignal;
    load.resolve();
    expect(await pending).toBeNull();
    expect(rewind).toHaveBeenCalledWith("agent:main:source", "original", {});
    expect(state.chatMessage).toBe("new draft");
    expect(signal.aborted).toBe(true);
    expect(replacement.aborted).toBe(false);
  } finally {
    state.sessions.dispose();
  }
});

it("does not retire a newer initial submission while a cold clear loads", async () => {
  const { actions, state, load, reset, started } = await heldActions();
  const { buildInitialChatSubmission } = await import("./user-message-content.ts");
  const client = state.client;
  if (!client) {
    throw new Error("Expected a connected client");
  }
  const original = buildInitialChatSubmission(
    state.sessionKey,
    { text: "original", createdAt: 1 },
    client,
    "original-run",
  );
  const newer = buildInitialChatSubmission(
    state.sessionKey,
    { text: "newer", createdAt: 2 },
    client,
    "newer-run",
  );
  if (!original || !newer) {
    throw new Error("Expected initial submissions");
  }
  try {
    state.chatSubmissions.retain(original);
    state.chatRunId = "original-run";
    const pending = actions.clearChatHistory(state);
    await started.promise;
    state.chatSubmissions.retain(newer);
    state.chatRunId = "newer-run";
    load.resolve();
    expect(await pending).toBe("completed");
    expect(reset).toHaveBeenCalledWith("agent:main:source", {});
    expect(state.chatSubmissions.readInitial(state.sessionKey, client)).toMatchObject({
      pending: true,
      message: newer.message,
    });
  } finally {
    state.sessions.dispose();
  }
});

it.each(["clear", "rewind", "switch"] as const)(
  "reports a cold %s loader failure without issuing a mutation",
  async (action) => {
    const { start, state, load, reset, rewind, branch, started } = await heldActions();
    try {
      const pending = start(action);
      await started.promise;
      load.reject(new Error("History action could not load"));
      expect(await pending).toBe(
        action === "clear" ? "failed" : action === "rewind" ? null : false,
      );
      expect(state.chatError).toContain("History action could not load");
      expect(reset).not.toHaveBeenCalled();
      expect(rewind).not.toHaveBeenCalled();
      expect(branch).not.toHaveBeenCalled();
    } finally {
      state.sessions.dispose();
    }
  },
);
