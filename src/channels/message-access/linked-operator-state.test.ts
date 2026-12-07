import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { createAdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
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
import { captureGatewayOperatorContinuation } from "../../gateway/operator-run-recovery.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import {
  authorizeSessionSharingTarget,
  resolveSessionSharingRole,
} from "../../gateway/session-sharing-policy.js";
import {
  createSessionListEntryFilter,
  prepareProjectedSessionSharing,
} from "../../gateway/session-sharing-read.js";
import { unlinkUserChannelIdentity } from "../../state/user-channel-identities.js";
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
    private: {
      scopes: ["operator.read", "operator.write"],
      agents: "*",
      sessions: { others: "none" },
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

it("lets a linked member's run use its own direct chat and still hides everyone else's", () =>
  withAdminIngress(async ({ admins, activatePolicy, ingress, buildContext, cfg, gateway }) => {
    await activatePolicy({ roles: testRoles });
    const member = expectDefined(admins[0], "private member");
    const other = expectDefined(admins[1], "other person");
    setUserProfileRole(member.profile.id, "private");
    const sender = member.identity.senderId;
    const ownKey = `agent:main:discord:direct:${sender}`;
    const message = ingressMessage("discord", ownKey, sender, {
      accountId: "team",
      conversation: { kind: "direct", id: sender },
    });
    const channelIngress = await ingress.resolveStable(
      ingressInput(message, { identity: { authentication: "verified" } }),
    );
    const authority = expectDefined(
      prepareInternalGetReplyOptions(undefined, buildContext({ ...message, channelIngress }))
        ?.operatorAuthority,
      "linked member",
    );

    // In-process work from that run: its progress card, or a subagent completion waking it.
    const run: GatewayClient = {
      connect: {
        minProtocol: 1,
        maxProtocol: 1,
        client: { id: "gateway-client", version: "test", platform: "test", mode: "backend" },
        role: "operator",
        scopes: [...authority.scopes],
      },
      internal: {
        syntheticClient: true,
        operatorRoleActor: { kind: "operator", profileId: member.profile.id },
        operatorRunAuthority: authority,
      },
    };
    // A subagent completion re-enters the requester through the same source's continuation.
    const continuation = expectDefined(
      await captureGatewayOperatorContinuation({ client: run, context: gateway }),
      "completion continuation",
    );
    using _ = { [Symbol.dispose]: continuation.release };
    const completion: GatewayClient = {
      ...run,
      internal: { ...run.internal, operatorRunAuthority: continuation.authority },
    };
    const web: GatewayClient = { ...run, internal: { ...run.internal } };
    delete web.internal?.operatorRunAuthority;
    const reach = (
      requestClient: GatewayClient,
      canonicalKey: string,
      creator: string,
      delegated = false,
    ) => {
      const target = {
        agentId: "main",
        canonicalKey,
        entry: {
          sessionId: canonicalKey,
          updatedAt: 1,
          createdVia: "channel" as const,
          createdActor: {
            type: "human" as const,
            source: "channel" as const,
            id: creator,
            ...(delegated ? { delegatedBy: { type: "agent" as const, id: "main" } } : {}),
          },
        },
        storeKey: canonicalKey,
        storeKeys: [canonicalKey],
        storePath: "/tmp/sessions.json",
      };
      const params = { cfg, client: requestClient, target };
      return {
        role: resolveSessionSharingRole(params, { value: "none" }),
        hidden: authorizeSessionSharingTarget(params) !== null,
        listed: createSessionListEntryFilter({ cfg, client: requestClient })?.(
          canonicalKey,
          target.entry,
        ),
      };
    };
    const own = { role: "owner", hidden: false, listed: true };
    const foreign = { role: "viewer", hidden: true, listed: false };
    for (const [requestClient, key, creator, expected] of [
      [run, ownKey, sender, own],
      [completion, ownKey, sender, own],
      [run, `agent:main:discord:team:direct:${sender}`, sender, own],
      [run, `${ownKey}:thread:t1`, sender, own],
      [
        run,
        `agent:main:discord:direct:${other.identity.senderId}`,
        other.identity.senderId,
        foreign,
      ],
      [run, "agent:main:discord:channel:maintainers", sender, foreign],
      [run, "agent:main:main", sender, foreign],
      [run, `agent:main:slack:direct:${sender}`, sender, foreign],
      [run, `agent:main:discord:other:direct:${sender}`, sender, foreign],
      [run, `agent:main:direct:${sender}`, sender, foreign],
      [run, ownKey, other.identity.senderId, foreign],
      [run, `agent:main:discord:direct:${other.identity.senderId}`, sender, foreign],
      [web, ownKey, sender, foreign],
    ] as const) {
      expect(reach(requestClient, key, creator), key).toEqual(expected);
    }
    expect(reach(run, ownKey, sender, true), "delegated creator").toEqual(foreign);
    expect(authority.channelPrincipal).toEqual(member.identity);
    expect(continuation.authority.channelPrincipal).toEqual(member.identity);
    // Only the host issues run authority; a copied one is refused, not trusted.
    const forged: GatewayClient = {
      ...run,
      internal: { ...run.internal, operatorRunAuthority: { ...authority } },
    };
    expect(() => reach(forged, ownKey, sender)).toThrow("must be issued by the host");

    // Shared projections key their answers by the sender too, also when a client's run changes.
    const runWith = (channelPrincipal?: typeof authority.channelPrincipal): GatewayClient => ({
      ...run,
      internal: {
        ...run.internal,
        operatorRunAuthority: createAdmittedRunOperatorAuthority({
          ...authority,
          channelPrincipal,
        }),
      },
    });
    const cacheKey = (requestClient: GatewayClient) =>
      prepareProjectedSessionSharing({
        cfg,
        client: requestClient,
        isMember: () => false,
      }).getCacheKey();
    const reused = runWith(member.identity);
    const keys = [
      cacheKey(reused),
      cacheKey(runWith({ ...member.identity, channelId: "slack" })),
      cacheKey(runWith(undefined)),
    ];
    expect(new Set(keys).size).toBe(3);
    expectDefined(reused.internal, "run internals").operatorRunAuthority =
      runWith(undefined).internal?.operatorRunAuthority;
    expect(cacheKey(reused)).toBe(keys[2]);

    // An unverified sender or a group message never carries a sender.
    const assertedIngress = await ingress.resolveStable(
      ingressInput(message, {
        identity: { authentication: "verified" },
        subject: { stableId: sender, authentication: { stableId: "asserted" } },
      }),
    );
    expect(
      prepareInternalGetReplyOptions(
        undefined,
        buildContext({ ...message, channelIngress: assertedIngress }),
      )?.operatorAuthority?.channelPrincipal,
    ).toBeUndefined();
    const group = ingressMessage("discord", "agent:main:discord:channel:maintainers", sender, {
      accountId: "team",
      conversation: { kind: "group", id: "maintainers" },
    });
    const groupIngress = await ingress.resolveStable(
      ingressInput(group, { identity: { authentication: "verified" }, groupPolicy: "open" }),
    );
    const groupAuthority = expectDefined(
      prepareInternalGetReplyOptions(
        undefined,
        buildContext({ ...group, channelIngress: groupIngress }),
      )?.operatorAuthority,
      "linked member in a group",
    );
    expect(groupAuthority.channelPrincipal).toBeUndefined();

    // Unlinked before a completion: a re-checked link refuses it, and a source that can't be
    // re-checked keeps no sender.
    const unchecked = runWith(member.identity);
    expectDefined(unchecked.internal, "run internals").operatorRunAuthority =
      createAdmittedRunOperatorAuthority({
        ...authority,
        channelRecoverySource: undefined,
      });
    unlinkUserChannelIdentity(member.profile.id, member.identity);
    await expect(
      captureGatewayOperatorContinuation({ client: run, context: gateway }),
    ).rejects.toMatchObject({ refusal: "access-ended" });
    const fallback = await captureGatewayOperatorContinuation({
      client: unchecked,
      context: gateway,
    });
    try {
      expect(fallback?.authority.channelPrincipal).toBeUndefined();
    } finally {
      fallback?.release();
    }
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
