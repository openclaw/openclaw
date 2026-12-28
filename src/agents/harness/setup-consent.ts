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
  return `${label} will run on the Gateway host under its own permissions. OpenClaw’s optional native tool and sandbox restrictions, including workspace-only restrictions, will not be enforced for this harness. OpenClaw-hosted tools keep their own policy checks.\n\nRemember this choice for ${agentName}. New chats using ${label} will use Full access with sandbox off, and your scheduled automations on ${agentName} can use it unless they limit their tools.`;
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
