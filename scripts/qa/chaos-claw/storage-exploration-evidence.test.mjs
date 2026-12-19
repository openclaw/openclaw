import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { before, test } from "node:test";
import { rankForward } from "./lineage-planner.ts";
import { assessDiscoveryJournal, decodeJournal } from "./storage-exploration-evidence.mjs";
import { completeReplayMiss, strictDeletion } from "./storage-replay-boundary.ts";

const digest = (b) => createHash("sha256").update(b).digest("hex");
const archiveHash = "f0dbd2565ed0502bc4afa0814fad1d9cc3e762c3523c595c9c3eb52f0c15b3f9";
const journalHash = "72dbaf15cd3976a60a4dd6df01eb53e6c58369424ca42888911131949561bfd8";
const [oldPin, fixedPin] = [
  "c70016fa44798879dfa0b5d086f74a1afeb162cb",
  "ed45b377bdc698c0f68d846b7c0b831cc45b7291",
];
let authentic;
before(async () => {
  const archive = process.env.CC_DISCOVERY_ARCHIVE;
  const journal = process.env.CC_DISCOVERY_JOURNAL;
  assert.notEqual(
    archive === undefined,
    journal === undefined,
    "select exactly one discovery input",
  );
  let raw;
  if (archive !== undefined) {
    assert.ok(archive.trim(), "empty archive path");
    const zip = readFileSync(archive);
    assert.equal(digest(zip), archiveHash);
    const { default: JSZip } = await import("jszip");
    const member = (await JSZip.loadAsync(zip)).file("chaos-storage-exploration/decisions.jsonl");
    assert.ok(member && !member.dir, "missing original journal member");
    raw = await member.async("nodebuffer");
  } else {
    assert.ok(journal?.trim(), "empty journal path");
    raw = readFileSync(journal);
  }
  assert.equal(raw.byteLength, 555466);
  assert.equal(digest(raw), journalHash);
  authentic = decodeJournal(raw.toString("utf8"));
  assert.equal(authentic.rows.length, 306);
  assert.ok(authentic.complete);
});
const kind = (rows, k, p) =>
  rows.filter((r) => r.kind === k && (p === undefined || r.value.pass === p));
