import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { prepareInternalGetReplyOptions } from "../../auto-reply/reply/get-reply.types.js";
import {
  getRequesterProfile,
  readChannelOperatorRefusal,
} from "../../auto-reply/requester-profile.js";
import { operatorRefusalText } from "../../gateway/operator-refusal.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ingressInput, ingressMessage } from "./host-ingress.test-support.js";
import {
  createCommandOwnerTestRoles,
  withAdminIngress,
} from "./operator-authority.test-support.js";

const roles = expectDefined(createCommandOwnerTestRoles(), "roles");
const testRoles: typeof roles = {
  ...roles,
  definitions: {
    ...roles.definitions,
    empty: { scopes: [], agents: "*", sessions: { others: "none" } },
    nomodel: {
      scopes: ["operator.read", "operator.write"],
      agents: "*",
      sessions: { others: "view" },
      modelPolicy: { allow: [] },
    },
  },
};

it.each(["empty", "nomodel"])(
  "refuses a linked sender whose %s role denies every turn instead of running it as unlinked",
  (deniedRole) =>
    withAdminIngress(async ({ admins, activatePolicy, context }) => {
      await activatePolicy({ roles: testRoles });
      const denied = expectDefined(admins[0], "denied member");
      const member = expectDefined(admins[1], "member");
      setUserProfileRole(denied.profile.id, deniedRole);
      setUserProfileRole(member.profile.id, "member");

      const deniedTurn = await context(denied.identity.senderId);
      expect(getRequesterProfile(deniedTurn)?.id).toBe(denied.profile.id);
      expect(readChannelOperatorRefusal(deniedTurn)).toBe(operatorRefusalText("role-denies"));
      expect(
        prepareInternalGetReplyOptions(undefined, deniedTurn)?.operatorAuthority,
      ).toBeUndefined();

      const memberTurn = await context(member.identity.senderId);
      expect(readChannelOperatorRefusal(memberTurn)).toBeUndefined();
      expect(
        prepareInternalGetReplyOptions(undefined, memberTurn)?.operatorAuthority,
      ).toMatchObject({
        profileId: member.profile.id,
        scopes: ["operator.read", "operator.write"],
      });
    }),
);

it("refuses a linked sender whose access ended between ingress and the turn", () =>
  withAdminIngress(async ({ admins, activatePolicy, ingress, buildContext }) => {
    await activatePolicy({ roles: testRoles });
    const member = expectDefined(admins[0], "member");
    setUserProfileRole(member.profile.id, "member");
    const message = ingressMessage(
      "discord",
      "agent:main:discord:channel:maintainers",
      member.identity.senderId,
      { accountId: "team" },
    );
    const channelIngress = await ingress.resolveStable(
      ingressInput(message, {
        identity: { authentication: "verified" },
        subject: { stableId: member.identity.senderId },
      }),
    );
    setUserProfileRole(member.profile.id, "empty");

    const turn = buildContext({ ...message, channelIngress });

    expect(readChannelOperatorRefusal(turn)).toBe(operatorRefusalText("access-ended"));
    expect(prepareInternalGetReplyOptions(undefined, turn)?.operatorAuthority).toBeUndefined();
  }));
