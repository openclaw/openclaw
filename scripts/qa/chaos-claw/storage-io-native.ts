// SR-01, original completed F writer only. Post-relief projection; no I/O or readiness gate.
import type { StorageIoCapture } from "./storage-io.js";
import type { Stamp, StoragePlan } from "./storage-outcome.js";
import { isIssuedFNativeReport, type StorageRecords } from "./storage-records.js";

export type ExternalStorageIo = Pick<StorageIoCapture, "scope" | "trace">;
type Native = Omit<StorageIoCapture, keyof ExternalStorageIo>;
type Leaf = StorageRecords["native"][number];
type Base = {
  failedLeaveRefs: string[];
  laterNonRollbackLeaveRefs: string[];
  successfulCommitRefs: string[];
  reconcileRef: string;
  returnRef: string;
  reply: string;
  retainedSettlement: string;
  hostOutcome: string;
  returnedOutcome: string;
};
export type FSettlement = Base &
  (
    | {
        kind: "explicit-outer-rollback" | "owner-observed-auto-rollback";
        // Source attestation only. These do not carry a filesystem, volume or I/O identity.
        rollback: {
          confirmation: Stamp;
          source: string;
          commandId: string;
          eventId: string;
          transaction: string;
          failedLeaveRef?: string;
          recoveryRef: string;
          rollbackEnterRef?: string;
          rollbackLeaveRef?: string;
        };
      }
    | {
        kind:
          | "committed"
          | "committed-with-failure"
          | "committed-with-publication-failure"
          | "error-only"
          | "unknown";
      }
  );
export type FIoHandoff = (
  | { capture: StorageIoCapture; settlement: FSettlement }
  | { omitted: string; settlement?: FSettlement }
) & { sources: readonly string[] };
const ops = new Set([
  "insert-run",
  "insert-all",
  "insert-iterate",
  "insert-advance",
  "commit",
  "rollback",
]);
const digest = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/u.test(x);
const nonempty = (x: unknown): x is string =>
  typeof x === "string" && x.length > 0 && x.length <= 512;
const integer = (x: unknown): x is number =>
  typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
