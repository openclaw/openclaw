import { lifecycleImpact } from "./lifecycle.js";
import type { LoadedRecord } from "./model.js";
import type { Receipt } from "./mutation-contract.js";
import { encodeClaimPlan, type Plan, type Prepared } from "./storage-types.js";

/** Describe the accepted operation from the same prepared records written to its journal. */
export function publicationReceipt(
  requestId: string,
  prepared: Prepared,
  changed: LoadedRecord[],
): Receipt {
  const receipt: Receipt = {
    requestId,
    state: "accepted",
    id: prepared.record.id,
    path: prepared.record.path,
    revision: prepared.record.revision,
    hash: prepared.record.hash,
    at: new Date().toISOString(),
    message: "Accepted for publication; not yet saved.",
    indexed: false,
    ...(prepared.data.ontology ? { ontologyFingerprint: prepared.data.ontology.fingerprint } : {}),
  };
  if (prepared.batch) {
    receipt.items = prepared.batch.items;
  }
  if (prepared.lifecycle) {
    receipt.operation = "replacement" in prepared.lifecycle ? "correct" : "withdraw";
    receipt.targetId = prepared.lifecycle.id;
    if (receipt.operation === "correct") {
      receipt.replacementId = prepared.record.id;
    }
    receipt.reason = prepared.lifecycle.reason;
    receipt.impact = lifecycleImpact(prepared.data.records, prepared.lifecycle.id);
  }
  if (prepared.merge) {
    receipt.operation = prepared.merge.operation;
    receipt.targetId = prepared.merge.targetId;
    receipt.reason = prepared.merge.reason;
    receipt.merge = prepared.merge.report;
  }
  if (prepared.extract) {
    receipt.operation = "extract";
    receipt.targetId = prepared.extract.targetId;
    receipt.reason = prepared.extract.reason;
  }
  if (prepared.supersede) {
    const { operation, by, reason, impact } = prepared.supersede;
    receipt.operation = operation;
    receipt.targetId = prepared.record.id;
    receipt.replacementId = by;
    receipt.reason = reason;
    receipt.items = changed.map((r) => ({
      key: operation === "supersede" ? "superseded" : "restored",
      id: r.id,
      path: r.path,
      revision: r.revision,
      hash: r.hash,
    }));
    if (impact) {
      receipt.impact = impact;
    }
  }
  return receipt;
}

/** Each source keeps its own identity and inherits the group's publication and checkpoint. */
export function claimReceipt(receipt: Receipt, requestId: string, record: LoadedRecord): Receipt {
  const { id, path, revision, hash } = record;
  return { ...receipt, requestId, id, path, revision, hash };
}

/** Prepare the single file plan and the ordinary receipts that remain readable after a downgrade. */
export function claimPublication(
  plan: Plan,
  receipt: Receipt,
  claims: NonNullable<Prepared["claims"]>,
  memberFiles: string[][],
) {
  const indices = new Map(plan.changes.map((change, i) => [change.path, i]));
  const pending = {
    ...receipt,
    message:
      "This group is waiting to be saved. Resume any source request using the OpenClaw version that started it or a newer version.",
  };
  const members = claims.map((claim, index) => {
    const record = plan.records![index]!;
    const files = memberFiles[index]!.flatMap((p) => {
      const i = indices.get(`${plan.scope}/${p}`);
      return i === undefined ? [] : [i];
    });
    // The manifest and record summary support the released journal and activity readers.
    // Only the group plan can install claim files.
    const stub = {
      bulk: true,
      scope: plan.scope,
      files,
      before: plan.before,
      after: plan.after,
      rootIdentity: plan.rootIdentity,
      actor: plan.actor,
      record: {
        id: record.id,
        hash: record.hash,
        revision: record.revision,
        kind: record.kind,
        title: record.title,
        metadata: { claim_kind: record.metadata.claim_kind },
      },
      changes: [plan.changes.at(-1)!],
    };
    return {
      ...claim,
      plan: JSON.stringify(stub),
      receipt: JSON.stringify(claimReceipt(pending, claim.request, record)),
    };
  });
  return { plan: encodeClaimPlan(plan, indices), members };
}
