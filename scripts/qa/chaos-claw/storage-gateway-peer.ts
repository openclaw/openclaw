import { createHash } from "node:crypto";
import { closeSync, fstatSync, readFileSync, readlinkSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { isMainThread } from "node:worker_threads";
import { onTrustedInternalDiagnosticEvent } from "../../../src/infra/diagnostic-events.js";
import { srAnswerOpen } from "../../../src/infra/sqlite-append-witness.js";
import { observeExisting } from "./storage-control-evidence.js";
import {
  defer,
  digits,
  id,
  lifetime,
  must,
  now,
  record,
  ref,
  sha,
  wire,
  type Frame,
} from "./storage-gateway-wire.js";
import { armStorageEvidence, type Placement, type RetentionQuery } from "./storage-records.js";

export function peerIdentity() {
  const stat = readFileSync("/proc/self/stat", "utf8");
  const birth = stat
    .slice(stat.lastIndexOf(") ") + 2)
    .trim()
    .split(/\s+/u)[19];
  must(digits(birth));
  return {
    pid: process.pid,
    ppid: process.ppid,
    birth,
    boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    pidNs: readlinkSync("/proc/self/ns/pid"),
    mntNs: readlinkSync("/proc/self/ns/mnt"),
    timeNs: readlinkSync("/proc/self/ns/time"),
  };
}
const safeCall = (v: unknown): v is string =>
  typeof v === "string" && /^call_[\w-]{1,59}\|fc_[\w-]{1,61}$/u.test(v);
const phases = new Set([
  "chat.send.response",
  "chat.send.detail.persist.stage",
  "chat.send.detail.persist.transcript",
]);
export function storagePhase(e: unknown, session: string) {
  if (
    !record(e) ||
    e.type !== "diagnostic.phase.completed" ||
    typeof e.name !== "string" ||
    !phases.has(e.name) ||
    !record(e.details) ||
    e.details.stage !== "request" ||
    e.details.sessionId !== session ||
    !id(e.details.runId) ||
    !Number.isSafeInteger(e.seq) ||
    !Number.isFinite(e.ts) ||
    !Number.isFinite(e.startedAt) ||
    !Number.isFinite(e.endedAt) ||
    !Number.isFinite(e.durationMs)
  )
    return;
  return {
    name: e.name,
    seq: e.seq,
    ts: e.ts,
    stage: "request",
    session,
    run: e.details.runId,
    startedAt: e.startedAt,
    endedAt: e.endedAt,
    durationMs: e.durationMs,
    receivedNs: String(now()),
  }; // reported request interval; NOT a commit or an ACK
}
type Arm = Awaited<ReturnType<typeof armStorageEvidence>>;
export function attachStoragePeer(http: unknown) {
  must(
    isMainThread &&
      record(http) &&
      id(http.invocation) &&
      id(http.nonce) &&
      http.parentPid === process.ppid,
  );
  const attempt = http.invocation,
    nonce = http.nonce,
    who = peerIdentity();
  must(fstatSync(4).isSocket() && fstatSync(5).isFile());
  const socket = new Socket({ fd: 4, readable: true, writable: true }),
    ac = new AbortController();
  let state = "hello",
    live: Arm | undefined,
    file: FileHandle | undefined,
    inherited = true;
  let opening: Promise<void> | undefined,
    ending: Promise<void> | undefined,
    settling: Promise<void> | undefined;
  let feed: ReturnType<typeof srAnswerOpen> | undefined,
    timer: ReturnType<typeof setInterval> | undefined,
    index = 0,
    sendFailed = false;
  let sending: Promise<void> = Promise.resolve();
  const packet = createHash("sha256");
  function pump() {
    try {
      while (feed && index < 32) {
        const line = feed.raw(index);
        if (!line) break;
        const slot = index++;
        packet.update(line + "\n");
        sending = sending
          .then(() => send("answer-slot", { slot, line }))
          .catch(() => {
            sendFailed = true;
          });
      }
    } catch {
      sendFailed = true;
    }
  }
  function stopAnswers() {
    if (timer) clearInterval(timer);
    timer = undefined;
    const result = feed?.close();
    return result;
  }
  let unlisten: (() => void) | undefined,
    cancelTimer: (() => void) | undefined,
    phaseCount = 0,
    phaseLost = false;
  let controlRun: string | undefined,
    horizon: bigint | undefined,
    admitted: Placement | undefined,
    retained: ReturnType<typeof defer<Placement>> | undefined;
  const check = () => {
    ac.signal.throwIfAborted();
    must(horizon !== undefined && now() < horizon);
  };
  const closeFd = () => {
    if (inherited) {
      inherited = false;
      closeSync(5);
    }
  };
  const closeFile = async () => {
    const f = file;
    if (f) {
      file = undefined;
      await f.close();
    }
  };
  function stop() {
    if (state === "closed" || state === "lost") return;
    state = "lost";
    stopAnswers();
    feed = undefined;
    ac.abort();
    retained?.reject(new Error("SR-01 lost"));
    unlisten?.();
    unlisten = undefined;
    cancelTimer?.();
    stream.drop();
    // Do not close an fd against live writer I/O. If no join is available the owning Gateway
    // teardown is required (parent reports unknown on link loss, never invents a drain).
    settling ??= (async () => {
      await opening?.catch(() => {});
      if (live) {
        await live.finishSeal().catch(() => {});
        if (!(await live.joinWriterIO())) return;
      }
      await ending?.catch(() => {});
      await closeFile();
      closeFd();
    })().catch(() => {});
  }
  const stream = wire(socket, attempt, receive, stop);
  const send = (kind: string, f: Frame = {}) => stream.send(kind, f);
  function watch(p: Promise<unknown>) {
    void p.catch(stop);
  }
  async function arm(m: Frame) {
    must(record(m.plan) && record(m.before) && record(m.before.query));
    const v = m.plan,
      q = m.before.query;
    must(
      v.attempt === attempt &&
        id(v.session) &&
        v.nonce === nonce &&
        v.account === "default" &&
        v.room === "qa-storage-" + attempt &&
        sha(v.controlAnswerDigest) &&
        safeCall(v.call) &&
        typeof v.mainFile === "string" &&
        /^\d+:\d+$/u.test(v.mainFile) &&
        digits(q.dev) &&
        digits(q.ino) &&
        m.timeNs === who.timeNs &&
        digits(m.endNs) &&
        typeof m.observePhases === "boolean",
    );
    horizon = BigInt(m.endNs);
    cancelTimer = lifetime(m.endNs, stop);
    check();
    admitted = m.before as unknown as Placement;
    const inheritedStat = fstatSync(5, { bigint: true });
    must(
      inheritedStat.isFile() &&
        inheritedStat.nlink === 1n &&
        inheritedStat.size === 0n &&
        (inheritedStat.mode & 0o077n) === 0n &&
        String(inheritedStat.dev) === q.dev &&
        String(inheritedStat.ino) === q.ino,
    );
    // Fixed Linux procfd for this inherited open file; never receive a path. Open WITHOUT truncation.
    file = await open("/proc/self/fd/5", "r+");
    const st = await file.stat({ bigint: true });
    must(st.isFile() && st.dev === inheritedStat.dev && st.ino === inheritedStat.ino);
    closeFd();
    check();
    const session = v.session;
    let existing: Frame | undefined;
    if (Object.hasOwn(m, "existing")) {
      must(
        record(m.existing) &&
          id(m.existing.key) &&
          m.existing.key.startsWith("agent:qa:") &&
          id(m.existing.anchor),
      );
      const cut = observeExisting(
        { attempt, agent: "qa", key: m.existing.key, physical: session, mainFile: v.mainFile },
        m.existing.anchor,
      );
      existing = {
        agent: cut.agent,
        key: cut.key,
        physical: cut.physical,
        mainFile: cut.mainFile,
        leaf: cut.leaf,
        high: cut.high,
        connection: cut.connection,
        tx: cut.tx,
        anchor: m.existing.anchor,
        anchorSeq: cut.anchorSeq,
        anchorDigest: cut.anchorDigest,
      };
      check(); // never return local DB path
    }
    if (m.observePhases) {
      unlisten = onTrustedInternalDiagnosticEvent(
        (event, metadata) => {
          if (!metadata.trusted || phaseLost) return;
          const r = storagePhase(event, session);
          if (!r) return;
          if (++phaseCount > 18) {
            phaseLost = true;
            watch(send("phase-loss"));
            return;
          }
          watch(send("phase", { row: r }));
        },
        { includeTrusted: ["diagnostic.phase.completed"] },
        { includePrivateData: false },
      );
    }
    const owner = {
      retention: async (x: RetentionQuery) => {
        check();
        if (x.point === "before") return admitted;
        must(state === "finishing" && sha(x.sha256) && !retained);
        retained = defer<Placement>();
        await send("digest", { query: x });
        return retained.promise;
      },
    };
    live = await armStorageEvidence(
      {
        plan: {
          attempt,
          session,
          nonce,
          account: "default",
          room: v.room as string,
          call: v.call,
          mainFile: v.mainFile,
          controlAnswerDigest: v.controlAnswerDigest,
        },
        file,
        sink: { dev: q.dev, ino: q.ino },
        signal: ac.signal,
      },
      owner,
    );
    check();
    if (m.answers !== undefined) {
      must(
        record(m.existing) &&
          id(m.existing.key) &&
          Array.isArray(m.answers) &&
          m.answers.length === 3 &&
          m.answers.every(sha),
      );
      feed = srAnswerOpen(
        {
          attempt,
          session,
          nonce,
          account: "default",
          room: v.room as string,
          call: v.call,
          mainFile: v.mainFile,
          controlAnswerDigest: v.controlAnswerDigest,
        },
        m.existing.key,
        m.answers,
      );
      timer = setInterval(pump, 15);
      timer.unref();
    }
    state = "armed";
    await send("armed", {
      session,
      mainFile: v.mainFile,
      phases: m.observePhases,
      ...(feed && { answers: true }),
      ...(existing && { existing }),
    });
  }
  const slots = () => {
    must(live);
    const rows = live
      .readiness()
      .filter(
        (r) =>
          controlRun &&
          r.decoded?.run === controlRun &&
          Number.isSafeInteger(r.admission.controlSlot),
      );
    must(rows.length <= 64);
    return rows.map((r) => {
      const a = r.admission,
        b = r.identity;
      must(
        a.kind === "control-admitted" &&
          b.kind === "ready" &&
          a.attempt === attempt &&
          b.attempt === attempt &&
          a.source === b.source &&
          Number.isSafeInteger(a.seq) &&
          Number.isSafeInteger(b.seq),
      );
      return { admission: a.seq, identity: b.seq };
    });
  };
  async function ready() {
    let rows = slots();
    while (!rows.length) {
      check();
      await delay(15, undefined, { signal: ac.signal });
      rows = slots();
    }
    check();
    state = "offered";
    await send("candidates", { slots: rows });
  }
  async function finish() {
    must(live);
    const seal = await live.finishSeal();
    const joined = await live.joinWriterIO();
    check();
    must(joined && seal.byteLength <= 2048);
    await closeFile();
    check();
    state = "sealed";
    await send("seal", { b64: Buffer.from(seal).toString("base64"), joined: true });
  }
  function receive(m: Frame) {
    if (state === "hello" && m.kind === "arm") {
      state = "arming";
      opening = arm(m);
      watch(opening);
      return;
    }
    check();
    if (state === "armed" && m.kind === "after-C") {
      must(id(m.run));
      controlRun = m.run;
      state = "waiting-C";
      watch(ready());
      return;
    }
    if (state === "offered" && m.kind === "select") {
      must(slots().some((s) => s.admission === m.admission && s.identity === m.identity));
      state = "ready-F";
      watch(send("ready-F", { admission: m.admission, identity: m.identity }));
      return;
    }
    if (state === "ready-F" && m.kind === "finish") {
      state = "finishing";
      ending = finish();
      watch(ending);
      return;
    }
    if (state === "finishing" && m.kind === "placement" && retained && record(m.fact)) {
      const d = retained;
      retained = undefined;
      d.resolve(m.fact as unknown as Placement);
      return;
    }
    if (state === "sealed" && m.kind === "close") {
      unlisten?.();
      unlisten = undefined;
      state = "closing";
      watch(
        (async () => {
          if (feed) {
            const cut = stopAnswers();
            pump();
            await sending;
            check();
            await send("answer-seal", {
              count: index,
              sha256: packet.digest("hex"),
              complete: !!cut?.complete && cut.count === index && !sendFailed,
            });
            feed = undefined;
          }
          await send("closed", { phaseCount: Math.min(phaseCount, 18), phaseLost, joined: true });
        })().then(() => {
          cancelTimer?.();
          state = "closed";
          stream.end();
        }),
      );
      return;
    }
    throw new Error("unexpected SR-01 command");
  }
  watch(send("hello", { who }));
}
