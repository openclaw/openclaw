import type { GroupParticipant } from "baileys";
import { expect, it, vi } from "vitest";
import {
  expectCachedGroupMetadata,
  groupMetadata,
  installStreamsInboundMessageHooks,
  startInboxMonitorWithBaileysCache,
} from "./monitor-inbox.streams-inbound-messages.test-support.js";

installStreamsInboundMessageHooks();

const memberPhone = "15550101002@s.whatsapp.net";
const formerMember = { id: memberPhone, lid: "200001@lid" };
const currentMember = { id: memberPhone, lid: "300001@lid" };
const currentMention = { text: "@300001", mentions: [currentMember.lid] };

type InboxSocket = Awaited<ReturnType<typeof startInboxMonitorWithBaileysCache>>["sock"];

type Action = "add" | "remove" | "promote";

function changeMember(sock: InboxSocket, id: string, action: Action, member: GroupParticipant) {
  sock.ev.emit("group-participants.update", { id, action, participants: [member] });
}

type SentText = { text: string; mentions?: string[] };

function expectBothSends(sock: InboxSocket, jid: string, payload: SentText) {
  const call = [jid, payload, expect.anything()];
  expect(sock.sendMessage.mock.calls).toEqual([call, call]);
}

it("uses the new roster when membership changes during participant ID resolution", async () => {
  const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
  const former = groupMetadata({ subject: "Team", participants: ["200001@lid"] });
  const current = { ...former, participants: [currentMember] };
  const mapping = Promise.withResolvers<string>();
  const lookup = sock.signalRepository.lidMapping.getPNForLID;
  lookup.mockReturnValueOnce(mapping.promise);
  sock.groupMetadata.mockResolvedValueOnce(former);
  const send = () => listener.sendMessage(current.id, "@+15550101002");
  try {
    const pending = send();
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledWith("200001@lid"));
    sock.ev.emit("groups.update", [current]);
    mapping.resolve(memberPhone);
    await pending;
    await expectCachedGroupMetadata(baileysCache, current);
    await send();
    expectBothSends(sock, current.id, currentMention);
    expect(sock.groupMetadata).toHaveBeenCalledOnce();
    await expectCachedGroupMetadata(baileysCache, current);
  } finally {
    mapping.resolve(memberPhone);
    await listener.close();
  }
});

it.each([
  ["300001@lid", "15550101002@s.whatsapp.net", "join"],
  ["15550101002@s.whatsapp.net", "300001@lid", "roster"],
  ["300001@lid", "15550101002@s.whatsapp.net", "refresh"],
  ["300001@lid", "15550101002@s.whatsapp.net", "expiring roster"],
  ["300001@lid", "15550101002@s.whatsapp.net", "socket mapping"],
])("matches a removal by %s to %s from the previous %s", async (removed, replayed, source) => {
  const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
  const live = groupMetadata({ subject: "Team", participants: ["15550101003@s.whatsapp.net"] });
  const stale = { ...live, participants: [...live.participants, { id: replayed }] };
  const joined = { id: "300001@lid", phoneNumber: memberPhone };
  const clock =
    source === "expiring roster" ? vi.spyOn(performance, "now").mockReturnValue(0) : undefined;
  const lookup = Promise.withResolvers<typeof live>();
  sock.groupMetadata.mockReturnValueOnce(lookup.promise).mockResolvedValueOnce(live);
  sock.signalRepository.lidMapping.getPNForLID.mockResolvedValue(joined.phoneNumber);
  const send = () => listener.sendMessage(live.id, "@+15550101002");
  try {
    if (source === "join") {
      changeMember(sock, live.id, "add", joined);
    } else if (source !== "socket mapping") {
      const previous = { ...live, participants: [...live.participants, joined] };
      sock.ev.emit("groups.update", [previous]);
      await expectCachedGroupMetadata(baileysCache, previous);
    }
    if (source === "join" || source === "refresh") {
      const partial = { ...live, participants: [...live.participants, { id: removed }] };
      sock.ev.emit("groups.update", [partial]);
      await vi.waitFor(() => expectCachedGroupMetadata(baileysCache, partial));
    }
    clock?.mockReturnValue(299_999);
    changeMember(sock, live.id, "remove", { id: removed });
    clock?.mockReturnValue(300_001);
    const pending = send();
    await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledWith(live.id));
    sock.ev.emit("groups.update", [stale]);
    lookup.resolve(live);
    await pending;
    await send();
    expectBothSends(sock, live.id, { text: "@+15550101002" });
    expect(sock.groupMetadata).toHaveBeenCalledOnce();
    await expectCachedGroupMetadata(baileysCache, live);
  } finally {
    clock?.mockRestore();
    await listener.close();
  }
});

