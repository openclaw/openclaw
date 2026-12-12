import path from "node:path";

export type GlobalDotEnvPathInputs = {
  stateEnvPath: string;
  home: string | undefined;
  env: NodeJS.ProcessEnv;
  additionalEnvPaths?: string[];
};

export type GlobalDotEnvPaths = {
  globalEnvPaths: string[];
  gatewayEnvPath: string | undefined;
};

export function deriveGlobalDotEnvPaths(inputs: GlobalDotEnvPathInputs): GlobalDotEnvPaths {
  const { stateEnvPath, home, env, additionalEnvPaths } = inputs;
  const globalEnvPaths = [...new Set([stateEnvPath, ...(additionalEnvPaths ?? [])])];
  if (!home) {
    return { globalEnvPaths, gatewayEnvPath: undefined };
  }
  const defaultStateEnvPath = path.join(home, ".openclaw", ".env");
  const hasExplicitNonDefaultStateDir =
    Boolean(env.OPENCLAW_STATE_DIR?.trim()) &&
    path.resolve(stateEnvPath) !== path.resolve(defaultStateEnvPath);
  return {
    globalEnvPaths,
    gatewayEnvPath: hasExplicitNonDefaultStateDir
      ? undefined
      : path.join(home, ".config", "openclaw", "gateway.env"),
  };
}
