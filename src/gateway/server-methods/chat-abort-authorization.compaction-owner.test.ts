import { describe, expect, it } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { canRequesterAbortChatRun, type ChatAbortRequester } from "./chat-abort-authorization.js";

const target = { agentId: "main", sessionKey: "agent:main:shared", sessionId: "session-1" };
const alice = createTestOperatorAuthority({
  profileId: "alice",
  scopes: ["operator.admin"],
  signal: new AbortController().signal,
});

/** What a manual compaction records: its starter and the starting connection, like a chat run. */
const compaction = {
  ...target,
  initiatingPersonalOperator: alice,
  requester: { deviceId: "alice-laptop", connectionId: "conn-alice" },
};
/** Cron and hook turns record neither (D133: ownerless runs stay as on main). */
const ownerless = { ...target };

function person(profileId: string, deviceId: string, isAdmin = false): ChatAbortRequester {
  return {
    isAdmin,
    deviceId,
    connId: `conn-${deviceId}`,
    personalAuthority: { profileId, target, assertCurrent() {} },
  };
}

describe("Stop authority for a manual compaction", () => {
  it.each([
    [
      "an uncapped member on her own device is refused",
      compaction,
      person("carol", "carol-phone"),
      false,
    ],
    ["the starter on a second device is allowed", compaction, person("alice", "alice-phone"), true],
    ["an administrator is allowed", compaction, person("dana", "dana-desk", true), true],
    [
      "an ownerless cron or hook run still allows the member",
      ownerless,
      person("carol", "carol-phone"),
      true,
    ],
  ] as const)("%s", (_case, entry, requester, allowed) => {
    expect(canRequesterAbortChatRun(entry, requester)).toBe(allowed);
  });
});
