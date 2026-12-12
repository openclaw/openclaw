import { recordOccurrence } from "./claim-occurrence.js";
import type { Evidence, LoadedRecord } from "./model.js";

export const sourceCount = (evidence: Evidence[] = []) =>
  new Set(evidence.map((e) => `${e.path}:${e.sha256}`)).size;

export function recordSummary({
  metadata,
  body: _body,
  raw: _raw,
  redirected: _redirected,
  ...base
}: LoadedRecord) {
  // Record inspection and verification also preserve unparsed legacy domain strings.
  const field = metadata.fields?.occurred_at;
  const occurredAt = recordOccurrence(metadata) ?? (typeof field === "string" ? field : undefined);
  return {
    ...base,
    recordedAt: metadata.recorded_at,
    updatedAt: metadata.updated_at,
    ...(occurredAt ? { occurredAt } : {}),
    ...(metadata.identity
      ? { identityStatus: metadata.identity.status, identityContext: metadata.identity.context }
      : {}),
    ...(metadata.from ? { from: metadata.from, to: metadata.to, label: metadata.label } : {}),
    ...(metadata.attribution_confidence
      ? { attributionConfidence: metadata.attribution_confidence }
      : {}),
    ...(metadata.source_event ? { sourceEvent: true } : {}),
  };
}
