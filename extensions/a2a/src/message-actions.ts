import type {
  ChannelMessageActionAdapter,
  ChannelMessageActionDiscoveryContext,
} from "openclaw/plugin-sdk/channel-contract";
import { DEFAULT_ACCOUNT_ID, resolveA2aChannelAccount } from "./accounts.js";
import { prepareTaskSend } from "./task-receipts.js";

export function describeMessageTool({ cfg, accountId }: ChannelMessageActionDiscoveryContext) {
  const account = resolveA2aChannelAccount({ cfg, accountId });
  return {
    actions:
      account.accountId === DEFAULT_ACCOUNT_ID &&
      account.enabled &&
      Object.values(account.config.peers ?? {}).some((peer) => peer.url)
        ? (["send", "read"] as const)
        : [],
  };
}

export const a2aMessageActions: ChannelMessageActionAdapter = {
  describeMessageTool,
  providerOwnedReadGates: ["read"],
  readAuthorityActions: ["read"],
  writeAuthorityActions: ["send"],
  supportsAction: ({ action }) => action === "read",
  prepareSendPayload: ({ ctx, payload }) => {
    const readable =
      !ctx.dryRun &&
      Boolean(payload.text || payload.presentation) &&
      !payload.mediaUrl &&
      !payload.mediaUrls?.length;
    const sendId = readable ? prepareTaskSend(ctx) : undefined;
    if (sendId) {
      return { ...payload, channelData: { ...payload.channelData, a2a: { sendId } } };
    }
    return payload.presentation ? payload : undefined;
  },
  handleAction: async (ctx) => {
    if (ctx.action !== "read") {
      throw new Error(`Unsupported A2A action: ${ctx.action}`);
    }
    const { handleA2aTaskAction } = await import("./task-actions.js");
    return await handleA2aTaskAction(ctx);
  },
};
