import { sanitizeHostExecEnv } from "../../infra/host-env-security.js";
import {
  CLAUDE_SELECTED_AUTH_ENV_KEYS,
  CLI_BACKEND_PRESERVE_ENV,
  parseCliBackendPreserveEnv,
} from "./execute-logging.js";
import type { PreparedCliRunContext } from "./types.js";

type ChildEnvBackend = Pick<
  PreparedCliRunContext["preparedBackend"],
  "backend" | "env" | "resetEnv" | "secretInput"
>;

/**
 * The environment a local CLI child starts from: the Gateway process, minus the backend's
 * clearEnv, plus backend and prepared overrides. Preparation and execution both call this,
 * so what a history owner is derived from is the environment the child actually receives.
 */
export function resolveCliChildEnv(
  preparedBackend: ChildEnvBackend,
  overrides?: Record<string, string>,
  defaults?: Record<string, string>,
): {
  env: Record<string, string>;
  selectedClaudeClearEnv: Set<string> | undefined;
} {
  const { backend } = preparedBackend;
  const clearEnv = [...(backend.clearEnv ?? []), ...(preparedBackend.resetEnv ?? [])];
  const preparedBackendEnv = preparedBackend.env ?? {};
  const hasSelectedClaudeAuth =
    Boolean(preparedBackend.secretInput) ||
    [...CLAUDE_SELECTED_AUTH_ENV_KEYS].some((key) => Object.hasOwn(preparedBackendEnv, key));
  const selectedClaudeClearEnv = hasSelectedClaudeAuth ? new Set(clearEnv) : undefined;
  const configuredBackendEnv = Object.fromEntries(
    Object.entries(backend.env ?? {}).filter(([key]) => !selectedClaudeClearEnv?.has(key)),
  );
  const backendEnv = { ...configuredBackendEnv, ...preparedBackendEnv };
  const env = sanitizeHostExecEnv({
    baseEnv: { ...process.env, ...defaults },
    blockPathOverrides: true,
  });
  const preservedEnv = parseCliBackendPreserveEnv(process.env[CLI_BACKEND_PRESERVE_ENV]);
  for (const key of clearEnv) {
    if (!preservedEnv.has(key) || selectedClaudeClearEnv?.has(key)) {
      delete env[key];
    }
  }
  if (Object.keys(backendEnv).length > 0) {
    Object.assign(
      env,
      sanitizeHostExecEnv({
        baseEnv: {},
        overrides: backendEnv,
        blockPathOverrides: true,
      }),
    );
  }
  Object.assign(env, overrides);
  // Claude's native login must never enter the separate host-managed usage tier.
  delete env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST;
  return { env, selectedClaudeClearEnv };
}
