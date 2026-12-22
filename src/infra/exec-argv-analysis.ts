import type { ExecCommandAnalysis } from "./exec-command-analysis-types.js";
import { isPosixScriptShell, resolveCommandResolutionFromArgv } from "./exec-command-resolution.js";
import { resolveExecWrapperTrustPlan } from "./exec-wrapper-trust-plan.js";

export async function analyzeArgvCommand(params: {
  argv: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<ExecCommandAnalysis> {
  let argv = params.argv.filter((entry) => entry.trim().length > 0);
  if (argv.length === 0) {
    return { ok: false, reason: "empty argv", segments: [] };
  }
  if (argv.length !== params.argv.length) {
    const plan = resolveExecWrapperTrustPlan(argv);
    if (plan.shellInlineCommand === null && isPosixScriptShell(plan.argv[0] ?? "")) {
      argv = [...params.argv];
    }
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
