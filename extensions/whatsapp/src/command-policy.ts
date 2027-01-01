import type { ChannelPlugin } from "openclaw/plugin-sdk/core";
import { resolveWhatsAppCommandOwnerKey, resolveWhatsAppPhoneTarget } from "./normalize-target.js";
import { normalizeWhatsAppIngressPhone } from "./phone-identity.js";

export const whatsappCommandPolicy: NonNullable<ChannelPlugin["commands"]> = {
  enforceOwnerForCommands: true,
  preferSenderE164ForCommands: true,
  resolveOwnerComparisonKey: resolveWhatsAppCommandOwnerKey,
  resolveOwnerSenderIds(identity) {
    const phone = resolveWhatsAppPhoneTarget(identity);
    const normalized = phone && normalizeWhatsAppIngressPhone(phone);
    if (!normalized) {
      return /^\d+@(?:hosted\.)?lid$/.test(identity) ? [identity] : [];
    }
    const mobile = `${normalized.slice(0, 5)}9${normalized.slice(5)}`;
    return normalizeWhatsAppIngressPhone(mobile) === normalized
      ? [normalized, mobile]
      : [normalized];
  },
  skipWhenConfigEmpty: true,
};
