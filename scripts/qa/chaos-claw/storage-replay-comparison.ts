import { createHash, verify, type KeyObject } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import JSZip from "jszip";
import { z } from "zod";
import { reviewStorageWindow, type StoragePlan, type StorageWindow } from "./storage-outcome.js";

const commitId = z
  .string()
  .length(40)
  .regex(/^[0-9a-f]{40}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z
  .string()
  .min(1)
  .refine((v) => v.trim() === v);
const instant = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const member = z.strictObject({ name: z.string().min(1), sha256: digest });
const job = z.strictObject({
  revision: commitId,
  jobId: id,
  instanceId: id,
  attempt: id,
  startedMs: instant,
  finishedMs: instant,
  archiveSha256: digest,
  consumedInputsSha256: digest,
  creationSha256: digest,
  freshInstance: z.literal(true),
  report: member,
  cleanup: member,
  cleanupStatus: z.literal("confirmed"),
});
const seal = z.strictObject({
  kind: z.literal("storage-replay-seal/v1"),
  revision: commitId,
  originalArchiveSha256: digest,
  inputsSha256: digest,
  sealedMs: instant,
});
const manifest = z.strictObject({
  kind: z.literal("storage-replay-audit/v1"),
  revision: commitId,
  sealSha256: digest,
  original: job,
  replay: job,
});
export type ReplayTrust = {
  operatorKey: KeyObject;
  preReplaySealSha256: string;
  expectedSignedCommit: string;
};
export type RecordedPair = {
  manifest: Buffer;
  signature: Buffer;
  seal: Buffer;
  inputs: Buffer;
  originalArchive: Buffer;
  replayArchive: Buffer;
  originalCreation: Buffer;
  replayCreation: Buffer;
};
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
function requireEvidence(value: unknown, reason: string): asserts value {
  if (!value) {
    throw new Error(reason);
  }
}
function json(b: Buffer): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(b));
}
function object(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

async function readEpisode(
  bytes: Buffer,
  creation: Buffer,
  j: z.infer<typeof job>,
  sealedDemand: number | undefined,
) {
  requireEvidence(
    creation.length && hash(creation) === j.creationSha256,
    "provider creation proof",
  );
  requireEvidence(hash(bytes) === j.archiveSha256, "archive digest");
  const zip = await JSZip.loadAsync(bytes);
  const entries = [j.report, j.cleanup];
  requireEvidence(new Set(entries.map((e) => e.name)).size === entries.length, "member role reuse");
  async function readMember(m: z.infer<typeof member>) {
    const entry = zip.file(m.name);
    requireEvidence(entry && !entry.dir && entry.unsafeOriginalName === m.name, "member locator");
    const chunks: Buffer[] = [];
    let size = 0;
    const stream = entry.nodeStream("nodebuffer");
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      function fail(error: unknown) {
        if (settled) {
          return;
        }
        settled = true;
        reject(error instanceof Error ? error : new Error("unreadable evidence", { cause: error }));
        chunks.length = 0;
        stream.pause();
        stream.removeListener("data", onData);
        if ("destroy" in stream && typeof stream.destroy === "function") {
          stream.destroy();
        }
      }
      function onData(chunk: unknown) {
        if (settled) {
          return;
        }
        if (!Buffer.isBuffer(chunk)) {
          return fail(new Error("invalid evidence chunk"));
        }
        if (chunk.length > 64 * 1024 * 1024 - size) {
          return fail(new Error("oversize evidence member"));
        }
        size += chunk.length;
        chunks.push(chunk);
      }
      stream.on("error", fail);
      stream.once("close", () => fail(new Error("premature evidence member close")));
      stream.once("end", () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      stream.on("data", onData);
    });
    const raw = Buffer.concat(chunks, size);
    requireEvidence(raw.length && hash(raw) === m.sha256, "member digest");
    return raw;
  }
  const cleanup = json(await readMember(j.cleanup));
  requireEvidence(
    object(cleanup) &&
      cleanup.attempt === j.attempt &&
      cleanup.joined === true &&
      cleanup.detached === true &&
      cleanup.removed === true,
    "cleanup unconfirmed",
  );
  const record = json(await readMember(j.report));
  requireEvidence(object(record) && object(record.plan) && object(record.window), "plan/window");
  requireEvidence(
    record.cleanupFailed !== true && record.plan.attempt === j.attempt,
    "episode conflict",
  );
  const { plan, window } = record;
  requireEvidence(
    object(plan.turns) &&
      ["C", "F", "R"].every((t) => object(plan.turns) && object(plan.turns[t])) &&
      object(window.chat) &&
      object(window.reads),
    "invalid episode envelope",
  );
  requireEvidence(plan.dataDemandBytes === sealedDemand, "materialized profile changed");
  const assessment = reviewStorageWindow(plan as StoragePlan, window as StorageWindow);
  const flags = (flag: "violation" | "unknown") =>
    [...new Set(assessment.findings.filter((f) => f.flag === flag).map((f) => f.check))].toSorted();
  const supported = (check: string) =>
    assessment.findings.some((f) => f.check === check && f.flag === "supported");
  const inScope =
    !assessment.outsideSelectedCase && supported("scope") && supported("healthy-control");
  const physical = inScope && supported("physical-window") && supported("post-effect-write");
  return {
    window,
    fixedProfile: [plan.kernelBuild, plan.traceFormatHash, plan.abi, plan.dataDemandBytes ?? null],
    logical: {
      faultCommit: assessment.faultCommit,
      faultTerminal: assessment.faultTerminal,
      recovery: !inScope
        ? "unknown"
        : flags("violation").includes("return-terminal-contradiction")
          ? "contradicted-return"
          : assessment.recovery
            ? "fresh-return"
            : "unknown",
      attribution: physical ? "metadata-enospc" : "unknown",
      dataReservation: physical ? assessment.dataReservation : "unknown",
      contradictions: flags("violation"),
      missing: flags("unknown"),
      disposition: assessment.disposition,
      outsideSelectedCase: assessment.outsideSelectedCase,
      evidence: assessment.findings.map(({ check, flag, refs }) => ({ check, flag, refs })),
    },
  };
}

