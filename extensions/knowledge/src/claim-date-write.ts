import type { LoadedRecord } from "./model.js";
import { ClaimInput, type ClaimDateWrite } from "./mutation-contract.js";

/** Materialize the requested date against the fenced claim in its authorized store. */
export function claimDateWrite(record: LoadedRecord, change: ClaimDateWrite): ClaimInput {
  const m = record.metadata;
  // Carry the writable assertion fields and their source annotations. Lifecycle
  // links and automatic recall approval belong to the original record.
  const fields = Object.fromEntries(
    Object.entries(m).filter(
      ([key]) => key === "aliases" || key === "tags" || Object.hasOwn(ClaimInput.properties, key),
    ),
  );
  // A legacy domain occurrence must not shadow a new partial date. Other
  // authored domain fields remain available on the replacement.
  const { occurred_at: _legacyDate, ...domain } = m.fields ?? {};
  return {
    ...fields,
    ...(m.fields ? { fields: domain } : {}),
    ...change,
    title: record.title,
    body: record.body,
    // A valid claim's kind, origin, attribution and retained evidence are required by vault scan.
    claim_kind: m.claim_kind!,
    assertion_origin: m.assertion_origin!,
    attribution: m.attribution!,
    evidence: change.evidence ?? m.evidence!,
  };
}
