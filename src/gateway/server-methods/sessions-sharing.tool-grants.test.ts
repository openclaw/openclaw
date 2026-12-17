import { Value } from "typebox/value";
import { expect, it, vi } from "vitest";
import { SessionMembersListEvidenceResultSchema } from "../../../packages/gateway-protocol/src/index.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import { loadSessionEntry, patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { resolveSessionMutationAuthorizationAsync } from "../session-sharing-authorization-async.js";
import { createSharingState, seedSharingSession } from "./sessions-sharing-state.test-support.js";
import {
  callSessionSharingHandler,
  identifiedClient,
  sessionSharingTestContext,
} from "./sessions-sharing.test-support.js";

const cfg: OpenClawConfig = {
  gateway: {
    roles: {
      default: "ordinary",
      definitions: {
        ordinary: {
          scopes: ["operator.read", "operator.write"],
          agents: "*",
          sessions: { others: "write" },
        },
        guest: {
          scopes: ["operator.read", "operator.write"],
          agents: "*",
          sessions: { others: "invited", maxInvitedAccess: "send" },
        },
      },
    },
  },
};

function people() {
  const owner = ensureProfileForEmail("grants-owner@example.test");
  const guest = ensureProfileForEmail("grants-guest@example.test");
  setUserProfileRole(guest.id, "guest");
  setRuntimeConfigSnapshot(cfg);
  const context = sessionSharingTestContext(vi.fn(), cfg);
  const ownerClient = identifiedClient(owner.id);
  const guestClient = identifiedClient(guest.id);
  guestClient.internal = { ...guestClient.internal, authenticatedOperator: true };
  return { owner, guest, context, ownerClient, guestClient };
}

it("changes and removes members of an incognito session without touching grants", () =>
  createSharingState(() => setRuntimeConfigSnapshot({}))(async () => {
    const { owner, guest, context, ownerClient } = people();
    const sessionKey = "agent:main:dashboard:incognito-grants";
    await seedSharingSession(sessionKey, "incognito-grants", {
      incognito: true,
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: owner.id },
    });
    const call = (
      method: Parameters<typeof callSessionSharingHandler>[0],
      params: Record<string, unknown>,
    ) => callSessionSharingHandler(method, { sessionKey, ...params }, context, ownerClient);
    expect(
      (await call("session.members.add", { identityId: guest.id, access: "send" }))[0]?.slice(0, 2),
    ).toEqual([true, expect.objectContaining({ ok: true })]);
    expect(
      (await call("session.members.setAccess", { identityId: guest.id, access: "read" }))[0]?.slice(
        0,
        2,
      ),
    ).toEqual([true, expect.objectContaining({ ok: true })]);
    expect(
      (await call("session.members.remove", { identityId: guest.id }))[0]?.slice(0, 2),
    ).toEqual([true, expect.objectContaining({ ok: true })]);
    expect(
      loadSessionEntry({ agentId: "main", sessionKey })?.participantToolGrants,
    ).toBeUndefined();
  }));

it("reads, admits, lists and writes a session saved before participant tool grants", () =>
  createSharingState(() => setRuntimeConfigSnapshot({}))(async () => {
    const { owner, guest, context, ownerClient, guestClient } = people();
    const sessionKey = "agent:main:pre-grants";
    await seedSharingSession(sessionKey, "pre-grants", {
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: owner.id },
    });
    const saved = loadSessionEntry({ agentId: "main", sessionKey });
    expect(saved).toMatchObject({ sessionId: "pre-grants" });
    expect(Object.hasOwn(saved!, "participantToolGrants")).toBe(false);
    const call = (
      method: Parameters<typeof callSessionSharingHandler>[0],
      params: Record<string, unknown> = {},
    ) => callSessionSharingHandler(method, { sessionKey, ...params }, context, ownerClient);
    expect(
      (await call("session.members.add", { identityId: guest.id, access: "send" }))[0]?.[0],
    ).toBe(true);
    const listed = Value.Decode(
      SessionMembersListEvidenceResultSchema,
      (await call("session.members.listEvidence"))[0]?.[1],
    );
    expect(listed.toolGrants).toEqual([]);
    expect(listed.members).toMatchObject([{ identityId: guest.id, access: "send" }]);
    const admitted = await resolveSessionMutationAuthorizationAsync({
      method: "chat.send",
      requestParams: { sessionKey },
      client: guestClient,
      context,
    });
    admitted.authorization?.release?.();
    expect(admitted.error).toBeNull();
    await patchSessionEntryCore({ agentId: "main", sessionKey }, () => ({ label: "Renamed" }));
    expect(loadSessionEntry({ agentId: "main", sessionKey })).toMatchObject({
      sessionId: "pre-grants",
      label: "Renamed",
    });
    expect(
      (await call("session.members.setAccess", { identityId: guest.id, access: "read" }))[0]?.[0],
    ).toBe(true);
  }));
