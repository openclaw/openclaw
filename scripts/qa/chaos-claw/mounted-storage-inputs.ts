import { createHash } from "node:crypto";
import type { Page } from "playwright";
import {
  ackFields,
  bindChatPane,
  inputView,
  queuePresentation,
  renderedAnswer,
  sendFields,
  terminalFields,
  watchChatSocket,
} from "./mounted-chat.ts";
import { observe, type Capture } from "./storage-input-stamp.ts";
import type { Stamp, StoragePlan, StorageWindow } from "./storage-outcome.ts";

type Turn = keyof StoragePlan["turns"];
type Watch = Parameters<typeof watchChatSocket>;
type Fact = Parameters<Watch[5]>[2];
type Req = Extract<Fact, { kind: "send" }>["req"];
type Pane = Awaited<ReturnType<typeof bindChatPane>>;
type Sample = Awaited<ReturnType<Pane["sample"]>>;
type Cut =
  | "ordinary"
  | "draft-under-pressure"
  | "draft-after-relief"
  | "C-view"
  | "F-view"
  | "R-view";
type Frame = { epoch: number; fact: Fact; stamp: Stamp; at: number };
type Shot = { cut: Cut; value: Sample["value"]; stamp: Stamp; document: string; lo: number };
type Click = { turn: Turn; stamp: Stamp; document: string };
type Branch = {
  replyRef: string;
  ownerRef: string;
  session: string;
  run: string;
  key: string;
  branch: "stage" | "fresh-input";
};
// Pass actual driver publicAnswers and all retained cuts, not constructed wire IDs or re-timestamped reads.
export type MountedViewCorroboration = {
  publicAnswers: Partial<
    Record<
      "C" | "R",
      Readonly<{
        session: string;
        run: string;
        sendRef: string;
        terminalRef: string;
        viewRef: string;
        domEntry: string;
        wireEntry: string | null;
      }>
    >
  >;
  cuts: StorageWindow["reads"];
};
const turns = ["C", "F", "R"] as const;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const same = (a: Req, b: Req) =>
  a.turn === b.turn &&
  a.key === b.key &&
  a.rpc === b.rpc &&
  a.sessionId === b.sessionId &&
  a.sessionKey === b.sessionKey &&
  a.input === b.input;

