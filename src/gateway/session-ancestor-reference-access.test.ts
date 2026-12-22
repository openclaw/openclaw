import { afterEach, expect, it, vi } from "vitest";
import { GatewaySessionRowEvents } from "../../ui/src/api/gateway-session-row-events.js";
import { resolveSessionStorePathCore } from "../config/sessions.js";
import {
  deleteSessionEntryLifecycle,
  loadSessionEntry,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createGatewayConnectionState } from "./server-connection-state.js";
import {
  emitSessionsChanged,
  flushPendingSessionsChangedEvents,
} from "./server-methods/session-change-event.js";
import {
  initializeSessionReadContext,
  listSessions,
  requestContext,
} from "./server-methods/sessions-read-cache.test-support.js";
import { callSessionSharingHandler } from "./server-methods/sessions-sharing.test-support.js";
import { createSessionRowEventPeer } from "./session-row-event.test-support.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import { rolePolicyConfig } from "./session-sharing.test-utils.js";

const PARENT = "agent:main:refaccess-parent";
const CHILD = "agent:main:refaccess-child";
const TITLE = "Synthetic Parent Title Q7";

type Row = Record<string, unknown>;
type Kind = "ref" | "full" | "patch" | "none";

afterEach(() => vi.restoreAllMocks());

async function setup(parentVisibility: "draft" | "shared", deltas: boolean, loseRole?: string) {
  const now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const [owner, lose, keep] = ["owner", "lose", "keep"].map((name) =>
    ensureProfileForEmail(`${name}@refaccess.test`),
  );
  if (loseRole) {
    setUserProfileRole(lose!.id, loseRole);
  }
  const cfg = { ...rolePolicyConfig(), agents: { entries: { main: {} } } };
  const creator = { type: "human" as const, source: "profile" as const, id: owner!.id };
  const parentScope = { agentId: "main", sessionKey: PARENT };
  replaceSessionEntrySync(parentScope, {
    sessionId: PARENT,
    updatedAt: now - 100,
    createdActor: creator,
    visibility: parentVisibility,
    label: TITLE,
  });
  replaceSessionEntrySync(
    { agentId: "main", sessionKey: CHILD },
    {
      sessionId: CHILD,
      updatedAt: now - 100,
      createdActor: creator,
      visibility: "shared",
      parentSessionKey: PARENT,
      label: "Synthetic child",
    },
  );
  const connection = createGatewayConnectionState({
    scheduler: createTestGatewayScheduler(),
    bootId: "refaccess",
    cfg,
  });
  const context = requestContext(cfg);
  context.broadcast = connection.broadcast;
  context.broadcastToConnIds = connection.broadcastToConnIds;
  context.getSessionEventSubscriberConnIds = connection.sessionEventSubscribers.getAll;
  context.forgetConnectionAncestors = connection.forgetConnectionAncestors;
  await initializeSessionReadContext(context);
  const projection = getSessionRowProjection(context)!;
  const detach = connection.attachSessionRowProjection(projection);
  const rpcClient = createSessionRowEventPeer(owner!, "refaccess-rpc", now).client;

  const addPeer = (profile: NonNullable<typeof lose>, connId: string) => {
    const peer = createSessionRowEventPeer(profile, connId, now);
    if (deltas) {
      peer.client.connect.caps = ["session-row-deltas", "session-event-field-refs"];
    }
    connection.clients.add(peer.client);
    connection.sessionEventSubscribers.subscribe(connId);
    return {
      ...peer,
      decoder: new GatewaySessionRowEvents(),
      held: new Map<string, Row>(),
      seen: 0,
    };
  };
  type Peer = ReturnType<typeof addPeer>;

  const read = (peer: Peer) => {
    const calls = peer.send.mock.calls.slice(peer.seen);
    peer.seen = peer.send.mock.calls.length;
    return calls.map((call) => {
      const raw = String(call[0]);
      const frame = JSON.parse(raw) as { event: string; payload: Row };
      let decoded: Row = frame.payload;
      if (deltas && (frame.event === "sessions.changed" || frame.event === "session.message")) {
        const result = peer.decoder.project(frame);
        expect(result.missingBaseline, `${peer.client.connId} baseline`).toBe(false);
        decoded = result.event.payload;
      }
      return { raw, event: frame.event, payload: frame.payload, decoded };
    });
  };
  type Frame = ReturnType<typeof read>[number];

  const parentOf = (peer: Peer, frame: Frame) => {
    const wire = ((frame.payload.ancestorSessions as Row[] | undefined) ?? []).find(
      (row) => row.key === PARENT,
    );
    const ref = ((frame.payload.ancestorSessionRefs as Row[] | undefined) ?? []).find(
      (row) => row.key === PARENT,
    );
    const kind: Kind = ref
      ? "ref"
      : !wire
        ? "none"
        : deltas
          ? "full" in wire
            ? "full"
            : "patch"
          : "full";
    let row: Row | undefined;
    if (deltas) {
      row = ((frame.decoded.ancestorSessions as Row[] | undefined) ?? []).find(
        (candidate) => candidate.key === PARENT,
      );
    } else if (wire) {
      row = wire;
      peer.held.set(PARENT, wire);
    } else if (ref) {
      const held = peer.held.get(PARENT);
      expect(held?.ancestorRevision, "non-delta reference matches the held row").toBe(ref.revision);
      row = held && { ...held, snapshotAt: ref.snapshotAt };
    }
    return { kind, row };
  };

  const isChildFrame = (frame: Frame) =>
    frame.event === "sessions.changed" &&
    (frame.payload.sessionKey === CHILD || frame.payload.key === CHILD);

  const publishChild = async () => {
    emitSessionsChanged(context, { sessionKey: CHILD, reason: "patch" });
    await flushPendingSessionsChangedEvents(context);
  };

  const step = async (...peers: Peer[]) => {
    await publishChild();
    return peers.map((peer) => {
      const frames = read(peer).filter(isChildFrame);
      expect(frames.length, `${peer.client.connId} child frames`).toBe(1);
      return Object.assign(parentOf(peer, frames[0]!), { frame: frames[0]! });
    });
  };

  const holdReference = async (...peers: Peer[]) => {
    const sawRow = new Set<Peer>();
    let last: Awaited<ReturnType<typeof step>> = [];
    for (let i = 0; i < 4; i++) {
      last = await step(...peers);
      last.forEach((entry, index) => {
        if (entry.kind === "full" && entry.row?.label === TITLE) {
          sawRow.add(peers[index]!);
        }
      });
      if (last.every((entry) => entry.kind === "ref")) {
        break;
      }
    }
    expect(peers.map((peer) => sawRow.has(peer))).toEqual(peers.map(() => true));
    expect(last.map((entry) => entry.kind)).toEqual(peers.map(() => "ref"));
    for (const entry of last) {
      expect(entry.row?.label).toBe(TITLE);
    }
  };

  const share = async (
    method: "session.members.add" | "session.members.remove" | "session.visibility.set",
    params: Row,
    sessionKey = PARENT,
  ) => {
    const responses = await callSessionSharingHandler(
      method,
      { sessionKey, agentId: "main", ...params },
      context,
      rpcClient,
    );
    expect(responses[0]?.[0], `${method} ${JSON.stringify(responses[0]?.[2] ?? null)}`).toBe(true);
    await flushPendingSessionsChangedEvents(context);
  };

  const writeParent = async (patch: Row) => {
    replaceSessionEntrySync(parentScope, { ...loadSessionEntry(parentScope)!, ...patch });
    await flushPendingSessionsChangedEvents(context);
  };

  return {
    owner: owner!,
    lose: lose!,
    keep: keep!,
    parentScope,
    addPeer,
    read,
    step,
    publishChild,
    holdReference,
    share,
    writeParent,
    connection,
    context,
    list: async (profile: NonNullable<typeof lose>) => {
      const { client } = createSessionRowEventPeer(profile, `refaccess-list-${profile.id}`, now);
      const result = await listSessions({ client, context, request: {} });
      return result.sessions;
    },
    dispose: async () => {
      detach();
      await connection.mentionInbox.dispose();
      projection.dispose();
    },
  };
}

