import type { ChannelMessagingAdapter } from "openclaw/plugin-sdk/core";
import { resolveSlackAccount } from "./accounts.js";
import { getSlackInstallationTeamId } from "./installation-identity-state.js";
import { formatSlackTarget, parseSlackTarget } from "./target-parsing.js";

export function resolveSlackDirectTarget(params: {
  senderId: string;
  teamId?: string;
}): ReturnType<NonNullable<ChannelMessagingAdapter["resolveDirectTarget"]>> {
  const target = parseSlackTarget(params.senderId, { defaultKind: "user" });
  if (target?.kind !== "user") {
    return undefined;
  }
  return {
    kind: "direct",
    to: formatSlackTarget({
      kind: "user",
      id: target.id,
      teamId: target.teamId ?? params.teamId,
      explicitKind: true,
    }),
  };
}

export const resolveSlackAccountDirectTarget: NonNullable<
  ChannelMessagingAdapter["resolveDirectTarget"]
> = ({ cfg, accountId, senderId }) => {
  try {
    return resolveSlackDirectTarget({
      senderId,
      teamId: getSlackInstallationTeamId(resolveSlackAccount({ cfg, accountId }).accountId),
    });
  } catch {
    return undefined;
  }
};
