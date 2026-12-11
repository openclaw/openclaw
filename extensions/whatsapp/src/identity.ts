import type { MediaPlaceholderTextFact } from "openclaw/plugin-sdk/channel-inbound";
import { normalizeE164 } from "openclaw/plugin-sdk/text-utility-runtime";
import { jidToE164 } from "./targets-runtime.js";

const WHATSAPP_LID_RE = /@(lid|hosted\.lid)$/i;

export type WhatsAppIdentity = {
  jid?: string | null;
  lid?: string | null;
  e164?: string | null;
  name?: string | null;
  label?: string | null;
};

export type WhatsAppSelfIdentity = Pick<WhatsAppIdentity, "jid" | "lid" | "e164">;

export type WhatsAppReplyContext = {
  id?: string;
  body: string;
  media?: MediaPlaceholderTextFact;
  sender?: WhatsAppIdentity | null;
};

type LegacySenderLike = {
  platform: {
    sender?: WhatsAppIdentity;
    senderJid?: string;
    senderE164?: string;
    senderName?: string;
  };
};

type LegacySelfLike = {
  platform: {
    self?: WhatsAppSelfIdentity;
    selfJid?: string | null;
    selfLid?: string | null;
    selfE164?: string | null;
  };
};

function normalizeDeviceScopedJid(jid: string | null | undefined): string | null {
  return jid ? jid.replace(/:\d+/, "") : null;
}

function isLidJid(jid: string | null | undefined): boolean {
  return Boolean(jid && WHATSAPP_LID_RE.test(jid));
}

// Brazilian mobiles gained a ninth digit (+55, area code, 9, eight digits), but WhatsApp still
// identifies many older accounts by the eight-digit form. Mobile numbers began with 6-9 before
// the change and landlines never do, so dropping that 9 cannot match a different line. Ingress
// and the group owner check must fold the same way, or a sender admitted at ingress stops
// matching the configured owner.
const BRAZIL_NINTH_DIGIT_MOBILE_RE = /^\+55(\d{2})9([6-9]\d{7})$/;

/** Folds a normalized E.164 Brazilian mobile's ninth digit onto WhatsApp's eight-digit form. */
export function foldWhatsAppPhoneNumber(e164: string): string {
  const brazilMobile = BRAZIL_NINTH_DIGIT_MOBILE_RE.exec(e164);
  return brazilMobile ? `+55${brazilMobile[1]}${brazilMobile[2]}` : e164;
}

export function resolveComparableIdentity(
  identity: WhatsAppIdentity | WhatsAppSelfIdentity | null | undefined,
  authDir?: string,
  lookupLid = true,
): WhatsAppIdentity {
  const rawJid = normalizeDeviceScopedJid(identity?.jid);
  const rawLid = normalizeDeviceScopedJid(identity?.lid);
  const lid = rawLid ?? (isLidJid(rawJid) ? rawJid : null);
  const jid = rawJid && !isLidJid(rawJid) ? rawJid : null;
  const e164 =
    identity?.e164 != null
      ? normalizeE164(identity.e164)
      : ((jid ? jidToE164(jid, authDir ? { authDir } : undefined) : null) ??
        (lid && lookupLid ? jidToE164(lid, authDir ? { authDir } : undefined) : null));
  return {
    ...identity,
    jid,
    lid,
    e164,
  };
}

export function getComparableIdentityValues(
  identity: WhatsAppIdentity | WhatsAppSelfIdentity | null | undefined,
  authDir?: string,
  lookupLid = true,
): string[] {
  const resolved = resolveComparableIdentity(identity, authDir, lookupLid);
  return [resolved.e164, resolved.jid, resolved.lid].filter((value): value is string =>
    Boolean(value),
  );
}

export function identitiesOverlap(
  left: WhatsAppIdentity | WhatsAppSelfIdentity | null | undefined,
  right: WhatsAppIdentity | WhatsAppSelfIdentity | null | undefined,
  authDir?: string,
): boolean {
  const leftValues = new Set(getComparableIdentityValues(left, authDir));
  if (leftValues.size === 0) {
    return false;
  }
  return getComparableIdentityValues(right, authDir).some((value) => leftValues.has(value));
}

export function getSenderIdentity(msg: LegacySenderLike, authDir?: string): WhatsAppIdentity {
  return resolveComparableIdentity(
    msg.platform.sender ?? {
      jid: msg.platform.senderJid ?? null,
      e164: msg.platform.senderE164 ?? null,
      name: msg.platform.senderName ?? null,
    },
    authDir,
  );
}

export function getSelfIdentity(msg: LegacySelfLike, authDir?: string): WhatsAppSelfIdentity {
  return resolveComparableIdentity(
    msg.platform.self ?? {
      jid: msg.platform.selfJid ?? null,
      lid: msg.platform.selfLid ?? null,
      e164: msg.platform.selfE164 ?? null,
    },
    authDir,
  );
}

export function getReplyContext(
  msg: {
    quote?: {
      context?: WhatsAppReplyContext;
      id?: string;
      body?: string;
      sender?: {
        displayName?: string;
        jid?: string;
        e164?: string;
      };
    };
  },
  authDir?: string,
): WhatsAppReplyContext | null {
  if (msg.quote?.context) {
    return {
      ...msg.quote.context,
      sender: resolveComparableIdentity(msg.quote.context.sender, authDir),
    };
  }
  if (!msg.quote?.body) {
    return null;
  }
  return {
    id: msg.quote.id,
    body: msg.quote.body,
    sender: resolveComparableIdentity(
      {
        jid: msg.quote.sender?.jid ?? null,
        e164: msg.quote.sender?.e164 ?? null,
        label: msg.quote.sender?.displayName ?? null,
      },
      authDir,
    ),
  };
}

export function getMentionIdentities(
  msg: {
    group?: {
      mentions?: {
        jids?: string[];
      };
    };
  },
  authDir?: string,
): WhatsAppIdentity[] {
  return (msg.group?.mentions?.jids ?? []).map((jid) =>
    resolveComparableIdentity({ jid }, authDir),
  );
}

export function getPrimaryIdentityId(identity: WhatsAppIdentity | null | undefined): string | null {
  return identity?.e164 || identity?.jid?.trim() || identity?.lid || null;
}