// The read establishes row identity, NOT a commit point. This path returns only a DOM observation.
function corroborateBufferedView(
  plan: StoragePlan,
  key: string,
  t: "C" | "R",
  shot: Shot,
  sent: Frame & { req: Req },
  frames: readonly Frame[],
  shots: readonly Shot[],
  proof: MountedViewCorroboration,
) {
  const p = proof.publicAnswers[t],
    r = proof.cuts[t === "C" ? "control" : "final"],
    expected = plan.turns[t];
  if (
    !p ||
    !r ||
    !p.domEntry ||
    p.wireEntry !== null ||
    p.session !== plan.session ||
    p.run !== expected.run ||
    p.sendRef !== sent.stamp.ref ||
    p.viewRef !== shot.stamp.ref ||
    shot.cut !== t + "-view" ||
    shot.value.key !== key ||
    shots.filter((s) => s.stamp.ref === p.viewRef).length !== 1 ||
    !Number.isSafeInteger(sent.epoch) ||
    sent.epoch < 1 ||
    !sent.req.rpc ||
    sent.req.sessionId !== p.session ||
    sent.req.sessionKey !== key ||
    sent.req.key !== expected.requestKey ||
    sent.req.input !== expected.input
  )
    return;

  // Count raw terminal-shaped frames, even an unrecognized answer that terminalFields would discard.
  const ends = frames.filter(
    (f) =>
      f.fact.kind === "event" &&
      f.fact.event.sessionKey === key &&
      (f.fact.event.turn === t || f.fact.event.run === p.run) &&
      ["final", "error", "aborted"].includes(f.fact.event.state),
  );
  const term = ends[0],
    e = term?.fact.kind === "event" ? term.fact.event : undefined;
  const sends = frames.filter(
    (f) =>
      f.fact.kind === "send" &&
      (f.fact.req.turn === t ||
        f.fact.req.key === expected.requestKey ||
        (f.epoch === sent.epoch && f.fact.req.rpc === sent.req.rpc)),
  );
  if (
    sends.length !== 1 ||
    ends.length !== 1 ||
    !term ||
    !e ||
    term.stamp.ref !== p.terminalRef ||
    term.epoch !== sent.epoch ||
    frames.filter((f) => f.stamp.ref === p.terminalRef).length !== 1 ||
    frames.filter((f) => f.stamp.ref === p.sendRef).length !== 1 ||
    !Number.isFinite(shot.lo) ||
    !Number.isFinite(sent.at) ||
    !Number.isFinite(term.at) ||
    !Number.isSafeInteger(e.seq) ||
    e.seq < 0 ||
    term.at <= sent.at ||
    term.at >= shot.lo ||
    e.state !== "final" ||
    e.yielded ||
    e.entry !== null ||
    e.turn !== t ||
    e.session !== p.session ||
    e.run !== p.run ||
    e.answer !== expected.answer ||
    frames.some((f) => f.fact.kind === "capture-gap")
  )
    return;

  const matches = shot.value.rows.filter(
    (x) => x.role === "answer" && (x.turn === t || x.entry === p.domEntry),
  );
  const row = matches[0];
  if (
    matches.length !== 1 ||
    shot.value.rows.filter((x) => x.entry === p.domEntry).length !== 1 ||
    !row ||
    row.streaming ||
    row.turn !== t ||
    row.entry !== p.domEntry ||
    row.digest !== e.answer ||
    !/^[0-9a-f]{64}$/u.test(row.digest)
  )
    return;

  if (
    r.origin !== "reader" ||
    r.attempt !== plan.attempt ||
    !r.ref ||
    !r.tx ||
    !r.clock ||
    !Number.isFinite(r.lo) ||
    !Number.isFinite(r.hi) ||
    r.lo > r.hi ||
    !r.complete ||
    !r.activeBranch ||
    r.session !== p.session ||
    r.store !== plan.store ||
    r.branch !== plan.branch ||
    Object.values(proof.cuts).filter((x) => x && (x.tx === r.tx || x.ref === r.ref)).length !== 1 ||
    new Set([r.ref, p.sendRef, p.terminalRef, p.viewRef]).size !== 4
  )
    return;
  // The driver's Control/Final read starts AFTER its designated shot. Overlap without a witnessed edge is unknown.
  const d = shot.stamp;
  if (
    d.follows?.includes(r.ref) ||
    (d.clock === r.clock && r.hi < d.lo) ||
    !((d.clock === r.clock && d.hi < r.lo) || r.follows?.includes(d.ref))
  )
    return;

  // Do not accept a mislabeled later cut as control, or a pre-existing entry as the new answer.
  const otherCuts =
    t === "C"
      ? [proof.cuts.fault, proof.cuts.preReturn, proof.cuts.final]
      : [proof.cuts.baseline, proof.cuts.control, proof.cuts.fault, proof.cuts.preReturn];
  if (
    otherCuts.some(
      (other) =>
        other &&
        (t === "C"
          ? r.follows?.includes(other.ref) || (r.clock === other.clock && other.hi < r.lo)
          : other.follows?.includes(r.ref) || (r.clock === other.clock && r.hi < other.lo)),
    )
  )
    return;
  const prior = proof.cuts[t === "C" ? "baseline" : "preReturn"];
  if (prior?.lineage.includes(row.entry) || prior?.rows.some((x) => x.key === row.entry)) return;
  const answers = r.rows.filter((x) => x.kind === "assistant" && x.run === p.run);
  if (
    answers.length !== 1 ||
    answers[0].key !== row.entry ||
    answers[0].digest !== row.digest ||
    r.rows.filter((x) => x.key === row.entry).length !== 1 ||
    !r.lineage.includes(plan.anchor) ||
    row.entry === plan.anchor ||
    r.lineage.filter((id) => id === row.entry).length !== 1
  )
    return;
  return {
    view: { ...d, session: e.session, run: e.run, state: "final" as const, answer: row.digest },
    sources: [p.sendRef, p.terminalRef, r.ref],
  };
}

