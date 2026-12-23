// QA-only adjunct to SR-01. No subscriptions on import. A request-phase label
// identifies the persistence path, NEVER a commit, effect, or completion time.
import type { bindChatSlice } from "./mounted-storage-inputs.ts";
import type { StoragePlan } from "./storage-outcome.ts";

type RawSlice = ReturnType<typeof bindChatSlice>;
type Branch = NonNullable<Parameters<typeof bindChatSlice>[6]>[number];
type Scope = Pick<StoragePlan, "attempt" | "session"> & { bootProcess: string };
const phases = {
  "chat.send.response": "response",
  "chat.send.detail.persist.stage": "stage",
  "chat.send.detail.persist.transcript": "fresh-input",
} as const;

type Sample = {
  seq: number;
  name: keyof typeof phases;
  run: string;
  startedAt: number;
  endedAt: number;
};

export type RequestPhases = {
  scope: Scope;
  samples: readonly Sample[];
  lost: boolean;
};

// One listener only: storage-gateway-peer already scopes these records to S.
type PhaseRows = { observations: Record<string, unknown>[]; overflow: boolean; closed: boolean };
export function projectPhases(scope: Scope, rows: PhaseRows): RequestPhases | undefined {
  if (
    !scope.attempt ||
    !scope.bootProcess ||
    !scope.session ||
    rows.overflow ||
    rows.observations.length > 12
  )
    return;
  const samples: Sample[] = [];
  for (const raw of rows.observations) {
    const { stage, session, run, seq, name, startedAt, endedAt } = raw;
    if (
      stage !== "request" ||
      session !== scope.session ||
      typeof run !== "string" ||
      !run ||
      typeof seq !== "number" ||
      !Number.isSafeInteger(seq) ||
      seq < 1 ||
      seq <= (samples.at(-1)?.seq ?? 0) ||
      typeof name !== "string" ||
      !Object.hasOwn(phases, name) ||
      typeof startedAt !== "number" ||
      typeof endedAt !== "number" ||
      !Number.isFinite(startedAt) ||
      !Number.isFinite(endedAt) ||
      startedAt > endedAt
    )
      return;
    samples.push({ seq, run, name: name as Sample["name"], startedAt, endedAt });
  }
  return { scope: { ...scope }, samples, lost: false };
}

function pathPair(samples: readonly Sample[], ref: string, run: string) {
  const pair = samples.filter((s) => s.run === run);
  if (pair.length !== 2 || !ref || !run) return;
  const [response, detail] = pair;
  if (
    !response ||
    !detail ||
    response.name !== "chat.send.response" ||
    response.seq >= detail.seq ||
    response.startedAt !== detail.startedAt ||
    response.endedAt !== detail.endedAt
  )
    return;
  const branch = phases[detail.name];
  if (branch !== "stage" && branch !== "fresh-input") return;
  return { ownerRef: ref + "#phase=" + detail.seq + "&response=" + response.seq, branch } as const;
}

// Pre-pressure prefix only. C's request must be observed; F/R don't exist yet.
// On close, recompute all three branches from the original mounted slice and final phase journal.
export function controlPath(
  session: string,
  captured: RequestPhases,
  ref: string,
  rows: readonly {
    turn: string;
    epoch: number;
    rpc: string;
    key: string;
    run?: string;
    ref: string;
    replyRef?: string;
    replyOk?: boolean;
    replyRun?: string;
    status?: string;
  }[],
): Branch | undefined {
  const w = rows[0];
  if (
    !w ||
    rows.length !== 1 ||
    w.turn !== "C" ||
    captured.lost ||
    captured.scope.session !== session ||
    !w.rpc ||
    !Number.isSafeInteger(w.epoch) ||
    !w.key ||
    w.run !== w.key ||
    w.replyRun !== w.key ||
    !w.ref ||
    !w.replyRef ||
    new Set([ref, w.replyRef, w.ref]).size !== 3 ||
    w.replyOk !== true ||
    w.status !== "started" ||
    captured.samples.length !== 2
  )
    return;
  const path = pathPair(captured.samples, ref, w.key);
  return path && { ...path, key: w.key, session, replyRef: w.replyRef, run: w.key };
}

// Use only the exact independently retained capture from this Gateway. ref
// identifies those bytes. Identity and coverage come from the controller;
// the child alone cannot assert either. No requirement that global seq be
// contiguous: this scoped listener is intentionally filtered.
export function storageAdmissionBranches(
  plan: StoragePlan,
  bootProcess: string,
  wire: RawSlice,
  captured: RequestPhases,
  ref: string,
): Branch[] {
  if (
    !ref ||
    !bootProcess ||
    captured.lost !== false ||
    !plan.attempt ||
    !plan.session ||
    captured.scope.bootProcess !== bootProcess ||
    captured.scope.attempt !== plan.attempt ||
    captured.scope.session !== plan.session ||
    captured.samples.length > 12 ||
    wire.missing.some((reason) =>
      ["mixed capture scope", "wire capture gap", "WS capture not retained"].includes(reason),
    )
  )
    return [];
  const result: Branch[] = [];
  const expected = Object.values(plan.turns);
  if (
    new Set(expected.map((t) => t.requestKey)).size !== 3 ||
    expected.some((t) => !t.run || t.run !== t.requestKey)
  )
    return [];
  if (
    captured.samples.some(
      (s, i, all) =>
        !Number.isSafeInteger(s.seq) ||
        s.seq < 1 ||
        (i > 0 && s.seq <= all[i - 1]!.seq) ||
        !Object.hasOwn(phases, s.name) ||
        !Number.isFinite(s.startedAt) ||
        !Number.isFinite(s.endedAt) ||
        s.endedAt < s.startedAt ||
        !expected.some((t) => t.run === s.run),
    )
  )
    return [];
  for (const t of ["C", "F", "R"] as const) {
    const { run, requestKey: key, input } = plan.turns[t];
    const { send, ack } = wire.fields.chat[t] ?? {};
    if (
      wire.wireSendsByKey[key] !== 1 ||
      !send ||
      !ack ||
      !send.rpc ||
      !send.ref ||
      send.input !== input ||
      ack.rawStatus !== "started" ||
      !ack.ref ||
      ack.rpc !== send.rpc ||
      ack.ref === send.ref ||
      ref === send.ref ||
      ref === ack.ref ||
      [send, ack].some(
        (x) =>
          x.origin !== "wire" ||
          x.attempt !== plan.attempt ||
          x.session !== plan.session ||
          x.run !== run ||
          x.requestKey !== key,
      )
    )
      continue;
    const raw = wire.raw.filter((x) => x.ref === ack.ref || x.reply.run === run);
    if (
      raw.length !== 1 ||
      raw[0]!.ref !== ack.ref ||
      raw[0]!.rpc !== ack.rpc ||
      !raw[0]!.reply.ok ||
      raw[0]!.reply.run !== run ||
      raw[0]!.reply.status !== "started"
    )
      continue;
    // At the pinned report() loop response is emitted first, then detail
    // phases. This order is *report iteration*, not the order of the DB write.
    const path = pathPair(captured.samples, ref, run);
    if (path) result.push({ session: plan.session, run, key, replyRef: ack.ref, ...path });
  }
  return result;
}
