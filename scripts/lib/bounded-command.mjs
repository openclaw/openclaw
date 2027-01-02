import { runTsxCliShim } from "./tsx-cli-shim.mjs";

await runTsxCliShim(import.meta.url, {
  forceKillDelayMs: 15_000,
  implementation: "./bounded-command.mts",
});