export async function compareRecordedStorageEpisodes(trust: ReplayTrust, pair: RecordedPair) {
  try {
    requireEvidence(
      trust.operatorKey.type === "public" &&
        trust.operatorKey.asymmetricKeyType === "ed25519" &&
        verify(null, pair.manifest, trust.operatorKey, pair.signature),
      "operator authentication",
    );
    const m = manifest.parse(json(pair.manifest));
    const s = seal.parse(json(pair.seal));
    requireEvidence(
      hash(pair.seal) === trust.preReplaySealSha256 && m.sealSha256 === trust.preReplaySealSha256,
      "pre-replay anchor",
    );
    const a = m.original,
      b = m.replay;
    requireEvidence(
      [m.revision, s.revision, a.revision, b.revision].every(
        (r) => r === trust.expectedSignedCommit,
      ),
      "operator revision mismatch",
    );
    requireEvidence(
      a.startedMs < a.finishedMs &&
        a.finishedMs <= s.sealedMs &&
        s.sealedMs < b.startedMs &&
        b.startedMs < b.finishedMs,
      "episode chronology",
    );
    requireEvidence(a.archiveSha256 === s.originalArchiveSha256, "original not named by seal");
    requireEvidence(
      pair.inputs.length &&
        hash(pair.inputs) === s.inputsSha256 &&
        [a, b].every((j) => j.consumedInputsSha256 === s.inputsSha256),
      "changed replay inputs",
    );
    requireEvidence(
      a.jobId !== b.jobId &&
        a.instanceId !== b.instanceId &&
        a.archiveSha256 !== b.archiveSha256 &&
        a.report.sha256 !== b.report.sha256 &&
        a.creationSha256 !== b.creationSha256 &&
        a.cleanup.sha256 !== b.cleanup.sha256,
      "reused job, VM or evidence",
    );
    const inputs = json(pair.inputs);
    requireEvidence(object(inputs), "invalid sealed inputs");
    const demand = inputs.dataDemandBytes;
    requireEvidence(
      demand === undefined ||
        (typeof demand === "number" && Number.isSafeInteger(demand) && demand > 0),
      "invalid sealed data demand",
    );
    const original = await readEpisode(pair.originalArchive, pair.originalCreation, a, demand);
    const replay = await readEpisode(pair.replayArchive, pair.replayCreation, b, demand);
    requireEvidence(!isDeepStrictEqual(original.window, replay.window), "repackaged window");
    requireEvidence(
      isDeepStrictEqual(original.fixedProfile, replay.fixedProfile),
      "materialized profile changed",
    );
    const l = original.logical,
      r = replay.logical;
    const compare = (left: string, right: string) =>
      left === "unknown" || right === "unknown"
        ? "inconclusive"
        : left === right
          ? "match"
          : "different";
    const sameViolations = isDeepStrictEqual(l.contradictions, r.contradictions);
    const conflicts = (x: typeof l, y: typeof r) =>
      x.contradictions.some(
        (c) =>
          !y.contradictions.includes(c) &&
          !y.missing.includes(c) &&
          (y.disposition === "supported-window" ||
            y.evidence.some((f) => f.check === c && f.flag === "supported")),
      );
    const contradictions =
      conflicts(l, r) || conflicts(r, l)
        ? "different"
        : sameViolations &&
            !l.missing.length &&
            !r.missing.length &&
            !l.outsideSelectedCase &&
            !r.outsideSelectedCase
          ? "match"
          : "inconclusive";
    const metadata = compare(l.attribution, r.attribution);
    const reservation =
      l.dataReservation === "not-requested" && r.dataReservation === "not-requested"
        ? "not-requested"
        : compare(l.dataReservation, r.dataReservation);
    return {
      status: "compared" as const,
      recovery: compare(l.recovery, r.recovery),
      storageAttribution:
        metadata === "different"
          ? "different"
          : metadata === "match" &&
              l.dataReservation === "data-reserved" &&
              r.dataReservation === "data-reserved"
            ? "match"
            : reservation === "different" &&
                l.dataReservation !== "not-requested" &&
                r.dataReservation !== "not-requested"
              ? "different"
              : "inconclusive",
      metadata,
      dataReservation: reservation,
      faultCommit: compare(l.faultCommit, r.faultCommit),
      faultTerminal: compare(l.faultTerminal, r.faultTerminal),
      contradictions,
      original: l,
      replay: r,
    };
  } catch (e) {
    return {
      status: "unqualified" as const,
      reason:
        e instanceof z.ZodError
          ? "invalid evidence manifest or seal"
          : e instanceof Error
            ? e.message
            : "unreadable evidence",
    };
  }
}
