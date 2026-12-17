// SR-01, task-owned synthetic state only. No process-global registration, writes, or verdict.
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { sql } from "kysely";
import { getSessionKysely } from "../../../src/config/sessions/session-accessor.sqlite-scope.js";
import { readTranscriptEventAtSeqInTransaction } from "../../../src/config/sessions/session-accessor.sqlite-transcript-metadata-read.js";
import {
  isCanonicalSessionTranscriptEntry,
  isSessionTranscriptLeafControl,
  scanSessionTranscriptTree,
  selectSessionTranscriptTreePathNodes,
} from "../../../src/config/sessions/transcript-tree.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../../src/infra/kysely-sync.js";
import {
  readSessionTranscriptFailureRunId,
  readSessionTranscriptRunId,
} from "../../../src/sessions/transcript-events.js";
import { isArtifactPreservingStateRead } from "../../../src/state/artifact-preserving-state-reads.js";
import { agentEngineInput } from "../../../src/state/openclaw-agent-db-engine.js";
import {
  isOpenClawAgentDatabasePathCurrent,
  readOpenClawAgentDatabaseIdentity,
} from "../../../src/state/openclaw-agent-db-identity.js";
import {
  withFreshOpenClawAgentDatabaseReadOnly,
  type OpenClawAgentReadOnlyDatabase,
} from "../../../src/state/openclaw-agent-db-readonly-open.js";

type Obj = Record<string, unknown>;
const record = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const sha = (v: string) => createHash("sha256").update(v, "utf8").digest("hex");
const isDigest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const id = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_:.|@-]{1,256}$/.test(v);
const MAX = 256;
const clock = randomUUID(); // one collector instance; not a guest/host clock conversion
class Partial extends Error {}
function need(x: unknown, why: string): asserts x {
  if (!x) throw new Partial(why);
}
function num(n: unknown) {
  need(
    (typeof n === "bigint" || typeof n === "number") && Number.isSafeInteger(Number(n)),
    "row-number",
  );
  return Number(n);
}
// Inputs already came through the repository JSON decoder. Same sorted-object JSON as writer v3,
// independently computed from stored data. Never use JSON.stringify(decoded) as the wire bytes.
function digest(value: unknown) {
  let count = 0,
    chars = 0;
  function sorted(x: unknown, depth: number): unknown {
    need(++count <= 2048 && depth <= 20, "envelope-bound");
    if (typeof x === "string") {
      need((chars += x.length) <= 32768, "envelope-bound");
      return x;
    }
    if (x === null || typeof x === "boolean" || (typeof x === "number" && Number.isFinite(x)))
      return x;
    need(Array.isArray(x) || record(x), "non-json-envelope");
    const keys = Object.keys(x);
    need(keys.length <= 2048, "envelope-bound");
    if (Array.isArray(x)) {
      need(keys.length === x.length, "non-json-envelope");
      return x.map((v, i) => {
        need((chars += String(i).length) <= 32768, "envelope-bound");
        return sorted(v, depth + 1);
      });
    }
    return Object.fromEntries(
      keys.sort().map((k) => {
        need((chars += k.length) <= 32768, "envelope-bound");
        return [k, sorted(x[k], depth + 1)];
      }),
    );
  }
  return sha(JSON.stringify(sorted(value, 0)));
}
function plainTextDigest(m: Obj) {
  if (typeof m.content === "string") return sha(m.content);
  if (
    !Array.isArray(m.content) ||
    !m.content.length ||
    !m.content.every((p) => record(p) && p.type === "text" && typeof p.text === "string")
  )
    return null;
  return sha(m.content.map((p) => p.text as string).join(""));
}
export type Turn = {
  key: string; // exact RPC idempotency key; use separately reserved fresh key even before it is submitted
  rpc?: {
    id: string;
    key: string;
    run: string;
    session: string;
    inputTextSha256: string;
    sourceRef?: string; // locator of the independently retained epoch/RPC-bound mounted send
    // Controller ledger reference on the actual fresh send; never inferred from timing.
    afterSnapshot?: string;
  };
  expectedAnswerTextSha256?: string;
};
export type WriterLookup = {
  // Extracted from writer v3's continuity-checked tool-return/host-bind/decoded/admitted rows.
  // Not facts proved by the fresh reader. In particular W is NOT a transcript column.
  attempt: string;
  mainFile: string;
  session: string;
  command: string;
  event: string;
  run: string;
  call: string;
  receiver: string;
  toolReturnRef: string;
  returnDigest: string;
  expectedAppendDigest: string;
  appendDigest: string;
  wireSha256: string;
  emitter?: {
    fileSha256: string;
    source: string;
    actor: string | number;
    request: string | number;
    generation: string | number;
    transaction: string | number;
    returnedAt: number;
    boundAt: number;
    decodedAt: number;
    admittedAt: number;
  };
};
export type ReaderPlan = {
  attempt: string;
  agent: string;
  key: string;
  physical: string;
  // Exact absolute canonical file and dev:ino from independent task-owned placement admission.
  path: string;
  mainFile: string;
  control: Turn;
  fault: Turn;
  fresh: Turn;
};
// Supply the hash retained by the independent evidence owner and the readback of the SAME file
// the v3 writer sink finished. transportComplete=true comes only from its successful finish();
// the reader does not recreate writer admission, settlement or transport continuity.
export type LiveReaderPlan = Omit<ReaderPlan, "control" | "fault" | "fresh"> &
  Partial<Pick<ReaderPlan, "control" | "fault" | "fresh">>;
