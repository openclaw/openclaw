// Matrix setup module handles plugin onboarding behavior.
import { createNonExitingRuntimeEnv } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach } from "vitest";
import type { WizardPrompter } from "../runtime-api.js";
import type { CoreConfig, MatrixConfig } from "./types.js";

const MATRIX_ENV_KEYS = [
  "MATRIX_HOMESERVER",
  "MATRIX_USER_ID",
  "MATRIX_ACCESS_TOKEN",
  "MATRIX_PASSWORD",
  "MATRIX_DEVICE_ID",
  "MATRIX_DEVICE_NAME",
  "MATRIX_OPS_HOMESERVER",
  "MATRIX_OPS_ACCESS_TOKEN",
] as const;

const previousMatrixEnv = Object.fromEntries(
  MATRIX_ENV_KEYS.map((key) => [key, process.env[key]]),
) as Record<(typeof MATRIX_ENV_KEYS)[number], string | undefined>;

export const matrixConfig = (matrix: MatrixConfig): CoreConfig => ({ channels: { matrix } });

export function installMatrixOnboardingEnvRestoreHooks() {
  afterEach(() => {
    // Restore only the fixed Matrix allowlist; never replay arbitrary keys into host env.
    for (const key of MATRIX_ENV_KEYS) {
      const value = previousMatrixEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
}

export function installMatrixScopedEnvShortcut() {
  process.env.MATRIX_HOMESERVER = "https://matrix.env.example.org";
  process.env.MATRIX_USER_ID = "@env:example.org";
  process.env.MATRIX_PASSWORD = "env-password"; // pragma: allowlist secret
  process.env.MATRIX_ACCESS_TOKEN = "";
  process.env.MATRIX_OPS_HOMESERVER = "https://matrix.ops.env.example.org";
  process.env.MATRIX_OPS_ACCESS_TOKEN = "ops-env-token";
}

export async function runMatrixInteractiveConfigure(params: {
  cfg: CoreConfig;
  prompter: WizardPrompter;
  shouldPromptAccountIds?: boolean;
  forceAllowFrom?: boolean;
  configured?: boolean;
}) {
  const { matrixOnboardingAdapter } = await import("./onboarding.js");
  return await matrixOnboardingAdapter.configureInteractive!({
    cfg: params.cfg,
    runtime: createNonExitingRuntimeEnv(),
    prompter: params.prompter,
    options: undefined,
    accountOverrides: {},
    shouldPromptAccountIds: params.shouldPromptAccountIds ?? false,
    forceAllowFrom: params.forceAllowFrom ?? false,
    configured: params.configured ?? false,
    label: "Matrix",
  });
}

export function createConfiguredMatrixTopLevelConfig(params?: {
  accessToken?: string | { source: "env"; provider: "default"; id: string };
  autoJoin?: "allowlist" | "off";
  autoJoinAllowlist?: string[];
}): CoreConfig {
  return matrixConfig({
    homeserver: "https://matrix.example.org",
    accessToken: params?.accessToken ?? "matrix-token",
    ...(params?.autoJoin ? { autoJoin: params.autoJoin } : {}),
    ...(params?.autoJoinAllowlist ? { autoJoinAllowlist: params.autoJoinAllowlist } : {}),
  });
}
