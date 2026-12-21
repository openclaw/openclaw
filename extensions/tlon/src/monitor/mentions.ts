import { resolveChannelImplicitMentions } from "openclaw/plugin-sdk/channel-ingress-runtime";
import {
  implicitMentionKindWhen,
  resolveBotThreadMentionPolicy,
  resolveInboundMentionDecision,
} from "openclaw/plugin-sdk/channel-mention-gating";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import type { TlonSettingsStore } from "../settings.js";
import { normalizeShip } from "../targets.js";
import type { TlonResolvedAccount } from "../types.js";
import { resolveChannelAuthorization } from "./authorization.js";
import { fetchThreadRootAuthor } from "./history.js";
import { extractMessageText, isBotMentioned } from "./utils.js";

export async function prepareTlonGroupAdmission(params: {
  cfg: OpenClawConfig;
  account: Pick<TlonResolvedAccount, "accountId" | "requireMentionInBotThreads">;
  api: { scry: (path: string) => Promise<unknown> };
  channelNest: string;
  senderShip: string;
  isOwner: (ship: string) => boolean;
  botShipName: string;
  botNickname: string | null;
  messageContent: unknown;
  parentId?: string;
  hasParticipatedInThread: (parentId: string) => boolean;
  getSettings: () => TlonSettingsStore;
  runtime: RuntimeEnv;
}) {
  const { cfg, account, channelNest, botShipName, runtime, parentId } = params;
  const mentionText = extractMessageText(params.messageContent, true);
  const mentioned = isBotMentioned(mentionText, botShipName, params.botNickname ?? undefined);
  const configuredThreadMention =
    resolveChannelAuthorization(cfg, channelNest, params.getSettings())
      .requireMentionInBotThreads ?? account.requireMentionInBotThreads;
  const botParticipatedInThread = Boolean(parentId && params.hasParticipatedInThread(parentId));
  const threadRootAuthor =
    !mentioned && parentId && (configuredThreadMention !== undefined || botParticipatedInThread)
      ? await fetchThreadRootAuthor(params.api, channelNest, parentId, runtime)
      : null;
  const botAuthor = Boolean(
    threadRootAuthor && normalizeShip(threadRootAuthor.ship) === botShipName,
  );
  const resolveCurrentAdmission = () => {
    const authorization = resolveChannelAuthorization(cfg, channelNest, params.getSettings());
    const senderAllowed =
      params.isOwner(params.senderShip) ||
      authorization.mode === "open" ||
      authorization.allowedShips.some((ship) => normalizeShip(ship) === params.senderShip);
    const implicitMentions = resolveChannelImplicitMentions({
      cfg,
      channel: "tlon",
      accountId: account.accountId,
    });
    const requireMentionInBotThreads =
      authorization.requireMentionInBotThreads ?? account.requireMentionInBotThreads;
    // An unverified bot author cannot relax mention requirements in either
    // direction. Recheck the policy even when it changed during the lookup.
    const unverifiedBot = botAuthor && !threadRootAuthor?.verified;
    const threadPolicy = resolveBotThreadMentionPolicy({
      isBotOwnedThread: botAuthor && threadRootAuthor?.verified === true,
      requireMentionInBotThreads,
      requireMention: true,
      implicitMentionKinds: implicitMentionKindWhen(
        "bot_thread_participant",
        botParticipatedInThread && !(requireMentionInBotThreads && unverifiedBot),
      ),
    });
    const decision = resolveInboundMentionDecision({
      facts: {
        canDetectMention: true,
        wasMentioned: mentioned,
        implicitMentionKinds: threadPolicy.implicitMentionKinds,
      },
      policy: {
        isGroup: true,
        requireMention: threadPolicy.requireMention,
        implicitMentions,
        allowTextCommands: false,
        hasControlCommand: false,
        commandAuthorized: false,
      },
    });
    return {
      ...authorization,
      senderAllowed,
      mentionDecision: decision,
    };
  };
  const admission = resolveCurrentAdmission();
  const { mentionDecision } = admission;
  if (mentionDecision.implicitMention && !mentioned && !mentionDecision.shouldSkip) {
    runtime.log?.(`[tlon] Responding to thread we participated in (no mention): ${parentId}`);
  }
  return {
    ...admission,
    isAdmissionAllowed: () => {
      const current = resolveCurrentAdmission();
      return current.senderAllowed && !current.mentionDecision.shouldSkip;
    },
  };
}
