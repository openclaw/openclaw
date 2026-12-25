import { resolveSessionPublicShare } from "../config/sessions/session-public-share.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { isInternalMessageChannel } from "../utils/message-channel.js";

export function sourceReadersMayReadTarget(params: {
  config: OpenClawConfig;
  source: InternalSessionEntry | undefined;
  sourceChannel: string | undefined;
  sourceRunId: string | undefined;
  target: InternalSessionEntry;
}): boolean {
  const { config, source, sourceChannel, sourceRunId, target } = params;
  const everyOperatorMayReadTarget =
    target.visibility !== "draft" &&
    Object.values(config.gateway?.roles?.definitions ?? {}).every(
      ({ sessions }) => sessions.others !== "none" && sessions.others !== "invited",
    );
  const sourceRun = sourceRunId === undefined ? undefined : getAgentRunContext(sourceRunId);
  const sourceAnswersAnotherChat =
    source?.completionOwnerSessionKey !== undefined ||
    (sourceRun?.replyOwnedByPeerSession === true && !sourceRun.webChatMayJoinPeerRun);
  const onlyOperatorsReadSource =
    source !== undefined &&
    isInternalMessageChannel(sourceChannel) &&
    !sourceAnswersAnotherChat &&
    resolveSessionPublicShare(source) === undefined;
  return everyOperatorMayReadTarget && onlyOperatorsReadSource;
}
