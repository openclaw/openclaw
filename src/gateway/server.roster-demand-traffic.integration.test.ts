import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import { flushPendingSessionsChangedEvents } from "./server-methods/session-change-event.js";
import * as wsTransport from "./server/ws-transport.js";
import { waitForTestChatRun } from "./test-helpers.e2e.js";

type Receipt = { event: string; reason: string; key: string; json: number; framed?: number };
const turnChanges = new Set([
  "participants",
  "agent.input.queued",
  "agent.input.settled",
  "agent.run.started",
  "placement",
  "start",
  "model",
  "end",
]);

it("keeps off-chat activity out of idle rosters without withholding watched, exact, legacy or revocation events", async ({
  signal,
}) => {
  const clients = new Map<
    string,
    { frames: Receipt[]; extensions: string; readBytes: () => number }
  >();
  const create = wsTransport.createGatewayWebSocketTransport;
  using capture = vi
    .spyOn(wsTransport, "createGatewayWebSocketTransport")
    .mockImplementation((ws, stream, codec) => {
      const transport = create(ws, stream, codec);
      const frames: Receipt[] = [];
      transport.on("message", (data) => {
        const req = JSON.parse(
          Buffer.isBuffer(data)
            ? data.toString()
            : Buffer.from(
                Array.isArray(data) ? Buffer.concat(data) : new Uint8Array(data),
              ).toString(),
        );
        if (
          req.method === "sessions.list" &&
          typeof req.params?.search === "string" &&
          req.params.search.startsWith("census:")
        ) {
          clients.set(req.params.search, {
            frames,
            extensions: ws.extensions,
            readBytes: () => stream.bytesRead,
          });
        }
      });
      const send = transport.send.bind(transport);
      transport.send = (
        frame,
        options?: { binary: false } | ((error?: Error) => void),
        callback?: (error?: Error) => void,
      ) => {
        const done = typeof options === "function" ? options : callback;
        const bytes =
          typeof frame === "string" ? send(frame, done) : send(frame, { binary: false }, done);
        const text = String(frame);
        const obj = JSON.parse(text);
        if (
          obj.type === "res" ||
          obj.event === "session.message" ||
          obj.event === "sessions.changed"
        ) {
          const json = Buffer.byteLength(text);
          const payloadBytes = typeof bytes === "number" ? bytes : ws.extensions ? undefined : json;
          frames.push({
            event: obj.event ?? "res",
            key: obj.payload?.sessionKey ?? "",
            reason: obj.payload?.reason ?? obj.payload?.phase ?? "",
            json,
            framed:
              payloadBytes === undefined
                ? undefined
                : payloadBytes + (payloadBytes < 126 ? 2 : payloadBytes < 65536 ? 4 : 10),
          });
        }
        return bytes;
      };
      return transport;
    });
  void capture;
  await withInvitedGuestGateway(signal, async (fixture) => {
    const { gateway, sender, invited, carol } = fixture;
    const keys = [0, 1, 2].map((i) => "agent:main:census-" + i);
    const unrelated = "agent:main:census-selected";
    const first = keys[0]!;
    const rpc = { signal };
    const list = { agentId: "main", rowMode: "sidebar", limit: 10 };
    const membership = (action: string, key: string) =>
      sender.request(
        "session.members." + action,
        { sessionKey: key, agentId: "main", identityId: carol.id },
        rpc,
      );
    for (const key of [...keys, unrelated]) {
      await sender.request(
        "sessions.create",
        { key, agentId: "main", label: key, visibility: "shared" },
        rpc,
      );
    }
    await expect(
      invited.request("sessions.messages.subscribe", { key: first }, rpc),
    ).rejects.toThrow();
    for (const key of [...keys, unrelated]) {
      await membership("add", key);
    }
    const peers = {
      broad: await fixture.connectMember("carol", "broad"),
      idle: invited,
      watched: await fixture.connectMember("carol", "watched"),
      exact: await fixture.connectMember("carol", "exact"),
      selected: await fixture.connectMember("carol", "selected"),
      denied: gateway.client,
    };
    for (const [name, peer] of Object.entries(peers)) {
      await peer.request("sessions.list", { ...list, search: "census:" + name }, rpc);
      if (name !== "selected") {
        await peer.request(
          "sessions.subscribe",
          name === "broad"
            ? {}
            : { eventSessionKeys: name === "watched" || name === "denied" ? [first] : [] },
          rpc,
        );
      }
    }
    await peers.exact.request("sessions.messages.subscribe", { key: first }, rpc);
    await peers.selected.request("sessions.messages.subscribe", { key: unrelated }, rpc);
    const rec = (name: string) => expectDefined(clients.get("census:" + name), name);
    const fence = async () => {
      await flushPendingSessionsChangedEvents();
      for (const peer of Object.values(peers)) {
        await peer.request("sessions.list", list, rpc);
      }
    };
    const turn = async (key: string, id: string) => {
      await sender.request(
        "chat.send",
        { sessionKey: key, agentId: "main", message: "Reply to " + id, idempotencyKey: id },
        rpc,
      );
      expect(await waitForTestChatRun(sender, id, signal)).toMatchObject({ status: "ok" });
    };
    await fence();
    for (const c of clients.values()) {
      c.frames.length = 0;
    }
    const start = performance.now();
    await Promise.all(keys.map((key, i) => turn(key, "census-turn-" + i)));
    await fence();
    const elapsedMs = Math.round(performance.now() - start);
    const eligible = (name: string) =>
      rec(name).frames.filter(
        (f) =>
          keys.includes(f.key) &&
          (f.event === "session.message" ||
            (f.event === "sessions.changed" && turnChanges.has(f.reason))),
      );
    for (const name of ["idle", "selected", "denied"]) {
      expect(eligible(name)).toEqual([]);
    }
    for (const name of ["broad", "watched", "exact"]) {
      for (const family of ["sessions.changed", "session.message"]) {
        expect(eligible(name).some((f) => f.event === family && f.key === first)).toBe(true);
      }
      if (name !== "broad") {
        expect(eligible(name).every((f) => f.key === first)).toBe(true);
      }
    }
    const census = Object.fromEntries(
      Object.keys(peers).map((name) => {
        const tally: Record<string, [number, number, number | null]> = {};
        for (const f of eligible(name)) {
          const t = (tally[f.reason || f.event] ??= [0, 0, 0]);
          t[0]++;
          t[1] += f.json;
          t[2] = f.framed === undefined || t[2] === null ? null : t[2] + f.framed;
        }
        return [name, { extensions: rec(name).extensions, tally }];
      }),
    );
    const refetch = async (name: "broad" | "idle") => {
      if (!eligible(name).some((f) => f.event === "sessions.changed")) {
        return { requests: 0, responses: 0 };
      }
      const c = rec(name);
      const read = c.readBytes();
      const offset = c.frames.length;
      await peers[name].request("sessions.list", list, rpc);
      const responses = c.frames.slice(offset).filter((f) => f.event === "res");
      expect(responses).toHaveLength(1);
      return {
        requests: 1,
        responses: responses.length,
        clientStreamBytes: c.readBytes() - read,
        responseJson: responses[0]!.json,
        responseFramed: responses[0]!.framed,
      };
    };
    console.info(
      "roster activity census",
      JSON.stringify({
        census,
        elapsedMs,
        modeledRefetch: { broad: await refetch("broad"), idle: await refetch("idle") },
      }),
    );
    expect(
      await peers.exact.request("chat.history", { sessionKey: first, agentId: "main" }, rpc),
    ).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({ role: "user" }),
        expect.objectContaining({ role: "assistant" }),
      ]),
    });
    const before = rec("idle").frames.length;
    const replay = await peers.broad.request<{
      list: { sessions: { key: string }[]; rowsRevision: string };
    }>("sessions.subscribe", list, rpc);
    expect(replay.list.sessions.map((r) => r.key)).toContain(first);
    await membership("remove", first);
    await fence();
    expect(
      rec("idle")
        .frames.slice(before)
        .some((f) => f.event === "sessions.changed" && f.reason === "sharing" && !f.key),
    ).toBe(true);
    for (const c of clients.values()) {
      c.frames.length = 0;
    }
    await turn(first, "census-revoked");
    await fence();
    for (const name of Object.keys(peers)) {
      expect(eligible(name)).toEqual([]);
    }
    await expect(
      peers.watched.request("chat.history", { sessionKey: first, agentId: "main" }, rpc),
    ).rejects.toThrow();
    await peers.broad.stopAndWait();
    const reopened = await fixture.connectMember("carol", "broad");
    const legacy = await reopened.request<{ list: { sessions: { key: string }[] } }>(
      "sessions.subscribe",
      list,
      rpc,
    );
    expect(legacy.list.sessions.map((r) => r.key)).not.toContain(first);
    expect(legacy.list.sessions.map((r) => r.key)).toContain(unrelated);
    const resume = { ...list, ifRowsRevision: "delta:" + replay.list.rowsRevision };
    const restored = await reopened.request<{
      list: {
        sessions: { key: string }[];
        rowsUnchanged?: boolean;
        rowsDelta?: { baseRevision: string; order: number[] };
      };
    }>("sessions.subscribe", resume, rpc);
    const delta = restored.list.rowsDelta;
    const rows = delta
      ? [...replay.list.sessions, ...restored.list.sessions]
      : restored.list.sessions;
    if (delta) {
      expect(delta.baseRevision).toBe(replay.list.rowsRevision);
    }
    expect(restored.list.rowsUnchanged).not.toBe(true);
    expect((delta ? delta.order.map((i) => rows[i]!) : rows).map((r) => r.key)).toEqual(
      legacy.list.sessions.map((r) => r.key),
    );
    const otherProfile = await fixture.connectMember("dave", "changed-profile");
    const other = await otherProfile.request<{
      list: { sessions: { key: string }[]; rowsUnchanged?: boolean; rowsDelta?: unknown };
    }>("sessions.subscribe", { ...resume, eventSessionKeys: [unrelated] }, rpc);
    expect(other.list.rowsUnchanged).not.toBe(true);
    expect(other.list.rowsDelta).toBeUndefined();
    expect(other.list.sessions.map((r) => r.key)).not.toContain(unrelated);
    await otherProfile.request("sessions.list", { ...list, search: "census:other" }, rpc);
    await reopened.request("sessions.list", { ...list, search: "census:reopened" }, rpc);
    await peers.watched.stopAndWait();
    const rewatch = await fixture.connectMember("carol", "watched");
    await rewatch.request("sessions.subscribe", { eventSessionKeys: [unrelated] }, rpc);
    await rewatch.request("sessions.list", { ...list, search: "census:watched" }, rpc);
    await turn(unrelated, "census-foreground");
    await flushPendingSessionsChangedEvents();
    for (const peer of [reopened, rewatch, peers.selected, otherProfile]) {
      await peer.request("sessions.list", list, rpc);
    }
    for (const name of ["reopened", "watched", "selected"]) {
      expect(
        rec(name).frames.some((f) => f.key === unrelated && f.event === "session.message"),
      ).toBe(true);
    }
    expect(rec("other").frames.some((f) => f.key === unrelated)).toBe(false);

    const stillVisible = keys[1]!;
    type History = { messages: Array<{ role: string; __openclaw?: { id?: string } }> };
    const identities = ({ messages }: History) =>
      messages
        .filter((message) => message.role === "user" || message.role === "assistant")
        .map(({ __openclaw: metadata }) => expectDefined(metadata?.id, "persisted message ID"));
    await rewatch.request("sessions.subscribe", { eventSessionKeys: [stillVisible] }, rpc);
    const sinceSwitch = rec("watched").frames.length;
    await Promise.all([turn(unrelated, "off-chat"), turn(stillVisible, "on-chat")]);
    await flushPendingSessionsChangedEvents();
    await rewatch.request("sessions.list", list, rpc);
    const switchFrames = rec("watched").frames.slice(sinceSwitch);
    for (const f of switchFrames) {
      if (
        f.event === "session.message" ||
        (f.event === "sessions.changed" && turnChanges.has(f.reason))
      ) {
        expect(f.key).not.toBe(unrelated);
      }
    }
    expect(switchFrames.some((f) => f.key === stillVisible && f.event === "session.message")).toBe(
      true,
    );
    await rewatch.stopAndWait();
    await turn(unrelated, "while-disconnected");
    const returned = await fixture.connectMember("carol", "watched");
    await returned.request("sessions.subscribe", { eventSessionKeys: [stillVisible] }, rpc);
    await returned.request("sessions.subscribe", { eventSessionKeys: [unrelated] }, rpc);
    const initial = await returned.request<{ initialHistory: { ok: boolean; payload: History } }>(
      "sessions.messages.subscribe",
      { key: unrelated, initialHistory: { limit: 80 } },
      rpc,
    );
    expect(initial.initialHistory.ok).toBe(true);
    const recovered = identities(initial.initialHistory.payload);
    expect(recovered).toHaveLength(6);
    expect(new Set(recovered).size).toBe(6);
    expect(recovered).toEqual(
      identities(
        await reopened.request<History>(
          "chat.history",
          { sessionKey: unrelated, agentId: "main" },
          rpc,
        ),
      ),
    );
    expect(
      rec("idle").frames.some((f) => f.key === unrelated && f.event === "session.message"),
    ).toBe(false);
  });
});
