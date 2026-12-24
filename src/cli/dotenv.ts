import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { loadGlobalRuntimeDotEnvFiles, loadWorkspaceDotEnvFile } from "../infra/dotenv.js";
import { tryProcessCwd } from "../infra/safe-cwd.js";
import { isRemoteAgentDispatchInvocation, resolveCliArgvInvocation } from "./argv-invocation.js";
import { resolveCliContainerTarget } from "./container-target.js";
import { recordDoctorDotEnvOverrides } from "./doctor-recovery-command.js";
import { isGatewayRunInvocationArgv } from "./gateway-run-argv.js";

export function loadCliDotEnv(opts?: { loadGlobalEnv?: boolean }) {
  const cwd = tryProcessCwd();
  if (cwd) {
    loadWorkspaceDotEnvFile(path.join(cwd, ".env"));
  }

  if (opts?.loadGlobalEnv === false) {
    return;
  }
  const stateDir = resolveStateDir(process.env);
  const loaded = loadGlobalRuntimeDotEnvFiles({ stateEnvPath: path.join(stateDir, ".env") });
  recordDoctorDotEnvOverrides(stateDir, [
    ...loaded.stateEnvAppliedKeys,
    ...loaded.gatewayEnvAppliedKeys,
  ]);
}

export async function loadCliDotEnvForEarlyDiagnostic(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (resolveCliContainerTarget(argv, env)) {
    return;
  }
  const invocation = resolveCliArgvInvocation(argv);
  if (invocation.commandPath[0] === "agent" && invocation.commandPath[1] === "exec") {
    return;
  }
  if (isRemoteAgentDispatchInvocation(invocation)) {
    const { loadGatewayDispatchCliDotEnv } = await import("./gateway-dispatch-dotenv.js");
    await loadGatewayDispatchCliDotEnv();
    return;
  }
  loadCliDotEnv({
    loadGlobalEnv: invocation.hasHelpOrVersion || !isGatewayRunInvocationArgv(argv),
  });
}
