import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { reviewFreshWorkerAnswerFiles, verifyFreshWorkerAnswer } from "./verify.mjs";

const hash = (data) => createHash("sha256").update(data).digest("hex");
const event = (envelope, tag) => envelope.events.find((e) => e.tag === tag);
const noop = () => {};

function armFiles(arm, change = noop) {
  const envelope = JSON.parse(
    readFileSync(new URL("./fixtures/synthetic-" + arm + ".json", import.meta.url), "utf8"),
  );
  // Test doubles stay in memory. No simulated runner output is written as run evidence.
  envelope.kind = "observed";
  change(envelope);
  envelope.events.forEach((e, i) => {
    e.n = i + 1;
  });
  const freeze = envelope.events.findIndex((e) => e.tag === "teardown.begin");
  const frozen = JSON.stringify({
    phase: "unit-only",
    status: "observed",
    error: null,
    events: envelope.events.slice(0, freeze),
  });
  Object.assign(envelope.events[freeze].v, { lastPhase: "unit-only", frozenSha256: hash(frozen) });
  return {
    frozen,
    export: JSON.stringify(envelope),
    cleanup: JSON.stringify({
      root: envelope.root,
      confirmed: true,
      afterFreeze: [],
      cleanupLog: [{ name: "unit-only", status: "fulfilled" }],
    }),
  };
}

function makeLog(control, replacement) {
  const lines = ["test reporter output"];
  for (const [arm, files] of Object.entries({ control, replacement })) {
    for (const [name, value] of Object.entries(files)) {
      const data = Buffer.from(value).toString("base64");
      const total = Math.ceil(data.length / 1000);
      for (let i = 0; i < total; i++) {
        lines.push(
          "FWA02-EXPORT " +
            JSON.stringify({
              arm,
              name,
              sha: hash(value),
              part: i + 1,
              total,
              data: data.slice(i * 1000, (i + 1) * 1000),
            }),
        );
      }
    }
  }
  return Buffer.from(lines.join("\n") + "\n");
}

function receipt(bytes) {
  return {
    sourcePin: "e033ae5c1b813ddfb172e321def784129d4bc927",
    nativeRunId: "fa631909-7446-40dc-995f-a07f31a156e8",
    file: "src/worker/worker.fresh-owner-settled-answer.test.ts",
    title: "observes a fresh owner's durable answer only after the original execution settled",
    stdoutSha256: hash(bytes),
    selectorExit: 0,
    launcherExit: 0,
    supervisorExit: 0,
    containerName: "unit-only",
    finalExists: { containerName: "unit-only", exit: 1 },
  };
}

const c = () => armFiles("control");
const r = (change) => armFiles("replacement", change);

test("selector consistency and receipt qualification are separate", () => {
  const control = c(),
    replacement = r();
  assert.deepEqual(reviewFreshWorkerAnswerFiles(control, replacement), {
    status: "CONSISTENT_EXPORT_ONLY",
    exitCode: 0,
  });
  const log = makeLog(control, replacement);
  assert.deepEqual(verifyFreshWorkerAnswer(log, receipt(log)), {
    status: "CONSISTENT_RECEIPTS_ONLY",
    exitCode: 0,
  });
});

for (const [name, reason, change] of /** @type {const} */ ([
  [
    "missing active B answer",
    "answer-branch:B",
    (x) => {
      event(x, "B.afterBranch.end").v.branch.at(-1).message.content[0].text = "absent";
    },
  ],
  [
    "crossed A terminal bytes",
    "answer-row:B",
    (x) => {
      event(x, "B.terminal.end").v.rows[0].terminal_json = event(
        x,
        "A.terminal.end",
      ).v.rows[0].terminal_json;
    },
  ],
  [
    "duplicate physical start",
    "duplicate:enter.B",
    (x) => {
      x.events.splice(
        x.events.indexOf(event(x, "return.B")),
        0,
        structuredClone(event(x, "enter.B")),
      );
    },
  ],
  [
    "duplicate active answer",
    "answer-branch:B",
    (x) => {
      const branch = event(x, "B.afterBranch.end").v.branch;
      branch.splice(-1, 0, { ...structuredClone(branch.at(-1)), id: "unit-duplicate" });
      branch.at(-1).parentId = "unit-duplicate";
    },
  ],
  [
    "premature final read",
    "order:post-B-read",
    (x) => {
      const begin = event(x, "B.terminal.begin");
      x.events.splice(x.events.indexOf(begin), 1);
      x.events.splice(x.events.indexOf(event(x, "completed.B")), 0, begin);
    },
  ],
  [
    "no abandoned original service",
    "service-transition",
    (x) => {
      event(x, "transition").v.abandonedAfter = [];
    },
  ],
  [
    "wrong admitted epoch",
    "admission:B",
    (x) => {
      event(x, "admission.B").v.identity[2]++;
    },
  ],
])) {
  test("caller success cannot excuse " + name, () => {
    const replacement = r(change);
    assert.equal(event(JSON.parse(replacement.export), "completed.B").v.status, "completed");
    const result = reviewFreshWorkerAnswerFiles(c(), replacement);
    assert.equal(result.exitCode, 1);
    assert.equal(result.arms[1].reason, reason);
  });
}

