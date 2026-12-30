import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { loadGlobalRuntimeDotEnvFiles, loadWorkspaceDotEnvFile } from "../infra/dotenv.js";
import { tryProcessCwd } from "../infra/safe-cwd.js";
import { isRemoteAgentDispatchInvocation, resolveCliArgvInvocation } from "./argv-invocation.js";
import { resolveCliContainerTarget } from "./container-target.js";
import { isGatewayRunInvocationArgv } from "./gateway-run-argv.js";
import { readCliProfileProjectedEnvDefaults } from "./profile.js";

export function loadCliDotEnv(opts?: { loadGlobalEnv?: boolean }) {
  const cwd = tryProcessCwd();
  if (cwd) {
    loadWorkspaceDotEnvFile(path.join(cwd, ".env"));
  }

  if (opts?.loadGlobalEnv === false) {
    return;
  }
  const projectedDefaults = readCliProfileProjectedEnvDefaults(process.env);
  const applied = loadGlobalRuntimeDotEnvFiles({
    stateEnvPath: path.join(resolveStateDir(process.env), ".env"),
    overrideKeys: projectedDefaults.keys(),
  });
  const dotenvAppliedConfigPath = [
    ...applied.stateEnvAppliedKeys,
    ...applied.gatewayEnvAppliedKeys,
  ].some((key) => key.toUpperCase() === "OPENCLAW_CONFIG_PATH");
  const projectedStateDir = projectedDefaults.get("OPENCLAW_STATE_DIR");
  const projectedConfigPath = projectedDefaults.get("OPENCLAW_CONFIG_PATH");
  if (
    !dotenvAppliedConfigPath &&
    projectedStateDir !== undefined &&
    projectedConfigPath !== undefined &&
    process.env.OPENCLAW_STATE_DIR !== projectedStateDir &&
    process.env.OPENCLAW_CONFIG_PATH === projectedConfigPath
  ) {
    delete process.env.OPENCLAW_CONFIG_PATH;
  }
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
