import type { ExecCommandAnalysis } from "./exec-command-analysis-types.js";
import { isPosixScriptShell, resolveCommandResolutionFromArgv } from "./exec-command-resolution.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";

export async function analyzeArgvCommand(params: {
  argv: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<ExecCommandAnalysis> {
  const argv =
    params.argv.some((entry) => !entry.trim()) &&
    !isPosixScriptShell(resolveExecWrapperTrustPlan(params.argv).argv[0] ?? "")
      ? params.argv.filter((entry) => entry.trim().length > 0)
      : [...params.argv];
  if (argv.length === 0) {
    return { ok: false, reason: "empty argv", segments: [] };
  }
  return {
    ok: true,
    segments: [
      {
        raw: argv.join(" "),
        argv,
        sourceArgv: [...params.argv],
        resolution: await resolveCommandResolutionFromArgv(argv, params.cwd, params.env),
      },
    ],
  };
}
