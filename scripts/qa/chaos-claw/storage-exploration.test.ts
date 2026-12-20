import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import type { Support, TransitionWitness } from "./lineage-planner.js";
import type { StorageOffer } from "./storage-driver.ts";
import type { captureStorage, LiveReaderPlan } from "./storage-fresh-reader.ts";
import {
  completeReplayMiss,
  samePerformedOperand,
  strictDeletion,
} from "./storage-replay-boundary.ts";

const file = "scripts/qa/chaos-claw/storage-exploration.test.ts";
const seed = "CC-BRANCH-01";
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const pins = [
  [
    "c70016fa44798879dfa0b5d086f74a1afeb162cb",
    ".storage-reader-c70016fa.ts",
    "c752c0629645f690133c5e68aeaa7c705a97e9d5cf5b997014c2926d8afaf902",
  ],
  [
    "ed45b377bdc698c0f68d846b7c0b831cc45b7291",
    "storage-fresh-reader.ts",
    "763c91b61d432c45b8b903bd85e36d80bcc08c00f615c1b5862e333c5cc9466a",
  ],
] as const;
class Gap extends Error {}
function need(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Gap(reason);
}
type N = { alias: string; key: string; event: string; parent: string | null };
const content = (alias: string) => "store exploration " + alias;
type Put = (kind: string, value: unknown) => string;
type Move = { actor: "store"; from: string; cursor: string; chosen: StorageOffer; makes?: string };
type Mark = {
  session: string;
  file: string;
  key: string;
  event: string;
  seq: number;
  digest: string;
  active: boolean;
  ref: string;
  path: string[];
};
type Difference = {
  kind: "availability" | "wrong-value";
  signature: string | null;
  prefix: Move[];
  proof: string[];
};
const declaredTransitions = [
  "append-tip",
  "append-away",
  "navigate-ancestor",
  "navigate-other-branch",
  "read-active",
  "read-inactive",
  "read-unchanged",
  "active-to-off",
  "reactivated",
] as const;
type Edge = (typeof declaredTransitions)[number];
type Coverage = Partial<Record<Edge, string>>;

type RouteReceipts = Partial<Record<string, string>>;
type Stage =
  | "choice"
  | "before-append"
  | "append-intent"
  | "append-ack"
  | "append-witness"
  | "before-navigation"
  | "navigation-ack"
  | "navigation-witness"
  | "before-pair"
  | "reader-calls"
  | "after-pair"
  | "store-transition"
  | "paired-read";
const stages: Record<StorageOffer["op"], readonly Stage[]> = {
  append: ["choice", "before-append", "append-intent", "append-ack", "append-witness"],
  navigate: ["choice", "before-navigation", "navigation-ack", "navigation-witness"],
  read: ["choice", "before-pair", "reader-calls", "after-pair", "store-transition", "paired-read"],
};

function beginDecision(
  log: Put,
  attempt: string,
  step: number,
  action: Move,
  operand: N,
  choice: object,
) {
  need(action.chosen.alias === operand.alias, "wrong-choice-operand");
  const binding = {
    attempt,
    step,
    op: action.chosen.op,
    alias: operand.alias,
    key: operand.key,
    event: operand.event,
    cursor: action.cursor,
    makes: action.makes ?? null,
  };
  const trail: { kind: Stage; ref: string }[] = [];
  const payload = new Map<string, object>();
  let outcomeRef: string | undefined;
  function record(kind: Stage, data: object) {
    need(!outcomeRef && stages[binding.op][trail.length] === kind, "out-of-order-choice-evidence");
    const ref = log(kind, {
      ...data,
      binding,
      choiceRef: trail[0]?.ref ?? null,
      previous: trail.at(-1)?.ref ?? null,
    });
    need(/^[0-9a-f]{64}$/u.test(ref) && !trail.some((x) => x.ref === ref), "missing-stage-receipt");
    payload.set(ref, data);
    trail.push({ kind, ref });
    return ref;
  }
  const ref = record("choice", choice);
  return {
    ref,
    binding,
    action,
    record,
    refs: () => trail.map((x) => x.ref),
    field(kind: Stage, ref: string | undefined, key: string): unknown {
      if (!ref || !trail.some((x) => x.kind === kind && x.ref === ref)) return undefined;
      return (payload.get(ref) as Record<string, unknown> | undefined)?.[key];
    },
    closed: () => outcomeRef !== undefined,
    outcomeRef: () => outcomeRef,
    owns(refs: readonly string[]) {
      return (
        !outcomeRef &&
        trail.length === stages[binding.op].length &&
        trail.length === refs.length &&
        trail.every((x, i) => x.kind === stages[binding.op][i] && x.ref === refs[i])
      );
    },
    finish(data: object) {
      need(!outcomeRef, "duplicate-decision-outcome");
      const end = log("decision", {
        ...data,
        binding,
        receipt: ref,
        previous: trail.at(-1)?.ref,
        stages: [...trail],
      });
      need(/^[0-9a-f]{64}$/u.test(end), "missing-decision-outcome");
      outcomeRef = end;
      return end;
    },
  };
}
type Decision = ReturnType<typeof beginDecision>;
type Effect =
  | { kind: "observed"; edge: Edge }
  | { kind: "cursor-only" }
  | { kind: "unconfirmed"; reason: string };

function navigationEffect(t: Decision, refs: readonly string[]): Effect {
  const move = t.action.chosen;
  const [, pre, ack, post] = refs;
  const oldTip = t.field("before-navigation", pre, "durableTip");
  const actualCursor = t.field("navigation-ack", ack, "actualCursor");
  const durableTip = t.field("navigation-witness", post, "durableTip");
  const target = t.binding.event;
  if (
    !t.owns(refs) ||
    move.op !== "navigate" ||
    typeof oldTip !== "string" ||
    t.field("navigation-ack", ack, "requested") !== target ||
    actualCursor !== target ||
    (durableTip !== oldTip && durableTip !== target)
  )
    return { kind: "unconfirmed", reason: "unexplained-navigation" };
  return oldTip !== target && durableTip === target
    ? { kind: "observed", edge: `navigate-${move.shape}` }
    : { kind: "cursor-only" };
}

function appendEffect(t: Decision, refs: readonly string[], fact: N): Effect {
  const [, pre, intent, ack, post] = refs;
  const oldTip = t.field("before-append", pre, "durableTip");
  const snapshot = t.field("append-witness", post, "state") as MarkState | undefined;
  if (
    !t.owns(refs) ||
    t.binding.op !== "append" ||
    typeof oldTip !== "string" ||
    !snapshot?.facts.some((f) => Object.is(f, fact)) ||
    fact.alias !== t.binding.makes ||
    fact.parent !== t.binding.alias ||
    t.field("append-intent", intent, "key") !== fact.key ||
    t.field("append-intent", intent, "alias") !== fact.alias ||
    t.field("append-intent", intent, "parent") !== fact.parent ||
    t.field("append-ack", ack, "intent") !== intent ||
    t.field("append-ack", ack, "key") !== fact.key ||
    t.field("append-ack", ack, "event") !== fact.event ||
    t.field("append-witness", post, "durableTip") !== fact.event
  )
    return { kind: "unconfirmed", reason: "append-effect-unbound" };
  return { kind: "observed", edge: oldTip === t.binding.event ? "append-tip" : "append-away" };
}

type MarkState = {
  session: string;
  file: string;
  path: readonly string[];
  facts: readonly Pick<Mark, "event" | "key" | "seq" | "digest">[];
};
function witnessedMark(mark: Mark, snapshots: ReadonlyMap<string, MarkState>) {
  const at = snapshots.get(mark.ref);
  return (
    !!at &&
    at.session === mark.session &&
    at.file === mark.file &&
    at.path.includes(mark.event) === mark.active &&
    at.facts.some(
      (f) =>
        f.event === mark.event &&
        f.key === mark.key &&
        f.seq === mark.seq &&
        f.digest === mark.digest,
    )
  );
}
function readEffect(
  t: Decision,
  refs: readonly string[],
  edge: Edge,
  pair: Pair,
  supported: string | null,
  oldRequest: string | undefined,
  fixedRequest: string | undefined,
  mark: Mark,
  prior: Mark | undefined,
  snapshots: ReadonlyMap<string, MarkState>,
): Effect {
  const [, pre, calls, post, store, paired] = refs;
  if (
    !t.owns(refs) ||
    t.binding.op !== "read" ||
    mark.key !== t.binding.key ||
    mark.event !== t.binding.event ||
    mark.ref !== post ||
    t.field("before-pair", pre, "state") !== snapshots.get(pre!) ||
    !snapshots.has(pre!) ||
    t.field("after-pair", post, "state") !== snapshots.get(post!) ||
    t.field("reader-calls", calls, "event") !== mark.event ||
    t.field("reader-calls", calls, "key") !== mark.key ||
    t.field("reader-calls", calls, "oldRequest") !== (oldRequest ?? null) ||
    t.field("reader-calls", calls, "fixedRequest") !== (fixedRequest ?? null) ||
    t.field("store-transition", store, "current") !== mark ||
    t.field("store-transition", store, "prior") !== prior ||
    t.field("store-transition", store, "edge") !== edge ||
    t.field("store-transition", store, "before") !== pre ||
    t.field("store-transition", store, "after") !== post ||
    t.field("paired-read", paired, "storeRef") !== store ||
    t.field("paired-read", paired, "calls") !== calls ||
    t.field("paired-read", paired, "before") !== pre ||
    t.field("paired-read", paired, "after") !== post ||
    t.field("paired-read", paired, "pair") !== pair
  )
    return { kind: "unconfirmed", reason: "unbound-effect-chain" };
  if (
    !witnessedMark(mark, snapshots) ||
    (prior && !witnessedMark(prior, snapshots)) ||
    (!prior && (edge === "active-to-off" || edge === "reactivated" || edge === "read-unchanged"))
  )
    return { kind: "unconfirmed", reason: "missing-focus-witness" };
  const arms = [pair[oldPin], pair[newPin]];
  return oldRequest &&
    fixedRequest &&
    oldRequest !== fixedRequest &&
    pair[oldPin].request === oldRequest &&
    pair[newPin].request === fixedRequest &&
    arms.some((arm) => arm.kind === "value") &&
    arms.every(
      (arm) => arm.kind === "value" || (arm.kind === "refusal" && arm.reason === supported),
    )
    ? { kind: "observed", edge }
    : { kind: "unconfirmed", reason: "unbound-reader-observation" };
}

