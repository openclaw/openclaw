import { setImmediate } from "node:timers/promises";
import type { GroupMetadata, ParticipantAction } from "baileys";
import { expect, it, onTestFinished, vi } from "vitest";
import type { WhatsAppGroupMetadataCache } from "./inbound/group-metadata-cache.js";
import {
  installStreamsInboundMessageHooks,
  startInboxMonitorWithBaileysCache,
} from "./monitor-inbox.streams-inbound-messages.test-support.js";
import { getSock } from "./monitor-inbox.test-harness.js";

installStreamsInboundMessageHooks();

const team = { id: "123-456@g.us", owner: undefined };
const formerMention = { text: "@200001", mentions: ["200001@lid"] };
const currentMention = { text: "@300001", mentions: ["300001@lid"] };
const text = "@+15550101002";

function roster(lid: string): GroupMetadata {
  return { ...team, subject: "Team", participants: [{ id: "15550101002@s.whatsapp.net", lid }] };
}

const current = roster("300001@lid");
const former = roster("200001@lid");
const otherGroup = { ...roster("400001@lid"), id: "789-123@g.us" };
const withPeer = { ...current, participants: [...current.participants, { id: "400001@lid" }] };
const promoted: GroupMetadata = {
  ...current,
  participants: current.participants.map((member) => ({ ...member, admin: "admin" })),
};

function participantChange(action: ParticipantAction, participants: GroupMetadata["participants"]) {
  return { id: team.id, action, participants, author: "100001@lid" };
}

async function startPendingSend(groupMetadataCache?: WhatsAppGroupMetadataCache) {
  const options = { groupMetadataCache };
  const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache(options);
  onTestFinished(() => listener.close());
  const send = () => listener.sendMessage(team.id, text);
  const cached = () => baileysCache.socketOptions.cachedGroupMetadata(team.id);
  const waitForLookups = (count: number) =>
    vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledTimes(count));

  function deferLookup() {
    const lookup = Promise.withResolvers<GroupMetadata>();
    sock.groupMetadata.mockReturnValueOnce(lookup.promise);
    return lookup;
  }

  function expectSends(...payloads: { text: string; mentions?: string[] }[]) {
    expect(sock.sendMessage.mock.calls).toEqual(
      payloads.map((payload) => [team.id, payload, expect.anything()]),
    );
  }

  async function startSend() {
    const count = sock.groupMetadata.mock.calls.length;
    const lookup = deferLookup();
    const pending = send();
    await waitForLookups(count + 1);
    return { lookup, pending };
  }

  const first = await startSend();
  return { sock, send, startSend, cached, waitForLookups, deferLookup, expectSends, ...first };
}

const reversed = { ...withPeer, participants: withPeer.participants.toReversed() };
const removal = participantChange("remove", former.participants);
const otherRemoval = participantChange("remove", [{ id: "400001@lid" }]);

it.each([
  ["returns an old roster", former, [current], 2, current],
  ["fails", undefined, [current], 2, current],
  ["agrees", current, [current], 1, current],
  ["matches a batch", current, [[current, otherGroup]], 1, current],
  ["differs in roles", current, [promoted], 1, promoted],
  ["differs in order", reversed, [withPeer], 1, withPeer],
  ["matches a replay", former, [current, former], 2, current],
  ["matches a replay after removal", former, [removal, former], 2, current],
  ["returns after someone else leaves", current, [otherRemoval], 2, current],
] as const)("checks the roster when the lookup %s", async (_, result, updates, calls, expected) => {
  const { sock, send, cached, expectSends, lookup, pending } = await startPendingSend();
  sock.groupMetadata.mockResolvedValueOnce(current);
  for (const update of updates) {
    if ("action" in update) {
      sock.ev.emit("group-participants.update", update);
    } else {
      sock.ev.emit("groups.update", Array.isArray(update) ? update : [update]);
    }
  }
  if (result) {
    lookup.resolve(structuredClone(result));
  } else {
    lookup.reject(new Error("unavailable"));
  }
  await pending;
  const first = await cached();
  await send();
  expectSends(currentMention, currentMention);
  expect(first).toEqual(expected);
  expect(await cached()).toEqual(expected);
  expect(sock.groupMetadata).toHaveBeenCalledTimes(calls);
});