class Missing extends Error {}
function need(v: unknown, reason: string): asserts v {
  if (!v) throw new Missing(reason);
}
function single<T>(items: readonly T[], name: string) {
  need(items.length === 1, "missing-or-competing-" + name);
  return items[0]!;
}
function stamp(s: Stamp | undefined, ref: string, attempt: string, clock: string): Stamp {
  need(
    s?.origin === "writer" &&
      s.ref === ref &&
      s.attempt === attempt &&
      s.clock === clock &&
      nonempty(s.clock) &&
      Number.isFinite(s.lo) &&
      Number.isFinite(s.hi) &&
      s.lo <= s.hi,
    "uncalibrated-or-misbound-writer-stamp",
  );
  return { origin: "writer", ref: s.ref, attempt: s.attempt, clock: s.clock, lo: s.lo, hi: s.hi }; // never invent follows
}
function settlement(
  n: Native,
  facts: { enters: Leaf[]; leaves: Leaf[]; recover: Leaf[]; end: Leaf; link: Leaf; back: Leaf },
): FSettlement {
  const { enters, leaves, recover, end, link, back } = facts,
    g = n.grant;
  const errors = leaves.filter((r) => r.result === "threw"),
    first = errors.length === 1 ? errors[0] : undefined;
  const later = errors.length
    ? leaves.filter((r) => r.op !== "rollback" && errors.some((f) => f.slot < r.slot))
    : [];
  const okCommit = leaves.filter((r) => r.op === "commit" && r.result === "ok");
  const refs: Base = {
    failedLeaveRefs: errors.map((x) => x.ref),
    laterNonRollbackLeaveRefs: later.map((x) => x.ref),
    successfulCommitRefs: okCommit.map((x) => x.ref),
    reconcileRef: link.ref,
    returnRef: back.ref,
    reply: link.reply!,
    retainedSettlement: link.native!,
    hostOutcome: link.outcome!,
    returnedOutcome: back.outcome!,
  };
  const commitForms = ["committed", "committed-with-failure", "committed-with-publication-failure"];
  if (
    link.native === "completed" &&
    commitForms.includes(link.outcome!) &&
    commitForms.includes(back.outcome!) &&
    (link.reply === "committed" || link.reply === "threw") &&
    recover.length === 0 &&
    okCommit.length === 1 &&
    errors.length === 0
  ) {
    const states = [link.outcome, back.outcome];
    return {
      ...refs,
      kind: states.includes("committed-with-publication-failure")
        ? "committed-with-publication-failure"
        : states.includes("committed-with-failure") || link.reply === "threw"
          ? "committed-with-failure"
          : "committed",
    };
  }
  const r = recover.length === 1 ? recover[0] : undefined;
  const pair = enters.filter((x) => x.op === "rollback"),
    undone = leaves.filter((x) => x.op === "rollback");
  const failedEnter = first && enters.find((x) => x.bracket === first.bracket);
  // Which native failure, if any, can be joined to this rollback? Distinct from whether the
  // transaction itself rolled back. Do not select a failure across an overlap or successful retry.
  const uniqueFail =
    first &&
    failedEnter &&
    first.op !== "rollback" &&
    leaves.every((x) => x === first || x.op === "rollback" || x.slot < failedEnter.slot)
      ? first
      : undefined;
  if (
    r &&
    okCommit.length === 0 &&
    r.slot < end.slot &&
    r.source === g.source &&
    r.transaction === g.transaction &&
    r.command === g.command &&
    link.native === "completed" &&
    link.reply === "rolled-back" &&
    link.outcome === "rolled-back" &&
    back.outcome === "rolled-back"
  ) {
    // Do not upgrade a missing/uncalibrated recovery marker to a timestamp.
    let confirmation: Stamp | undefined;
    if (r.stamp)
      try {
        confirmation = stamp(r.stamp, r.ref, g.attempt, g.clock);
      } catch {
        /* unknown */
      }
    if (confirmation) {
      const why = {
        confirmation,
        source: g.source,
        commandId: g.command,
        eventId: g.event,
        transaction: g.transaction,
        ...(uniqueFail && { failedLeaveRef: uniqueFail.ref }),
        recoveryRef: r.ref,
      };
      if (
        r.outcome === "rollback" &&
        pair.length === 1 &&
        undone.length === 1 &&
        undone[0]!.result === "ok" &&
        leaves.every((x) => x.op === "rollback" || x.slot < pair[0]!.slot) &&
        undone[0]!.slot < r.slot
      )
        return {
          ...refs,
          kind: "explicit-outer-rollback",
          rollback: { ...why, rollbackEnterRef: pair[0]!.ref, rollbackLeaveRef: undone[0]!.ref },
        };
      if (
        r.outcome === "auto-rollback" &&
        !pair.length &&
        !enters.some((x) => x.op === "commit") &&
        leaves.every((x) => x.slot < r.slot)
      )
        return { ...refs, kind: "owner-observed-auto-rollback", rollback: why };
    }
  }
  return {
    ...refs,
    kind:
      link.native === "unknown" ||
      link.outcome === "unknown" ||
      back.outcome === "unknown" ||
      recover.some((x) => x.outcome === "unknown") ||
      commitForms.includes(link.outcome!) ||
      okCommit.length
        ? "unknown"
        : errors.length
          ? "error-only"
          : "unknown",
  };
}

/** Trusted input: original openStorageRecords().report() AFTER attachFinishedWriter completed, not workload JSON.
 * Call after relief with the controller's separately retained scope and trace. No waits or side effects. */
