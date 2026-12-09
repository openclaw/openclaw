import path from "node:path";

export type GlobalDotEnvPathInputs = {
  stateEnvPath: string;
  // Undefined when no home source resolves. The gateway.env fallback is
  // home-relative, so without a home there is no fallback path to probe.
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
  // No home means no gateway.env fallback path can be built (so none is probed).
  // Callers that must not throw on a missing home (the CLI startup gate) pass
  // undefined; loaders with a guaranteed home pass a resolved string.
  if (!home) {
    return { globalEnvPaths, gatewayEnvPath: undefined };
  }
  const defaultStateEnvPath = path.join(home, ".openclaw", ".env");
  // Guard with Boolean(...): an empty/whitespace OPENCLAW_STATE_DIR is not an
  // explicit override (resolveStateDir ignores empty values too).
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
