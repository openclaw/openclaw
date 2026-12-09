// Shared derivation of the global dotenv file set.
//
// The CLI startup gate (shouldLoadCliDotEnv) and the loader
// (resolveGlobalDotEnvFiles) must agree on which files can supply env vars.
// This helper owns the non-obvious part: the ~/.config/openclaw/gateway.env
// compatibility fallback and the condition that suppresses it for an explicit
// non-default state dir. Callers resolve stateEnvPath/home themselves so this
// module stays pure and can be imported without the dotenv parser or config
// stack — important for the CLI startup fast path.
import path from "node:path";

export type GlobalDotEnvPathInputs = {
  /** The state-dir .env path, already resolved by the caller. */
  stateEnvPath: string;
  /** The resolved home directory, already resolved by the caller. */
  home: string;
  env: NodeJS.ProcessEnv;
  additionalEnvPaths?: string[];
};

export type GlobalDotEnvPaths = {
  /** state-dir .env plus explicit additional paths, first-wins order. */
  globalEnvPaths: string[];
  /** ~/.config/openclaw/gateway.env fallback, omitted for a non-default state dir. */
  gatewayEnvPath: string | undefined;
};

/**
 * Derive the exact file paths the global dotenv loader reads.
 *
 * The gateway.env fallback is gated on using the default state dir: an explicit
 * non-default state dir owns its environment, so the home-level fallback must
 * not leak in. This mirrors the loader's pre-existing contract.
 */
export function deriveGlobalDotEnvPaths(inputs: GlobalDotEnvPathInputs): GlobalDotEnvPaths {
  const { stateEnvPath, home, env, additionalEnvPaths } = inputs;
  const globalEnvPaths = [...new Set([stateEnvPath, ...(additionalEnvPaths ?? [])])];
  const defaultStateEnvPath = path.join(home, ".openclaw", ".env");
  const hasExplicitNonDefaultStateDir =
    env.OPENCLAW_STATE_DIR?.trim() !== undefined &&
    path.resolve(stateEnvPath) !== path.resolve(defaultStateEnvPath);
  return {
    globalEnvPaths,
    gatewayEnvPath: hasExplicitNonDefaultStateDir
      ? undefined
      : path.join(home, ".config", "openclaw", "gateway.env"),
  };
}
