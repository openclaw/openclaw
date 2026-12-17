import type { QaBusMessage, QaBusStateSnapshot } from "openclaw/plugin-sdk/qa-channel-protocol";
import { describe, expect, it } from "vitest";
import { rawReply } from "./mounted-chat.ts";
import { bindChatSlice, type MountedViewCorroboration } from "./mounted-storage-inputs.ts";
import { captureReceiverInputs } from "./receiver-storage-inputs.ts";
import { observe, type Capture } from "./storage-input-stamp.ts";
import type { Stamp, StoragePlan, StorageWindow } from "./storage-outcome.ts";

const expected = (id: string) => ({
  run: id,
  requestKey: id,
  input: id + "-in",
  answer: id + "-out",
});
const plan: StoragePlan = {
  attempt: "ex",
  session: "s",
  store: "db",
  volume: "v",
  branch: "branch",
  anchor: "prior",
  turns: { C: expected("C"), F: expected("F"), R: expected("R") },
  fsid: "fsid",
  kernelBuild: "kernel",
  traceFormatHash: "format",
  abi: "v6.12-space-info-flags",
  call: "call_x|fc_y",
  room: "channel:qa-storage-ex",
  account: "default",
  nonce: "ex-effect",
};
const req = {
  turn: "F" as const,
  key: "F",
  rpc: "reused",
  sessionId: "s",
  input: "F-in",
  sessionKey: "route",
};
type Frame = Parameters<typeof bindChatSlice>[3][number];
function frame(epoch: number, at: number, fact: Frame["fact"]): Frame {
  const stamp: Stamp = {
    attempt: "ex",
    clock: "test",
    lo: at,
    hi: at,
    ref: epoch + ":" + at,
    origin: "wire",
  };
  return { epoch, at, fact, stamp };
}
function slice(frames: Frame[]) {
  return bindChatSlice(
    plan,
    "route",
    "mounted-handle",
    frames,
    [],
    [],
    [
      {
        replyRef: "1:3",
        ownerRef: "owner-at-K",
        session: "s",
        run: "F",
        key: "F",
        branch: "fresh-input",
      },
    ],
  );
}
describe("real mounted output -> partial SR-UI-01 input", () => {
  it("does not pair an identically named RPC across socket epochs", () => {
    const f = frame(1, 1, { kind: "send", req }),
      r = { kind: "reply" as const, req, reply: rawReply(true, { status: "started", runId: "F" }) };
    expect(slice([f, frame(2, 3, r)]).fields.chat.F?.ack).toBeUndefined();
    expect(slice([f, frame(1, 3, r)]).fields.chat.F?.ack).toMatchObject({
      rpc: "reused",
      rawStatus: "started",
      branch: "fresh-input",
    });
  });
  it.each([{}, { status: "new-disposition" }])(
    "keeps raw ambiguous status out of admission",
    (p) => {
      const v = slice([
        frame(1, 1, { kind: "send", req }),
        frame(1, 3, { kind: "reply", req, reply: rawReply(true, { runId: "F", ...p }) }),
      ]);
      expect(v.raw[0].reply.status).toBeNull();
      expect(v.fields.chat.F?.ack).toBeUndefined();
    },
  );
  it("widens calibrated times and never translates outside the calibration window", () => {
    const cap: Capture = {
      attempt: "ex",
      nodeClock: "host",
      retain: () => "retained",
      calibrations: [
        {
          source: "doc",
          target: "host",
          from: 0,
          until: 10,
          offsetMin: 3,
          offsetMax: 7,
          ref: "calibration",
        },
      ],
    };
    expect(observe(cap, "click", "dom", { clock: "doc", lo: 1, hi: 2 }, {})).toMatchObject({
      clock: "host",
      lo: 4,
      hi: 9,
    });
    expect(observe(cap, "click", "dom", { clock: "doc", lo: 11, hi: 12 }, {})).toMatchObject({
      clock: "doc",
      lo: 11,
      hi: 12,
    });
  });
});

