import type { GroupMetadata } from "baileys";
import { expect, it, vi } from "vitest";
import {
  expectCachedGroupMetadata,
  installStreamsInboundMessageHooks,
  startInboxMonitorWithBaileysCache,
} from "./monitor-inbox.streams-inbound-messages.test-support.js";

installStreamsInboundMessageHooks();

const team = { id: "123-456@g.us", owner: undefined };
const formerMention = { text: "@200001", mentions: ["200001@lid"] };
const currentMention = { text: "@300001", mentions: ["300001@lid"] };

type InboxSocket = Awaited<ReturnType<typeof startInboxMonitorWithBaileysCache>>["sock"];

function expectSends(sock: InboxSocket, ...payloads: { text: string; mentions?: string[] }[]) {
  expect(sock.sendMessage.mock.calls).toEqual(
    payloads.map((payload) => [team.id, payload, expect.anything()]),
  );
}

type Lookup = PromiseWithResolvers<GroupMetadata>;

function settle(lookup: Lookup, outcome: "succeeds" | "fails", result: GroupMetadata) {
  if (outcome === "succeeds") {
    lookup.resolve(result);
  } else {
    lookup.reject(new Error("unavailable"));
  }
}

function roster(subject: string, lid: string): GroupMetadata {
  return { ...team, subject, participants: [{ id: "15550101002@s.whatsapp.net", lid }] };
}

it.each([
  ["succeeds", undefined],
  ["fails", undefined],
  ["succeeds", { subject: "Renamed" }],
  ["fails", { desc: "Changed" }],
  ["succeeds", { announce: true }],
  ["fails", { restrict: false }],
  ["succeeds", { inviteCode: "changed" }],
  ["fails", { memberAddMode: true }],
  ["succeeds", { joinApprovalMode: false }],
] as const)(
  "uses the updated roster when a delayed lookup %s (later edit %o)",
  async (outcome, edit) => {
    const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
    const lookup = Promise.withResolvers<GroupMetadata>();
    const current = roster("Current", "300001@lid");
    const next = { ...current, ...edit };
    sock.groupMetadata.mockReturnValueOnce(lookup.promise).mockResolvedValueOnce(next);
    const send = () => listener.sendMessage(current.id, "@+15550101002");
    try {
      const pending = send();
      await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledWith(current.id));
      sock.ev.emit("groups.update", [structuredClone(current)]);
      if (edit) {
        sock.ev.emit("groups.update", [{ id: current.id, ...edit }]);
      }
      settle(lookup, outcome, roster("Former", "200001@lid"));
      await pending;
      const cached = await baileysCache.socketOptions.cachedGroupMetadata(current.id);
      expect(cached).toEqual(edit ? undefined : current);
      await send();
      await expectCachedGroupMetadata(baileysCache, next);
      expect(sock.groupMetadata).toHaveBeenCalledTimes(edit ? 2 : 1);
      expectSends(sock, currentMention, currentMention);
    } finally {
      await listener.close();
    }
  },
);

it.each([
  ["succeeds", { subject: "Renamed" }],
  ["fails", { desc: "Changed" }],
  ["succeeds", "promote"],
  ["fails", "demote"],
] as const)(
  "uses a verified join when a lookup %s after %o during ID resolution",
  async (outcome, edit) => {
    const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
    const member = { id: "300001@lid" };
    const current = { ...roster("Team", member.id), ...(typeof edit === "string" ? {} : edit) };
    const lookup = Promise.withResolvers<GroupMetadata>();
    const mapping = Promise.withResolvers<string>();
    const phone = "15550101002@s.whatsapp.net";
    const resolvePhone = sock.signalRepository.lidMapping.getPNForLID;
    resolvePhone.mockReturnValueOnce(mapping.promise).mockResolvedValue(phone);
    sock.groupMetadata.mockReturnValueOnce(lookup.promise).mockResolvedValueOnce(current);
    const send = () => listener.sendMessage(team.id, "@+15550101002");
    try {
      sock.ev.emit("group-participants.update", {
        id: team.id,
        action: "add",
        participants: [{ id: phone }],
      });
      const pending = send();
      await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledOnce());
      sock.ev.emit("groups.update", [{ ...team, subject: "Team", participants: [member] }]);
      await vi.waitFor(() => expect(resolvePhone).toHaveBeenCalledWith(member.id));
      if (typeof edit === "string") {
        sock.ev.emit("group-participants.update", {
          id: team.id,
          action: edit,
          participants: [member],
        });
      } else {
        sock.ev.emit("groups.update", [{ id: team.id, ...edit }]);
      }
      settle(lookup, outcome, roster("Former", "200001@lid"));
      mapping.resolve(phone);
      await pending;
      const cached = await baileysCache.socketOptions.cachedGroupMetadata(team.id);
      expect(resolvePhone).toHaveBeenCalledOnce();
      await send();
      expectSends(sock, currentMention, currentMention);
      expect(cached).toBeUndefined();
      await expectCachedGroupMetadata(baileysCache, current);
      expect(sock.groupMetadata).toHaveBeenCalledTimes(2);
      expect(resolvePhone.mock.calls).toEqual([[member.id], [member.id]]);
    } finally {
      mapping.resolve(phone);
      await listener.close();
    }
  },
);

