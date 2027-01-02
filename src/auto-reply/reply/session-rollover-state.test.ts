import { expect, it } from "vitest";
import { clearRotatedSessionMetadata } from "../../agents/session-reset-metadata.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { deriveMemoryFlushId } from "./memory-flush-session.js";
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

it.each([
  [
    "a channel",
    (entry: SessionEntry) => resolveReplySessionRolloverState(entry, "agent:main:main"),
  ],
  ["an automatic", clearRotatedSessionMetadata],
] as const)("keeps due notes through %s reset and drops an unused summary", (_reset, rollOver) => {
  const source = {
    agentId: "main",
    sessionId: "chat",
    sessionKey: "agent:main:main",
    entryId: "e9",
  };
  const idleSummary = {
    source,
    route: { provider: "stub", model: "stub" },
    expiresAt: 1,
    endedAt: 1,
    notesOwed: true,
    result: { summary: "Summary", firstKeptEntryId: "e9", tokensBefore: 1 },
  };
  const entry = { sessionId: "chat", updatedAt: 1, idleSummary } as SessionEntry;
  expect(rollOver(entry)).toMatchObject({ idleSummary: undefined });
  expect(
    rollOver({ ...entry, idleSummary: { ...idleSummary, applied: true } } as SessionEntry),
  ).toMatchObject({
    idleSummary: { ...idleSummary, applied: true, expiresAt: Number.MAX_SAFE_INTEGER },
  });
});

it("saves due notes under the same ID before and after a reset", () => {
  const due = { sourceSessionId: "chat", compactionCount: 1, summarizedThrough: "e9" };
  const before = deriveMemoryFlushId({ ...due, sourceLifecycleRevision: "before" });
  expect(
    deriveMemoryFlushId({ ...due, sourceLifecycleRevision: "after", compactionCount: 0 }),
  ).toBe(before);
  expect(
    deriveMemoryFlushId({ ...due, sourceLifecycleRevision: "before", summarizedThrough: "e10" }),
  ).not.toBe(before);
});
