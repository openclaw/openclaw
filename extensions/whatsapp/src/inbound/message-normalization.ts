import { normalizeMessageContent, proto, type WAMessage } from "baileys";
import { createChannelPairingChallengeIssuer } from "openclaw/plugin-sdk/channel-pairing";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { upsertChannelPairingRequest } from "openclaw/plugin-sdk/conversation-runtime";
import { createDedupeCache } from "openclaw/plugin-sdk/dedupe-runtime";
import { warnMissingProviderGroupPolicyFallbackOnce } from "openclaw/plugin-sdk/runtime-group-policy";
import { logWhatsAppVerbose, whatsappInboundLog } from "../auto-reply/loggers.js";
import { identitiesOverlap, resolveComparableIdentity } from "../identity.js";
import { resolveWhatsAppInboundPolicy, resolveWhatsAppIngressAccess } from "../inbound-policy.js";
import { buildWhatsAppInboundAdmission } from "./admission.js";
import { isRecentOutboundMessage } from "./dedupe.js";
import { hasInboundUserContent } from "./extract.js";
import type { WhatsAppGroupMetadataCacheOwner } from "./group-metadata-cache.js";
import { isJidGroup } from "./runtime-api.js";
import type { WhatsAppAttachedSocketSession } from "./socket-session.js";

const PAIRING_REPLY_HISTORY_GRACE_MS = 30_000;

export type WhatsAppNormalizedInboundMessage = NonNullable<
  Awaited<ReturnType<ReturnType<typeof createWhatsAppInboundMessageNormalizer>["normalize"]>>
>;

