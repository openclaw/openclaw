import type { HealthCheck } from "openclaw/plugin-sdk/health";
import { OPENAI_DAYBREAK_MODEL_IDS } from "./model-route-contract.js";

function isDeprecatedDaybreakRef(value: string): boolean {
  const ref = value.trim().split("@")[0];
  const modelId = ref?.startsWith("openai/") ? ref.slice("openai/".length) : ref;
  return OPENAI_DAYBREAK_MODEL_IDS.some((id) => id === modelId);
}

export const daybreakAliasHealthCheck: HealthCheck = {
  id: "openai/daybreak-alias-retirement",
  kind: "plugin",
  source: "openai",
  description: "Find deprecated Daybreak aliases without choosing replacement models.",
  async detect({ cfg, env }) {
    const { inspectDoctorModelReferences } =
      await import("openclaw/plugin-sdk/doctor-repair-runtime");
    const inventory = await inspectDoctorModelReferences({
      cfg,
      env,
      matches: isDeprecatedDaybreakRef,
    });
    const paths = inventory.references.map((reference) => reference.path);

    return [
      ...inventory.warnings.map((message) => ({
        checkId: "openai/daybreak-alias-retirement",
        severity: "warning" as const,
        source: "openai",
        message,
      })),
      ...(paths.length
        ? [
            {
              checkId: "openai/daybreak-alias-retirement",
              severity: "warning" as const,
              source: "openai",
              message: `Daybreak Blue/Red aliases are deprecated (${paths.join(", ")}). No automatic replacement was made. Check which specific model ID and Access program your account supports. Run openclaw doctor --fix --replace-model with a JSON mapping containing from, to and accessProgram. See https://docs.openclaw.ai/cli/doctor/running#daybreak-alias-migration for an example.`,
            },
          ]
        : []),
    ];
  },
};

export function registerOpenAIDoctorChecks(host: {
  getHealthCheck: (id: string) => HealthCheck | undefined;
  registerHealthCheck: (check: HealthCheck) => void;
}): void {
  if (host.getHealthCheck(daybreakAliasHealthCheck.id) === daybreakAliasHealthCheck) {
    return;
  }
  host.registerHealthCheck(daybreakAliasHealthCheck);
}
