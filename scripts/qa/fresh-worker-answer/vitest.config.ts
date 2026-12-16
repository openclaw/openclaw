import { settledOwnerSelector } from "../../../test/vitest/vitest.pattern-file.ts";
import { sharedVitestConfig } from "../../../test/vitest/vitest.shared.config.ts";

export default {
  ...sharedVitestConfig,
  test: {
    ...sharedVitestConfig.test,
    include: [settledOwnerSelector],
    exclude: sharedVitestConfig.test.exclude.filter((pattern) => pattern !== settledOwnerSelector),
    runner: undefined,
    isolate: true,
    passWithNoTests: false,
  },
};
