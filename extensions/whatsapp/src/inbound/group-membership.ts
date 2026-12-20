import type { BaileysEventMap, GroupMetadata, WASocket } from "baileys";
import { isLidJid, normalizeDeviceScopedJid } from "../phone-identity.js";
import {
  readWhatsAppBaileysCacheEntry,
  rememberWhatsAppBaileysCacheEntry,
} from "./baileys-cache.js";
import {
  hasConflictingPhone,
  hasLinkedMember,
  hasPhoneOnlyMember,
  hasUnmappedLid,
  indexByAddress,
  indexRoster,
  joinedPhone,
  participantIds,
  resolveGroupRoster,
  resolveJoinedLids,
  type AddressLookup,
  type Participant,
} from "./group-participant-ids.js";

type Addresses = { ids: string[]; expiresAt: number };
type Membership = Addresses & {
  present: boolean;
  pairedJoin: boolean;
  removedAs?: string[];
  verifiedLid?: string;
  mapping?: Promise<void>;
};
type History = { changes: Membership[]; aliases: Addresses[] };

export type ResolvedGroupRoster = Awaited<ReturnType<typeof resolveGroupRoster>>;
type RosterCandidate = { roster: ResolvedGroupRoster; storedLids?: Map<string, string> };

function isPhoneOnly(ids: string[]) {
  return ids.length === 1 && !isLidJid(ids[0]);
}

function unmappedChangeLid(change: Membership, now: number, known: AddressLookup) {
  const [lid] = change.ids;
  if (change.expiresAt <= now || change.ids.length !== 1 || !lid || !isLidJid(lid)) {
    return undefined;
  }
  return change.removedAs || known(change.ids) ? undefined : lid;
}

function knownAddresses(history: History, now: number) {
  return indexByAddress(
    history.aliases.filter((entry) => entry.expiresAt > now).map((entry) => entry.ids),
  ).find;
}

function latestMembershipChanges<T extends Membership>(
  newestFirst: T[],
  known: AddressLookup,
  listed?: AddressLookup,
) {
  const seen = new Map<string, Membership>();
  const retained: T[] = [];
  const active: T[] = [];
  for (const change of newestFirst) {
    const { ids, present } = change;
    const joinedByLid = present && ids.some(isLidJid);
    const pair =
      ids.length === 1 ? (known(ids) ?? (joinedByLid ? listed?.(ids) : undefined)) : undefined;
    if (!present && pair && pair.length > 1) {
      change.removedAs ??= pair;
    }
    let addresses = change.removedAs ?? pair ?? ids;
    const lid = addresses.find(isLidJid);
    const newer = (lid && seen.get(lid)) || addresses.map((key) => seen.get(key)).find(Boolean);
    if (newer) {
      if (present || !lid || newer.ids.includes(lid) || addresses.length === 1) {
        continue;
      }
      if (!newer.ids.some(isLidJid)) {
        if (!newer.present) {
          continue;
        }
        const replacement = listed?.(newer.ids);
        if (!replacement?.some(isLidJid) || replacement.includes(lid)) {
          retained.push(change);
          continue;
        }
        newer.ids = replacement;
      }
      addresses = [lid];
      change.ids = addresses;
      change.removedAs = addresses;
    }
    for (const address of addresses) {
      seen.set(address, change);
    }
    retained.push(change);
    active.push(change);
  }
  return { retained, active };
}

