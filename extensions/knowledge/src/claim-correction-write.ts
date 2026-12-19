import type { LoadedRecord } from "./model.js";
import { ClaimInput, type ClaimCorrectionWrite } from "./mutation-contract.js";
import { claimTitle } from "./remember.js";

export function claimCorrectionWrite(record: LoadedRecord, change: ClaimCorrectionWrite) {
  const m = record.metadata;
  if ("userExcerpt" in change) {
    const { userExcerpt, previousExcerpt: _previous, ...fences } = change;
    return {
      ...fences,
      title: claimTitle(userExcerpt),
      body: userExcerpt,
      claim_kind: m.claim_kind!,
      entities: m.entities,
      subject_hint: m.subject_hint,
      assertion_origin: "source" as const,
      attribution: "User",
      source: { text: userExcerpt, attribution: "User" },
    };
  }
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
