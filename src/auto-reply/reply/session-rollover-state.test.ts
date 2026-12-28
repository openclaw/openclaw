import { expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveInboundReplyToolAuthorityOverlay } from "./reply-tool-authority-inbound.js";
import { resolveReplySessionRolloverState } from "./session-rollover-state.js";

it("keeps an independent session under its creator's tool limits after a rollover", () => {
  const creator = "agent:main:slack:channel:restricted";
  const limits: Partial<SessionEntry> = {
    $creatorSession: {
      sessionKey: creator,
      sessionId: "creator",
      requesterSenderIsOwner: false,
      spawnDepth: 1,
    },
    inheritedToolPolicyVersion: 1,
    inheritedToolDeny: ["exec"],
  };
  const sessionEntry = resolveReplySessionRolloverState(
    { sessionId: "independent", updatedAt: 1, createdVia: "spawn", ...limits },
    "agent:main:dashboard:independent",
  );
  expect(sessionEntry).toMatchObject(limits);
  const turn = { ctx: {}, sessionEntry, senderIsOwner: true, disableTools: false };
  expect(resolveInboundReplyToolAuthorityOverlay(turn).spawnedBy).toBe(creator);
});
