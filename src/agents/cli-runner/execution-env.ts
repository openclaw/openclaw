import { sanitizeHostExecEnv } from "../../infra/host-env-security.js";
import { mergeProcessEnv } from "../../infra/process-env.js";
import {
  applySkillEnvOverridesFromSnapshot,
  getActiveSkillEnvOverlay,
} from "../../skills/runtime/env-overrides.js";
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

export function resolveCliChildEnv(
  preparedBackend: ChildEnvBackend,
  overrides?: Record<string, string>,
  defaults?: Record<string, string>,
): {
  env: Record<string, string>;
  selectedClaudeClearEnv: Set<string> | undefined;
} {
  const isWin32 = process.platform === "win32";
  const normalizeCliEnvKey = (key: string) => (isWin32 ? key.toUpperCase() : key);
  const { backend } = preparedBackend;
  const clearEnv = [...(backend.clearEnv ?? []), ...(preparedBackend.resetEnv ?? [])];
  const preparedBackendEnv = preparedBackend.env ?? {};
  const preparedBackendEnvKeys = isWin32
    ? new Set(Object.keys(preparedBackendEnv).map(normalizeCliEnvKey))
    : undefined;
  const hasSelectedClaudeAuth =
    Boolean(preparedBackend.secretInput) ||
    [...CLAUDE_SELECTED_AUTH_ENV_KEYS].some((key) =>
      preparedBackendEnvKeys
        ? preparedBackendEnvKeys.has(normalizeCliEnvKey(key))
        : Object.hasOwn(preparedBackendEnv, key),
    );
  const selectedClaudeClearEnv = hasSelectedClaudeAuth ? new Set(clearEnv) : undefined;
  const selectedClaudeClearKeys = selectedClaudeClearEnv
    ? new Set(Array.from(selectedClaudeClearEnv, normalizeCliEnvKey))
    : undefined;
  const configuredBackendEnv = Object.fromEntries(
    Object.entries(backend.env ?? {}).filter(
      ([key]) => !selectedClaudeClearKeys?.has(normalizeCliEnvKey(key)),
    ),
  );
  const backendEnv = { ...configuredBackendEnv, ...preparedBackendEnv };
  const env = sanitizeHostExecEnv({
    baseEnv: mergeProcessEnv([getActiveSkillEnvOverlay(), process.env, defaults]),
    blockPathOverrides: true,
  });
  const preservedEnv = new Set(
    Array.from(
      parseCliBackendPreserveEnv(process.env[CLI_BACKEND_PRESERVE_ENV]),
      normalizeCliEnvKey,
    ),
  );
  const keysToClear = new Set<string>();
  for (const key of clearEnv) {
    const normalizedKey = normalizeCliEnvKey(key);
    if (!preservedEnv.has(normalizedKey) || selectedClaudeClearKeys?.has(normalizedKey)) {
      keysToClear.add(normalizedKey);
    }
  }
  if (keysToClear.size > 0) {
    for (const existingKey of Object.keys(env)) {
      if (keysToClear.has(normalizeCliEnvKey(existingKey))) {
        delete env[existingKey];
      }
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
  delete env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST;
  return { env, selectedClaudeClearEnv };
}

/**
 * Execution layers the run's skill env overrides onto the process environment right before it
 * builds the child environment. Apply the same snapshot here, synchronously, so preparation
 * resolves the login and config root the child will actually run under.
 */
export function resolvePreparedCliChildEnv(
  params: Pick<PreparedCliRunContext["params"], "skillsSnapshot" | "controlOperation" | "config">,
  preparedBackend: ChildEnvBackend,
): Record<string, string> {
  const restoreSkillEnv =
    params.skillsSnapshot && !params.controlOperation
      ? applySkillEnvOverridesFromSnapshot({
          snapshot: params.skillsSnapshot,
          config: params.config,
        })
      : undefined;
  try {
    return resolveCliChildEnv(preparedBackend).env;
  } finally {
    restoreSkillEnv?.();
  }
}
