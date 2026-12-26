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
