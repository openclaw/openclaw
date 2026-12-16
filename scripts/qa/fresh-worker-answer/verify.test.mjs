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

for (const [name, reason, change] of [
  [
    "missing keyed B row",
    "row-count:B",
    (x) => {
      event(x, "B.terminal.end").v.rows = [];
    },
  ],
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
]) {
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
  ])
    assert.equal(reviewFreshWorkerAnswerFiles(control, invalid).exitCode, 2);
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
    assert.equal(verifyFreshWorkerAnswer(log, { ...base, [name]: 7 }).status, "RUN_FAILED");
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
    verifyFreshWorkerAnswer(log, { ...base, finalExists: { ...base.finalExists, exit: 0 } }).status,
    "RUN_FAILED",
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

test("unbound journal cannot certify a row contradiction", () => {
  const control = c(),
    replacement = r((x) => {
      event(x, "B.terminal.end").v.rows = [];
    });
  const result = reviewFreshWorkerAnswerFiles(control, { ...replacement, frozen: control.frozen });
  assert.equal(result.exitCode, 2);
  assert.equal(result.arms[1].reason, "row-count:B");
});
