import { writeFailedTrailer } from "./failed-trailer.mts";
import { VITEST_INFRASTRUCTURE_EXIT_CODE } from "./vitest-outcome.mts";
import type { VitestEntry } from "./vitest-process-env.mts";
import type { runVitestCli } from "./vitest-process.mts";

export async function runVitestEntry(
  tool: string | undefined,
  load: () => Promise<Parameters<typeof runVitestCli>[1]>,
  mode: VitestEntry = tool === "test" ? "projects" : "vitest",
) {
  try {
    if (new URL(import.meta.url).pathname.endsWith(".mts")) {
      await import("../tsx.mjs");
    }
    // Vite initializes native compiler pools when it loads, before Vitest parses its options.
    const { withVitestNativeWorkers } = await import("./vitest-process-env.mts");
    await withVitestNativeWorkers(process.argv.slice(2), mode, async () => {
      const { runVitestCli } = await import("./vitest-process.mts");
      await runVitestCli(tool, await load());
    });
  } catch (error) {
    console.error(error);
    process.exitCode = VITEST_INFRASTRUCTURE_EXIT_CODE;
    if (tool) {
      writeFailedTrailer(tool, VITEST_INFRASTRUCTURE_EXIT_CODE);
    }
  }
}
