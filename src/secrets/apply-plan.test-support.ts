import fs from "node:fs/promises";
import path from "node:path";
import {
  createOpenAiProviderConfig,
  OPENAI_API_KEY_ENV_REF,
  writeJsonFile,
  type ApplyFixture,
} from "./apply.test-support.js";
import type { SecretsApplyPlan } from "./plan.js";
export function stripVolatileConfigMeta(input: string): Record<string, unknown> {
  const parsed = JSON.parse(input) as Record<string, unknown> & { meta?: Record<string, unknown> };
  if (parsed.meta) {
    delete parsed.meta.lastTouchedAt;
  }
  return parsed;
}

export function createPlan(
  params: Pick<SecretsApplyPlan, "targets" | "options" | "providerUpserts" | "providerDeletes">,
): SecretsApplyPlan {
  return {
    version: 1,
    protocolVersion: 1,
    generatedAt: new Date().toISOString(),
    generatedBy: "manual",
    ...params,
  };
}

export const targetPlan = (...targets: SecretsApplyPlan["targets"]) =>
  createPlan({ targets, options: NO_SCRUB });

export const NO_SCRUB = {
  scrubEnv: false,
  scrubAuthProfilesForProviderTargets: false,
  scrubLegacyAuthJson: false,
};

type Target = SecretsApplyPlan["targets"][number];
export function createAuthTarget(
  agentId = "main",
  profileId = "openai:default",
  authProfileProvider?: string,
): Target {
  return {
    type: "auth-profiles.api_key.key",
    path: `profiles.${profileId}.key`,
    pathSegments: ["profiles", profileId, "key"],
    agentId,
    ref: OPENAI_API_KEY_ENV_REF,
    ...(authProfileProvider ? { authProfileProvider } : {}),
  };
}
export const createOpenAiProviderTarget = (overrides: Partial<Target> = {}): Target => ({
  type: "models.providers.apiKey",
  path: "models.providers.openai.apiKey",
  providerId: "openai",
  ref: OPENAI_API_KEY_ENV_REF,
  ...overrides,
});

export function createOpenAiExecProviderPlan(): SecretsApplyPlan {
  return targetPlan(
    createOpenAiProviderTarget({
      ref: { source: "exec", provider: "execmain", id: "providers/openai/apiKey" },
    }),
  );
}

export function createPluginProviderPlan(): SecretsApplyPlan {
  return createPlan({
    providerUpserts: {
      vault: {
        source: "exec",
        pluginIntegration: { pluginId: "vault", integrationId: "vault" },
      },
    },
    targets: [],
  });
}

export async function writeOpenAiExecResolverConfig(fixture: ApplyFixture, execLogPath: string) {
  const execScriptPath = path.join(fixture.rootDir, "resolver.sh");
  await fs.writeFile(
    execScriptPath,
    [
      "#!/bin/sh",
      `printf 'x\\n' >> ${JSON.stringify(execLogPath)}`,
      "cat >/dev/null",
      'printf \'{"protocolVersion":1,"values":{"providers/openai/apiKey":"sk-openai-exec"}}\'', // pragma: allowlist secret
    ].join("\n"),
    { encoding: "utf8", mode: 0o700 },
  );

  await writeJsonFile(fixture.configPath, {
    secrets: {
      providers: {
        execmain: {
          source: "exec",
          command: execScriptPath,
          jsonOnly: true,
          timeoutMs: 20_000,
          noOutputTimeoutMs: 10_000,
        },
      },
    },
    models: { providers: { openai: createOpenAiProviderConfig() } },
  });
}

export const SCRUB_OPTIONS = {
  scrubEnv: true,
  scrubAuthProfilesForProviderTargets: true,
  scrubLegacyAuthJson: true,
};
