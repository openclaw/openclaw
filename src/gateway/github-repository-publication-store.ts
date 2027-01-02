import { executeExistingOpenClawStateRead } from "../state/openclaw-state-db-readonly.js";
import type {
  RepositoryGitHubPublicationPendingQuery,
  RepositoryGitHubPublicationStatusRow,
} from "./github-repository-publication.kernel.js";

export {
  repositoryGitHubPublicationDigest,
  retryableRepositoryGitHubPublication,
  terminalRepositoryGitHubPublication,
} from "./github-repository-publication.kernel.js";

export async function readPendingRepositoryGitHubPublication(
  input: RepositoryGitHubPublicationPendingQuery,
): Promise<RepositoryGitHubPublicationStatusRow | undefined> {
  const result = await executeExistingOpenClawStateRead(
    {},
    { type: "githubPublications.personalPending", input: { ...input } },
    { current: true },
  );
  return result?.row;
}
