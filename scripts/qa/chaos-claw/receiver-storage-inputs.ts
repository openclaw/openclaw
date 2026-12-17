import { createHash } from "node:crypto";
import { buildQaTarget, type QaBusStateSnapshot } from "openclaw/plugin-sdk/qa-channel-protocol";
import type { QaLabServerHandle } from "../../../extensions/qa-lab/src/lab-server.types.ts";
import type { captureOriginalPost, PostScope } from "./original-post-transport.ts";
import { observe, type Capture, type Interval } from "./storage-input-stamp.ts";
import type { Stamp, StoragePlan, StorageWindow } from "./storage-outcome.ts";

type Hold = NonNullable<QaLabServerHandle["storageReply"]>;
type Acceptance = NonNullable<ReturnType<Hold["observation"]>["acceptance"]>;
type Selection = Pick<StoragePlan, "attempt" | "account" | "room" | "nonce">;
type Mark = {
  id: string;
  account: string;
  room: string;
  nonce: string;
  cursor: number;
  digest: string;
  expectedWireHash: string;
  expectedWireBytes: number;
};
type Cut = { stamp: Stamp; cursor: number; events: number; continuous: boolean; marks: Mark[] };

// Canonicalize the entire JSON wire value, including extra properties. Discard content after hashing.
function bodyDigest(body: unknown) {
  const wire = JSON.stringify(body);
  if (!wire) throw new Error("Missing complete JSON envelope");
  const canonical = JSON.stringify(JSON.parse(wire), (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, (v as Record<string, unknown>)[k]]),
        )
      : v,
  );
  return createHash("sha256").update(canonical).digest("hex");
}
export function receiverPublications(
  plan: Selection,
  snap: Pick<QaBusStateSnapshot, "cursor" | "events">,
) {
  const marks: Mark[] = [];
  let continuous =
    Number.isSafeInteger(snap.cursor) && snap.cursor >= 0 && snap.cursor === snap.events.length;
  const ids = new Set<string>();
  snap.events.forEach((e, i) => {
    if (e.cursor !== i + 1) continuous = false;
    if (e.kind !== "outbound-message") return;
    const m = e.message;
    const room = buildQaTarget({
      chatType: m.conversation.kind,
      conversationId: m.conversation.id,
      threadId: m.threadId,
    });
    if (
      m.direction !== "outbound" ||
      e.accountId !== plan.account ||
      m.accountId !== e.accountId ||
      m.text !== plan.nonce ||
      room !== plan.room
    )
      return;
    if (!m.id || ids.has(m.id)) continuous = false; // two creation events with a colliding ID are ambiguous
    ids.add(m.id);
    const expected = JSON.stringify({ message: m }); // expected normal response, not a wire observation
    marks.push({
      id: m.id,
      account: m.accountId,
      room,
      nonce: plan.nonce,
      cursor: e.cursor,
      digest: bodyDigest({ message: m }),
      expectedWireHash: createHash("sha256").update(expected, "utf8").digest("hex"),
      expectedWireBytes: Buffer.byteLength(expected),
    });
  });
  return { cursor: snap.cursor, events: snap.events.length, continuous, marks };
}

// Optional independent original HTTP transport receipts. Neither is returned by hold.observation().
type ServerExchange = {
  attempt: string;
  ref: string;
  exchange: string;
  acceptanceRef: string;
  method: "POST";
  path: "/v1/outbound/message";
  epoch: string;
  cursor: number;
  messageId: string;
};
type ClientResponse = {
  attempt: string;
  ref: string;
  serverRef: string;
  exchange: string;
  method: "POST";
  path: "/v1/outbound/message";
  interval: Interval;
  statusCode: number;
  complete: boolean;
  decodedBody: unknown;
};
type Coverage = {
  attempt: string;
  epoch: string;
  beforeRef: string;
  afterRef: string;
  noResetRef: string;
};

