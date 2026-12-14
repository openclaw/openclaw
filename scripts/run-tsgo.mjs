import { runNodeCliShim } from "./lib/tsx-cli-shim.mjs";

await runNodeCliShim(import.meta.url, {
  implementation: "./run-tsgo.mts",
  failureTool: "tsgo",
  terminationOwner: "implementation",
});
