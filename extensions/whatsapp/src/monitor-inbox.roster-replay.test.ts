import { DEFAULT_CONNECTION_CONFIG, makeEventBuffer, type GroupMetadata } from "baileys";
import { expect, it, vi } from "vitest";
import {
  expectCachedGroupMetadata,
  installStreamsInboundMessageHooks,
  startInboxMonitorWithBaileysCache,
} from "./monitor-inbox.streams-inbound-messages.test-support.js";
import { getSock, startInboxMonitor } from "./monitor-inbox.test-harness.js";

installStreamsInboundMessageHooks();

const team = { id: "123-456@g.us", owner: undefined };

function roster(subject: string, id: string): GroupMetadata {
  return { ...team, subject, participants: [{ id, phoneNumber: "15550101002@s.whatsapp.net" }] };
}

it.each(["succeeds", "fails"])(
  "keeps a live roster over the startup event when a delayed lookup %s",
  async (outcome) => {
    const sock = getSock();
    const startup = Promise.withResolvers<GroupMetadata>();
    sock.groupFetchAllParticipating.mockImplementationOnce(async () => {
      const group = await startup.promise;
      sock.ev.emit("groups.update", [group]);
      return { [group.id]: group };
    });
    const { listener, baileysCache } = await startInboxMonitorWithBaileysCache();
    const lookup = Promise.withResolvers<GroupMetadata>();
    sock.groupMetadata.mockReturnValueOnce(lookup.promise);
    const current = roster("Current", "300001@lid");
    const previous = roster("Previous", "200001@lid");
    const send = () => listener.sendMessage(team.id, "@+15550101002");
    try {
      const pending = send();
      await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledOnce());
      sock.ev.emit("groups.update", [current]);
      await expectCachedGroupMetadata(baileysCache, current);
      expect(sock.groupFetchAllParticipating).toHaveBeenCalledOnce();
      startup.resolve(previous);
      await startup.promise;
      const cached = await baileysCache.socketOptions.cachedGroupMetadata(team.id);
      if (outcome === "succeeds") {
        lookup.resolve(previous);
      } else {
        lookup.reject(new Error("unavailable"));
      }
      await pending;
      await send();
      const payload = { text: "@300001", mentions: ["300001@lid"] };
      const call = [team.id, payload, expect.anything()];
      expect(sock.sendMessage.mock.calls).toEqual([call, call]);
      expect(cached).toEqual(current);
      await expectCachedGroupMetadata(baileysCache, current);
      expect(sock.groupMetadata).toHaveBeenCalledOnce();
    } finally {
      await listener.close();
    }
  },
);

it("expires each participant change independently within a group", async () => {
  const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const member = { id: "15550101002@s.whatsapp.net", lid: "300001@lid" };
  const stale = { ...team, subject: "Team", participants: [member] };
  const newMember = { id: "15550101003@s.whatsapp.net" };
  const other = { id: "15550101004@s.whatsapp.net" };
  try {
    const join = { id: stale.id, action: "add", participants: [newMember] };
    sock.ev.emit("group-participants.update", join);
    clock.mockReturnValue(299_999);
    const leave = { id: stale.id, action: "remove", participants: stale.participants };
    sock.ev.emit("group-participants.update", leave);
    clock.mockReturnValue(300_001);
    sock.ev.emit("groups.update", [stale]);
    await expect(baileysCache.socketOptions.cachedGroupMetadata(stale.id)).resolves.toBeUndefined();
    const current = { ...stale, participants: [other] };
    sock.ev.emit("groups.update", [current]);
    await expectCachedGroupMetadata(baileysCache, current);
  } finally {
    clock.mockRestore();
    await listener.close();
  }
});

