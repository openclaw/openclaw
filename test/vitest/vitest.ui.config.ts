import type { ViteUserConfig } from "vitest/config";
import { controlUiLocaleModulesPlugin } from "../../ui/config/control-ui-locales.ts";
import { nonBrowserTestBasenamePattern } from "./vitest.include-patterns.ts";
import { createScopedVitestConfig } from "./vitest.scoped-config.ts";
import { getUiIsolatedTestFiles } from "./vitest.ui-isolated-paths.mjs";
import {
  controlUiE2eTestGlobs,
  controlUiTestGlobs,
  getUiNodeDrivenBrowserTestFiles,
  getUiTimingTestFiles,
} from "./vitest.ui-paths.mjs";

export function createUiVitestConfig(env?: Record<string, string | undefined>): ViteUserConfig {
  const includePatterns = [
    ...new Set(
      controlUiTestGlobs.map((pattern) =>
        pattern.replace(/\*\.test\.tsx?$/u, nonBrowserTestBasenamePattern),
      ),
    ),
    ...getUiNodeDrivenBrowserTestFiles(),
  ];
  const exclude = [
    ...controlUiE2eTestGlobs,
    ...getUiIsolatedTestFiles(),
    ...getUiTimingTestFiles(),
  ];
  const config = createScopedVitestConfig(includePatterns, {
    environment: "jsdom",
    env,
    exclude,
    excludeUnitFastTests: false,
    includeOpenClawRuntimeSetup: false,
    intersectIncludeFile: true,
    isolate: false,
    name: "ui",
    setupFiles: ["ui/src/test-helpers/dom.setup.ts"],
    useNonIsolatedRunner: true,
  });
  return {
    ...config,
    plugins: [...(config.plugins ?? []), controlUiLocaleModulesPlugin()],
  };
}

export default createUiVitestConfig();