type MountedBus = {
  state: Pick<QaLabServerHandle["state"], "getSnapshot">;
  storageReply?: Pick<Hold, "observation" | "destination">;
};
export function captureReceiverInputs(lab: MountedBus, p: Selection, cap: Capture) {
  // mounted handles in the same JS isolate, so acceptance.observedAtMs is on cap.nodeClock
  const { state, storageReply: hold } = lab;
  if (
    !hold ||
    hold.destination !== p.room ||
    p.attempt !== cap.attempt ||
    p.account !== "default" ||
    p.room !== "channel:qa-storage-" + p.attempt
  )
    throw new Error("Wrong mounted receiver/attempt");
  const cuts: Partial<Record<"before" | "after", Cut>> = {};

  let creation: { stamp: Stamp; a: Acceptance; mark: Mark } | undefined,
    release: StorageWindow["release"];
  let previousAbsence: number | undefined, lastPending: number | undefined;
  function read() {
    if (lab.state !== state || lab.storageReply !== hold) throw new Error("Receiver was replaced");
    const lo = performance.now(),
      selected = receiverPublications(p, state.getSnapshot()),
      hi = performance.now();
    const stamp = observe(
      cap,
      "receiver-creation-snapshot",
      "receiver",
      { clock: cap.nodeClock, lo, hi },
      selected,
    );
    if (!stamp) throw new Error("Missing retained receiver snapshot");
    if (selected.continuous && !selected.marks.length) previousAbsence = lo;
    return { ...selected, stamp };
  }
  function sample(cut: "before" | "after") {
    if (cuts[cut]) throw new Error("Duplicate receiver cut");
    const captured = read();
    cuts[cut] = captured;
    return captured.stamp.ref;
  }
  function observeHold() {
    if (lab.storageReply !== hold || lab.state !== state) throw new Error("Receiver was replaced");
    const lo = performance.now(),
      h = hold!.observation(),
      hi = performance.now();
    const a = h.acceptance;
    if (!h.decision) lastPending = lo;
    if (!a && !h.decision) read(); // optional genuinely fresh absence bound, never gate the ACK on a future failure
    if (a && !creation) {
      const cut = read();
      const hits = cut.marks.filter((m) => m.id === a.messageId && m.cursor === a.cursor);
      if (
        a.invocationId === p.attempt &&
        a.actionNonce === p.nonce &&
        a.direction === "outbound" &&
        a.accountId === p.account &&
        a.destination === p.room &&
        a.epoch &&
        cut.continuous &&
        hits.length === 1 &&
        previousAbsence !== undefined &&
        previousAbsence <= a.observedAtMs &&
        a.observedAtMs <= hi
      ) {
        const mark = hits[0];
        const stamp = observe(
          cap,
          "receiver-creation",
          "receiver",
          {
            clock: cap.nodeClock,
            lo: previousAbsence,
            hi: a.observedAtMs,
          },
          { acceptance: a, publication: mark, snapshotRef: cut.stamp.ref },
        );
        if (stamp) creation = { stamp, a, mark };
      }
    }
    // Receipt-object equality is the same boundary used by StorageReplyHold.controller.release.
    if (h.decision && creation && a === creation.a && !release && lastPending !== undefined) {
      const d = h.decision;
      const stamp = observe(
        cap,
        "actual-hold-decision",
        "receiver",
        { clock: cap.nodeClock, lo: lastPending, hi },
        { decision: d, acceptanceRef: creation.stamp.ref },
        [creation.stamp.ref],
      );
      if (stamp) release = { ...stamp, acceptanceRef: creation.stamp.ref, ...d };
    }
    // Expose this original locator while the hold is pending; do not wait here for release or HTTP.
    return { acceptanceRef: creation?.stamp.ref, epoch: a?.epoch, releaseRef: release?.ref };
  }
  function project(server?: ServerExchange, client?: ClientResponse, coverage?: Coverage) {
    const fields: Pick<
      StorageWindow,
      "accepted" | "release" | "busBefore" | "busAfter" | "busAck"
    > = {};
    const missing = new Set<string>();
    const { before, after } = cuts;
    const a = creation?.a;
    const uninterrupted = !!(
      a &&
      before &&
      after &&
      before.continuous &&
      after.continuous &&
      before.cursor < a.cursor &&
      a.cursor <= after.cursor &&
      !before.marks.length &&
      after.marks.some(
        (m) => m.cursor === a.cursor && m.id === a.messageId && m.digest === creation?.mark.digest,
      ) &&
      coverage?.attempt === p.attempt &&
      coverage.epoch === a.epoch &&
      coverage.beforeRef === before.stamp.ref &&
      coverage.afterRef === after.stamp.ref &&
      coverage.noResetRef
    );
    if (!uninterrupted)
      missing.add("receiver: complete before/after event range and independent no-reset coverage");
    for (const [name, cut] of [
      ["busBefore", before],
      ["busAfter", after],
    ] as const) {
      if (cut && a) {
        fields[name] = {
          ...cut.stamp,
          epoch: a.epoch,
          cursor: cut.cursor,
          complete: uninterrupted,
          messages: cut.marks.map(({ id, room, nonce, account }) => ({ id, room, nonce, account })),
        };
      }
    }
    if (
      creation &&
      a &&
      server?.attempt === p.attempt &&
      server.ref &&
      server.exchange &&
      server.method === "POST" &&
      server.path === "/v1/outbound/message" &&
      server.acceptanceRef === creation.stamp.ref &&
      server.epoch === a.epoch &&
      server.cursor === a.cursor &&
      server.messageId === a.messageId
    ) {
      fields.accepted = {
        ...creation.stamp,
        id: a.messageId,
        room: a.destination,
        account: a.accountId,
        nonce: a.actionNonce,
        direction: a.direction,
        epoch: a.epoch,
        cursor: a.cursor,
        exchange: server.exchange,
        messageDigest: creation.mark.digest,
      };
    } else
      missing.add(
        "accepted.exchange: original held server request/response lifetime not bound to this publication",
      );
    if (!creation) missing.add("receiver: acceptance and actual creation event not joined");
    if (release) fields.release = release;
    else missing.add("release: no retained hold decision bound to same acceptance object");
    missing.add("busAck: original raw transport pair not qualified");
    const serverRef = fields.accepted ? server?.ref : undefined;
    const httpDiagnostic = client
      ? { ref: client.ref, statusCode: client.statusCode, complete: client.complete }
      : undefined;
    return {
      fields,
      missing: [...missing],
      serverRef,
      httpDiagnostic,
      creation: creation && { ref: creation.stamp.ref, ...creation.mark, epoch: creation.a.epoch },
      observedCreationIds: [...new Set((after?.marks ?? []).map((m) => m.id))],
    };
  }
  function projectOriginal(
    transport: ReturnType<typeof captureOriginalPost>,
    scope: PostScope,
    coverage?: Coverage,
  ) {
    const base = project(undefined, undefined, coverage),
      a = creation?.a;
    if (!creation || !a || !release || release.kind !== "released" || !release.activationRef)
      return { ...base, http: { missing: "original acceptance/released decision unavailable" } };
    const serverRef = transport.releasedServer(
      a,
      a.messageId,
      a.epoch,
      a.cursor,
      release.activationRef,
    );
    if (!serverRef) return { ...base, http: { missing: "no unique original server response" } };
    const bound = project(
      {
        attempt: p.attempt,
        ref: serverRef,
        exchange: serverRef,
        acceptanceRef: creation.stamp.ref,
        method: "POST",
        path: "/v1/outbound/message",
        epoch: a.epoch,
        cursor: a.cursor,
        messageId: a.messageId,
      },
      undefined,
      coverage,
    );
    if (!bound.fields.accepted) return { ...bound, http: { missing: "creation binding failed" } };
    const matched = transport.match(
      scope,
      a,
      a.messageId,
      a.epoch,
      a.cursor,
      release.activationRef,
      { hash: creation.mark.expectedWireHash, n: creation.mark.expectedWireBytes },
    );
    if (!matched.ok)
      return { ...bound, http: matched, missing: [...bound.missing, matched.missing] };
    bound.fields.busAck = {
      ...matched.ack,
      follows: [release.ref],
      acceptanceRef: creation.stamp.ref,
      releaseRef: release.ref,
      exchange: matched.serverRef,
      status: matched.originalStatus,
      messageId: matched.messageId,
      // Keep the oracle's canonical digest only after exact expected/emitted/received byte equality.
      messageDigest: creation.mark.digest,
    };
    return {
      ...bound,
      missing: bound.missing.filter((m) => !m.startsWith("busAck:")),
      http: matched,
    };
  }
  return { sample, observeHold, project, projectOriginal };
}
