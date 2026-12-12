import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import {
  createReplyCronAuthorityFactory,
  resolveReplyPersonalCronProfileId,
} from "../../auto-reply/reply/get-reply-run.cron-requester.js";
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
    gated: {
      scopes: ["operator.read", "operator.write"],
      agents: "*",
      sessions: { others: "view" },
      accessPolicyPlugin: "access-policy-not-loaded",
    },
  },
};

it.each(["empty", "nomodel"])(
  "refuses a linked sender whose %s role denies every turn instead of running it as unlinked",
  (deniedRole) =>
    withAdminIngress(async ({ admins, activatePolicy, context, ingress, buildContext }) => {
      await activatePolicy({ roles: testRoles });
      const denied = expectDefined(admins[0], "denied member");
      const member = expectDefined(admins[1], "member");
      setUserProfileRole(denied.profile.id, deniedRole);
      setUserProfileRole(member.profile.id, "member");

      const deniedTurn = await context(denied.identity.senderId);
      expect(getRequesterProfile(deniedTurn)?.id).toBe(denied.profile.id);
      expect(readChannelOperatorRefusal(deniedTurn)).toEqual({
        text: operatorRefusalText("role-denies"),
      });
      expect(
        prepareInternalGetReplyOptions(undefined, deniedTurn)?.operatorAuthority,
      ).toBeUndefined();
      // Ambient room traffic from the same sender never runs and gets no refusal text.
      const ambient = ingressMessage(
        "discord",
        "agent:main:discord:channel:maintainers",
        denied.identity.senderId,
        {
          accountId: "team",
          messageId: "ambient",
          message: { rawBody: "talking to the room", inboundEventKind: "room_event" },
        },
      );
      const ambientIngress = await ingress.resolveStable(
        ingressInput(ambient, {
          identity: { authentication: "verified" },
          subject: { stableId: denied.identity.senderId },
          contextBinding: {
            agentId: "main",
            sessionKey: ambient.route.routeSessionKey,
            messageId: "ambient",
            inboundEventKind: "room_event",
          },
        }),
      );
      const ambientTurn = buildContext({ ...ambient, channelIngress: ambientIngress });
      expect(getRequesterProfile(ambientTurn)?.id).toBe(denied.profile.id);
      expect(readChannelOperatorRefusal(ambientTurn)).toEqual({});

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

it("refuses a linked sender with retry text while their role's access policy is not loaded", () =>
  withAdminIngress(async ({ admins, activatePolicy, context }) => {
    await activatePolicy({ roles: testRoles });
    const sender = expectDefined(admins[0], "gated member");
    setUserProfileRole(sender.profile.id, "gated");

    const turn = await context(sender.identity.senderId);
    expect(getRequesterProfile(turn)?.id).toBe(sender.profile.id);
    expect(readChannelOperatorRefusal(turn)).toEqual({
      text: operatorRefusalText("access-check-unavailable"),
    });
    expect(prepareInternalGetReplyOptions(undefined, turn)?.operatorAuthority).toBeUndefined();
  }));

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

    expect(readChannelOperatorRefusal(turn)).toEqual({ text: operatorRefusalText("access-ended") });
    expect(prepareInternalGetReplyOptions(undefined, turn)?.operatorAuthority).toBeUndefined();
  }));

it.each(["discord", "slack"] as const)(
  "uses the linked human, not the shared %s channel, for personal edits",
  async (channel) => {
    await withAdminIngress(
      async ({ admins, ingress, buildContext }) => {
        const key = `agent:main:${channel}:channel:garden`;
        for (const person of admins) {
          setUserProfileRole(person.profile.id, "member");
          const sender = person.identity.senderId;
          const message = ingressMessage(channel, key, sender, {
            accountId: "team",
            conversation: { kind: "group", id: "garden" },
          });
          const channelIngress = await ingress.resolveStable(
            ingressInput(message, {
              identity: { authentication: "verified" },
              groupPolicy: "open",
            }),
          );
          const ctx = buildContext({ ...message, channelIngress });
          const authority = expectDefined(
            prepareInternalGetReplyOptions(undefined, ctx)?.operatorAuthority,
            "linked human",
          );
          expect(authority.grant.automations).toBe("self");
          const id = resolveReplyPersonalCronProfileId(ctx, authority);
          expect(id).toBe(person.profile.id);
          const factory = createReplyCronAuthorityFactory(ctx, {
            channel,
            accountId: "team",
            senderId: sender,
            personalProfileId: id,
          });
          const capability = factory?.("native-owner-edit");
          expect(capability).toMatchObject({
            personalProfileId: person.profile.id,
            personalEditsOnly: true,
          });
          expect(capability?.callerScopedCreation).toBeUndefined();
          expect(capability?.managementEntitlement).toBeUndefined();
          // No host binding: copying a sender’s ID, name or message is not ownership.
          expect(
            resolveReplyPersonalCronProfileId({ SenderId: sender, Provider: channel }, authority),
          ).toBeUndefined();
        }
      },
      "role",
      channel,
    );
  },
);