// Only this decision's own persisted, ordered stages can certify an effect.
// A cursor-only route and an unconfirmed repeat remain visible without durable edge credit.
function finishEffect(
  coverage: Coverage,
  routes: RouteReceipts,
  decision: Decision,
  refs: readonly string[],
  proposed: Effect,
) {
  const move = decision.action.chosen;
  const matchesMove =
    proposed.kind === "unconfirmed" ||
    (proposed.kind === "cursor-only"
      ? move.op === "navigate"
      : move.op === "read"
        ? !/^(append|navigate)-/u.test(proposed.edge)
        : proposed.edge === `${move.op}-${move.shape}`);
  const outcome: Effect =
    matchesMove && decision.owns(refs)
      ? proposed
      : {
          kind: "unconfirmed",
          reason: proposed.kind === "unconfirmed" ? proposed.reason : "unbound-effect-chain",
        };
  const added = outcome.kind === "observed" && !coverage[outcome.edge] ? [outcome.edge] : [];
  const route = outcome.kind === "unconfirmed" ? null : `${move.op}:${move.shape}:${outcome.kind}`;
  const ref = decision.finish({ outcome, status: outcome.kind, route, coverageAdded: added, refs });
  if (route) routes[route] ??= ref;
  if (outcome.kind === "observed") coverage[outcome.edge] ??= ref;
  return outcome;
}

function storeMenu(nodes: readonly N[], cursor: string, durableTip: string) {
  const at = nodes.find((n) => n.alias === cursor);
  need(at && nodes.some((n) => n.event === durableTip), "unknown-menu-state");
  const from = at.event === durableTip ? ("tip" as const) : ("away" as const);
  const offers: StorageOffer[] = [];
  const ancestor = (a: N, b: N) => {
    for (let parent = b.parent; parent !== null;) {
      if (a.alias === parent) return true;
      const n = nodes.find((x) => x.alias === parent);
      need(n, "unknown-menu-parent");
      parent = n.parent;
    }
    return false;
  };
  if (nodes.length < 6) offers.push({ op: "append", alias: cursor, shape: from });
  for (const n of nodes) {
    if (n !== at && !ancestor(at, n))
      offers.push({
        op: "navigate",
        alias: n.alias,
        shape: ancestor(n, at) ? "ancestor" : "other-branch",
      });
    offers.push({ op: "read", alias: n.alias, shape: "keyed" });
  }
  return { from, offers };
}

function remainingFrontier(coverage: Coverage) {
  return declaredTransitions.filter((edge) => !coverage[edge]);
}

type Result = {
  status: "candidate" | "incomplete" | "counterexample" | "not-reproduced";
  signature: string | null;
  coverage: Coverage;
  demonstratedRoutes: RouteReceipts;
  influenceReceipt?: string | null;
  prefix: Move[];
  proof: string[];
  session: string;
  first: Difference | null;
};
type BoundRow = {
  session: string;
  file: string;
  key: string;
  event: string;
  seq: number;
  digest: string;
  leaf: string;
  high: number;
  path: { event: string; parent: string | null; seq: number }[];
};
type Arm =
  | { kind: "unbound"; reason: string; request?: string }
  | { kind: "refusal"; reason: string; request: string }
  | (BoundRow & {
      kind: "value";
      request: string;
      connection: string;
      onBranch: boolean;
      labels: (string | null)[][];
      difference: "digest" | "membership" | "lineage" | "high-water" | null;
    });
type Revision = (typeof pins)[number][0];
type Pair = Readonly<Record<Revision, Arm>>;
const oldPin = pins[0][0],
  newPin = pins[1][0];

function transition(previous: Mark | undefined, current: Mark): Edge {
  if (!previous) return current.active ? "read-active" : "read-inactive";
  need(
    previous.session === current.session &&
      previous.file === current.file &&
      previous.key === current.key &&
      previous.event === current.event &&
      previous.seq === current.seq &&
      previous.digest === current.digest &&
      previous.ref !== current.ref,
    "different-focus-or-content",
  );
  return previous.active && !current.active
    ? "active-to-off"
    : !previous.active && current.active
      ? "reactivated"
      : current.active
        ? "read-active"
        : "read-inactive";
}
// The loop supplies only decoded, identity-checked rows from the one bounded hot snapshot.
// Applicability is deliberately narrower than the production scanner (no resets or side appends).
function checkedDurablePath(
  nodes: readonly N[],
  committed: readonly Record<string, unknown>[],
  observed: readonly string[],
) {
  let leaf: string | null = null;
  for (const row of committed) {
    need(row.appendMode === undefined, "unsupported-append-mode");
    if (row.type === "message" && typeof row.id === "string") leaf = row.id;
    else if (row.type === "leaf" && (row.targetId === null || typeof row.targetId === "string"))
      leaf = row.targetId;
    else throw new Gap("unsupported-durable-event");
  }
  let tip = nodes.find((n) => n.event === leaf);
  need(tip, "unknown-durable-leaf");
  const path: string[] = [];
  for (;;) {
    need(!path.includes(tip.event), "model-cycle");
    path.push(tip.event);
    const parent: string | null = tip.parent;
    if (parent === null) break;
    tip = nodes.find((n) => n.alias === parent);
    need(tip, "unknown-symbolic-parent");
  }
  path.reverse();
  need(same(path, observed), "reference-path");
  return path;
}

// A missing/malformed digest isn't a measured value. A different well-formed digest is.
function keyedObservation(
  control: {
    key: string | null;
    inputKey: string | null;
    inputObservation: string;
    inputs: readonly { event: string; seq: number; textDigest: unknown; onBranch: boolean }[];
  },
  mark: Pick<Mark, "key" | "event" | "seq" | "digest">,
) {
  const [row] = control.inputs;
  if (
    control.key !== mark.key ||
    control.inputKey !== mark.key + ":user" ||
    control.inputObservation !== "single" ||
    control.inputs.length !== 1 ||
    !row ||
    row.event !== mark.event ||
    row.seq !== mark.seq ||
    typeof row.onBranch !== "boolean" ||
    typeof row.textDigest !== "string" ||
    !/^[0-9a-f]{64}$/u.test(row.textDigest)
  )
    return undefined;
  return {
    event: row.event,
    seq: row.seq,
    onBranch: row.onBranch,
    digest: row.textDigest,
    difference: row.textDigest !== mark.digest ? ("digest" as const) : null,
  };
}

// Return null rather than conflating unrelated foreign physical IDs into one replay label.
function cutSignature(ref: BoundRow, present: boolean, pair: Pair, nodes: readonly N[]) {
  const aliases = new Map(nodes.map((n) => [n.event, n.alias]));
  function logical(row: BoundRow) {
    const event = aliases.get(row.event),
      leaf = aliases.get(row.leaf);
    if (!event || !leaf) return null;
    const path: [string, string | null, number][] = [];
    for (const step of row.path) {
      const id = aliases.get(step.event);
      const parent = step.parent === null ? null : aliases.get(step.parent);
      if (!id || parent === undefined || !Number.isSafeInteger(step.seq)) return null;
      path.push([id, parent, step.seq]);
    }
    return [event, row.seq, row.digest, leaf, row.high, path];
  }
  function describe(arm: Arm) {
    if (arm.kind === "unbound") return null;
    if (arm.kind === "refusal")
      return arm.reason === "other-refusal" ? null : [arm.kind, arm.reason];
    const row = logical(arm);
    return row && [arm.kind, arm.difference, arm.onBranch, row];
  }
  const focus = nodes.find((n) => n.event === ref.event);
  const witness = logical(ref),
    old = describe(pair[oldPin]),
    fixed = describe(pair[newPin]);
  return focus && witness && old && fixed
    ? JSON.stringify([[focus.alias, focus.parent, present, witness], old, fixed])
    : null;
}

function candidateCut(edge: string, pair: Pair, supportedReason: string | null, ref: BoundRow) {
  const old = pair[oldPin],
    fixed = pair[newPin];
  return (
    edge === "active-to-off" &&
    supportedReason !== null &&
    old.kind === "refusal" &&
    old.reason === supportedReason &&
    fixed.kind === "value" &&
    fixed.difference === null &&
    fixed.onBranch === false &&
    fixed.session === ref.session &&
    fixed.file === ref.file &&
    fixed.key === ref.key &&
    fixed.event === ref.event &&
    fixed.seq === ref.seq &&
    fixed.digest === ref.digest &&
    fixed.high === ref.high &&
    fixed.leaf === ref.leaf &&
    ref.path.length > 0 &&
    ref.path.at(-1)?.event === ref.leaf &&
    !ref.path.some((n) => n.event === ref.event) &&
    same(fixed.path, ref.path)
  );
}
function replayOperand(row: Move, cursor: string, legal: StorageOffer[]) {
  if (row.actor !== "store" || row.cursor !== cursor) return undefined;
  return legal.find((x) => x.op === row.chosen.op && x.alias === row.chosen.alias);
}
function fullOperand(
  row: Move,
  cursor: string,
  from: string,
  legal: StorageOffer[],
  nextAlias: string,
) {
  const offer = replayOperand(row, cursor, legal);
  return offer &&
    row.from === from &&
    row.chosen.shape === offer.shape &&
    row.makes === (offer.op === "append" ? nextAlias : undefined)
    ? offer
    : undefined;
}
function sameActions(a: readonly Move[], b: readonly Move[], strict = false) {
  return (
    a.length === b.length &&
    a.every(
      (m, i) =>
        b[i] !== undefined &&
        samePerformedOperand(m, b[i]) &&
        (!strict || (m.from === b[i].from && m.chosen.shape === b[i].chosen.shape)),
    )
  );
}
function reproduced(original: Result, replay: Result, actions: readonly Move[], full = true) {
  return (
    (original.status === "candidate" || original.status === "counterexample") &&
    replay.status === original.status &&
    original.session !== replay.session &&
    original.first !== null &&
    replay.first !== null &&
    original.first.signature !== null &&
    original.signature !== null &&
    original.first.kind === replay.first.kind &&
    original.first.signature === replay.first.signature &&
    original.signature === replay.signature &&
    original.proof.length >= 3 &&
    replay.proof.length >= 3 &&
    original.first.proof.length >= 3 &&
    replay.first.proof.length >= 3 &&
    replay.first.proof.every((ref) => !original.first!.proof.includes(ref)) &&
    replay.proof.every((ref) => !original.proof.includes(ref)) &&
    sameActions(replay.prefix, actions, full) &&
    (!full ||
      (sameActions(original.prefix, actions, true) &&
        sameActions(original.first.prefix, replay.first.prefix, true)))
  );
}

