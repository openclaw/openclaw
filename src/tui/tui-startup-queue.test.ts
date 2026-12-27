import { describe, expect, it, vi } from "vitest";
import { createTuiStartupSubmitQueue } from "./tui-startup-queue.js";
import { createEditorSubmitHandler } from "./tui-submit.js";

describe("createTuiStartupSubmitQueue", () => {
  it("dispatches at most once when session and agent match", () => {
    const queue = createTuiStartupSubmitQueue();
    expect(queue.hasPending()).toBe(false);
    expect(queue.enqueue({ text: "hello", sessionKey: "agent:main:main", agentId: "main" })).toBe(
      true,
    );
    expect(queue.hasPending()).toBe(true);
    expect(queue.enqueue({ text: "second", sessionKey: "agent:main:main", agentId: "main" })).toBe(
      false,
    );

    expect(queue.takeForDispatch({ sessionKey: "agent:main:main", agentId: "MAIN" })).toEqual({
      kind: "dispatch",
      entry: { text: "hello", sessionKey: "agent:main:main", agentId: "main" },
    });
    expect(queue.hasPending()).toBe(false);
    expect(queue.takeForDispatch({ sessionKey: "agent:main:main", agentId: "main" })).toEqual({
      kind: "empty",
    });
  });

  it("returns mismatch instead of dispatching to a different session", () => {
    const queue = createTuiStartupSubmitQueue();
    queue.enqueue({ text: "hello", sessionKey: "agent:main:main", agentId: "main" });

    expect(queue.takeForDispatch({ sessionKey: "agent:main:other", agentId: "main" })).toEqual({
      kind: "mismatch",
      entry: { text: "hello", sessionKey: "agent:main:main", agentId: "main" },
    });
    expect(queue.hasPending()).toBe(false);
  });

  it("cancels and returns the queued entry for draft restoration", () => {
    const queue = createTuiStartupSubmitQueue();
    queue.enqueue({ text: "cancel me", sessionKey: "agent:main:main", agentId: "main" });
    expect(queue.cancel()).toEqual({
      text: "cancel me",
      sessionKey: "agent:main:main",
      agentId: "main",
    });
    expect(queue.cancel()).toBeNull();
  });

  it("preserves explicit empty attachment snapshots separately from omitted attachments", () => {
    const queue = createTuiStartupSubmitQueue();
    expect(
      queue.enqueue({
        text: "text only during startup",
        sessionKey: "agent:main:main",
        agentId: "main",
        attachments: [],
      }),
    ).toBe(true);
    expect(queue.takeForDispatch({ sessionKey: "agent:main:main", agentId: "main" })).toEqual({
      kind: "dispatch",
      entry: {
        text: "text only during startup",
        sessionKey: "agent:main:main",
        agentId: "main",
        attachments: [],
      },
    });
  });
});

describe("createEditorSubmitHandler startup queue integration", () => {
  it("clears editor and records history when startup queue accepts, and restores draft when already queued", () => {
    let text = "";
    const history: string[] = [];
    const editor = {
      getText: () => text,
      getExpandedText: () => text,
      setText: (value: string) => {
        text = value;
      },
      addToHistory: (value: string) => {
        history.push(value);
      },
    };
    const onBlockedMessageSubmit = vi.fn();
    const sendMessage = vi.fn();
    let queuedCount = 0;

    const submit = createEditorSubmitHandler({
      editor,
      handleCommand: vi.fn(),
      sendMessage,
      handleBangLine: vi.fn(),
      onSubmitError: vi.fn(),
      admitMessage: () => ({ status: "blocked", reason: "disconnected" }),
      onBlockedMessageSubmit,
      onStartupQueueSubmit: () => {
        queuedCount += 1;
        return queuedCount === 1 ? "queued" : "already-queued";
      },
    });

    submit("first prompt");
    expect(text).toBe("");
    expect(history).toEqual(["first prompt"]);
    expect(onBlockedMessageSubmit).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();

    submit("second prompt");
    expect(text).toBe("second prompt");
    expect(history).toEqual(["first prompt"]);
    expect(onBlockedMessageSubmit).not.toHaveBeenCalled();
  });

  it("does not add empty strings to history for startup-queued image-only submits", () => {
    let text = "";
    const history: string[] = [];
    const submit = createEditorSubmitHandler({
      editor: {
        getText: () => text,
        getExpandedText: () => text,
        setText: (value: string) => {
          text = value;
        },
        addToHistory: (value: string) => {
          history.push(value);
        },
      },
      handleCommand: vi.fn(),
      sendMessage: vi.fn(),
      handleBangLine: vi.fn(),
      onSubmitError: vi.fn(),
      hasPendingAttachments: () => true,
      admitMessage: () => ({ status: "blocked", reason: "disconnected" }),
      onStartupQueueSubmit: () => "queued",
    });

    submit("");
    expect(history).toEqual([]);
  });
});
