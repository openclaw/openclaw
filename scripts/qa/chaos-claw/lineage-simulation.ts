import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type DecisionInput,
  type Passage,
  type Support,
  type TransitionWitness,
  rankForward,
  structuralCuts,
  verifyAblation,
} from "./lineage-planner.js";

type SendTime = Readonly<{ sender: string; sentAt: number; arrivesAt: number }>;
type FailureWindow = Readonly<{
  eff: number;
  eot: number;
  outages: readonly { id: string; sender: string; onset: number }[];
}>;
type Fact =
  | { id: string; kind: "message"; after: string; time?: SendTime }
  | { id: string; kind: "rules"; anyOf: readonly (readonly string[])[] }
  | { id: string; kind: "unknown" }
  | { id: string; kind: "not"; operand?: string };

export type DeliveryModel = Readonly<{
  anchor: string;
  goal: string;
  facts: readonly Fact[];
  eligible: readonly string[];
  window?: FailureWindow;
}>;
type Limits = Readonly<{ seed: string; steps: number; maxDrops: number }>;
type Row = { fact: string; at: number; parents: string[] | null };
type Run = { omitted: string[]; rows: Row[] };
type Proof = { delivered: boolean; messages: string[] };

class Gap extends Error {}
function requireEvidence(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Gap(message);
  }
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const unique = (ids: readonly string[]) => new Set(ids).size === ids.length;
const subset = (small: readonly string[], big: readonly string[]) =>
  small.every((id) => big.includes(id));
const nameOK = (id: string) => /^[a-z][a-z0-9-]{0,31}$/u.test(id);

function rules(fact: Fact) {
  if (fact.kind === "message") {
    return [[fact.after]];
  }
  if (fact.kind === "rules") {
    return fact.anyOf;
  }
  throw new Gap("unknown or nonpositive fact");
}

const tick = (n: number) => Number.isSafeInteger(n) && n >= 0;

function checkModel(model: DeliveryModel) {
  const prior = new Map([[model.anchor, 0]]);
  const causes = new Map<string, string[]>();
  const tooLate = new Set<string>();
  const protectedSends = new Set<string>();
  const bounds = model.window;
  const outages = bounds?.outages ?? [];
  requireEvidence(
    nameOK(model.anchor) && model.facts.length <= 64,
    "invalid anchor or graph bound",
  );
  requireEvidence(
    !bounds || (tick(bounds.eff) && tick(bounds.eot) && bounds.eff < bounds.eot),
    "invalid failure or observation horizon",
  );
  const outageIds = new Set(outages.map((o) => o.id));
  requireEvidence(
    outages.length <= 10 &&
      outageIds.size === outages.length &&
      !outageIds.has(model.anchor) &&
      unique(outages.map((o) => o.sender)) &&
      outages.every(
        (o) =>
          nameOK(o.id) &&
          nameOK(o.sender) &&
          tick(o.onset) &&
          bounds !== undefined &&
          o.onset <= bounds.eot,
      ),
    "invalid or ambiguous sender outage",
  );
  for (const fact of model.facts) {
    requireEvidence(
      nameOK(fact.id) && !prior.has(fact.id) && !outageIds.has(fact.id),
      "invalid or repeated fact identity",
    );
    const alternatives = rules(fact);
    requireEvidence(
      alternatives.length > 0 && alternatives.length <= 24,
      "missing or oversized rules",
    );
    let latest = 0;
    for (const body of alternatives) {
      requireEvidence(body.length > 0 && body.length <= 64 && unique(body), "invalid rule body");
      for (const id of body) {
        const received = prior.get(id);
        requireEvidence(received !== undefined, "missing, cyclic or noncausal input");
        latest = Math.max(latest, received);
      }
    }
    if (fact.kind === "message") {
      const loss: string[] = [];
      const time = fact.time;
      if (bounds) {
        requireEvidence(
          time &&
            nameOK(time.sender) &&
            tick(time.sentAt) &&
            tick(time.arrivesAt) &&
            latest <= time.sentAt &&
            time.sentAt <= time.arrivesAt,
          "invalid timed send or unready prerequisite",
        );
        latest = time.arrivesAt;
        if (time.arrivesAt > bounds.eot) {
          tooLate.add(fact.id);
        }
        if (time.sentAt >= bounds.eff) {
          protectedSends.add(fact.id);
        }
        for (const outage of outages) {
          if (outage.sender === time.sender && time.sentAt >= outage.onset) {
            loss.push(outage.id);
          }
        }
      } else {
        requireEvidence(time === undefined, "timed send without a window");
      }
      if (!protectedSends.has(fact.id)) {
        loss.push(fact.id);
      }
      causes.set(
        fact.id,
        loss.filter((id) => model.eligible.includes(id)),
      );
    }
    prior.set(fact.id, latest);
  }
  requireEvidence(prior.has(model.goal) && model.goal !== model.anchor, "missing or vacuous goal");
  requireEvidence(
    model.eligible.length <= 10 &&
      unique(model.eligible) &&
      model.eligible.every((id) => causes.has(id) || outageIds.has(id)),
    "invalid eligible failure atoms",
  );
  return { causes, tooLate, eligible: model.eligible.filter((id) => !protectedSends.has(id)) };
}