async function owners() {
  const [
    fixture,
    manager,
    fresh,
    identity,
    keyed,
    event,
    active,
    scope,
    query,
    driver,
    kysely,
    mirror,
  ] = await Promise.all([
    import("../../../src/agents/sessions/session-manager-fixtures.test-support.js"),
    import("../../../src/agents/sessions/session-manager.js"),
    import("../../../src/state/openclaw-agent-db-readonly-open.js"),
    import("../../../src/state/openclaw-agent-db-identity.js"),
    import("../../../src/config/sessions/session-accessor.sqlite-read.js"),
    import("../../../src/config/sessions/session-accessor.sqlite-transcript-metadata-read.js"),
    import("../../../src/config/sessions/session-accessor.sqlite-transcript-parent.js"),
    import("../../../src/config/sessions/session-accessor.sqlite-scope.js"),
    import("../../../src/infra/kysely-sync.js"),
    import("./storage-driver.ts"),
    import("kysely"),
    import("../../../src/config/sessions/session-accessor.sqlite-transcript-mirror.js"),
  ]);
  return {
    fixture,
    manager,
    fresh,
    identity,
    keyed,
    event,
    active,
    scope,
    query,
    driver,
    sql: kysely.sql,
    mirror,
  };
}
type Owners = Awaited<ReturnType<typeof owners>>;
function reference(api: Owners, p: LiveReaderPlan, nodes: N[], mirrorFocus?: N) {
  const S = p.physical;
  const view = api.fresh.withFreshOpenClawAgentDatabaseReadOnly(
    (db) => {
      const fid = api.identity.readOpenClawAgentDatabaseIdentity(db);
      need(
        api.identity.isOpenClawAgentDatabasePathCurrent(db) &&
          fid.identity === p.mainFile &&
          db.path === p.path &&
          db.agentId === p.agent &&
          fid.canonicalPath === p.path,
        "reference-file",
      );
      const wal = db.db.prepare("PRAGMA journal_mode").get() as { journal_mode?: unknown };
      need(wal?.journal_mode === "wal", "reference-not-WAL");
      const q = api.scope.getSessionKysely(db.db);
      const { executeSqliteQueryTakeFirstSync: first, executeSqliteQuerySync: all } = api.query;
      const physical = first(
        db.db,
        q.selectFrom("session_nodes").select("current_session_id").where("session_key", "=", p.key),
      );
      const cold = first(
        db.db,
        q
          .selectFrom("session_transcript_cold_archives")
          .select("session_id")
          .where("session_id", "=", S),
      );
      const projection = first(
        db.db,
        q
          .selectFrom("session_transcript_index_state")
          .select(["needs_rebuild", "indexed_seq", "leaf_event_id"])
          .where("session_id", "=", S),
      );
      const hot = all(
        db.db,
        q
          .selectFrom("transcript_events")
          .select([
            "seq",
            /* kysely-allow-raw: bound hot payload bytes before decoding the fixture rows. */
            api.sql<number>`CASE WHEN event_zstd IS NULL THEN length(CAST(event_json AS BLOB)) ELSE event_utf8_bytes END`.as(
              "bytes",
            ),
          ])
          .where("session_id", "=", S)
          .orderBy("seq", "asc")
          .limit(33),
      ).rows;
      need(
        !cold &&
          physical?.current_session_id === S &&
          hot.length > 1 &&
          hot.length <= 32 &&
          hot.every(
            (v, i) => Number(v.seq) === i && Number(v.bytes) > 0 && Number(v.bytes) <= 131072,
          ) &&
          hot.reduce((sum, v) => sum + Number(v.bytes), 0) <= 2097152,
        "reference-incomplete-history",
      );
      need(projection, "missing-projection");
      const dirty = Number(projection.needs_rebuild),
        indexed = Number(projection.indexed_seq);
      need(
        (dirty === 0 && indexed === hot.length - 1) ||
          (dirty === 1 && Number.isSafeInteger(indexed) && indexed >= -1 && indexed < hot.length),
        "unsupported-projection",
      );
      const prior = new Map<string, string | null>(),
        keys = new Map(nodes.map((n) => [n.event, n]));
      const facts: {
        alias: string;
        key: string;
        event: string;
        seq: number;
        digest: string;
        parent: string | null;
      }[] = [];
      const committed: Record<string, unknown>[] = [];
      let redirectedLeaf = false;
      for (const [seq] of hot.entries()) {
        const entry = api.event.readTranscriptEventAtSeqInTransaction(db, S, seq);
        const e = entry?.event as Record<string, unknown> | undefined;
        need(
          entry?.seq === seq && e && typeof e.id === "string" && !prior.has(e.id),
          "reference-decode",
        );
        if (seq === 0) {
          need(e.type === "session" && e.id === S, "reference-header");
          continue;
        }
        committed.push(e);
        const rawParent = e.parentId;
        need(
          rawParent === null || (typeof rawParent === "string" && prior.has(rawParent)),
          "reference-parent",
        );
        if (e.type === "leaf") {
          need(
            e.targetId === null ||
              (typeof e.targetId === "string" && keys.has(e.targetId) && prior.has(e.targetId)),
            "reference-target",
          );
          need(
            e.appendParentId === undefined ||
              e.appendParentId === null ||
              (typeof e.appendParentId === "string" && prior.has(e.appendParentId)),
            "reference-append-target",
          );
          need(e.appendMode === undefined, "unsupported-side-control");
          redirectedLeaf ||= rawParent !== e.targetId;
          prior.set(e.id, e.targetId);
          continue;
        }
        const n = keys.get(e.id),
          m = e.message as Record<string, unknown> | undefined;
        const payload = m?.content;
        const text =
          typeof payload === "string"
            ? payload
            : Array.isArray(payload) && payload.length === 1 && payload[0]?.type === "text"
              ? payload[0].text
              : undefined;
        need(
          n &&
            e.type === "message" &&
            m?.role === "user" &&
            m.idempotencyKey === n.key + ":user" &&
            typeof text === "string" &&
            text === content(n.alias),
          "reference-content-or-key",
        );
        const ident = api.keyed.readTranscriptIdentityByEventId(db, S, n.event);
        const matches = all(
          db.db,
          q
            .selectFrom("transcript_event_identities")
            .select(["seq", "event_id"])
            .where("session_id", "=", S)
            .where("message_idempotency_key", "=", n.key + ":user")
            .limit(2),
        ).rows;
        need(
          ident?.eventId === n.event &&
            ident.seq === seq &&
            matches.length === 1 &&
            matches[0]?.event_id === n.event &&
            Number(matches[0].seq) === seq,
          "reference-key-index",
        );
        const expected = n.parent === null ? null : nodes.find((x) => x.alias === n.parent)?.event;
        need(
          expected !== undefined && (rawParent === null ? null : prior.get(rawParent)) === expected,
          "symbolic-parent",
        );
        prior.set(e.id, e.id);
        facts.push({ ...n, seq, digest: sha(text) });
      }
      need(
        facts.length === nodes.length && new Set(nodes.map((n) => n.key)).size === nodes.length,
        "reference-inventory",
      );
      const observedPath = api.active.readActiveTranscriptPathInTransaction(db, S).map((x) => x.id);
      const path = checkedDurablePath(nodes, committed, observedPath);
      need(api.identity.isOpenClawAgentDatabasePathCurrent(db), "reference-file-changed");
      need(dirty === 1 || projection.leaf_event_id === path.at(-1), "reference-index-leaf");
      // Both observations share the same fresh read-only WAL snapshot. The route label
      // describes the pinned production predicate, not a native-query trace or causal proof.
      const mirror =
        mirrorFocus &&
        (() => {
          const f = facts.find((x) => x.event === mirrorFocus.event && x.key === mirrorFocus.key);
          need(f && path.includes(f.event), "mirror-focus-not-independently-active");
          const key = f.key + ":user";
          // The mirror's parameter type also declares WAL maintenance. Never expose a
          // writer or allow maintenance on this actual read-only connection.
          const mirrorDb = {
            agentId: db.agentId,
            db: db.db,
            path: db.path,
            get walMaintenance(): never {
              throw new Gap("unexpected-mirror-maintenance");
            },
          };
          const actual = api.mirror.readTranscriptMirrorFacts(
            mirrorDb,
            { agentId: p.agent, sessionKey: p.key, sessionId: S, path: p.path },
            { idempotencyKeys: [key], activeBranchOnly: true },
          );
          const msg = actual.messagesByIdempotencyKey.get(key);
          need(
            actual.existingIdempotencyKeys.size === 1 &&
              actual.existingIdempotencyKeys.has(key) &&
              actual.messagesByIdempotencyKey.size === 1 &&
              msg &&
              typeof msg === "object" &&
              "role" in msg &&
              msg.role === "user" &&
              "idempotencyKey" in msg &&
              msg.idempotencyKey === key &&
              "content" in msg,
            "mirror-keyed-message-missing",
          );
          const body = msg.content;
          const text =
            typeof body === "string"
              ? body
              : Array.isArray(body) && body.length === 1 && body[0]?.type === "text"
                ? body[0].text
                : null;
          need(typeof text === "string" && sha(text) === f.digest, "mirror-keyed-digest-mismatch");
          const route =
            dirty === 0 && indexed === hot.length - 1
              ? "current-identities"
              : dirty === 1 && hot.length > 1
                ? "loaded-events"
                : null;
          need(route, "no-pinned-projection-route");
          return {
            route,
            alias: f.alias,
            key: f.key,
            event: f.event,
            seq: f.seq,
            digest: f.digest,
            session: S,
            file: fid.identity,
            activeAncestors: path.slice(0, path.indexOf(f.event) + 1),
            projection: { dirty, indexed, high: hot.length - 1 },
            matchedKey: key,
            mirrorDigest: sha(text),
            anchorReturned: actual.anchorsByIdempotencyKey.has(key),
          };
        })();
      need(api.identity.isOpenClawAgentDatabasePathCurrent(db), "mirror-file-changed");
      return {
        connection: fid.incarnation,
        mirror,
        state: {
          session: S,
          file: fid.identity,
          high: hot.length - 1,
          dirty,
          indexed,
          redirectedLeaf,
          path,
          facts,
        },
      };
    },
    { agentId: p.agent, path: p.path },
    { snapshot: true },
  );
  need(view.found, "reference-open");
  return view.value;
}
type Ref = ReturnType<typeof reference>;
type Reader = typeof captureStorage;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function runFixture(
  api: Owners,
  readers: Readonly<Record<Revision, Reader>>,
  pass: number,
  put: Put,
  check: () => void,
  cleanupEnd: number,
  replay?: readonly Move[],
): Promise<Result> {
  const S = randomUUID(),
    prefix: Move[] = [],
    proof: string[] = [];
  let root: string | undefined,
    entered = false,
    callbackDone = false,
    joined = false;
  const attempt = randomUUID();
  const log: Put = (kind, value) => put(kind, { pass, S, attempt, value });
  let first: Difference | null = null;
  const coverage: Coverage = {},
    routes: RouteReceipts = {};
  let pending: Decision | undefined;
  let influenceReceipt: string | null = null;
  let performed = 0;
  let result: Result;
  let rootAbsent = false;
  let timely = false;
  const end = (status: Result["status"], signature: string | null): Result => ({
    coverage: { ...coverage },
    demonstratedRoutes: { ...routes },
    influenceReceipt,
    status,
    signature,
    prefix: [...prefix],
    proof: [...proof],
    session: S,
    first,
  });
  try {
    log("fixture-start", { pass });
    check();
    result = await api.fixture.withSessionState(S, async ({ state, scope }) => {
      entered = true;
      root = state.root;
      try {
        const filePath = realpathSync(scope.storePath),
          st = statSync(filePath, { bigint: true });
        const p: LiveReaderPlan = {
          attempt,
          agent: scope.agentId,
          key: scope.sessionKey,
          physical: S,
          path: filePath,
          mainFile: st.dev + ":" + st.ino,
        };
        const m = await api.manager.SessionManager.openAsync(scope, state.workspaceDir);
        const nodes: N[] = [],
          sampled = new Set<string>(),
          requests = new Set<string>();
        const last = new Map<string, Mark>();
        let cursor = "anchor",
          lastCut = "";
        const labels = (v: Ref) =>
          v.state.path.map((e) => {
            const n = nodes.find((x) => x.event === e);
            need(n, "unowned-path-event");
            return n.alias;
          });
        const node = (alias: string) => {
          const n = nodes.find((n) => n.alias === alias);
          need(n, "unknown-alias");
          return n;
        };
        const snapshots = new Map<string, Ref["state"]>();
        function observeRef(
          label: Extract<
            Stage,
            | "before-append"
            | "append-witness"
            | "before-navigation"
            | "navigation-witness"
            | "before-pair"
            | "after-pair"
          >,
          trace?: Decision,
        ) {
          check();
          const mirrorFocus =
            trace && (label === "before-append" || label === "append-witness")
              ? nodes[0]
              : undefined;
          const v = reference(api, p, nodes, mirrorFocus);
          check();
          need(!sampled.has(v.connection), "reused-reference-handle");
          sampled.add(v.connection);
          const ref = trace
            ? trace.record(label, { ...v, durableTip: v.state.path.at(-1) })
            : log(label, v);
          snapshots.set(ref, v.state);
          return { v, ref };
        }
        async function append(alias: string, parent: string | null, trace?: Decision) {
          check();
          need(nodes.length < 6 && !nodes.some((n) => n.alias === alias), "append-cap-or-alias");
          need(
            m.getSessionId() === S &&
              m.getLeafId() === (parent === null ? null : node(parent).event),
            "append-cursor",
          );
          const key = randomUUID();
          if (trace)
            need(
              parent !== null &&
                trace.binding.op === "append" &&
                trace.binding.alias === parent &&
                trace.binding.event === node(parent).event &&
                trace.binding.makes === alias,
              "wrong-append-intent",
            );
          const write = trace?.record ?? log;
          const intent = write("append-intent", { alias, parent, key });
          let event: string;
          try {
            check();
            event = await m.appendMessageAsync({
              role: "user",
              content: content(alias),
              timestamp: 1,
              idempotencyKey: key + ":user",
            });
          } catch {
            log("append-indeterminate", { alias, key });
            throw new Gap("append-not-joined-successfully");
          }
          const ack = write("append-ack", { intent, alias, parent, key, event });
          check();
          need(
            !!event && !nodes.some((n) => n.event === event) && m.getLeafId() === event,
            "ambiguous-append-ack",
          );
          nodes.push({ alias, key, event, parent });
          const cut = observeRef("append-witness", trace);
          need(cut.v.state.path.at(-1) === event, "append-not-on-active-tip");
          const fact = cut.v.state.facts.find((x) => x.alias === alias);
          need(fact && fact.event === event && fact.key === key, "append-witness-identity");
          cursor = alias;
          last.set(alias, {
            session: S,
            file: cut.v.state.file,
            key,
            event,
            seq: fact.seq,
            digest: fact.digest,
            active: true,
            ref: cut.ref,
            path: labels(cut.v),
          });
          return { ...cut, intent, ack };
        }
        // Bootstrap only; no other action is prescribed.
        const anchorCut = await append("anchor", null);
        let view = anchorCut.v;
        log("initial", { cursor, abstract: "tip/anchor", witness: anchorCut.ref });
        const witnesses: TransitionWitness[] = [],
          supports: Support[] = [];
        let newest: string | undefined;
        const budget = replay?.length ?? 24;
        need(budget > 0 && budget <= 24, "decision-cap");
        for (let step = 0; step < budget; step++) {
          check();
          const retained = replay?.[step];
          const durableTip = view.state.path.at(-1);
          need(durableTip, "missing-durable-tip");
          const { from, offers: legal } = storeMenu(nodes, cursor, durableTip);
          need(
            m.getSessionId() === S && m.getLeafId() === node(cursor).event,
            "decision-owner-cursor",
          );
          const nextAlias = "n" + nodes.length;
          const operand =
            retained &&
            (pass === 1
              ? fullOperand(retained, cursor, from, legal, nextAlias)
              : replayOperand(retained, cursor, legal));
          if (retained && !operand) return end("incomplete", "replay-precondition");
          const frozen = api.driver.storageDecisionInput(
            seed,
            step,
            from,
            legal,
            prefix,
            budget - step,
            witnesses,
            supports,
          );
          const withheld = replay ? undefined : newest;
          const inputRef = log("decision-input", {
            input: frozen,
            withheld: withheld ?? null,
            replay: !!replay,
          });
          const choice = api.driver.selectStorageChoice(frozen, legal, operand, withheld),
            move = choice.chosen;
          newest = undefined;
          if (
            retained &&
            (move.op === "append"
              ? !retained.makes || nodes.some((n) => n.alias === retained.makes)
              : retained.makes !== undefined)
          )
            return end("incomplete", "replay-dependency");
          const makes =
            move.op === "append" ? (pass === 2 ? retained?.makes : nextAlias) : undefined;
          const action = {
            actor: choice.actor,
            cursor,
            from,
            chosen: move,
            ...(makes ? { makes } : {}),
          };
          if (pass === 1 && (!retained || !sameActions([action], [retained], true)))
            return end("incomplete", "full-replay-context");
          const trace = beginDecision(log, p.attempt, step, action, node(move.alias), {
            ...choice,
            ...action,
            inputRef,
          });
          pending = trace;
          const receipt = trace.ref;
          prefix.push(action);
          function retainPerformed(outcome: Effect) {
            const effect = trace.outcomeRef();
            if (effect && (outcome.kind === "observed" || outcome.kind === "cursor-only")) {
              performed++;
            }
            if (outcome.kind !== "observed" || !effect) return;
            const ranked = choice.live.ranks.find((x) => x.id === choice.live.chosen);
            need(
              ranked && trace.closed() && choice.live.chosen === api.driver.storageOperand(move),
              "unbound-live-choice",
            );
            witnesses.push({
              state: from,
              id: ranked.id,
              group: api.driver.storageGroup(move),
              receipt: effect,
              transition: outcome.edge,
              inspected: ranked.outstanding,
            });
            if (
              !replay &&
              pass === 0 &&
              choice.minus &&
              choice.baseline &&
              choice.baseline.chosen !== ranked.id &&
              ranked.outstanding.includes(choice.minus)
            ) {
              const at = log("planner-influence", {
                inputRef,
                choice: receipt,
                effect,
                support: choice.minus,
                live: ranked.id,
                without: choice.baseline.chosen,
                edge: outcome.edge,
              });
              influenceReceipt ??= at;
            }
          }
          check();
          if (move.op === "append") {
            const before = observeRef("before-append", trace);
            need(same(before.v.state, view.state), "unowned-write-before-append");
            const cut = await append(makes!, cursor, trace);
            view = cut.v;
            const refs = [receipt, before.ref, cut.intent, cut.ack, cut.ref];
            const fact = cut.v.state.facts.find((x) => x.alias === makes);
            need(fact, "missing-append-fact");
            const outcome = finishEffect(
              coverage,
              routes,
              trace,
              refs,
              appendEffect(trace, refs, fact),
            );
            need(outcome.kind === "observed", "append-effect-unbound");
            retainPerformed(outcome);
            const left = before.v.mirror,
              right = cut.v.mirror;
            need(
              left &&
                right &&
                before.v.connection !== cut.v.connection &&
                left.session === right.session &&
                left.file === right.file &&
                left.alias === right.alias &&
                left.key === right.key &&
                left.event === right.event &&
                left.seq === right.seq &&
                left.digest === right.digest &&
                same(left.activeAncestors, right.activeAncestors) &&
                left.matchedKey === right.matchedKey &&
                left.mirrorDigest === right.mirrorDigest &&
                right.projection.high > left.projection.high &&
                right.event !== fact.event,
              "unbound-mirror-survival",
            );
            const survival = log("mirror-survival", {
              attempt: p.attempt,
              choice: receipt,
              before: before.ref,
              after: cut.ref,
              intent: cut.intent,
              ack: cut.ack,
              effect: trace.outcomeRef(),
              left,
              right,
              appended: fact.event,
              meaning: "source-correlated; not necessity",
            });
            for (const [m, snapshot] of [
              [left, before.ref],
              [right, cut.ref],
            ] as const) {
              if (supports.some((x) => x.fact === m.alias && x.members.includes(m.route))) continue;
              const ref = log("known-support", {
                fact: m.alias,
                members: [m.route],
                survival,
                snapshot,
              });
              supports.push({ fact: m.alias, members: [m.route], receipt: ref });
              if (
                snapshot === cut.ref &&
                left.route === "current-identities" &&
                right.route === "loaded-events"
              )
                newest = ref;
            }
          } else if (move.op === "navigate") {
            const n = node(move.alias);
            const before = observeRef("before-navigation", trace);
            need(same(before.v.state, view.state), "unowned-write-before-navigation");
            const oldTip = before.v.state.path.at(-1);
            check();
            try {
              await m.branchAsync(n.event);
            } catch {
              log("navigation-indeterminate", { receipt, alias: n.alias });
              throw new Gap("navigation-not-joined");
            }
            const actualCursor = m.getLeafId();
            const ack = trace.record("navigation-ack", {
              alias: n.alias,
              requested: n.event,
              actualCursor,
              oldTip,
            });
            check();
            const cut = observeRef("navigation-witness", trace);
            const refs = [receipt, before.ref, ack, cut.ref];
            const outcome = finishEffect(
              coverage,
              routes,
              trace,
              refs,
              navigationEffect(trace, refs),
            );
            need(outcome.kind !== "unconfirmed", "navigation-effect-unbound");
            retainPerformed(outcome);
            view = cut.v;
            cursor = n.alias;
          } else {
            const n = node(move.alias),
              before = observeRef("before-pair", trace);
            need(same(before.v.state, view.state), "unowned-write-before-pair");
            function call(reader: Reader) {
              check();
              try {
                return reader({ ...p, control: { key: n.key } }, "control");
              } catch {
                return null;
              }
            }
            const rawOld = call(readers[oldPin]),
              rawNew = call(readers[newPin]);
            const calls = trace.record("reader-calls", {
              key: n.key,
              event: n.event,
              oldRequest: rawOld?.request ?? null,
              fixedRequest: rawNew?.request ?? null,
            });
            const after = observeRef("after-pair", trace);
            need(same(before.v.state, after.v.state), "cut-changed-during-pair");
            view = after.v;
            const fact = view.state.facts.find((x) => x.alias === n.alias);
            need(fact && fact.key === n.key && fact.event === n.event, "missing-focus-witness");
            const expected = view.state.path.map((event) => {
              const y = view.state.facts.find((y) => y.event === event)!;
              return { event, parent: y.parent === null ? null : node(y.parent).event, seq: y.seq };
            });
            const present = view.state.path.includes(fact.event),
              prior = last.get(n.alias);
            const mark: Mark = {
              session: view.state.session,
              file: view.state.file,
              key: fact.key,
              event: fact.event,
              seq: fact.seq,
              digest: fact.digest,
              active: present,
              ref: after.ref,
              path: labels(view),
            };
            let edge = transition(prior, mark);
            const cutKey = JSON.stringify([n.alias, view.state.high, mark.path]);
            if (lastCut === cutKey && prior?.active === present) edge = "read-unchanged";
            lastCut = cutKey;
            last.set(n.alias, mark);
            const storeRef = trace.record("store-transition", {
              receipt,
              alias: n.alias,
              edge,
              prior,
              current: mark,
              before: before.ref,
              after: after.ref,
            });
            function project(v: ReturnType<Reader> | null): Arm {
              if (!v?.request || requests.has(v.request))
                return { kind: "unbound", reason: "missing-or-reused-request" };
              requests.add(v.request);
              if (v.kind !== "read")
                return {
                  kind: "refusal",
                  request: v.request,
                  reason: ["history-incomplete", "leaf-or-parent-mismatch"].includes(v.reason)
                    ? v.reason
                    : "other-refusal",
                };
              if (
                !v.connection ||
                sampled.has(v.connection) ||
                v.attempt !== p.attempt ||
                v.session !== S ||
                v.sessionKey !== p.key ||
                v.mainFile !== mark.file
              )
                return { kind: "unbound", request: v.request, reason: "reader-handle" };
              sampled.add(v.connection);
              const x = keyedObservation(v.control, mark);
              if (!x) return { kind: "unbound", request: v.request, reason: "reader-row" };
              const path = v.lineage.map((y) => ({ event: y.event, parent: y.parent, seq: y.seq }));
              const aliases = path.map((y) => [
                nodes.find((z) => z.event === y.event)?.alias ?? "foreign",
                y.parent === null
                  ? null
                  : (nodes.find((z) => z.event === y.parent)?.alias ?? "foreign"),
              ]);
              return {
                kind: "value",
                request: v.request,
                connection: v.connection,
                onBranch: x.onBranch,
                session: v.session,
                file: v.mainFile,
                key: mark.key,
                event: x.event,
                seq: x.seq,
                digest: x.digest,
                leaf: v.leaf,
                high: v.lastSequence,
                path,
                labels: aliases,
                difference:
                  x.difference ??
                  (x.onBranch !== present
                    ? "membership"
                    : !same(path, expected) || v.leaf !== expected.at(-1)?.event
                      ? "lineage"
                      : v.lastSequence !== view.state.high
                        ? "high-water"
                        : null),
              };
            }
            const pair: Pair = { [oldPin]: project(rawOld), [newPin]: project(rawNew) };
            const ref: BoundRow = {
              session: mark.session,
              file: mark.file,
              key: mark.key,
              event: mark.event,
              seq: mark.seq,
              digest: mark.digest,
              leaf: expected.at(-1)!.event,
              high: view.state.high,
              path: expected,
            };
            const rr = trace.record("paired-read", {
              calls,
              receipt,
              attempt: p.attempt,
              alias: n.alias,
              mark,
              reference: ref,
              storeRef,
              before: before.ref,
              after: after.ref,
              pair,
            });
            const refs = [receipt, before.ref, calls, after.ref, storeRef, rr];
            const supported =
              view.state.dirty === 1
                ? "history-incomplete"
                : view.state.redirectedLeaf
                  ? "leaf-or-parent-mismatch"
                  : null;
            // Finalize before *every* terminal read branch, including wrong value and reader gaps.
            const outcome = finishEffect(
              coverage,
              routes,
              trace,
              refs,
              readEffect(
                trace,
                refs,
                edge,
                pair,
                supported,
                rawOld?.request,
                rawNew?.request,
                mark,
                prior,
                snapshots,
              ),
            );
            if (outcome.kind === "unconfirmed" && outcome.reason !== "unbound-reader-observation")
              return end("incomplete", "read-effect-unbound");
            retainPerformed(outcome);
            const completed = trace.outcomeRef();
            need(completed, "missing-read-outcome");
            const proofRefs = [...refs, completed];
            const signature = cutSignature(ref, present, pair, nodes);
            function note(kind: Difference["kind"]) {
              const hit = { kind, signature, prefix: [...prefix], proof: proofRefs };
              log("discrepancy", hit);
              if (!first) log("first-discrepancy", hit);
              return first ?? hit;
            }
            if (
              [pair[oldPin], pair[newPin]].some((x) => x.kind === "value" && x.difference !== null)
            ) {
              first = note("wrong-value");
              proof.push(...proofRefs);
              return end("counterexample", signature);
            }
            if (
              outcome.kind === "unconfirmed" ||
              pair[oldPin].kind === "unbound" ||
              pair[newPin].kind === "unbound"
            )
              return end("incomplete", "unbound-reader-observation");
            if (pair[oldPin].kind !== pair[newPin].kind) first = note("availability");
            if (
              pair[newPin].kind !== "value" ||
              (pair[oldPin].kind === "refusal" && pair[oldPin].reason !== supported)
            )
              return end("incomplete", "unexpected-reader-availability");
            if (candidateCut(edge, pair, supported, ref)) {
              need(
                prior?.active && !mark.active && first && signature !== null,
                "missing-discrepancy-witness",
              );
              const sig = JSON.stringify([edge, prior.path, signature]);
              proof.push(prior.ref, ...proofRefs);
              log("directional-candidate", {
                receipt,
                signature: sig,
                prior,
                mark,
                proof,
                first: first.signature,
              });
              return end("candidate", sig);
            }
            continue;
          }
        }
        return end("incomplete", replay ? "prefix-exhausted" : "budget-exhausted");
      } catch (e) {
        const reason = e instanceof Gap ? e.message : "owner-or-evidence-unavailable";
        if (pending && !pending.closed())
          finishEffect(coverage, routes, pending, pending.refs(), { kind: "unconfirmed", reason });
        return end("incomplete", reason);
      } finally {
        callbackDone = true;
      }
    });
    joined = true;
    check();
  } catch (e) {
    const reason = e instanceof Gap ? e.message : "fixture-or-owner-unavailable";
    log("stopped", { reason, prefixLength: prefix.length });
    return end("incomplete", reason);
  } finally {
    if (root) {
      try {
        lstatSync(root);
      } catch (e) {
        rootAbsent = (e as NodeJS.ErrnoException).code === "ENOENT";
      }
    }
    timely = performance.now() <= cleanupEnd;
    log("fixture-cleanup", { entered, callbackDone, joined, rootAbsent, timely });
    need(entered && callbackDone && joined && rootAbsent && timely, "cleanup-unconfirmed");
  }
  if (
    result.status === "incomplete" &&
    result.signature === "prefix-exhausted" &&
    completeReplayMiss(replay, result.prefix, performed, pass === 1, result.first, {
      entered,
      callbackDone,
      joined,
      rootAbsent,
      timely,
    })
  ) {
    return { ...result, status: "not-reproduced", signature: null };
  }
  return result;
}

