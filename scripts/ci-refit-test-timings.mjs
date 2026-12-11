#!/usr/bin/env node
import { runTsxCliShim } from "./lib/tsx-cli-shim.mjs";

await runTsxCliShim(import.meta.url, {
  implementation: "./ci-refit-test-timings.mts",
  toolingDependencies: "ci-timings",
});