it.each([
  ["lookup", current, former, undefined, "early"],
  ["startup replay", former, current, undefined, "early"],
  ["replay after removal", former, former, team.id, "early"],
  ["immediate startup", former, former, team.id, "direct"],
  ["other group replay", former, current, otherGroup.id, "early"],
  ["startup after a live read", former, current, undefined, "direct"],
  ["buffered startup after a live read", former, current, undefined, "late"],
  ["unrelated change before startup", former, current, otherGroup.id, "direct"],
  ["unrelated change before flush", former, current, otherGroup.id, "late"],
] as const)("keeps the roster across %s", async (_, startup, result, removedFrom, timing) => {
  const hydration = Promise.withResolvers<Record<string, GroupMetadata>>();
  const fetchGroups = getSock().groupFetchAllParticipating;
  if (timing === "direct") {
    fetchGroups.mockImplementationOnce(async () => {
      const groups = await hydration.promise;
      getSock().ev.emit("groups.update", Object.values(groups));
      return groups;
    });
  } else {
    fetchGroups.mockReturnValueOnce(hydration.promise);
  }
  const { sock, cached, expectSends, lookup, pending, send } = await startPendingSend();
  sock.groupMetadata.mockResolvedValueOnce(current);
  if (removedFrom) {
    sock.ev.emit("group-participants.update", { ...removal, id: removedFrom });
  }
  const groups = { [team.id]: startup };
  if (timing === "early") {
    hydration.resolve(groups);
    await hydration.promise;
  }
  lookup.resolve(result);
  await pending;
  const first = await cached();
  const blockedWrite = timing !== "early" && removedFrom === otherGroup.id;
  if (timing !== "early") {
    hydration.resolve(groups);
    await hydration.promise;
  }
  if (timing !== "direct") {
    sock.ev.emit("groups.update", [{ ...startup }]);
  }
  await send();
  expectSends(currentMention, currentMention);
  expect(first).toEqual(blockedWrite ? undefined : current);
  expect(await cached()).toEqual(current);
  expect(sock.groupMetadata).toHaveBeenCalledTimes(timing === "early" || removedFrom ? 2 : 1);
});

it.each(["older", "newer"])("shares the live read when %s finishes first", async (order) => {
  const first = await startPendingSend();
  first.sock.ev.emit("groups.update", [former]);
  const second = await first.startSend();
  first.sock.groupMetadata.mockRejectedValueOnce(new Error("unexpected third lookup"));
  const third = first.send();
  await setImmediate();
  if (order === "older") {
    first.lookup.resolve(former);
    await setImmediate();
    second.lookup.resolve(current);
  } else {
    second.lookup.resolve(current);
    await second.pending;
    first.lookup.resolve(former);
  }
  await Promise.all([first.pending, second.pending, third]);
  await first.send();
  first.expectSends(currentMention, currentMention, currentMention, currentMention);
  expect(await first.cached()).toEqual(current);
  expect(first.sock.groupMetadata).toHaveBeenCalledTimes(2);
});

it("shares one verification between sends overtaken by the same group update", async () => {
  const first = await startPendingSend();
  const { sock, cached, waitForLookups } = first;
  const second = await first.startSend();
  const verify = first.deferLookup();
  sock.ev.emit("groups.update", [former]);
  first.lookup.resolve(current);
  second.lookup.resolve(current);
  await waitForLookups(3);
  expect(await cached()).toBeUndefined();
  verify.resolve(current);
  await Promise.all([first.pending, second.pending]);
  await first.send();
  first.expectSends(currentMention, currentMention, currentMention);
  expect(await cached()).toEqual(current);
  expect(sock.groupMetadata).toHaveBeenCalledTimes(3);
});

