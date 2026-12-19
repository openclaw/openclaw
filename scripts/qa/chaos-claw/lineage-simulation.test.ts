import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { verifyAblation } from "./lineage-planner.js";
import {
  type DeliveryModel,
  exploreDelivery,
  observeDelivery,
  readDeliveryProof,
  replayDelivery,
} from "./lineage-simulation.js";

const limits = { seed: "delivery-01", steps: 24, maxDrops: 10 };
const send = (id: string, after = "sent") => ({ kind: "message" as const, id, after });
const derive = (id: string, ...anyOf: string[][]) => ({ kind: "rules" as const, id, anyOf });
function model(eligible: string[], facts: DeliveryModel["facts"]): DeliveryModel {
  return { anchor: "sent", goal: "delivered", eligible, facts };
}

const overlap = model(
  ["a", "b", "c"],
  [send("a"), send("b", "a"), send("c", "a"), derive("delivered", ["b"], ["c"])],
);
const disjoint = model(
  ["a", "b", "c", "d"],
  [send("a"), send("b"), send("c"), send("d"), derive("delivered", ["a", "b"], ["c", "d"])],
);

type Result = ReturnType<typeof exploreDelivery>;
type Step = Result["trace"][number];

function itemAt<T>(items: readonly T[], i: number): T {
  const item = items.at(i);
  assert.ok(item !== undefined, `expected item at index ${String(i)}`);
  return item;
}

function timedSend(id: string, sender: string, sentAt: number, arrivesAt: number) {
  return { ...send(id), time: { sender, sentAt, arrivesAt } };
}

function fired(sample: ReturnType<typeof observeDelivery>, id: string) {
  const row = sample.run.rows.find((r) => r.fact === id);
  assert.ok(row, `missing delivery row for ${id}`);
  return row.parents !== null;
}

function offeredMembers(id: string) {
  assert.match(id, /^omit:/u, "a cut must identify an omission offer");
  return id.slice("omit:".length).split("+");
}

function removalOracle(ids: readonly string[], delivered: (remaining: Set<string>) => boolean) {
  let masks: string[][] = [[]];
  for (const id of ids) {
    masks = masks.concat(masks.map((mask) => mask.concat(id)));
  }
  const failed = masks.filter(
    (mask) => !delivered(new Set(ids.filter((id) => !mask.includes(id)))),
  );
  const minima = failed.filter(
    (mask) =>
      !failed.some((other) => other.length < mask.length && other.every((id) => mask.includes(id))),
  );
  return { masks, failed, minima };
}

const keys = (family: string[][]) => family.map((set) => set.toSorted().join("+")).toSorted();

function checkAgainstOracle(result: Result, oracle: ReturnType<typeof removalOracle>) {
  assert.equal(result.status, "counterexample", "Expected an observed delivery failure");
  assert.equal(result.reason, "domain covered", "Every admissible mask must be accounted for");
  const classified = oracle.masks.filter((mask) =>
    result.failures.some((cut) => cut.every((id) => mask.includes(id))),
  );
  assert.deepEqual(
    keys(classified),
    keys(oracle.failed),
    "Failure closure differs from independent enumeration",
  );
  assert.deepEqual(
    keys(result.failures),
    keys(oracle.minima),
    "Minimal failure sets differ from independent enumeration",
  );
  assert.deepEqual(
    result.coverage,
    {
      masks: oracle.masks.length,
      survives: oracle.masks.length - oracle.failed.length,
      fails: oracle.failed.length,
      open: 0,
      conflict: false,
    },
    "Coverage counts must agree with the separate oracle",
  );
  for (const cut of result.failures) {
    const executed = result.trace.find(
      (entry) => entry.live.chosen === "omit:" + cut.join("+") && !entry.proof.delivered,
    );
    assert.ok(executed, "Each minimal failure must have a performed omission");
    assert.deepEqual(executed.run.omitted, cut, "The observed failure must use the reported cut");
    assert.equal(
      executed.run.rows.find((row) => row.fact === "sent")?.at,
      0,
      "The protected send anchor must remain present",
    );
    assert.equal(
      executed.run.rows.find((row) => row.fact === "delivered")?.parents,
      null,
      "The failed execution must record an absent delivery",
    );
  }
}