const v = (r) => r.value.value;
const resultOf = (rows, k) => kind(rows, k)[0].value;
function changed(edit, check) {
  const rows = structuredClone(authentic.rows);
  edit(rows);
  let prev = "root",
    bytes = "";
  const refs = new Map();
  for (const [i, r] of rows.entries()) {
    const line =
      JSON.stringify({ seq: i + 1, prev, kind: r.kind, value: r.value }, (_key, x) =>
        typeof x === "string" && refs.has(x) ? refs.get(x) : x,
      ) + "\n";
    prev = digest(line);
    refs.set(r.ref, prev);
    bytes += line;
  }
  const j = decodeJournal(bytes);
  assert.ok(j.complete);
  const out = assessDiscoveryJournal(j);
  check?.(j.rows, out);
  return out;
}
const refused = (result, dimension) => {
  assert.equal(result[dimension], "unconfirmed");
  assert.ok(result.issues.length > 0);
};
test("reconstructs the archived 16-action witness and retains it after the four-action miss", () => {
  const out = assessDiscoveryJournal(authentic);
  assert.deepEqual(out.issues, []);
  assert.equal(out.plannerInfluence, "demonstrated");
  assert.equal(out.replay, "rediscovered");
  assert.equal(out.deletion, "not-reproduced");
  assert.equal(resultOf(authentic.rows, "deletion-replay").actions.length, 4);
  assert.deepEqual(out.best, resultOf(authentic.rows, "discovery").prefix);
  assert.equal(out.best.length, 16);
});
test("rejects agreeing summary signatures not supported by either pair", () => {
  refused(
    changed((rows) => {
      for (const k of ["discovery", "prefix-replay"]) {
        const x = resultOf(rows, k);
        x.signature = "same";
        x.first.signature = "same-first";
      }
    }),
    "replay",
  );
});
test("rejects duplicate and substituted same-pass proof references at either discrepancy", () => {
  for (const first of [true, false])
    for (const duplicate of [true, false]) {
      refused(
        changed((rows) => {
          const x = resultOf(rows, "prefix-replay"),
            proof = (first ? x.first : x).proof;
          proof[1] = duplicate ? proof[0] : kind(rows, "initial", 1)[0].ref;
        }),
        "replay",
      );
    }
});
test("rejects reversed pinned reader direction even with distinct bound requests", () => {
  refused(
    changed((rows) => {
      const p = v(kind(rows, "paired-read", 1).at(-1)).pair;
      const a = p[oldPin],
        b = p[fixedPin];
      p[oldPin] = { ...b, request: a.request };
      p[fixedPin] = { ...a, request: b.request };
    }),
    "replay",
  );
});
test("rejects substituted snapshots, reader requests, keyed digests, leaves and ordered ancestors", () => {
  for (const field of ["snapshot", "request", "key", "digest", "leaf", "path"]) {
    refused(
      changed((rows) => {
        const p = v(kind(rows, "paired-read", 1).at(-1)),
          arm = p.pair[fixedPin];
        if (field === "snapshot") p.after = p.before;
        if (field === "request") arm.request = v(kind(rows, "reader-calls", 1)[0]).fixedRequest;
        if (field === "key") arm.key = "different";
        if (field === "digest") arm.digest = "0".repeat(64);
        if (field === "leaf") arm.leaf = p.reference.event;
        if (field === "path") arm.path.reverse();
      }),
      "replay",
    );
  }
});
test("rejects invented, missing, reordered and future planner evidence despite internally reranked choices", () => {
  for (const edit of [
    "invented",
    "missing",
    "reordered",
    "future",
    "unwitnessed",
    "omitted-effect",
  ]) {
    const out = changed((rows) => {
      const row = kind(rows, "decision-input", 0).find((r) => v(r).withheld),
        i = v(row).input;
      const c = v(kind(rows, "choice", 0).find((r) => v(r).inputRef === row.ref));
      if (edit === "invented") i.history[0].id = "another operand";
      if (edit === "missing") {
        i.history.pop();
        i.step--;
        c.step = i.step;
      }
      if (edit === "reordered") i.history.reverse();
      if (edit === "future") i.witnesses[0].receipt = kind(rows, "decision", 0).at(-1).ref;
      if (edit === "unwitnessed")
        i.witnesses[0].receipt = kind(rows, "decision", 0).find(
          (r) => v(r).outcome.kind === "cursor-only",
        ).ref;
      if (edit === "omitted-effect") i.witnesses.pop();
      c.live = rankForward(i);
      c.ranks = c.live.ranks;
      c.baseline = rankForward({
        ...i,
        supports: i.supports.filter((s) => s.receipt !== v(row).withheld),
      });
    });
    refused(out, "plannerInfluence");
    refused(out, "replay");
  }
});
function claimReduction(rows) {
  const d = resultOf(rows, "deletion-replay");
  d.outcome = "reproduced";
  resultOf(rows, "terminal").deletion = "reproduced";
  resultOf(rows, "best-supported").independentlyReproduced = d.prefix;
  return d;
}
test("rejects an unchanged prefix, reordered deletion and substituted operand", () => {
  for (const edit of ["unchanged", "order", "operand"]) {
    const out = changed((rows) => {
      const d = claimReduction(rows),
        full = resultOf(rows, "prefix-replay");
      if (edit === "unchanged") d.actions = structuredClone(full.prefix);
      if (edit === "order") [d.actions[0], d.actions[1]] = [d.actions[1], d.actions[0]];
      if (edit === "operand") d.actions.at(-1).chosen.alias = "other";
    });
    assert.equal(out.replay, "rediscovered");
    refused(out, "deletion");
    assert.equal(out.best.length, 16);
  }
});
test("rejects a valid deletion request if different actions were performed", () => {
  const out = changed((rows) => {
    const d = claimReduction(rows),
      full = resultOf(rows, "prefix-replay");
    d.actions = full.prefix.slice(0, 3).concat(full.prefix.slice(-1));
    assert.ok(strictDeletion(full.prefix, d.actions));
  });
  refused(out, "deletion");
  assert.equal(out.replay, "rediscovered");
});
test("keeps a cursor-only attempt out of the observed transition list", () => {
  const out = changed((rows) => {
    const e = v(kind(rows, "decision", 0).find((r) => v(r).outcome.kind === "cursor-only"));
    e.outcome = { kind: "observed", edge: "navigate-ancestor" };
    e.status = e.outcome.kind;
  });
  refused(out, "plannerInfluence");
  refused(out, "replay");
});
test("rejects reuse of the previous store or reader handle even with fresh outer receipts", () => {
  for (const replaceStore of [false, true]) {
    const out = changed((rows) => {
      if (replaceStore) {
        const old = v(kind(rows, "append-witness", 1)[0]).state.file;
        const copied = v(kind(rows, "append-witness", 0)[0]).state.file;
        for (const r of rows)
          if (r.value.pass === 1)
            r.value = JSON.parse(JSON.stringify(r.value, (_key, x) => (x === old ? copied : x)));
      } else {
        v(kind(rows, "paired-read", 1)[0]).pair[fixedPin].connection = v(
          kind(rows, "after-pair", 0)[0],
        ).connection;
      }
    });
    refused(out, "replay");
  }
});
test("rejects copied full-replay proof and a forged reduction success while preserving the full witness", () => {
  for (const copy of [false, true]) {
    const out = changed((rows) => {
      const d = claimReduction(rows),
        f = resultOf(rows, "prefix-replay");
      if (copy) {
        d.first.proof = f.first.proof;
        d.proof = f.proof;
        d.signature = f.signature;
      }
    });
    refused(out, "deletion");
    assert.equal(out.replay, "rediscovered");
    assert.equal(out.best.length, 16);
  }
});
function agreement(rows, pass = 2) {
  for (const r of kind(rows, "paired-read", pass)) {
    const pair = v(r).pair;
    pair[oldPin] = {
      ...structuredClone(pair[fixedPin]),
      request: pair[oldPin].request,
      connection: "synthetic-control-" + r.seq,
    };
  }
  for (const x of [...rows]) {
    if (
      x.value.pass === pass &&
      ["discrepancy", "first-discrepancy", "directional-candidate"].includes(x.kind)
    )
      rows.splice(rows.indexOf(x), 1);
  }
  Object.assign(resultOf(rows, pass === 1 ? "prefix-replay" : "deletion-replay"), {
    status: "not-reproduced",
    first: null,
    signature: null,
    proof: [],
  });
}
test("distinguishes a fully witnessed full-replay miss from a shortened full replay", () => {
  for (const truncate of [false, true]) {
    const out = changed((rows) => {
      agreement(rows, 1);
      for (const x of [...rows]) {
        if (x.value.pass === 2 || x.kind === "deletion-replay") rows.splice(rows.indexOf(x), 1);
      }
      resultOf(rows, "prefix-replay").sameFirstAndFinal = false;
      Object.assign(resultOf(rows, "terminal"), {
        status: "not-reproduced",
        fullReplayConfirmed: false,
        deletion: "not-attempted",
        deletionReceipt: null,
      });
      Object.assign(resultOf(rows, "best-supported"), {
        status: "not-reproduced",
        fullConfirmed: false,
        independentlyReproduced: null,
        label: "unminimized",
      });
      if (truncate) rows.splice(rows.indexOf(kind(rows, "decision", 1).at(-1)), 1);
    });
    if (truncate) refused(out, "replay");
    else {
      assert.deepEqual(out.issues, []);
      assert.equal(out.replay, "not-reproduced");
    }
    assert.equal(out.best, null);
    assert.equal(out.fullFinding, null);
  }
});
test("classifies a complete joined agreement as a miss without erasing the full witness", () => {
  const out = changed(agreement);
  assert.deepEqual(out.issues, []);
  assert.equal(out.replay, "rediscovered");
  assert.equal(out.deletion, "not-reproduced");
  assert.equal(out.best.length, 16);
});
test("does not classify a truncated pair, a lost effect, a deadline or a failed cleanup as a miss", () => {
  for (const fault of ["paired-read", "decision", "timely", "rootAbsent", "joined", "deadline"]) {
    const out = changed((rows) => {
      agreement(rows);
      if (fault === "deadline")
        Object.assign(resultOf(rows, "deletion-replay"), {
          status: "incomplete",
          signature: "work-deadline",
        });
      else if (["timely", "rootAbsent", "joined"].includes(fault))
        v(kind(rows, "fixture-cleanup", 2)[0])[fault] = false;
      else rows.splice(rows.indexOf(kind(rows, fault, 2).at(-1)), 1);
    });
    refused(out, "deletion");
    assert.equal(out.replay, "rediscovered");
    assert.equal(out.best.length, 16);
  }
});
test("prefix exhaustion requires every requested action, witnessed completion and positive cleanup", () => {
  const a = resultOf(authentic.rows, "deletion-replay").actions,
    cleanup = v(kind(authentic.rows, "fixture-cleanup", 2)[0]);
  assert.ok(completeReplayMiss(a, a, a.length, false, null, cleanup));
  assert.equal(completeReplayMiss(a, a.slice(0, -1), a.length - 1, false, null, cleanup), false);
  assert.equal(completeReplayMiss(a, a, a.length - 1, false, null, cleanup), false);
  assert.equal(
    completeReplayMiss(a, a, a.length, false, null, { ...cleanup, callbackDone: false }),
    false,
  );
  assert.equal(completeReplayMiss(a, a, a.length, false, { kind: "availability" }, cleanup), false);
});
test("retains the joined full witness without qualifying a truncated reduction tail", () => {
  const cutoff = kind(authentic.rows, "paired-read", 2)[0].seq;
  const out = assessDiscoveryJournal({ rows: authentic.rows.slice(0, cutoff), complete: false });
  assert.equal(out.replay, "rediscovered");
  assert.equal(out.best.length, 16);
  refused(out, "deletion");
});

