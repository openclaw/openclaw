import { lifecycleImpact } from "./lifecycle.js";
import type { LoadedRecord } from "./model.js";
import type { Receipt } from "./mutation-contract.js";
import type { Plan, Prepared } from "./storage-types.js";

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

/** Stage the ordinary single-claim plans and identity fields for atomic receipt settlement. */
export function claimPublicationMembers(
  plan: Plan,
  receipt: Receipt,
  records: LoadedRecord[],
  claims: { request: string; intent: string; descriptors: string[] }[],
  checkpoint: string,
) {
  const changes = new Map(plan.changes.map((change) => [change.path, change]));
  const manifest = changes.get("vault.json")!;
  return claims.map((claim, ordinal) => {
    const record = records[ordinal]!;
    const descriptors = Object.fromEntries(
      claim.descriptors.map((p) => [p, plan.descriptors![p]!]),
    );
    const files = [...claim.descriptors, record.path].flatMap((p) => {
      const change = changes.get(`${plan.scope}/${p}`);
      return change ? [change] : [];
    });
    // The first request installs all files and advances the manifest once.
    // Following members verify their own exact bytes against that published generation.
    const member: Plan = {
      ...plan,
      before: ordinal ? plan.after : plan.before,
      parentCheckpoint: ordinal ? checkpoint : undefined,
      descriptors,
      record,
      records: undefined,
      changes: [...files, ordinal ? { ...manifest, before: null } : manifest],
    };
    return {
      ordinal,
      request: claim.request,
      intent: claim.intent,
      plan: JSON.stringify(member),
      receipt: JSON.stringify({
        ...receipt,
        requestId: claim.request,
        id: record.id,
        path: record.path,
        revision: record.revision,
        hash: record.hash,
      }),
    };
  });
}
