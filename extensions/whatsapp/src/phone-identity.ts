import { normalizeE164 } from "openclaw/plugin-sdk/text-utility-runtime";

const BRAZIL_NINTH_DIGIT_MOBILE_RE = /^\+55(\d{2})9([6-9]\d{7})$/;
const WHATSAPP_LID_RE = /@(lid|hosted\.lid)$/i;

export function normalizeDeviceScopedJid(jid: string | null | undefined): string | null {
  return jid ? jid.replace(/:\d+/, "") : null;
}

export function isLidJid(jid: string | null | undefined): boolean {
  return Boolean(jid && WHATSAPP_LID_RE.test(jid));
}

export function normalizeWhatsAppIngressPhone(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || isLidJid(normalizeDeviceScopedJid(trimmed))) {
    return null;
  }
  const e164 = normalizeE164(trimmed);
  const brazilMobile = BRAZIL_NINTH_DIGIT_MOBILE_RE.exec(e164);
  return brazilMobile ? `+55${brazilMobile[1]}${brazilMobile[2]}` : e164;
}
