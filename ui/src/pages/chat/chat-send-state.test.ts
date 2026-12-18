// @vitest-environment node
import { expect, it } from "vitest";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import { beginChatSending, resetChatSending, syncChatSending } from "./chat-send-state.ts";

function state(sessionKey = "agent:main:main") {
  return {
    sessionKey,
    hello: null,
    assistantAgentId: "alpha",
    chatSending: false,
    chatSendingScopeKey: null as string | null,
  };
}

function begin(host: ReturnType<typeof state>, target: { sessionKey: string; agentId?: string }) {
  return beginChatSending(
    host,
    () => visibleSessionMatches(host, target.sessionKey, target.agentId),
    target,
  );
}

it("keeps a conversation sending until every pending request settles", () => {
  const host = state();
  const first = begin(host, { sessionKey: host.sessionKey });
  const second = begin(host, { sessionKey: host.sessionKey });
  second();
  expect(host.chatSending).toBe(true);
  second();
  expect(host.chatSending).toBe(true);
  first();
  expect(host.chatSending).toBe(false);
  expect(host.chatSendingScopeKey).toBeNull();
});

it("does not let a pre-reset completion clear a new request", () => {
  const host = state();
  const old = begin(host, { sessionKey: host.sessionKey });
  resetChatSending(host);
  expect(host.chatSending).toBe(false);
  const current = begin(host, { sessionKey: host.sessionKey });
  old();
  expect(host.chatSending).toBe(true);
  current();
  expect(host.chatSending).toBe(false);
});

it("projects global requests for the selected agent", () => {
  const host = state("global");
  const alpha = begin(host, { sessionKey: "global", agentId: "alpha" });
  host.assistantAgentId = "beta";
  syncChatSending(host);
  expect(host.chatSending).toBe(false);
  const beta = begin(host, { sessionKey: "global", agentId: "beta" });
  host.assistantAgentId = "alpha";
  syncChatSending(host);
  expect(host.chatSending).toBe(true);
  beta();
  expect(host.chatSending).toBe(true);
  alpha();
  expect(host.chatSending).toBe(false);
});
