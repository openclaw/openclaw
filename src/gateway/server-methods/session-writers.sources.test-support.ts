import assert from "node:assert/strict";
import { expect } from "vitest";
import { buildConversationIdentity } from "../../config/sessions/conversation-identity.js";
import {
  readConversation,
  registerConversationAddresses,
} from "../../config/sessions/conversation-registry.js";
import { resolveConversationRouteFingerprint } from "../../config/sessions/conversation-route-fingerprint.js";
import { captureSessionEntryCurrentCheckAsyncInternal } from "../../config/sessions/session-entry-current-check.js";
import { captureSessionEntrySourceAssertion } from "../../config/sessions/session-entry-source-authority.js";
import {
  composeSessionSourceAssertion,
  createDynamicSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";

type Scope = { agentId: string; sessionKey: string; sessionId: string; storePath: string };

export function fixedEntrySources(scopes: Scope[], preparing: () => void) {
  return composeSessionSourceAssertion(
    scopes.map((scope) =>
      captureSessionEntrySourceAssertion({
        scope,
        expected: { sessionId: scope.sessionId },
        fields: ["sessionId", "label"],
        assertCurrent() {},
        assertHostCurrent: preparing,
        refuse: () => expect.fail("Source changed during the patch"),
      }),
    ),
  );
}

export async function capturePatchGuard(scope: Scope, lookup: string) {
  const { agentId, sessionKey, sessionId, storePath } = scope;
  const address = {
    channel: "slack",
    accountId: "default",
    kind: "channel" as const,
    peerId: "channel:C_SYNTHETIC",
    sessionKey: null,
  };
  let conversation;
  if (lookup === "conversation guard") {
    const identity = buildConversationIdentity({ ...address, deliveryTarget: address.peerId });
    assert(identity);
    await registerConversationAddresses(scope, [identity]);
    const row = await readConversation(scope, identity.conversationRef);
    assert(row);
    conversation = {
      conversationRef: identity.conversationRef,
      expectedRouteFingerprint: resolveConversationRouteFingerprint(row),
    };
  }
  const check = await captureSessionEntryCurrentCheckAsyncInternal({
    agentId,
    storePath,
    ...(lookup.endsWith("session ID") ? { sessionId } : { sessionKey }),
    alternatives: lookup === "unbound conversation" ? [{ conversations: [address] }] : undefined,
  });
  let selected: SessionSourceAssertion | undefined;
  let source: SessionSourceAssertion =
    lookup === "dynamic session ID"
      ? createDynamicSessionSourceAssertion(
          () => selected,
          () => expect.fail("Source changed during preparation"),
        )
      : check.source;
  if (lookup === "mixed native source") {
    source = composeSessionSourceAssertion([
      source,
      Object.assign(() => {}, { nativeSource: true }),
    ]);
  }
  if (lookup === "opaque source") {
    source = composeSessionSourceAssertion([source], (checkSource) => checkSource(), {
      hasOpaqueCheck: true,
    });
  }
  if (lookup === "custom source check") {
    source = composeSessionSourceAssertion([source], (checkSource) => checkSource());
  }
  const assertMutationAllowed = lookup === "separate mutation guard" ? () => {} : undefined;
  return {
    workerGuard: { source, conversation, assertMutationAllowed },
    select: () => {
      selected = check.source;
    },
    [Symbol.dispose]: check.release,
  };
}
