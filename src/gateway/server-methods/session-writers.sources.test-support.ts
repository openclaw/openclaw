import { expect } from "vitest";
import { captureSessionEntrySourceAssertion } from "../../config/sessions/session-entry-source-authority.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";

type Scope = { agentId: string; sessionKey: string; sessionId: string; storePath: string };

export function fixedEntrySources(scopes: Scope[], opaque = false) {
  const sources = scopes.map((scope) =>
    captureSessionEntrySourceAssertion({
      scope,
      expected: { sessionId: scope.sessionId },
      fields: ["sessionId", "label"],
      assertCurrent() {},
      refuse: () => expect.fail("Source changed during the patch"),
    }),
  );
  return composeSessionSourceAssertion(sources, undefined, { hasOpaqueCheck: opaque });
}
