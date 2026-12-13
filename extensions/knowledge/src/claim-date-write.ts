import type { LoadedRecord } from "./model.js";
import { ClaimInput, type ClaimDateWrite } from "./mutation-contract.js";

export function claimDateWrite(record: LoadedRecord, change: ClaimDateWrite): ClaimInput {
  const m = record.metadata;
  const fields = Object.fromEntries(
    Object.entries(m).filter(
      ([key]) => key === "aliases" || key === "tags" || Object.hasOwn(ClaimInput.properties, key),
    ),
  );
  const { occurred_at: _legacyDate, ...domain } = m.fields ?? {};
  return {
    ...fields,
    ...(m.fields ? { fields: domain } : {}),
    ...change,
    title: record.title,
    body: record.body,
    claim_kind: m.claim_kind!,
    assertion_origin: m.assertion_origin!,
    attribution: m.attribution!,
    evidence: change.evidence ?? m.evidence!,
  };
}