export function createGroupMembershipChanges(
  ttlMs: number,
  params: {
    sock: WASocket;
    resolveInboundJid: (jid: string) => Promise<string | null>;
  },
) {
  const { sock, resolveInboundJid } = params;
  const recent = new Map<string, { value: History; expiresAt: number }>();

  function record(
    id: string,
    roster: { value: { participants: Participant[] }; expiresAt: number } | undefined,
    event?: BaileysEventMap["group-participants.update"],
  ) {
    const changedParticipants =
      event?.action === "add" || event?.action === "remove" ? event.participants : [];
    if (!changedParticipants.length && !roster) {
      return;
    }
    const now = performance.now();
    const previous = readWhatsAppBaileysCacheEntry(recent, id);
    const active = previous?.changes.filter((change) => change.expiresAt > now) ?? [];
    const cached =
      roster && roster.expiresAt > now
        ? roster.value.participants
            .map(participantIds)
            .filter((ids) => ids.length > 1)
            .map((ids) => ({ ids, expiresAt: roster.expiresAt }))
        : [];
    const updates = changedParticipants
      .map(participantIds)
      .filter((ids) => ids.length > 0)
      .map((ids) => ({
        ids,
        present: event?.action === "add",
        pairedJoin: event?.action === "add" && ids.length === 2,
        expiresAt: now + ttlMs,
      }));
    const fresh = [...cached, ...updates.filter((change) => change.ids.length > 1)];
    const replaced = new Set(fresh.flatMap((entry) => entry.ids));
    const aliases = (previous?.aliases ?? [])
      .filter((entry) => entry.expiresAt > now && !entry.ids.some((key) => replaced.has(key)))
      .concat(fresh);
    const changes = updates.length
      ? latestMembershipChanges(
          [...updates, ...active],
          indexByAddress(aliases.map((entry) => entry.ids)).find,
        ).retained
      : active;
    if (changes.length || aliases.length) {
      rememberWhatsAppBaileysCacheEntry(recent, id, { changes, aliases }, ttlMs);
    }
  }

  function check(id: string, candidate: Participant[] | RosterCandidate) {
    const incoming = Array.isArray(candidate);
    const participants = incoming ? candidate : candidate.roster.mentionParticipants;
    const history = readWhatsAppBaileysCacheEntry(recent, id);
    if (!history?.changes.length) {
      return "valid";
    }
    const now = performance.now();
    const proposed: (Membership & { original: Membership })[] = [];
    for (const original of history.changes) {
      if (original.expiresAt > now) {
        proposed.push({ ...original, original });
      }
    }
    if (!proposed.length) {
      return "valid";
    }
    const known = knownAddresses(history, now);
    if (proposed.some(({ ids }) => isPhoneOnly(ids))) {
      if (
        incoming &&
        (hasLinkedMember(participants) ||
          history.changes.some((change) => unmappedChangeLid(change, now, known)))
      ) {
        return "unresolved";
      }
      if (participants.some(hasConflictingPhone)) {
        return "conflict";
      }
    }
    const { find, conflicting, verifiedLids } = indexRoster(
      participants,
      incoming ? undefined : candidate.storedLids,
    );
    if (conflicting) {
      return "conflict";
    }
    const { active, retained } = latestMembershipChanges(proposed, known, find);
    const unmapped = participants.some(hasUnmappedLid);
    if (incoming && unmapped && active.some(({ ids }) => ids.length > 1)) {
      return "unresolved";
    }
    const phoneOnly = hasPhoneOnlyMember(participants);
    let conflict = false;
    for (const change of active) {
      const { ids, present } = change;
      const joinedByPhone = present && isPhoneOnly(ids);
      const aliases =
        change.removedAs ?? (ids.length === 1 && !joinedByPhone ? known(ids) : undefined);
      const match = present
        ? (find(ids) ?? (aliases && find(aliases)))
        : (aliases ?? ids).map((address) => find([address])).find(Boolean);
      if (!match && unmapped && !ids.some(isLidJid)) {
        return "unresolved";
      }
      if (!match && phoneOnly && !aliases && ids.length === 1 && ids.some(isLidJid)) {
        return "unresolved";
      }
      if (present && ids.length > 1 && match?.length === 1 && isLidJid(match[0])) {
        return "unresolved";
      }
      if (joinedByPhone) {
        const lid = match?.find(isLidJid);
        if (lid && verifiedLids.has(lid)) {
          change.verifiedLid = lid;
        } else if (lid && change.verifiedLid && change.verifiedLid !== lid) {
          return "conflict";
        }
      }
      const conflictingPair = ids.length > 1 && match?.some((address) => !ids.includes(address));
      if (Boolean(match) !== present || conflictingPair) {
        conflict = true;
      }
    }
    if (conflict) {
      return "conflict";
    }
    history.changes = retained.map(({ original, ...verified }) =>
      Object.assign(original, verified),
    );
    return "valid";
  }

  async function resolve(meta: GroupMetadata): Promise<RosterCandidate> {
    const started = performance.now();
    const pairs = recent
      .get(meta.id)
      ?.value.changes.filter((change) => change.pairedJoin && change.expiresAt > started)
      .map((change) => change.ids);
    const joined = pairs?.length ? indexByAddress(pairs).find : undefined;
    const roster = await resolveGroupRoster(meta, resolveInboundJid, joined);
    const history = readWhatsAppBaileysCacheEntry(recent, meta.id);
    const now = performance.now();
    if (!history?.changes.length) {
      return { roster };
    }
    const byPhone = history.changes.filter(
      ({ ids, expiresAt }) => expiresAt > now && isPhoneOnly(ids),
    );
    const verifyPhones = byPhone.length > 0;
    if (!verifyPhones && !hasPhoneOnlyMember(roster.mentionParticipants)) {
      return { roster };
    }
    const known = knownAddresses(history, now);
    const resolved = new Map<string | null, Promise<string | null>>();
    const mappings: Promise<void>[] = [];
    for (const member of roster.mentionParticipants) {
      if (isLidJid(member.id)) {
        resolved.set(normalizeDeviceScopedJid(member.id), Promise.resolve(member.e164));
      } else if (verifyPhones && member.lid && !joinedPhone(member, joined)) {
        const phone = resolveInboundJid(member.lid);
        resolved.set(normalizeDeviceScopedJid(member.lid), phone);
        mappings.push(
          phone.then((e164) => {
            member.e164 = e164;
          }),
        );
      }
    }
    for (const change of history.changes) {
      const lid = unmappedChangeLid(change, now, known);
      if (!lid) {
        continue;
      }
      change.mapping ??= (resolved.get(lid) ?? resolveInboundJid(lid))
        .then((e164) => {
          if (e164) {
            change.ids = participantIds({ id: lid, e164 });
          }
        })
        .finally(() => {
          change.mapping = undefined;
        });
      mappings.push(change.mapping);
    }
    const phones = byPhone.filter((change) => change.present).flatMap((change) => change.ids);
    const [storedLids] = await Promise.all([
      resolveJoinedLids(sock, phones, roster.mentionParticipants),
      ...mappings,
    ]);
    return { roster, storedLids };
  }

  return { record, check, resolve, clear: () => recent.clear() };
}