// Try longest contiguous deletions first, then singletons. Never replace a lost operand.
function reduction(prefix: Move[]) {
  for (let size = prefix.length - 1; size >= 1; size--)
    for (let i = 0; i + size < prefix.length; i++) {
      const candidate = prefix.filter((_, k) => k < i || k >= i + size);
      if (!candidate.length || candidate.at(-1) !== prefix.at(-1)) continue;
      const alive = new Set(["anchor"]);
      let cursor = "anchor",
        ok = true;
      for (const m of candidate) {
        if (m.actor !== "store" || m.cursor !== cursor || !alive.has(m.chosen.alias)) {
          ok = false;
          break;
        }
        if (m.makes) {
          if (alive.has(m.makes)) {
            ok = false;
            break;
          }
          alive.add(m.makes);
          cursor = m.makes;
        }
        if (m.chosen.op === "navigate") cursor = m.chosen.alias;
      }
      if (ok) return candidate;
    }
  return undefined;
}

type Verdict = "incomplete" | "counterexample" | "rediscovered" | "not-reproduced";

// Called only after a confirmed full replay and a joined optional reduction.
// Legality and the discrepancy signature are supplied by the fixture.
function settleDeletion(
  status: Verdict,
  original: Result,
  full: Result,
  actions: Move[],
  reduced: Result,
) {
  const consumed = reduced.prefix.length;
  const bound =
    strictDeletion(full.prefix, actions) &&
    reduced.session !== original.session &&
    reduced.session !== full.session &&
    consumed <= actions.length &&
    sameActions(reduced.prefix, actions.slice(0, consumed));
  let outcome:
    | "ineligible"
    | "not-reproduced"
    | "reproduced"
    | "new-contradiction"
    | "unconfirmed" = "unconfirmed";
  if (bound && reduced.status === "incomplete") {
    if (
      consumed < actions.length &&
      reduced.signature !== null &&
      ["replay-precondition", "replay-dependency"].includes(reduced.signature)
    )
      outcome = "ineligible";
  } else if (
    bound &&
    consumed === actions.length &&
    reduced.status === "not-reproduced" &&
    reduced.first === null &&
    reduced.signature === null &&
    !reduced.proof.length
  ) {
    outcome = "not-reproduced";
  } else if (
    bound &&
    consumed === actions.length &&
    (reduced.status === "candidate" || reduced.status === "counterexample") &&
    reduced.first &&
    reduced.first.signature !== null &&
    reduced.signature !== null &&
    reduced.proof.length >= 3 &&
    reduced.first.proof.length >= 3 &&
    [...reduced.proof, ...reduced.first.proof].every(
      (ref) =>
        ![
          ...original.proof,
          ...(original.first?.proof ?? []),
          ...full.proof,
          ...(full.first?.proof ?? []),
        ].includes(ref),
    )
  ) {
    if (reproduced(original, reduced, actions, false)) outcome = "reproduced";
    else outcome = reduced.status === "counterexample" ? "new-contradiction" : "not-reproduced";
  }
  return {
    outcome,
    best: outcome === "reproduced" ? reduced.prefix : full.prefix,
    status:
      outcome === "unconfirmed"
        ? ("incomplete" as const)
        : outcome === "new-contradiction"
          ? ("counterexample" as const)
          : status,
  };
}