// Closed observation slice from ONE watchChatSocket and ONE bindChatPane instance. Not a verdict.
export function bindChatSlice(
  plan: StoragePlan,
  key: string,
  document: string,
  frames: readonly Frame[],
  shots: readonly Shot[],
  clicks: readonly Click[],
  branches: readonly Branch[] = [],
  corroboration?: MountedViewCorroboration,
) {
  const out: Pick<
    StorageWindow,
    | "chat"
    | "priorViews"
    | "priorFrames"
    | "abortReply"
    | "draft"
    | "afterDraft"
    | "composerDisabled"
  > = { chat: {}, priorViews: {}, priorFrames: {} };
  const missing = new Set<string>();
  const byKey: Record<string, number> = Object.create(null);
  const valid = (s: Stamp, origin: Stamp["origin"]) =>
    s.origin === origin &&
    s.attempt === plan.attempt &&
    !!s.clock &&
    !!s.ref &&
    Number.isFinite(s.lo) &&
    Number.isFinite(s.hi) &&
    s.lo <= s.hi;
  const fs = frames.filter((f) => valid(f.stamp, "wire"));
  const ss = shots.filter(
    (s) => valid(s.stamp, "dom") && !!document && s.document === document && s.value.key === key,
  );
  if (ss.length !== shots.length || fs.length !== frames.length || !document)
    missing.add("mixed capture scope");
  if (fs.some((f) => f.fact.kind === "capture-gap")) missing.add("wire capture gap");
  const sends = fs.flatMap((f) => (f.fact.kind === "send" ? [{ ...f, req: f.fact.req }] : []));
  const replies = fs.flatMap((f) =>
    f.fact.kind === "reply" ? [{ ...f, req: f.fact.req, reply: f.fact.reply }] : [],
  );
  for (const { req } of sends) byKey[req.key] = (byKey[req.key] ?? 0) + 1;
  const raw = [];
  const joins: { turn: Turn; ref: string; sources: string[] }[] = [];
  for (const t of turns) {
    const expected = plan.turns[t];
    const chat: NonNullable<StorageWindow["chat"][Turn]> = {};
    out.chat[t] = chat;
    const matching = sends.filter(
      (f) =>
        f.req.turn === t &&
        f.req.sessionKey === key &&
        f.req.sessionId === plan.session &&
        f.req.input === expected.input &&
        f.req.key === expected.requestKey,
    );
    if (sends.some((f) => f.req.turn === t && !matching.includes(f)))
      missing.add(t + ":unexpected send identity or request key");
    const cs = clicks.filter(
      (c) => c.document === document && c.turn === t && valid(c.stamp, "dom"),
    );
    if (cs.length === 1 && matching.length)
      chat.click = { ...cs[0].stamp, session: plan.session, input: expected.input, submits: 1 };
    else missing.add(t + ":unique trusted click on bound pane");
    if (matching.length !== 1) {
      missing.add(t + ":no unique scoped send; preserve attempts");
      continue;
    }
    const sent = matching[0],
      req = sent.req;
    const fields = sendFields(req, plan.session);
    if (!fields || fields.run !== expected.run) {
      missing.add(t + ":send identity");
      continue;
    }
    chat.send = { ...sent.stamp, ...fields };
    const pair = replies.filter(
      (r) => r.epoch === sent.epoch && r.at >= sent.at && same(req, r.req),
    );
    if (pair.length === 1) {
      const r = pair[0],
        ack = ackFields(req, r.reply, plan.session);
      raw.push({ epoch: r.epoch, ref: r.stamp.ref, rpc: req.rpc, reply: r.reply });
      const branch = branches.filter(
        (b) =>
          b.replyRef === r.stamp.ref &&
          b.ownerRef &&
          b.ownerRef !== r.stamp.ref &&
          (b.branch === "stage" || b.branch === "fresh-input") &&
          b.session === plan.session &&
          b.run === expected.run &&
          b.key === req.key,
      );
      if (ack && ack.run === expected.run) {
        chat.ack = {
          ...r.stamp,
          ...ack,
          branch: branch.length === 1 ? branch[0].branch : "other",
          follows: [...(r.stamp.follows ?? []), sent.stamp.ref],
        };
        joins.push({
          turn: t,
          ref: r.stamp.ref,
          sources: [sent.stamp.ref, ...(branch.length === 1 ? [branch[0].ownerRef] : [])],
        });
        if (chat.ack.branch === "other") missing.add(t + ":admission branch from writer");
      } else missing.add(t + ":response is not an identified raw ACK");
    } else missing.add(t + ":no unique reply on send epoch/RPC");
    const terminals = fs.flatMap((f) => {
      if (f.epoch !== sent.epoch || f.at < sent.at || f.fact.kind !== "event") return [];
      const e = f.fact.event;
      if (
        e.turn !== t ||
        e.sessionKey !== key ||
        e.session !== plan.session ||
        e.run !== expected.run
      )
        return [];
      const v = terminalFields(e);
      return v ? [{ event: e, stamp: f.stamp, at: f.at, value: { ...f.stamp, ...v } }] : [];
    });
    const atCut = ss.filter((s) => s.cut === t + "-view");
    const cut = atCut.length === 1 ? atCut[0] : undefined;
    const terminal = cut && terminals.filter((e) => e.at < cut.lo).at(-1);
    chat.terminal = terminal?.value;
    if (!cut) missing.add(t + ":missing or repeated designated UI cut");
    if (!chat.terminal) missing.add(t + ":no bound public terminal before UI cut");
    out.priorFrames![t] = terminals
      .filter(
        (e) =>
          e !== terminal &&
          !(
            terminal &&
            e.at > terminal.at &&
            e.event.seq === terminal.event.seq &&
            e.event.state === terminal.event.state &&
            e.event.entry === terminal.event.entry &&
            e.event.answer === terminal.event.answer
          ),
      )
      .map((e) => e.value);
    const views = ss.flatMap((s) => {
      if (s.lo <= sent.at) return [];
      if (
        s.value.rows.some(
          (row) =>
            row.turn === t &&
            row.role === "input" &&
            row.badge &&
            queuePresentation(row.badge) === "copy-conflict",
        )
      )
        missing.add(t + ":rendered queue state/copy conflict; see original snapshot");
      if (s.value.failures.includes(expected.run))
        missing.add(t + ":visible run notice has no independently classified wording");
      const observed = terminals.filter((e) => e.at < s.lo).at(-1);
      const answer = observed && renderedAnswer(s.value, observed.event);
      const queue = inputView(s.value, req, plan.session);
      if (answer && observed)
        joins.push({ turn: t, ref: s.stamp.ref, sources: [observed.stamp.ref] });
      if (queue) joins.push({ turn: t, ref: s.stamp.ref, sources: [sent.stamp.ref] });
      // Do not collapse simultaneous conflicting presentations into one convenient label.
      return [queue, answer].flatMap((v) => (v ? [{ ...s.stamp, ...v }] : []));
    });
    const atView = views.filter((v) => cut && v.ref === cut.stamp.ref);
    // Direct renderedAnswer observations and prior views stay untouched. Never interpret a later read as a preview.
    const joined =
      corroboration &&
      (t === "C" || t === "R") &&
      cut &&
      terminal?.event.entry === null &&
      fs.length === frames.length &&
      ss.length === shots.length
        ? corroborateBufferedView(plan, key, t, cut, sent, fs, ss, corroboration)
        : undefined;
    const choices = joined ? [...atView, joined.view] : atView;
    chat.view = choices.length === 1 ? choices[0] : undefined;
    if (joined && chat.view === joined.view)
      joins.push({ turn: t, ref: cut!.stamp.ref, sources: joined.sources });
    if (
      corroboration &&
      (t === "C" || t === "R") &&
      corroboration.publicAnswers[t] &&
      terminal?.event.entry === null &&
      !joined
    )
      missing.add(t + ":designated buffered answer not independently corroborated");
    const transitions = [];
    let previous: string | undefined;
    for (const v of views) {
      const signature = JSON.stringify([v.state, v.run, v.answer]);
      if (signature !== previous && v !== chat.view) transitions.push(v);
      previous = signature;
    }
    out.priorViews![t] = transitions;
    if (!chat.view) missing.add(t + ":no scoping entry ID or qualified visible state");
  }
  const draft = ss.filter((s) => s.cut === "draft-under-pressure"),
    after = ss.filter((s) => s.cut === "draft-after-relief");
  if (draft.length === 1 && draft[0].value.disabled === true)
    out.composerDisabled = { ...draft[0].stamp, document, disabled: true };
  if (draft.length === 1 && draft[0].value.draft === "R" && draft[0].value.emptyDraft === false) {
    const d = draft[0];
    out.draft = {
      ...d.stamp,
      document,
      revision: String(d.value.edits),
      input: plan.turns.R.input,
    };
    if (
      after.length === 1 &&
      after[0].lo > d.lo &&
      after[0].value.edits === d.value.edits &&
      after[0].value.clicks.length === d.value.clicks.length &&
      after[0].value.draft === "R" &&
      after[0].value.emptyDraft === false &&
      !sends.some(
        (f) =>
          f.req.turn === "R" &&
          (f.stamp.clock !== after[0].stamp.clock || f.stamp.lo <= after[0].stamp.hi),
      ) &&
      !fs.some((f) => f.fact.kind === "capture-gap")
    ) {
      out.afterDraft = {
        ...after[0].stamp,
        document,
        revision: String(after[0].value.edits),
        input: plan.turns.R.input,
        editedOrSubmitted: false,
      };
    } else missing.add("draft continuity or other retained representation not observable");
  } else if (!out.composerDisabled) missing.add("R draft or disabled composer under pressure");
  const aborts = fs.filter(
    (f) => f.fact.kind === "abort-request" && f.fact.run === plan.turns.F.run,
  );
  if (aborts.length === 1 && aborts[0].fact.kind === "abort-request") {
    const a = aborts[0],
      rpc = aborts[0].fact.rpc;
    const rr = fs.flatMap((f) =>
      f.epoch === a.epoch &&
      f.at >= a.at &&
      f.fact.kind === "abort-reply" &&
      f.fact.rpc === rpc &&
      f.fact.run === plan.turns.F.run &&
      f.fact.ok &&
      typeof f.fact.aborted === "boolean"
        ? [{ ...f.stamp, session: plan.session, run: plan.turns.F.run, aborted: f.fact.aborted }]
        : [],
    );
    if (
      rr.length === 1 &&
      out.chat.F?.send &&
      sends.some(
        (s) =>
          s.epoch === a.epoch &&
          s.at < a.at &&
          s.req.key === plan.turns.F.requestKey &&
          s.req.sessionId === plan.session &&
          s.req.sessionKey === key,
      )
    )
      out.abortReply = rr[0];
  }
  if (
    ss.some((s) => s.value.clicks.some((c) => c.action === "stop")) ||
    fs.some((f) => f.fact.kind === "abort-request")
  )
    missing.add("Stop/abort observed: reconcile intervention; not durable cancellation");
  missing.add("attempts.queueAtRelief/queueAtClose: no authoritative depth in DOM");
  for (const t of turns) {
    const chat = out.chat[t];
    if (
      chat?.send &&
      chat.click &&
      (chat.click.clock !== chat.send.clock || chat.click.hi >= chat.send.lo)
    )
      missing.add(t + ":click/send order lacks separated calibrated bounds");
  }
  return { fields: out, missing: [...missing], raw, joins, wireSendsByKey: byKey };
}

