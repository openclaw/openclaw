import { Type } from "typebox";
import { Check } from "typebox/value";
import { isObject, type Envelope } from "./model.js";
import { recordDate } from "./temporal-query.js";

export const occurrencePeriod = Type.String({ pattern: "^\\d{4}(?:-(?:0[1-9]|1[0-2]))?$" });
export const isOccurrencePeriod = (value: unknown): value is string =>
  Check(occurrencePeriod, value);
export const OCCURRENCE_FORMAT = "knowledge-occurrence-v1";
const ClaimOccurrence = Type.Object(
  {
    format: Type.Literal(OCCURRENCE_FORMAT),
    period: Type.Optional(occurrencePeriod),
    originalPeriod: Type.Optional(occurrencePeriod),
    citation: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
    excerptSha256: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
  },
  { additionalProperties: false, minProperties: 2 },
);
/** An unrecognized authored field is opaque. Null identifies a malformed Knowledge claim block. */
export function readClaimOccurrence(metadata: Pick<Envelope, "kind" | "claim_occurrence">) {
  const value = metadata.claim_occurrence;
  if (metadata.kind !== "claim" || !isObject(value) || value.format !== OCCURRENCE_FORMAT) {
    return undefined;
  }
  if (!Check(ClaimOccurrence, value) || (!value.period && !value.originalPeriod)) {
    return null;
  }
  return value.originalPeriod && !(value.citation && value.excerptSha256) ? null : value;
}

/** Use the same known day as Chronicle before falling back to a source's partial period. */
export function recordOccurrence(
  metadata: Envelope,
  statement = readClaimOccurrence(metadata),
): string | undefined {
  const field = metadata.fields?.occurred_at;
  return (
    recordDate({ metadata }, "occurred_at") ??
    statement?.period ??
    (isOccurrencePeriod(field) ? field : undefined)
  );
}