it("uses the second lookup's participant ID when a different group updates", async () => {
  const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
  const first = Promise.withResolvers<GroupMetadata>();
  const second = Promise.withResolvers<GroupMetadata>();
  sock.groupMetadata.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const former = roster("Former", "200001@lid");
  const current = roster("Current", "300001@lid");
  const send = () => listener.sendMessage(current.id, "@+15550101002");
  try {
    const firstSend = send();
    await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledTimes(1));
    const secondSend = send();
    await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledTimes(2));
    first.resolve(structuredClone(former));
    await firstSend;
    await expectCachedGroupMetadata(baileysCache, former);
    sock.ev.emit("groups.update", [{ ...roster("Other", "400001@lid"), id: "789-123@g.us" }]);
    second.resolve(current);
    await secondSend;

    expect(sock.groupMetadata).toHaveBeenCalledTimes(2);
    await expectCachedGroupMetadata(baileysCache, former);
    expectSends(sock, formerMention, currentMention);
  } finally {
    await listener.close();
  }
});

it.each(["linked", "phone"])("keeps valid refreshes after a %s join", async (source) => {
  const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
  const current = roster("Team", "300001@lid");
  const member = { id: "300001@lid", phoneNumber: "15550101002@s.whatsapp.net" };
  const other = { id: "15550101003@s.whatsapp.net" };
  const previous = { ...current, participants: [other] };
  const joined = source === "linked" ? member : { id: member.phoneNumber };
  const change = { id: current.id, participants: [joined] };
  try {
    sock.ev.emit("group-participants.update", { ...change, action: "add" });
    sock.ev.emit("groups.update", [current]);
    await vi.waitFor(() => expectCachedGroupMetadata(baileysCache, current));
    sock.ev.emit("groups.update", [previous]);
    await expectCachedGroupMetadata(baileysCache, current);
    sock.ev.emit("groups.update", [roster("Team", "200001@lid")]);
    await listener.sendMessage(current.id, "@+15550101002");
    sock.ev.emit("groups.update", [current]);
    await listener.sendMessage(current.id, "@+15550101002");
    expectSends(sock, source === "linked" ? currentMention : formerMention, currentMention);
    await expectCachedGroupMetadata(baileysCache, current);
    expect(sock.groupMetadata).not.toHaveBeenCalled();
    sock.ev.emit("group-participants.update", { ...change, action: "remove" });
    sock.ev.emit("groups.update", [structuredClone(previous)]);
    await expectCachedGroupMetadata(baileysCache, previous);
  } finally {
    await listener.close();
  }
});

