import { expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveReplySessionRolloverState } from "./session-rollover-state.js";

it("keeps an independent session's inherited tool limits after a rollover", () => {
  const entry: SessionEntry = {
    sessionId: "independent",
    updatedAt: 1,
    createdVia: "spawn",
    createdIndependently: true,
    $creatorSession: {
      sessionKey: "agent:main:main",
      sessionId: "creator",
      requesterSenderIsOwner: true,
      spawnDepth: 1,
    },
    inheritedToolPolicyVersion: 1,
    inheritedToolDeny: ["exec"],
  };
  const next = resolveReplySessionRolloverState(entry, "agent:main:dashboard:independent");
  expect(next).toMatchObject({
    $creatorSession: entry.$creatorSession,
    inheritedToolPolicyVersion: 1,
    inheritedToolDeny: ["exec"],
  });
  expect(next.spawnedBy).toBeUndefined();
});