describe("finite message-delivery lineage", () => {
  it("walks the fired derivation once per shared event and excludes decoys and logical aliases", () => {
    const diamond = model(
      ["a", "b", "c", "noise"],
      [
        send("a"),
        send("b", "a"),
        send("c", "a"),
        send("noise"),
        derive("both", ["b", "c"]),
        derive("alias", ["both"]),
        derive("delivered", ["both"], ["alias"], ["both"]),
      ],
    );
    const result = exploreDelivery(diamond, limits);
    const first = itemAt(result.trace, 0);
    assert.ok(
      first.run.rows.find((row) => row.fact === "noise")?.parents,
      "The irrelevant message must actually have arrived",
    );
    assert.deepEqual(
      readDeliveryProof(diamond, first.run),
      { delivered: true, messages: ["a", "b", "c"] },
      "The backward slice must retain the three distinct contributing messages",
    );
    assert.deepEqual(
      result.supports.map((s) => s.members),
      [["a", "b", "c"]],
      "Aliases must not introduce alternate message supports",
    );
    assert.deepEqual(
      keys(result.failures),
      ["a", "b", "c"],
      "Each singleton must break the witnessed conjunction",
    );
    assert.ok(
      result.trace.every((row) => !row.run.omitted.includes("noise")),
      "Noise must not become a fault operand for this delivery",
    );
  });

  it("does not accept the anchor alone or incomplete, late, or substituted proof rows", () => {
    const recorded = itemAt(exploreDelivery(overlap, limits).trace, 0).run;
    assert.throws(
      () => readDeliveryProof(overlap, { ...recorded, rows: recorded.rows.slice(0, 1) }),
      /incomplete schedule/u,
      "A missing schedule is not negative evidence",
    );
    const swapped = structuredClone(recorded);
    [swapped.rows[1], swapped.rows[2]] = [itemAt(swapped.rows, 2), itemAt(swapped.rows, 1)];
    assert.throws(
      () => readDeliveryProof(overlap, swapped),
      /order/u,
      "A reordered causal record is not a proof",
    );
    const changed = structuredClone(recorded);
    itemAt(changed.rows, -1).parents = ["sent"];
    assert.throws(
      () => readDeliveryProof(overlap, changed),
      /firing/u,
      "The substituted parent did not fire the delivery rule",
    );
    assert.throws(
      () => readDeliveryProof(overlap, { ...recorded, omitted: ["a"] }),
      /firing/u,
      "A changed omission cannot reuse the prior firing",
    );
  });

  it("keeps the singleton and joint minimal failures for all eight overlapping-route masks", () => {
    const oracle = removalOracle(
      overlap.eligible,
      (up) => up.has("a") && (up.has("b") || up.has("c")),
    );
    assert.equal(oracle.masks.length, 8, "The independent oracle must cover all three-bit masks");
    assert.equal(oracle.failed.length, 5, "The overlapping model has five failing masks");
    assert.deepEqual(
      keys(oracle.minima),
      ["a", "b+c"],
      "The singleton does not replace the disjoint two-member minimum",
    );
    checkAgainstOracle(exploreDelivery(overlap, limits), oracle);
  });

  it("finds all four cross-route minimal failures with no extras over sixteen disjoint-route masks", () => {
    const oracle = removalOracle(
      disjoint.eligible,
      (up) => (up.has("a") && up.has("b")) || (up.has("c") && up.has("d")),
    );
    assert.equal(oracle.masks.length, 16, "The independent oracle must cover every four-bit mask");
    assert.equal(oracle.failed.length, 9, "Exactly nine masks break both two-message routes");
    assert.deepEqual(
      keys(oracle.minima),
      ["a+c", "a+d", "b+c", "b+d"],
      "Each minimum must break both routes",
    );
    checkAgainstOracle(exploreDelivery(disjoint, limits), oracle);
  });

  it("agrees with an exhaustive oracle for all 127 nonempty three-message conjunction families", () => {
    const ids = ["a", "b", "c"];
    const terms = [1, 2, 3, 4, 5, 6, 7];
    for (let family = 1; family < 128; family++) {
      const included = terms.filter((term) => (family & (1 << (term - 1))) !== 0);
      const bodies = included.map((term) => ids.filter((_, i) => (term & (1 << i)) !== 0));
      const oracle = removalOracle(ids, (up) => {
        let bits = 0;
        for (const [i, id] of ids.entries()) {
          bits |= Number(up.has(id)) << i;
        }
        return included.some((term) => (bits & term) === term);
      });
      const dag = model(ids, [send("a"), send("b"), send("c"), derive("delivered", ...bodies)]);
      checkAgainstOracle(exploreDelivery(dag, limits), oracle);
    }
  });

  it("executes a predicted cut, learns its surviving route, and revises the next omission menu", () => {
    const result = exploreDelivery(disjoint, limits);
    const [baseline, trial, next] = result.trace;
    assert.ok(
      baseline && trial && next,
      "Expected an initial proof, a cut execution, and a subsequent decision",
    );
    assert.deepEqual(
      baseline.proof.messages,
      ["a", "b"],
      "The initial delivery must use its first enabled rule",
    );
    assert.ok(
      trial.run.omitted.length === 1 &&
        baseline.proof.messages.includes(itemAt(trial.run.omitted, 0)),
      "The predicted cut must remove a member of the observed route",
    );
    assert.deepEqual(
      trial.proof,
      { delivered: true, messages: ["c", "d"] },
      "The second route must actually witness the surviving delivery",
    );
    assert.ok(
      !result.failures.some((cut) => cut.length === 1),
      "A surviving singleton cannot be reported as a falsifier",
    );
    assert.equal(
      next.input.supports.length,
      2,
      "The next decision must receive both observed supports",
    );
    assert.equal(
      next.input.supports[1]?.receipt,
      trial.effect.receipt,
      "The new support must cite this cut's observed effect",
    );
    assert.deepEqual(
      next.input.menu
        .filter((o) => o.group === "omit")
        .map((o) => o.id)
        .toSorted(),
      ["omit:a+c", "omit:a+d", "omit:b+c", "omit:b+d"],
      "The updated frontier must intersect both routes",
    );
  });

  it("isolates a witnessed support change on a frozen forward decision and observes its actual winner", () => {
    const result = exploreDelivery(disjoint, limits);
    const row = result.trace.find((entry) => entry.influenced);
    assert.ok(row?.ablation, "Expected a performed decision with an ablation");
    assert.equal(
      row.live.chosen,
      "inspect-delivery",
      "The live winner must inspect the newly witnessed route",
    );
    assert.ok(
      row.ablation.without.chosen.startsWith("omit:"),
      "Withholding the new support must select a legal omission instead",
    );
    assert.ok(
      verifyAblation(row.input, row.ablation.withheld, row.live, row.ablation.without),
      "Both rankings must recompute from the same frozen input",
    );
    assert.equal(
      row.effect.id,
      row.live.chosen,
      "The retained effect must belong to the actual winner",
    );
    assert.deepEqual(
      readDeliveryProof(disjoint, row.run),
      { delivered: true, messages: ["c", "d"] },
      "The inspection must observe the alternate route again",
    );
    assert.deepEqual(
      row.effect.inspected,
      [row.ablation.withheld],
      "The observation must bind the withheld support receipt",
    );
    assert.ok(
      !verifyAblation(row.input, row.ablation.withheld, row.live, row.live),
      "Two copies of the live ranks must not verify an ablation",
    );
  });

  it("does not award choice influence for a valid new route that leaves the winner unchanged", () => {
    const result = exploreDelivery(overlap, limits);
    const row = result.trace.find((entry) => entry.ablation !== null);
    assert.ok(row?.ablation, "Expected one observed alternative and its ablation");
    assert.equal(row.input.supports.length, 2, "Both overlapping supports must be present");
    assert.ok(
      verifyAblation(row.input, row.ablation.withheld, row.live, row.ablation.without),
      "The no-change comparison must still be independently valid",
    );
    assert.equal(
      row.live.chosen,
      row.ablation.without.chosen,
      "The extra route must leave this choice unchanged",
    );
    assert.equal(row.influenced, false, "An unchanged winner cannot demonstrate influence");
  });

  it("certifies only the permitted omission domain and never drops a protected upstream event", () => {
    const single = exploreDelivery(disjoint, { ...limits, maxDrops: 1 });
    assert.equal(
      single.status,
      "proved-within-model",
      "No single allowed omission defeats both disjoint routes",
    );
    assert.deepEqual(
      single.coverage,
      { masks: 5, survives: 5, fails: 0, open: 0, conflict: false },
      "Only masks inside the one-omission bound count",
    );
    const constrained = exploreDelivery({ ...overlap, eligible: ["b", "c"] }, limits);
    assert.equal(
      constrained.status,
      "counterexample",
      "The two eligible downstream messages admit a failure",
    );
    assert.deepEqual(
      keys(constrained.failures),
      ["b+c"],
      "The cut must omit both eligible downstream messages",
    );
    assert.ok(
      constrained.trace.every((row) => !row.run.omitted.includes("a")),
      "The protected upstream event must never be omitted",
    );
    const immune = exploreDelivery({ ...disjoint, eligible: ["a", "b"] }, limits);
    assert.equal(
      immune.status,
      "proved-within-model",
      "An eligible omission cannot affect the protected route",
    );
    assert.ok(
      immune.supports.some((s) => s.members.length === 0),
      "The observed protected route must project to the empty cause set",
    );
    assert.deepEqual(
      immune.coverage,
      { masks: 4, survives: 4, fails: 0, open: 0, conflict: false },
      "All four constrained masks must preserve delivery",
    );
  });

  it("retains uncovered masks at a decision or menu limit instead of declaring bounded safety", () => {
    const partial = exploreDelivery(disjoint, { ...limits, steps: 1 });
    assert.equal(
      partial.status,
      "incomplete",
      "Exhausting the decision cap is not a safety result",
    );
    assert.equal(
      partial.reason,
      "decision budget",
      "The first run must stop for the decision budget",
    );
    assert.equal(
      partial.coverage?.open,
      12,
      "The twelve masks touching the initial route are still open",
    );
    assert.equal(
      replayDelivery(disjoint, { ...limits, steps: 1 }, partial),
      false,
      "An incomplete trace is not a confirmed replay",
    );
    const left = ["a", "b", "c", "d", "e"];
    const right = ["f", "g", "h", "i", "j"];
    const ids = left.concat(right);
    const wide = exploreDelivery(
      model(ids, [...ids.map((id) => send(id)), derive("delivered", left, right)]),
      limits,
    );
    assert.equal(
      wide.status,
      "incomplete",
      "An oversized frontier must not be truncated into a proof",
    );
    assert.equal(
      wide.reason,
      "legal menu exceeds planner bound",
      "The incomplete reason must name the menu bound",
    );
    assert.equal(
      wide.supports.length,
      2,
      "Both disjoint routes must be witnessed before the menu overflows",
    );
    assert.ok(
      wide.coverage && wide.coverage.open > 0,
      "There must be uncovered masks when the search stops",
    );
  });

  it("refuses nonpositive, unknown, cyclic, missing, and duplicate identities without a vacuous proof", () => {
    const invalid: DeliveryModel[] = [
      model([], [{ id: "delivered", kind: "not" }]),
      model([], [{ id: "delivered", kind: "unknown" }]),
      model([], [derive("p", ["delivered"]), derive("delivered", ["p"])]),
      model([], [derive("delivered", ["absent"])]),
      model([], [derive("delivered")]),
      model([], [send("a"), send("a"), derive("delivered", ["a"])]),
      { ...overlap, goal: "sent" },
      { ...overlap, eligible: ["a", "a"] },
      { ...overlap, eligible: ["sent"] },
    ];
    for (const item of invalid) {
      const result = exploreDelivery(item, limits);
      assert.equal(result.status, "incomplete", "Unsupported models must be incomplete");
      assert.equal(result.trace.length, 0, "No model action may run on invalid input");
      assert.equal(result.coverage, null, "An invalid model has no verified mask domain");
      assert.deepEqual(
        result.failures,
        [],
        "Invalid input cannot yield an observed counterexample",
      );
    }
  });

  it("recomputes the full run on fresh state and refuses changed inputs, evidence, or termination", () => {
    const result = exploreDelivery(disjoint, limits);
    assert.ok(
      replayDelivery(structuredClone(disjoint), { ...limits }, structuredClone(result)),
      "Fresh state must reproduce the complete original trace",
    );
    assert.equal(
      replayDelivery(disjoint, { ...limits, seed: "other" }, result),
      false,
      "Changing the seed invalidates replay",
    );
    assert.equal(
      replayDelivery({ ...disjoint, eligible: ["a", "b", "c"] }, limits, result),
      false,
      "Changing the eligible domain invalidates replay",
    );
    for (const trace of [
      result.trace.slice(1),
      result.trace.slice(0, -1),
      result.trace.toReversed(),
      result.trace.concat(itemAt(result.trace, -1)),
    ]) {
      assert.equal(
        replayDelivery(disjoint, limits, { ...result, trace }),
        false,
        "Missing, reordered or extra steps invalidate replay",
      );
    }
    const corrupt = structuredClone(result);
    itemAt(itemAt(corrupt.trace, 0).run.rows, -1).parents = null;
    assert.equal(
      replayDelivery(disjoint, limits, corrupt),
      false,
      "Changing a firing invalidates the recorded proof",
    );
    assert.equal(
      replayDelivery(disjoint, limits, { ...result, status: "proved-within-model" }),
      false,
      "Changing the terminal summary invalidates replay",
    );
  });

  it("rejects a forced legal non-winner even with matching choice and effect labels", () => {
    const result = structuredClone(exploreDelivery(disjoint, limits));
    const multiple = result.trace.find((row) => row.live.ranks.length > 1);
    assert.ok(multiple, "The forgery control needs a non-singleton menu");
    const fake = multiple.live.ranks.find((r) => r.id !== multiple.live.chosen)?.id;
    assert.ok(
      fake && multiple.input.menu.some((offer) => offer.id === fake),
      "The substitute must be legal but not the live winner",
    );
    const forged: Step = {
      ...multiple,
      live: { ...multiple.live, chosen: fake },
      effect: { ...multiple.effect, id: fake },
    };
    const trace = result.trace.map((row) => (row === multiple ? forged : row));
    assert.equal(
      replayDelivery(disjoint, limits, { ...result, trace }),
      false,
      "Rewriting the effect label cannot authenticate a forced choice",
    );
  });

  it("protects a retry after EFF but counts it only when it arrives by EOT", () => {
    const ids = ["first", "retry"];
    for (const eot of [4, 5]) {
      const timed: DeliveryModel = {
        ...model(ids, [
          timedSend("first", "alpha", 1, 2),
          timedSend("retry", "alpha", 4, 5),
          derive("delivered", ["first"], ["retry"]),
        ]),
        window: { eff: 3, eot, outages: [] },
      };
      for (const losses of [[], ["first"]]) {
        const sample = observeDelivery(timed, losses);
        const first = !losses.includes("first");
        const retry = eot >= 5;
        assert.equal(fired(sample, "first"), first, "the first send is individually omittable");
        assert.equal(
          fired(sample, "retry"),
          retry,
          "arrival at EOT counts; arrival later does not",
        );
        assert.equal(sample.proof.delivered, first || retry, "delivery needs an on-time send");
      }
      assert.throws(
        () => observeDelivery(timed, ["retry"]),
        /unlicensed omission/u,
        "a retry after EFF is protected",
      );
      const result = exploreDelivery(timed, limits);
      const late = Number(eot < 5);
      assert.deepEqual(
        result.coverage,
        { masks: 2, survives: 2 - late, fails: late, open: 0, conflict: false },
        "only the first message may be omitted",
      );
    }
    const boundary: DeliveryModel = {
      ...model(ids, [
        timedSend("first", "alpha", 2, 3),
        timedSend("retry", "alpha", 3, 4),
        derive("delivered", ["retry"]),
      ]),
      window: { eff: 3, eot: 4, outages: [] },
    };
    assert.throws(
      () => observeDelivery(boundary, ["retry"]),
      /unlicensed omission/u,
      "EFF is the first protected send time",
    );
    assert.deepEqual(
      observeDelivery(boundary, ["first"]).proof.messages,
      ["retry"],
      "a distinct attempt at EFF can deliver at EOT",
    );
  });

  it("shares a permanent outage from onset without erasing an earlier in-flight send or a peer send", () => {
    const timed: DeliveryModel = {
      ...model(
        ["early", "first", "retry", "out-alpha"],
        [
          timedSend("early", "alpha", 1, 4),
          timedSend("first", "alpha", 2, 3),
          timedSend("retry", "alpha", 4, 5),
          timedSend("peer", "beta", 2, 4),
          derive("delivered", ["early", "peer", "first"], ["early", "peer", "retry"]),
        ],
      ),
      window: { eff: 3, eot: 5, outages: [{ id: "out-alpha", sender: "alpha", onset: 2 }] },
    };
    const oracle = removalOracle(
      ["early", "first", "out-alpha"],
      (up) => up.has("early") && up.has("out-alpha"),
    );
    for (const losses of oracle.masks) {
      const sample = observeDelivery(timed, losses);
      const early = !losses.includes("early");
      const senderUp = !losses.includes("out-alpha");
      const first = senderUp && !losses.includes("first");
      assert.equal(fired(sample, "early"), early, "a send before onset can arrive afterward");
      assert.equal(fired(sample, "first"), first, "the send at onset has two distinct loss causes");
      assert.equal(
        fired(sample, "retry"),
        senderUp,
        "the later retry shares the outage but not a single-send omission",
      );
      assert.equal(fired(sample, "peer"), true, "an unrelated sender is not down");
      assert.equal(
        sample.proof.delivered,
        early && (first || senderUp),
        "check the goal from the direct row predicates",
      );
    }
    const result = exploreDelivery(timed, limits);
    checkAgainstOracle(result, oracle);
    assert.equal(oracle.failed.length, 6, "six of eight masks lose the early send or the sender");
    assert.deepEqual(
      keys(result.failures),
      ["early", "out-alpha"],
      "the outage is one failure atom, not two losses",
    );
    assert.throws(
      () => observeDelivery(timed, ["retry"]),
      /unlicensed omission/u,
      "the outage cannot make a protected retry individually eligible",
    );
    const later: DeliveryModel = {
      ...timed,
      window: { eff: 3, eot: 5, outages: [{ id: "out-alpha", sender: "alpha", onset: 3 }] },
    };
    const whenDown = observeDelivery(later, ["out-alpha"]);
    assert.equal(
      fired(whenDown, "first"),
      true,
      "onset at EFF does not cancel a send already made",
    );
    assert.equal(
      fired(whenDown, "retry"),
      false,
      "a protected retry can still lose its sender after EFF",
    );
    assert.equal(whenDown.proof.delivered, true, "the timely first send preserves the goal");
  });

  it("refuses ambiguous timed identities, noncausal sends, and ill-defined failure windows", () => {
    const parent = timedSend("first", "alpha", 0, 3);
    const retry = timedSend("retry", "alpha", 2, 4);
    const goal = derive("delivered", ["retry"]);
    const outage = { id: "out", sender: "alpha", onset: 1 };
    const window = { eff: 3, eot: 4, outages: [outage] };
    const timed = { ...model(["first", "retry", "out"], [parent, retry, goal]), window };
    const invalid: DeliveryModel[] = [
      { ...timed, facts: [parent, { ...retry, after: "first" }, goal] },
      { ...timed, facts: [parent, { ...retry, id: "first" }, goal] },
      { ...timed, facts: [parent, send("retry"), goal] },
      { ...timed, window: { ...window, eot: 2 } },
      { ...timed, window: { ...window, outages: [{ ...outage, id: "first" }] } },
      { ...timed, window: { ...window, outages: [outage, { ...outage, id: "out-again" }] } },
    ];
    for (const bad of invalid) {
      const result = exploreDelivery(bad, limits);
      assert.equal(result.status, "incomplete", "invalid timed evidence is not a proof");
      assert.equal(result.coverage, null, "do not invent a domain for an invalid schedule");
      assert.equal(result.trace.length, 0, "do not run a choice on ambiguous input");
    }
  });

  it("learns two successive surviving cuts and replays their actual derivations after a JSON round trip", () => {
    const ids = ["a", "b", "c", "d"];
    const make = (bodies: string[][]) =>
      model(ids, [...ids.map((id) => send(id)), derive("delivered", ...bodies)]);
    const branches = [["a", "b"], ["a", "c"], ["b", "c"], ["d"]];
    const dag = make(branches);
    const oracle = removalOracle(
      ids,
      (up) => up.has("d") || Number(up.has("a")) + Number(up.has("b")) + Number(up.has("c")) >= 2,
    );
    const result = exploreDelivery(dag, limits);
    checkAgainstOracle(result, oracle);
    assert.equal(oracle.failed.length, 4, "four of sixteen masks falsify majority-or-backup");
    assert.deepEqual(
      keys(oracle.minima),
      ["a+b+d", "a+c+d", "b+c+d"],
      "all three minimal triples must be executed",
    );
    const initial = itemAt(result.trace, 0);
    assert.deepEqual(initial.input.supports, [], "do not preload a derivation");
    assert.deepEqual(
      initial.proof.messages,
      ["a", "b"],
      "start with the first enabled conjunction",
    );
    for (const index of [1, 2]) {
      const trial = itemAt(result.trace, index);
      const next = itemAt(result.trace, index + 1);
      const previous = result.trace.slice(0, index);
      assert.ok(
        trial.live.chosen.startsWith("omit:"),
        "the two consecutive actions must both be predicted cuts",
      );
      assert.deepEqual(
        trial.input.supports.map((s) => s.receipt),
        previous.map((s) => s.effect.receipt),
        "only earlier witnessed routes can justify this cut",
      );
      assert.ok(
        trial.input.supports.every((s) => s.members.some((id) => trial.run.omitted.includes(id))),
        "the prediction must hit every known route",
      );
      assert.equal(trial.proof.delivered, true, "the concrete omission must actually survive");
      assert.ok(
        !previous.some((p) => p.proof.messages.join("+") === trial.proof.messages.join("+")),
        "the surviving derivation must be distinct",
      );
      const added = itemAt(next.input.supports, -1);
      assert.equal(
        added.receipt,
        trial.effect.receipt,
        "the following decision must cite this new execution",
      );
      assert.deepEqual(
        added.members,
        trial.proof.messages,
        "ranking must receive the witnessed route itself",
      );
      const contrast = next.ablation;
      assert.ok(contrast, "the next choice must retain its contrast");
      assert.equal(
        contrast.withheld,
        trial.effect.receipt,
        "withhold just this receipt for the next comparison",
      );
      assert.ok(
        verifyAblation(next.input, added.receipt, next.live, contrast.without),
        "both rankings must recompute with this new receipt",
      );
      const revised = next.input.menu.filter((offer) => offer.group === "omit");
      assert.ok(revised.length > 0, "the refined structural frontier must not be empty");
      assert.ok(
        revised.every((offer) => offeredMembers(offer.id).some((id) => added.members.includes(id))),
        "no following cut may leave the new proof untouched",
      );
      assert.ok(
        !revised.some((offer) => offer.id === trial.live.chosen),
        "a surviving cut is not a falsifier to replay as a new prediction",
      );
    }
    const traceJson = JSON.stringify(result);
    const serialized: unknown = JSON.parse(traceJson);
    assert.ok(
      replayDelivery(structuredClone(dag), { ...limits }, serialized),
      "JSON evidence must reproduce in a fresh positive model",
    );
    const wrong = structuredClone(result);
    const substituted = itemAt(wrong.trace, 1);
    assert.equal(
      substituted.proof.messages.length,
      initial.proof.messages.length,
      "keep the derivation size fixed",
    );
    substituted.proof.messages = [...initial.proof.messages];
    itemAt(substituted.run.rows, -1).parents = [...initial.proof.messages];
    const alteredTraceJson = JSON.stringify(wrong);
    const otherProof: unknown = JSON.parse(alteredTraceJson);
    assert.equal(
      replayDelivery(dag, limits, otherProof),
      false,
      "reject a different firing with identical input and trace dimensions",
    );
    const changed = make([["a", "c"], ["a", "b"], ["b", "c"], ["d"]]);
    const reranked = exploreDelivery(changed, limits);
    assert.equal(changed.facts.length, dag.facts.length, "preserve the number of facts");
    assert.deepEqual(
      reranked.coverage,
      result.coverage,
      "the alternate schedule preserves the Boolean truth table",
    );
    assert.notDeepEqual(
      itemAt(reranked.trace, 0).proof.messages,
      initial.proof.messages,
      "equal dimensions can have different witnessed derivations",
    );
    assert.equal(
      replayDelivery(changed, { ...limits }, serialized),
      false,
      "changed derivation order invalidates replay at the same seed",
    );
    assert.equal(
      replayDelivery(changed, limits, { ...result, inputDigest: reranked.inputDigest }),
      false,
      "replacing the input digest cannot repair the old evidence",
    );
  });

  it("rejects a suppressor whose deletion restores delivery under a larger failure set", () => {
    const ids = ["primary", "suppressor"];
    const direct = (up: Set<string>) => up.has("primary") || !up.has("suppressor");
    const oracle = removalOracle(ids, direct);
    assert.deepEqual(oracle.failed, [["primary"]], "only the smaller deletion actually fails");
    assert.equal(
      direct(new Set(["suppressor"])),
      false,
      "the suppressor blocks the backup without a primary",
    );
    assert.equal(
      direct(new Set()),
      true,
      "removing the suppressor restores delivery without a primary",
    );
    const larger = ["primary", "suppressor"];
    const upwardFailure = oracle.failed.some(
      (smaller) => smaller.length < larger.length && smaller.every((id) => larger.includes(id)),
    );
    assert.equal(
      upwardFailure,
      true,
      "upward failure closure would falsely reject the larger deletion",
    );
    assert.ok(
      !keys(oracle.failed).includes(larger.join("+")),
      "the direct oracle excludes that spurious failure",
    );
    const unsupported = model(ids, [
      send("primary"),
      send("suppressor"),
      { id: "backup", kind: "not", operand: "suppressor" },
      derive("delivered", ["primary"], ["backup"]),
    ]);
    const result = exploreDelivery(unsupported, limits);
    assert.equal(result.status, "incomplete", "positive upward closure is unsound for this model");
    assert.equal(
      result.reason,
      "unknown or nonpositive fact",
      "reject the unsupported negative premise",
    );
    assert.equal(
      result.coverage,
      null,
      "the larger deletion cannot be marked as a monotone failure",
    );
    assert.deepEqual(result.trace, [], "no positive solver should run on the suppressor");
  });

  it("rejects EFF equal to EOT before admitting a failure domain", () => {
    const equal: DeliveryModel = {
      ...model(["only"], [timedSend("only", "alpha", 1, 3), derive("delivered", ["only"])]),
      window: { eff: 3, eot: 3, outages: [] },
    };
    assert.throws(
      () => observeDelivery(equal, []),
      /invalid failure or observation horizon/u,
      "an otherwise timely arrival cannot legitimize equal horizons",
    );
    const result = exploreDelivery(equal, limits);
    assert.equal(result.status, "incomplete", "equality must not qualify as bounded safety");
    assert.equal(
      result.reason,
      "invalid failure or observation horizon",
      "name the rejected bound",
    );
    assert.equal(result.coverage, null, "no mask domain is valid when EFF equals EOT");
    assert.deepEqual(result.trace, [], "reject the window before executing any decision");
    assert.deepEqual(result.failures, [], "an invalid window establishes no falsifier");
  });

  it("allows individual omission at EFF minus one but protects the send at EFF from omission only", () => {
    const edges: DeliveryModel = {
      ...model(
        ["before", "at", "down"],
        [
          timedSend("before", "alpha", 2, 3),
          timedSend("at", "alpha", 3, 4),
          derive("delivered", ["before", "at"]),
        ],
      ),
      window: { eff: 3, eot: 4, outages: [{ id: "down", sender: "alpha", onset: 1 }] },
    };
    const missingOne = observeDelivery(edges, ["before"]);
    assert.equal(
      fired(missingOne, "before"),
      false,
      "the send immediately before EFF may be omitted",
    );
    assert.equal(
      fired(missingOne, "at"),
      true,
      "omitting its neighbor leaves the protected send intact",
    );
    assert.throws(
      () => observeDelivery(edges, ["at"]),
      /unlicensed omission/u,
      "individual omission is illegal starting at EFF",
    );
    const down = observeDelivery(edges, ["down"]);
    assert.equal(
      fired(down, "before"),
      false,
      "the earlier outage affects that sender at EFF minus one",
    );
    assert.equal(
      fired(down, "at"),
      false,
      "EFF does not protect this send from its unavailable sender",
    );
    const result = exploreDelivery(edges, limits);
    const baseline = itemAt(result.trace, 0);
    assert.deepEqual(baseline.run.omitted, [], "the first run must use no failure atoms");
    assert.deepEqual(
      baseline.proof,
      { delivered: true, messages: ["at", "before"] },
      "both boundary sends must witness baseline delivery",
    );
    const oracle = removalOracle(["before", "down"], (up) => up.has("before") && up.has("down"));
    checkAgainstOracle(result, oracle);
    assert.deepEqual(
      keys(result.failures),
      ["before", "down"],
      "do not credit the empty mask or a protected send",
    );
  });

  it("retains a sole late delivery as an incomplete baseline and refuses its replay", () => {
    const late: DeliveryModel = {
      ...model(["only"], [timedSend("only", "alpha", 1, 4), derive("delivered", ["only"])]),
      window: { eff: 2, eot: 3, outages: [] },
    };
    const result = exploreDelivery(late, limits);
    assert.equal(
      result.status,
      "incomplete",
      "a parent execution missing the goal is no omission experiment",
    );
    assert.equal(
      result.reason,
      "no-omission baseline did not deliver the goal by EOT",
      "retain the baseline diagnostic",
    );
    assert.equal(
      result.trace.length,
      1,
      "stop after the observed control without attempting any cut",
    );
    const baseline = itemAt(result.trace, 0);
    assert.equal(baseline.live.chosen, "inspect-delivery", "retain the actual baseline choice");
    assert.deepEqual(baseline.run.omitted, [], "the missed delivery was not omitted");
    assert.deepEqual(
      readDeliveryProof(late, baseline.run),
      { delivered: false, messages: [] },
      "the complete baseline schedule witnesses non-delivery",
    );
    assert.deepEqual(result.supports, [], "the missed delivery provides no support");
    assert.deepEqual(
      result.failures,
      [],
      "neither the empty mask nor its supersets are credited as failures",
    );
    assert.deepEqual(
      result.coverage,
      { masks: 2, survives: 0, fails: 0, open: 2, conflict: false },
      "legal masks remain unclassified without a successful baseline",
    );
    const baselineJson = JSON.stringify(result);
    const recorded: unknown = JSON.parse(baselineJson);
    assert.equal(
      replayDelivery(late, limits, recorded),
      false,
      "reproducing a baseline miss is not a valid replay",
    );
    const onTime = { ...late, window: { eff: 2, eot: 4, outages: [] } };
    const atDeadline = exploreDelivery(onTime, limits);
    checkAgainstOracle(
      atDeadline,
      removalOracle(["only"], (up) => up.has("only")),
    );
    assert.deepEqual(
      atDeadline.failures,
      [["only"]],
      "arrival at EOT enables credit for a real omission",
    );
  });
});