function recordOtherFullContradiction(rows, early) {
  const pairs = kind(rows, "paired-read", 1);
  const paired = early ? pairs[0] : pairs.at(-1);
  const actual = v(paired);
  const arm = actual.pair[fixedPin];
  const wrong = digest("synthetic full replay wrong digest");
  assert.notEqual(arm.digest, wrong);
  Object.assign(arm, { digest: wrong, difference: "digest" });

  const effect = kind(rows, "decision", 1).find((r) => v(r).receipt === actual.receipt);
  const note = kind(rows, "discrepancy", 1).find((r) => v(r).proof.at(-1) === effect.ref);
  const hit = v(note);
  const signature = JSON.parse(hit.signature);
  signature[2][1] = "digest";
  signature[2][3][2] = wrong;
  Object.assign(hit, { kind: "wrong-value", signature: JSON.stringify(signature) });
  const first = kind(rows, "first-discrepancy", 1)[0];
  if (early) first.value.value = structuredClone(hit);
  const cutoff = Math.max(note.seq, first.seq);
  for (const r of [...rows]) {
    if (
      (r.value.pass === 1 && r.seq > cutoff && r.kind !== "fixture-cleanup") ||
      r.value.pass === 2 ||
      r.kind === "deletion-replay"
    ) {
      rows.splice(rows.indexOf(r), 1);
    }
  }
  const f = resultOf(rows, "prefix-replay");
  const retained = new Set(kind(rows, "decision", 1).map((r) => r.ref));
  for (const key of ["coverage", "demonstratedRoutes"]) {
    f[key] = Object.fromEntries(Object.entries(f[key]).filter(([, ref]) => retained.has(ref)));
  }
  Object.assign(f, {
    status: "counterexample",
    prefix: hit.prefix,
    signature: hit.signature,
    first: structuredClone(v(first)),
    proof: hit.proof,
    sameFirstAndFinal: false,
  });
  Object.assign(resultOf(rows, "terminal"), {
    status: "counterexample",
    fullReplayConfirmed: false,
    deletion: "not-attempted",
    deletionReceipt: null,
  });
  Object.assign(resultOf(rows, "best-supported"), {
    status: "counterexample",
    fullConfirmed: false,
    independentlyReproduced: null,
    label: "unminimized",
  });
}

