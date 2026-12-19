import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { rankForward, verifyAblation } from "./lineage-planner.ts";
import {
  completeReplayMiss,
  samePerformedOperand,
  strictDeletion,
} from "./storage-replay-boundary.ts";

const equal = assert.deepStrictEqual;
const pins = [
  {
    revision: "c70016fa44798879dfa0b5d086f74a1afeb162cb",
    digest: "c752c0629645f690133c5e68aeaa7c705a97e9d5cf5b997014c2926d8afaf902",
  },
  {
    revision: "ed45b377bdc698c0f68d846b7c0b831cc45b7291",
    digest: "763c91b61d432c45b8b903bd85e36d80bcc08c00f615c1b5862e333c5cc9466a",
  },
];
const kinds = ["discovery", "prefix-replay", "deletion-replay"];
const hex = /^[0-9a-f]{64}$/u;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const value = (r) => r.value.value;
const unique = (xs) => assert.equal(new Set(xs).size, xs.length, "duplicate identity");
const text = (s) => assert.ok(typeof s === "string" && s.length > 0);
const one = (xs) => {
  assert.equal(xs.length, 1, "expected one record");
  return xs[0];
};
const parentOf = (s, f) =>
  f.parent === null ? null : one(s.facts.filter((x) => x.alias === f.parent)).event;
const factAt = (s, event) => one(s.facts.filter((f) => f.event === event));
const pathOf = (s) =>
  s.path.map((event) => {
    const f = factAt(s, event);
    return { event, parent: parentOf(s, f), seq: f.seq };
  });
