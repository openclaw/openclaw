import { isCiDocumentationPath } from "../ci-changed-scope.mjs";
import { isTestFileTarget } from "./changed-path-facts.mjs";

const QA_SMOKE_SURFACE_RE =
  /^(?:extensions\/(?:matrix|qa-lab|telegram)|qa)\/|^scripts\/(?:build-all\.mts|package-openclaw-for-docker\.mts)$|^scripts\/lib\/(?:ci-changed-node-test-plan|ci-qa-smoke-scope)\.mts$|^\.github\/(?:workflows\/ci\.yml$|actions\/)/u;

export function hasQaSmokeAffectingChange(
  changedPaths: string[],
  { skipExtensionTests = false } = {},
) {
  return changedPaths.some(
    (changedPath) =>
      QA_SMOKE_SURFACE_RE.test(changedPath) &&
      !isCiDocumentationPath(changedPath) &&
      !(
        skipExtensionTests &&
        changedPath.startsWith("extensions/") &&
        isTestFileTarget(changedPath)
      ),
  );
}
