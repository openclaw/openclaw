import { normalizeArrayBackedTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { CORE_TOOL_DEFINITIONS } from "../../../../src/agents/core-tool-facts.js";
import { createToolPolicyMatcher } from "../../../../src/agents/tool-policy-match.js";
import {
  buildPluginToolGroups,
  expandPolicyWithPluginGroups,
  normalizeToolList,
  normalizeToolPolicyName,
  resolveToolProfilePolicy,
  type ToolPolicyLike,
} from "../../../../src/agents/tool-policy.js";
import type { ToolsCatalogResult } from "../../api/types.ts";
import type { AgentDisplayTools } from "./display.ts";

/** The editable configuration, not a prediction of a particular session's inventory. */
export function agentToolSettingsPolicy(
  global: AgentDisplayTools,
  agent: AgentDisplayTools,
  catalog: ToolsCatalogResult | null,
) {
  const groups = buildPluginToolGroups({
    tools:
      catalog?.groups.flatMap((group) =>
        group.tools.map((tool) => ({
          name: tool.id,
          pluginId: tool.pluginId ?? group.pluginId,
        })),
      ) ?? [],
    toolMeta: ({ pluginId }) => (pluginId ? { pluginId } : undefined),
  });
  // Group-wide rules also cover built-in rows when the plugin catalog is unavailable.
  groups.all.push(
    ...CORE_TOOL_DEFINITIONS.filter((tool) => tool.pluginBuilt).map((tool) => tool.id),
  );
  const matches = (policy?: ToolPolicyLike) =>
    createToolPolicyMatcher(
      expandPolicyWithPluginGroups(
        {
          allow: normalizeArrayBackedTrimmedStringList(policy?.allow),
          deny: normalizeArrayBackedTrimmedStringList(policy?.deny),
        },
        groups,
      ),
    );
  const globalPermits = matches(global);
  const agentPermits = matches(agent);
  const profilePermits = matches(resolveToolProfilePolicy(agent.profile ?? global.profile));
  const localExtras = normalizeArrayBackedTrimmedStringList(agent.alsoAllow);
  const extras = localExtras ?? normalizeArrayBackedTrimmedStringList(global.alsoAllow) ?? [];
  const extraPermits = extras.length ? matches({ allow: extras }) : () => false;

  function resolve(id: string) {
    const blocked = !globalPermits(id);
    const denied = !agentPermits(id);
    const baseAllowed = profilePermits(id);
    const extraAllowed = extraPermits(id);
    const allowed = !blocked && !denied && (baseAllowed || extraAllowed);
    return {
      blocked,
      denied,
      baseAllowed,
      extraAllowed,
      allowed,
      inherited: allowed && !baseAllowed && localExtras === undefined,
    };
  }

  function change(ids: string[], enabled: boolean) {
    let allow = localExtras && new Set(normalizeToolList(localExtras));
    const deny = new Set(normalizeToolList(normalizeArrayBackedTrimmedStringList(agent.deny)));
    for (const id of ids) {
      const { blocked, baseAllowed, extraAllowed } = resolve(id);
      if (enabled && blocked) {
        continue;
      }
      const name = normalizeToolPolicyName(id);
      if (enabled) {
        deny.delete(name);
        if (!baseAllowed && (localExtras || !extraAllowed)) {
          // An agent list replaces the inherited list. Only take a copy when a grant changes.
          (allow ??= new Set(normalizeToolList(extras))).add(name);
        }
      } else {
        allow?.delete(name);
        deny.add(name);
      }
    }
    return { alsoAllow: allow && [...allow], deny: [...deny] };
  }
  return { resolve, change };
}