function checkOtherFullContradiction(early) {
  changed(
    (rows) => recordOtherFullContradiction(rows, early),
    (rows, out) => {
      assert.deepEqual(out.issues, []);
      assert.equal(out.replay, "new-contradiction");
      assert.equal(out.deletion, "not-attempted");
      assert.equal(out.best, null);
      const f = out.fullFinding;
      assert.equal(f.status, "counterexample");
      assert.equal(f.matchesDiscovery, false);
      assert.equal(f.requestedLength, 16);
      assert.equal(f.prefix.length, early ? 4 : 16);
      assert.equal(f.first.kind, early ? "wrong-value" : "availability");
      const summary = kind(rows, "prefix-replay")[0];
      assert.equal(f.summaryRef, summary.ref);
      const proof = f.proof.map((ref) => rows.find((r) => r.ref === ref));
      assert.deepEqual(
        proof.map((r) => r.kind),
        [
          "choice",
          "before-pair",
          "reader-calls",
          "after-pair",
          "store-transition",
          "paired-read",
          "decision",
        ],
      );
      assert.ok(proof.every((r) => r.value.pass === 1 && r.value.S === summary.value.session));
      const data = v(proof.at(-2));
      assert.equal(data.pair[fixedPin].difference, "digest");
      assert.equal(data.pair[fixedPin].digest, digest("synthetic full replay wrong digest"));
      assert.notEqual(data.pair[fixedPin].digest, data.reference.digest);
      const [reference, , fixed] = JSON.parse(f.signature);
      assert.equal(reference[3][2], data.reference.digest);
      assert.equal(fixed[3][2], data.pair[fixedPin].digest);
    },
  );
}

