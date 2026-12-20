import { DEFAULT_CONNECTION_CONFIG, makeEventBuffer, type GroupMetadata } from "baileys";
import { expect, it, vi } from "vitest";
import {
  expectCachedGroupMetadata,
  installStreamsInboundMessageHooks,
  startInboxMonitorWithBaileysCache,
} from "./monitor-inbox.streams-inbound-messages.test-support.js";
import { getSock, startInboxMonitor } from "./monitor-inbox.test-harness.js";

installStreamsInboundMessageHooks();

function roster(subject: string, lid: string): GroupMetadata {
  return {
    id: "123-456@g.us",
    subject,
    owner: undefined,
    participants: [{ id: "15550101002@s.whatsapp.net", lid }],
  };
}

it.each(["succeeds", "fails"])(
  "mentions the updated participant on both sends when an older lookup %s",
  async (outcome) => {
    const { listener, sock, baileysCache } = await startInboxMonitorWithBaileysCache();
    const lookup = Promise.withResolvers<GroupMetadata>();
    sock.groupMetadata.mockReturnValueOnce(lookup.promise);

    const current = roster("Current", "300001@lid");
    const send = () => listener.sendMessage(current.id, "@+15550101002");
    try {
      const pending = send();
      await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledWith(current.id));
      sock.ev.emit("groups.update", [structuredClone(current)]);
      if (outcome === "succeeds") {
        lookup.resolve(roster("Former", "200001@lid"));
      } else {
        lookup.reject(new Error("unavailable"));
      }
      await pending;
      await expectCachedGroupMetadata(baileysCache, current);
      await send();
      await expectCachedGroupMetadata(baileysCache, current);
      expect(sock.groupMetadata).toHaveBeenCalledOnce();
      const payload = { text: "@300001", mentions: ["300001@lid"] };
      expect(sock.sendMessage.mock.calls).toEqual([
        [current.id, payload, expect.anything()],
        [current.id, payload, expect.anything()],
      ]);
    } finally {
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
    expect(sock.sendMessage.mock.calls).toEqual([
      [current.id, { text: "@200001", mentions: ["200001@lid"] }, expect.anything()],
      [current.id, { text: "@300001", mentions: ["300001@lid"] }, expect.anything()],
    ]);
  } finally {
    await listener.close();
  }
});

function bufferStartupRoster(sock: ReturnType<typeof getSock>, group: GroupMetadata) {
  const events = makeEventBuffer(DEFAULT_CONNECTION_CONFIG.logger);
  sock.ev.isBuffering = () => events.isBuffering();
  const forwardRoster = vi.fn((updates: Partial<GroupMetadata>[]) =>
    sock.ev.emit("groups.update", updates),
  );
  events.on("groups.update", forwardRoster);
  events.on("group-participants.update", (update) =>
    sock.ev.emit("group-participants.update", update),
  );
  events.buffer();
  const hydration = Promise.withResolvers<Record<string, GroupMetadata>>();
  sock.groupFetchAllParticipating.mockReturnValueOnce(hydration.promise);
  function queueRoster() {
    events.emit("groups.update", [group]);
    hydration.resolve({ [group.id]: group });
    return hydration.promise;
  }
  return { events, forwardRoster, queueRoster };
}

it.each([
  ["add", "after hydration"],
  ["remove", "after hydration"],
  ["remove", "during hydration"],
  ["remove", "after another group invalidates hydration"],
] as const)("ignores a buffered startup roster for a participant %s %s", async (action, timing) => {
  const sock = getSock();
  const member = { id: "15550101002@s.whatsapp.net", lid: "300001@lid" };
  const other = { id: "15550101003@s.whatsapp.net" };
  const group = (present: boolean): GroupMetadata => ({
    id: "123-456@g.us",
    subject: "Team",
    owner: undefined,
    participants: present ? [other, member] : [other],
  });
  const startup = group(action === "remove");
  const live = group(action === "add");
  const { events, forwardRoster, queueRoster } = bufferStartupRoster(sock, startup);
  const { listener, baileysCache } = await startInboxMonitorWithBaileysCache();
  const lookup = Promise.withResolvers<GroupMetadata>();
  sock.groupMetadata.mockReturnValueOnce(lookup.promise);
  const send = () => listener.sendMessage(live.id, "@+15550101002");
  const cached = () => baileysCache.socketOptions.cachedGroupMetadata(live.id);
  try {
    if (timing === "after another group invalidates hydration") {
      sock.ev.emit("group-participants.update", { id: "789-123@g.us" });
    }
    const hydration = queueRoster();
    if (timing !== "during hydration") {
      await hydration;
    }
    if (timing === "after hydration") {
      await expectCachedGroupMetadata(baileysCache, startup);
    } else {
      expect(baileysCache.baileysGroupMetaCache.has(live.id)).toBe(false);
    }
    events.emit("group-participants.update", {
      id: live.id,
      author: other.id,
      participants: [member],
      action,
    });
    await expect(cached()).resolves.toBeUndefined();
    const pending = send();
    await vi.waitFor(() => expect(sock.groupMetadata).toHaveBeenCalledWith(live.id));
    expect(forwardRoster).not.toHaveBeenCalled();
    events.flush();
    expect(forwardRoster).toHaveBeenCalledWith([startup]);
    const afterFlush = await cached();
    lookup.resolve(structuredClone(live));
    await pending;
    const afterFirst = await cached();
    await send();
    expect(sock.groupMetadata).toHaveBeenCalledOnce();
    const payload =
      action === "add" ? { text: "@300001", mentions: ["300001@lid"] } : { text: "@+15550101002" };
    expect(sock.sendMessage.mock.calls).toEqual([
      [live.id, payload, expect.anything()],
      [live.id, payload, expect.anything()],
    ]);
    expect(afterFlush).toBeUndefined();
    expect(afterFirst).toMatchObject(live);
    await expectCachedGroupMetadata(baileysCache, live);

    events.emit("groups.update", [structuredClone(startup)]);
    await expectCachedGroupMetadata(baileysCache, startup);
  } finally {
    events.destroy();
    await listener.close();
  }
});

it.each([false, true])(
  "refreshes mentions after reconnect when another group changed during startup: %s",
  async (otherGroupChanged) => {
    const first = await startInboxMonitorWithBaileysCache();
    const { sock, baileysCache } = first;
    const previous = roster("Previous", "200001@lid");
    sock.ev.emit("groups.update", [previous]);
    await first.listener.close();

    const current = roster("Current", "300001@lid");
    const { events, queueRoster } = bufferStartupRoster(sock, current);
    const { listener } = await startInboxMonitor(async () => {}, {
      baileysGroupMetaCache: baileysCache.baileysGroupMetaCache,
    });
    const send = () => listener.sendMessage(current.id, "@+15550101002");
    try {
      await send();
      if (otherGroupChanged) {
        sock.ev.emit("group-participants.update", { id: "789-123@g.us" });
      }
      await queueRoster();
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