it("accepts a matching verification while an older read still spans a removal", async () => {
  const { sock, startSend, cached, expectSends, lookup, pending, deferLookup, waitForLookups } =
    await startPendingSend();
  const second = await startSend();
  const verify = deferLookup();
  sock.ev.emit("group-participants.update", removal);
  lookup.resolve(former);
  await waitForLookups(3);
  sock.ev.emit("groups.update", [current]);
  verify.resolve(current);
  await pending;
  expect(await cached()).toEqual(current);
  second.lookup.resolve(former);
  await second.pending;
  expectSends(currentMention, currentMention);
  expect(await cached()).toEqual(current);
  expect(sock.groupMetadata).toHaveBeenCalledTimes(3);
});

it.each(["fails", "late", "agrees"])("handles overlapping checks (%s)", async (order) => {
  const first = await startPendingSend();
  first.sock.ev.emit("group-participants.update", removal);
  const second = await first.startSend();
  first.sock.ev.emit("groups.update", [order === "agrees" ? current : former]);
  const latest = first.deferLookup();
  first.lookup.resolve(former);
  await first.waitForLookups(3);
  if (order === "fails") {
    second.lookup.reject(new Error("unavailable"));
    await second.pending;
  } else if (order === "agrees") {
    second.lookup.resolve(current);
    await setImmediate();
  }
  latest.resolve(current);
  await first.pending;
  if (order === "late") {
    second.lookup.resolve(former);
  }
  await second.pending;
  await first.send();
  first.expectSends(order === "fails" ? { text } : currentMention, currentMention, currentMention);
  expect(await first.cached()).toEqual(current);
  expect(first.sock.groupMetadata).toHaveBeenCalledTimes(3);
});

it.each(["fails", "is superseded"])("recovers when verification %s", async (outcome) => {
  const subjects: WhatsAppGroupMetadataCache = new Map();
  const { sock, send, cached, expectSends, lookup, pending, deferLookup, waitForLookups } =
    await startPendingSend(subjects);
  const verify = deferLookup();
  sock.groupMetadata.mockRejectedValueOnce(new Error("retry")).mockResolvedValueOnce(current);
  sock.ev.emit("groups.upsert", [current]);
  lookup.reject(new Error("lookup failed"));
  await waitForLookups(2);
  if (outcome === "fails") {
    verify.reject(new Error("unavailable"));
  } else {
    sock.ev.emit("groups.update", [former]);
    verify.resolve(current);
  }
  await pending;
  await send();
  expect(subjects.get(team.id)).toEqual({ subject: "Team", expires: expect.any(Number) });
  expect(await cached()).toBeUndefined();
  await send();
  expectSends({ text }, { text }, currentMention);
  expect(await cached()).toEqual(current);
  expect(sock.groupMetadata).toHaveBeenCalledTimes(4);
});

it.each(["rename", "promote", "demote"] as const)("keeps mentions across %s", async (action) => {
  const { sock, cached, expectSends, lookup, pending } = await startPendingSend();
  if (action === "rename") {
    sock.ev.emit("groups.update", [current, { id: team.id, subject: "Renamed" }]);
  } else {
    sock.ev.emit("group-participants.update", participantChange(action, current.participants));
  }
  lookup.resolve(current);
  await pending;
  expectSends(currentMention);
  expect(await cached()).toBeUndefined();
  expect(sock.groupMetadata).toHaveBeenCalledOnce();
});

it.each(["same", "different"])("handles a change to the %s group", async (group) => {
  const { sock, startSend, cached, expectSends, lookup, pending } = await startPendingSend();
  const second = await startSend();
  if (group === "same") {
    sock.ev.emit("groups.update", [former]);
    sock.groupMetadata.mockResolvedValueOnce(current);
  }
  lookup.resolve(former);
  await pending;
  expect(await cached()).toEqual(former);
  if (group === "different") {
    sock.ev.emit("groups.update", [otherGroup]);
  }
  second.lookup.resolve(current);
  await second.pending;
  expectSends(formerMention, currentMention);
  expect(await cached()).toEqual(group === "same" ? current : former);
  expect(sock.groupMetadata).toHaveBeenCalledTimes(group === "same" ? 3 : 2);
});
