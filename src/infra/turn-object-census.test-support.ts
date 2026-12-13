import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import {
  createTurnObjectCensus,
  enableTurnObjectCensus,
  readTurnObjectCensus,
  runWithTurnObjectCensus,
} from "./turn-object-census.js";

const gc = globalThis.gc;
assert.ok(gc);

const age = 10 * 60_000;
let now = 0;
const control = createTurnObjectCensus();
const measured = createTurnObjectCensus(() => now);
measured.enable();
const controlScope = control.createScope("codex", "announce");
const scope = measured.createScope("codex", "announce");

function makeTargets() {
  const ids = ["attempt_context", "host_capability_snapshot", "session_patch_entry"] as const;
  return ids.map((kind) => {
    const withCensus = { linked: [new Uint8Array(1024)] };
    const withoutCensus = { linked: [new Uint8Array(1024)] };
    measured.register(scope, kind, withCensus);
    control.register(controlScope, kind, withoutCensus);
    return [new WeakRef(withCensus), new WeakRef(withoutCensus)];
  });
}

const witnesses = makeTargets();
let retained: { linked: Uint8Array[] } | undefined = { linked: [new Uint8Array(1024)] };
measured.register(scope, "attempt_context", retained);
assert.equal(measured.snapshot().find((row) => row.kind === "attempt_context")?.live, 2);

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

await collect(
  () =>
    witnesses.every((pair) => pair.every((ref) => ref.deref() === undefined)) &&
    measured.snapshot().reduce((sum, row) => sum + row.finalized, 0) === 3,
);
assert.deepEqual(control.snapshot(), []);
measured.settle(scope, "error");
now = age;
assert.equal(measured.snapshot().find((row) => row.outcome === "error")?.liveSettled, 0);
now++;
assert.deepEqual(
  measured.snapshot().filter((row) => row.liveSettled > 0),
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
assert.equal(retained.linked[0]?.length, 1024);
const agedWitness = new WeakRef(retained);
retained = undefined;
await collect(
  () =>
    retained === undefined &&
    agedWitness.deref() === undefined &&
    measured.snapshot().every((row) => row.live === 0 && row.liveSettled === 0),
);

const emptyScope = measured.createScope("embedded", "heartbeat");
function registerEphemeral() {
  measured.register(emptyScope, "session_patch_entry", {});
}
registerEphemeral();
measured.settle(emptyScope, "ok");
await collect(() => measured.snapshot().every((row) => row.live === 0));
now += age + 1;
const latePatch = {};
measured.register(emptyScope, "session_patch_entry", latePatch);
assert.equal(
  measured.snapshot().find((row) => row.harness === "embedded" && row.outcome === "ok")
    ?.liveSettled,
  1,
);
assert.equal(Object.keys(latePatch).length, 0);

enableTurnObjectCensus();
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
    .filter((row) => row.created > 0)
    .map(({ harness, trigger, outcome }) => ({ harness, trigger, outcome })),
  [
    { harness: "codex", trigger: "subagent", outcome: "ok" },
    { harness: undefined, trigger: "chat", outcome: "ok" },
  ],
);
