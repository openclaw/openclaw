import type { GroupMetadata } from "baileys";
import { expect, it, vi } from "vitest";
import {
  expectCachedGroupMetadata,
  installStreamsInboundMessageHooks,
  startInboxMonitorWithBaileysCache,
} from "./monitor-inbox.streams-inbound-messages.test-support.js";

installStreamsInboundMessageHooks();

const joined = { id: "15550101002@s.whatsapp.net", lid: "300001@lid" };
const group = { id: "123-456@g.us", subject: "Team", owner: undefined, participants: [joined] };

const differentPhone = "15550101004@s.whatsapp.net";
const duplicate = { id: "200001@lid", phoneNumber: joined.id };
const partial = [{ id: joined.lid }];

it.each([
  ["second linked ID first", "succeeds", [duplicate, joined], undefined],
  ["second linked ID last", "fails", [joined, duplicate], undefined],
  ["second phone", "fails", [{ id: joined.lid, phoneNumber: differentPhone }, joined], undefined],
  ["incomplete with conflicting phone", "fails", partial, differentPhone],
  ["incomplete with unknown phone", "succeeds", partial, null],
  ["incomplete with verified phone", "fails", partial, joined.id],
] as const)("checks %s when a delayed lookup %s", async (_scenario, outcome, listed, phone) => {
  const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
  const { id, participants } = group;
  const candidate = { ...group, participants: [...listed] };
  const mapping = Promise.withResolvers<string | null>();
  const getPhone = sock.signalRepository.lidMapping.getPNForLID;
  getPhone.mockReturnValue(mapping.promise);
  const lookup = Promise.withResolvers<GroupMetadata>();
  sock.groupMetadata.mockReturnValueOnce(lookup.promise);
  const send = () => listener.sendMessage(id, "@+15550101004 @200001 @+15550101002");
  try {
    sock.ev.emit("group-participants.update", { id, action: "add", participants });
    const pending = send();
    await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledOnce());
    sock.ev.emit("groups.update", [group]);
    await expectCachedGroupMetadata(baileysCache, group);
    sock.ev.emit("groups.update", [candidate]);
    if (phone !== undefined) {
      await vi.waitFor(() => expect(getPhone).toHaveBeenCalledWith(joined.lid));
    }
    const during = await baileysCache.socketOptions.cachedGroupMetadata(id);
    mapping.resolve(phone ?? null);
    if (outcome === "fails") {
      lookup.reject(new Error("unavailable"));
    } else {
      lookup.resolve(group);
    }
    await pending;
    const first = await baileysCache.socketOptions.cachedGroupMetadata(id);
    await send();
    const expected = { text: "@+15550101004 @200001 @300001", mentions: [joined.lid] };
    const call = [id, expected, expect.anything()];
    expect(sock.sendMessage.mock.calls).toEqual([call, call]);
    const verified = phone === joined.id ? candidate : group;
    expect(during).toEqual(group);
    expect(first).toEqual(verified);
    await expectCachedGroupMetadata(baileysCache, verified);
    expect(sock.groupMetadata).toHaveBeenCalledOnce();
  } finally {
    mapping.resolve(phone ?? null);
    await listener.close();
  }
});

const linkedFirst = { ...group, participants: [{ id: joined.lid, phoneNumber: joined.id }] };

it.each([
  ["stored phone mapping", { id: joined.id }, group, joined.id],
  ["matching join and roster", joined, linkedFirst, differentPhone],
] as const)(
  "uses the %s when another source disagrees",
  async (_source, added, current, mapped) => {
    const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
    const { id } = group;
    const stale = { ...group, participants: [duplicate] };
    const lookup = Promise.withResolvers<GroupMetadata>();
    sock.groupMetadata.mockReturnValueOnce(lookup.promise);
    sock.signalRepository.lidMapping.getPNForLID.mockImplementation(async (lid: string) =>
      lid === joined.lid ? mapped : null,
    );
    const send = () => listener.sendMessage(id, "@+15550101004 @+15550101002");
    try {
      sock.ev.emit("group-participants.update", { id, action: "add", participants: [added] });
      const pending = send();
      await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledOnce());
      sock.ev.emit("groups.update", [current]);
      await vi.waitFor(() => expectCachedGroupMetadata(baileysCache, current));
      sock.ev.emit("groups.update", [stale]);
      lookup.reject(new Error("unavailable"));
      await pending;
      const first = await baileysCache.socketOptions.cachedGroupMetadata(id);
      await send();
      const expected = { text: "@+15550101004 @300001", mentions: [joined.lid] };
      const call = [id, expected, expect.anything()];
      expect(sock.sendMessage.mock.calls).toEqual([call, call]);
      expect(first).toEqual(current);
      await expectCachedGroupMetadata(baileysCache, current);
      expect(sock.groupMetadata).toHaveBeenCalledOnce();
    } finally {
      await listener.close();
    }
  },
);

