import { isCiDocumentationPath } from "../ci-changed-scope.mjs";
import { isTestFileTarget } from "./changed-path-facts.mjs";

const QA_SMOKE_SURFACE_RE =
  /^(?:extensions\/(?:matrix|qa-lab|telegram)|qa)\/|^scripts\/(?:build-all\.mts|package-openclaw-for-docker\.mts)$|^scripts\/lib\/(?:ci-changed-node-test-plan|ci-qa-smoke-scope)\.mts$|^\.github\/(?:workflows\/ci\.yml$|actions\/)/u;

// Changes to admission must exercise the actual cross-job smoke path, not only its unit fixtures.
const QA_RUNTIME_FILES = new Set([
  "scripts/ci-qa-runtime.mts",
  "scripts/lib/build-artifact-cache.mts",
  "scripts/lib/bundled-plugin-build-entries.mjs",
  "scripts/lib/bundled-plugin-paths.mjs",
  "scripts/lib/bundled-plugin-source-utils.mts",
  "scripts/lib/direct-run.mjs",
  "scripts/lib/dist-artifact-lock.mts",
  "scripts/lib/dist-artifact-ownership.mts",
  "scripts/lib/javascript-statements.mjs",
  "scripts/lib/managed-child-process.mts",
  "scripts/lib/optional-bundled-clusters.mjs",
  "scripts/lib/package-dist-imports.mjs",
  "scripts/lib/record-shared.mjs",
  "scripts/lib/repo-root.mjs",
  "scripts/lib/root-package-bundled-plugin-excludes.mjs",
  "scripts/lib/run-node-input-state.mts",
  "scripts/lib/static-extension-assets.mts",
  "scripts/lib/tsdown-output-roots.mts",
  "scripts/lib/workspace-package-entries.mts",
  "scripts/prepare-protocol-validators.mjs",
  "scripts/run-node-watch-paths.mts",
  "scripts/run-node.mts",
  "scripts/runtime-postbuild-shared.mjs",
  "src/shared/non-packaged-plugin-dirs.ts",
]);

export function hasQaSmokeAffectingChange(
  changedPaths: string[],
  { skipExtensionTests = false } = {},
) {
  return changedPaths.some(
    (changedPath) =>
      (QA_RUNTIME_FILES.has(changedPath) || QA_SMOKE_SURFACE_RE.test(changedPath)) &&
      !isCiDocumentationPath(changedPath) &&
      !(
        skipExtensionTests &&
        changedPath.startsWith("extensions/") &&
        isTestFileTarget(changedPath)
      ),
  );
}
