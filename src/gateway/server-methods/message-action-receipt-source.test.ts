import { describe, expect, it } from "vitest";
import { revokeMessageActionTurnCapability } from "../message-action-turn-capability.js";
import { resolveTrustedMessageActionToolContext } from "./message-action-context.js";
import { messageActionClientForTests } from "./send.test-helpers.js";

const sessionKey = "agent:main:telegram:group:fixture";
const sessionId = "fixture-incarnation";
const request = { agentId: "main", sessionKey, sessionId };

function clientWithTurn(revision: string | null = "revision-1") {
  return messageActionClientForTests(
    sessionKey,
    {
      messageActionContext: { expiresAtMs: Date.now() + 60_000, sessionId },
    },
    revision,
  );
}

describe("message action receipt source attestation", () => {
  it("keeps a known legacy lifecycle distinct from an unbound turn", () => {
    const legacy = clientWithTurn(null);
    expect(
      resolveTrustedMessageActionToolContext({ client: legacy as never, request }),
    ).toMatchObject({ messageActionSource: { sessionLifecycleRevision: null } });
    const unbound = messageActionClientForTests(sessionKey, {
      messageActionContext: { expiresAtMs: Date.now() + 60_000, sessionId },
    });
    expect(
      resolveTrustedMessageActionToolContext({ client: unbound as never, request }),
    ).not.toHaveProperty("messageActionSource");
  });

  it("captures the exact redeemed live turn", () => {
    const client = clientWithTurn();
    expect(
      resolveTrustedMessageActionToolContext({ client: client as never, request }),
    ).toMatchObject({
      ok: true,
      messageActionSource: {
        agentId: "main",
        sessionKey,
        sessionId,
        sessionLifecycleRevision: "revision-1",
      },
    });
  });

  it("does not derive a grant from an ordinary RPC tuple or a revoked capability", () => {
    expect(resolveTrustedMessageActionToolContext({ client: null, request })).not.toHaveProperty(
      "messageActionSource",
    );
    const client = clientWithTurn();
    revokeMessageActionTurnCapability(
      client.internal.agentRuntimeIdentity.messageActionContext!.turnCapability!,
    );
    expect(
      resolveTrustedMessageActionToolContext({ client: client as never, request }),
    ).not.toHaveProperty("messageActionSource");
  });

  it("requires the redeemed incarnation and rejects a request for another one", () => {
    const client = clientWithTurn();
    expect(
      resolveTrustedMessageActionToolContext({
        client: client as never,
        request: { ...request, sessionId: "replacement" },
      }),
    ).toMatchObject({ ok: false });
    const altered = clientWithTurn();
    altered.internal.agentRuntimeIdentity.messageActionContext!.sessionId = "replacement";
    expect(
      resolveTrustedMessageActionToolContext({
        client: altered as never,
        request: { ...request, sessionId: "replacement" },
      }),
    ).not.toHaveProperty("messageActionSource");
  });

  it("does not grant when the capability has no session incarnation", () => {
    const client = messageActionClientForTests(sessionKey, {
      messageActionContext: { expiresAtMs: Date.now() + 60_000 },
    });
    expect(
      resolveTrustedMessageActionToolContext({ client: client as never, request }),
    ).not.toHaveProperty("messageActionSource");
  });
});
