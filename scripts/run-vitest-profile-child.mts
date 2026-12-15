import { getHashes } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ViteUserConfig } from "vitest/config";
import { isVitestProfileError, startVitestProfile } from "./lib/vitest-profiler.mts";

async function main() {
  const [mode, outputDir, ...args] = process.argv.slice(2);
  if ((mode !== "main" && mode !== "runner") || !outputDir) {
    throw new Error("Expected profiler mode and output directory.");
  }
  const finishMain = mode === "main" ? await startVitestProfile(outputDir, false) : undefined;
  try {
    getHashes();
    const { parseCLI, startVitest } = await import("vitest/node");
    const { normalizePath } = await import("vite");
    const { filter, options } = parseCLI(["vitest", ...args]);
    if ("help" in options && options.help) {
      await finishMain?.();
      return;
    }
    const cliOptions = {
      config: "test/vitest/vitest.unit.config.ts",
      fileParallelism: false,
      ...options,
    };
    if (cliOptions.exclude) {
      cliOptions.cliExclude = cliOptions.exclude;
      delete cliOptions.exclude;
    }
    if (filter.some((file) => file.includes(":"))) {
      cliOptions.includeTaskLocation ??= true;
    }
    if (typeof cliOptions.typecheck?.only === "boolean") {
      cliOptions.typecheck.enabled ??= true;
    }
    if (cliOptions.clearCache || cliOptions.listTags) {
      cliOptions.watch = false;
      cliOptions.run = true;
    }
    const profilingConfig: ViteUserConfig = {};
    if (mode === "runner") {
      const setup = fileURLToPath(new URL("./lib/vitest-profiler.mts", import.meta.url));
      profilingConfig.test = {
        globalSetup: [setup],
        provide: { openclawVitestProfileDir: outputDir },
      };
    }
    const normalizedFilters = filter.map((file) => normalizePath(file.replaceAll("\\", "/")));
    const vitest = await startVitest("test", normalizedFilters, cliOptions, profilingConfig);
    if (!vitest.shouldKeepServer()) {
      try {
        await finishMain?.();
      } finally {
        await vitest.exit();
      }
      const profileErrors = vitest.state.getUnhandledErrors().filter(isVitestProfileError);
      if (profileErrors.length) {
        vitest.logger.printUnhandledErrors(profileErrors);
        process.exitCode ||= 1;
      }
    }
  } catch (error) {
    try {
      await finishMain?.();
    } catch (cleanupError) {
      if (cleanupError !== error) {
        console.error(cleanupError);
      }
    }
    console.error(error);
    process.exitCode = 1;
  }
}

await main();