test("second-stage review rejects synthetic examples and crossed freeze/cleanup records", () => {
  const control = c(),
    replacement = r();
  const observed = JSON.parse(replacement.export);
  observed.kind = "synthetic";
  for (const invalid of [
    { ...replacement, export: JSON.stringify(observed) },
    { ...replacement, frozen: control.frozen },
    { ...replacement, cleanup: control.cleanup },
    {
      ...replacement,
      cleanup: JSON.stringify({ ...JSON.parse(replacement.cleanup), confirmed: false }),
    },
    {
      ...replacement,
      cleanup: JSON.stringify({ ...JSON.parse(replacement.cleanup), afterFreeze: ["late work"] }),
    },
  ]) {
    assert.equal(reviewFreshWorkerAnswerFiles(control, invalid).exitCode, 2);
  }
});

test("consistent-looking export cannot erase a failure recorded at the freeze", () => {
  const replacement = r(),
    x = JSON.parse(replacement.export);
  const frozen = JSON.stringify({
    ...JSON.parse(replacement.frozen),
    status: "incomplete-or-contradictory",
    error: "AssertionError",
  });
  event(x, "teardown.begin").v.frozenSha256 = hash(frozen);
  const result = reviewFreshWorkerAnswerFiles(c(), {
    ...replacement,
    frozen,
    export: JSON.stringify(x),
  });
  assert.equal(result.reason, "unbound-or-incomplete-freeze:replacement");
});

test("a recomputed freeze digest cannot excuse a different journal prefix", () => {
  const replacement = r(),
    x = JSON.parse(replacement.export),
    f = JSON.parse(replacement.frozen);
  f.events.pop();
  const frozen = JSON.stringify(f);
  event(x, "teardown.begin").v.frozenSha256 = hash(frozen);
  assert.equal(
    reviewFreshWorkerAnswerFiles(c(), { ...replacement, frozen, export: JSON.stringify(x) })
      .exitCode,
    2,
  );
});

test("the outer result needs three independently obtained exits and a final same-name absence", () => {
  const log = makeLog(c(), r()),
    base = receipt(log);
  for (const name of ["selectorExit", "launcherExit", "supervisorExit"]) {
    assert.equal(verifyFreshWorkerAnswer(log, { ...base, [name]: null }).reason, "unknown:" + name);
    assert.equal(
      verifyFreshWorkerAnswer(log, { ...base, [name]: 7 }).reason,
      "unqualified-exit:" + name,
    );
  }
  for (const finalExists of [
    null,
    { containerName: "other", exit: 1 },
    { containerName: "unit-only", exit: 125 },
  ]) {
    assert.equal(
      verifyFreshWorkerAnswer(log, { ...base, finalExists }).reason,
      "unknown-final-absence",
    );
  }
  assert.equal(
    verifyFreshWorkerAnswer(log, { ...base, finalExists: { ...base.finalExists, exit: 0 } }).reason,
    "container-still-present",
  );
});

