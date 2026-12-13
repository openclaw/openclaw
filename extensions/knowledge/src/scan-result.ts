import type { Issue, LoadedRecord, Recall } from "./model.js";
import type { OntologySource, resolveOntology } from "./ontology.js";

export type ScanResult = {
  records: LoadedRecord[];
  verifiedOccurrenceExcerpts: ReadonlyMap<string, string>;
  recall: ReadonlyMap<string, Recall>;
  ontology: ReturnType<typeof resolveOntology>;
  sources: OntologySource[];
  issues: Issue[];
  checkedAt: string;
};
