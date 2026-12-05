import type { RepositorySourceV1 } from "openclaw/plugin-sdk/repository-sources";
import { cloneGitLabProject, resolveGitLabBase } from "./transport.js";
import { parseGitLabProjectUrl } from "./url.js";

/** Public GitLab projects through host-managed local checkouts. */
export function createGitLabRepositorySource(origin: string): RepositorySourceV1 {
  return {
    id: "repositories",
    resolve(url) {
      const admitted = parseGitLabProjectUrl(url, origin);
      return admitted
        ? {
            url: admitted.url,
            name: admitted.name,
            display: { identity: admitted.fullName, host: new URL(origin).host },
          }
        : undefined;
    },
    clone: cloneGitLabProject,
    resolveBase: resolveGitLabBase,
  };
}
