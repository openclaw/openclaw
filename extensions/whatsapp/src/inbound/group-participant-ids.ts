import type { GroupMetadata, GroupParticipant, WASocket } from "baileys";
import { isLidJid, normalizeDeviceScopedJid } from "../phone-identity.js";
import { jidToE164, toWhatsappJid } from "../targets-runtime.js";

export type Participant = GroupParticipant & { e164?: string | null };

export function hasConflictingPhone({ id, phoneNumber, e164 }: Participant) {
  const listed = isLidJid(id) ? phoneNumber : id;
  return listed && e164 && jidToE164(listed) !== e164;
}

export function participantIds({ id, lid, phoneNumber, e164 }: Participant) {
  const ids = [id, lid, phoneNumber, e164 ? toWhatsappJid(e164) : undefined]
    .map(normalizeDeviceScopedJid)
    .filter((value): value is string => Boolean(value));
  return [...new Set(ids)];
}

export function indexByAddress(participants: string[][]) {
  const byAddress = new Map<string, string[]>();
  let conflicting = false;
  for (const ids of participants) {
    for (const id of ids) {
      const owner = byAddress.get(id);
      if (owner && (owner.length !== ids.length || owner.some((key) => !ids.includes(key)))) {
        conflicting = true;
      }
      byAddress.set(id, ids);
    }
  }
  function find(ids: string[]) {
    const lid = ids.find(isLidJid);
    for (const id of ids) {
      const match = byAddress.get(id);
      const listed = match?.find(isLidJid);
      if (match && (!lid || !listed || lid === listed)) {
        return match;
      }
    }
    return undefined;
  }
  return { find, conflicting };
}

export type AddressLookup = ReturnType<typeof indexByAddress>["find"];

export function hasUnmappedLid({ id, phoneNumber, e164 }: Participant) {
  return isLidJid(id) && !phoneNumber && !e164;
}

export function hasPhoneOnlyMember(participants: Participant[]) {
  return participants.some(({ id, lid }) => !isLidJid(id) && !lid);
}

export function hasLinkedMember(participants: Participant[]) {
  return participants.some(({ id, lid }) => isLidJid(id) || lid);
}

export function indexRoster(participants: Participant[], storedLids?: Map<string, string>) {
  const verifiedLids = new Set<string>();
  const rows = participants.map((member) => {
    const ids = participantIds(member);
    const lid = member.e164 && ids.find(isLidJid);
    if (lid) {
      verifiedLids.add(lid);
    }
    return ids;
  });
  const index = indexByAddress(rows);
  for (const [phone, current] of storedLids ?? []) {
    const listed = index.find([phone])?.find(isLidJid);
    if (listed && listed !== current) {
      index.conflicting = true;
    } else if (listed) {
      verifiedLids.add(listed);
    }
  }
  return { ...index, verifiedLids };
}

export function joinedPhone({ id, lid, phoneNumber }: Participant, joined?: AddressLookup) {
  if (!joined) {
    return undefined;
  }
  const linkedFirst = isLidJid(id);
  const linked = normalizeDeviceScopedJid(linkedFirst ? id : lid);
  const phone = normalizeDeviceScopedJid(linkedFirst ? phoneNumber : id);
  return linked && phone && joined([linked])?.includes(phone) ? phone : undefined;
}

export async function resolveGroupRoster(
  meta: GroupMetadata,
  resolveInboundJid: (jid: string) => Promise<string | null>,
  joined?: AddressLookup,
) {
  const mentionParticipants = await Promise.all(
    (meta.participants ?? []).map(async (member) => ({
      id: member.id,
      lid: member.lid,
      phoneNumber: member.phoneNumber,
      e164: await resolveInboundJid(joinedPhone(member, joined) ?? member.id),
    })),
  );
  return {
    subject: meta.subject,
    participants: mentionParticipants.map(({ e164, id }) => e164 ?? id).filter(Boolean),
    mentionParticipants,
  };
}

export async function resolveJoinedLids(sock: WASocket, phones: string[], members: Participant[]) {
  if (!phones.length || !hasLinkedMember(members)) {
    return undefined;
  }
  const byNumber = new Map<string, string>();
  for (const phone of phones) {
    const digits = jidToE164(phone)?.slice(1);
    if (digits) {
      byNumber.set(digits, phone);
    }
  }
  const stored = await sock.authState.keys.get("lid-mapping", [...byNumber.keys()]);
  const lids = new Map<string, string>();
  for (const [digits, phone] of byNumber) {
    const lid = stored[digits];
    if (lid && /^\d+$/.test(lid)) {
      lids.set(phone, `${lid}@${phone.endsWith("@hosted") ? "hosted.lid" : "lid"}`);
    }
  }
  const missing = members.filter(hasUnmappedLid);
  if (missing.length && lids.size) {
    const storedPairs = indexByAddress([...lids]);
    if (!storedPairs.conflicting) {
      for (const member of missing) {
        member.phoneNumber = storedPairs.find(participantIds(member))?.[0];
      }
    }
  }
  return lids;
}