type Binding = ReturnType<typeof checkModel>;

function absentByHorizon(binding: Binding, id: string, omitted: readonly string[]) {
  return (
    binding.tooLate.has(id) ||
    (binding.causes.get(id)?.some((cause) => omitted.includes(cause)) ?? false)
  );
}

function forward(model: DeliveryModel, binding: Binding, omitted: string[]): Run {
  const active = new Set([model.anchor]);
  const rows: Row[] = [{ fact: model.anchor, at: 0, parents: [] }];
  for (const fact of model.facts) {
    const firing = absentByHorizon(binding, fact.id, omitted)
      ? undefined
      : rules(fact).find((body) => body.every((id) => active.has(id)));
    rows.push({ fact: fact.id, at: rows.length, parents: firing ? [...firing] : null });
    if (firing) {
      active.add(fact.id);
    }
  }
  return { omitted, rows };
}

export function readDeliveryProof(model: DeliveryModel, run: Run): Proof {
  const binding = checkModel(model);
  requireEvidence(
    unique(run.omitted) && subset(run.omitted, binding.eligible),
    "unlicensed omission",
  );
  const [anchor, ...rows] = run.rows;
  requireEvidence(
    anchor?.fact === model.anchor &&
      anchor.at === 0 &&
      isDeepStrictEqual(anchor.parents, []) &&
      rows.length === model.facts.length,
    "missing anchor or incomplete schedule",
  );
  const reached = new Map<string, readonly string[]>([[model.anchor, []]]);
  for (const [i, fact] of model.facts.entries()) {
    const row = rows[i];
    requireEvidence(row?.fact === fact.id && row.at === i + 1, "out-of-order evidence");
    const enabled = !absentByHorizon(binding, fact.id, run.omitted)
      ? rules(fact).find((body) => body.every((id) => reached.has(id)))
      : undefined;
    requireEvidence(isDeepStrictEqual(row.parents, enabled ?? null), "unbound rule firing");
    if (row.parents !== null) {
      reached.set(fact.id, row.parents);
    }
  }
  const delivered = reached.has(model.goal);
  const pending = delivered ? [model.goal] : [];
  const ancestors = new Set<string>();
  while (pending.length) {
    const id = pending.pop();
    requireEvidence(id !== undefined, "missing backward edge");
    if (!ancestors.has(id)) {
      const parents = reached.get(id);
      requireEvidence(parents !== undefined, "unwitnessed backward edge");
      ancestors.add(id);
      pending.push(...parents);
    }
  }
  const messages = model.facts.filter((f) => f.kind === "message" && ancestors.has(f.id));
  return { delivered, messages: messages.map((f) => f.id).toSorted() };
}

export function observeDelivery(model: DeliveryModel, omitted: readonly string[]) {
  const binding = checkModel(model);
  requireEvidence(unique(omitted) && subset(omitted, binding.eligible), "unlicensed omission");
  const run = forward(model, binding, [...omitted]);
  return { run, proof: readDeliveryProof(model, run) };
}

function masks(eligible: readonly string[], maxDrops: number) {
  const domain: string[][] = [];
  for (let bits = 0; bits < 2 ** eligible.length; bits++) {
    const omitted = eligible.filter((_, i) => (bits & (1 << i)) !== 0);
    if (omitted.length <= maxDrops) {
      domain.push(omitted);
    }
  }
  return domain;
}

function coverage(domain: string[][], supports: readonly Support[], failures: string[][]) {
  let survives = 0;
  let fails = 0;
  let conflict = false;
  for (const omitted of domain) {
    const hasRoute = supports.some((s) => s.members.every((id) => !omitted.includes(id)));
    const hasFailure = failures.some((cut) => subset(cut, omitted));
    if (hasRoute && hasFailure) {
      conflict = true;
      continue;
    }
    survives += Number(hasRoute);
    fails += Number(hasFailure);
  }
  return {
    masks: domain.length,
    survives,
    fails,
    open: domain.length - survives - fails,
    conflict,
  };
}

type Ablation = { withheld: string; without: ReturnType<typeof rankForward> };
type Step = {
  input: DecisionInput;
  live: ReturnType<typeof rankForward>;
  ablation: Ablation | null;
  run: Run;
  proof: Proof;
  effect: TransitionWitness;
  influenced: boolean;
};
type Status = "proved-within-model" | "counterexample" | "incomplete";

