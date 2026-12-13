import type { SqliteSourceFenceIdentity } from "../infra/sqlite-source-fence-contract.js";
import type {
  GitHubPublicationSourceFacts,
  GitHubPublicationSourceSelector,
  GitHubPublicationSessionFacts,
} from "./github-publication-source.types.js";

export type GitHubPublicationSourceRead = { selector: GitHubPublicationSourceSelector } & (
  | {
      destination: SqliteSourceFenceIdentity;
      source: SqliteSourceFenceIdentity;
      memory?: never;
    }
  | { destination?: never; source?: never; memory: GitHubPublicationSessionFacts }
);

export type GitHubPublicationSourcePredicate = GitHubPublicationSourceRead & {
  expected: GitHubPublicationSourceFacts;
};

export type GitHubPublicationSourceOperations = {
  "githubPublication.sourceFacts": {
    input: { source: GitHubPublicationSourceRead };
    output: GitHubPublicationSourceFacts;
  };
};
