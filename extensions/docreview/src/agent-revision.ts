import type { Annotation } from "./domain/model.js";
import { DocReviewError } from "./errors.js";
import { asNonEmptyString, asRecord } from "./json.js";

export type AgentRevision = {
  documentId: string;
  revisionId: string;
  reviewToken: string;
  text: string;
  appliedAnnotationIds: string[];
  skipped: { annotationId: string; reason: string }[];
};

export function validateOutcomes(input: AgentRevision, remarks: Annotation[], source: string) {
  const remaining = new Set(remarks.map(({ id }) => id));
  if (
    !remaining.size ||
    !Array.isArray(input.appliedAnnotationIds) ||
    !Array.isArray(input.skipped)
  ) {
    throw new DocReviewError(
      "invalid-input",
      "Provide outcomes for every open accepted or edited remark",
    );
  }
  const applied = input.appliedAnnotationIds.map((id) => {
    if (!remaining.delete(id)) {
      throw new DocReviewError("invalid-input", "Unknown or duplicate applied remark");
    }
    return id;
  });
  const skipped = input.skipped.map((item) => {
    const row = asRecord(item);
    const annotationId = asNonEmptyString(row?.annotationId);
    const reason = asNonEmptyString(row?.reason);
    if (!annotationId || !reason || !remaining.delete(annotationId)) {
      throw new DocReviewError(
        "invalid-input",
        "Each skipped remark needs a unique id and a reason",
      );
    }
    return { annotationId, reason };
  });
  if (
    remaining.size ||
    !asNonEmptyString(input.text) ||
    input.text.includes("\0") ||
    (input.text === source) !== (applied.length === 0)
  ) {
    throw new DocReviewError(
      "invalid-input",
      "Account for all remarks and change the full text only when applying remarks",
    );
  }
  return { applied, skipped };
}
