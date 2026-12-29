import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import type { ApplyPatchSummary } from "./apply-patch.js";
import { readToolResultDetails } from "./tool-result-error.js";

export function readApplyPatchSummary(result: unknown): ApplyPatchSummary | null {
  const summary = asOptionalRecord(readToolResultDetails(result)?.summary);
  if (!summary) {
    return null;
  }
  return {
    added: filterStringEntries(summary.added),
    modified: filterStringEntries(summary.modified),
    deleted: filterStringEntries(summary.deleted),
  };
}
