import { expect, it } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  bindChatAbortManagedSession,
  canRequesterAbortChatRun,
} from "./chat-abort-authorization.js";

const target = { agentId: "main", sessionKey: "agent:main:shared", sessionId: "current" };
const entry = { sessionId: target.sessionId } as SessionEntry;
const session = {
  ok: true as const,
  value: {
    cfg: {} as OpenClawConfig,
    storePath: "/s",
    canonicalKey: target.sessionKey,
    agentId: "main",
    entry,
  },
};
const member = (manages: boolean) =>
  bindChatAbortManagedSession(
    { isAdmin: false, connId: "tab", deviceId: "member-device", managesSession: () => manages },
    session,
  );
const starter = {
  isAdmin: false,
  personalAuthority: { profileId: "starter", target, assertCurrent() {} },
};
const authority = createTestOperatorAuthority({
  canonicalIdentity: null,
  profileId: "starter",
  scopes: [],
});
// A remote Control UI run records an empty requester and only its starter.
const remote = { ...target, requester: {}, initiatingPersonalOperator: authority };

it.each([
  ["the creator, outside its session", target, member(true), { requireOwnerMatch: true }, false],
  ["the starter, on a run that records only its starter", remote, starter, {}, true],
  ["another member, on that run", remote, member(false), {}, false],
] as const)(
  "work no connection owns: %s may stop it: %s",
  (_who, run, requester, options, allowed) => {
    expect(canRequesterAbortChatRun(run, requester, options)).toBe(allowed);
  },
);