export function createWhatsAppInboundMessageNormalizer(options: {
  cfg: OpenClawConfig;
  loadConfig?: () => OpenClawConfig;
  accountId: string;
  verbose: boolean;
  socketSession: WhatsAppAttachedSocketSession;
  groupMetadata: WhatsAppGroupMetadataCacheOwner;
  parseTimestampSeconds: (value: unknown) => number | undefined;
}) {
  const { socketSession, groupMetadata } = options;
  const denialLogs = createDedupeCache({ ttlMs: 60_000, maxSize: 32 });
  const logAccessDenial = (reasonCode: string) => {
    if (denialLogs.peek(reasonCode)) {
      return;
    }
    denialLogs.check(reasonCode);
    whatsappInboundLog.info(`Inbound message blocked (reason=${reasonCode})`);
  };
  const shouldSkipRecentOutboundEcho = (msg: WAMessage): boolean => {
    const id = msg.key?.id ?? undefined;
    const remoteJid = msg.key?.remoteJid;
    if (
      !msg.key?.fromMe ||
      !id ||
      !remoteJid ||
      !isRecentOutboundMessage({
        accountId: options.accountId,
        remoteJid,
        alternateRemoteJid: msg.key?.remoteJidAlt,
        messageId: id,
      })
    ) {
      return false;
    }
    return true;
  };

  const normalize = async (msg: WAMessage, upsertType?: string) => {
    const id = msg.key?.id ?? undefined;
    const remoteJid = msg.key?.remoteJid;
    if (!remoteJid || remoteJid.endsWith("@status") || remoteJid.endsWith("@broadcast")) {
      return null;
    }

    const group = isJidGroup(remoteJid) === true;
    if (shouldSkipRecentOutboundEcho(msg)) {
      return null;
    }
    let revision: { id: string; message: proto.IMessage | null } | undefined;
    const content = normalizeMessageContent(msg.message ?? undefined);
    const reaction = content?.reactionMessage;
    const target = reaction?.key;
    const feedback =
      reaction &&
      upsertType === "notify" &&
      (!group || msg.key.participant) &&
      id &&
      !msg.key.fromMe &&
      target?.fromMe === true &&
      target.id &&
      /^[A-Za-z0-9_-]{1,128}$/.test(target.id) &&
      (!target.remoteJid || target.remoteJid === remoteJid) &&
      typeof reaction.text === "string" &&
      reaction.text.length <= 64
        ? {
            emoji: reaction.text,
            messageId: target.id,
            senderTimestampMs: Number(reaction.senderTimestampMs),
          }
        : undefined;
    if (!feedback && !hasInboundUserContent(msg.message ?? undefined)) {
      const protocol = content?.protocolMessage;
      if (!protocol?.key?.id) {
        return null;
      }
      const type = proto.Message.ProtocolMessage.fromObject({ type: protocol.type }).type;
      if (type === proto.Message.ProtocolMessage.Type.REVOKE) {
        revision = { id: protocol.key.id, message: null };
      } else if (
        type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT &&
        protocol.editedMessage &&
        hasInboundUserContent(protocol.editedMessage)
      ) {
        revision = { id: protocol.key.id, message: protocol.editedMessage };
      } else {
        return null;
      }
    }

    const cfg = options.loadConfig?.() ?? options.cfg;
    const selfE164 = socketSession.self.e164 ?? null;
    const isFromMe = Boolean(msg.key?.fromMe);
    const connectedAtMs = socketSession.connectedAtMs;
    const policy = resolveWhatsAppInboundPolicy({
      cfg,
      accountId: options.accountId,
      selfE164,
    });
    if (feedback && policy.account.reactionNotifications !== "own") {
      return null;
    }
    const participantJid = msg.key?.participant ?? undefined;
    // A LID chat without a known phone mapping can still name the phone JID as its alternate.
    const from = group
      ? remoteJid
      : ((await socketSession.resolveInboundJid(remoteJid)) ??
        (await socketSession.resolveInboundJid(msg.key?.remoteJidAlt)));
    if (!from) {
      if (remoteJid.endsWith("@lid") || remoteJid.endsWith("@hosted.lid")) {
        throw new Error("WhatsApp inbound LID identity unavailable");
      }
      return null;
    }
    const senderE164 = group
      ? participantJid
        ? await socketSession.resolveInboundJid(participantJid)
        : null
      : from;
    // Primary identity is the participant (groups) or the resolved phone (DMs), as admission uses.
    // The provider's other addresses for the sender (never the group room) are aliases only.
    const alternateJids = (
      group ? [msg.key?.participantAlt] : [remoteJid, msg.key?.remoteJidAlt]
    ).filter((jid): jid is string => Boolean(jid));
    const sender = resolveComparableIdentity(
      { jid: participantJid, e164: senderE164, alternateJids },
      undefined,
      false,
    );

    if (
      feedback &&
      group &&
      (!(sender.e164 || sender.lid) || identitiesOverlap(sender, socketSession.self))
    ) {
      return null;
    }
    let groupSubject: string | undefined;
    let groupParticipants: string[] | undefined;
    if (group) {
      const meta = await groupMetadata.get(remoteJid);
      groupSubject = meta.subject;
      groupParticipants = meta.participants;
    }
    const messageTimestampSeconds = options.parseTimestampSeconds(msg.messageTimestamp);
    const messageTimestampMs =
      messageTimestampSeconds !== undefined ? messageTimestampSeconds * 1000 : undefined;
    const suppressPairingReply =
      messageTimestampMs !== undefined &&
      messageTimestampMs < connectedAtMs - PAIRING_REPLY_HISTORY_GRACE_MS;

    warnMissingProviderGroupPolicyFallbackOnce({
      providerMissingFallbackApplied: policy.providerMissingFallbackApplied,
      providerKey: "whatsapp",
      accountId: policy.account.accountId,
      log: (message) => logWhatsAppVerbose(options.verbose, message),
    });
    const conversationId = group ? remoteJid : from;
    const accessSenderId = group ? (sender.e164 ?? sender.lid) : from;
    const admissionSenderId = group ? (senderE164 ?? participantJid ?? from) : from;
    const resolveChannelIngress = async (
      contextBinding?: import("openclaw/plugin-sdk/channel-ingress-runtime").ChannelIngressContextBinding,
    ) => {
      const admissionCfg = contextBinding ? (options.loadConfig?.() ?? options.cfg) : cfg;
      const admissionPolicy = contextBinding
        ? resolveWhatsAppInboundPolicy({
            cfg: admissionCfg,
            accountId: options.accountId,
            selfE164,
          })
        : policy;
      return await resolveWhatsAppIngressAccess({
        cfg: admissionCfg,
        policy: admissionPolicy,
        isGroup: group,
        conversationId,
        senderId: accessSenderId,
        contextBinding,
      });
    };
    const ingressAccess = await resolveChannelIngress();
    const { senderAccess } = ingressAccess;
    if (group && senderAccess.decision !== "allow") {
      logAccessDenial(senderAccess.reasonCode);
      return null;
    }

    if (!group) {
      if (isFromMe && (policy.account.selfChatMode === false || !policy.isSamePhone(from))) {
        logWhatsAppVerbose(
          options.verbose,
          "Skipping outbound DM (fromMe); no pairing reply needed.",
        );
        return null;
      }
      if (senderAccess.decision === "block" && senderAccess.reasonCode === "dm_policy_disabled") {
        logAccessDenial(senderAccess.reasonCode);
        return null;
      }
      if (senderAccess.decision === "pairing" && !policy.isSamePhone(from)) {
        if (revision || feedback) {
          return null;
        }
        const candidate = from;
        if (suppressPairingReply) {
          logWhatsAppVerbose(
            options.verbose,
            `Skipping pairing reply for historical DM from ${candidate}.`,
          );
        } else {
          await createChannelPairingChallengeIssuer({
            channel: "whatsapp",
            accountId: policy.account.accountId,
            upsertPairingRequest: async ({ id: pairingId, meta }) =>
              await upsertChannelPairingRequest({
                channel: "whatsapp",
                id: pairingId,
                accountId: policy.account.accountId,
                meta,
              }),
          })({
            senderId: candidate,
            senderIdLine: `Your WhatsApp phone number: ${candidate}`,
            meta: { name: (msg.pushName ?? "").trim() || undefined },
            onCreated: () => {
              logWhatsAppVerbose(
                options.verbose,
                `whatsapp pairing request sender=${candidate} name=${msg.pushName ?? "unknown"}`,
              );
            },
            sendPairingReply: async (text) => {
              await socketSession.sendTrackedMessage(remoteJid, { text });
            },
            onReplyError: (err) => {
              logWhatsAppVerbose(
                options.verbose,
                `whatsapp pairing reply failed for ${candidate}: ${String(err)}`,
              );
            },
          });
        }
        return null;
      }
      if (senderAccess.decision !== "allow") {
        logAccessDenial(senderAccess.reasonCode);
        return null;
      }
    }

    const access = {
      isSelfChat: policy.isSelfChat,
      admission: buildWhatsAppInboundAdmission({
        policy,
        access: ingressAccess,
        channelIngress: ingressAccess,
        resolveChannelIngress,
        isGroup: group,
        conversationId,
        senderId: admissionSenderId,
      }),
    };

    return {
      revision,
      feedback,
      id,
      remoteJid,
      group,
      participantJid,
      sender,
      from,
      senderE164,
      groupSubject,
      groupParticipants,
      messageTimestampMs,
      access,
    };
  };

  return { normalize, shouldSkipRecentOutboundEcho } as const;
}
