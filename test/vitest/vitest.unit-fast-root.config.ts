import { nonIsolatedRunnerPath } from "./vitest.shared.config.ts";
import { createUnitFastVitestConfig } from "./vitest.unit-fast.config.ts";

export default createUnitFastVitestConfig(process.env, { runner: nonIsolatedRunnerPath });