it.each([
  ["event", formerMember, memberPhone, currentMember],
  ["socket", { id: formerMember.lid }, memberPhone, currentMember],
  ["expiry", { id: formerMember.lid }, memberPhone, currentMember],
  ["event", formerMember, formerMember.lid, { id: memberPhone }],
  ["event", { id: memberPhone }, currentMember.lid, currentMember],
] as const)("%s removal of %o then rejoin by %s", async (source, removed, added, listed) => {
  const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
  const group = { ...groupMetadata({ subject: "Team" }), participants: [listed] };
  sock.groupMetadata.mockResolvedValue(group);
  const clock = source === "expiry" ? vi.spyOn(performance, "now").mockReturnValue(0) : undefined;
  try {
    if (clock) {
      sock.ev.emit("groups.update", [{ ...group, participants: [formerMember] }]);
      clock.mockReturnValue(299_999);
    }
    changeMember(sock, group.id, "remove", removed);
    clock?.mockReturnValue(300_001);
    if (source === "socket") {
      sock.signalRepository.lidMapping.getPNForLID.mockResolvedValue(memberPhone);
      const remaining = groupMetadata({ subject: "Team" });
      sock.ev.emit("groups.update", [remaining]);
      await vi.waitFor(() => expectCachedGroupMetadata(baileysCache, remaining));
    }
    changeMember(sock, group.id, "add", { id: added });
    const send = () => listener.sendMessage(group.id, "@+15550101002");
    await send();
    if (added === memberPhone) {
      await expectCachedGroupMetadata(baileysCache, group);
      sock.ev.emit("groups.update", [{ ...group, participants: [formerMember] }]);
    }
    await send();
    const payload =
      "lid" in listed ? currentMention : { text: "@+15550101002", mentions: [memberPhone] };
    expectBothSends(sock, group.id, payload);
    expect(sock.groupMetadata).toHaveBeenCalledOnce();
    await expectCachedGroupMetadata(baileysCache, group);
  } finally {
    clock?.mockRestore();
    await listener.close();
  }
});

it.each([
  [currentMember.lid, memberPhone],
  [memberPhone, currentMember.lid],
])("mentions the remaining member after a join by %s and removal by %s", async (join, leave) => {
  const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
  const other = { id: "15550101003@s.whatsapp.net", lid: "400001@lid" };
  const group = { ...groupMetadata({ subject: "Team" }), participants: [other] };
  const resolvePhone = async (id: string) => (id === other.lid ? other.id : memberPhone);
  sock.signalRepository.lidMapping.getPNForLID.mockImplementation(resolvePhone);
  try {
    changeMember(sock, group.id, "add", { id: join });
    changeMember(sock, group.id, "remove", { id: leave });
    sock.ev.emit("groups.update", [group]);
    await listener.sendMessage(group.id, "@+15550101003");
    await listener.sendMessage(group.id, "@+15550101003");
    expectBothSends(sock, group.id, { text: "@400001", mentions: [other.lid] });
    expect(sock.groupMetadata).not.toHaveBeenCalled();
    await expectCachedGroupMetadata(baileysCache, group);
  } finally {
    await listener.close();
  }
});

it.each(["lookup", "group update", "cached roster", "cached roster with an old linked ID"])(
  "checks a resolved phone number in a %s after a removal",
  async (source) => {
    const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
    const live = groupMetadata({ subject: "Team", participants: ["15550101003@s.whatsapp.net"] });
    const stale = { ...live, participants: [...live.participants, { id: "300001@lid" }] };
    const cached = source.startsWith("cached roster");
    const mapping = Promise.withResolvers<string>();
    sock.signalRepository.lidMapping.getPNForLID.mockReturnValue(mapping.promise);
    const lookup = Promise.withResolvers<typeof live>();
    sock.groupMetadata.mockReturnValueOnce(lookup.promise).mockResolvedValueOnce(live);
    const text = "@+15550101002 @+15550101003";
    const send = () => listener.sendMessage(live.id, text);
    try {
      if (source === "cached roster with an old linked ID") {
        sock.ev.emit("groups.update", [{ ...live, participants: [formerMember] }]);
      }
      changeMember(sock, live.id, "remove", { id: memberPhone });
      if (cached) {
        sock.ev.emit("groups.update", [live]);
        await expectCachedGroupMetadata(baileysCache, live);
      }
      const pending = cached ? undefined : send();
      if (pending) {
        await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledWith(live.id));
      }
      if (source !== "lookup") {
        sock.ev.emit("groups.update", [stale]);
      }
      const during = await baileysCache.socketOptions.cachedGroupMetadata(live.id);
      mapping.resolve(memberPhone);
      lookup.resolve(source === "lookup" ? stale : live);
      await (pending ?? send());
      const first = await baileysCache.socketOptions.cachedGroupMetadata(live.id);
      await send();
      const payload = { text, mentions: ["15550101003@s.whatsapp.net"] };
      expect(sock.sendMessage.mock.calls).toEqual([
        [live.id, source === "lookup" ? { text } : payload, expect.anything()],
        [live.id, payload, expect.anything()],
      ]);
      expect(during).toEqual(cached ? live : undefined);
      expect(first).toEqual(source === "lookup" ? undefined : live);
      expect(sock.groupMetadata).toHaveBeenCalledTimes(cached ? 0 : source === "lookup" ? 2 : 1);
      await expectCachedGroupMetadata(baileysCache, live);
    } finally {
      mapping.resolve(memberPhone);
      lookup.resolve(live);
      await listener.close();
    }
  },
);

