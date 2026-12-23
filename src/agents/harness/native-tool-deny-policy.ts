import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import { isKnownCoreToolId } from "../tool-catalog.js";
import { buildDeclaredToolAllowlistContext } from "../tool-policy-declared-context.js";
import { isToolAllowedByPolicies } from "../tool-policy-match.js";
import {
  expandToolGroups,
  normalizeToolPolicyName,
  toolPolicyRestrictsTools,
} from "../tool-policy.js";

const HARNESS_HOSTED_TOOL_NAMES = [
  "web_search",
  "ask_user",
  "image_generate",
  "get_goal",
  "create_goal",
  "update_goal",
] as const;

export type PluginHarnessToolPolicy = { allow?: string[]; deny?: string[] };

export function resolveHarnessSafeDenies(
  policies: Array<PluginHarnessToolPolicy | undefined>,
  auditedToolNames: readonly string[] | undefined,
  context: Partial<
    Pick<EmbeddedRunAttemptParams, "config" | "workspaceDir" | "preparedModelRuntime">
  >,
): ReadonlySet<string> | undefined {
  if (!auditedToolNames) {
    return undefined;
  }
  const audited = new Set(auditedToolNames.map(normalizeToolPolicyName));
  const safe = new Set([...audited].filter(isKnownCoreToolId));
  const pluginDenies = new Set(
    policies
      .flatMap((policy) => expandToolGroups(policy?.deny))
      .map(normalizeToolPolicyName)
      .filter((name) => audited.has(name) && !safe.has(name)),
  );
  if (pluginDenies.size > 0) {
    const declared = buildDeclaredToolAllowlistContext({
      config: context.config,
      workspaceDir: context.workspaceDir,
      metadataSnapshot: context.preparedModelRuntime?.metadataSnapshot,
    });
    for (const name of declared?.pluginToolNames ?? []) {
      if (pluginDenies.has(name)) {
        safe.add(name);
      }
    }
  }
  return safe;
}

export function collectHarnessSafeDeniedToolNames(
  policies: Array<PluginHarnessToolPolicy | undefined>,
  safeDenyToolNames: ReadonlySet<string> | undefined,
): string[] {
  if (!safeDenyToolNames) {
    return [];
  }
  return [
    ...new Set(
      policies
        .flatMap((policy) => expandToolGroups(policy?.deny ?? []))
        .map(normalizeToolPolicyName)
        .filter((name) => safeDenyToolNames.has(name)),
    ),
  ].toSorted();
}

export function toolPolicyRestrictsHarnessNativeTools(
  policy: PluginHarnessToolPolicy | undefined,
  safeDenyToolNames: ReadonlySet<string> | undefined,
): boolean {
  if (!safeDenyToolNames || !policy || toolPolicyRestrictsTools({ allow: policy.allow })) {
    return toolPolicyRestrictsTools(policy);
  }
  return expandToolGroups(policy.deny ?? []).some((deniedName) => {
    const normalized = normalizeToolPolicyName(deniedName);
    return !safeDenyToolNames.has(normalized);
  });
}

export function allowsConversationHarnessTools(
  policy: PluginHarnessToolPolicy,
  conversationPolicies: Array<PluginHarnessToolPolicy | undefined>,
  nativeToolNames: readonly string[],
): boolean {
  return [...nativeToolNames, ...HARNESS_HOSTED_TOOL_NAMES].every(
    (name) =>
      isToolAllowedByPolicies(name, [policy]) ||
      !isToolAllowedByPolicies(name, conversationPolicies),
  );
}

export function policyDeniesAllTools(policy?: { deny?: string[] }): boolean {
  return expandToolGroups(policy?.deny ?? []).some(
    (entry) => normalizeToolPolicyName(entry) === "*",
  );
}