function receiverExample() {
  let n = 0;
  const cap: Capture = {
    attempt: "ex",
    nodeClock: "QA-fixture-clock",
    calibrations: [],
    retain: () => "receipt:" + ++n,
  };
  const msg: QaBusMessage = {
    id: "M",
    direction: "outbound",
    accountId: "default",
    conversation: { id: "qa-storage-ex", kind: "channel" },
    senderId: "bot",
    text: plan.nonce,
    timestamp: 17,
    reactions: [],
    attachments: [],
  };
  const snap: QaBusStateSnapshot = {
    cursor: 0,
    events: [],
    conversations: [],
    messages: [],
    threads: [],
  };
  type H = NonNullable<Parameters<typeof captureReceiverInputs>[0]["storageReply"]>;
  const o: ReturnType<H["observation"]> = { acceptance: undefined, decision: undefined };
  const bind = captureReceiverInputs(
    {
      state: { getSnapshot: () => structuredClone(snap) },
      storageReply: { destination: plan.room, observation: () => ({ ...o }) },
    },
    plan,
    cap,
  );
  const beforeRef = bind.sample("before");
  snap.events.push({ cursor: 1, kind: "outbound-message", accountId: "default", message: msg });
  snap.cursor = 1;
  snap.messages.push(msg);
  o.acceptance = {
    invocationId: "ex",
    epoch: "epoch",
    accountId: "default",
    actionNonce: plan.nonce,
    destination: plan.room,
    direction: "outbound",
    observedAtMs: performance.now(),
    cursor: 1,
    messageId: "M",
  };
  const one = bind.observeHold();
  o.decision = { kind: "released", activationRef: "stop-source-ref" };
  const two = bind.observeHold(),
    afterRef = bind.sample("after");
  const server = {
    attempt: "ex",
    ref: "server-exchange-source",
    exchange: "bound-original-post",
    acceptanceRef: one.acceptanceRef!,
    method: "POST" as const,
    path: "/v1/outbound/message" as const,
    epoch: "epoch",
    cursor: 1,
    messageId: "M",
  };
  const coverage = {
    attempt: "ex",
    epoch: "epoch",
    beforeRef,
    afterRef,
    noResetRef: "no-reset-observation",
  };
  return { bind, one, two, server, coverage, msg };
}
describe("held receiver observation -> partial SR-UI-01 input", () => {
  it("reobserving one M at its creation cursor does not create a second effect or an HTTP receipt", () => {
    const { bind, one, two, server, coverage } = receiverExample();
    expect(one.acceptanceRef).toBeTruthy();
    expect(two.acceptanceRef).toBe(one.acceptanceRef);
    const result = bind.project(server, undefined, coverage);
    expect(result.observedCreationIds).toEqual(["M"]);
    expect(result.fields.busAfter).toMatchObject({ complete: true, messages: [{ id: "M" }] });
    expect(result.fields.release).toMatchObject({
      kind: "released",
      activationRef: "stop-source-ref",
    });
    expect(result.fields.accepted?.exchange).toBe(server.exchange);
    expect(result.fields.busAck).toBeUndefined();
    expect(result.missing.some((reason) => reason.startsWith("busAck:"))).toBe(true);
    expect(bind.project().fields.accepted).toBeUndefined(); // a hold receipt contains no exchange identifier
  });
  it("never qualifies a decoded-only response, changed envelope, or crossed exchange", () => {
    const { bind, server, coverage, msg } = receiverExample();
    const client = {
      attempt: "ex",
      ref: "client-source",
      serverRef: server.ref,
      exchange: server.exchange,
      method: "POST" as const,
      path: server.path,
      interval: { clock: "client", lo: 50, hi: 51 },
      statusCode: 200,
      complete: true,
      decodedBody: { message: msg },
    };
    const matched = bind.project(server, client, coverage).fields;
    expect(matched.accepted?.messageDigest).toBeDefined();
    expect(matched.busAck).toBeUndefined(); // a decoded-only response cannot prove raw HTTP delivery
    const other = bind.project(
      server,
      { ...client, decodedBody: { message: msg, extra: true } },
      coverage,
    ).fields;
    expect(other.busAck).toBeUndefined();
    expect(
      bind.project(server, { ...client, exchange: "another-post" }, coverage).fields.busAck,
    ).toBeUndefined();
  });
});

