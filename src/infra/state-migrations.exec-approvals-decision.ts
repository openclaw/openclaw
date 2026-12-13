// Pure decision for one legacy exec-approvals snapshot against canonical SQLite facts.
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { err, ok } from "@openclaw/normalization-core/result";
import { z } from "zod";
import {
  normalizeExecApprovalsInternal,
  parseLegacyExecApprovals,
} from "./exec-approvals-config.js";
import type { ExecApprovalsFile } from "./exec-approvals-core.js";
import type { readExecApprovalsConfigRow } from "./exec-approvals-sqlite.js";
import type { LegacyMigrationReceipt } from "./state-migrations.receipts.js";
import type { LegacyMigrationSourceSnapshot } from "./state-migrations.source-snapshot.js";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export type LegacySourceSnapshot = Omit<LegacyMigrationSourceSnapshot, "raw"> & {
  raw: string | null;
  legacy: ReturnType<typeof parseLegacyExecApprovals>;
};

// Only the observed policy-free stub may omit its version. Unknown fields or
// nonempty policy are not proof that a legacy file is safe to retire.
const emptyLegacyExecApprovalsSchema = z.strictObject({
  version: z.literal(1).optional(),
  defaults: z.strictObject({}),
  agents: z.strictObject({}),
  socket: z.strictObject({ path: z.string().optional(), token: z.string().optional() }).optional(),
});

export type MigrationDecision =
  | "empty-legacy-retired"
  | "canonical-preserved"
  | "invalid-canonical-repaired"
  | "legacy-imported"
  | "malformed-legacy-preserved"
  | "receipt-authoritative";

export type LegacyExecApprovalsFacts = {
  canonical: ReturnType<typeof readExecApprovalsConfigRow>;
  receipt: LegacyMigrationReceipt | null;
};

function normalizeLegacyNullableUsageMetadata(raw: string): string {
  const parsed = safeParseJsonRecord(raw);
  if (!parsed || !isRecord(parsed.agents)) {
    return raw;
  }

  let changed = false;
  for (const agent of Object.values(parsed.agents)) {
    if (!isRecord(agent) || !Array.isArray(agent.allowlist)) {
      continue;
    }
    for (const entry of agent.allowlist) {
      if (!isRecord(entry)) {
        continue;
      }
      // Legacy files can contain null usage metadata. Repair only these fields at
      // import so canonical policy validation remains strict.
      for (const key of ["lastUsedAt", "lastUsedCommand"]) {
        if (entry[key] === null) {
          delete entry[key];
          changed = true;
        }
      }
    }
  }
  return changed ? JSON.stringify(parsed) : raw;
}

export function decodeLegacySourceSnapshot(
  snapshot: LegacyMigrationSourceSnapshot,
): LegacySourceSnapshot {
  let raw: string | null = null;
  try {
    raw = utf8Decoder.decode(snapshot.buffer);
  } catch {
    // Invalid UTF-8 is malformed input that must stay available for recovery.
  }
  const legacy =
    raw === null
      ? err<never, string>("invalid UTF-8 encoding")
      : parseLegacyExecApprovals(normalizeLegacyNullableUsageMetadata(raw));
  return { ...snapshot, raw, legacy };
}

export function emptyLegacyFile(snapshot: LegacySourceSnapshot): ExecApprovalsFile | undefined {
  const parsed = emptyLegacyExecApprovalsSchema.safeParse(
    snapshot.raw === null ? null : safeParseJsonRecord(snapshot.raw),
  );
  return parsed.success
    ? normalizeExecApprovalsInternal({ ...parsed.data, version: 1 })
    : undefined;
}

export function decideLegacyExecApprovals(
  params: LegacyExecApprovalsFacts & {
    snapshot: LegacySourceSnapshot;
    emptyStub?: ExecApprovalsFile;
  },
) {
  const legacy = params.emptyStub
    ? ok<ExecApprovalsFile, string>(params.emptyStub)
    : params.snapshot.legacy;
  const legacyFile = legacy.ok ? legacy.value : null;
  const canonicalPolicy = params.canonical
    ? parseLegacyExecApprovals(params.canonical.raw_json)
    : null;
  const canonicalFile = canonicalPolicy?.ok ? canonicalPolicy.value : null;
  let receiptImportedSameSource = false;
  if (params.receipt?.sourceSha256 === params.snapshot.sha256) {
    try {
      // SAFETY: only an optional decision field is read and compared to string literals.
      const report = JSON.parse(params.receipt.reportJson) as { decision?: unknown };
      receiptImportedSameSource =
        report.decision === "legacy-imported" ||
        report.decision === "invalid-canonical-repaired" ||
        report.decision === "receipt-authoritative";
    } catch {
      // A malformed receipt is not authority to discard security state.
    }
  }
  let decision: MigrationDecision;
  let removeSource = false;
  if (
    params.emptyStub &&
    (params.canonical || (!legacyFile?.socket?.path && !legacyFile?.socket?.token))
  ) {
    decision = "empty-legacy-retired";
    removeSource = true;
  } else if (!legacyFile || params.snapshot.raw === null) {
    decision = "malformed-legacy-preserved";
  } else if (receiptImportedSameSource && canonicalFile) {
    decision = "receipt-authoritative";
    removeSource = true;
  } else if (!params.canonical || !canonicalFile) {
    decision = params.canonical ? "invalid-canonical-repaired" : "legacy-imported";
    removeSource = true;
  } else {
    decision = "canonical-preserved";
    removeSource = params.canonical.raw_json === params.snapshot.raw;
  }
  return { legacy, legacyFile, decision, removeSource };
}