export function captureMountedInputs(
  page: Page,
  url: string,
  key: string,
  session: string,
  markers: Watch[4],
  cap: Capture,
  limits?: { provenMaxWireDeliveryLagMs: number; evidenceRef: string },
) {
  const started = performance.now(),
    frames: Frame[] = [],
    shots: Shot[] = [],
    clicks: Click[] = [];
  const issues = new Set<string>();
  const off = watchChatSocket(page, url, key, session, markers, (epoch, at, fact) => {
    // Callback time is only an upper bound for the actual frame. Never assume zero delivery lag.
    const lag = limits?.provenMaxWireDeliveryLagMs;
    const lo =
      limits?.evidenceRef && typeof lag === "number" && Number.isFinite(lag) && lag >= 0
        ? Math.max(started, at - lag)
        : started;
    const stamp = observe(
      cap,
      "ws",
      "wire",
      { clock: cap.nodeClock, lo, hi: at },
      { epoch, at, fact, lagRef: limits?.evidenceRef },
    );
    if (stamp) frames.push({ epoch, at, fact, stamp });
    else issues.add("WS capture not retained");
  });
  let pane: Pane | undefined,
    document = "",
    bound = false,
    closed = false,
    count = 0,
    clock: number | undefined;
  let lastClicks: Sample["value"]["clicks"] = [];
  return {
    async mount() {
      if (bound || closed) throw new Error("Pane binding is one-shot");
      bound = true;
      const lo = performance.now();
      pane = await bindChatPane(page, key, markers);
      document =
        observe(
          cap,
          "bound-pane",
          "dom",
          { clock: cap.nodeClock, lo, hi: performance.now() },
          { key, session },
        )?.ref ?? "";
      if (!document) issues.add("pane identity not retained");
      return document;
    },
    async sample(cut: Cut = "ordinary") {
      if (!pane || !document || closed) throw new Error("No active retained pane binding");
      try {
        const s = await pane.sample();
        clock ??= s.value.documentClock;
        if (
          s.value.key !== key ||
          s.value.documentClock !== clock ||
          s.value.clicks.length < count ||
          !lastClicks.every(
            (v, i) =>
              s.value.clicks[i]?.at === v.at &&
              s.value.clicks[i]?.draft === v.draft &&
              s.value.clicks[i]?.action === v.action,
          )
        )
          throw new Error("Pane/click stream changed");
        const stamp = observe(
          cap,
          "pane-sample",
          "dom",
          { clock: cap.nodeClock, lo: s.lo, hi: s.hi },
          { document, cut, value: s.value },
        );
        if (!stamp) throw new Error("Pane sample was not retained");
        shots.push({ document, cut, value: s.value, stamp, lo: s.lo });
        lastClicks = s.value.clicks;
        for (; count < s.value.clicks.length; count++) {
          const c = s.value.clicks[count];
          if (c.action !== "send" || !c.draft) continue;
          const stamp = observe(
            cap,
            "trusted-send-click",
            "dom",
            {
              clock: document + "/performance:" + clock,
              lo: c.at,
              hi: c.at,
            },
            { document, ordinal: count, sourceSample: shots.at(-1)!.stamp.ref, draft: c.draft },
          );
          if (stamp) clicks.push({ document, turn: c.draft, stamp });
          else issues.add("click not retained");
        }
        return stamp.ref;
      } catch (e) {
        issues.add("pane acquisition gap");
        throw e;
      }
    },
    project(
      plan: StoragePlan,
      branches: readonly Branch[] = [],
      corroboration?: MountedViewCorroboration,
    ) {
      if (
        plan.session !== session ||
        plan.attempt !== cap.attempt ||
        turns.some(
          (t) =>
            hash(markers[t].input) !== plan.turns[t].input ||
            hash(markers[t].answer) !== plan.turns[t].answer,
        )
      )
        throw new Error("Capture/plan mismatch");
      const result = bindChatSlice(
        plan,
        key,
        document,
        frames,
        shots,
        clicks,
        branches,
        issues.size ? undefined : corroboration,
      );
      return { ...result, missing: [...issues, ...result.missing] };
    },
    async detach() {
      closed = true;
      off();
      await pane?.close();
    },
  };
}
