// SR-01 QA only. Read evidence, not a verdict, admission callback, new journal or RPC.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { sql } from "kysely";
import {
  readTranscriptEventAtSeqInTransaction,
  readTranscriptIdentityByEventId,
} from "../../../src/config/sessions/session-accessor.sqlite-read.js";
import { getSessionKysely } from "../../../src/config/sessions/session-accessor.sqlite-scope.js";
import { readActiveTranscriptPathInTransaction } from "../../../src/config/sessions/session-accessor.sqlite-transcript-parent.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../../src/infra/kysely-sync.js";
import { readSessionTranscriptRunId } from "../../../src/sessions/transcript-events.js";
import { isArtifactPreservingStateRead } from "../../../src/state/artifact-preserving-state-reads.js";
import { agentEngineInput } from "../../../src/state/openclaw-agent-db-engine.js";
import {
  readOpenClawAgentDatabaseIdentity,
  isOpenClawAgentDatabasePathCurrent,
} from "../../../src/state/openclaw-agent-db-identity.js";
import { withFreshOpenClawAgentDatabaseReadOnly } from "../../../src/state/openclaw-agent-db-readonly-open.js";
import { resolveOpenClawAgentSqlitePath } from "../../../src/state/openclaw-agent-db.paths.js";
import { captureStorage, type LiveReaderPlan } from "./storage-fresh-reader.js";
import { id, must, record, ref, sha, type Frame } from "./storage-gateway-wire.js";
import { observe, type Capture } from "./storage-input-stamp.js";
import type { EvidenceFile, Placement } from "./storage-records.js";

