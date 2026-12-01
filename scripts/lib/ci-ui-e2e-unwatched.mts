// Mocked-Gateway UI e2e files that pull requests never select. PR selection runs a file only
// when it is watched, smoke, edited, or imported by the change; everything else is hourly only.
import { matchesGlob } from "node:path";
import {
  controlUiE2eTestGlobs,
  uiE2eRealGatewayTestFiles,
} from "../../test/vitest/vitest.ui-paths.mjs";
import { RELEASE_ONLY_UI_TEST_FILES } from "./ci-test-tier-policy.mts";
import { UI_E2E_OWNER_WATCHES, UI_E2E_SMOKE_TEST_FILES } from "./ci-ui-e2e-owner-inventory.mts";

export const UI_E2E_UNWATCHED_ALLOWLIST_PATH = "scripts/lib/ci-ui-e2e-unwatched-allowlist.json";

/** Files with no owner watch, smoke slot, release-only entry or real-Gateway family. */
export function listUnwatchedUiE2eFiles(trackedFiles: readonly string[]): string[] {
  const watched = new Set(UI_E2E_OWNER_WATCHES.map((watch) => watch.testFile));
  return trackedFiles
    .filter(
      (file) =>
        controlUiE2eTestGlobs.some((glob) => matchesGlob(file, glob)) &&
        !uiE2eRealGatewayTestFiles.includes(file) &&
        !watched.has(file) &&
        !UI_E2E_SMOKE_TEST_FILES.includes(file) &&
        !RELEASE_ONLY_UI_TEST_FILES.has(file),
    )
    .toSorted();
}
