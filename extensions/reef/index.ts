import {
  defineBundledChannelEntry,
  type OpenClawPluginApi,
} from "openclaw/plugin-sdk/channel-entry-contract";
import { registerReefCliMetadata } from "./cli-metadata.js";

function registerReefFullRuntime(api: OpenClawPluginApi): void {
  api.registerGatewayMethod(
    "reef.friend.request",
    async (request) => {
      const { expectedOwnerId, peer, code } = request.params;
      if (
        typeof expectedOwnerId !== "string" ||
        typeof peer !== "string" ||
        (code !== undefined && typeof code !== "string")
      ) {
        request.respond(false, undefined, {
          code: "INVALID_REQUEST",
          message: "Invalid Reef friend request",
          details: { mutationAccepted: false },
        });
        return undefined;
      }
      const { runWithLocalStateMutationOwner } =
        await import("openclaw/plugin-sdk/gateway-runtime");
      const { getActiveReef } = await import("./src/runtime.js");
      return runWithLocalStateMutationOwner(expectedOwnerId, request, (assertCurrent) =>
        getActiveReef().friends.request(peer, code, assertCurrent),
      );
    },
    { scope: "operator.admin" },
  );
  const admin = { scope: "operator.admin" } as const;
  api.registerGatewayMethod(
    "reef.invite.create",
    async ({ params, signal }) => {
      const { getActiveReef } = await import("./src/runtime.js");
      const { createInvite } = await import("./src/invites.js");
      return createInvite(getActiveReef().friends, params.peer, signal);
    },
    admin,
  );
  api.registerGatewayMethod(
    "reef.invite.accept",
    async ({ params, signal }) => {
      const { getActiveReef } = await import("./src/runtime.js");
      const { acceptInvite } = await import("./src/invites.js");
      return acceptInvite(getActiveReef().friends, params.link, signal);
    },
    admin,
  );
  api.registerGatewayMethod(
    "reef.friend.decline",
    async ({ params, signal }) => {
      const { getActiveReef } = await import("./src/runtime.js");
      const { friends } = getActiveReef();
      const approval = typeof params.approval === "string" ? params.approval : "";
      const request = friends.trust.parsePairingApproval(approval);
      if (!request) {
        throw new Error("Invalid Reef friend request");
      }
      await friends.remove(request.peer, () => signal?.throwIfAborted(), approval);
      return { declined: true };
    },
    admin,
  );
  api.registerGatewayMethod(
    "reef.friends.list",
    async ({ context }) => {
      const { getActiveReef } = await import("./src/runtime.js");
      const { friends } = getActiveReef();
      const cfg = context.getRuntimeConfig();
      const peers = await friends.list();
      return peers
        .filter(
          (friend) =>
            friend.canChat ||
            (friend.status === "pending" && friend.initiated_by === friends.transport.handle),
        )
        .map(({ peer, canChat }) => {
          if (!canChat) {
            return { peer };
          }
          const route = api.runtime.channel.routing.resolveAgentRoute({
            cfg,
            channel: "reef",
            accountId: "default",
            peer: { kind: "direct", id: peer },
          });
          return {
            peer,
            chat: {
              key: route.sessionKey,
              agentId: route.agentId,
              shared: route.sessionKey === route.mainSessionKey,
            },
          };
        });
    },
    admin,
  );
  api.registerGatewayMethod(
    "reef.reviews.list",
    async () => {
      const { getActiveReef } = await import("./src/runtime.js");
      const pending = await getActiveReef().reviews.list();
      return pending.map(({ approvalDigest, direction, from, to, verdict }) => ({
        id: approvalDigest,
        direction,
        peer: (direction === "inbound" ? from : to).split("#")[0],
        reason: verdict.reason,
      }));
    },
    admin,
  );
  api.registerGatewayMethod(
    "reef.reviews.get",
    async ({ params, signal }) => {
      const { getActiveReef } = await import("./src/runtime.js");
      const { id } = params;
      if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) {
        throw new Error("Invalid Reef review");
      }
      const { reviews, flow } = getActiveReef();
      const receipt = await reviews.observeDecision(id);
      if (typeof receipt.value === "object") {
        return { status: receipt.value.approved ? "approved" : "denied" };
      }
      if (receipt.value === "pending" && params.preview === true) {
        const text = await flow.reviewMessage(id);
        signal?.throwIfAborted();
        receipt.assertCurrent();
        return { status: "pending", text };
      }
      return { status: receipt.value };
    },
    admin,
  );
  api.registerGatewayMethod(
    "reef.reviews.decide",
    async ({ params, signal }) => {
      const { getActiveReef } = await import("./src/runtime.js");
      const { id, approved } = params;
      if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id) || typeof approved !== "boolean") {
        throw new Error("Invalid Reef review");
      }
      const { ReefReviewSendError } = await import("./src/flow.js");
      const { reviews, flow } = getActiveReef();
      try {
        const decision = await flow.decideReview(
          id,
          approved,
          () => signal?.throwIfAborted(),
          true,
        );
        return { decided: Boolean(decision) };
      } catch (error) {
        if (!(error instanceof ReefReviewSendError)) {
          throw error;
        }
        const receipt = await reviews.observeDecision(id);
        return { decided: receipt.value !== "pending", error: error.message };
      }
    },
    admin,
  );
  api.registerCommand({
    name: "reef",
    description: "Manage Reef friends and owner review approvals",
    acceptsArgs: true,
    requireAuth: true,
    exposeSenderIsOwner: true,
    handler: async (params) => {
      const { handleReefCommand } = await import("./src/commands.js");
      return await handleReefCommand(params);
    },
  });
}

export default defineBundledChannelEntry({
  id: "reef",
  name: "Reef",
  description: "Guarded end-to-end encrypted claw channel",
  importMetaUrl: import.meta.url,
  plugin: { specifier: "./channel-plugin-api.js", exportName: "reefPlugin" },
  runtime: { specifier: "./runtime-api.js", exportName: "setReefRuntime" },
  registerCliMetadata: registerReefCliMetadata,
  registerFull: registerReefFullRuntime,
});