type FBinding = Pick<StoragePlan, "attempt" | "session" | "store" | "call"> & {
  turns: { F: { run: string } };
};
export function bridgeFStorageIo(
  plan: FBinding,
  r: StorageRecords,
  external?: ExternalStorageIo,
): FIoHandoff {
  const sources = new Set<string>();
  let observed: FSettlement | undefined;
  try {
    need(isIssuedFNativeReport(r), "not-the-original-completed-F-report");
    const f = r.fNativeCustody,
      a = r.window.append,
      d = r.window.decodedAppend,
      t = r.window.toolReturn;
    need(
      f &&
        digest(f.fileSha256) &&
        digest(f.sealSha256) &&
        f.fileSha256 !== f.sealSha256 &&
        integer(f.count) &&
        f.count > 0 &&
        f.count <= 128 &&
        integer(f.bytes) &&
        f.bytes > 0 &&
        f.bytes <= 128 * 2049 &&
        Array.isArray(f.slots) &&
        f.slots.length <= f.count &&
        [f.fileSha256, f.sealSha256].every((h) => r.evidence.includes("sha256:" + h)) &&
        !r.omissions.some((x) => x.startsWith("writer:")),
      "missing-or-incomplete-F-finish",
    );
    sources.add("sha256:" + f.fileSha256);
    sources.add("sha256:" + f.sealSha256);
    need(
      a &&
        d &&
        t &&
        a.attempt === plan.attempt &&
        d.attempt === plan.attempt &&
        t.attempt === plan.attempt &&
        a.store === plan.store &&
        a.method === "session.actor.appendToolResult" &&
        a.session === plan.session &&
        a.run === plan.turns.F.run &&
        a.call === plan.call &&
        [d, t].every(
          (x) =>
            x.session === a.session &&
            x.run === a.run &&
            x.call === a.call &&
            x.receiverId === a.receiverId,
        ) &&
        nonempty(a.receiverId) &&
        nonempty(a.commandId) &&
        nonempty(a.eventId) &&
        a.commandId === d.commandId &&
        a.eventId === d.eventId &&
        a.source !== d.source &&
        t.source === a.source &&
        t.occurrenceRef === a.toolReturnRef &&
        d.toolReturnRef === a.toolReturnRef &&
        /^sha256:[a-f0-9]{64}:\d+$/u.test(a.toolReturnRef) &&
        t.digest === a.returnDigest &&
        d.returnDigest === a.returnDigest &&
        t.expectedAppendDigest === a.appendDigest &&
        d.appendDigest === a.appendDigest &&
        d.wireSha256 === a.wireSha256 &&
        [a.returnDigest, a.appendDigest, a.wireSha256].every(digest) &&
        (t.storageForm === "already-bound"
          ? t.digest === a.appendDigest
          : t.storageForm === "add-run-id" && t.digest !== a.appendDigest),
      "unbound-F-tool-return/append",
    );
    const fileRef = (i: number) => "sha256:" + f.fileSha256 + "#slot=" + i;
    const locate = (s: Stamp) => {
      const start = "sha256:" + f.fileSha256 + "#slot=";
      need(s.ref.startsWith(start), "foreign-slot-ref");
      const i = Number(s.ref.slice(start.length));
      need(integer(i) && i < f.count && s.ref === fileRef(i), "invalid-slot-ref");
      return i;
    };
    const hostSlot = locate(a),
      dcSlot = locate(d),
      tSlot = locate(t);
    need(
      tSlot < hostSlot &&
        hostSlot < dcSlot &&
        a.source !== d.source &&
        t.occurrenceRef.endsWith(":" + tSlot),
      "crossed-host-worker-order",
    );
    // Native observations have their own calibrated clock and owner; do not infer
    // settlement or a failed operation from an external trace, or require R for F.
    const clock = a.clock;
    stamp(a, a.ref, plan.attempt, clock);
    stamp(d, d.ref, plan.attempt, clock);
    stamp(t, t.ref, plan.attempt, clock);
    for (const x of [a.ref, d.ref, t.ref]) sources.add(x);
    const critical = new Set([
      "decoded",
      "admitted",
      "outer",
      "native-enter",
      "native-leave",
      "outer-recovery",
      "execute-end",
      "host-reconcile",
      "host-return",
    ]);
    const rows = r.native.filter(
      (x) => critical.has(x.kind) || (x.kind === "ready" && x.source === d.source),
    );
    need(
      rows.length === f.slots.length &&
        new Set(rows.map((x) => x.slot)).size === rows.length &&
        new Set(f.slots.map((x) => x.i)).size === f.slots.length,
      "incomplete-native-inventory",
    );
    for (let j = 0; j < rows.length; j++) {
      const x = rows[j]!,
        i = f.slots[j]!;
      need(
        integer(i.i) &&
          i.i < f.count &&
          i.i === x.slot &&
          i.k === x.kind &&
          x.ref === fileRef(i.i) &&
          (!j || rows[j - 1]!.slot < x.slot),
        "slot-inventory-drift",
      );
      if (x.kind !== "ready")
        need(
          x.command === a.commandId &&
            x.source === (x.kind.startsWith("host-") ? a.source : d.source),
          "competing-writer-or-command",
        );
      sources.add(x.ref);
    }
    const get = (k: string) =>
      single(
        rows.filter((x) => x.kind === k),
        k,
      );
    const leafStamp = (x: Leaf) => stamp(x.stamp, x.ref, plan.attempt, clock);
    const ready = get("ready"),
      dec = get("decoded"),
      outer = get("outer"),
      grant = get("admitted"),
      end = get("execute-end"),
      link = get("host-reconcile"),
      back = get("host-return");
    need(
      (ready.role === "thread" || ready.role === "shared-host") &&
        integer(ready.pid) &&
        ready.pid > 0 &&
        integer(ready.tid) &&
        ready.tid > 0 &&
        nonempty(ready.boot) &&
        typeof ready.pidNs === "string" &&
        /^pid:\[\d+\]$/u.test(ready.pidNs) &&
        typeof ready.mountNs === "string" &&
        /^mnt:\[\d+\]$/u.test(ready.mountNs) &&
        typeof ready.processBirth === "string" &&
        /^\d+$/u.test(ready.processBirth) &&
        typeof ready.taskBirth === "string" &&
        /^\d+$/u.test(ready.taskBirth),
      "missing-native-task-identity",
    );
    const ds = leafStamp(dec);
    need(
      dec.slot === dcSlot &&
        ds.ref === d.ref &&
        ds.lo === d.lo &&
        ds.hi === d.hi &&
        integer(dec.actor) &&
        integer(dec.request) &&
        dec.event === d.eventId &&
        grant.event === a.eventId &&
        back.event === a.eventId &&
        integer(grant.actor) &&
        integer(grant.request) &&
        nonempty(grant.command) &&
        grant.command === a.commandId &&
        dec.actor === grant.actor &&
        dec.request === grant.request &&
        end.actor === dec.actor &&
        end.request === dec.request &&
        grant.openedRole === "main" &&
        typeof grant.mainFile === "string" &&
        /^\d+:\d+$/u.test(grant.mainFile) &&
        (nonempty(grant.generation) || integer(grant.generation)) &&
        nonempty(grant.transaction) &&
        outer.transaction === grant.transaction,
      "decoded/grant/file-generation-mismatch",
    );
    need(
      ready.slot < hostSlot &&
        dec.slot < outer.slot &&
        outer.slot < grant.slot &&
        grant.slot < end.slot &&
        end.slot < link.slot &&
        link.slot < back.slot &&
        nonempty(link.reply) &&
        nonempty(link.outcome) &&
        nonempty(link.native) &&
        nonempty(back.outcome),
      "incomplete-command-lifetime",
    );
    const n: Native = {
      ready: {
        ...leafStamp(ready),
        source: ready.source,
        boot: ready.boot,
        pidNs: ready.pidNs,
        mountNs: ready.mountNs,
        pid: ready.pid,
        tid: ready.tid,
        processBirth: ready.processBirth,
        taskBirth: ready.taskBirth,
      },
      decoded: { ...ds, source: dec.source, actor: dec.actor, request: dec.request },
      grant: {
        ...leafStamp(grant),
        source: grant.source,
        actor: grant.actor,
        request: grant.request,
        openedRole: "main",
        command: grant.command,
        event: grant.event,
        transaction: grant.transaction,
        mainFile: grant.mainFile,
        generation: grant.generation,
      },
      enters: [],
      leaves: [],
    };
    const enters = rows.filter((x) => x.kind === "native-enter"),
      leaves = rows.filter((x) => x.kind === "native-leave"),
      recover = rows.filter((x) => x.kind === "outer-recovery");
    need(
      enters.length > 0 && enters.length === leaves.length && recover.length <= 1,
      "ambiguous-native-window",
    );
    const step = (x: Leaf) => {
      need(
        grant.slot < x.slot &&
          x.slot < end.slot &&
          x.transaction === grant.transaction &&
          nonempty(x.transaction) &&
          x.command === a.commandId &&
          nonempty(x.command) &&
          nonempty(x.op) &&
          ops.has(x.op) &&
          typeof x.bracket === "string" &&
          /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(x.bracket),
        "unbound-native-step",
      );
      return {
        ...leafStamp(x),
        source: x.source,
        transaction: x.transaction,
        command: x.command,
        op: x.op,
        bracket: x.bracket,
      };
    };
    n.enters = enters.map(step);
    n.leaves = leaves.map((x) => {
      need(x.result === "ok" || x.result === "threw", "unknown-native-exit");
      const out: StorageIoCapture["leaves"][number] = { ...step(x), result: x.result };
      for (const k of ["errcode", "sqliteCode", "sqliteExtendedCode", "errno"] as const)
        if (x[k] !== undefined) {
          need(Number.isSafeInteger(x[k]), "malformed-native-error-field");
          out[k] = x[k];
        }
      return out; // generic numeric 'code' is NOT a SQLite result or an OS errno
    });
    need(
      new Set(enters.map((x) => x.bracket)).size === enters.length &&
        new Set(leaves.map((x) => x.bracket)).size === leaves.length &&
        enters.every((x) =>
          leaves.some((y) => y.bracket === x.bracket && y.op === x.op && x.slot < y.slot),
        ),
      "unpaired-native-bracket",
    );
    for (const v of recover)
      need(
        v.transaction === grant.transaction &&
          grant.slot < v.slot &&
          v.slot < end.slot &&
          ["rollback", "auto-rollback", "unknown"].includes(v.outcome ?? ""),
        "foreign-outer-recovery",
      );
    const state = settlement(n, { enters, leaves, recover, end, link, back });
    observed = state;
    // Even if an underlying commit wrapper threw, a retained actor commit receipt is NOT a failed append.
    if (
      state.failedLeaveRefs.length &&
      (link.outcome!.startsWith("committed") ||
        back.outcome!.startsWith("committed") ||
        state.successfulCommitRefs.length > 0)
    )
      return {
        omitted: "native-throw-with-retained-commit",
        settlement: state,
        sources: [...sources],
      };
    need(external?.scope && external.trace, "external-scope-or-trace-unavailable");
    need(
      external.trace.complete === true && external.trace.dropped === 0,
      "controller-reported-incomplete-trace",
    );
    const ext = external.scope;
    need(
      ext.stamp.origin === "controller" &&
        ext.stamp.attempt === plan.attempt &&
        nonempty(ext.stamp.ref) &&
        ext.store === plan.store &&
        nonempty(ext.clock) &&
        ext.stamp.clock === ext.clock,
      "unbound-external-scope",
    );
    need(
      ext.clock === clock && grant.mainFile === ext.mainFile && grant.generation === ext.generation,
      "controller-clock-or-generation-mismatch",
    );
    sources.add(ext.stamp.ref);
    return {
      capture: { ...n, scope: ext, trace: external.trace },
      settlement: state,
      sources: [...sources],
    };
  } catch (e) {
    return {
      omitted: e instanceof Missing ? e.message : "malformed-native-report",
      ...(observed && { settlement: observed }),
      sources: [...sources],
    };
  }
}
