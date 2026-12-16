import {
  hasRememberedNativeRuntimeConsent,
  rememberNativeRuntimeConsent,
} from "../../config/native-runtime-consent.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { WizardPrompter } from "../../wizard/prompts.js";
import type { AgentHarness } from "./types.js";

export function nativeRuntimeConsentTitle(label: string): string {
  return `Use ${label}’s native permissions?`;
}

export function nativeRuntimeConsentDescription(label: string, agentName: string): string {
  return `${label} will run on the Gateway host under its own permissions. Remember this choice for ${agentName} on unrestricted turns from a live owner. This does not change chat permissions, turn off a sandbox, or override tool and approval policies.`;
}

export async function requestNativeRuntimeConsent(params: {
  config: OpenClawConfig;
  agentId: string;
  harness: Pick<AgentHarness, "id" | "label" | "executionEnvironment">;
  prompter?: WizardPrompter;
  assertCurrent?: () => void;
}): Promise<OpenClawConfig> {
  const { config, agentId, harness, prompter } = params;
  params.assertCurrent?.();
  if (
    harness.executionEnvironment !== "host-only" ||
    hasRememberedNativeRuntimeConsent(config, agentId, harness.id) ||
    !prompter
  ) {
    return config;
  }
  const agentName = config.agents?.entries?.[agentId]?.name ?? agentId;
  await prompter.select({
    message: `${nativeRuntimeConsentTitle(harness.label)}\n\n${nativeRuntimeConsentDescription(harness.label, agentName)}`,
    options: [{ value: "continue", label: "Continue" }],
  });
  params.assertCurrent?.();
  return rememberNativeRuntimeConsent(config, agentId, harness.id);
}
