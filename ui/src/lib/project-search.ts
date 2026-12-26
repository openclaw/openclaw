import type { ProjectRecord } from "../../../packages/gateway-protocol/src/index.js";
import { foldSearchCase } from "../../../src/shared/search-case.js";

function normalizeSearchText(value: string) {
  return foldSearchCase(value).normalize("NFC");
}

export function projectSearch(query: string) {
  const needle = normalizeSearchText(query.trim());
  const matches = (...values: (string | undefined)[]) =>
    !needle || values.some((value) => value && normalizeSearchText(value).includes(needle));
  return {
    needle,
    matches,
    matchesProject: (project: ProjectRecord) =>
      matches(project.displayName, project.repositoryIdentity, project.repoRoot),
  };
}
