// SR-01 only. Consume real writer records and independent read/calibration. Never estimates commit
// from actor/Gateway reply, later database visibility, current wall clock, or a browser notification.
import { createHash } from "node:crypto";
import { digits, id, must, record, ref, sha, type Frame } from "./storage-gateway-wire.js";
import { observe, type Capture } from "./storage-input-stamp.js";
import type { StoragePlan, StorageWindow } from "./storage-outcome.js";
import type { RecordOwners, EvidenceFile } from "./storage-records.js";
const hash = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");
const T = ["C", "F", "R"] as const;
type Turn = (typeof T)[number];
type Entry = { r: Frame; line: string; ref: string };
type Scope = { attempt: string; session: string; key: string; mainFile: string };
export type AnswerCommitEvidence = {
  commits: NonNullable<StorageWindow["commits"]>;
  omissions: string[];
  support: Partial<Record<Turn, string[]>>;
};
const base = [
  "kind",
  "source",
  "seq",
  "monoNs",
  "attempt",
  "turn",
  "session",
  "run",
  "event",
  "command",
  "digest",
  "actor",
  "request",
  "mainFile",
  "key",
  "readySlot",
];
function slot(line: string, i: number, attempt: string, digests: readonly string[]) {
  must(Buffer.byteLength(line, "utf8") <= 2048 && !line.includes("\n"));
  const r: unknown = JSON.parse(line);
  must(record(r) && r.attempt === attempt && r.seq === i && digits(r.monoNs));
  const ti = T.indexOf(r.turn as Turn);
  must(ti >= 0 && id(r.source) && id(r.event) && id(r.run));
  if (r.kind === "unavailable") {
    must(
      r.source === "unbound" &&
        Object.keys(r).every((k) =>
          ["kind", "attempt", "source", "seq", "monoNs", "turn", "event", "run"].includes(k),
        ),
    );
    return r;
  }
  must(
    [
      "candidate",
      "fresh",
      "native-commit",
      "native-unconfirmed",
      "installed",
      "install-upper-only",
      "end",
    ].includes(String(r.kind)) &&
      id(r.command) &&
      id(r.session) &&
      id(r.key) &&
      r.digest === digests[ti] &&
      sha(r.digest) &&
      typeof r.mainFile === "string" &&
      /^\d+:\d+$/u.test(r.mainFile) &&
      [r.actor, r.request, r.readySlot].every((v) => Number.isSafeInteger(v) && Number(v) >= 0),
  );
  const keys = [...base];
  if ("transaction" in r) {
    must(id(r.transaction));
    keys.push("transaction");
  }
  if ("generation" in r) {
    must(id(r.generation));
    keys.push("generation");
  }
  if (
    ["fresh", "installed", "install-upper-only", "native-unconfirmed", "native-commit"].includes(
      String(r.kind),
    )
  )
    must(id(r.transaction) && id(r.generation));
  if (r.kind === "native-commit") {
    must(digits(r.loNs) && digits(r.hiNs) && BigInt(r.loNs) <= BigInt(r.hiNs));
    keys.push("loNs", "hiNs");
  }
  if (r.kind === "installed") {
    must(
      Number.isSafeInteger(r.nativeSlot) && Number(r.nativeSlot) >= 0 && Number(r.nativeSlot) < i,
    );
    keys.push("nativeSlot");
  }
  if (r.kind === "end") {
    must(
      [0, 1].includes(Number(r.bad)) &&
        [0, 1].includes(Number(r.installed)) &&
        typeof r.installed === "number" &&
        typeof r.bad === "number",
    );
    keys.push("bad", "installed");
  }
  must(Object.keys(r).every((k) => keys.includes(k)));
  return r;
}
async function readPrefix(d: EvidenceFile, max: number) {
  const st = async () => {
    const s = await d.file.stat({ bigint: true });
    must(
      s.isFile() &&
        s.nlink === 1n &&
        (s.mode & 0o077n) === 0n &&
        String(s.dev) === d.dev &&
        String(s.ino) === d.ino &&
        s.size > 0n &&
        s.size <= BigInt(max),
    );
    return Number(s.size);
  };
  const n = await st(),
    b = Buffer.alloc(n);
  for (let i = 0; i < n;) {
    const r = await d.file.read(b, i, n - i, i);
    must(r.bytesRead > 0);
    i += r.bytesRead;
  }
  const final = await st();
  must(final === n && b[b.length - 1] === 10);
  return b;
}
// Use the qualified held mapping for the real source. Reject intersecting/partial coverage
// or an offset interval inverted/unrepresentable on the target clock. No receipt-time fallback.
export function calibrateAnswerBracket(
  source: string,
  loNs: string,
  hiNs: string,
  calibrations: Capture["calibrations"],
) {
  must(digits(loNs) && digits(hiNs) && BigInt(loNs) <= BigInt(hiNs));
  const lower = nativeMs(loNs, false),
    upper = nativeMs(hiNs, true);
  const overlapping = calibrations.filter(
    (c) => c.source === "sr01-native:" + source && c.from <= upper && c.until >= lower,
  );
  must(overlapping.length === 1);
  const c = overlapping[0];
  must(
    ref(c.ref) &&
      c.target &&
      [c.from, c.until, c.offsetMin, c.offsetMax].every(Number.isFinite) &&
      c.from <= lower &&
      upper <= c.until &&
      c.offsetMin <= c.offsetMax,
  );
  // Integer-ms outward rounding also avoids substituting a clock-conversion midpoint.
  const lo = Math.floor(lower + c.offsetMin),
    hi = Math.ceil(upper + c.offsetMax);
  must(Number.isSafeInteger(lo) && Number.isSafeInteger(hi) && hi - lo >= upper - lower);
  return { clock: c.target, lo, hi, evidence: c.ref };
}
// A conservative millisecond enclosure ONLY for retaining the native source record; projection
// uses an independently qualified cover for both raw bounds. Never round either bound inward.
function nativeMs(ns: string, up: boolean) {
  const n = BigInt(ns),
    v = Number((n + (up ? 999999n : 0n)) / 1000000n);
  must(Number.isSafeInteger(v));
  return v;
}
export function answerCommitFeed(attempt: string, digests: readonly string[], capture: Capture) {
  must(
    capture.attempt === attempt &&
      digests.length === 3 &&
      new Set(digests).size === 3 &&
      digests.every(sha),
  );
  const rows: Entry[] = [],
    hashing = createHash("sha256");
  let lost = false,
    sealed = false,
    sealRef: string | undefined;
  const rawJournal = new Map<string, string>();
  const keep = (kind: string, source: string, lo: string, hi: string, value: unknown) => {
    // Native domain; no capture-clock conversion by this helper. Raw exact ns are inside value.
    const interval = {
      clock: "sr01-native:" + source,
      lo: nativeMs(lo, false),
      hi: nativeMs(hi, true),
    };
    const body = {
      attempt,
      kind,
      origin: "writer" as const,
      native: interval,
      mapped: interval,
      follows: [],
      value,
    };
    const r = capture.retain(body);
    must(r && ref(r));
    rawJournal.set(r, JSON.stringify(body) + "\n");
    return r;
  };
  return {
    row(i: unknown, line: unknown) {
      if (lost) return;
      try {
        must(!sealed && typeof line === "string" && i === rows.length && rows.length < 32);
        const r = slot(line, rows.length, attempt, digests);
        const owner = String(r.source),
          ns = String(r.monoNs);
        const rawRef = keep(
          "answer-writer-slot",
          owner,
          String(r.loNs ?? ns),
          String(r.hiNs ?? ns),
          { slot: i, raw: line },
        );
        rows.push({ r, line, ref: rawRef });
        hashing.update(line + "\n");
      } catch {
        lost = true;
      }
    },
    seal(m: Frame) {
      if (sealed) {
        lost = true;
        return;
      }
      sealed = true;
      try {
        must(
          !lost &&
            m.complete === true &&
            m.count === rows.length &&
            m.sha256 === hashing.digest("hex"),
        );
        const t = performance.now();
        const s = observe(
          capture,
          "answer-writer-drain",
          "controller",
          { clock: capture.nodeClock, lo: t, hi: t },
          { count: rows.length, packetSha256: m.sha256 },
        );
        must(s && ref(s.ref));
        sealRef = s.ref;
      } catch {
        lost = true;
      }
    },
    async project(p: {
      plan: StoragePlan;
      w: StorageWindow;
      scope: Scope;
      journal: EvidenceFile;
      fFile: EvidenceFile;
      fSha256: string;
      closed: boolean;
      signal: AbortSignal;
      owners: Pick<RecordOwners, "physical">;
      calibrations: Capture["calibrations"];
      retained: (file: EvidenceFile, sha256: string) => Promise<string>;
    }): Promise<AnswerCommitEvidence> {
      const result: AnswerCommitEvidence = { commits: {}, omissions: [], support: {} };
      try {
        p.signal.throwIfAborted();
        must(
          p.closed &&
            sealed &&
            !lost &&
            sealRef &&
            p.scope.attempt === attempt &&
            p.plan.attempt === attempt &&
            p.plan.session === p.scope.session &&
            T.every((t, i) => p.plan.turns[t].answer === digests[i]) &&
            sha(p.fSha256),
        );
        await p.journal.file.sync();
        const jb = await readPrefix(p.journal, 2097152),
          fb = await readPrefix(p.fFile, 128 * 2049);
        must(hash(fb) === p.fSha256);
        const locs = new Map<string, string>();
        let start = 0,
          index = 0;
        while (start < jb.length) {
          const end = jb.indexOf(10, start);
          must(end >= start && end - start <= 32768 && ++index <= 1024);
          const bytes = jb.subarray(start, end + 1);
          locs.set(
            "storage-input-observations.jsonl#L" + index + ":sha256:" + hash(bytes),
            bytes.toString("utf8"),
          );
          start = end + 1;
        }
        for (const [r, raw] of rawJournal) must(locs.get(r) === raw);
        const drain = JSON.parse(locs.get(sealRef) ?? "null");
        must(
          drain?.kind === "answer-writer-drain" &&
            drain.attempt === attempt &&
            drain.value?.count === rows.length &&
            drain.value.packetSha256 === hash(rows.map((x) => x.line + "\n").join("")),
        );
        const inventory = await p.retained(p.journal, hash(jb));
        p.signal.throwIfAborted();
        must(ref(inventory));
        const readyLines = fb.toString("utf8").slice(0, -1).split("\n");
        for (const t of T) {
          try {
            const run = p.plan.turns[t].run,
              send = p.w.chat[t]?.send,
              raw = rows.filter((x) => x.r.turn === t);
            must(
              send?.attempt === attempt &&
                send.origin === "wire" &&
                send.session === p.scope.session &&
                send.run === run &&
                send.requestKey === p.plan.turns[t].requestKey,
            );
            // Reject multiple candidate writes even if content or event keys happen to match.
            if (raw.some((x) => x.r.kind === "install-upper-only")) {
              result.omissions.push(
                t + ":postcommit upper bound only; not a timestamp for scoring",
              );
              result.support[t] = raw.map((x) => x.ref);
              continue;
            }
            const kinds = ["candidate", "fresh", "native-commit", "installed", "end"] as const;
            must(raw.length === kinds.length && kinds.every((k, i) => raw[i].r.kind === k));
            const [q, a, n, i, e] = raw;
            const same = (x: Frame, y: Frame, keys: readonly string[]) =>
              keys.every((k) => x[k] === y[k]);
            must(
              raw.every((x) =>
                same(q.r, x.r, [
                  "attempt",
                  "session",
                  "run",
                  "key",
                  "event",
                  "command",
                  "digest",
                  "mainFile",
                  "source",
                  "readySlot",
                  "actor",
                  "request",
                ]),
              ) &&
                [n, i, e].every((x) => same(a.r, x.r, ["transaction", "generation"])) &&
                q.r.key === p.scope.key &&
                n.r.session === p.scope.session &&
                n.r.run === run &&
                n.r.mainFile === p.scope.mainFile &&
                n.r.digest === p.plan.turns[t].answer &&
                i.r.nativeSlot === n.r.seq &&
                e.r.installed === 1 &&
                e.r.bad === 0 &&
                typeof n.r.event === "string",
            );
            const early = BigInt(String(n.r.loNs)),
              late = BigInt(String(n.r.hiNs));
            must(
              BigInt(String(q.r.monoNs)) <= BigInt(String(a.r.monoNs)) &&
                BigInt(String(a.r.monoNs)) <= early &&
                early <= late &&
                late <= BigInt(String(n.r.monoNs)) &&
                BigInt(String(n.r.monoNs)) <= BigInt(String(i.r.monoNs)) &&
                BigInt(String(i.r.monoNs)) <= BigInt(String(e.r.monoNs)),
            );
            const rs = Number(q.r.readySlot),
              r = JSON.parse(readyLines[rs] ?? "null");
            must(
              r?.kind === "ready" &&
                r.attempt === attempt &&
                r.source === q.r.source &&
                r.seq === rs &&
                ["shared-host", "thread"].includes(r.role) &&
                Number.isSafeInteger(r.pid) &&
                Number.isSafeInteger(r.tid) &&
                digits(r.taskBirth) &&
                digits(r.processBirth) &&
                id(r.boot),
            );
            const readyRef = "sha256:" + p.fSha256 + "#slot=" + rs;
            const file = p.owners.physical({
              attempt,
              sourceRef: n.ref,
              mainFile: p.scope.mainFile,
              session: p.scope.session,
              agentKey: p.scope.key,
              writerGeneration: String(a.r.generation),
            });
            must(
              file?.attempt === attempt &&
                file.sourceRef === n.ref &&
                file.mainFile === p.scope.mainFile &&
                file.session === p.scope.session &&
                file.agentKey === p.scope.key &&
                file.writerGeneration === a.r.generation &&
                file.store === p.plan.store &&
                file.branch === p.plan.branch &&
                ref(file.evidence),
            );
            const reads = (
              t === "C"
                ? [p.w.reads.control]
                : t === "R"
                  ? [p.w.reads.final]
                  : [p.w.reads.fault, p.w.reads.preReturn, p.w.reads.final]
            ).filter((v) => v !== undefined);
            const boundReads = reads.filter((read) => {
              if (
                read.origin !== "reader" ||
                read.attempt !== attempt ||
                !read.tx ||
                !ref(read.ref) ||
                !read.complete ||
                !read.activeBranch ||
                read.store !== file.store ||
                read.session !== p.scope.session ||
                read.branch !== file.branch ||
                !read.lineage.includes(p.plan.anchor)
              )
                return false;
              const matches = read.rows.filter(
                (row) => row.kind === "assistant" && row.run === run,
              );
              return (
                matches.length === 1 &&
                matches[0].key === n.r.event &&
                matches[0].digest === q.r.digest &&
                read.lineage.includes(matches[0].key)
              );
            });
            must(boundReads.length > 0);
            const c = calibrateAnswerBracket(
              r.source,
              String(n.r.loNs),
              String(n.r.hiNs),
              p.calibrations,
            );
            result.commits[t] = {
              attempt,
              origin: "writer",
              ref: n.ref,
              clock: c.clock,
              lo: c.lo,
              hi: c.hi,
              session: p.scope.session,
              run,
              store: file.store,
              key: n.r.event,
            }; // NO invented follows edge or point timestamp
            result.support[t] = [
              ...raw.map((x) => x.ref),
              readyRef,
              file.evidence,
              c.evidence,
              ...boundReads.map((read) => read.ref),
              sealRef,
              inventory,
            ];
          } catch {
            result.omissions.push(
              t +
                ":no unique installed, calibrated native COMMIT for the independently keyed answer",
            );
          }
        }
      } catch {
        result.omissions.push("capture unsealed, lost, unqualified or not independently retained");
      }
      return result;
    },
  };
}