function prepareRoster(sock: ReturnType<typeof getSock>, group: GroupMetadata, startup = true) {
  const events = makeEventBuffer(DEFAULT_CONNECTION_CONFIG.logger);
  sock.ev.isBuffering = () => events.isBuffering();
  const forwardRoster = vi.fn((updates: Partial<GroupMetadata>[]) =>
    sock.ev.emit("groups.update", updates),
  );
  events.on("groups.update", forwardRoster);
  events.on("group-participants.update", (update) =>
    sock.ev.emit("group-participants.update", update),
  );
  const hydration = Promise.withResolvers<Record<string, GroupMetadata>>();
  if (startup) {
    sock.groupFetchAllParticipating.mockReturnValueOnce(hydration.promise);
  }
  function publish() {
    events.emit("groups.update", [group]);
    hydration.resolve({ [group.id]: group });
    return hydration.promise;
  }
  return { events, forwardRoster, publish };
}

it.each([
  ["add", "buffered startup", "succeeds"],
  ["remove", "buffered startup", "succeeds"],
  ["promote", "buffered startup", "succeeds"],
  ["remove", "pending hydration", "succeeds"],
  ["remove", "invalidated hydration", "succeeds"],
  ["add", "later refresh", "succeeds"],
  ["remove", "later refresh", "succeeds"],
  ["remove", "later refresh", "fails"],
  ["add", "later refresh", "returns the old list"],
  ["remove", "later refresh", "returns the old list"],
  ["add", "late startup", "succeeds"],
  ["remove", "late startup", "succeeds"],
] as const)(
  "rejects a stale list after %s from %s when lookup %s",
  async (action, timing, outcome) => {
    const sock = getSock();
    const member = { id: "15550101002@s.whatsapp.net", lid: "300001@lid" };
    const other = { id: "15550101003@s.whatsapp.net" };
    const group = (present: boolean): GroupMetadata => ({
      ...team,
      subject: "Team",
      participants: present ? [other, member] : [other],
    });
    const previous = group(action !== "add");
    const live = group(action === "add");
    const startup = timing !== "later refresh";
    const { events, forwardRoster, publish } = prepareRoster(sock, previous, startup);
    const { listener, baileysCache } = await startInboxMonitorWithBaileysCache();
    const lookup = Promise.withResolvers<GroupMetadata>();
    sock.groupMetadata.mockReturnValueOnce(lookup.promise).mockResolvedValueOnce(live);
    const send = () => listener.sendMessage(live.id, "@+15550101002");
    const cached = () => baileysCache.socketOptions.cachedGroupMetadata(live.id);
    try {
      if (timing === "invalidated hydration") {
        sock.ev.emit("group-participants.update", { id: "789-123@g.us" });
      }
      if (timing !== "late startup") {
        events.buffer();
        const hydration = publish();
        if (timing !== "pending hydration") {
          await hydration;
        }
      }
      if (timing === "buffered startup") {
        await expectCachedGroupMetadata(baileysCache, previous);
      } else {
        expect(baileysCache.baileysGroupMetaCache.has(live.id)).toBe(false);
      }
      events.emit("group-participants.update", {
        id: live.id,
        author: other.id,
        participants: [action === "promote" ? other : member],
        action,
      });
      await expect(cached()).resolves.toBeUndefined();
      const pending = send();
      await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledWith(live.id));
      expect(forwardRoster).not.toHaveBeenCalled();
      if (timing === "late startup") {
        await publish();
      } else {
        events.flush();
      }
      expect(forwardRoster).toHaveBeenCalledWith([previous]);
      const afterUpdate = await cached();
      const usable = outcome === "succeeds";
      if (outcome === "fails") {
        lookup.reject(new Error("unavailable"));
      } else {
        lookup.resolve(structuredClone(usable ? live : previous));
      }
      await pending;
      const afterFirst = await cached();
      await send();
      const plain = { text: "@+15550101002" };
      const payload = action === "add" ? { text: "@300001", mentions: ["300001@lid"] } : plain;
      expect(sock.sendMessage.mock.calls).toEqual([
        [live.id, usable ? payload : plain, expect.anything()],
        [live.id, payload, expect.anything()],
      ]);
      expect(afterUpdate).toBeUndefined();
      expect(afterFirst).toEqual(usable ? live : undefined);
      expect(sock.groupMetadata).toHaveBeenCalledTimes(usable ? 1 : 2);
      await expectCachedGroupMetadata(baileysCache, live);

      if (action !== "promote") {
        events.emit("groups.update", [structuredClone(previous)]);
        await expectCachedGroupMetadata(baileysCache, live);
      }
    } finally {
      events.destroy();
      await listener.close();
    }
  },
);