const ACCESS_CASES = [
  { change: "parent made private", deltas: false },
  { change: "parent made private", deltas: true },
  { change: "member removed", deltas: false },
  { change: "member removed", deltas: true },
  { change: "row made private", deltas: false },
  { change: "row made private", deltas: true },
] as const;

it.each(ACCESS_CASES)(
  "a viewer who loses access to a held parent receives nothing of it while access is off, and a fresh parent once access returns ($change, row deltas: $deltas)",
  async ({ change, deltas }) => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const memberCase = change === "member removed";
      const f = await setup("shared", deltas, memberCase ? "invited" : undefined);
      try {
        if (memberCase) {
          await f.share("session.members.add", { identityId: f.lose.id }, CHILD);
          await f.share("session.members.add", { identityId: f.lose.id });
        }
        const lose = f.addPeer(f.lose, "refaccess-lose");
        const keep = f.addPeer(f.owner, "refaccess-keep");
        await f.holdReference(lose, keep);

        if (memberCase) {
          await f.share("session.members.remove", { identityId: f.lose.id });
        } else if (change === "parent made private") {
          await f.share("session.visibility.set", { visibility: "draft" });
        } else {
          await f.writeParent({ visibility: "draft" });
        }
        for (const frame of f.read(lose)) {
          expect(frame.raw, `revocation frame ${frame.event}`).not.toContain(TITLE);
        }
        f.read(keep);
        expect((await f.list(f.lose)).some((row) => row.key === PARENT)).toBe(false);

        for (let i = 0; i < 2; i++) {
          const [lost, kept] = await f.step(lose, keep);
          expect(lost!.kind).toBe("none");
          expect(lost!.frame.raw).not.toContain(TITLE);
          for (const field of ["ancestorSessions", "ancestorSessionRefs"]) {
            const rows = (lost!.frame.payload[field] as Row[] | undefined) ?? [];
            expect(
              rows.some((row) => row.key === PARENT),
              field,
            ).toBe(false);
          }
          expect(kept!.row?.label).toBe(TITLE);
          if (change !== "member removed") {
            expect(kept!.row?.visibility).toBe("draft");
          }
          if (i === 1) {
            expect(kept!.kind).toBe("ref");
          }
        }

        if (memberCase) {
          await f.share("session.members.add", { identityId: f.lose.id });
        } else if (change === "parent made private") {
          await f.share("session.visibility.set", { visibility: "shared" });
        } else {
          await f.writeParent({ visibility: "shared" });
        }
        f.read(lose);
        f.read(keep);
        const [restored, kept] = await f.step(lose, keep);
        expect(deltas ? ["full", "patch"] : ["full"]).toContain(restored!.kind);
        expect(restored!.row?.label).toBe(TITLE);
        expect(restored!.row?.visibility).toBe("shared");
        expect(kept!.row?.label).toBe(TITLE);
        const [again] = await f.step(lose, keep);
        expect(again!.kind).toBe("ref");
        expect(again!.row?.label).toBe(TITLE);
        expect(again!.row?.visibility).toBe("shared");
      } finally {
        await f.dispose();
      }
    });
  },
);

