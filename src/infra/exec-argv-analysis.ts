import type { ExecCommandAnalysis } from "./exec-command-analysis-types.js";
import { resolveCommandResolutionFromArgv } from "./exec-command-resolution.js";
import {
  normalizeExecutableToken,
  POSIX_PARSEABLE_SHELL_WRAPPERS,
} from "./exec-wrapper-resolution.js";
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
    const shell = normalizeExecutableToken(plan.argv[0] ?? "");
    if (
      plan.shellInlineCommand === null &&
      POSIX_PARSEABLE_SHELL_WRAPPERS.has(shell) &&
      shell !== "fish"
    ) {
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
