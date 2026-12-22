import type { ProjectRecord } from "../../../packages/gateway-protocol/src/index.js";
import { foldSearchCase } from "../../../src/shared/search-case.js";

export function projectSearch(query: string) {
  const needle = foldSearchCase(query.trim().normalize("NFC"));
  const matches = (...values: (string | undefined)[]) =>
    !needle ||
    values.some((value) => value && foldSearchCase(value.normalize("NFC")).includes(needle));
  return {
    needle,
    matches,
    matchesProject: (project: ProjectRecord) =>
      matches(project.displayName, project.repositoryIdentity, project.repoRoot),
  };
}
