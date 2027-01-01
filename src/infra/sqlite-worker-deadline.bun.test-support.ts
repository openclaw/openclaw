import assert from "node:assert/strict";

let elapsedMs = 0;
let wallMs = 10_000;
Date.now = () => wallMs;
process.hrtime.bigint = () => BigInt(elapsedMs) * 1_000_000n;
const { readSqliteWorkerAdmissionDecision } = await import("./sqlite-worker-contract.js");

function request() {
  const admission = readSqliteWorkerAdmissionDecision({
    stage: "commit",
    deadlineMs: 1_000,
    decision: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
  });
  assert.ok(admission);
  return admission;
}

const forward = request();
const backward = request();
wallMs += 5_000;
elapsedMs = 999;
const expiredEarly = forward.expired();
wallMs -= 10_000;
elapsedMs = 1_000;
const expiredAtDeadline = backward.expired();
assert.deepEqual(
  { expiredEarly, expiredAtDeadline },
  { expiredEarly: false, expiredAtDeadline: true },
);
assert.notEqual(Atomics.compareExchange(backward.decision, 0, 0, 1), 0);
