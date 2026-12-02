import type { Envelope, Evidence } from "./model.js";
import { REMEMBER_EXCERPT_MAX_BYTES } from "./remember-contract.js";
import { boundedPassageDigest, digest } from "./scan-primitives.js";
import { describeSource } from "./source-descriptors.js";

/** An older inline citation can be valid but too large to publish as a descriptor. */
export function occurrenceSource(evidence: Evidence) {
  if (evidence.source) {
    return evidence.source;
  }
  try {
    return describeSource(evidence).id;
  } catch {
    return undefined;
  }
}

// Quotes and descriptor expansion can change without changing the cited passage.
export function citationKey(evidence: Evidence, attribution: string | undefined) {
  const source = occurrenceSource(evidence);
  return (
    source &&
    digest(
      JSON.stringify([
        source,
        evidence.start_line,
        evidence.end_line,
        evidence.attribution ?? attribution,
      ]),
    )
  );
}

export function occurrenceEvidence(metadata: Envelope, key?: string) {
  const evidence = metadata.evidence ?? [];
  if (key) {
    return evidence.find((citation) => citationKey(citation, metadata.attribution) === key);
  }
  const first = evidence[0];
  if (!first || evidence.length === 1) {
    return first && occurrenceSource(first) ? first : undefined;
  }
  // Expanded and descriptor-backed representations can publish the same passage.
  const original = citationKey(first, metadata.attribution);
  return original &&
    evidence.every(
      (citation) => citation === first || citationKey(citation, metadata.attribution) === original,
    )
    ? first
    : undefined;
}

export function occurrenceExcerptDigest(text: string, truncated = false): string | undefined {
  return boundedPassageDigest(text, REMEMBER_EXCERPT_MAX_BYTES, truncated);
}
