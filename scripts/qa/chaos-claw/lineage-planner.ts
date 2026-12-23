import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

// Relative to the supplied families only. Unknown or unenumerated supports do not
// become evidence of completeness. No cut is an executable action.
export function structuralCuts(supports: readonly (readonly string[])[], complete: boolean) {
  const atoms = [...new Set(supports.flat())].sort();
  if (atoms.length > 10 || supports.length > 24) throw new Error("Support bound exceeded");
  if (!supports.length) return { scope: "unknown" as const, cuts: [] as string[][] };
  const hits = (set: readonly string[]) => supports.every((s) => s.some((x) => set.includes(x)));
  const cuts: string[][] = [];
  for (let mask = 1; mask < 2 ** atoms.length; mask++) {
    const cut = atoms.filter((_, i) => (mask & (1 << i)) !== 0);
    if (hits(cut) && cut.every((member) => !hits(cut.filter((x) => x !== member)))) cuts.push(cut);
  }
  return { scope: complete ? ("declared-complete" as const) : ("known-only" as const), cuts };
}

export type NeutralOffer = Readonly<{
  id: string;
  group: string;
  safe: boolean;
  cost: number;
  observes?: string;
}>;
export type Passage = Readonly<{ id: string; group: string; state: string }>;
export type TransitionWitness = Passage &
  Readonly<{ receipt: string; transition: string; inspected: readonly string[] }>;
export type Support = Readonly<{ fact: string; members: readonly string[]; receipt: string }>;
export type DecisionInput = Readonly<{
  seed: string;
  step: number;
  state: string;
  remaining: number;
  menu: readonly NeutralOffer[];
  history: readonly Passage[];
  witnesses: readonly TransitionWitness[];
  supports: readonly Support[];
}>;
const tieKey = (s: string) => createHash("sha256").update(s).digest("hex");
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Score an information-gathering action when it can distinguish previously
// witnessed alternatives for a fact that has not been revisited under that evidence.
export function rankForward(input: DecisionInput, replay?: string) {
  const { seed, step, state, remaining, menu, history, witnesses, supports } = input;
  if (
    !Number.isSafeInteger(step) ||
    step < 0 ||
    step >= 24 ||
    history.length !== step ||
    !Number.isSafeInteger(remaining) ||
    remaining < 1 ||
    step + remaining > 24 ||
    menu.length > 16 ||
    new Set(menu.map((x) => x.id)).size !== menu.length ||
    witnesses.length > step ||
    supports.length > 24 ||
    [...witnesses, ...supports].some((x) => !/^[a-f0-9]{64}$/u.test(x.receipt)) ||
    supports.some(
      (x) =>
        !x.fact ||
        !x.members.length ||
        x.members.length > 10 ||
        new Set(x.members).size !== x.members.length,
    )
  )
    throw new Error("Invalid bounded decision evidence");
  const ranks = menu
    .filter((o) => o.safe && Number.isSafeInteger(o.cost) && o.cost > 0 && o.cost <= remaining)
    .map((o) => {
      const candidates = supports.filter((s) => s.fact === o.observes);
      const alternatives = new Set(candidates.map((s) => JSON.stringify([...s.members].sort())))
        .size;
      // A structural question, not a command: does any single known member
      // intersect every witnessed route? No conclusions about omitted alternatives.
      const structure = structuralCuts(
        candidates.map((s) => s.members),
        false,
      );
      const knownCutWidth = structure.cuts.length
        ? Math.min(...structure.cuts.map((c) => c.length))
        : null;
      const outstanding =
        knownCutWidth !== null && knownCutWidth > 1
          ? candidates
              .filter(
                (s) => !witnesses.some((w) => w.id === o.id && w.inspected.includes(s.receipt)),
              )
              .map((s) => s.receipt)
          : [];
      const attempts = history.filter((x) => x.state === state && x.group === o.group);
      const outcomes = witnesses.filter((x) => x.state === state && x.group === o.group);
      return {
        id: o.id,
        outstanding,
        alternatives,
        knownCutWidth,
        transitions: new Set(outcomes.map((x) => x.transition)).size,
        classTries: attempts.length,
        operandTries: attempts.filter((x) => x.id === o.id).length,
        tie: tieKey(JSON.stringify([seed, step, state, o.id])),
      };
    })
    .sort(
      (a, b) =>
        Number(!!b.outstanding.length) - Number(!!a.outstanding.length) ||
        a.classTries - b.classTries ||
        a.transitions - b.transitions ||
        a.operandTries - b.operandTries ||
        cmp(a.tie, b.tie) ||
        cmp(a.id, b.id),
    );
  const chosen = replay === undefined ? ranks[0] : ranks.find((r) => r.id === replay);
  if (!chosen) throw new Error("No admissible forward action");
  return { ranks, chosen: chosen.id };
}

// Recompute, never trust two internally consistent producer-supplied orderings.
export function verifyAblation(
  input: DecisionInput,
  withheld: string,
  live: unknown,
  baseline: unknown,
) {
  if (input.supports.filter((s) => s.receipt === withheld).length !== 1) return false;
  const actualLive = rankForward(input);
  const actualWithout = rankForward({
    ...input,
    supports: input.supports.filter((s) => s.receipt !== withheld),
  });
  return isDeepStrictEqual(live, actualLive) && isDeepStrictEqual(baseline, actualWithout);
}
