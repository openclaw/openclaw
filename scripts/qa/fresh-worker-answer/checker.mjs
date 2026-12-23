// FWA-02 passive checker. No runtime, SQLite, filesystem, sockets, timers or test hooks.
import { createHash } from "node:crypto";
import { isDeepStrictEqual as eq } from "node:util";

export const PIN = "e033ae5c1b813ddfb172e321def784129d4bc927";
export const ROW =
  "SELECT state, terminal_json FROM worker_inference_turns WHERE session_id = ? AND run_epoch = ? AND run_id = ? AND turn_id = ?";
export const ABSENT =
  "SELECT run_epoch, turn_id FROM worker_inference_turns WHERE session_id = ? AND run_id = ?";
export const BRANCH = "SessionManager.openAsync(target).getBranch()";
export const digest = (s) => createHash("sha256").update(s).digest("hex");
const str = (s) => typeof s === "string" && s.length > 0;
const nat = (n) => Number.isSafeInteger(n) && n >= 0;
const map = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const same = (a, b) => eq(a, b);
const done = (x, answer) =>
  x?.type === "done" &&
  x.message?.role === "assistant" &&
  x.message.stopReason === "stop" &&
  body(x.message, answer);
const body = (m, t) =>
  Array.isArray(m?.content) &&
  m.content.length === 1 &&
  m.content[0]?.type === "text" &&
  m.content[0].text === t;
const answerCount = (list, t) =>
  list.reduce(
    (n, { message }) =>
      n +
      (message?.role === "assistant" && Array.isArray(message.content)
        ? message.content
            .filter((part) => part?.type === "text" && typeof part.text === "string")
            .map((part) => part.text)
            .join("")
            .split(t).length - 1
        : 0),
    0,
  );
const key = (p, c, stage) => [p.session, c.epoch, p[stage].run, p[stage].turn];
const ident = (c) => [c.session, c.env, c.epoch, c.run, c.id, c.generation];
function verdict(status, reason, detail) {
  return { status, reason, ...(detail === undefined ? {} : { detail }) };
}
function stop(status, reason) {
  throw Object.assign(new Error(reason), { status, reason });
}
function req(condition, id) {
  if (!condition) {
    stop("INCONCLUSIVE", id);
  }
}
function must(condition, id) {
  if (!condition) {
    stop("REJECTED_EXPORT", id);
  }
}
function parsed(s, id) {
  try {
    return JSON.parse(s);
  } catch {
    return stop("INCONCLUSIVE", id);
  }
}