const previous = { ...group, participants: [duplicate] };
const reassigned = { ...group, participants: [{ ...duplicate, phoneNumber: differentPhone }] };
const linkedOnly = { ...group, participants: partial };

it.each([
  { scenario: "the former ID arrives last", updates: [group, previous], result: previous },
  { scenario: "the former ID arrives first", updates: [previous, group] },
  {
    scenario: "the former ID belongs to another phone",
    cached: previous,
    updates: [group, reassigned],
    formerPhone: differentPhone,
  },
  {
    scenario: "the reverse mapping is missing",
    updates: [linkedOnly],
    current: linkedOnly,
    currentPhone: null,
  },
])(
  "uses the joined phone's linked ID when $scenario",
  async ({
    cached,
    updates,
    result,
    current = group,
    formerPhone = joined.id,
    currentPhone = joined.id,
  }) => {
    const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
    const { id } = group;
    const lookup = Promise.withResolvers<GroupMetadata>();
    sock.groupMetadata.mockReturnValueOnce(lookup.promise).mockResolvedValueOnce(current);
    sock.signalRepository.lidMapping.getPNForLID.mockImplementation(async (lid: string) =>
      lid === joined.lid ? currentPhone : formerPhone,
    );
    sock.authState.keys.get.mockImplementation(async (type: string, ids: string[]) =>
      type === "lid-mapping" && ids.includes("15550101002") ? { "15550101002": "300001" } : {},
    );
    const send = () => listener.sendMessage(id, "@+15550101002 @300001");
    try {
      if (cached) {
        sock.ev.emit("groups.update", [cached]);
        await expectCachedGroupMetadata(baileysCache, cached);
      }
      sock.ev.emit("group-participants.update", {
        id,
        action: "add",
        participants: [{ id: joined.id }],
      });
      const pending = send();
      await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledOnce());
      sock.ev.emit("groups.update", updates);
      if (result) {
        lookup.resolve(result);
      } else {
        lookup.reject(new Error("unavailable"));
      }
      await pending;
      const first = await baileysCache.socketOptions.cachedGroupMetadata(id);
      await send();
      const call = [id, { text: "@300001 @300001", mentions: [joined.lid] }, expect.anything()];
      expect(sock.sendMessage.mock.calls).toEqual([call, call]);
      expect(first).toEqual(current);
      await expectCachedGroupMetadata(baileysCache, current);
      expect(sock.groupMetadata).toHaveBeenCalledOnce();
    } finally {
      await listener.close();
    }
  },
);

it.each(["group update", "lookup"])(
  "rejects a removed phone with a different linked ID from a delayed %s",
  async (source) => {
    const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
    const { id } = group;
    const remaining = { ...group, participants: [{ id: differentPhone }] };
    const lookup = Promise.withResolvers<GroupMetadata>();
    sock.groupMetadata.mockReturnValueOnce(lookup.promise).mockResolvedValueOnce(remaining);
    const send = () => listener.sendMessage(id, "@+15550101002");
    try {
      sock.ev.emit("group-participants.update", {
        id,
        action: "remove",
        participants: previous.participants,
      });
      const pending = send();
      await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledOnce());
      if (source === "group update") {
        sock.ev.emit("groups.update", [group]);
        lookup.reject(new Error("unavailable"));
      } else {
        lookup.resolve(group);
      }
      await pending;
      const first = await baileysCache.socketOptions.cachedGroupMetadata(id);
      await send();
      const call = [id, { text: "@+15550101002" }, expect.anything()];
      expect(sock.sendMessage.mock.calls).toEqual([call, call]);
      expect(first).toBeUndefined();
      await expectCachedGroupMetadata(baileysCache, remaining);
      expect(sock.groupMetadata).toHaveBeenCalledTimes(2);
    } finally {
      await listener.close();
    }
  },
);