function markOf(row, f) {
  const s = value(row).state;
  return {
    session: s.session,
    file: s.file,
    key: f.key,
    event: f.event,
    seq: f.seq,
    digest: f.digest,
    active: s.path.includes(f.event),
    ref: row.ref,
    path: s.path.map((id) => factAt(s, id).alias),
  };
}
export function decodeJournal(bytes) {
  const lines = bytes.split("\n"),
    rows = [];
  let prev = "root",
    complete =
      lines.pop() === "" && lines.length <= 900 && Buffer.byteLength(bytes) <= 2 * 1024 * 1024;
  for (const line of lines.slice(0, 900)) {
    try {
      assert.ok(Buffer.byteLength(line + "\n") <= 48 * 1024);
      const row = JSON.parse(line);
      assert.equal(row.seq, rows.length + 1);
      assert.equal(row.prev, prev);
      prev = hash(line + "\n");
      rows.push({ ...row, ref: prev });
    } catch {
      complete = false;
      break;
    }
  }
  return { rows, complete };
}
function legalMenu(state, cursor) {
  const tip = factAt(state, state.path.at(-1)).alias,
    from = cursor === tip ? "tip" : "away",
    offers = [];
  const ancestors = (a) => {
    const seen = new Set();
    for (let p = a.parent; p !== null; p = one(state.facts.filter((f) => f.alias === p)).parent) {
      assert.ok(!seen.has(p), "cyclic ancestry");
      seen.add(p);
    }
    return seen;
  };
  const focus = one(state.facts.filter((f) => f.alias === cursor));
  if (state.facts.length < 6) offers.push({ op: "append", alias: cursor, shape: from });
  for (const f of state.facts) {
    if (f.alias !== cursor && !ancestors(f).has(cursor))
      offers.push({
        op: "navigate",
        alias: f.alias,
        shape: ancestors(focus).has(f.alias) ? "ancestor" : "other-branch",
      });
    offers.push({ op: "read", alias: f.alias, shape: "keyed" });
  }
  return { from, offers };
}
const operand = (m) => JSON.stringify([m.op, m.alias]);
const group = (m) => JSON.stringify([m.op, m.shape]);
function readPair({ stages, b, previous, lastCut, claim }) {
  const [choice, before, calls, after, transition, paired] = stages;
  const s = value(after).state,
    f = factAt(s, b.event),
    refPath = pathOf(s);
  equal(value(before).state, s);
  const mark = markOf(after, f),
    present = mark.active;
  const reference = {
    session: s.session,
    file: s.file,
    key: f.key,
    event: f.event,
    seq: f.seq,
    digest: f.digest,
    leaf: s.path.at(-1),
    high: s.high,
    path: refPath,
  };
  const cut = JSON.stringify([f.alias, s.high, mark.path]);
  const edge =
    previous && cut === lastCut && previous.active === present
      ? "read-unchanged"
      : previous?.active && !present
        ? "active-to-off"
        : previous && !previous.active && present
          ? "reactivated"
          : present
            ? "read-active"
            : "read-inactive";
  const t = value(transition),
    p = value(paired),
    k = value(calls);
  equal(
    [t.receipt, t.alias, t.current, t.prior, t.before, t.after, t.edge],
    [choice.ref, b.alias, mark, previous, before.ref, after.ref, edge],
  );
  equal(
    [p.receipt, p.attempt, p.alias, p.before, p.calls, p.after, p.storeRef, p.mark, p.reference],
    [
      choice.ref,
      b.attempt,
      b.alias,
      before.ref,
      calls.ref,
      after.ref,
      transition.ref,
      mark,
      reference,
    ],
  );
  equal([k.key, k.event], [b.key, b.event]);
  equal(
    Object.keys(p.pair).toSorted(),
    pins.map((x) => x.revision).toSorted(),
    "missing pinned arms",
  );
  const logical = (row) => [
    factAt(s, row.event).alias,
    row.seq,
    row.digest,
    factAt(s, row.leaf).alias,
    row.high,
    row.path.map((n) => [
      factAt(s, n.event).alias,
      n.parent === null ? null : factAt(s, n.parent).alias,
      n.seq,
    ]),
  ];
  let wrong = false;
  const descriptions = pins.map(({ revision }, i) => {
    const arm = p.pair[revision],
      request = i === 0 ? k.oldRequest : k.fixedRequest;
    claim(request);
    assert.equal(arm.request, request);
    if (arm.kind === "refusal") {
      const supported =
        s.dirty === 1 ? "history-incomplete" : s.redirectedLeaf ? "leaf-or-parent-mismatch" : null;
      assert.ok(supported && arm.reason === supported, "unsupported refusal");
      return ["refusal", supported];
    }
    assert.equal(arm.kind, "value");
    claim(arm.connection);
    equal(
      [arm.session, arm.file, arm.key, arm.event, arm.seq],
      [s.session, s.file, f.key, f.event, f.seq],
    );
    assert.match(arm.digest, hex);
    assert.equal(typeof arm.onBranch, "boolean");
    assert.ok(
      Number.isSafeInteger(arm.high) &&
        arm.high >= 0 &&
        arm.path.every((n) => Number.isSafeInteger(n.seq) && n.seq >= 0),
    );
    equal(
      arm.labels,
      arm.path.map((n) => [
        factAt(s, n.event).alias,
        n.parent === null ? null : factAt(s, n.parent).alias,
      ]),
    );
    const difference =
      arm.digest !== f.digest
        ? "digest"
        : arm.onBranch !== present
          ? "membership"
          : arm.leaf !== reference.leaf || !same(arm.path, refPath)
            ? "lineage"
            : arm.high !== s.high
              ? "high-water"
              : null;
    assert.equal(arm.difference, difference);
    wrong ||= difference !== null;
    return ["value", difference, arm.onBranch, logical(arm)];
  });
  const [old, fixed] = descriptions;
  assert.ok(old[0] === "value" || fixed[0] === "value", "no bound value");
  assert.ok(wrong || fixed[0] === "value", "reversed reader direction");
  const signature = JSON.stringify([[f.alias, f.parent, present, logical(reference)], old, fixed]);
  return {
    mark,
    cut,
    edge,
    signature,
    kind: wrong ? "wrong-value" : old[0] !== fixed[0] ? "availability" : null,
    directional: !wrong && edge === "active-to-off" && old[0] === "refusal" && fixed[0] === "value",
  };
}
function inspect(rows, pass, requested, priorSummary, used) {
  const pick = (k) => one(rows.filter((r) => r.kind === k && r.value.pass === pass));
  const start = pick("fixture-start"),
    close = pick("fixture-cleanup"),
    summary = one(rows.filter((r) => r.kind === kinds[pass]));
  const { S, attempt } = start.value,
    cleanup = value(close),
    claimed = summary.value;
  const claim = (id) => {
    text(id);
    assert.ok(!used.has(id), "reused identity");
    used.add(id);
  };
  claim(S);
  claim(attempt);
  equal(
    [close.value.S, close.value.attempt, claimed.session, value(start).pass],
    [S, attempt, S, pass],
  );
  assert.ok(priorSummary < start.seq && start.seq < close.seq && close.seq < summary.seq);
  assert.ok(
    ["entered", "callbackDone", "joined", "rootAbsent", "timely"].every((k) => cleanup[k] === true),
    "unconfirmed cleanup",
  );
  const lane = rows.filter((r) => r.seq > start.seq && r.seq < close.seq);
  assert.ok(
    lane.every((r) => r.value.S === S && r.value.attempt === attempt && r.value.pass === pass),
  );
  assert.ok(
    rows
      .filter((r) => r.value.pass === pass)
      .every((r) => r.seq >= start.seq && r.seq <= close.seq),
  );
  let pos = 0;
  const take = (k) => {
    const row = lane[pos++];
    assert.equal(row?.kind, k, "expected " + k);
    return row;
  };
  const snapshot = (r) => {
    const { state: s, connection } = value(r);
    claim(connection);
    assert.equal(s.session, S);
    text(s.file);
    assert.ok(
      Number.isSafeInteger(s.high) && s.high >= 1 && s.facts.length > 0 && s.facts.length <= 6,
    );
    for (const key of ["alias", "event", "key", "seq"]) unique(s.facts.map((f) => f[key]));
    for (const f of s.facts) {
      text(f.alias);
      text(f.key);
      text(f.event);
      assert.ok(Number.isSafeInteger(f.seq) && f.seq > 0 && f.seq <= s.high);
      assert.equal(f.digest, hash("store exploration " + f.alias));
    }
    unique(s.path);
    assert.ok(s.path.length);
    equal(
      pathOf(s).map((n) => n.parent),
      [null, ...s.path.slice(0, -1)],
    );
    return s;
  };
  const intent = take("append-intent"),
    ack = take("append-ack"),
    anchor = take("append-witness");
  let state = snapshot(anchor);
  const root = one(state.facts);
  equal([root.alias, root.parent, state.path], ["anchor", null, [root.event]]);
  const checkAppend = (intent, ack, f) => {
    for (const r of [intent, ack])
      equal([value(r).alias, value(r).parent, value(r).key], [f.alias, f.parent, f.key]);
    equal([value(ack).intent, value(ack).event], [intent.ref, f.event]);
    claim(f.key);
    claim(f.event);
  };
  claim(state.file);
  checkAppend(intent, ack, root);
  equal(value(take("initial")), { cursor: "anchor", abstract: "tip/anchor", witness: anchor.ref });
  const marks = new Map([["anchor", markOf(anchor, root)]]),
    history = [],
    witnesses = [],
    supports = [],
    prefix = [];
  const coverage = {},
    routes = {};
  let cursor = "anchor",
    lastCut = "",
    newest = null,
    influence = null,
    first = null,
    final = null,
    ineligible = null;
  const budget = requested?.length ?? 24;
  while (pos < lane.length && !final) {
    const step = prefix.length,
      { from, offers } = legalMenu(state, cursor),
      wanted = requested?.[step];
    assert.ok(step < budget && budget <= 24);
    const input = take("decision-input"),
      i = value(input);
    const menu = offers.map((m) => ({
      id: operand(m),
      group: group(m),
      safe: true,
      cost: 1,
      ...(m.op === "read" ? { observes: m.alias } : {}),
    }));
    const frozen = {
      seed: "CC-BRANCH-01",
      step,
      state: from,
      remaining: budget - step,
      menu,
      history,
      witnesses,
      supports,
    };
    equal(i.input.history, history, "ordered attempted history");
    equal(i.input.witnesses, witnesses, "ordered witnessed effects");
    equal(i.input, frozen, "decision input");
    const withheld = pass === 0 ? newest : null;
    newest = null;
    equal([i.replay, i.withheld], [pass !== 0, withheld]);
    const chosen = take("choice"),
      c = value(chosen),
      b = c.binding;
    const live = rankForward(frozen, wanted ? operand(wanted.chosen) : undefined);
    const base = withheld
      ? rankForward({ ...frozen, supports: supports.filter((s) => s.receipt !== withheld) })
      : null;
    equal([c.live, c.ranks, c.baseline, c.minus], [live, live.ranks, base, withheld]);
    const move = one(offers.filter((m) => operand(m) === live.chosen));
    const f = one(state.facts.filter((n) => n.alias === move.alias));
    const makes =
      move.op === "append" ? (pass === 2 ? wanted?.makes : "n" + state.facts.length) : null;
    if (move.op === "append") {
      text(makes);
      assert.ok(!state.facts.some((n) => n.alias === makes));
    }
    const action = { actor: "store", cursor, from, chosen: move, ...(makes ? { makes } : {}) };
    equal(
      [
        c.actor,
        c.cursor,
        c.from,
        c.chosen,
        c.makes ?? null,
        c.step,
        c.inputRef,
        c.previous,
        c.choiceRef,
      ],
      ["store", cursor, from, move, makes, step, input.ref, null, null],
    );
    equal(b, {
      attempt,
      step,
      op: move.op,
      alias: f.alias,
      key: f.key,
      event: f.event,
      cursor,
      makes,
    });
    if (requested)
      assert.ok(
        wanted && (pass === 1 ? same(action, wanted) : samePerformedOperand(action, wanted)),
        "replay operand",
      );
    prefix.push(action);
    const stageRows = [chosen],
      stage = (k) => {
        const r = take(k);
        equal(
          [value(r).previous, value(r).choiceRef, value(r).binding],
          [stageRows.at(-1).ref, chosen.ref, b],
        );
        stageRows.push(r);
        return r;
      };
    const pre = stage(
      "before-" + (move.op === "read" ? "pair" : move.op === "navigate" ? "navigation" : "append"),
    );
    equal(snapshot(pre), state);
    assert.equal(value(pre).durableTip, state.path.at(-1));
    let post, edge, read, previous, readContext;
    if (move.op === "append") {
      const intent = stage("append-intent"),
        ack = stage("append-ack");
      post = stage("append-witness");
      const next = snapshot(post),
        added = next.facts.at(-1);
      equal(
        [next.file, next.facts.slice(0, -1), added.alias, added.parent, next.path.at(-1)],
        [state.file, state.facts, makes, f.alias, added.event],
      );
      checkAppend(intent, ack, added);
      marks.set(makes, markOf(post, added));
      cursor = makes;
      edge = "append-" + from;
    } else if (move.op === "navigate") {
      const nav = value(stage("navigation-ack"));
      post = stage("navigation-witness");
      const next = snapshot(post);
      equal(
        [nav.alias, nav.requested, nav.actualCursor, nav.oldTip, next.file, next.facts],
        [f.alias, f.event, f.event, state.path.at(-1), state.file, state.facts],
      );
      const tip = next.path.at(-1);
      assert.ok(tip === nav.oldTip || tip === f.event);
      edge = tip !== nav.oldTip ? "navigate-" + move.shape : null;
      cursor = f.alias;
    } else {
      stage("reader-calls");
      post = stage("after-pair");
      snapshot(post);
      stage("store-transition");
      stage("paired-read");
      previous = marks.get(f.alias);
      assert.ok(previous);
      readContext = { stages: stageRows, b, previous, lastCut, claim };
      read = readPair(readContext);
      marks.set(f.alias, read.mark);
      lastCut = read.cut;
      edge = read.edge;
    }
    state = value(post).state;
    assert.equal(value(post).durableTip, state.path.at(-1));
    const effect = take("decision"),
      e = value(effect),
      refs = stageRows.map((r) => r.ref);
    const outcome = edge ? { kind: "observed", edge } : { kind: "cursor-only" };
    const route = [move.op, move.shape, outcome.kind].join(":");
    equal(
      [
        e.binding,
        e.receipt,
        e.previous,
        e.stages,
        e.refs,
        e.outcome,
        e.status,
        e.route,
        e.coverageAdded,
      ],
      [
        b,
        chosen.ref,
        refs.at(-1),
        stageRows.map((r) => ({ kind: r.kind, ref: r.ref })),
        refs,
        outcome,
        outcome.kind,
        route,
        edge && !coverage[edge] ? [edge] : [],
      ],
    );
    if (edge) coverage[edge] ??= effect.ref;
    routes[route] ??= effect.ref;
    const passage = { state: from, id: operand(move), group: group(move) };
    history.push(passage);
    if (edge) {
      const { outstanding } = one(live.ranks.filter((x) => x.id === live.chosen));
      witnesses.push({ ...passage, receipt: effect.ref, transition: edge, inspected: outstanding });
      if (withheld && base.chosen !== live.chosen && outstanding.includes(withheld)) {
        assert.ok(verifyAblation(i.input, withheld, c.live, c.baseline));
        assert.equal(
          verifyAblation(i.input, withheld, c.live, { ...c.live, chosen: base.chosen }),
          false,
        );
        assert.ok(read && one(supports.filter((x) => x.receipt === withheld)).fact === f.alias);
        const paired = stageRows.at(-1);
        const broken = {
          ...paired,
          value: { ...paired.value, value: { ...value(paired), pair: {} } },
        };
        assert.throws(
          () => readPair({ ...readContext, stages: [...stageRows.slice(0, -1), broken] }),
          /missing pinned arms/u,
        );
        const r = take("planner-influence");
        equal(value(r), {
          inputRef: input.ref,
          choice: chosen.ref,
          effect: effect.ref,
          support: withheld,
          live: live.chosen,
          without: base.chosen,
          edge,
        });
        influence ??= r.ref;
      }
    }
    if (move.op === "append") {
      const r = take("mirror-survival"),
        v = value(r),
        left = value(pre).mirror,
        right = value(post).mirror;
      const appended = state.path.at(-1);
      equal(
        [
          v.attempt,
          v.choice,
          v.before,
          v.after,
          v.intent,
          v.ack,
          v.effect,
          v.left,
          v.right,
          v.appended,
        ],
        [
          attempt,
          chosen.ref,
          pre.ref,
          post.ref,
          refs[2],
          refs[3],
          effect.ref,
          left,
          right,
          appended,
        ],
      );
      const stable = [
        "alias",
        "session",
        "file",
        "key",
        "event",
        "seq",
        "digest",
        "activeAncestors",
        "matchedKey",
        "mirrorDigest",
      ];
      equal(
        stable.map((k) => left[k]),
        stable.map((k) => right[k]),
      );
      assert.ok(right.projection.high > left.projection.high && appended !== right.event);
      for (const [m, r0] of [
        [left, pre],
        [right, post],
      ]) {
        const s = value(r0).state,
          fact = factAt(s, m.event);
        equal(
          [
            m.alias,
            m.key,
            m.seq,
            m.digest,
            m.session,
            m.file,
            m.matchedKey,
            m.mirrorDigest,
            m.projection,
          ],
          [
            fact.alias,
            fact.key,
            fact.seq,
            fact.digest,
            S,
            s.file,
            fact.key + ":user",
            fact.digest,
            { dirty: s.dirty, indexed: s.indexed, high: s.high },
          ],
        );
        assert.ok(s.path.includes(fact.event));
        equal(m.activeAncestors, s.path.slice(0, s.path.indexOf(fact.event) + 1));
        assert.ok(
          m.route === "current-identities"
            ? s.dirty === 0 && s.high === s.indexed
            : m.route === "loaded-events" && s.dirty === 1 && s.high > s.indexed,
        );
        if (!supports.some((x) => x.fact === m.alias && x.members.includes(m.route))) {
          const k = take("known-support");
          equal(value(k), { fact: m.alias, members: [m.route], survival: r.ref, snapshot: r0.ref });
          supports.push({ fact: m.alias, members: [m.route], receipt: k.ref });
          if (r0 === post && left.route === "current-identities" && m.route === "loaded-events")
            newest = k.ref;
        }
      }
    }
    if (read?.kind) {
      const proof = [...refs, effect.ref],
        hit = { kind: read.kind, signature: read.signature, prefix: [...prefix], proof };
      equal(value(take("discrepancy")), hit);
      if (!first) {
        equal(value(take("first-discrepancy")), hit);
        first = hit;
      }
      if (read.kind === "wrong-value")
        final = { status: "counterexample", signature: read.signature, proof };
      else if (read.directional) {
        const signature = JSON.stringify([edge, previous.path, read.signature]),
          bound = [previous.ref, ...proof];
        equal(value(take("directional-candidate")), {
          receipt: chosen.ref,
          signature,
          prior: previous,
          mark: read.mark,
          proof: bound,
          first: first.signature,
        });
        final = { status: "candidate", signature, proof: bound };
      }
    }
  }
  assert.equal(pos, lane.length);
  if (!final && completeReplayMiss(requested, prefix, history.length, pass === 1, first, cleanup))
    final = { status: "not-reproduced", signature: null, proof: [] };
  if (!final && requested && prefix.length < requested.length && claimed.status === "incomplete") {
    const { offers } = legalMenu(state, cursor),
      next = requested[prefix.length];
    if (
      claimed.signature === "replay-precondition" &&
      (next.cursor !== cursor || !offers.some((m) => operand(m) === operand(next.chosen)))
    )
      ineligible = "ineligible";
  }
  assert.ok(final || ineligible, "missing completed evidence");
  equal(
    [
      claimed.prefix,
      claimed.first,
      claimed.coverage,
      claimed.demonstratedRoutes,
      claimed.influenceReceipt,
    ],
    [prefix, first, coverage, routes, influence],
  );
  if (final)
    equal(
      [claimed.status, claimed.signature, claimed.proof],
      [final.status, final.signature, final.proof],
    );
  return { summary, first, final, prefix, influence, ineligible };
}
function reproduced(o, x, strict) {
  return !!(
    o.first &&
    x.first &&
    o.final &&
    x.final &&
    o.final.status === x.final.status &&
    o.first.signature === x.first.signature &&
    o.first.kind === x.first.kind &&
    o.final.signature === x.final.signature &&
    (!strict || same(o.first.prefix, x.first.prefix))
  );
}
export function assessDiscoveryJournal({ rows, complete }) {
  const result = {
    replay: "unconfirmed",
    deletion: "unconfirmed",
    plannerInfluence: "unconfirmed",
    fullFinding: null,
    best: null,
    issues: [],
  };
  try {
    const profile = one(rows.filter((r) => r.kind === "profile")),
      terminals = rows.filter((r) => r.kind === "terminal");
    const end = terminals.length === 1 && terminals[0] === rows.at(-1) ? terminals[0] : null;
    if (!complete || !end) result.issues.push("incomplete journal or terminal");
    assert.equal(profile, rows[0]);
    equal(profile.value.readers, pins);
    assert.equal(profile.value.seed, "CC-BRANCH-01");
    const t = end?.value,
      used = new Set();
    const exists = (p) => rows.some((r) => r.value.pass === p || r.kind === kinds[p]);
    if (!exists(1) && t?.replayReceipt === null) result.replay = "not-attempted";
    if (!exists(2) && t?.deletion === "not-attempted" && t.deletionReceipt === null)
      result.deletion = "not-attempted";
    const o = inspect(rows, 0, null, profile.seq, used);
    if (t) equal([t.discoveryReceipt, t.influenceReceipt], [o.summary.ref, o.influence]);
    result.plannerInfluence = o.influence ? "demonstrated" : "not-demonstrated";
    if (!exists(1)) return result;
    const f = inspect(rows, 1, o.prefix, o.summary.seq, used);
    if (t) assert.equal(f.summary.ref, t.replayReceipt);
    const full = reproduced(o, f, true);
    assert.equal(f.summary.value.sameFirstAndFinal, full);
    if (t) assert.equal(t.fullReplayConfirmed, full);
    if (full) equal(f.prefix, o.prefix);
    if (f.final?.status === "candidate" || f.final?.status === "counterexample") {
      result.fullFinding = {
        ...f.final,
        first: f.first,
        prefix: f.prefix,
        summaryRef: f.summary.ref,
        requestedLength: o.prefix.length,
        matchesDiscovery: full,
      };
    }
    if (!full) {
      if (f.final?.status === "counterexample") result.replay = "new-contradiction";
      else if (f.final?.status === "candidate") result.replay = "nonmatching-candidate";
      else if (f.final?.status === "not-reproduced" && same(f.prefix, o.prefix))
        result.replay = "not-reproduced";
      else result.issues.push("full replay did not establish a terminal outcome");
      return result;
    }
    result.replay = f.final.status === "candidate" ? "rediscovered" : "reproduced-counterexample";
    result.best = f.prefix;
    let reducedStatus = result.deletion;
    if (exists(2)) {
      const d = one(rows.filter((r) => r.kind === kinds[2])),
        actions = d.value.actions;
      assert.ok(t, "missing reduction terminal link");
      equal([d.value.fullReceipt, t.deletionReceipt], [f.summary.ref, d.ref]);
      assert.ok(strictDeletion(f.prefix, actions), "not a strict ordered deletion");
      const x = inspect(rows, 2, actions, f.summary.seq, used);
      const hit = reproduced(o, x, false);
      assert.ok(
        x.ineligible ||
          (x.prefix.length === actions.length &&
            x.prefix.every((m, i) => samePerformedOperand(m, actions[i]))),
        "incomplete reduction",
      );
      reducedStatus =
        x.ineligible ??
        (hit
          ? "reproduced"
          : x.final.status === "counterexample"
            ? "new-contradiction"
            : "not-reproduced");
      equal([d.value.outcome, t.deletion], [reducedStatus, reducedStatus]);
      const best = hit ? x.prefix : f.prefix;
      const retained = one(rows.filter((r) => r.kind === "best-supported"));
      assert.ok(d.seq < retained.seq && retained.seq < end.seq);
      equal(
        [
          retained.value.original,
          retained.value.fullConfirmed,
          retained.value.independentlyReproduced,
        ],
        [o.prefix, true, best],
      );
      result.best = best;
    }
    if (!exists(2) && t) equal([t.deletion, t.deletionReceipt], ["not-attempted", null]);
    result.deletion = reducedStatus;
  } catch (error) {
    result.issues.push(error.message);
  }
  return result;
}
