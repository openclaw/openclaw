import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import {
  isCoreCodingSurfaceToolName,
  isKnownCoreToolId,
  listCoreToolFactoryDescriptors,
} from "../tool-catalog.js";
import { buildDeclaredToolAllowlistContext } from "../tool-policy-declared-context.js";
import {
  expandToolGroups,
  normalizeToolPolicyName,
  toolPolicyRestrictsTools,
} from "../tool-policy.js";

export type PluginHarnessToolPolicy = { allow?: string[]; deny?: string[] };

const hostedTools = new Set(
  listCoreToolFactoryDescriptors()
    .map(({ name }) => normalizeToolPolicyName(name))
    .filter((name) => !isCoreCodingSurfaceToolName(name)),
);

export function resolveHarnessSafeDenies(
  policies: Array<PluginHarnessToolPolicy | undefined>,
  auditedToolNames: readonly string[] | undefined,
  nativeToolNames: readonly string[] | undefined,
  context: Partial<
    Pick<EmbeddedRunAttemptParams, "config" | "workspaceDir" | "preparedModelRuntime">
  >,
): ReadonlySet<string> | undefined {
  if (!auditedToolNames && !nativeToolNames?.length) {
    return undefined;
  }
  const candidates = auditedToolNames
    ? new Set(auditedToolNames.map(normalizeToolPolicyName))
    : hostedTools;
  const denied = expandToolGroups(policies.flatMap((policy) => policy?.deny ?? []));
  const safe = new Set(denied.filter((name) => candidates.has(name)));
  for (const name of nativeToolNames ?? []) {
    safe.delete(normalizeToolPolicyName(name));
  }
  const pluginDenies = [...safe].filter((name) => !isKnownCoreToolId(name));
  if (auditedToolNames && pluginDenies.length) {
    const declared = buildDeclaredToolAllowlistContext({
      config: context.config,
      workspaceDir: context.workspaceDir,
      metadataSnapshot: context.preparedModelRuntime?.metadataSnapshot,
    });
    const plugins = new Set(Array.from(declared?.pluginToolNames ?? [], normalizeToolPolicyName));
    for (const name of pluginDenies) {
      if (!plugins.has(name)) {
        safe.delete(name);
      }
    }
  }
  return safe;
}

export function toolPolicyRestrictsHarnessNativeTools(
  policy: PluginHarnessToolPolicy | undefined,
  safeDenyToolNames: ReadonlySet<string> | undefined,
): boolean {
  if (!safeDenyToolNames || !policy || toolPolicyRestrictsTools({ allow: policy.allow })) {
    return toolPolicyRestrictsTools(policy);
  }
  return expandToolGroups(policy.deny).some((name) => !safeDenyToolNames.has(name));
}

export function policyDeniesAllTools(policy?: { deny?: string[] }): boolean {
  return expandToolGroups(policy?.deny).includes("*");
}