it("after a parent is deleted, its row-delta viewers receive nothing of it, and a recreated identical parent arrives in full, not as a patch", async () => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const f = await setup("shared", true);
    try {
      const a = f.addPeer(f.lose, "refaccess-a");
      const b = f.addPeer(f.keep, "refaccess-b");
      await f.holdReference(a, b);
      const before = loadSessionEntry(f.parentScope)!;
      await deleteSessionEntryLifecycle({
        agentId: "main",
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
        target: { canonicalKey: PARENT, storeKeys: [PARENT] },
        archiveTranscript: false,
      });
      emitSessionsChanged(f.context, { sessionKey: PARENT, agentId: "main", reason: "delete" });
      emitSessionsChanged(f.context, { reason: "delete" }, { preparedPublication: true });
      await flushPendingSessionsChangedEvents(f.context);
      f.read(a);
      f.read(b);
      for (const entry of await f.step(a, b)) {
        expect(entry.kind).toBe("none");
        expect(entry.frame.raw).not.toContain(TITLE);
      }
      replaceSessionEntrySync(f.parentScope, before);
      await flushPendingSessionsChangedEvents(f.context);
      f.read(a);
      f.read(b);
      const results = await f.step(a, b);
      expect(results.map((entry) => entry.kind)).toEqual(["full", "full"]);
      for (const entry of results) {
        expect(entry.row?.label).toBe(TITLE);
      }
    } finally {
      await f.dispose();
    }
  });
});
