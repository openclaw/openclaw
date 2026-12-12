// Internal hook tests cover dispatch for command, session, agent, and gateway hooks.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearInternalHooks,
  createInternalHookEvent,
  registerInternalHook,
  setInternalHooksEnabled,
  triggerInternalHook,
  type InternalHookEvent,
} from "./internal-hooks.js";

describe("hooks", () => {
  beforeEach(() => {
    clearInternalHooks();
    setInternalHooksEnabled(true);
  });

  afterEach(() => {
    clearInternalHooks();
    setInternalHooksEnabled(true);
  });

  describe("triggerInternalHook", () => {
    it.each([
      {
        failure: "synchronous",
        type: "command",
        action: "new",
        sessionKey: "test-session",
        context: undefined,
        handler: () => {
          throw new Error("Handler failed");
        },
      },
      {
        failure: "asynchronous",
        type: "message",
        action: "sent",
        sessionKey: "s1",
        context: { content: "reply" },
        handler: async () => {
          throw new Error("Async hook failed");
        },
      },
    ] as const)("continues with later handlers after a $failure failure", async (testCase) => {
      const errorHandler = vi.fn(testCase.handler);
      const successHandler = vi.fn();
      const eventKey = `${testCase.type}:${testCase.action}`;

      registerInternalHook(eventKey, errorHandler);
      registerInternalHook(eventKey, successHandler);

      const event = createInternalHookEvent(
        testCase.type,
        testCase.action,
        testCase.sessionKey,
        testCase.context,
      );
      await triggerInternalHook(event);

      expect(errorHandler).toHaveBeenCalledOnce();
      expect(successHandler).toHaveBeenCalledOnce();
    });
  });

  it("does not trigger action-specific handlers for other actions", async () => {
    const sentHandler = vi.fn();
    registerInternalHook("message:sent", sentHandler);

    await triggerInternalHook(
      createInternalHookEvent("message", "received", "session-1", { content: "hello" }),
    );

    expect(sentHandler).not.toHaveBeenCalled();
  });

  it("preserves mutable messages and sessionKey", async () => {
    const events: InternalHookEvent[] = [];
    registerInternalHook("message", (event) => {
      event.messages.push("Echo");
      events.push(event);
    });

    const sessionKey = "agent:main:telegram:abc";
    const received = createInternalHookEvent("message", "received", sessionKey, {
      content: "hi",
    });
    await triggerInternalHook(received);
    await triggerInternalHook(
      createInternalHookEvent("message", "sent", sessionKey, { content: "reply" }),
    );

    expect(received.messages).toContain("Echo");
    expect(events[0]?.sessionKey).toBe(sessionKey);
    expect(events[1]?.sessionKey).toBe(sessionKey);
  });
});
