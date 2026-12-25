// @vitest-environment node
import { expect, it, onTestFinished } from "vitest";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { beginChatSending, resetChatSending, syncChatSending } from "./chat-send-state.ts";

function state(sessionKey = "agent:main:main") {
  return {
    sessionKey,
    chatQueue: [],
    settings: { gatewayUrl: "ws://sending.test" },
    client: { recoveryScope: "sending-owner", recoveryScopeReady: true },
    hello: null,
    assistantAgentId: "alpha",
    chatSending: false,
    chatSendingScopeKey: null as string | null,
  };
}

function begin(host: ReturnType<typeof state>, target: { sessionKey: string; agentId?: string }) {
  return beginChatSending(
    host,
    (selection) => visibleSessionMatches(selection, target.sessionKey, target.agentId),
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

it("projects pending sends into panes attached after admission", () => {
  const host = state();
  const finish = begin(host, { sessionKey: host.sessionKey });
  onTestFinished(finish);
  const peer = state();
  onTestFinished(chatOutboxOwner(peer).subscribe(peer));
  expect(peer.chatSending).toBe(true);
  const sibling = state("agent:main:other");
  onTestFinished(chatOutboxOwner(sibling).subscribe(sibling));
  expect(sibling.chatSending).toBe(false);
  finish();
  expect(host.chatSending).toBe(false);
  expect(peer.chatSending).toBe(false);
});

it("retiring one pane preserves another pane's pending receipt", () => {
  const host = state();
  const owner = chatOutboxOwner(host);
  const detach = owner.subscribe(host);
  onTestFinished(detach);
  const peer = state();
  onTestFinished(owner.subscribe(peer));
  const first = begin(host, { sessionKey: host.sessionKey });
  const second = begin(peer, { sessionKey: peer.sessionKey });
  onTestFinished(first);
  onTestFinished(second);
  detach();
  expect(peer.chatSending).toBe(true);
  first();
  expect(peer.chatSending).toBe(true);
  second();
  expect(peer.chatSending).toBe(false);
});

it("does not let an old owner repaint a replacement account's pending send", () => {
  const host = state();
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  const oldPeer = state();
  onTestFinished(chatOutboxOwner(oldPeer).subscribe(oldPeer));
  const old = begin(host, { sessionKey: host.sessionKey });
  onTestFinished(old);
  expect(oldPeer.chatSending).toBe(true);
  host.client = { recoveryScope: "replacement-owner", recoveryScopeReady: true };
  const current = begin(host, { sessionKey: host.sessionKey });
  onTestFinished(current);
  const replacementPeer = { ...state(), client: host.client };
  onTestFinished(chatOutboxOwner(replacementPeer).subscribe(replacementPeer));
  expect(oldPeer.chatSending).toBe(false);
  expect(replacementPeer.chatSending).toBe(true);
  old();
  expect(host.chatSending).toBe(true);
  expect(replacementPeer.chatSending).toBe(true);
  current();
  expect(replacementPeer.chatSending).toBe(false);
});
