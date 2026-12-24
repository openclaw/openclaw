import { recordOccurrence } from "./claim-occurrence.js";
import type { Envelope, LoadedRecord } from "./model.js";
import { ClaimInput, type ClaimCorrectionWrite } from "./mutation-contract.js";
import { claimTitle } from "./remember.js";
import { expandEvidence } from "./source-descriptors.js";
import { readSourceDescriptor } from "./source-records.js";

export function missingClaimFields(
  before: Envelope,
  after: Envelope,
  change?: ClaimCorrectionWrite,
) {
  const missing = new Set<string>();
  for (const [key, value] of Object.entries(before)) {
    if (
      key !== "occurred_at" &&
      Object.hasOwn(ClaimInput.properties, key) &&
      !Object.hasOwn(after, key) &&
      (!Array.isArray(value) || value.length > 0)
    ) {
      missing.add(key);
    }
  }
  if (change && "userExcerpt" in change) {
    for (const key of ["source_page", "source_event", "attribution_confidence", "continuity"]) {
      missing.delete(key);
    }
  } else if (recordOccurrence(before) && !recordOccurrence(after)) {
    missing.add("occurred_at");
  }
  return missing;
}

export function checkClaimReplacement(
  before: Envelope,
  after: Envelope,
  change: ClaimCorrectionWrite,
) {
  const missing = missingClaimFields(before, after, change);
  const clear = "clear" in change ? (change.clear ?? []) : [];
  const invalid = clear.filter((key) => !missing.delete(key));
  if (missing.size || invalid.length) {
    throw new Error(
      [
        "Nothing was corrected.",
        missing.size && `Missing replacement fields: ${[...missing].join(", ")}.`,
        invalid.length && `Cannot clear: ${invalid.join(", ")}.`,
        "Retry with body, evidence and the supported values. List only omitted fields the source explicitly removes in replacement.clear.",
      ]
        .filter(Boolean)
        .join(" "),
    );
  }
}

export function claimCorrectionWrite(
  record: LoadedRecord,
  change: ClaimCorrectionWrite,
  root: string,
) {
  const m = record.metadata;
  const clear = "clear" in change ? change.clear : undefined;
  const validity = {
    valid_from: clear?.includes("valid_from") ? undefined : m.valid_from,
    valid_until: clear?.includes("valid_until") ? undefined : m.valid_until,
    expires_at: clear?.includes("expires_at") ? undefined : m.expires_at,
  };
  if ("userExcerpt" in change) {
    const { userExcerpt, ...fences } = change;
    return {
      ...fences,
      title: claimTitle(userExcerpt),
      body: userExcerpt,
      claim_kind: m.claim_kind!,
      entities: m.entities,
      subject_hint: m.subject_hint,
      ...validity,
      assertion_origin: "source" as const,
      attribution: "User",
      source: { text: userExcerpt, attribution: "User" },
    };
  }
  if ("body" in change) {
    const compact = change.evidence.some((citation) => !("path" in citation));
    const read = (file: string) => {
      try {
        return readSourceDescriptor(root, file);
      } catch {
        throw new Error(
          "Cannot read the cited source. Reread it with knowledge_record and use a current citation.",
        );
      }
    };
    const evidence = change.evidence.map((citation) =>
      "path" in citation ? citation : expandEvidence(citation, read),
    );
    const attribution = change.attribution ?? evidence[0]?.attribution;
    if (
      !attribution ||
      (!change.attribution && evidence.some((e) => e.attribution !== attribution))
    ) {
      throw new Error("The citations lack a common attribution. Supply the claim’s attribution.");
    }
    return {
      ...validity,
      ...change,
      title: change.title ?? claimTitle(change.body),
      claim_kind: change.claim_kind ?? m.claim_kind!,
      entities: change.entities ?? (compact ? m.entities : undefined),
      assertion_origin: change.assertion_origin ?? m.assertion_origin!,
      attribution,
      evidence,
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