it("explores witnessed branch membership and replays retained choices on fresh stores", async () => {
  const start = performance.now(),
    workEnd = start + 90_000,
    cleanupEnd = workEnd + 15_000;
  const check = () => need(performance.now() < workEnd, "work-deadline");
  const tmp = realpathSync(process.env.RUNNER_TEMP ?? "/no-admitted-runner-temp");
  const out = join(tmp, "chaos-storage-exploration");
  need(
    process.env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
      process.env.GITHUB_REF === "refs/heads/validation/chaos-claw-lineage-e2511ca3" &&
      process.env.GITHUB_REPOSITORY === "openclaw/openclaw" &&
      process.env.GITHUB_ACTIONS === "true" &&
      process.env.RUNNER_ENVIRONMENT === "github-hosted" &&
      !!process.env.GITHUB_SHA?.match(/^[0-9a-f]{40}$/) &&
      /^\d+$/.test(process.env.GITHUB_RUN_ID ?? ""),
    "missing-hosted-job-binding",
  );
  mkdirSync(out, { mode: 0o700 });
  const name = join(out, "decisions.jsonl"),
    fd = openSync(name, "wx", 0o600);
  let bytes = 0,
    seq = 0,
    chain = "root",
    status: Verdict = "incomplete";
  let fullWitness: { receipt: string; prefix: Move[] } | undefined;
  let discoveryReceipt: string | null = null,
    influenceReceipt: string | null = null,
    replayReceipt: string | null = null;
  let deletion: ReturnType<typeof settleDeletion>["outcome"] | "not-attempted" = "not-attempted";
  let deletionReceipt: string | null = null;
  const outcomes = () => ({
    discoveryReceipt,
    influenceReceipt,
    replayReceipt,
    fullReplayConfirmed: !!fullWitness,
    deletion,
    deletionReceipt,
  });
  const put: Put = (kind, value) => {
    const data = Buffer.from(JSON.stringify({ seq: ++seq, prev: chain, kind, value }) + "\n");
    need(
      seq <= 900 && data.length <= 48 * 1024 && bytes + data.length <= 2 * 1024 * 1024,
      "trace-cap",
    );
    need(writeSync(fd, data) === data.length, "trace-write");
    fsyncSync(fd);
    bytes += data.length;
    chain = sha(data);
    return chain;
  };
  try {
    put("profile", {
      seed,
      source: pins[1][0],
      readers: pins.map(([revision, , digest]) => ({ revision, digest })),
      harness: process.env.GITHUB_SHA,
      run: process.env.GITHUB_RUN_ID,
      dispatchRef: process.env.GITHUB_REF,
      profile: "keyed-hot-store-lineage-v1",
      transitions: declaredTransitions,
      decisions: 24,
      nodes: 6,
      replays: 2,
      workMs: 90000,
      cleanupMs: 15000,
      workers: 1,
      fileParallelism: false,
      receiptClock: "performance.now",
      start,
      workEnd,
      cleanupEnd,
    });
    const include = process.env.OPENCLAW_VITEST_INCLUDE_FILE;
    need(
      include && same(JSON.parse(readFileSync(include, "utf8")), [file]),
      "missing-exact-selection",
    );
    const dir = fileURLToPath(new URL(".", import.meta.url));
    const sources = pins.map(([, base, digest]) => {
      const path = join(dir, base);
      need(
        realpathSync(path) === path &&
          lstatSync(path).isFile() &&
          sha(readFileSync(path)) === digest,
        "reader-source-drift",
      );
      return path;
    });
    const old = await import(/* @vite-ignore */ sources[0]!);
    const current = await import("./storage-fresh-reader.ts");
    need(typeof old.captureStorage === "function", "historical-reader-not-attached");
    const readers: Record<Revision, Reader> = {
      [oldPin]: old.captureStorage,
      [newPin]: current.captureStorage,
    };
    const api = await owners();
    const run = (pass: number, items?: Move[]) =>
      runFixture(api, readers, pass, put, check, cleanupEnd, items);
    const original = await run(0);
    discoveryReceipt = put("discovery", original);
    influenceReceipt = original.influenceReceipt ?? null;
    status = original.status === "counterexample" ? "counterexample" : "incomplete";
    // Replay durable decisions, not a reader's answer or another selection.
    const saved: Move[] = [];
    let previous = "root";
    for (const line of readFileSync(name, "utf8").trimEnd().split("\n")) {
      const row = JSON.parse(line);
      need(row.prev === previous, "discovery-receipt-loss");
      previous = sha(line + "\n");
      if (row.kind === "choice" && row.value.pass === 0) {
        const { actor, from, cursor, chosen, makes } = row.value.value;
        saved.push({ actor, cursor, from, chosen, ...(makes ? { makes } : {}) });
      }
    }
    need(
      previous === chain &&
        sameActions(saved, original.prefix) &&
        saved.every((x, i) => same(x, original.prefix[i])),
      "discovery-prefix-mismatch",
    );
    let best: Move[] | undefined,
      fullConfirmed = false;
    function verify(x: Result, actions: Move[]) {
      return reproduced(original, x, actions);
    }
    if (
      original.status !== "incomplete" &&
      original.first &&
      original.first.signature !== null &&
      original.signature !== null &&
      original.proof.length &&
      performance.now() < workEnd
    ) {
      const full = await run(1, saved);
      fullConfirmed =
        verify(full, saved) &&
        full.first !== null &&
        sameActions(original.first.prefix, full.first.prefix, true);
      const fullReceipt = put("prefix-replay", { ...full, sameFirstAndFinal: fullConfirmed });
      replayReceipt = fullReceipt;
      if (fullConfirmed) {
        fullWitness = { receipt: fullReceipt, prefix: full.prefix };
        best = full.prefix;
      }
      if (original.status === "counterexample" || full.status === "counterexample")
        status = "counterexample";
      else if (original.status === "candidate" && fullConfirmed) status = "rediscovered";
      else if (full.status === "not-reproduced") status = "not-reproduced";
      const shorter = best && reduction(best);
      if (shorter && performance.now() < workEnd) {
        deletion = "unconfirmed";
        const reduced = await run(2, shorter);
        const next = settleDeletion(status, original, full, shorter, reduced);
        deletionReceipt = put("deletion-replay", {
          ...reduced,
          actions: shorter,
          outcome: next.outcome,
          fullReceipt,
        });
        deletion = next.outcome;
        best = next.best;
        status = next.status;
      }
    }
    put("best-supported", {
      status,
      original: original.prefix,
      first: original.first,
      fullConfirmed,
      independentlyReproduced: best ?? null,
      label: best ? "best-found" : "unminimized",
      witnessedTransitions: original.coverage,
      demonstratedRoutes: original.demonstratedRoutes,
      // Unobserved is not a claim of feasibility, impossibility, or a reachable frontier.
      declaredButUnobserved: remainingFrontier(original.coverage),
    });
    check();
    put("terminal", {
      status,
      ...outcomes(),
    });
  } catch (e) {
    // A teardown or evidence failure does not erase the earlier decision records.
    status = "incomplete";
    put("terminal", {
      status,
      reason: e instanceof Gap ? e.message : "setup-or-retention-unavailable",
      ...outcomes(),
      fullWitness,
    });
  } finally {
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  // Verify the exact artifact, not just a successful write return.
  const lines = readFileSync(name, "utf8").split("\n");
  need(lines.pop() === "" && lines.length === seq, "trace-truncated");
  let prev = "root";
  for (const [i, line] of lines.entries()) {
    const row = JSON.parse(line);
    need(row.seq === i + 1 && row.prev === prev, "trace-chain");
    prev = sha(line + "\n");
  }
  const sealed = prev === chain && performance.now() <= cleanupEnd;
  assert.ok(
    sealed && status === "rediscovered",
    "store exploration: " + status + "; see decisions.jsonl",
  );
}, 105_000);

it("does not qualify reversed arms, a missing value, a wrong value or agreement", () => {
  // Decision-boundary control only; not a stored row or an independent reproduction.
  const ref: BoundRow = {
    session: "S",
    file: "file",
    key: "K",
    event: "E",
    seq: 2,
    digest: sha("control"),
    high: 4,
    leaf: "tip",
    path: [
      { event: "anchor", parent: null, seq: 1 },
      { event: "tip", parent: "anchor", seq: 4 },
    ],
  };
  const value: Arm = {
    ...ref,
    kind: "value",
    request: "check",
    connection: "check",
    onBranch: false,
    labels: [
      ["anchor", null],
      ["n2", "anchor"],
    ],
    difference: null,
  };
  const refusal: Arm = { kind: "refusal", request: "check", reason: "history-incomplete" };
  const check = (a: Arm, b: Arm, edge = "active-to-off") =>
    candidateCut(edge, { [oldPin]: a, [newPin]: b }, "history-incomplete", ref);
  assert.equal(check(refusal, value), true);
  assert.equal(check(value, refusal), false);
  assert.equal(check(value, value), false);
  assert.equal(check(refusal, { kind: "unbound", reason: "missing" }), false);
  assert.equal(check(refusal, { ...value, difference: "lineage" }), false);
  assert.equal(check(refusal, { ...value, event: "different" }), false);
  assert.equal(check(refusal, { ...value, high: 2 }), false);
  assert.equal(check(refusal, { ...value, path: [] }), false);
  assert.equal(check(refusal, value, "read-inactive"), false);

  // Control: reject a plausible sibling path, including when the last committed row is a redirect.
  const nodes: N[] = [
    { alias: "anchor", event: "anchor", key: "K0", parent: null },
    { alias: "n1", event: ref.event, key: ref.key, parent: "anchor" },
    { alias: "n2", event: ref.leaf, key: "K2", parent: "anchor" },
  ];
  const messages = nodes.map(({ event }) => ({ type: "message", id: event }));
  const redirected = [
    ...messages,
    { type: "leaf", id: "control", parentId: ref.leaf, targetId: ref.event },
  ];
  assert.deepEqual(checkedDurablePath(nodes, messages, ["anchor", ref.leaf]), ["anchor", ref.leaf]);
  assert.deepEqual(checkedDurablePath(nodes, redirected, ["anchor", ref.event]), [
    "anchor",
    ref.event,
  ]);
  assert.throws(
    () => checkedDurablePath(nodes, redirected, ["anchor", ref.leaf]),
    /reference-path/u,
  );

  // Control: wrong content on an identified row is a value, not a missing read.
  const row = { event: ref.event, seq: ref.seq, onBranch: false, textDigest: sha("different") };
  const keyed = {
    key: ref.key,
    inputKey: ref.key + ":user",
    inputObservation: "single",
    inputs: [row],
  };
  const changed = keyedObservation(keyed, ref);
  assert.ok(changed && changed.difference === "digest" && changed.digest === row.textDigest);
  assert.equal(
    keyedObservation({ ...keyed, inputs: [{ ...row, textDigest: ref.digest }] }, ref)?.difference,
    null,
  );
  assert.equal(keyedObservation({ ...keyed, inputs: [] }, ref), undefined);
  assert.equal(keyedObservation({ ...keyed, inputs: [row, row] }, ref), undefined);
  assert.equal(keyedObservation({ ...keyed, inputKey: "other:user" }, ref), undefined);
  assert.equal(
    keyedObservation({ ...keyed, inputs: [{ ...row, seq: row.seq + 1 }] }, ref),
    undefined,
  );
  assert.equal(
    keyedObservation({ ...keyed, inputs: [{ ...row, textDigest: null }] }, ref),
    undefined,
  );
  const wrongDigest = { ...value, digest: changed.digest, difference: changed.difference };
  assert.equal(check(refusal, wrongDigest), false);

  // Control: compare actual values and ordered logical paths, not a common "lineage" label.
  const pair = (fixed: Arm): Pair => ({ [oldPin]: refusal, [newPin]: fixed });
  const sig = (fixed: Arm) => cutSignature(ref, false, pair(fixed), nodes);
  const wrongLeaf: Arm = { ...value, difference: "lineage", leaf: ref.event };
  const wrongSeq: Arm = {
    ...value,
    difference: "lineage",
    path: [{ ...ref.path[0]!, seq: 2 }, ref.path[1]!],
  };
  // Both fixed-arm observations are tagged lineage; each comparison varies just one returned field.
  const otherLeaf = { ...wrongLeaf, leaf: "anchor" };
  const otherSeq = { ...wrongSeq, path: [{ ...wrongSeq.path[0]!, seq: 3 }, wrongSeq.path[1]!] };
  assert.ok(sig(wrongLeaf) && sig(otherLeaf) && sig(wrongSeq) && sig(otherSeq));
  assert.notEqual(sig(wrongLeaf), sig(otherLeaf));
  assert.notEqual(sig(wrongSeq), sig(otherSeq));
  const wrongParent: Arm = {
    ...value,
    difference: "lineage",
    path: [ref.path[0]!, { ...ref.path[1]!, parent: ref.event }],
  };
  const reversed: Arm = { ...value, difference: "lineage", path: [...ref.path].reverse() };
  const signatures = [
    value,
    wrongLeaf,
    wrongSeq,
    wrongParent,
    reversed,
    wrongDigest,
    { ...wrongDigest, digest: sha("another value") },
  ].map(sig);
  assert.ok(signatures.every((x) => x !== null));
  assert.equal(new Set(signatures).size, signatures.length);
  assert.equal(sig({ ...wrongLeaf, leaf: "outside-owned-store" }), null);
  assert.equal(sig({ kind: "unbound", request: "other", reason: "reader-row" }), null);
  const fresh = (id: string) => "rebound-" + id;
  const rebind = (x: BoundRow) => ({
    ...x,
    session: "fresh-S",
    file: "fresh-file",
    key: "fresh-K",
    event: fresh(x.event),
    leaf: fresh(x.leaf),
    path: x.path.map((y) => ({
      ...y,
      event: fresh(y.event),
      parent: y.parent === null ? null : fresh(y.parent),
    })),
  });
  assert.equal(
    cutSignature(
      rebind(ref),
      false,
      pair({ ...wrongLeaf, ...rebind(wrongLeaf) }),
      nodes.map((n) => ({ ...n, event: fresh(n.event), key: fresh(n.key) })),
    ),
    sig(wrongLeaf),
  );

  // Receipt-bound controls only, not physical store or replay evidence.
  const journal: { kind: string; body: unknown; ref: string }[] = [];
  const log: Put = (kind, body) => {
    const ref = sha(JSON.stringify([journal.length, kind, body]));
    journal.push({ kind, body, ref });
    return ref;
  };
  const target = nodes[1]!,
    coverage: Coverage = {},
    routes: RouteReceipts = {};
  const choose = (step: number, chosen: StorageOffer) => {
    const action: Move = { actor: "store", from: "tip", cursor: "n2", chosen };
    return beginDecision(log, "one-attempt", step, action, target, { ...action, step });
  };
  assert.deepEqual(remainingFrontier(coverage), declaredTransitions);

  // Cursor-only, including a target already equal to the persisted tip, is a demonstrated
  // cursor route but never a durable navigation edge. Unconfirmed repeats don't replace it.
  const nav: StorageOffer = { op: "navigate", alias: target.alias, shape: "other-branch" };
  const navigate = (
    step: number,
    oldTip: string,
    cursor: string | null,
    after: string | undefined,
  ) => {
    const t = choose(step, nav);
    const pre = t.record("before-navigation", { durableTip: oldTip });
    const ack = t.record("navigation-ack", { requested: target.event, actualCursor: cursor });
    const post = t.record("navigation-witness", { durableTip: after });
    const refs = [t.ref, pre, ack, post];
    return finishEffect(coverage, routes, t, refs, navigationEffect(t, refs));
  };
  assert.equal(navigate(0, ref.leaf, target.event, ref.leaf).kind, "cursor-only");
  assert.equal(navigate(1, target.event, target.event, target.event).kind, "cursor-only");
  assert.ok(routes["navigate:other-branch:cursor-only"]);
  assert.deepEqual(remainingFrontier(coverage), declaredTransitions);
  assert.equal(navigate(2, ref.leaf, target.event, target.event).kind, "observed");
  const firstNav = coverage["navigate-other-branch"];
  assert.ok(firstNav);
  assert.equal(navigate(3, ref.leaf, null, target.event).kind, "unconfirmed");
  assert.equal(navigate(4, ref.leaf, target.event, undefined).kind, "unconfirmed");
  assert.equal(coverage["navigate-other-branch"], firstNav);

  // Capacity is a property of append only. A displaced cursor can read, append away
  // while below capacity, or navigate to an eligible target including the current durable tip.
  const six = [
    ...nodes,
    ...[3, 4, 5].map((n) => ({ alias: "n" + n, key: "K" + n, event: "E" + n, parent: "anchor" })),
  ];
  const five = storeMenu(six.slice(0, 5), target.alias, ref.leaf),
    full = storeMenu(six, target.alias, ref.leaf);
  assert.equal(five.from, "away");
  assert.ok(
    five.offers.some((o) => o.op === "append" && o.alias === target.alias && o.shape === "away"),
  );
  assert.ok(!full.offers.some((o) => o.op === "append"));
  assert.deepEqual(
    full.offers.filter((o) => o.op === "read").map((o) => o.alias),
    six.map((n) => n.alias),
  );
  assert.deepEqual(
    full.offers.filter((o) => o.op === "navigate").map((o) => o.alias),
    ["anchor", "n2", "n3", "n4", "n5"],
  );
  assert.deepEqual(
    full.offers.filter((o) => o.alias !== "n5"),
    five.offers.filter((o) => o.op !== "append"),
  );

  // A retained pair, its independent bracket and the performed calls have to be THIS read.
  const oldRequest = "old-request",
    fixedRequest = "fixed-request";
  const measured: Pair = {
    [oldPin]: { ...refusal, request: oldRequest },
    [newPin]: { ...value, request: fixedRequest },
  };
  const prior: Mark = {
    session: ref.session,
    file: ref.file,
    key: ref.key,
    event: ref.event,
    seq: ref.seq,
    digest: ref.digest,
    active: true,
    path: ["anchor", "n1"],
    ref: sha("earlier-mark"),
  };
  const child = {
    alias: "n3",
    parent: target.alias,
    event: "E3",
    key: "K3",
    seq: 5,
    digest: sha("appended"),
  };
  const create: Move = {
    actor: "store",
    cursor: target.alias,
    from: "away",
    makes: child.alias,
    chosen: { op: "append", alias: target.alias, shape: "away" },
  };
  const appendTrace = beginDecision(log, "one-attempt", 16, create, target, {
    ...create,
    step: 16,
  });
  const appendBefore = appendTrace.record("before-append", { durableTip: ref.leaf });
  const intent = appendTrace.record("append-intent", child);
  const ack = appendTrace.record("append-ack", { ...child, intent });
  const witnessed = appendTrace.record("append-witness", {
    state: { facts: [child] },
    durableTip: child.event,
  });
  const appendRefs = [appendTrace.ref, appendBefore, intent, ack, witnessed];
  assert.equal(appendEffect(appendTrace, appendRefs.slice(1), child).kind, "unconfirmed");
  assert.equal(appendEffect(appendTrace, appendRefs, { ...child }).kind, "unconfirmed");
  assert.equal(
    finishEffect(
      coverage,
      routes,
      appendTrace,
      appendRefs,
      appendEffect(appendTrace, appendRefs, child),
    ).kind,
    "observed",
  );

  const read = (step: number, arms = measured, retainPrior = true) => {
    const t = choose(step, { op: "read", alias: target.alias, shape: "keyed" });
    const state = { ...ref, path: ["anchor", ref.leaf], facts: [ref] };
    const pre = t.record("before-pair", { state });
    const calls = t.record("reader-calls", {
      oldRequest,
      fixedRequest,
      key: target.key,
      event: target.event,
    });
    const post = t.record("after-pair", { state });
    const mark: Mark = { ...prior, active: false, path: ["anchor", "n2"], ref: post };
    const store = t.record("store-transition", {
      prior,
      current: mark,
      edge: "active-to-off",
      before: pre,
      after: post,
    });
    const rr = t.record("paired-read", {
      calls,
      before: pre,
      after: post,
      storeRef: store,
      pair: arms,
    });
    const snapshots = new Map<string, MarkState>([
      [pre, state],
      [post, state],
      [prior.ref, { ...ref, path: ["anchor", target.event], facts: [ref] }],
    ]);
    if (!retainPrior) snapshots.delete(prior.ref);
    const refs = [t.ref, pre, calls, post, store, rr];
    const effect = readEffect(
      t,
      refs,
      "active-to-off",
      arms,
      "history-incomplete",
      oldRequest,
      fixedRequest,
      mark,
      prior,
      snapshots,
    );
    return { t, refs, effect, mark, snapshots, arms };
  };
  const earlier = read(5);
  assert.equal(
    finishEffect(coverage, routes, earlier.t, earlier.refs, earlier.effect).kind,
    "observed",
  );
  const firstRead = coverage["active-to-off"];
  assert.ok(firstRead);
  // Same attempt, op, operand, and stage kinds; only the originating choice differs.
  for (const i of [0, 1, 2, 3, 4, 5]) {
    const next = read(6 + i);
    const mixed = next.refs.map((ref, j) => (j === i ? earlier.refs[j]! : ref));
    const before = journal.length;
    assert.equal(finishEffect(coverage, routes, next.t, mixed, next.effect).kind, "unconfirmed");
    assert.equal(journal[before]?.kind, "decision");
    assert.deepEqual((journal[before]?.body as { coverageAdded: Edge[] }).coverageAdded, []);
    assert.equal(coverage["active-to-off"], firstRead);
  }
  const incomplete = read(12, {
    ...measured,
    [newPin]: { kind: "unbound", request: fixedRequest, reason: "reader-row" },
  });
  assert.deepEqual(
    readEffect(
      incomplete.t,
      incomplete.refs,
      "active-to-off",
      incomplete.arms,
      "history-incomplete",
      oldRequest,
      "other-read",
      incomplete.mark,
      prior,
      incomplete.snapshots,
    ),
    { kind: "unconfirmed", reason: "unbound-effect-chain" },
  );
  assert.deepEqual(
    finishEffect(coverage, routes, incomplete.t, incomplete.refs, incomplete.effect),
    { kind: "unconfirmed", reason: "unbound-reader-observation" },
  );
  const noPrior = read(13, measured, false);
  assert.deepEqual(finishEffect(coverage, routes, noPrior.t, noPrior.refs, noPrior.effect), {
    kind: "unconfirmed",
    reason: "missing-focus-witness",
  });
  const interrupted = choose(14, { op: "read", alias: target.alias, shape: "keyed" });
  interrupted.record("before-pair", {});
  assert.equal(
    finishEffect(coverage, routes, interrupted, interrupted.refs(), {
      kind: "unconfirmed",
      reason: "read-interrupted",
    }).kind,
    "unconfirmed",
  );
  assert.ok(interrupted.closed());
  // Both early positive-evidence returns seal the decision: credit is about the store edge,
  // not clearance of the reported reader value. Missing evidence above sealed a non-credit.
  const wrong = read(15, { ...measured, [newPin]: { ...wrongDigest, request: fixedRequest } });
  assert.equal(candidateCut("active-to-off", wrong.arms, "history-incomplete", ref), false);
  assert.equal(finishEffect(coverage, routes, wrong.t, wrong.refs, wrong.effect).kind, "observed");
  assert.ok(
    wrong.t.outcomeRef() && candidateCut("active-to-off", measured, "history-incomplete", ref),
  );
  assert.ok(earlier.t.outcomeRef());
  assert.equal(coverage["active-to-off"], firstRead);
  assert.deepEqual(
    remainingFrontier(coverage),
    declaredTransitions.filter(
      (e) => e !== "append-away" && e !== "navigate-other-branch" && e !== "active-to-off",
    ),
  );
});

it("deletes a redundant read without demanding its old ranking or replacing its operand", async () => {
  const { selectStorageChoice, storageDecisionInput } = await import("./storage-driver.ts");
  const append: StorageOffer = { op: "append", alias: "anchor", shape: "tip" };
  const read: StorageOffer = { op: "read", alias: "n1", shape: "keyed" };
  const created: Move = {
    actor: "store",
    cursor: "anchor",
    from: "tip",
    chosen: append,
    makes: "n1",
  };
  // Same actor, cursor, operand and operation; full replay alone requires the live state,
  // shape and independently allocated alias to agree before appending.
  const away: Move = { ...created, from: "away", chosen: { ...append, shape: "away" } };
  assert.equal(fullOperand(away, "anchor", "tip", [append], "n1"), undefined);
  assert.equal(fullOperand(away, "anchor", "away", [append], "n1"), undefined);
  assert.equal(fullOperand(created, "anchor", "tip", [append], "n2"), undefined);
  assert.equal(fullOperand(created, "anchor", "tip", [append], "n1"), append);
  assert.equal(sameActions([created], [away], true), false);
  assert.equal(replayOperand(away, "anchor", [append]), append);
  const redundant: Move = { actor: "store", cursor: "n1", from: "tip", chosen: read };
  const last: Move = { ...redundant };
  const original = [created, redundant, last],
    shorter = reduction(original);
  assert.ok(shorter && sameActions(shorter, [created, last]));
  const legal: StorageOffer[] = [read, { op: "append", alias: "n1", shape: "tip" }];
  const operand = replayOperand(last, "n1", legal);
  assert.ok(operand);
  const before = selectStorageChoice(
    storageDecisionInput(seed, 2, "tip", legal, original.slice(0, 2), 22, [], []),
    legal,
    operand,
  );
  const after = selectStorageChoice(
    storageDecisionInput(seed, 1, "tip", legal, shorter.slice(0, 1), 23, [], []),
    legal,
    operand,
  );
  assert.deepEqual(after.chosen, before.chosen);
  assert.notDeepEqual(after.ranks, before.ranks);
  assert.equal(replayOperand(last, "anchor", legal), undefined);
  assert.equal(
    replayOperand(
      last,
      "n1",
      legal.filter((x) => x.op !== "read"),
    ),
    undefined,
  );
  // Legal deletion is only a proposal. Missing fresh physical proof cannot promote it.
  const absent: Result = {
    status: "incomplete",
    coverage: {},
    demonstratedRoutes: {},
    signature: "no-witness",
    prefix: shorter,
    proof: [],
    session: "control",
    first: null,
  };
  assert.equal(reproduced(absent, absent, shorter), false);

  // Decision control only: these references are not store evidence.
  const witness = (session: string, prefix: Move[], signature = "A"): Result => {
    const proof = ["before", "after", "pair"].map((label) => session + ":" + label);
    return {
      status: "candidate",
      coverage: {},
      demonstratedRoutes: {},
      session,
      prefix,
      signature,
      proof,
      first: { kind: "availability", signature, prefix, proof },
    };
  };
  const discovery = witness("discovery", original),
    full = witness("full", original);
  assert.ok(reproduced(discovery, full, original));
  assert.equal(
    reproduced({ ...discovery, signature: null }, { ...full, signature: null }, original),
    false,
  );
  const settle = (result: Result) =>
    settleDeletion("rediscovered", discovery, full, shorter, result);
  const miss: Result = {
    ...absent,
    session: "deletion",
    status: "not-reproduced",
    signature: null,
  };
  assert.deepEqual(settle(miss), {
    outcome: "not-reproduced",
    best: full.prefix,
    status: "rediscovered",
  });
  assert.deepEqual(
    settle({ ...miss, status: "incomplete", signature: "replay-precondition", prefix: [created] }),
    {
      outcome: "ineligible",
      best: full.prefix,
      status: "rediscovered",
    },
  );
  assert.deepEqual(settle(witness("deletion", shorter, "B")), {
    outcome: "not-reproduced",
    best: full.prefix,
    status: "rediscovered",
  });
  assert.deepEqual(settle(witness("deletion", shorter)), {
    outcome: "reproduced",
    best: shorter,
    status: "rediscovered",
  });
  assert.deepEqual(settle({ ...witness("deletion", shorter, "B"), status: "counterexample" }), {
    outcome: "new-contradiction",
    best: full.prefix,
    status: "counterexample",
  });
  assert.deepEqual(settle({ ...miss, status: "incomplete", signature: "trace-write" }), {
    outcome: "unconfirmed",
    best: full.prefix,
    status: "incomplete",
  });
});

it("covers every known support with an inclusion-minimal structural cut without closing unknowns", async () => {
  const { structuralCuts } = await import("./lineage-planner.ts");
  assert.deepEqual(structuralCuts([], false), { scope: "unknown", cuts: [] });
  const family = [
    ["a", "b"],
    ["b", "c"],
  ];
  const cut = structuralCuts(family, false);
  assert.equal(cut.scope, "known-only");
  assert.deepEqual(cut.cuts.map((x) => x.join("")).sort(), ["ac", "b"]);
  assert.deepEqual(structuralCuts([["a"], []], true).cuts, []);
  for (const members of cut.cuts) {
    assert.ok(family.every((s) => s.some((x) => members.includes(x))));
    for (const removed of members)
      assert.ok(family.some((s) => !s.some((x) => x !== removed && members.includes(x))));
  }
});

it("selects one safe affordable action and distinguishes new support from replay", async () => {
  const { rankForward, verifyAblation } = await import("./lineage-planner.ts");
  const a = { fact: "q", members: ["a"], receipt: sha("one") },
    b = { fact: "q", members: ["b"], receipt: sha("two") };
  const menu = [
    { id: "x", group: "i", safe: true, cost: 1, observes: "q" },
    { id: "y", group: "j", safe: true, cost: 1 },
    { id: "unsafe", group: "j", safe: false, cost: 1, observes: "q" },
    { id: "too-costly", group: "j", safe: true, cost: 2, observes: "q" },
  ];
  const frame = {
    seed,
    step: 1,
    state: "s",
    remaining: 1,
    menu,
    history: [{ id: "x", group: "i", state: "s" }],
    witnesses: [],
    supports: [a, b],
  };
  assert.equal(rankForward({ ...frame, supports: [a] }).chosen, "y");
  assert.equal(rankForward({ ...frame, supports: [a, { ...a, receipt: b.receipt }] }).chosen, "y");
  const withBoth = rankForward(frame);
  assert.equal(withBoth.chosen, "x");
  const withoutB = rankForward({ ...frame, supports: [a] });
  assert.ok(verifyAblation(frame, b.receipt, withBoth, withoutB));
  assert.equal(verifyAblation(frame, b.receipt, withBoth, withBoth), false);
  assert.equal(
    verifyAblation(frame, b.receipt, withBoth, { ...withBoth, chosen: withoutB.chosen }),
    false,
  );
  assert.deepEqual(
    withBoth.ranks.map((x) => x.id),
    ["x", "y"],
  );
  assert.equal(rankForward(frame, "y").chosen, "y");
  assert.throws(() => rankForward(frame, "unsafe"), /admissible/u);
  assert.throws(() => rankForward(frame, "too-costly"), /admissible/u);
  assert.equal(
    rankForward({
      ...frame,
      witnesses: [
        {
          ...frame.history[0]!,
          receipt: sha("real-effect"),
          transition: "receipt-bound",
          inspected: [a.receipt, b.receipt],
        },
      ],
    }).chosen,
    "y",
  );
  // A ranking-only contrast from this control never emits a live influence receipt.
});
