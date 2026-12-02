import type { Issue, LoadedRecord, Recall } from "./model.js";
import type { OntologySource, resolveOntology } from "./ontology.js";

/** One validated vault scan: records, resolved ontology, its sources and issues. */
export type ScanResult = {
  records: LoadedRecord[];
  /** Digest of a partial or corrected claim's verified retained passage, by record path in this scan. */
  verifiedOccurrenceExcerpts: ReadonlyMap<string, string>;
  recall: ReadonlyMap<string, Recall>;
  ontology: ReturnType<typeof resolveOntology>;
  sources: OntologySource[];
  issues: Issue[];
  checkedAt: string;
};
