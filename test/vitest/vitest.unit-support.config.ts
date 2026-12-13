import { createUnitVitestConfigWithOptions } from "./vitest.unit.config.ts";

export default createUnitVitestConfigWithOptions(process.env, {
  name: "unit-support",
  includePatterns: ["packages/**/*.test.ts"],
  extraExcludePatterns: [
    "packages/gateway-client/src/**/*.test.ts",
    "packages/gateway-protocol/src/**/*.test.ts",
    "packages/gateway-client/src/**/*.test.ts",
  ],
  passWithNoTests: true,
});