export type FinishedWriterFile = {
  bytes: Uint8Array;
  sha256: string;
  finish: { transportComplete: boolean; bytes: number };
};
export function lookupFromWriterFile(plan: LiveReaderPlan, file: FinishedWriterFile): WriterLookup {
  need(
    file.finish.transportComplete &&
      file.bytes.length === file.finish.bytes &&
      file.bytes.length > 0 &&
      file.bytes.length <= 1024 * 1024 &&
      createHash("sha256").update(file.bytes).digest("hex") === file.sha256,
    "unretained-writer-stream",
  );
  const text = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
  need(text.endsWith("\n"), "incomplete-writer-stream");
  const lines = text.slice(0, -1).split("\n");
  const records = lines.map((line, i) => {
    const r: unknown = JSON.parse(line);
    need(record(r) && r.attempt === plan.attempt && r.seq === i, "wrong-writer-stream");
    return r;
  });
  const one = (kind: string) => {
    const hits = records.filter((v) => v.kind === kind);
    need(hits.length === 1, "ambiguous-emitter");
    return hits[0];
  };
  const t = one("tool-return"),
    h = one("host-bind"),
    d = one("decoded"),
    g = one("admitted");
  const ref = "sha256:" + sha(lines[records.indexOf(t)]) + ":" + t.seq;
  need(
    h.toolReturnRef === ref &&
      d.toolReturnRef === ref &&
      t.session === plan.physical &&
      t.run === plan.fault?.rpc?.run &&
      g.mainFile === plan.mainFile &&
      g.openedRole === "main" &&
      ["call", "run", "receiver", "session"].every((k) => h[k] === t[k] && d[k] === t[k]) &&
      ["command", "event"].every((k) => d[k] === h[k] && g[k] === d[k]) &&
      t.expectedAppendDigest === h.appendDigest &&
      h.appendDigest === d.appendDigest &&
      t.digest === h.returnDigest &&
      h.returnDigest === d.returnDigest &&
      h.wireSha256 === d.wireSha256,
    "writer-readback-mismatch",
  );
  need(
    [
      h.command,
      h.event,
      h.run,
      h.receiver,
      h.session,
      h.call,
      h.returnDigest,
      h.appendDigest,
      h.wireSha256,
    ].every((v) => typeof v === "string"),
    "invalid-writer-fields",
  );
  const scalar = (v: unknown): string | number => {
    need(id(v) || (typeof v === "number" && Number.isSafeInteger(v)), "unbound-grant-field");
    return v as string | number;
  };
  need(
    id(g.source) && g.source === d.source && g.actor === d.actor && g.request === d.request,
    "unbound-grant-source",
  );
  const emitter = {
    fileSha256: file.sha256,
    source: g.source,
    actor: scalar(g.actor),
    request: scalar(g.request),
    generation: scalar(g.generation),
    transaction: scalar(g.transaction),
    returnedAt: num(t.seq),
    boundAt: num(h.seq),
    decodedAt: num(d.seq),
    admittedAt: num(g.seq),
  };
  return {
    attempt: plan.attempt,
    mainFile: plan.mainFile,
    session: plan.physical,
    emitter,
    command: String(h.command),
    event: String(h.event),
    run: String(h.run),
    call: String(h.call),
    receiver: String(h.receiver),
    toolReturnRef: ref,
    returnDigest: String(t.digest),
    expectedAppendDigest: String(t.expectedAppendDigest),
    appendDigest: String(h.appendDigest),
    wireSha256: String(h.wireSha256),
  };
}
type Phase = "baseline" | "control" | "fault" | "before-return" | "returned";
// Driver entry point. A missing/incomplete writer capture must NOT suppress an otherwise readable DB snapshot.
export function captureFromWriterEvidence(
  plan: LiveReaderPlan,
  phase: Phase,
  file?: FinishedWriterFile,
) {
  let selector: WriterLookup | undefined;
  let selection: "selected" | "not-supplied" | "partial" = "not-supplied";
  if (file) {
    try {
      selector = lookupFromWriterFile(plan, file);
      selection = "selected";
    } catch {
      selection = "partial";
    }
  }
  return {
    selection,
    writerFileSha256: selection === "selected" ? file!.sha256 : null,
    snapshot: captureStorage(plan, phase, selector),
  };
}
function read(
  db: OpenClawAgentReadOnlyDatabase,
  p: LiveReaderPlan,
  phase: Phase,
  w?: WriterLookup,
) {
  const f = readOpenClawAgentDatabaseIdentity(db);
  need(
    db.agentId === p.agent &&
      db.path === p.path &&
      f.canonicalPath === p.path &&
      f.filename === p.path &&
      f.identity === p.mainFile &&
      isOpenClawAgentDatabasePathCurrent(db),
    "not-admitted-main-file",
  );
  const mode = db.db.prepare("PRAGMA journal_mode").get() as { journal_mode?: unknown } | undefined;
  need(mode?.journal_mode === "wal", "not-live-wal");
  const q = getSessionKysely(db.db);
  const s = p.physical;
  const n = executeSqliteQueryTakeFirstSync(
    db.db,
    q
      .selectFrom("session_nodes")
      .select(["current_session_id", "entry_valid", "entry_json", "status"])
      .where("session_key", "=", p.key),
  );
  const win = executeSqliteQueryTakeFirstSync(
    db.db,
    q
      .selectFrom("session_windows")
      .select(["session_key", "ended_at", "status"])
      .where("session_id", "=", s),
  );
  need(
    n && n.current_session_id === s && num(n.entry_valid) === 1 && win?.session_key === p.key,
    "physical-session-mismatch",
  );
  const state: unknown = JSON.parse(n.entry_json);
  need(record(state) && state.sessionId === s, "entry-session-mismatch");
  const cold = executeSqliteQueryTakeFirstSync(
    db.db,
    q
      .selectFrom("session_transcript_cold_archives")
      .select("session_id")
      .where("session_id", "=", s),
  );
  need(!cold, "cold-history-not-covered");
  const idx = executeSqliteQueryTakeFirstSync(
    db.db,
    q
      .selectFrom("session_transcript_index_state")
      .select(["leaf_event_id", "indexed_seq", "needs_rebuild"])
      .where("session_id", "=", s),
  );
  const seqs = executeSqliteQuerySync(
    db.db,
    q
      .selectFrom("transcript_events")
      .select([
        "seq",
        /* kysely-allow-raw: bound decoded hot payloads before using the repository codec. */
        sql<
          number | null
        >`CASE WHEN event_zstd IS NULL THEN length(CAST(event_json AS BLOB)) ELSE event_utf8_bytes END`.as(
          "payload_bytes",
        ),
      ])
      .where("session_id", "=", s)
      .orderBy("seq", "asc")
      .limit(MAX + 1),
  ).rows;
  need(
    idx && seqs.length > 0 && seqs.length <= MAX && seqs.every((row, i) => num(row.seq) === i),
    "history-incomplete",
  );
  const rawHighWater = num(seqs[seqs.length - 1].seq);
  const indexedSeq = num(idx.indexed_seq);
  const dirty = num(idx.needs_rebuild);
  need(
    (dirty === 0 && indexedSeq === rawHighWater) ||
      (dirty === 1 && indexedSeq >= -1 && indexedSeq <= rawHighWater),
    "projection-watermark-mismatch",
  );
  const sizes = seqs.map((v) => num(v.payload_bytes));
  need(
    sizes.every((n) => n > 0 && n <= 131072) && sizes.reduce((a, b) => a + b, 0) <= 2097152,
    "hot-payload-bound",
  );
  const rows = seqs.map(({ seq }) => {
    const row = readTranscriptEventAtSeqInTransaction(db, s, num(seq));
    need(row && record(row.event) && row.seq === num(seq), "missing-sequence");
    return { seq: row.seq, e: row.event as Obj };
  });
  const seen = new Set<string>();
  const priorOrRoot = (value: unknown) => value === null || (id(value) && seen.has(value));
  for (const { seq, e } of rows) {
    if (seq === 0 || e.type === "session") {
      need(seq === 0 && e.type === "session" && e.id === s, "invalid-session-header");
      continue;
    }
    need(
      id(e.id) &&
        !seen.has(e.id) &&
        priorOrRoot(e.parentId) &&
        (isCanonicalSessionTranscriptEntry(e) || isSessionTranscriptLeafControl(e)),
      "noncanonical-or-truncated-tree",
    );
    if (e.type === "leaf") {
      need(
        priorOrRoot(e.targetId) &&
          (e.appendParentId === undefined || priorOrRoot(e.appendParentId)),
        "invalid-leaf-target",
      );
    }
    seen.add(e.id);
  }
  const tree = scanSessionTranscriptTree(rows.map((r) => r.e));
  need(
    !tree.hasInvalidLeafControl &&
      tree.leafId &&
      (dirty === 1 || tree.leafId === idx.leaf_event_id) &&
      tree.nodes.length === seen.size &&
      tree.byId.size === seen.size,
    "leaf-or-parent-mismatch",
  );
  const path = selectSessionTranscriptTreePathNodes(tree, tree.leafId);
  need(
    path.length &&
      path[0].parentId === null &&
      path.every((v, i) => !i || v.parentId === path[i - 1].id),
    "active-ancestry-incomplete",
  );
  const active = new Map(path.map((v, i) => [v.id, i]));
  const lineage = path.map((v) => ({
    event: v.id,
    parent: v.parentId,
    seq: rows[v.index].seq,
    eventDigest: digest(v.entry),
  }));
  // Independent finite census, needed before the mounted composer generates future K.
  // This does NOT claim an exact-key SELECT for a future K. Do not export unrecognized payloads.
  const held = executeSqliteQuerySync(
    db.db,
    q
      .selectFrom("session_pending_inputs")
      .select([
        "run_id",
        "idempotency_key",
        "state",
        "input_id",
        "consumed_event_id",
        "message_json",
      ])
      .where("session_id", "=", s)
      .where("session_key", "=", p.key)
      .limit(33),
  ).rows;
  need(held.length <= 32, "pending-census-bound");
  const custody = held.map((z) => {
    need(
      [z.run_id, z.idempotency_key, z.state, z.input_id].every(id) &&
        z.message_json.length <= 32768,
      "pending-census-bound",
    );
    const msg: unknown = JSON.parse(z.message_json);
    return {
      run: z.run_id,
      requestKey: z.idempotency_key,
      state: z.state,
      inputId: z.input_id,
      pointer: id(z.consumed_event_id) ? z.consumed_event_id : null,
      inputDigest: record(msg) && msg.role === "user" ? plainTextDigest(msg) : null,
    };
  });
  // Include inactive branches, even for user messages without an idempotency key.
  // null means this observation cannot exclude the marker; it never means "not present".
  const returnInputs =
    phase === "before-return"
      ? rows.flatMap(({ e, seq }) => {
          if (e.type !== "message" && e.message === undefined) return [];
          const m = e.message;
          if (e.type !== "message" || !record(m) || typeof m.role !== "string") {
            return [{ seq, digest: null as string | null }];
          }
          if (m.role !== "user") return [];
          return [{ seq, digest: plainTextDigest(m) }];
        })
      : undefined;
  const census = rows.flatMap(({ e, seq }) => {
    const m = e.message;
    if (!record(m) || !id(e.id)) return [];
    const run = readSessionTranscriptRunId(m),
      key = m.idempotencyKey;
    if (run !== undefined) need(id(run), "bad-message-run");
    if (key !== undefined) need(id(key), "bad-message-key");
    return [
      {
        seq,
        event: e.id,
        onBranch: active.has(e.id),
        run: run ?? null,
        key: typeof key === "string" ? key : null,
      },
    ];
  });
  const runFailures = rows.flatMap(({ e, seq }) => {
    const r = readSessionTranscriptFailureRunId(e) ?? readSessionTranscriptFailureRunId(e.message);
    if (!r) return [];
    need(id(r) && id(e.id), "invalid-failure-row");
    return [{ run: r, seq, key: e.id, eventDigest: digest(e), onBranch: active.has(e.id) }];
  });
  function turn(t?: Turn) {
    if (!t)
      return {
        key: null,
        inputKey: null,
        rpcId: null,
        sourceRef: null,
        run: null,
        afterSnapshot: null,
        inputs: [],
        answers: [],
        pending: [],
        inputObservation: "not-queried",
        answerObservation: "not-queried",
      };
    const k = t.key + ":user"; // ordinary chat.send only; not a queued receipt alias
    const keyed = executeSqliteQuerySync(
      db.db,
      q
        .selectFrom("transcript_event_identities")
        .select(["seq", "event_id"])
        .where("session_id", "=", s)
        .where("message_idempotency_key", "=", k)
        .limit(2),
    ).rows;
    const raw = rows.filter(({ e }) => record(e.message) && e.message.idempotencyKey === k);
    need(
      raw.length === keyed.length &&
        keyed.every((z) => raw.some(({ seq, e }) => seq === num(z.seq) && e.id === z.event_id)),
      "key-index-disagreement",
    );
    const inputs = raw.map(({ seq, e }) => {
      need(id(e.id) && record(e.message) && e.message.role === "user", "not-keyed-user");
      const textDigest = plainTextDigest(e.message);
      const storedRun = readSessionTranscriptRunId(e.message);
      return {
        event: e.id,
        seq,
        onBranch: active.has(e.id),
        textDigest,
        storedRun: storedRun && id(storedRun) ? storedRun : null,
        matchesRpc: t.rpc
          ? t.rpc.session === s &&
            textDigest === t.rpc.inputTextSha256 &&
            (!storedRun || storedRun === t.rpc.run)
          : null,
      };
    });
    const run = t.rpc?.run;
    const pending = run
      ? executeSqliteQuerySync(
          db.db,
          q
            .selectFrom("session_pending_inputs")
            .select(["state", "consumed_event_id"])
            .where("session_id", "=", s)
            .where("session_key", "=", p.key)
            .where("run_id", "=", run)
            .limit(2),
        ).rows.map((row) => {
          need(
            id(row.state) && (row.consumed_event_id === null || id(row.consumed_event_id)),
            "invalid-custody-row",
          );
          return { state: row.state, pointer: row.consumed_event_id };
        })
      : [];
    const answers = rows.flatMap(({ seq, e }) => {
      const m = e.message;
      if (
        !run ||
        !record(m) ||
        m.role !== "assistant" ||
        m.stopReason !== "stop" ||
        readSessionTranscriptRunId(m) !== run
      )
        return [];
      need(id(e.id), "invalid-answer-id");
      const textDigest = plainTextDigest(m);
      return [
        {
          event: e.id,
          seq,
          onBranch: active.has(e.id),
          textDigest,
          storedRun: readSessionTranscriptRunId(m),
          matchesExpected: t.expectedAnswerTextSha256
            ? textDigest === t.expectedAnswerTextSha256
            : null,
        },
      ];
    });
    return {
      key: t.key,
      inputKey: k,
      rpcId: t.rpc?.id ?? null,
      sourceRef: t.rpc?.sourceRef ?? null,
      run: run ?? null,
      afterSnapshot: t.rpc?.afterSnapshot ?? null,
      inputs,
      answers,
      pending,
      inputObservation:
        inputs.length === 0 ? "absent-at-snapshot" : inputs.length === 1 ? "single" : "ambiguous",
      answerObservation:
        answers.length === 0 ? "absent-at-snapshot" : answers.length === 1 ? "single" : "ambiguous",
    };
  }
  const control = turn(p.control),
    fault = turn(p.fault),
    fresh = turn(p.fresh);
  const status =
    typeof state.status === "string" &&
    ["done", "failed", "killed", "timeout", "running", "interrupted"].includes(state.status)
      ? state.status
      : null;
  const ended = win.ended_at === null ? null : num(win.ended_at);
  const activeRun = state.lifecycleRunId;
  const matched = (run: string | null) =>
    run !== null &&
    state.lastRunId === run &&
    (activeRun === undefined || activeRun === null) &&
    !!status &&
    ["done", "failed", "killed", "timeout"].includes(status) &&
    n.status === status &&
    win.status === status &&
    ended !== null &&
    state.endedAt === ended;
  const observation = {
    status,
    nodeStatus: id(n.status) ? n.status : null,
    windowStatus: id(win.status) ? win.status : null,
    entryEnded: typeof state.endedAt === "number" ? state.endedAt : null,
    entryJsonSha256: sha(n.entry_json),
    lastRun: id(state.lastRunId) ? state.lastRunId : null,
    activeRun: id(state.lifecycleRunId) ? state.lifecycleRunId : null,
    ended,
    // Disagreeing status copies or an unrelated last run must not terminalize this turn.
    matched: matched(fault.run),
    controlMatched: matched(control.run),
    freshMatched: matched(fresh.run),
  };
  const tool = w
    ? (() => {
        need(
          w.attempt === p.attempt &&
            w.mainFile === f.identity &&
            w.session === s &&
            w.run === p.fault?.rpc?.run &&
            [w.command, w.event, w.run, w.receiver].every(id) &&
            /^call_[A-Za-z0-9_-]{1,59}\|fc_[A-Za-z0-9_-]{1,61}$/u.test(w.call) &&
            [w.returnDigest, w.expectedAppendDigest, w.appendDigest, w.wireSha256].every(
              isDigest,
            ) &&
            /^sha256:[0-9a-f]{64}:\d+$/.test(w.toolReturnRef) &&
            w.expectedAppendDigest === w.appendDigest,
          "unbound-append-selector",
        );
        const keyed = executeSqliteQuerySync(
          db.db,
          q
            .selectFrom("transcript_event_identities")
            .select(["seq", "event_id"])
            .where("session_id", "=", s)
            .where("event_id", "=", w.event)
            .limit(2),
        ).rows;
        const exact = rows.filter(({ e }) => e.id === w.event);
        need(
          keyed.length === exact.length &&
            keyed.length <= 1 &&
            keyed.every((z) => num(z.seq) === exact[0].seq && z.event_id === exact[0].e.id),
          "event-index-disagreement",
        );
        const sameCall = rows.filter(
          ({ e }) =>
            record(e.message) && e.message.role === "toolResult" && e.message.toolCallId === w.call,
        );
        const stored = keyed.map((z) => {
          const identitySeq = num(z.seq);
          const loaded = readTranscriptEventAtSeqInTransaction(db, s, identitySeq);
          need(
            loaded &&
              loaded.seq === identitySeq &&
              record(loaded.event) &&
              loaded.event.id === z.event_id,
            "bad-keyed-fetch",
          );
          const seq = loaded.seq,
            e = loaded.event;
          need(id(e.id) && e.type === "message", "wrong-keyed-event-type");
          need(record(e.message), "event-not-message");
          const m = e.message,
            result = record(m.details) && record(m.details.message) ? m.details.message : null;
          const storedEnvelopeDigest = digest(m);
          const observedRun = readSessionTranscriptRunId(m);
          return {
            seq,
            onBranch: active.has(e.id),
            storedEnvelopeDigest,
            fetchSession: s,
            identityEventId: z.event_id,
            identitySeq,
            decodedEventId: e.id,
            activeSession: s,
            activeSeq: active.has(e.id) ? rows[path[active.get(e.id)!].index].seq : null,
            role: m.role === "toolResult" ? "toolResult" : null,
            tool: m.toolName === "message" ? "message" : null,
            isError: m.isError === true ? true : m.isError === false ? false : null,
            storedCall:
              typeof m.toolCallId === "string" &&
              /^call_[A-Za-z0-9_-]{1,59}\|fc_[A-Za-z0-9_-]{1,61}$/u.test(m.toolCallId)
                ? m.toolCallId
                : null,
            storedReceiver: id(result?.id) ? result.id : null,
            storedRun: id(observedRun) ? observedRun : null,
            matchesAppend: storedEnvelopeDigest === w.appendDigest,
            matchesIds:
              m.role === "toolResult" &&
              m.toolName === "message" &&
              m.isError === false &&
              result?.id === w.receiver &&
              m.toolCallId === w.call &&
              readSessionTranscriptRunId(m) === w.run,
          };
        });
        return {
          emitter: w.emitter ?? null,
          lookup: {
            command: w.command,
            event: w.event,
            call: w.call,
            receiver: w.receiver,
            run: w.run,
            toolReturnRef: w.toolReturnRef,
            returnDigest: w.returnDigest,
            expectedAppendDigest: w.expectedAppendDigest,
            appendDigest: w.appendDigest,
            wireSha256: w.wireSha256,
          },
          stored,
          sameCallCount: sameCall.length,
          observation:
            stored.length === 0
              ? "absent-at-snapshot"
              : sameCall.length !== 1
                ? "ambiguous-call"
                : !stored[0].onBranch
                  ? "off-branch"
                  : "keyed-active",
        };
      })()
    : null;
  need(isOpenClawAgentDatabasePathCurrent(db), "main-file-no-longer-current");
  return {
    phase,
    session: s,
    sessionKey: p.key,
    mainFile: f.identity,
    connection: f.incarnation,
    leaf: tree.leafId,
    lastSequence: rawHighWater,
    lineage,
    census,
    custody,
    runFailures,
    control,
    fault,
    fresh,
    terminal: observation,
    tool,
    ...(returnInputs === undefined ? {} : { returnInputs }),
  };
}
export type ReadReceipt = ReturnType<typeof captureStorage>;
export function captureStorage(plan: LiveReaderPlan, phase: Phase, writer?: WriterLookup) {
  const request = randomUUID(),
    begin = process.hrtime.bigint().toString();
  const stamp = () => ({ request, clock, begin, end: process.hrtime.bigint().toString() });
  try {
    need(
      isAbsolute(plan.path) &&
        !agentEngineInput() &&
        !isArtifactPreservingStateRead("agent", plan.path) &&
        realpathSync(plan.path) === plan.path &&
        /^\d+:\d+$/.test(plan.mainFile),
      "unsupported-store",
    );
    need([plan.agent, plan.key, plan.physical, plan.attempt].every(id), "invalid-scope");
    const turns = [plan.control, plan.fault, plan.fresh].filter((t): t is Turn => t !== undefined);
    need(
      new Set(turns.map((t) => t.key)).size === turns.length &&
        turns.every(
          (t) =>
            id(t.key) &&
            (!t.expectedAnswerTextSha256 || isDigest(t.expectedAnswerTextSha256)) &&
            (!t.rpc ||
              (id(t.rpc.id) &&
                id(t.rpc.run) &&
                t.rpc.key === t.key &&
                t.rpc.run === t.key &&
                t.rpc.session === plan.physical &&
                isDigest(t.rpc.inputTextSha256) &&
                (t.rpc.afterSnapshot === undefined || isDigest(t.rpc.afterSnapshot)))),
        ),
      "invalid-selectors",
    );
    need(
      new Set(turns.flatMap((t) => (t.rpc ? [t.rpc.run] : []))).size ===
        turns.filter((t) => t.rpc).length,
      "overlapping-run-ids",
    );
    const r = withFreshOpenClawAgentDatabaseReadOnly(
      (db) => read(db, plan, phase, writer),
      { agentId: plan.agent, path: plan.path },
      { snapshot: true },
    );
    if (!r.found) return { kind: "partial" as const, reason: r.reason, ...stamp() };
    const v = r.value;
    const gaps: string[] = [];
    // Coverage notes are not an outcome. Zero rows after an error proves neither rollback nor no effect.
    const relevant = phase === "control" ? v.control : phase === "returned" ? v.fresh : v.fault;
    if (!relevant.rpcId) gaps.push("rpc-unobserved");
    if (
      relevant.inputs.length !== 1 ||
      relevant.inputs[0].matchesRpc !== true ||
      !relevant.inputs[0].onBranch
    )
      gaps.push("active-input-unproven");
    if (
      phase !== "before-return" &&
      (relevant.answers.length !== 1 ||
        !relevant.answers[0].onBranch ||
        relevant.answers[0].matchesExpected !== true)
    )
      gaps.push("unique-answer-unproven");
    if (
      !(phase === "control"
        ? v.terminal.controlMatched
        : phase === "returned"
          ? v.terminal.freshMatched
          : v.terminal.matched)
    )
      gaps.push("terminal-unmatched");
    if (phase !== "control" && !v.tool) gaps.push("append-reference-unavailable");
    if (
      v.tool?.stored.length &&
      (v.tool.observation !== "keyed-active" ||
        !v.tool.stored[0].matchesAppend ||
        !v.tool.stored[0].matchesIds ||
        v.fault.inputs.length !== 1 ||
        !v.fault.inputs[0].onBranch ||
        v.fault.inputs[0].seq >= v.tool.stored[0].seq ||
        (phase === "returned" &&
          (v.fresh.inputs.length !== 1 || v.fresh.inputs[0].seq <= v.tool.stored[0].seq)))
    )
      gaps.push("exact-active-tool-result-unproven");
    if (v.tool?.observation === "absent-at-snapshot" && v.tool.sameCallCount !== 0)
      gaps.push("same-call-under-different-event");
    return {
      kind: "read" as const,
      coverage: gaps.length ? ("partial" as const) : ("observed" as const),
      gaps,
      attempt: plan.attempt,
      ...v,
      ...stamp(),
    };
  } catch (e) {
    return {
      kind: "partial" as const,
      reason: e instanceof Partial ? e.message : "open-read-or-close-error",
      ...stamp(),
    };
  }
}
// The existing off-volume evidence owner must retain these precise UTF-8 bytes and ACK their SHA.
// No I/O fallback: an unretained record gives no release reference. Does not start or gate a product write.
export async function retainStorageRead(
  r: ReadReceipt,
  retain: (bytes: Uint8Array) => Promise<string>,
) {
  const json = JSON.stringify(r),
    ref = sha(json);
  const ack = await retain(Buffer.from(json, "utf8"));
  if (ack !== ref) throw new Error("unacknowledged storage snapshot");
  return ref;
}
// Only receipt-to-receipt observations. No oracle verdict, retry, wait or forced checkpoint.
export function compareStorageReads(c: ReadReceipt, b: ReadReceipt, r: ReadReceipt) {
  if (c.kind !== "read" || b.kind !== "read" || r.kind !== "read")
    return { kind: "partial" as const, reason: "missing-read" };
  const xs = [c, b, r];
  if (
    c.phase !== "control" ||
    b.phase !== "before-return" ||
    r.phase !== "returned" ||
    new Set(xs.map((x) => x.request)).size !== 3 ||
    new Set(xs.map((x) => x.connection)).size !== 3 ||
    !xs.every(
      (x) =>
        x.clock === c.clock &&
        x.attempt === c.attempt &&
        x.mainFile === c.mainFile &&
        x.session === c.session &&
        x.sessionKey === c.sessionKey &&
        (!c.control.key || x.control.key === c.control.key) &&
        (!c.fault.key || x.fault.key === c.fault.key) &&
        (!c.fresh.key || x.fresh.key === c.fresh.key),
    ) ||
    BigInt(c.end) > BigInt(b.begin) ||
    BigInt(b.end) > BigInt(r.begin)
  )
    return { kind: "partial" as const, reason: "unbound-read-sequence" };
  const prefix = (x: typeof c, y: typeof c) =>
    x.lineage.length <= y.lineage.length &&
    x.lineage.every(
      (v, i) =>
        v.event === y.lineage[i].event &&
        v.parent === y.lineage[i].parent &&
        v.seq === y.lineage[i].seq &&
        v.eventDigest === y.lineage[i].eventDigest,
    );
  const pair = (x: typeof c.control) =>
    x.inputs.length === 1 &&
    x.answers.length === 1 &&
    x.inputs[0].matchesRpc === true &&
    x.answers[0].matchesExpected === true &&
    x.inputs[0].onBranch &&
    x.answers[0].onBranch &&
    x.inputs[0].seq < x.answers[0].seq;
  return {
    kind: "observations" as const,
    controlPair: pair(c.control),
    controlTerminal: c.terminal.controlMatched,
    returnedTerminal: r.terminal.freshMatched,
    freshRpcReferencesBeforeRead: r.fresh.afterSnapshot === sha(JSON.stringify(b)),
    controlPrefixAtFault: prefix(c, b),
    controlPrefixAfterReturn: prefix(c, r),
    preReturnPrefixAfterReturn: prefix(b, r),
    controlPairStillBound:
      pair(r.control) && r.control.rpcId === c.control.rpcId && r.control.run === c.control.run,
    faultLifecycleBeforeReturn:
      b.terminal.matched &&
      b.fault.rpcId !== null &&
      b.fault.rpcId === r.fault.rpcId &&
      b.fault.run === r.fault.run &&
      b.fresh.rpcId === null &&
      b.fresh.inputs.length === 0,
    freshPair: pair(r.fresh),
    freshAfterCheckpoint: pair(r.fresh) && r.fresh.inputs[0].seq > b.lastSequence,
  };
}
