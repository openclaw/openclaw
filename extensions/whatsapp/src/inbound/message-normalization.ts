import type { WAMessage } from "baileys";
import { createChannelPairingChallengeIssuer } from "openclaw/plugin-sdk/channel-pairing";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { upsertChannelPairingRequest } from "openclaw/plugin-sdk/conversation-runtime";
import { createDedupeCache } from "openclaw/plugin-sdk/dedupe-runtime";
import { warnMissingProviderGroupPolicyFallbackOnce } from "openclaw/plugin-sdk/runtime-group-policy";
import { normalizeStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveWhatsAppAccount } from "../accounts.js";
import { logWhatsAppVerbose, whatsappInboundLog } from "../auto-reply/loggers.js";
import { resolveWhatsAppInboundPolicy, resolveWhatsAppIngressAccess } from "../inbound-policy.js";
import { resolveWhatsAppPhoneTarget } from "../normalize-target.js";
import { DEFAULT_WHATSAPP_SOCKET_TIMING } from "../socket-timing.js";
import { toWhatsappJid } from "../targets-runtime.js";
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
  const lidLookups = createDedupeCache({
    ttlMs: DEFAULT_WHATSAPP_SOCKET_TIMING.defaultQueryTimeoutMs,
    maxSize: 1,
  });
  const resolveAllowedLid = async (jid: string) => {
    const account = resolveWhatsAppAccount({
      cfg: options.loadConfig?.() ?? options.cfg,
      accountId: options.accountId,
    });
    const allowFrom = normalizeStringEntries(account.allowFrom ?? []);
    if (account.dmPolicy === "disabled" || account.dmPolicy === "open" || allowFrom.includes("*")) {
      return null;
    }
    const phones = allowFrom.flatMap((entry) => {
      const phone = resolveWhatsAppPhoneTarget(entry);
      return phone ? [toWhatsappJid(phone)] : [];
    });
    const key = phones.join(",");
    const mapping = socketSession.getCurrentSock()?.signalRepository?.lidMapping;
    if (!mapping || !key || lidLookups.peek(key)) {
      return null;
    }
    lidLookups.check(key);
    try {
      await mapping.getLIDsForPNs(phones);
    } catch (error) {
      lidLookups.delete(key);
      throw error;
    }
    return await socketSession.resolveInboundJid(jid);
  };
  const denialLogs = createDedupeCache({ ttlMs: 60_000, maxSize: 32 });
  const logAccessDenial = (reasonCode: string) => {
    // Key only by bounded policy reasons; repeated denials must not refresh the
    // window indefinitely or retain sender identifiers and message content.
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

  const normalize = async (msg: WAMessage, phase: "prepare" | "delivery" = "prepare") => {
    const id = msg.key?.id ?? undefined;
    const remoteJid = msg.key?.remoteJid;
    if (!remoteJid || remoteJid.endsWith("@status") || remoteJid.endsWith("@broadcast")) {
      return null;
    }

    const group = isJidGroup(remoteJid) === true;
    // Gateway-originated echoes must never become new inbound work, including
    // self-chat replies that return on the same upsert stream.
    if (shouldSkipRecentOutboundEcho(msg)) {
      return null;
    }
    // Receipts, presence, and protocol messages share the upsert stream. Gate
    // access control on actual user content to avoid unsolicited pairing replies.
    if (!hasInboundUserContent(msg.message ?? undefined)) {
      return null;
    }

    const participantJid = msg.key?.participant ?? undefined;
    let from = group ? remoteJid : await socketSession.resolveInboundJid(remoteJid);
    if (!from && (remoteJid.endsWith("@lid") || remoteJid.endsWith("@hosted.lid"))) {
      if (phase === "delivery" && !msg.key?.fromMe) {
        from = await resolveAllowedLid(remoteJid);
      }
      if (!from) {
        throw new Error("WhatsApp inbound LID identity unavailable");
      }
    }
    if (!from) {
      return null;
    }
    const senderE164 = group
      ? participantJid
        ? await socketSession.resolveInboundJid(participantJid)
        : null
      : from;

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
    const cfg = options.loadConfig?.() ?? options.cfg;
    const selfE164 = socketSession.self.e164 ?? null;
    const isFromMe = Boolean(msg.key?.fromMe);
    const connectedAtMs = socketSession.connectedAtMs;
    const policy = resolveWhatsAppInboundPolicy({
      cfg,
      accountId: options.accountId,
      selfE164,
    });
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
    const accessSenderId = group ? senderE164 : from;
    const admissionSenderId = group ? (senderE164 ?? participantJid ?? from) : from;
    const resolveChannelIngress = async (
      contextBinding?: import("openclaw/plugin-sdk/channel-ingress-runtime").ChannelIngressContextBinding,
    ) => {
      // A queued message keeps its authenticated receive identity. Its final
      // context-bound decision admits a new turn under the current policy.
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
    if (
      !group &&
      isFromMe &&
      (policy.account.selfChatMode === false || !policy.isSamePhone(from))
    ) {
      logWhatsAppVerbose(
        options.verbose,
        "Skipping outbound DM (fromMe); no pairing reply needed.",
      );
      return null;
    }
    const ingressAccess = await resolveChannelIngress();
    const { senderAccess } = ingressAccess;
    if (group && senderAccess.decision !== "allow") {
      logAccessDenial(senderAccess.reasonCode);
      return null;
    }

    if (!group) {
      if (senderAccess.decision === "block" && senderAccess.reasonCode === "dm_policy_disabled") {
        logAccessDenial(senderAccess.reasonCode);
        return null;
      }
      if (senderAccess.decision === "pairing" && !policy.isSamePhone(from)) {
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
      id,
      remoteJid,
      group,
      participantJid,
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
