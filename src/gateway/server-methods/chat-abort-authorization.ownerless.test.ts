import { expect, it } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  bindChatAbortManagedSession,
  canRequesterAbortChatRun,
  type ChatAbortRequester,
} from "./chat-abort-authorization.js";

const target = { agentId: "main", sessionKey: "agent:main:shared", sessionId: "current" };
const session = {
  ok: true as const,
  value: {
    cfg: {} as OpenClawConfig,
    storePath: "/store",
    canonicalKey: target.sessionKey,
    agentId: target.agentId,
    entry: { sessionId: target.sessionId } as SessionEntry,
  },
};
const member = (manages: boolean): ChatAbortRequester =>
  bindChatAbortManagedSession(
    {
      isAdmin: false,
      connId: "member-tab",
      deviceId: "member-device",
      managesSession: () => manages,
    },
    session,
  );

it("lets only an administrator, the session's creator or the starter stop work no connection owns", () => {
  const ownerless = { ...target };
  expect(canRequesterAbortChatRun(ownerless, { isAdmin: true })).toBe(true);
  expect(canRequesterAbortChatRun(ownerless, member(true))).toBe(true);
  expect(canRequesterAbortChatRun(ownerless, member(false))).toBe(false);
  // The managed session is the loaded incarnation; another one or an exact-owner check stays closed.
  expect(canRequesterAbortChatRun({ ...ownerless, sessionId: "old" }, member(true))).toBe(false);
  expect(canRequesterAbortChatRun(ownerless, member(true), { requireOwnerMatch: true })).toBe(
    false,
  );
  // Input still preparing has no incarnation yet: its session's creator may stop it, a member not.
  expect(canRequesterAbortChatRun({ ...ownerless, sessionId: "" }, member(true))).toBe(true);
  expect(canRequesterAbortChatRun({ ...ownerless, sessionId: "" }, member(false))).toBe(false);

  const starter = createTestOperatorAuthority({
    canonicalIdentity: null,
    profileId: "starter",
    scopes: [],
  });
  // A remote Control UI run records an empty requester and only its starter.
  const remote = { ...ownerless, requester: {}, initiatingPersonalOperator: starter };
  expect(
    canRequesterAbortChatRun(remote, {
      isAdmin: false,
      personalAuthority: { profileId: "starter", target, assertCurrent() {} },
    }),
  ).toBe(true);
  expect(canRequesterAbortChatRun(remote, member(false))).toBe(false);
});

it("keeps a connection-owned run stoppable only by its owner, even for the session's creator", () => {
  const owned = { ...target, requester: { deviceId: "owner-device" } };
  expect(canRequesterAbortChatRun(owned, { isAdmin: false, deviceId: "owner-device" })).toBe(true);
  expect(canRequesterAbortChatRun(owned, member(true))).toBe(false);
});
