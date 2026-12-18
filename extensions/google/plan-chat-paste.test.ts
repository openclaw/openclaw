import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { describe, expect, it, vi } from "vitest";
import { registerGooglePlanChatPaste, waitForGooglePlanChatPaste } from "./plan-chat-paste.js";

function hooks() {
  const on = vi.fn();
  const api = { on } as unknown as OpenClawPluginApi;
  registerGooglePlanChatPaste(api);
  return {
    write: on.mock.calls.find(([name]) => name === "before_message_write")![1] as Parameters<
      typeof api.on<"before_message_write">
    >[1],
    dispatch: on.mock.calls.find(([name]) => name === "before_dispatch")![1] as Parameters<
      typeof api.on<"before_dispatch">
    >[1],
  };
}

const signInUrl = "https://accounts.google.com/o/oauth2/v2/auth";

describe("Google sign-in address in chat", () => {
  it("leaves unrelated callback-looking messages untouched in private and group chats", async () => {
    const { write, dispatch } = hooks();
    const content =
      "Explain why http://127.0.0.1:8787/oauth2callback?code=x&state=example_state_123 fails";
    for (const isGroup of [false, true]) {
      const sessionKey = `agent:main:telegram:${isGroup ? "group" : "direct"}:456`;
      expect(
        write({ message: { role: "user", content, timestamp: 0 } }, { sessionKey }),
      ).toBeUndefined();
      expect(await dispatch({ content, sessionKey, isGroup }, {})).toBeUndefined();
    }
  });

  it.each([
    { sessionKey: "agent:main:telegram:direct:123", allowMainSessionWrite: true },
    { sessionKey: "agent:main:main:thread:123:456", allowMainSessionWrite: false },
  ])("redacts and consumes a private reply in $sessionKey", async (session) => {
    const { write, dispatch } = hooks();
    const { sessionKey, allowMainSessionWrite } = session;
    const state = "private_google_state_123";
    const stop = new AbortController();
    const code = waitForGooglePlanChatPaste({
      state,
      signInUrl,
      allowMainSessionWrite,
      signal: stop.signal,
      timeoutMs: 1000,
    });
    try {
      const stored = write(
        {
          message: {
            role: "user",
            content: `Here: http://127.0.0.1:8787/oauth2callback?code=secret-code&state=${state}\nhttp://127.0.0.1:4321/oauth2callback?code=stale-secret&state=old_google_state_123`,
            timestamp: 0,
          },
        },
        { sessionKey },
      );
      expect(await code).toBe("secret-code");
      if (stored?.message?.role !== "user") {
        throw new Error("Expected a redacted user message");
      }
      expect(stored.message.content).toBe(
        `Here: [Google sign-in address hidden · ${state}]\nhttp://127.0.0.1:4321/oauth2callback?code=stale-secret&state=old_google_state_123`,
      );
      expect(
        await dispatch({ content: `[Google sign-in address hidden · ${state}]`, sessionKey }, {}),
      ).toEqual({ handled: true, text: "Got it. Finishing Google sign-in…" });
    } finally {
      stop.abort();
    }
  });

  it("refuses a group paste without completing sign-in, then accepts the same state in private", async () => {
    const { write, dispatch } = hooks();
    const state = "group_google_state_123";
    const stop = new AbortController();
    const code = waitForGooglePlanChatPaste({
      state,
      signInUrl,
      allowMainSessionWrite: false,
      signal: stop.signal,
      timeoutMs: 1000,
    });
    let completed = false;
    void code.then(() => {
      completed = true;
    });
    const callback = `http://127.0.0.1:8787/oauth2callback?code=group-code&state=${state}`;
    try {
      const stored = write(
        { message: { role: "user", content: callback, timestamp: 0 } },
        { sessionKey: "agent:main:telegram:group:123" },
      );
      if (stored?.message?.role !== "user") {
        throw new Error("Expected a redacted user message");
      }
      expect(stored.message.content).not.toContain("group-code");
      expect(
        await dispatch(
          { content: `[Google sign-in address hidden · ${state}]`, isGroup: true },
          {},
        ),
      ).toEqual({
        handled: true,
        text: "Send the address in a private chat with me, not in a group.",
      });
      expect(completed).toBe(false);
      expect(
        await dispatch(
          { content: callback, isGroup: false, sessionKey: "agent:main:telegram:direct:123" },
          {},
        ),
      ).toEqual({ handled: true, text: "Got it. Finishing Google sign-in…" });
      expect(await code).toBe("group-code");
    } finally {
      stop.abort();
    }
  });
});