it.each([
  ["add", "linked", "succeeds"],
  ["add", "phone", "fails"],
  ["remove", "linked", "fails"],
  ["remove", "phone", "succeeds"],
] as const)(
  "keeps the verified roster after %s when a %s ID pair conflicts and a lookup %s",
  async (action, primary, outcome) => {
    const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
    const phone = "15550101002@s.whatsapp.net";
    const different = "15550101004@s.whatsapp.net";
    const other = { id: "15550101003@s.whatsapp.net" };
    const joined = action === "add";
    const listed = joined ? phone : different;
    const lid = "200001@lid";
    const pair = primary === "linked" ? { id: lid, phoneNumber: listed } : { id: listed, lid };
    const current = roster("Team", "300001@lid");
    current.participants = joined ? [...current.participants, other] : [other];
    const stale = { ...current, participants: [pair, other] };
    const mapping = Promise.withResolvers<string>();
    const lookup = Promise.withResolvers<GroupMetadata>();
    sock.signalRepository.lidMapping.getPNForLID.mockImplementation(async (id: string) =>
      id === lid ? mapping.promise : phone,
    );
    sock.groupMetadata.mockReturnValueOnce(lookup.promise);
    const send = () => listener.sendMessage(team.id, "@+15550101002");
    try {
      sock.ev.emit("group-participants.update", {
        id: team.id,
        action,
        participants: [{ id: phone }],
      });
      const pending = send();
      await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledOnce());
      sock.ev.emit("groups.update", [current]);
      await vi.waitFor(() => expectCachedGroupMetadata(baileysCache, current));
      sock.ev.emit("groups.update", [stale]);
      const during = await baileysCache.socketOptions.cachedGroupMetadata(team.id);
      mapping.resolve(joined ? different : phone);
      settle(lookup, outcome, stale);
      await pending;
      const first = await baileysCache.socketOptions.cachedGroupMetadata(team.id);
      await send();
      const payload = joined ? currentMention : { text: "@+15550101002" };
      expectSends(sock, payload, payload);
      expect(during).toEqual(current);
      expect(first).toEqual(current);
      await expectCachedGroupMetadata(baileysCache, current);
      expect(sock.groupMetadata).toHaveBeenCalledOnce();
    } finally {
      mapping.resolve(phone);
      lookup.resolve(current);
      await listener.close();
    }
  },
);

it.each([
  ["wrong phone", "succeeds"],
  ["wrong phone", "fails"],
  ["replacement", "succeeds"],
  ["replacement", "fails"],
  ["phone rejoin", "fails"],
  ["two phone rejoins", "succeeds"],
] as const)("keeps the joined ID after %s when a lookup %s", async (scenario, outcome) => {
  const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
  const current = roster("Team", "300001@lid");
  const { id, participants } = current;
  const wrong = { id: "15550101004@s.whatsapp.net", lid: "300001@lid" };
  const removed = { id: "200001@lid", phoneNumber: "15550101002@s.whatsapp.net" };
  const replaced = scenario !== "wrong phone";
  const phoneJoin = scenario === "phone rejoin" || scenario === "two phone rejoins";
  const joined = phoneJoin ? [{ id: removed.phoneNumber }] : participants;
  sock.signalRepository.lidMapping.getPNForLID.mockImplementation(async (lid: string) =>
    lid === removed.id ? null : removed.phoneNumber,
  );
  const stale = { ...current, participants: replaced ? [removed, ...participants] : [wrong] };
  const lookup = Promise.withResolvers<GroupMetadata>();
  sock.groupMetadata.mockReturnValueOnce(lookup.promise);
  const send = () => listener.sendMessage(id, "@+15550101004 @200001 @+15550101002");
  try {
    if (replaced) {
      sock.ev.emit("group-participants.update", { id, action: "remove", participants: [removed] });
    }
    if (scenario === "two phone rejoins") {
      const previous = roster("Team", "250001@lid");
      sock.ev.emit("group-participants.update", { id, action: "add", participants: joined });
      sock.ev.emit("groups.update", [previous]);
      await vi.waitFor(() => expectCachedGroupMetadata(baileysCache, previous));
      const leave = { id, action: "remove", participants: previous.participants };
      sock.ev.emit("group-participants.update", leave);
    }
    sock.ev.emit("group-participants.update", { id, action: "add", participants: joined });
    const pending = send();
    await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledOnce());
    sock.ev.emit("groups.update", [current]);
    await vi.waitFor(() => expectCachedGroupMetadata(baileysCache, current));
    sock.ev.emit("groups.update", [stale]);
    settle(lookup, outcome, stale);
    await pending;
    const first = await baileysCache.socketOptions.cachedGroupMetadata(id);
    await send();
    const expected = { ...currentMention, text: "@+15550101004 @200001 @300001" };
    expectSends(sock, expected, expected);
    expect(first).toEqual(current);
    await expectCachedGroupMetadata(baileysCache, current);
    expect(sock.groupMetadata).toHaveBeenCalledOnce();
  } finally {
    await listener.close();
  }
});
