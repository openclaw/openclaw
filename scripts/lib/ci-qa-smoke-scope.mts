import { isCiDocumentationPath } from "../ci-changed-scope.mjs";

const QA_SMOKE_SURFACE_RE =
  /^(?:extensions\/(?:matrix|qa-lab|telegram)|qa)\/|^scripts\/(?:build-all\.mts|package-openclaw-for-docker\.mts)$|^scripts\/lib\/(?:ci-changed-node-test-plan|ci-qa-smoke-scope)\.mts$|^\.github\/(?:workflows\/ci\.yml$|actions\/)/u;

export function hasQaSmokeAffectingChange(changedPaths: string[]) {
  return changedPaths.some(
    (changedPath) => !isCiDocumentationPath(changedPath) && QA_SMOKE_SURFACE_RE.test(changedPath),
  );
}