it.each(["remove", "promote", "rename"] as const)(
  "keeps known addresses when %s precedes a second member's removal",
  async (action) => {
    const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
    const live = groupMetadata({ subject: "Team", participants: ["15550101003@s.whatsapp.net"] });
    const first = { id: "200001@lid", phoneNumber: "15550101001@s.whatsapp.net" };
    const second = { id: "300001@lid", phoneNumber: "15550101002@s.whatsapp.net" };
    const previous = {
      ...live,
      participants: [...live.participants, first, action === "rename" ? { id: second.id } : second],
    };
    const stale = { ...live, participants: [...live.participants, { id: second.id }] };
    const send = () => listener.sendMessage(live.id, "@300001");
    try {
      sock.ev.emit("groups.update", [previous]);
      await expectCachedGroupMetadata(baileysCache, previous);
      if (action === "rename") {
        sock.signalRepository.lidMapping.getPNForLID
          .mockResolvedValueOnce(first.phoneNumber)
          .mockResolvedValueOnce(second.phoneNumber);
        await listener.sendMessage(live.id, "@+15550101002");
        expect(sock.sendMessage).toHaveBeenCalledWith(live.id, currentMention, expect.anything());
        sock.sendMessage.mockClear();
        sock.ev.emit("groups.update", [{ id: live.id, subject: "Renamed" }]);
      } else {
        changeMember(sock, live.id, action, { id: first.phoneNumber });
      }
      const cachedGroup = () => baileysCache.socketOptions.cachedGroupMetadata(live.id);
      await expect(cachedGroup()).resolves.toBeUndefined();
      changeMember(sock, live.id, "remove", { id: second.phoneNumber });
      sock.groupMetadata.mockResolvedValueOnce(stale).mockResolvedValueOnce(live);
      await send();
      const cached = await cachedGroup();
      await send();
      expectBothSends(sock, live.id, { text: "@300001" });
      expect(cached).toBeUndefined();
      expect(sock.groupMetadata).toHaveBeenCalledTimes(2);
      await expectCachedGroupMetadata(baileysCache, live);
    } finally {
      await listener.close();
    }
  },
);

it.each(["succeeds", "fails"])(
  "keeps a valid join across two linked ID checks while an older lookup %s",
  async (outcome) => {
    const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
    const current = groupMetadata({ subject: "Team", participants: ["300001@lid"] });
    const lookup = Promise.withResolvers<typeof current>();
    sock.groupMetadata.mockReturnValueOnce(lookup.promise);
    sock.signalRepository.lidMapping.getPNForLID.mockImplementation(async (id: string) =>
      id === "300001@lid" ? memberPhone : "15550101003@s.whatsapp.net",
    );
    const send = () => listener.sendMessage(current.id, "@+15550101002");
    try {
      changeMember(sock, current.id, "add", { id: memberPhone });
      const pending = send();
      await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledOnce());
      sock.ev.emit("groups.update", [current]);
      sock.ev.emit("groups.update", [{ ...current, participants: [{ id: "200001@lid" }] }]);
      if (outcome === "fails") {
        lookup.reject(new Error("unavailable"));
      } else {
        lookup.resolve(groupMetadata({ subject: "Team" }));
      }
      await pending;
      await send();
      expectBothSends(sock, current.id, currentMention);
      expect(sock.groupMetadata).toHaveBeenCalledOnce();
      await expectCachedGroupMetadata(baileysCache, current);
    } finally {
      await listener.close();
    }
  },
);