test("retains a different wrong digest on the last full-replay read without crediting reproduction", () => {
  checkOtherFullContradiction(false);
});
test("retains an early full-replay contradiction with its witnessed prefix and proof", () => {
  checkOtherFullContradiction(true);
});

test("credits a synthetic strict deletion only with a separate pass and matching first and final evidence", () => {
  const out = changed(
    (rows) => {
      const full = resultOf(rows, "prefix-replay");
      const source = rows.filter((r) => r.value.pass === 1);
      const keep = (_, i) => i < 9 || i > 11;
      const actions = full.prefix.filter(keep);
      assert.ok(strictDeletion(full.prefix, actions));
      assert.deepEqual(
        full.prefix.slice(9, 12).map((m) => [m.cursor, m.chosen.op, m.chosen.alias]),
        [
          ["n3", "navigate", "n2"],
          ["n2", "navigate", "n1"],
          ["n1", "navigate", "n3"],
        ],
      );
      assert.ok(
        kind(rows, "decision", 1)
          .slice(9, 12)
          .every((r) => v(r).outcome.kind === "cursor-only"),
      );

      const refs = new Map(
        source.map((r) => [r.ref, digest("synthetic deletion receipt " + r.seq)]),
      );
      const store = v(kind(rows, "append-witness", 1)[0]).state.file;
      const fresh = (x) =>
        JSON.parse(
          JSON.stringify(x, (_, s) => {
            if (typeof s !== "string") return s;
            if (refs.has(s)) return refs.get(s);
            if (s === store) return "0:1729";
            return s.replace(
              /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gu,
              (id) => "control-" + digest(id).slice(0, 32),
            );
          }),
        );
      const replacement = [];
      let step = -1;
      let input;
      for (const original of source) {
        const r = fresh(original),
          x = v(r);
        if (r.kind === "decision-input") step = x.input.step;
        if (!keep(null, step)) continue;
        r.value.pass = 2;
        if (r.kind === "fixture-start") x.pass = 2;
        const position = step > 11 ? step - 3 : step;
        if (r.kind === "decision-input") {
          input = x.input;
          input.history = input.history.filter(keep);
          input.step = position;
          input.remaining = actions.length - position;
        }
        if (x.binding) x.binding.step = position;
        if (r.kind === "choice") {
          x.step = position;
          x.live = rankForward(input, JSON.stringify([x.chosen.op, x.chosen.alias]));
          x.ranks = x.live.ranks;
        }
        if (x.prefix) x.prefix = x.prefix.filter(keep);
        replacement.push(r);
      }
      const old = rows.filter((r) => r.value.pass === 2);
      rows.splice(rows.indexOf(old[0]), old.length, ...replacement);
      const d = kind(rows, "deletion-replay")[0];
      const projection = fresh(full);
      delete projection.sameFirstAndFinal;
      d.value = {
        ...projection,
        prefix: actions,
        actions,
        outcome: "reproduced",
        fullReceipt: d.value.fullReceipt,
      };
      resultOf(rows, "terminal").deletion = "reproduced";
      resultOf(rows, "best-supported").independentlyReproduced = actions;
    },
    (rows, assessed) => {
      const full = assessed.fullFinding;
      const reduced = resultOf(rows, "deletion-replay");
      assert.equal(full.matchesDiscovery, true);
      assert.equal(reduced.signature, full.signature);
      assert.equal(reduced.first.signature, full.first.signature);
      const fullProof = new Set([...full.first.proof, ...full.proof]);
      for (const ref of [...reduced.first.proof, ...reduced.proof]) {
        assert.ok(!fullProof.has(ref));
        const owner = rows.find((r) => r.ref === ref);
        assert.equal(owner?.value.pass, 2);
        assert.equal(owner.value.S, reduced.session);
      }
    },
  );
  assert.deepEqual(out.issues, []);
  assert.equal(out.replay, "rediscovered");
  assert.equal(out.deletion, "reproduced");
  assert.equal(out.best.length, 13);
  assert.ok(strictDeletion(resultOf(authentic.rows, "prefix-replay").prefix, out.best));
});
