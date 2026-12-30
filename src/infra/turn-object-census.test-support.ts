import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate } from "node:timers/promises";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import {
  enableTurnObjectCensus,
  readTurnObjectCensus,
  registerTurnObject,
  runWithTurnObjectCensus,
} from "./turn-object-census.js";

const gc = globalThis.gc;
assert.ok(gc);

const age = 10 * 60_000;
let now = 0;
Object.defineProperty(performance, "now", { value: () => now });

function makeTargets() {
  const kinds = ["attempt_context", "host_capability_snapshot", "session_patch_entry"] as const;
  return kinds.map((kind) => {
    const target = { linked: [new Uint8Array(1024)] };
    registerTurnObject(kind, target);
    return new WeakRef(target);
  });
}

async function collect(until: () => boolean) {
  for (let attempt = 0; attempt < 80; attempt++) {
    await setImmediate();
    gc!();
    await setImmediate();
    if (until()) {
      return;
    }
  }
  assert.fail("Expected weak targets and finalization callbacks to clear");
}

const control = await runWithTurnObjectCensus(
  "codex",
  "announce",
  undefined,
  async () => makeTargets(),
  () => "ok",
);
assert.deepEqual(readTurnObjectCensus(), []);
enableTurnObjectCensus();

const heldTargets = [{ linked: [new Uint8Array(1024)] }];
const measured = Promise.withResolvers<WeakRef<{ linked: Uint8Array[] }>[]>();
const finish = Promise.withResolvers<void>();
const run = runWithTurnObjectCensus(
  "codex",
  "announce",
  undefined,
  async () => {
    measured.resolve(makeTargets());
    registerTurnObject("attempt_context", heldTargets[0]);
    await finish.promise;
  },
  () => "error",
);
const witnesses = [...control, ...(await measured.promise)];
assert.equal(readTurnObjectCensus().find((row) => row.kind === "attempt_context")?.live, 2);
await collect(
  () =>
    witnesses.every((ref) => ref.deref() === undefined) &&
    readTurnObjectCensus().reduce((sum, row) => sum + row.finalized, 0) === 3,
);
finish.resolve();
await run;
now = age;
assert.equal(readTurnObjectCensus().find((row) => row.outcome === "error")?.liveSettled, 0);
now++;
assert.deepEqual(
  readTurnObjectCensus().filter((row) => row.liveSettled > 0),
  [
    {
      kind: "attempt_context",
      harness: "codex",
      trigger: "announce",
      outcome: "error",
      created: 2,
      finalized: 1,
      live: 1,
      liveSettled: 1,
    },
  ],
);
assert.equal(heldTargets[0]?.linked[0]?.length, 1024);
const agedWitness = new WeakRef(heldTargets[0]!);
heldTargets.length = 0;
await collect(
  () =>
    agedWitness.deref() === undefined &&
    readTurnObjectCensus().every((row) => row.live === 0 && row.liveSettled === 0),
);

const runWithSettledScope = await runWithTurnObjectCensus(
  "embedded",
  "heartbeat",
  undefined,
  async () => {
    registerTurnObject("session_patch_entry", {});
    return AsyncLocalStorage.snapshot();
  },
  () => "ok",
);
await collect(() => readTurnObjectCensus().every((row) => row.live === 0));
now += age + 1;
const latePatch = {};
runWithSettledScope(() => registerTurnObject("session_patch_entry", latePatch));
assert.equal(
  readTurnObjectCensus().find((row) => row.harness === "embedded" && row.outcome === "ok")
    ?.liveSettled,
  1,
);
assert.equal(Object.keys(latePatch).length, 0);

await runWithTurnObjectCensus(
  undefined,
  "chat",
  {},
  () =>
    runWithTurnObjectCensus(
      "codex",
      "subagent",
      {},
      async () => {},
      () => "ok",
    ),
  () => "ok",
);
assert.deepEqual(
  readTurnObjectCensus()
    .filter(
      (row) =>
        row.kind === "attempt_context" &&
        (row.trigger === "chat" || row.trigger === "subagent") &&
        row.created > 0,
    )
    .map(({ harness, trigger, outcome }) => ({ harness, trigger, outcome })),
  [
    { harness: "codex", trigger: "subagent", outcome: "ok" },
    { harness: undefined, trigger: "chat", outcome: "ok" },
  ],
);

async function finishReply(signalOwner: "upstream" | "operation") {
  const upstreamAbortSignal = new AbortController().signal;
  const operation = createReplyOperation({
    sessionKey: `agent:main:${signalOwner}`,
    sessionId: signalOwner,
    resetTriggered: false,
    upstreamAbortSignal,
  });
  const signal = signalOwner === "upstream" ? upstreamAbortSignal : operation.abortSignal;
  const witness = new WeakRef(operation);
  operation.complete();
  await operation.ownerSettlement;
  return { signal, witness };
}

const finishedReplies = await Promise.all([finishReply("upstream"), finishReply("operation")]);
await collect(() => finishedReplies.every(({ witness }) => witness.deref() === undefined));
assert.ok(finishedReplies.every(({ signal }) => !signal.aborted));
