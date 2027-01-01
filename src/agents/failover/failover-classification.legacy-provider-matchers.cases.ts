import {
  legacyFailoverCorpusRows,
  matchesSource,
} from "./failover-classification.corpus.test-support.js";

export const legacyProviderMatcherCases = legacyFailoverCorpusRows(
  "legacy-provider-matchers",
  matchesSource,
  [[24, "isServerErrorMessage", "status: internal server error", "timeout"]],
);