// expectedPlanHash and expectedArm are supplied OUTSIDE the observation, from the preregistration.
export function reviewArm(planText, expectedPlanHash, expectedArm, exportText) {
  try {
    req(
      typeof planText === "string" &&
        /^[0-9a-f]{64}$/.test(expectedPlanHash) &&
        digest(planText) === expectedPlanHash,
      "unbound-plan",
    );
    const p = parsed(planText, "invalid-plan"),
      x = parsed(exportText, "invalid-export");
    req(
      p?.schema === "FWA02/1" &&
        p.pin === PIN &&
        str(p.session) &&
        str(p.env) &&
        [p.A, p.B].every((s) => s && [s.run, s.turn, s.answer].every(str)) &&
        p.A.run !== p.B.run &&
        p.A.answer !== p.B.answer &&
        str(p.bDescriptorTurn) &&
        p.B.turn === p.bDescriptorTurn + ":1",
      "plan-shape",
    );
    req(
      ["control", "replacement"].includes(expectedArm) &&
        x?.schema === p.schema &&
        x.pin === PIN &&
        x.planHash === expectedPlanHash &&
        x.arm === expectedArm &&
        ["synthetic", "observed"].includes(x.kind) &&
        str(x.root) &&
        Array.isArray(x.events),
      "envelope",
    );
    const es = x.events;
    for (let i = 0; i < es.length; i++) {
      req(
        map(es[i]) && es[i].n === i + 1 && str(es[i].tag) && str(es[i].src) && map(es[i].v),
        "invalid-or-reordered-journal",
      );
    }
    const consumed = new Set();
    const one = (tag, src) => {
      const hits = es.filter((e) => e.tag === tag);
      req(hits.length > 0, "missing:" + tag);
      must(hits.length === 1, "duplicate:" + tag);
      req(hits[0].src === src, "source:" + tag);
      consumed.add(hits[0]);
      return hits[0];
    };
    const seq = (id, ...events) =>
      must(
        events.slice(1).every((e, i) => e.n > events[i].n),
        "order:" + id,
      );
    const open = one("open", "fixture"),
      o = open.v;
    req(
      [o.service, o.db, o.statePath, o.target].every(str) &&
        o.abandoned?.length === 0 &&
        o.statePath !== o.target &&
        o.session === p.session &&
        o.env === p.env &&
        o.root === x.root,
      "fixture-binding",
    );
    const A = one("placement.A", "placement.get"),
      B = one("placement.B", "placement.get");
    const claim = (r, stage) => {
      const c = r.v;
      req(
        c.state === "active" &&
          c.owner === "worker" &&
          str(c.id) &&
          nat(c.epoch) &&
          nat(c.generation),
        "unqualified-placement:" + stage,
      );
      must(
        c.session === p.session && c.env === p.env && c.run === p[stage].run,
        "placement:" + stage,
      );
    };
    claim(A, "A");
    claim(B, "B");
    must(A.v.id !== B.v.id, "fresh-claim");
    const entA = one("enter.A", "executor"),
      entB = one("enter.B", "executor");
    const retA = one("return.A", "executor"),
      retB = one("return.B", "executor");
    const cap = one("capture.A", "captureSessionCancellation"),
      aRel = one("release.A", "fixture");
    const ja = one("await.A", "captured.settled"),
      jr = one("joined.A", "captured.settled");
    req(
      str(entA.v.gate) && aRel.v.gate === entA.v.gate && aRel.v.op === entA.v.op,
      "A-release-binding",
    );
    const observed = cap.v;
    req(
      str(observed.capture) &&
        str(observed.promise) &&
        observed.executing === true &&
        same(observed.runIds, [p.A.run]) &&
        observed.service === o.service &&
        observed.session === p.session,
      "original-capture",
    );
    for (const j of [ja, jr]) {
      req(
        j.v.capture === observed.capture &&
          j.v.promise === observed.promise &&
          j.v.service === o.service,
        "physical-join-binding",
      );
    }
    req(jr.v.status === "fulfilled", "physical-join-not-fulfilled");
    seq("capture-before-release", open, A, entA, cap, aRel, retA, jr);
    seq("await-before-join", cap, ja, jr);
    seq("release-before-join", aRel, jr);
    const entering = one("transition.begin", "fixture.services"),
      transition = one("transition", "fixture.services"),
      t = transition.v;
    req(
      str(entering.v.op) &&
        entering.v.op === t.op &&
        entering.v.service === o.service &&
        entering.v.db === o.db &&
        same(entering.v.abandoned, []),
      "transition-operation",
    );
    req(
      t.old === o.service &&
        t.dbBefore === o.db &&
        t.dbAfter === o.db &&
        t.statePathBefore === o.statePath &&
        t.statePathAfter === o.statePath &&
        str(t.now) &&
        Array.isArray(t.abandonedBefore) &&
        !t.abandonedBefore.length,
      "transition-binding",
    );
    must(
      expectedArm === "replacement"
        ? t.method === "hardRestart" && t.now !== t.old && same(t.abandonedAfter, [t.old])
        : t.method === "none" && t.now === t.old && same(t.abandonedAfter, []),
      "service-transition",
    );
    const ready = one("ready.B", "service.ready"),
      rcb = one("claim-route.begin", "placement-helper"),
      rc = one("claim-route.B", "placement-helper");
    req(ready.v.service === t.now && ready.v.status === "fulfilled", "replacement-readiness");
    req(
      str(rcb.v.op) &&
        rcb.v.op === rc.v.op &&
        rcb.v.oldClaim === A.v.id &&
        rcb.v.run === p.B.run &&
        rcb.v.method === rc.v.method,
      "claim-route-invocation",
    );
    req(
      rc.v.run === p.B.run && rc.v.oldClaim === A.v.id && rc.v.status === "fulfilled",
      "claim-route",
    );
    must(rc.v.method === "reclaimWithCredential", "claim-route-method");
    must(B.v.epoch > A.v.epoch && rc.v.epoch === B.v.epoch, "reclaim-epoch");
    seq("settled-before-transition", jr, entering, transition, ready, rcb, rc, B);
    const cb = one("descriptor.B", "runWorkerDescriptor.call"),
      ce = one("completed.B", "runWorkerDescriptor.return");
    req(
      str(cb.v.op) &&
        ce.v.op === cb.v.op &&
        cb.v.claim === B.v.id &&
        cb.v.session === p.session &&
        cb.v.env === p.env &&
        cb.v.run === p.B.run &&
        cb.v.epoch === B.v.epoch &&
        cb.v.turn === p.bDescriptorTurn &&
        cb.v.service === t.now,
      "bound-B-caller",
    );
    must(ce.v.status === "completed" && str(ce.v.leaf), "caller-B");
    for (const [stage, c, enter, exit, svc] of [
      ["A", A.v, entA, retA, t.old],
      ["B", B.v, entB, retB, t.now],
    ]) {
      const k = key(p, c, stage);
      must(
        same(enter.v.key, k) &&
          same(enter.v.identity, ident(c)) &&
          enter.v.service === svc &&
          str(enter.v.op),
        "executor-identity:" + stage,
      );
      must(
        exit.v.op === enter.v.op && done(exit.v.outcome, p[stage].answer),
        "executor-return:" + stage,
      );
      seq("executor-return:" + stage, enter, exit);
    }
    must(entA.v.op !== entB.v.op, "executor-op-reused");
    seq("B-start", B, cb, entB, retB, ce);
    const reads = [],
      managers = new Set(),
      readIds = new Set();
    function read(stage, query, args, scope, src) {
      const begin = one(stage + ".begin", "reader.invoke"),
        end = one(stage + ".end", src);
      const q = begin.v,
        raw = end.v;
      req(
        str(q.id) &&
          !readIds.has(q.id) &&
          q.query === query &&
          same(q.args, args) &&
          q.scope === scope &&
          raw.id === q.id &&
          raw.query === query &&
          same(raw.args, args) &&
          raw.scope === scope &&
          raw.status === "fulfilled",
        "unbound-read:" + stage,
      );
      readIds.add(q.id);
      seq("read:" + stage, begin, end);
      reads.push(end);
      if (src === "SessionManager.getBranch") {
        req(str(raw.manager) && !managers.has(raw.manager), "copied-manager:" + stage);
        managers.add(raw.manager);
        req(
          Array.isArray(raw.branch) && (raw.leaf === null || str(raw.leaf)),
          "branch-shape:" + stage,
        );
        const ids = new Set();
        for (const [i, e] of raw.branch.entries()) {
          req(map(e) && str(e.id) && !ids.has(e.id), "invalid-entry:" + stage);
          must(e.parentId === (i ? raw.branch[i - 1].id : null), "branch-chain:" + stage);
          ids.add(e.id);
        }
        must((raw.branch.at(-1)?.id ?? null) === raw.leaf, "branch-leaf:" + stage);
      } else {
        req(Array.isArray(raw.rows), "sql-result:" + stage);
      }
      return { begin, end, raw };
    }
    function matchesRow(raw, answer, stage) {
      must(raw.rows.length === 1, "row-count:" + stage);
      const r = raw.rows[0];
      must(r?.state === "terminal" && typeof r.terminal_json === "string", "nonterminal:" + stage);
      let val;
      try {
        val = JSON.parse(r.terminal_json);
      } catch {
        stop("REJECTED_EXPORT", "terminal-json:" + stage);
      }
      must(done(val, answer), "answer-row:" + stage);
    }
    const ar = read("A.terminal", ROW, key(p, A.v, "A"), o.statePath, "sqlite.all");
    matchesRow(ar.raw, p.A.answer, "A");
    seq("A-settled-read-before-transition", jr, ar.begin, ar.end, entering);
    const again = read("A.afterReady", ROW, key(p, A.v, "A"), o.statePath, "sqlite.all");
    seq("A-after-readiness-before-reclaim", ready, again.begin, again.end, rcb);
    matchesRow(again.raw, p.A.answer, "A.afterReady");
    must(
      again.raw.rows[0].terminal_json === ar.raw.rows[0].terminal_json,
      "changed-A-terminal-bytes",
    );
    const pre = read("B.absent", ABSENT, [p.session, p.B.run], o.statePath, "sqlite.all");
    const preBr = read("B.beforeBranch", BRANCH, [p.session], o.target, "SessionManager.getBranch");
    for (const r of [pre, preBr]) {
      seq("pre-B-absence", jr, r.begin, r.end, cb);
    }
    must(pre.raw.rows.length === 0, "B-preexisting-row");
    must(answerCount(preBr.raw.branch, p.B.answer) === 0, "B-preexisting-answer");
    const post = read("B.terminal", ROW, key(p, B.v, "B"), o.statePath, "sqlite.all");
    const postBr = read("B.afterBranch", BRANCH, [p.session], o.target, "SessionManager.getBranch");
    for (const r of [post, postBr]) {
      seq("post-B-read", ce, r.begin, r.end);
    }
    // Defer the content verdict until all other evidence, including closure, is bound.
    must(ce.v.leaf === postBr.raw.leaf, "fresh-active-answer");
    const wire = one("wire", "harness.requests");
    req(Array.isArray(wire.v.keys), "transport-snapshot");
    for (const [stage, c] of [
      ["A", A.v],
      ["B", B.v],
    ]) {
      must(
        wire.v.keys.some((k) => same(k, key(p, c, stage))),
        "wire-key:" + stage,
      );
      const receipt = one("admission." + stage, "harness.admissions");
      req(Array.isArray(receipt.v.identity) && str(receipt.v.service), "missing-identity:" + stage);
      must(
        same(receipt.v.identity, ident(c)) &&
          receipt.v.service === (stage === "A" ? o.service : t.now),
        "admission:" + stage,
      );
      if (stage === "A") {
        seq("A-admission-window", A, receipt, retA);
      } else {
        seq("B-admission-window", cb, receipt, retB);
      }
    }
    must(
      wire.v.keys.every((k) => same(k, key(p, A.v, "A")) || same(k, key(p, B.v, "B"))),
      "extra-wire-identity",
    );
    const td = one("teardown.begin", "fixture"),
      closed = one("teardown.end", "harness.close");
    for (const r of [...reads, wire]) {
      seq("before-teardown", r, td);
    }
    seq("wire-through-B-completion", ce, wire, td);
    req(closed.v.status === "fulfilled" && closed.v.root === x.root, "cleanup-not-confirmed");
    seq("cleanup", td, closed);
    req(open.n === 1 && closed.n === es.length, "incomplete-journal");
    req(consumed.size === es.length, "unknown-or-extra-observations");
    const rows = post.raw.rows;
    if (rows.length === 0) {
      return verdict("REJECTED_EXPORT", "missing-keyed-B-terminal", {
        type: "missing-B-terminal",
        arm: expectedArm,
        key: post.raw.args,
        readId: post.raw.id,
        rowCount: 0,
        root: x.root,
        statePath: o.statePath,
        target: o.target,
      });
    }
    if (
      rows.length === 1 &&
      rows[0]?.state === "terminal" &&
      typeof rows[0].terminal_json === "string"
    ) {
      const actual = parsed(rows[0].terminal_json, "invalid-B-terminal");
      const text = actual?.message?.content?.[0]?.text;
      if (typeof text === "string" && done(actual, text) && text !== p.B.answer) {
        return verdict("REJECTED_EXPORT", "answer-row:B", {
          type: "wrong-B-terminal-answer",
          arm: expectedArm,
          key: post.raw.args,
          readId: post.raw.id,
          terminalSha256: digest(rows[0].terminal_json),
          root: x.root,
          statePath: o.statePath,
          target: o.target,
        });
      }
    }
    matchesRow(post.raw, p.B.answer, "B");
    const count = answerCount(postBr.raw.branch, p.B.answer);
    const answer = postBr.raw.branch.find(
      (e) => e.message?.role === "assistant" && body(e.message, p.B.answer),
    );
    const isFreshFinal =
      answer && answer.id === postBr.raw.leaf && !preBr.raw.branch.some((e) => e.id === answer.id);
    if (count !== 1 || !isFreshFinal) {
      return verdict("REJECTED_EXPORT", count !== 1 ? "answer-branch:B" : "fresh-active-answer", {
        type: "wrong-B-active-answer",
        arm: expectedArm,
        key: post.raw.args,
        readId: postBr.raw.id,
        branchSha256: digest(JSON.stringify(postBr.raw.branch)),
        count,
        root: x.root,
        statePath: o.statePath,
        target: o.target,
      });
    }
    return verdict(
      x.kind === "synthetic" ? "SYNTHETIC_CONSISTENT" : "CONSISTENT_EXPORT_ONLY",
      "all-required-receipts-consistent",
      { arm: expectedArm, root: x.root, statePath: o.statePath, target: o.target },
    );
  } catch (e) {
    return verdict(e?.status ?? "INCONCLUSIVE", e?.reason ?? "malformed-or-incomplete-export");
  }
}

// Compare separate root receipts; no two-arm result when an arm lacks usable evidence.
export function reviewPair(planText, expectedHash, controlText, replacementText) {
  const a = reviewArm(planText, expectedHash, "control", controlText);
  const b = reviewArm(planText, expectedHash, "replacement", replacementText);
  const ok = new Set(["SYNTHETIC_CONSISTENT", "CONSISTENT_EXPORT_ONLY"]);
  if (!ok.has(a.status) || !ok.has(b.status)) {
    return {
      status: [a, b].some((x) => x.status === "REJECTED_EXPORT")
        ? "REJECTED_EXPORT"
        : "INCONCLUSIVE",
      arms: [a, b],
    };
  }
  if (
    a.status !== b.status ||
    ["root", "statePath", "target"].some((k) => a.detail[k] === b.detail[k])
  ) {
    return { status: "INCONCLUSIVE", reason: "mixed-source-or-shared-root", arms: [a, b] };
  }
  return { status: a.status, arms: [a, b] };
}