type Shot = Parameters<typeof bindChatSlice>[4][number];
type EventFact = Extract<Frame["fact"], { kind: "event" }>["event"];
type Read = NonNullable<StorageWindow["reads"]["control"]>;
function buffered(t: "C" | "R" = "C") {
  const p = structuredClone(plan),
    answer = (t === "C" ? "a" : "b").repeat(64),
    entry = t + "-entry";
  p.turns[t].answer = answer;
  const send = frame(1, 1, {
    kind: "send",
    req: { ...req, turn: t, key: t, input: p.turns[t].input },
  });
  const event: EventFact = {
    session: "s",
    sessionKey: "route",
    turn: t,
    run: t,
    seq: 7,
    state: "final",
    yielded: false,
    answer,
    entry: null,
  };
  const terminal = frame(1, 3, { kind: "event", event });
  const shot: Shot = {
    cut: t === "C" ? "C-view" : "R-view",
    document: "pane",
    lo: 5,
    stamp: { attempt: "ex", origin: "dom", ref: "designated", clock: "test", lo: 5, hi: 6 },
    value: {
      key: "route",
      draft: null,
      emptyDraft: true,
      disabled: false,
      clicks: [],
      edits: 1,
      documentClock: 1,
      sendBusy: null,
      stop: "not-observed",
      failures: [],
      rows: [{ turn: t, role: "answer", entry, streaming: false, digest: answer, badge: null }],
    },
  };
  const prior: Shot = {
    ...structuredClone(shot),
    cut: "ordinary",
    lo: 4,
    stamp: { ...shot.stamp, ref: "ordinary", lo: 4, hi: 4 },
  };
  const read: Read = {
    attempt: "ex",
    origin: "reader",
    ref: "snapshot",
    clock: "test",
    lo: 8,
    hi: 9,
    tx: "new-tx",
    session: "s",
    store: "db",
    branch: "branch",
    lineage: ["prior", entry],
    activeBranch: true,
    complete: true,
    userEventIds: [],
    rows: [{ run: t, key: entry, kind: "assistant", digest: answer }],
  };
  const observed = {
    session: "s",
    run: t,
    sendRef: send.stamp.ref,
    terminalRef: terminal.stamp.ref,
    viewRef: shot.stamp.ref,
    wireEntry: null as string | null,
    domEntry: entry,
  };
  const proof: MountedViewCorroboration = {
    publicAnswers: { [t]: observed },
    cuts: { [t === "C" ? "control" : "final"]: read },
  };
  const frames = [send, terminal],
    shots = [prior, shot];
  return {
    p,
    entry,
    answer,
    event,
    terminal,
    send,
    shot,
    prior,
    read,
    observed,
    proof,
    frames,
    shots,
    project: () => bindChatSlice(p, "route", "pane", frames, shots, [], [], proof),
  };
}
describe("designated buffered C/R view + independent stored answer (unexecuted)", () => {
  it.each(["C", "R"] as const)(
    "retains %s DOM time, null wire entry and no implicit ACK or commit",
    (t) => {
      const x = buffered(t),
        r = x.project(),
        v = r.fields.chat[t]?.view;
      expect(v).toEqual({
        ...x.shot.stamp,
        session: "s",
        run: t,
        state: "final",
        answer: x.answer,
      });
      expect(r.joins).toContainEqual({
        turn: t,
        ref: "designated",
        sources: [x.send.stamp.ref, x.terminal.stamp.ref, x.read.ref],
      });
      expect(r.fields.priorViews?.[t]).toEqual([]);
      expect(r.fields.chat[t]?.ack).toBeUndefined();
      expect(x.event.entry).toBeNull();
      expect(v?.follows).toBeUndefined();
      expect(
        bindChatSlice(x.p, "route", "pane", x.frames, x.shots, []).fields.chat[t]?.view,
      ).toBeUndefined();
    },
  );
  it("keeps a direct wire-ID view, including earlier observations, separate from the buffered join", () => {
    const x = buffered();
    x.event.entry = x.entry;
    x.observed.wireEntry = x.entry;
    const r = x.project();
    expect(r.fields.chat.C?.view?.ref).toBe("designated");
    expect(r.fields.priorViews?.C?.map((v) => v.ref)).toEqual(["ordinary"]);
    expect(r.joins.filter((j) => j.ref === "designated")).toEqual([
      { turn: "C", ref: "designated", sources: [x.terminal.stamp.ref] },
    ]);
  });
  it("accepts a witnessed shot-to-read edge across clocks but never stamps the view with the read", () => {
    const x = buffered();
    x.read.clock = "reader";
    expect(x.project().fields.chat.C?.view).toBeUndefined();
    x.read.follows = [x.shot.stamp.ref];
    expect(x.project().fields.chat.C?.view).toEqual({
      ...x.shot.stamp,
      session: "s",
      run: "C",
      state: "final",
      answer: x.answer,
    });
    x.shot.stamp.follows = [x.read.ref];
    expect(x.project().fields.chat.C?.view).toBeUndefined();
  });
  it("leaves simultaneous contradictory queue and answer presentations unresolved", () => {
    const x = buffered();
    x.shot.value.rows.push({
      turn: "C",
      role: "input",
      entry: "C:user",
      streaming: false,
      digest: x.p.turns.C.input,
      badge: { state: "failed", copy: "Not sent", retry: true },
    });
    const r = x.project();
    expect(r.fields.chat.C?.view).toBeUndefined();
    expect(r.joins.some((j) => j.sources.includes(x.read.ref))).toBe(false);
  });
  const bad: ReadonlyArray<[string, (x: ReturnType<typeof buffered>) => void]> = [
    [
      "wrong physical session",
      (x) => {
        x.observed.session = "other";
      },
    ],
    [
      "wrong run",
      (x) => {
        x.observed.run = "other";
      },
    ],
    [
      "wrong terminal reference",
      (x) => {
        x.observed.terminalRef = x.send.stamp.ref;
      },
    ],
    [
      "wrong send reference",
      (x) => {
        x.observed.sendRef = "other";
      },
    ],
    [
      "same RPC, another epoch",
      (x) => {
        x.terminal.epoch++;
      },
    ],
    [
      "wrong designated shot",
      (x) => {
        x.observed.viewRef = x.prior.stamp.ref;
      },
    ],
    [
      "duplicate original send",
      (x) => {
        x.frames.push(structuredClone(x.send));
      },
    ],
    [
      "unrecognized competing terminal",
      (x) => {
        x.frames.push(frame(1, 4, { kind: "event", event: { ...x.event, answer: null } }));
      },
    ],
    [
      "conflicting raw final from another epoch",
      (x) => {
        x.frames.push(frame(2, 4, { kind: "event", event: { ...x.event, state: "error" } }));
      },
    ],
    [
      "yielded final",
      (x) => {
        x.event.yielded = true;
      },
    ],
    [
      "observation gap",
      (x) => {
        x.frames.push(frame(1, 4, { kind: "capture-gap" }));
      },
    ],
    [
      "reported wire ID not in frame",
      (x) => {
        x.observed.wireEntry = x.entry;
      },
    ],
    [
      "wire ID contradicts actual DOM",
      (x) => {
        x.event.entry = "other";
      },
    ],
    [
      "missing DOM entry",
      (x) => {
        x.shot.value.rows[0].entry = null;
      },
    ],
    [
      "wrong DOM entry",
      (x) => {
        x.observed.domEntry = "other";
      },
    ],
    [
      "streaming row",
      (x) => {
        x.shot.value.rows[0].streaming = true;
      },
    ],
    [
      "duplicate marker row",
      (x) => {
        x.shot.value.rows.push({ ...x.shot.value.rows[0], entry: "different" });
      },
    ],
    [
      "wrong DOM digest",
      (x) => {
        x.shot.value.rows[0].digest = "c".repeat(64);
      },
    ],
    [
      "missing snapshot",
      (x) => {
        delete x.proof.cuts.control;
      },
    ],
    [
      "reused transaction",
      (x) => {
        x.proof.cuts.baseline = { ...x.read, ref: "another" };
      },
    ],
    [
      "copied snapshot ref",
      (x) => {
        x.proof.cuts.fault = { ...x.read, tx: "another" };
      },
    ],
    [
      "read predates view",
      (x) => {
        x.read.lo = 1;
        x.read.hi = 2;
      },
    ],
    [
      "uncertain cut order",
      (x) => {
        x.read.lo = x.shot.stamp.hi;
      },
    ],
    [
      "control read is later than final cut",
      (x) => {
        x.proof.cuts.final = { ...x.read, ref: "final", tx: "final", lo: 7, hi: 7 };
      },
    ],
    [
      "already present in the prior cut",
      (x) => {
        x.proof.cuts.baseline = { ...x.read, ref: "baseline", tx: "baseline", lo: 0, hi: 0 };
      },
    ],
    [
      "wrong physical read",
      (x) => {
        x.read.session = "other";
      },
    ],
    [
      "wrong read store",
      (x) => {
        x.read.store = "other";
      },
    ],
    [
      "inactive branch",
      (x) => {
        x.read.activeBranch = false;
      },
    ],
    [
      "wrong branch",
      (x) => {
        x.read.branch = "other";
      },
    ],
    [
      "incomplete read",
      (x) => {
        x.read.complete = false;
      },
    ],
    [
      "entry not on lineage",
      (x) => {
        x.read.lineage = ["prior"];
      },
    ],
    [
      "duplicate lineage identity",
      (x) => {
        x.read.lineage = [...x.read.lineage, x.entry];
      },
    ],
    [
      "competing stored answer",
      (x) => {
        x.read.rows = [...x.read.rows, { ...x.read.rows[0], key: "other" }];
      },
    ],
    [
      "stored key substituted",
      (x) => {
        x.read.rows = [{ ...x.read.rows[0], key: "other" }];
      },
    ],
    [
      "stored run substituted",
      (x) => {
        x.read.rows = [{ ...x.read.rows[0], run: "other" }];
      },
    ],
    [
      "stored digest substituted",
      (x) => {
        x.read.rows = [{ ...x.read.rows[0], digest: "c".repeat(64) }];
      },
    ],
  ];
  it.each(bad)("does not qualify %s", (_name, change) => {
    const x = buffered();
    change(x);
    expect(x.project().fields.chat.C?.view).toBeUndefined();
  });
});