const hash = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
export type Scope = Pick<LiveReaderPlan, "attempt" | "agent" | "key" | "physical" | "mainFile">;
type DataScope = Scope & {
  path: string;
  leaf: string;
  connection: string;
  tx: string;
  high: number;
  anchorSeq: number;
  anchorDigest: string;
};
export type CTurn = { session: string; run: string; sendRef: string; terminalRef: string };
export type Warm = {
  pair: { identity: number; admission: number };
  ready: Frame;
  admission: Frame;
};
export type EvidenceBytes = { ref: string; sha256: string; bytes: Uint8Array };
export type ControlEvidenceOwners = {
  journal: EvidenceFile;
  capture: Capture;
  // Fixed, independently identified handle for the existing healthy openInputJournal file.
  // Never receives a filename from the child or constructs a receipt from UI outcome strings.
};
export type ExpectedControl = {
  inputSha256: string;
  answerSha256: string;
  parentPath: string;
  anchor: string;
};
const utf8 = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
function payload(c: EvidenceBytes) {
  must(
    ref(c.ref) &&
      sha(c.sha256) &&
      c.bytes.length > 0 &&
      c.bytes.length <= 32768 &&
      hash(c.bytes) === c.sha256,
  );
  const r: unknown = JSON.parse(utf8(c.bytes));
  must(record(r));
  return r;
}
// Real no-initial-turn resolve does NOT return sessionId. Query the normal local store, not a raw
// caller-specified session alias. Child calls with no path; parent has an independently admitted path.
export function observeExisting(scope: Scope, anchor: string, path?: string): DataScope {
  must(
    scope.agent === "qa" && scope.key.startsWith("agent:qa:") && id(scope.physical) && id(anchor),
  );
  const actual = path ?? resolveOpenClawAgentSqlitePath({ agentId: "qa" });
  const r = captureStorage({ ...scope, path: actual }, "baseline");
  must(
    r.kind === "read" &&
      r.session === scope.physical &&
      r.sessionKey === scope.key &&
      r.mainFile === scope.mainFile &&
      r.lineage.some((n) => n.event === anchor),
  );
  const prior = r.lineage.find((n) => n.event === anchor)!;
  return {
    ...scope,
    path: actual,
    leaf: r.leaf,
    connection: r.connection,
    tx: r.request,
    high: r.lastSequence,
    anchorSeq: prior.seq,
    anchorDigest: prior.eventDigest,
  };
}
export function readRetainedControlWire(
  items: readonly EvidenceBytes[],
  attempt: string,
  key: string,
  c: CTurn,
  x: ExpectedControl,
) {
  must(
    items.length >= 3 &&
      items.length <= 512 &&
      items.reduce((n, r) => n + r.bytes.length, 0) <= 2097152 &&
      new Set(items.map((r) => r.ref)).size === items.length,
  );
  const ws = items
    .map((raw, i) => ({ raw, i, h: payload(raw) }))
    .filter(({ h }) => h.kind === "ws");
  const facts = ws.map(({ raw, i, h }) => {
    must(
      h.attempt === attempt &&
        h.origin === "wire" &&
        record(h.value) &&
        Number.isSafeInteger(h.value.epoch) &&
        record(h.value.fact),
    );
    return { raw, i, epoch: h.value.epoch, f: h.value.fact };
  });
  const only = <T>(a: T[]) => {
    must(a.length === 1);
    return a[0]!;
  };
  const sent = only(
    facts.filter((z) => z.f.kind === "send" && record(z.f.req) && z.f.req.turn === "C"),
  );
  const q = sent.f.req;
  must(
    record(q) &&
      sent.raw.ref === c.sendRef &&
      q.sessionKey === key &&
      q.sessionId === c.session &&
      q.key === c.run &&
      id(q.rpc) &&
      q.input === x.inputSha256,
  );
  const reply = only(
    facts.filter((z) => z.f.kind === "reply" && record(z.f.req) && z.f.req.turn === "C"),
  );
  const qr = reply.f.req,
    rr = reply.f.reply;
  must(
    record(qr) &&
      qr.rpc === q.rpc &&
      qr.key === q.key &&
      qr.sessionKey === key &&
      qr.sessionId === c.session &&
      qr.input === q.input &&
      record(rr) &&
      rr.ok === true &&
      rr.run === c.run &&
      rr.status === "started" &&
      sent.i < reply.i &&
      reply.epoch === sent.epoch,
  );
  const final = only(
    facts.filter(
      (z) =>
        z.f.kind === "event" &&
        record(z.f.event) &&
        z.f.event.turn === "C" &&
        ["final", "error", "aborted"].includes(String(z.f.event.state)),
    ),
  );
  const e = final.f.event;
  must(
    record(e) &&
      final.raw.ref === c.terminalRef &&
      final.epoch === sent.epoch &&
      reply.i < final.i &&
      e.session === c.session &&
      e.run === c.run &&
      e.sessionKey === key &&
      e.state === "final" &&
      e.yielded === false &&
      e.answer === x.answerSha256 &&
      Number.isSafeInteger(e.seq) &&
      (e.entry === null || id(e.entry)),
  );
  must(
    !facts.some(
      (z) =>
        z.i >= sent.i &&
        (z.epoch !== sent.epoch || ["capture-gap", "open", "close"].includes(String(z.f.kind))),
    ),
  );
  return {
    rpc: q.rpc,
    entry: e.entry,
    seq: e.seq,
    epoch: sent.epoch,
    sendRef: sent.raw.ref,
    sendHash: sent.raw.sha256,
    replyRef: reply.raw.ref,
    replyHash: reply.raw.sha256,
    finalRef: final.raw.ref,
    finalHash: final.raw.sha256,
  };
}
// Only the selected run. Another same-session assistant is not C; two attempts for C's exact
// terminal answer are ambiguous even if only one eventually obtained a grant.
export function matchControlDecode(
  prefix: readonly Frame[],
  slots: readonly Warm[],
  attempt: string,
  c: CTurn,
  x: ExpectedControl,
  entry: unknown,
) {
  const hits = prefix.filter(
    (r) =>
      r.kind === "control-decoded" &&
      r.attempt === attempt &&
      r.session === c.session &&
      r.run === c.run &&
      r.answerDigest === x.answerSha256,
  );
  must(hits.length === 1 && prefix.every((row, i) => row.seq === i && row.attempt === attempt));
  const h = hits[0]!;
  must(
    id(h.command) &&
      id(h.event) &&
      id(h.source) &&
      sha(h.messageDigest) &&
      Number.isSafeInteger(h.seq) &&
      Number.isSafeInteger(h.actor) &&
      Number.isSafeInteger(h.request) &&
      (entry === null || entry === h.event),
  );
  const same = (v: Frame) =>
    v.kind === "control-admitted" &&
    v.controlSlot === h.seq &&
    v.source === h.source &&
    v.attempt === h.attempt &&
    v.actor === h.actor &&
    v.request === h.request;
  must(prefix.filter(same).length === 1);
  const joins = slots.filter(
    (v) =>
      same(v.admission) &&
      prefix[v.pair.admission] &&
      same(prefix[v.pair.admission]!) &&
      prefix[v.pair.identity]?.kind === "ready" &&
      prefix[v.pair.identity]?.source === h.source &&
      v.admission.seq === v.pair.admission &&
      v.ready.seq === v.pair.identity &&
      v.ready.source === h.source &&
      Number(v.ready.seq) < Number(h.seq) &&
      Number(h.seq) < Number(v.admission.seq),
  );
  must(joins.length === 1);
  return {
    slot: joins[0]!,
    command: h.command,
    event: h.event,
    messageDigest: h.messageDigest,
    decodedSlot: Number(h.seq),
  };
}
function messageHash(v: unknown) {
  // The same canonical JSON data encoding as writer v3, computed independently from stored, decoded JSON.
  let nodes = 0;
  const sort = (a: unknown, depth: number): unknown => {
    must(++nodes <= 2048 && depth <= 20);
    if (Array.isArray(a)) return a.map((y) => sort(y, depth + 1));
    if (record(a))
      return Object.fromEntries(
        Object.keys(a)
          .sort()
          .map((k) => [k, sort(a[k], depth + 1)]),
      );
    return a;
  };
  const j = JSON.stringify(sort(v, 0));
  must(Buffer.byteLength(j) <= 65536);
  return hash(j);
}
export function freshControlAnswer(
  scope: Scope,
  x: ExpectedControl,
  c: CTurn,
  rpc: string,
  event: string,
  wireHash: string,
) {
  const path = x.parentPath;
  const first = captureStorage(
    {
      ...scope,
      path,
      control: {
        key: c.run,
        expectedAnswerTextSha256: x.answerSha256,
        rpc: {
          id: rpc,
          key: c.run,
          run: c.run,
          session: c.session,
          inputTextSha256: x.inputSha256,
          sourceRef: c.sendRef,
        },
      },
    },
    "control",
  );
  must(
    first.kind === "read" &&
      first.terminal.controlMatched &&
      first.terminal.status === "done" &&
      first.terminal.lastRun === c.run &&
      first.lineage.some((n) => n.event === x.anchor) &&
      first.control.inputs.length === 1 &&
      first.control.answers.length === 1,
  );
  const u = first.control.inputs[0]!,
    ans = first.control.answers[0]!;
  must(
    u.onBranch &&
      u.matchesRpc === true &&
      u.textDigest === x.inputSha256 &&
      ans.onBranch &&
      ans.storedRun === c.run &&
      ans.event === event &&
      u.seq < ans.seq &&
      ans.textDigest === x.answerSha256,
  );
  // Second independently opened snapshot, exact E -> identity seq -> decoded message; query the
  // active branch and both physical session mappings AGAIN in THIS transaction. No cross-snapshot stitching.
  must(
    !agentEngineInput() &&
      !isArtifactPreservingStateRead("agent", path) &&
      realpathSync(path) === path,
  );
  const z = withFreshOpenClawAgentDatabaseReadOnly(
    (db) => {
      const f = readOpenClawAgentDatabaseIdentity(db),
        s = scope.physical,
        q = getSessionKysely(db.db);
      must(
        db.agentId === "qa" &&
          db.path === path &&
          f.canonicalPath === path &&
          f.identity === scope.mainFile &&
          isOpenClawAgentDatabasePathCurrent(db) &&
          f.incarnation !== first.connection,
      );
      const mode = db.db.prepare("PRAGMA journal_mode").get() as
        | { journal_mode?: string }
        | undefined;
      must(mode?.journal_mode === "wal");
      const node = executeSqliteQueryTakeFirstSync(
        db.db,
        q
          .selectFrom("session_nodes")
          .select(["current_session_id", "entry_valid", "entry_json", "status"])
          .where("session_key", "=", scope.key),
      );
      const win = executeSqliteQueryTakeFirstSync(
        db.db,
        q
          .selectFrom("session_windows")
          .select(["session_key", "status", "ended_at"])
          .where("session_id", "=", s),
      );
      must(
        node &&
          node.current_session_id === s &&
          Number(node.entry_valid) === 1 &&
          node.status === "done" &&
          win?.session_key === scope.key &&
          win.status === "done",
      );
      const life: unknown = JSON.parse(node.entry_json);
      must(
        record(life) &&
          life.sessionId === s &&
          life.lastRunId === c.run &&
          life.status === "done" &&
          life.lifecycleRunId == null &&
          win.ended_at != null &&
          life.endedAt === Number(win.ended_at),
      );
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
            /* kysely-allow-raw: bound each decoded hot payload before repository decoding. */
            sql<
              number | null
            >`CASE WHEN event_zstd IS NULL THEN length(CAST(event_json AS BLOB)) ELSE event_utf8_bytes END`.as(
              "bytes",
            ),
          ])
          .where("session_id", "=", s)
          .orderBy("seq", "asc")
          .limit(257),
      ).rows;
      const cold = executeSqliteQueryTakeFirstSync(
        db.db,
        q
          .selectFrom("session_transcript_cold_archives")
          .select("session_id")
          .where("session_id", "=", s),
      );
      must(
        !cold &&
          seqs.length > 0 &&
          seqs.length <= 256 &&
          idx &&
          !Number(idx.needs_rebuild) &&
          idx.leaf_event_id === first.leaf &&
          Number(idx.indexed_seq) === first.lastSequence &&
          Number(seqs.at(-1)?.seq) === first.lastSequence,
      );
      must(
        seqs.every(
          (row) =>
            row.bytes !== null &&
            Number.isSafeInteger(Number(row.bytes)) &&
            Number(row.bytes) > 0 &&
            Number(row.bytes) <= 131072,
        ) && seqs.reduce((n, row) => n + Number(row.bytes), 0) <= 2097152,
      );
      let cInputs = 0,
        cFinals = 0;
      for (const row of seqs) {
        const raw = readTranscriptEventAtSeqInTransaction(db, s, Number(row.seq));
        must(raw && record(raw.event));
        const m = raw.event.message;
        if (!record(m)) continue;
        if (m.role === "user" && m.idempotencyKey === c.run + ":user") cInputs++;
        if (
          m.role === "assistant" &&
          m.stopReason === "stop" &&
          readSessionTranscriptRunId(m) === c.run
        )
          cFinals++;
      }
      must(cInputs === 1 && cFinals === 1);
      const k = readTranscriptIdentityByEventId(db, s, event);
      const irow = executeSqliteQuerySync(
        db.db,
        q
          .selectFrom("transcript_event_identities")
          .select(["seq", "event_id"])
          .where("session_id", "=", s)
          .where("message_idempotency_key", "=", c.run + ":user")
          .limit(2),
      ).rows;
      must(
        k?.eventId === event &&
          k.seq === ans.seq &&
          irow.length === 1 &&
          Number(irow[0]!.seq) === u.seq &&
          irow[0]!.event_id === u.event,
      );
      const a = readTranscriptEventAtSeqInTransaction(db, s, k.seq),
        i = readTranscriptEventAtSeqInTransaction(db, s, u.seq);
      must(
        a?.seq === k.seq &&
          record(a.event) &&
          a.event.type === "message" &&
          a.event.id === event &&
          record(a.event.message) &&
          i?.seq === u.seq &&
          record(i.event) &&
          i.event.id === u.event &&
          record(i.event.message) &&
          i.event.message.role === "user" &&
          i.event.message.idempotencyKey === c.run + ":user",
      );
      const msg = a.event.message;
      must(
        msg.role === "assistant" &&
          msg.stopReason === "stop" &&
          readSessionTranscriptRunId(msg) === c.run &&
          Array.isArray(msg.content) &&
          msg.content.length === 1 &&
          record(msg.content[0]) &&
          msg.content[0].type === "text" &&
          typeof msg.content[0].text === "string",
      );
      const text = (v: unknown) =>
        typeof v === "string"
          ? v
          : Array.isArray(v) &&
              v.every((p) => record(p) && p.type === "text" && typeof p.text === "string")
            ? v.map((p) => p.text).join("")
            : undefined;
      const inputText = text(i.event.message.content);
      must(inputText !== undefined && hash(inputText) === x.inputSha256);
      const answer = hash(msg.content[0].text),
        stored = messageHash(msg);
      const branch = readActiveTranscriptPathInTransaction(db, s);
      must(
        answer === x.answerSha256 &&
          stored === wireHash &&
          branch.length === first.lineage.length &&
          branch.every(
            (n, j) => n.id === first.lineage[j]!.event && n.parentId === first.lineage[j]!.parent,
          ) &&
          branch.some((n) => n.id === event) &&
          branch.some((n) => n.id === u.event) &&
          branch.some((n) => n.id === x.anchor) &&
          isOpenClawAgentDatabasePathCurrent(db),
      );
      return {
        session: s,
        key: scope.key,
        mainFile: f.identity,
        handle: f.incarnation,
        seq: a.seq,
        event,
        run: readSessionTranscriptRunId(msg),
        answerDigest: answer,
        messageDigest: stored,
        leaf: idx.leaf_event_id,
        inputEvent: u.event,
        inputSeq: u.seq,
        inputDigest: x.inputSha256,
        terminalEntrySha256: hash(node.entry_json),
      };
    },
    { agentId: "qa", path },
    { snapshot: true },
  );
  must(z.found);
  return {
    firstHandle: first.connection,
    firstTx: first.request,
    firstLeaf: first.leaf,
    firstHigh: first.lastSequence,
    read: z.value,
  };
}
async function readJournal(d: EvidenceFile) {
  const size = async () => {
    const s = await d.file.stat({ bigint: true });
    must(
      s.isFile() &&
        s.nlink === 1n &&
        (s.mode & 0o077n) === 0n &&
        String(s.dev) === d.dev &&
        String(s.ino) === d.ino &&
        s.size > 0n &&
        s.size <= 2097152n,
    );
    return Number(s.size);
  };
  await d.file.sync();
  const n = await size(),
    b = Buffer.alloc(n);
  for (let i = 0; i < n;) {
    const r = await d.file.read(b, i, n - i, i);
    must(r.bytesRead > 0);
    i += r.bytesRead;
  }
  must((await size()) >= n && b[n - 1] === 10);
  const rows: EvidenceBytes[] = [];
  let i = 0;
  while (i < n) {
    const e = b.indexOf(10, i);
    must(e >= i && e - i < 32768 && rows.length < 512);
    const bytes = b.subarray(i, e + 1),
      sha256 = hash(bytes);
    rows.push({
      bytes,
      sha256,
      ref: "storage-input-observations.jsonl#L" + (rows.length + 1) + ":sha256:" + sha256,
    });
    i = e + 1;
  }
  return { b, rows };
}
export async function attestControl(
  owners: ControlEvidenceOwners,
  scope: Scope,
  c: CTurn,
  x: ExpectedControl,
  prefix: readonly Frame[],
  prefixSha256: string,
  slots: readonly Warm[],
  signal: AbortSignal,
  inventory: (
    d: EvidenceFile,
    point: "before" | "retained",
    hash?: string,
    prior?: Placement,
  ) => Promise<Placement>,
) {
  signal.throwIfAborted();
  must(
    scope.physical === c.session && sha(x.answerSha256) && sha(x.inputSha256) && sha(prefixSha256),
  );
  must(owners.capture.attempt === scope.attempt);
  const t0 = performance.now(),
    initial = await inventory(owners.journal, "before");
  const first = await readJournal(owners.journal),
    records = first.rows;
  signal.throwIfAborted();
  const terminal = readRetainedControlWire(records, scope.attempt, scope.key, c, x);
  const match = matchControlDecode(prefix, slots, scope.attempt, c, x, terminal.entry),
    a = match.slot.admission;
  must(
    a.mainFile === scope.mainFile &&
      id(a.source) &&
      id(a.generation) &&
      typeof a.actor === "number" &&
      typeof a.request === "number",
  );
  const cut = freshControlAnswer(scope, x, c, terminal.rpc, match.event, match.messageDigest);
  signal.throwIfAborted();
  const proof = {
    ...match.slot.pair,
    attempt: scope.attempt,
    session: c.session,
    run: c.run,
    sendRef: c.sendRef,
    terminalRef: c.terminalRef,
    prefixSha256,
    source: a.source,
    actor: a.actor,
    request: a.request,
    generation: a.generation,
    mainFile: scope.mainFile,
  };
  const value = {
    format: "sr01-control-join-v1",
    ...proof,
    decodedSlot: match.decodedSlot,
    command: match.command,
    terminal,
    cut,
    journalPrefixSha256: hash(first.b),
    journalPrefixBytes: first.b.length,
  };
  const stamp = observe(
    owners.capture,
    "control-storage-join",
    "reader",
    { clock: owners.capture.nodeClock, lo: t0, hi: performance.now() },
    value,
  );
  must(stamp && ref(stamp.ref));
  const kept = await readJournal(owners.journal);
  signal.throwIfAborted();
  must(kept.b.subarray(0, first.b.length).equals(first.b));
  const hit = kept.rows.find((r) => r.ref === stamp.ref);
  must(hit);
  const actual = payload(hit);
  must(
    actual.attempt === scope.attempt &&
      actual.kind === "control-storage-join" &&
      actual.origin === "reader" &&
      JSON.stringify(actual.value) === JSON.stringify(value),
  );
  const placed = await inventory(owners.journal, "retained", hash(kept.b), initial);
  signal.throwIfAborted();
  return {
    ...proof,
    evidence: hit.ref,
    placementRef: placed.evidence,
    decodedSlot: match.decodedSlot,
    commandId: match.command,
    answerEventId: cut.read.event,
    wireEntry: terminal.entry ?? null,
  };
}
