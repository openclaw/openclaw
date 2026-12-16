import type { ViteUserConfig } from "vitest/config";
import { controlUiLocaleModulesPlugin } from "../../ui/config/control-ui-locales.ts";
import { createScopedVitestConfig } from "./vitest.scoped-config.ts";
import { getUiIsolatedTestFiles } from "./vitest.ui-isolated-paths.mjs";

export function createUiIsolatedVitestConfig(
  env?: Record<string, string | undefined>,
): ViteUserConfig {
  const config = createScopedVitestConfig(getUiIsolatedTestFiles(), {
    environment: "jsdom",
    env,
    intersectIncludeFile: true,
    excludeUnitFastTests: false,
    includeOpenClawRuntimeSetup: false,
    isolate: true,
    name: "ui-isolated",
    setupFiles: ["ui/src/test-helpers/dom.setup.ts"],
    useNonIsolatedRunner: false,
  });
  return {
    ...config,
    plugins: [...(config.plugins ?? []), controlUiLocaleModulesPlugin()],
  };
}

export default createUiIsolatedVitestConfig();