test("captured stream loss, duplicate chunks, digest changes and stale stdout remain inconclusive", () => {
  const log = makeLog(c(), r()),
    lines = log.toString().trimEnd().split("\n");
  assert.equal(
    verifyFreshWorkerAnswer(log, { ...receipt(log), stdoutSha256: "0".repeat(64) }).reason,
    "unbound-launcher-stdout",
  );
  for (const contents of [
    lines.slice(0, -1),
    [...lines, lines.at(-1)],
    [lines[0], lines[1].replace(/"data":"./, '"data":"!'), ...lines.slice(2)],
    ["PASS"],
  ]) {
    const bytes = Buffer.from(contents.join("\n") + "\n");
    assert.equal(verifyFreshWorkerAnswer(bytes, receipt(bytes)).exitCode, 2);
  }
});

test("only a completed exact-key empty B read is a bound missing answer", () => {
  const final = (change, alter = {}) => {
    const files = r((x) => {
      const end = event(x, "B.terminal.end");
      end.v.rows = [];
      change(x, end.v);
    });
    const bytes = makeLog(c(), files);
    return verifyFreshWorkerAnswer(bytes, {
      ...receipt(bytes),
      selectorExit: 1,
      launcherExit: 1,
      supervisorExit: 1,
      ...alter,
    });
  };
  const missing = final(noop);
  assert.equal(missing.exitCode, 1);
  assert.equal(missing.contradiction.type, "missing-B-terminal");
  assert.equal(missing.contradiction.rowCount, 0);
  assert.deepEqual(missing.contradiction.key, [
    "fault-session",
    2,
    "fresh-answer-B",
    "fault-turn:1",
  ]);
  for (const change of [
    (_, end) => {
      end.status = "rejected";
    },
    (_, end) => {
      end.args = ["wrong-key"];
    },
    (_, end) => {
      delete end.rows;
    },
    (_, end) => {
      end.rows = [{}, {}];
    },
    (x) => {
      x.events = x.events.filter((e) => e.tag !== "B.terminal.end");
    },
    (x) => {
      event(x, "teardown.end").v.status = "rejected";
    },
  ]) {
    assert.equal(final(change).exitCode, 2);
  }
  assert.equal(final(noop, { finalExists: null }).exitCode, 2);
  assert.equal(final(noop, { selectorExit: null }).exitCode, 2);
});

test("unbound journal cannot certify a row contradiction", () => {
  const control = c(),
    replacement = r((x) => {
      event(x, "B.terminal.end").v.rows = [];
    });
  const result = reviewFreshWorkerAnswerFiles(control, { ...replacement, frozen: control.frozen });
  assert.equal(result.exitCode, 2);
  assert.equal(result.arms[1].reason, "missing-keyed-B-terminal");
});

test("readiness does not stand in for A's unchanged keyed terminal", () => {
  for (const arm of ["control", "replacement"]) {
    const pair = (change) =>
      reviewFreshWorkerAnswerFiles(
        armFiles("control", arm === "control" ? change : noop),
        armFiles("replacement", arm === "replacement" ? change : noop),
      );
    assert.equal(
      pair((x) => {
        x.events = x.events.filter((e) => !e.tag.startsWith("A.afterReady"));
      }).exitCode,
      2,
    );
    const changed = pair((x) => {
      event(x, "A.afterReady.end").v.rows[0].terminal_json += " ";
    });
    assert.ok(changed.arms.some((a) => a.reason === "changed-A-terminal-bytes"));
    const late = pair((x) => {
      const read = x.events.filter((e) => e.tag.startsWith("A.afterReady"));
      x.events = x.events.filter((e) => !read.includes(e));
      x.events.splice(x.events.indexOf(event(x, "claim-route.B")) + 1, 0, ...read);
    });
    assert.ok(late.arms.some((a) => a.reason === "order:A-after-readiness-before-reclaim"));
    const substitute = pair((x) => {
      event(x, "claim-route.begin").v.method = event(x, "claim-route.B").v.method =
        "settleRun+prepareRun";
    });
    assert.ok(substitute.arms.some((a) => a.reason === "claim-route-method"));
    const stale = pair((x) => {
      event(x, "placement.B").v.epoch = event(x, "placement.A").v.epoch;
    });
    assert.ok(stale.arms.some((a) => a.reason === "reclaim-epoch"));
  }
});

test("the literal cannot be hidden in longer or multipart assistant content", () => {
  for (const tag of ["B.beforeBranch", "B.afterBranch"]) {
    const replacement = r((x) => {
      const read = event(x, tag + ".end").v,
        branch = read.branch;
      const entry = {
        id: "embedded",
        parentId: null,
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "also FWA02 ans" },
            { type: "text", text: "wer B inside" },
          ],
        },
      };
      branch.unshift(entry);
      if (branch.length > 1) {
        branch[1].parentId = entry.id;
      }
      read.leaf = branch.at(-1).id;
    });
    const result = reviewFreshWorkerAnswerFiles(c(), replacement);
    assert.equal(result.exitCode, 1);
    assert.equal(
      result.arms[1].reason,
      tag === "B.beforeBranch" ? "B-preexisting-answer" : "answer-branch:B",
    );
  }
});

test("a wrong keyed B answer is typed; an observation timeout or missing cleanup is not", () => {
  const replacement = r((x) => {
    const row = event(x, "B.terminal.end").v.rows[0];
    const terminal = JSON.parse(row.terminal_json);
    terminal.message.content[0].text = "different observed answer";
    row.terminal_json = JSON.stringify(terminal);
  });
  const run = (files) => {
    const bytes = makeLog(c(), files);
    return verifyFreshWorkerAnswer(bytes, {
      ...receipt(bytes),
      nativeRunId: "fa631909-7446-40dc-995f-a07f31a156e8",
      file: "src/worker/worker.fresh-owner-settled-answer.test.ts",
      title: "observes a fresh owner's durable answer only after the original execution settled",
      selectorExit: 1,
      launcherExit: 1,
      supervisorExit: 1,
    });
  };
  const wrong = run(replacement);
  assert.equal(wrong.exitCode, 1);
  assert.equal(wrong.contradiction.type, "wrong-B-terminal-answer");
  assert.deepEqual(wrong.contradiction.key, ["fault-session", 2, "fresh-answer-B", "fault-turn:1"]);
  const frozen = JSON.stringify({
    ...JSON.parse(replacement.frozen),
    status: "incomplete",
    error: "observation deadline",
  });
  const envelope = JSON.parse(replacement.export);
  event(envelope, "teardown.begin").v.frozenSha256 = hash(frozen);
  assert.equal(run({ ...replacement, frozen, export: JSON.stringify(envelope) }).exitCode, 2);
  assert.equal(
    run({
      ...replacement,
      cleanup: JSON.stringify({ ...JSON.parse(replacement.cleanup), confirmed: false }),
    }).exitCode,
    2,
  );
});
