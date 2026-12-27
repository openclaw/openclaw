import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { getCommandOwnerAuthority } from "../auto-reply/command-owner-authority.js";
import { getRequesterProfile } from "../auto-reply/requester-profile.js";
import { buildChannelInboundEventContext } from "../channels/inbound-event/context.js";
import { createHostChannelInboundEventContextBuilder } from "../channels/inbound-event/host-context-builder.js";
import { createHostChannelIngressRuntime } from "../channels/message-access/runtime.js";
import { getRuntimeConfig } from "../config/config.js";
import { loadUnfinishedDeliveries } from "../infra/outbound/delivery-queue-storage.js";
import {
  getRpcSourceIdentity,
  isRpcSourceQueued,
  listRpcSourceEntries,
} from "../sessions/session-controller.rpc-sources.js";
import {
  createScenario,
  dispatchProofHuman,
  expectProofIdle,
  gateway,
  gatewayContext,
  humanReplies,
  patchProofConfig,
  proofDeliveries,
  providerErrors,
  registerProofModelScript,
  requesterCase,
  waitForProofGate,
  waitForProofRun,
} from "./gateway.sessions-send-provenance.test-support.js";
import { holdProofSend } from "./gateway.sessions-send-provenance.transport.test-support.js";
import type { GatewaySessionRow } from "./session-utils.types.js";
import { connectGatewayClient, disconnectGatewayClient } from "./test-helpers.e2e.js";