export function exploreDelivery(model: DeliveryModel, limits: Limits) {
  const trace: Step[] = [];
  const supports: Support[] = [];
  const failures: string[][] = [];
  let domain: string[][] = [];
  const result = (status: Status, reason: string) => ({
    inputDigest: digest([model, limits]),
    status,
    reason,
    trace,
    supports,
    failures,
    coverage: domain.length ? coverage(domain, supports, failures) : null,
  });
  try {
    const binding = checkModel(model);
    requireEvidence(
      limits.seed.length > 0 &&
        Number.isSafeInteger(limits.steps) &&
        limits.steps >= 0 &&
        limits.steps <= 24 &&
        Number.isSafeInteger(limits.maxDrops) &&
        limits.maxDrops >= 0 &&
        limits.maxDrops <= 10,
      "invalid exploration bounds",
    );
    domain = masks(binding.eligible, limits.maxDrops);
    const history: Passage[] = [];
    const witnesses: TransitionWitness[] = [];
    const tried = new Set<string>();
    const inspect = "inspect-delivery";
    let discovery: { support: Support; omissions: string[] } | undefined;
    for (;;) {
      const step = trace.length;
      const baseline = trace[0];
      const deliveredWithoutOmissions =
        baseline?.live.chosen === inspect &&
        baseline.run.omitted.length === 0 &&
        baseline.proof.delivered;
      const accounted = coverage(domain, supports, failures);
      requireEvidence(!accounted.conflict, "conflicting monotone evidence");
      if (accounted.open === 0) {
        requireEvidence(deliveredWithoutOmissions, "missing successful no-omission baseline");
        return result(failures.length ? "counterexample" : "proved-within-model", "domain covered");
      }
      if (step === limits.steps) {
        return result("incomplete", "decision budget");
      }
      const { cuts } = structuralCuts(
        supports.map((s) => s.members),
        false,
      );
      const actions = new Map<string, string[]>();
      for (const cut of cuts) {
        const id = "omit:" + cut.join("+");
        if (
          cut.length <= limits.maxDrops &&
          !tried.has(id) &&
          !failures.some((f) => subset(f, cut))
        ) {
          actions.set(id, cut);
        }
      }
      if (!step || discovery) {
        actions.set(inspect, discovery?.omissions ?? []);
      }
      requireEvidence(actions.size > 0, "stalled with uncovered masks");
      requireEvidence(actions.size <= 16, "legal menu exceeds planner bound");
      const input: DecisionInput = {
        seed: limits.seed,
        state: "delivery",
        step,
        remaining: limits.steps - step,
        menu: [...actions.keys()].map((id) =>
          id === inspect
            ? { id, group: "inspect", observes: model.goal, safe: true, cost: 1 }
            : { id, group: "omit", safe: true, cost: 1 },
        ),
        history: [...history],
        witnesses: [...witnesses],
        supports: [...supports],
      };
      const live = rankForward(input);
      const pick = live.chosen;
      const withheld: string | undefined = discovery?.support.receipt;
      const ablation: Ablation | null = withheld
        ? {
            withheld,
            without: rankForward({
              ...input,
              supports: supports.filter((s) => s.receipt !== withheld),
            }),
          }
        : null;
      if (ablation) {
        requireEvidence(
          verifyAblation(input, ablation.withheld, live, ablation.without),
          "unbound ablation",
        );
      }
      const omitted = actions.get(pick);
      requireEvidence(omitted, "winner not legal");
      const { run, proof } = observeDelivery(model, omitted);
      const members = [
        ...new Set(
          proof.messages.flatMap((id) => {
            const loss = binding.causes.get(id);
            requireEvidence(loss !== undefined, "unbound message support");
            return loss;
          }),
        ),
      ].toSorted();
      const passage = {
        id: pick,
        group: pick === inspect ? "inspect" : "omit",
        state: input.state,
      };
      const receipt = digest([model, limits, step, passage, run]);
      const next: Support = { fact: model.goal, members, receipt };
      const previous = supports.find((s) => isDeepStrictEqual(s.members, members));
      if (pick === inspect && discovery) {
        requireEvidence(
          proof.delivered && previous === discovery.support,
          "new support not re-witnessed",
        );
      }
      const effect: TransitionWitness = {
        ...passage,
        receipt,
        transition: proof.delivered ? "delivered" : "not-delivered",
        inspected: pick === inspect && proof.delivered ? [previous?.receipt ?? receipt] : [],
      };
      const influenced =
        ablation !== null &&
        pick !== ablation.without.chosen &&
        effect.inspected.includes(ablation.withheld);
      trace.push({ input, live, ablation, run, proof, effect, influenced });
      history.push(passage);
      witnesses.push(effect);
      discovery = undefined;
      if (pick !== inspect) {
        tried.add(pick);
      }
      if (!proof.delivered) {
        if (step === 0) {
          return result("incomplete", "no-omission baseline did not deliver the goal by EOT");
        }
        requireEvidence(
          deliveredWithoutOmissions && pick !== inspect && run.omitted.length > 0,
          "unbound omission failure",
        );
        failures.push([...run.omitted]);
      } else if (!previous) {
        requireEvidence(supports.length < 24, "support bound");
        supports.push(next);
        if (pick !== inspect) {
          discovery = { support: next, omissions: [...omitted] };
        }
      } else {
        requireEvidence(pick === inspect, "stalled: surviving cut added no support");
      }
    }
  } catch (error) {
    if (!(error instanceof Gap)) {
      throw error;
    }
    return result("incomplete", error.message);
  }
}

export function replayDelivery(model: DeliveryModel, limits: Limits, recorded: unknown) {
  const fresh = exploreDelivery(model, limits);
  return fresh.status !== "incomplete" && isDeepStrictEqual(fresh, recorded);
}
