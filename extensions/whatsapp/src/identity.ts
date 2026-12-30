import type { MediaPlaceholderTextFact } from "openclaw/plugin-sdk/channel-inbound";
import { normalizeE164 } from "openclaw/plugin-sdk/text-utility-runtime";
import { isLidJid, normalizeDeviceScopedJid } from "./phone-identity.js";
import { jidToE164 } from "./targets-runtime.js";
import type { WhatsAppStructuredContactContext } from "./vcard.js";

export type WhatsAppIdentity = {
  jid?: string | null;
  lid?: string | null;
  e164?: string | null;
  name?: string | null;
  label?: string | null;
  /** Other provider addresses for the same sender (phone JID or LID); aliases only, never primary. */
  alternateJids?: string[];
};

export type WhatsAppSelfIdentity = Pick<WhatsAppIdentity, "jid" | "lid" | "e164">;

export type WhatsAppReplyContext = {
  id?: string;
  body: string;
  media?: MediaPlaceholderTextFact;
  contact?: WhatsAppStructuredContactContext;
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
  const rawLabel = identity && "label" in identity ? identity.label : undefined;
  const normalizedLabel = normalizeDeviceScopedJid(rawLabel);
  const isRawIdentifier =
    normalizedLabel != null &&
    (normalizedLabel === lid || normalizedLabel === jid || isLidJid(normalizedLabel));
  const label = isRawIdentifier && e164 ? e164 : rawLabel;
  return {
    ...identity,
    jid,
    lid,
    e164,
    ...(label !== undefined ? { label } : {}),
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

export function getIdentityAliasIds(
  identity: WhatsAppIdentity | null | undefined,
): string[] | undefined {
  const primary = getPrimaryIdentityId(identity);
  const aliases = new Set(
    [
      identity?.jid?.trim(),
      identity?.lid,
      ...(identity?.alternateJids ?? []).flatMap((jid) =>
        getComparableIdentityValues({ jid }, undefined, false),
      ),
    ].filter((id): id is string => Boolean(id) && id !== primary),
  );
  // Sorted, so the same sender gets the same rule whichever address the provider sent first.
  return aliases.size ? [...aliases].toSorted() : undefined;
}