it.each([
  ["succeeds", "join first"],
  ["fails", "join first"],
  ["succeeds", "removal first"],
  ["fails", "removal first"],
] as const)(
  "keeps a phone-only join when a list links it to a removed ID and a lookup %s (%s)",
  async (outcome, order) => {
    const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
    const lookup = Promise.withResolvers<GroupMetadata>();
    const other = { id: "400001@lid", phoneNumber: "15550101003@s.whatsapp.net" };
    const current = roster("Team", "300001@lid");
    current.participants.push(other);
    sock.groupMetadata.mockReturnValueOnce(lookup.promise).mockResolvedValueOnce(current);
    const send = () => listener.sendMessage(team.id, "@+15550101002");
    const cached = () => baileysCache.socketOptions.cachedGroupMetadata(team.id);
    const success = outcome === "succeeds";
    const join = { action: "add", participants: [{ id: "15550101002@s.whatsapp.net" }] };
    const removal = { action: "remove", participants: [{ id: "200001@lid" }] };
    if (order === "removal first") {
      sock.signalRepository.lidMapping.getPNForLID.mockImplementation(async (id: string) =>
        id === "200001@lid" ? "15550101004@s.whatsapp.net" : null,
      );
    }
    try {
      for (const change of order === "join first" ? [join, removal] : [removal, join]) {
        sock.ev.emit("group-participants.update", { id: team.id, ...change });
      }
      const pending = send();
      await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledOnce());
      sock.ev.emit("groups.update", [roster("Team", "200001@lid")]);
      const afterList = await cached();
      sock.ev.emit("groups.update", [{ ...current, participants: [other] }]);
      if (success) {
        lookup.resolve(current);
      } else {
        lookup.reject(new Error("unavailable"));
      }
      await pending;
      const first = await cached();
      await send();
      const mention = { text: "@300001", mentions: ["300001@lid"] };
      expect(sock.sendMessage.mock.calls).toEqual([
        [team.id, success ? mention : { text: "@+15550101002" }, expect.anything()],
        [team.id, mention, expect.anything()],
      ]);
      expect(afterList).toBeUndefined();
      expect(first).toEqual(success ? current : undefined);
      await expectCachedGroupMetadata(baileysCache, current);
      expect(sock.groupMetadata).toHaveBeenCalledTimes(success ? 1 : 2);
    } finally {
      await listener.close();
    }
  },
);

it.each([false, true])(
  "refreshes mentions after reconnect when another group changed during startup: %s",
  async (otherGroupChanged) => {
    const first = await startInboxMonitorWithBaileysCache();
    const { sock, baileysCache } = first;
    const previous = roster("Previous", "200001@lid");
    sock.ev.emit("groups.update", [previous]);
    await first.listener.close();

    const current = roster("Current", "300001@lid");
    const { events, publish } = prepareRoster(sock, current);
    const { listener } = await startInboxMonitor(async () => {}, {
      baileysGroupMetaCache: baileysCache.baileysGroupMetaCache,
    });
    const send = () => listener.sendMessage(current.id, "@+15550101002");
    try {
      await send();
      if (otherGroupChanged) {
        sock.ev.emit("group-participants.update", { id: "789-123@g.us" });
      }
      events.buffer();
      await publish();
      events.flush();
      await send();
      expect(sock.groupMetadata).not.toHaveBeenCalled();
      await expectCachedGroupMetadata(baileysCache, current);
      expect(sock.sendMessage.mock.calls).toEqual([
        [current.id, { text: "@200001", mentions: ["200001@lid"] }, expect.anything()],
        [current.id, { text: "@300001", mentions: ["300001@lid"] }, expect.anything()],
      ]);
    } finally {
      events.destroy();
      await listener.close();
    }
  },
);
