import type { PluginEntryConfig } from "../config/types.plugins.js";
import type { PluginOrigin } from "./plugin-origin.types.js";

type PluginHookPolicy = PluginEntryConfig["hooks"];

export function resolvePromptInjectionAllowed(policy?: PluginHookPolicy): boolean {
  return policy?.allowPromptModification !== false;
}

export function resolveConversationAccessAllowed(
  origin: PluginOrigin | "official",
  policy?: PluginHookPolicy,
  accepted?: boolean,
): boolean {
  const configured = policy?.allowConversationAccess;
  if (configured !== undefined) {
    return configured;
  }
  return origin === "bundled" || accepted === true;
}

export function resolveModelRequestAllowed(policy?: PluginHookPolicy): boolean {
  return policy?.allowModelRequest === true;
}
