import { resolveVitestPretestBuildMode } from "./vitest-build-prerequisites.mts";
import { normalizeVitestConfigPath, resolveVitestConfigArg } from "./vitest-process-env.mts";
import { resolveVitestRuntimeCliSelections } from "./vitest-runtime-selection.mts";

export function resolveIsolatedVitestBuild(
  argv: string[],
  env: NodeJS.ProcessEnv,
): { profile: "ciArtifacts" | "qaRuntime"; privateQa: boolean; declarations?: true } | undefined {
  const config = normalizeVitestConfigPath(resolveVitestConfigArg(argv) ?? "vitest.config.ts");
  if (config === "test/vitest/vitest.ui-e2e.config.ts") {
    return { profile: "ciArtifacts", privateQa: true };
  }
  if (config === "test/vitest/vitest.e2e.config.ts") {
    return { profile: "qaRuntime", privateQa: true, declarations: true };
  }
  const mode = resolveVitestPretestBuildMode(resolveVitestRuntimeCliSelections(config, argv, env));
  return mode ? { profile: "qaRuntime", privateQa: mode === "private-qa" } : undefined;
}