export async function verifyLinkedPrincipalDelivery(signal: AbortSignal) {
  const originalRoles = getRuntimeConfig().gateway?.roles;
  const scopes = ["operator.read", "operator.write"];
  const definitions = {
    admin: { scopes: ["operator.admin"], agents: "*", sessions: { others: "write" } },
    member: { scopes, agents: "*", sessions: { others: "view" } },
  };
  const { profileId } = await gateway.client.request<{ profileId: string }>("users.create", {
    displayName: "Alex",
  });
  expect(profileId).not.toBe(GATEWAY_OWNER_PROFILE_ID);
  const identity = { channelId: "telegram", accountId: "default", senderId: "linked-human" };
  const { channelId, accountId, senderId } = identity;
  let live = true;
  const owner = {
    channelId,
    isLive: () => live,
    resolveGatewayContext: gatewayContext.resolveGatewayContext,
  };
  const ingress = createHostChannelIngressRuntime(owner);
  const buildContext = createHostChannelInboundEventContextBuilder(
    buildChannelInboundEventContext,
    owner,
  );
  const inbound = async (sourceKey: string, sourceRecipient: string, rawBody: string) => {
    const messageId = randomUUID();
    const channelIngress = await ingress.resolveStable({
      channelId,
      accountId,
      identity: { authentication: "verified" },
      subject: { stableId: senderId },
      conversation: { kind: "direct", id: sourceRecipient },
      contextBinding: {
        agentId: "main",
        sessionKey: sourceKey,
        messageId,
        inboundEventKind: "user_request",
      },
      dmPolicy: "open",
      groupPolicy: "disabled",
      allowFrom: ["*"],
      useDefaultPairingStore: false,
    });
    return buildContext({
      channel: channelId,
      accountId,
      messageId,
      from: `telegram:${senderId}`,
      sender: { id: senderId },
      conversation: { kind: "direct", id: sourceRecipient },
      route: { agentId: "main", routeSessionKey: sourceKey },
      reply: { to: sourceRecipient },
      message: { rawBody },
      channelIngress,
    });
  };
  await runQaGatewayFixture(
    async () => {
      await gateway.client.request("users.linkChannelIdentity", { profileId, identity });
      const key = "agent:main:telegram:direct:person-onboarding";
      const marker = "PROVENANCE_SOURCE_PERSON_ONBOARDING";
      registerProofModelScript(marker, () => ({ text: "Welcome" }));
      await dispatchProofHuman(await inbound(key, senderId, marker), senderId, "followup", signal);
      expect(humanReplies).toContainEqual({ sender: senderId, text: "Welcome" });
      const { session } = await gateway.client.request<{ session: GatewaySessionRow }>(
        "sessions.describe",
        { key },
      );
      expect(session.key).toBe(key);
      expect(
        session.participants?.filter((participant) => participant.identity.type === "profile"),
      ).toMatchObject([{ identity: { type: "profile", id: profileId } }]);
      expect(await gateway.client.request("users.self", {})).toMatchObject({
        profile: { id: GATEWAY_OWNER_PROFILE_ID },
      });
      await patchProofConfig({ gateway: { roles: { default: "member", definitions } } });
      await disconnectGatewayClient(gateway.client);
      gateway.client = await connectGatewayClient({
        url: `ws://127.0.0.1:${gateway.port}`,
        token: process.env.OPENCLAW_GATEWAY_TOKEN,
        scopes: ["operator.admin", ...scopes],
        signal,
      });
      await gateway.client.request("users.setRole", { profileId, role: "admin" });
      const id = "linked-current";
      const sourceKey = `agent:main:telegram:direct:provenance-source-${id}`;
      const scenario = createScenario(
        requesterCase(id, "linked principal during final send preparation", {
          sender: senderId,
          denied: false,
          targetKey: `agent:deployment:telegram:direct:provenance-target-${id}`,
        }),
        sourceKey,
      );
      const { recipient, sourceRecipient, targetKey } = scenario;
      using hold = holdProofSend(recipient);
      const ctx = await inbound(sourceKey, sourceRecipient, scenario.sourcePrompt);
      expect(getRequesterProfile(ctx)?.id).toBe(profileId);
      const authority = getCommandOwnerAuthority(ctx);
      expect(authority?.operatorAuthority?.profileId).toBe(profileId);
      expect(authority?.isCurrent()).toBe(true);
      await gateway.client.request("sessions.create", { agentId: "deployment", key: targetKey });
      const firstReply = humanReplies.length;
      let completion: ReturnType<typeof waitForProofRun> | undefined;
      try {
        await dispatchProofHuman(ctx, senderId, "followup", signal);
        scenario.sourceCompleted = true;
        expect(
          humanReplies.slice(firstReply),
          JSON.stringify({ providerErrors, requests: scenario.sourceRequests.length }),
        ).toContainEqual({
          sender: senderId,
          text: `SOURCE_COMPLETE_${id}`,
        });
        expect(scenario.accepted).toMatchObject({
          status: "accepted",
          runId: expect.any(String),
        });
        completion = waitForProofRun(scenario.accepted?.runId, signal);
        scenario.releaseTarget.resolve();
        await waitForProofGate(
          hold.entered.promise,
          completion,
          signal,
          `${id}: delegate settled before send preparation`,
        );
        expect(scenario.targetRequests[0]?.tools).toContain("message");
        expect(proofDeliveries(recipient)).toEqual([]);
        hold.release.resolve();
        const terminal = await withinTest(completion, signal);
        expect(terminal, JSON.stringify(terminal)).toMatchObject({ status: "ok" });
        await expectProofIdle();
        expect(
          listRpcSourceEntries().some(
            ([, source]) =>
              getRpcSourceIdentity(source).sessionKey === targetKey && isRpcSourceQueued(source),
          ),
        ).toBe(false);
        expect(
          (await loadUnfinishedDeliveries()).filter((entry) => entry.to === recipient),
        ).toEqual([]);
        expect(proofDeliveries(recipient), id).toEqual([
          { to: recipient, text: scenario.marker, accountId: "default" },
        ]);
        expect(scenario.effectAfterSourceCompletion).toEqual([true]);
      } finally {
        scenario.releaseTarget.resolve();
        hold.release.resolve();
        await completion?.catch(() => undefined);
      }
    },
    async () => {
      live = false;
      await gateway.client.request("users.unlinkChannelIdentity", { profileId, identity });
    },
    () =>
      patchProofConfig({ gateway: { roles: originalRoles ?? null } }, [
        "gateway.roles",
        "gateway.roles.definitions.admin.scopes",
        "gateway.roles.definitions.member.scopes",
      ]),
  );
}
