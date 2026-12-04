import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { prepareInternalGetReplyOptions } from "../../auto-reply/reply/get-reply.types.js";
import {
  getRequesterProfile,
  readChannelOperatorRefusal,
} from "../../auto-reply/requester-profile.js";
import { admitOperatorSessionModel } from "../../gateway/operator-admission.js";
import { OperatorRefusalError, operatorRefusalText } from "../../gateway/operator-refusal.js";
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
    wrongmodel: {
      scopes: ["operator.read", "operator.write"],
      agents: "*",
      sessions: { others: "view" },
      modelPolicy: { allow: ["stub/unlisted-model"] },
    },
    guest: {
      scopes: ["operator.read", "operator.write"],
      agents: "*",
      sessions: { others: "view" },
      modelPolicy: { allow: ["stub/guest-model"] },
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

it("refuses at turn admission a linked sender whose role leaves the agent no model", () =>
  withAdminIngress(async ({ admins, activatePolicy, cfg, context }) => {
    cfg.agents = {
      defaults: {
        model: { primary: "stub/restricted-model" },
        modelPolicy: { allow: ["stub/restricted-model", "stub/guest-model"] },
      },
    };
    await activatePolicy({ roles: testRoles });
    const wrong = expectDefined(admins[0], "wrong-model member");
    const guest = expectDefined(admins[1], "guest member");
    setUserProfileRole(wrong.profile.id, "wrongmodel");
    setUserProfileRole(guest.profile.id, "guest");

    const wrongAuthority = prepareInternalGetReplyOptions(
      undefined,
      await context(wrong.identity.senderId),
    )?.operatorAuthority;
    expect(() => admitOperatorSessionModel(wrongAuthority, { cfg, agentId: "main" })).toThrow(
      new OperatorRefusalError("role-denies"),
    );
    // A model the session already holds and the role allows is left to model selection,
    // including an automatic pin stored with a redundant provider prefix.
    for (const modelOverride of ["unlisted-model", "stub/unlisted-model"]) {
      const entry = {
        sessionId: "retained",
        updatedAt: 0,
        providerOverride: "stub",
        modelOverride,
        modelOverrideSource: "auto" as const,
      };
      expect(() =>
        admitOperatorSessionModel(wrongAuthority, { cfg, agentId: "main", entry }),
      ).not.toThrow();
    }
    // A role model the agent allows is used instead of the configured default.
    const guestAuthority = prepareInternalGetReplyOptions(
      undefined,
      await context(guest.identity.senderId),
    )?.operatorAuthority;
    expect(() => admitOperatorSessionModel(guestAuthority, { cfg, agentId: "main" })).not.toThrow();
    // With no model configured or retained there is nothing to admit; commands still run.
    const unconfigured = {
      ...cfg,
      agents: { defaults: { modelPolicy: { allow: ["stub/restricted-model"] } } },
    };
    expect(() =>
      admitOperatorSessionModel(wrongAuthority, { cfg: unconfigured, agentId: "main" }),
    ).not.toThrow();
  }));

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
