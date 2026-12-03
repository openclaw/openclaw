import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  type ToolsCatalogResult,
  validateToolsCatalogParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  resolveAgentConfig,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
} from "../../agents/agent-scope.js";
import { resolveConfiguredToolPolicies } from "../../agents/agent-tools.policy.js";
import { isPluginBuiltCoreToolId } from "../../agents/core-tool-facts.js";
import { compileGlobPatterns, matchesAnyGlobPattern } from "../../agents/glob-pattern.js";
import { retainRuntimePluginWork } from "../../agents/runtime-plugin-work.js";
import { resolveSwarmConfig } from "../../agents/subagents/swarm/swarm-config.js";
import {
  listCoreToolSections,
  PROFILE_OPTIONS,
  resolveCoreToolProfiles,
} from "../../agents/tool-catalog.js";
import { summarizeToolDescriptionText } from "../../agents/tool-description-summary.js";
import {
  collectExplicitAllowlist,
  collectExplicitDenylist,
  normalizeToolPolicyName,
} from "../../agents/tool-policy.js";
import { capturePluginLifecycleAuthority } from "../../plugins/registry-lifecycle.js";
import { getActivePluginRegistry } from "../../plugins/runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { getPluginRuntimeLoadContext } from "../../plugins/runtime/load-context.js";
import { createPluginToolAllowlist } from "../../plugins/tool-grant-allowlist.js";
import { createPluginToolMetadataLookup, getPluginToolMeta } from "../../plugins/tool-metadata.js";
import { acquireStandalonePluginToolRegistry } from "../../plugins/tools.js";
import { hasMultipleResidentSessionSharingIdentities } from "../../state/user-profile-list.js";
import { resolveAgentIdOrRespondError } from "./agent-id-shared.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

type ToolCatalogGroup = ToolsCatalogResult["groups"][number];

function summarizeToolParameters(schema: unknown): ToolCatalogGroup["tools"][number]["parameters"] {
  if (!isRecord(schema) || schema.type !== "object" || !isRecord(schema.properties)) {
    return undefined;
  }
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  return Object.entries(schema.properties)
    .filter(([name]) => name.length > 0)
    .map(([name, property]) => {
      const parameter: NonNullable<ToolCatalogGroup["tools"][number]["parameters"]>[number] = {
        name,
        required: required.has(name),
      };
      if (isRecord(property)) {
        parameter.type = normalizeOptionalString(property.type);
        if (typeof property.description === "string") {
          parameter.description = property.description;
        }
      }
      return parameter;
    });
}

export const toolsCatalogHandlers: GatewayRequestHandlers = {
  "tools.catalog": async ({ params, respond, context }) => {
    if (!assertValidParams(params, validateToolsCatalogParams, "tools.catalog", respond)) {
      return;
    }
    const resolved = resolveAgentIdOrRespondError({
      rawAgentId: params.agentId,
      respond,
      cfg: context.getRuntimeConfig(),
    });
    if (!resolved) {
      return;
    }
    const { cfg, agentId } = resolved;
    // Core catalog rows come from static tool sections so profile chips remain
    // stable even before any runtime agent session exists.
    const swarmEnabled = resolveSwarmConfig(cfg, agentId).enabled;
    const groups = listCoreToolSections({
      swarmEnabled,
      personalInstructionsEnabled: hasMultipleResidentSessionSharingIdentities(),
    }).map((section): ToolCatalogGroup => ({
      id: section.id,
      label: section.label,
      source: "core",
      tools: section.tools.map((tool) => ({
        id: tool.id,
        label: tool.label,
        description: tool.description,
        source: "core",
        defaultProfiles: resolveCoreToolProfiles(tool.id),
      })),
    }));
    if (params.includePlugins !== false) {
      const coreRows = new Map(
        groups.flatMap((group) => group.tools.map((tool) => [tool.id, tool] as const)),
      );
      const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
      const agentDir = resolveAgentDir(cfg, agentId);
      const toolContext = {
        config: cfg,
        workspaceDir,
        agentDir,
        agentId,
      };
      const runtimeRegistry =
        getPluginRuntimeGatewayRequestScope()?.pluginRegistry ?? getActivePluginRegistry();
      const loadContext = getPluginRuntimeLoadContext(runtimeRegistry ?? undefined);
      // Catalog inspection uses the Gateway's admitted inventory, not a new synchronous
      // workspace/manifest scan. Factories still receive the requested agent's context.
      const preparedRuntime = loadContext?.metadataSnapshot
        ? {
            loadContext: { ...loadContext, workspaceDir },
            metadataSnapshot: loadContext.metadataSnapshot,
          }
        : undefined;
      const current = runtimeRegistry && capturePluginLifecycleAuthority(runtimeRegistry);
      const assertCurrent = () => {
        if (runtimeRegistry && !current?.()) {
          throw new Error("Plugin catalog generation is no longer available");
        }
      };
      const releaseWork = retainRuntimePluginWork(runtimeRegistry ? [runtimeRegistry] : []);
      let acquisition: Awaited<ReturnType<typeof acquireStandalonePluginToolRegistry>> | undefined;
      try {
        assertCurrent();
        acquisition = await acquireStandalonePluginToolRegistry({
          context: toolContext,
          existingToolNames: new Set(
            [...coreRows.keys()].filter((id) => !isPluginBuiltCoreToolId(id)),
          ),
          toolAllowlist: ["group:plugins"],
          suppressNameConflicts: true,
          allowGatewaySubagentBinding: true,
          preparedRuntime,
          env: loadContext?.env,
          assertInvocationCurrent: assertCurrent,
        });
        assertCurrent();
        const pluginTools = acquisition.resolveTools();
        const catalogRegistry = acquisition.registry;
        const pluginGroups = new Map<string, ToolCatalogGroup>();
        // Key metadata by plugin ownership and tool name so we only project metadata that
        // was registered BY the tool's owning plugin. Without this scoping, plugin-X
        // could override the catalog label/description/risk/tags for another plugin's
        // tool by registering metadata with the same toolName.
        const metadataFor = createPluginToolMetadataLookup(catalogRegistry?.toolMetadata);
        const policies = resolveConfiguredToolPolicies({
          cfg,
          agentTools: resolveAgentConfig(cfg, agentId)?.tools,
        });
        const grants = createPluginToolAllowlist(collectExplicitAllowlist(policies));
        const denies = compileGlobPatterns({
          raw: collectExplicitDenylist(policies),
          normalize: normalizeToolPolicyName,
        });
        const selectable = (name: string, owner: string, optional?: boolean) =>
          !matchesAnyGlobPattern(normalizeToolPolicyName(owner), denies) &&
          ((!optional && grants.includesDefaults) || grants.allowsTool(owner, name));
        function recordCoreOwner(
          row: ToolCatalogGroup["tools"][number],
          owner: string,
          optional?: boolean,
        ) {
          // Discovery includes all plugins. A registration the agent cannot select must not
          // hide another provider of the same tool that the agent can select.
          if (
            !row.pluginId ||
            (row.pluginId !== owner &&
              !selectable(row.id, row.pluginId, row.optional) &&
              selectable(row.id, owner, optional))
          ) {
            row.source = "plugin";
            row.pluginId = owner;
            row.optional = optional;
          }
        }
        const seenToolIds = new Set<string>();
        const appendTool = (
          pluginId: string,
          label: string,
          tool: Omit<ToolCatalogGroup["tools"][number], "source" | "pluginId" | "defaultProfiles">,
        ) => {
          const id = `plugin:${pluginId}`;
          const group: ToolCatalogGroup = pluginGroups.get(id) ?? {
            id,
            label,
            source: "plugin",
            pluginId,
            tools: [],
          };
          group.tools.push({ ...tool, source: "plugin", pluginId, defaultProfiles: [] });
          seenToolIds.add(tool.id);
          pluginGroups.set(id, group);
        };
        for (const tool of pluginTools) {
          const meta = getPluginToolMeta(tool);
          const coreRow = coreRows.get(tool.name);
          if (coreRow) {
            if (meta && !meta.ownerUnverified) {
              recordCoreOwner(coreRow, meta.pluginId, meta.optional);
            }
            continue;
          }
          const pluginId = meta?.pluginId ?? "plugin";
          const ownedMetadata = meta?.pluginId ? metadataFor(meta.pluginId, tool.name) : undefined;
          const parameters = summarizeToolParameters(tool.parameters);
          const fullDescription =
            ownedMetadata?.description ??
            (typeof tool.description === "string" ? tool.description : undefined);
          appendTool(pluginId, pluginId, {
            id: tool.name,
            label:
              normalizeOptionalString(ownedMetadata?.displayName) ??
              normalizeOptionalString(tool.label) ??
              tool.name,
            description: summarizeToolDescriptionText({
              rawDescription: fullDescription,
              displaySummary: tool.displaySummary,
            }),
            fullDescription,
            ...(parameters?.length ? { parameters } : {}),
            optional: meta?.optional,
            risk: ownedMetadata?.risk,
            tags: ownedMetadata?.tags,
          });
        }
        for (const entry of catalogRegistry?.tools ?? []) {
          const names = entry.names.length > 0 ? entry.names : (entry.declaredNames ?? []);
          for (const name of names) {
            const coreRow = coreRows.get(name);
            if (coreRow) {
              // Model-dependent factories can return null in the agent-wide catalog. Use their
              // registered names, never a manifest-wide declaration from an unrelated factory.
              if (isPluginBuiltCoreToolId(name) && entry.names.includes(name)) {
                recordCoreOwner(coreRow, entry.pluginId, entry.optional);
              }
              continue;
            }
            if (seenToolIds.has(name)) {
              continue;
            }
            // Declared-but-unresolved plugin tools still appear so operators can see
            // optional capabilities that may need config before they bind at runtime.
            const ownedMetadata = metadataFor(entry.pluginId, name);
            appendTool(entry.pluginId, entry.pluginName ?? entry.pluginId, {
              id: name,
              label: normalizeOptionalString(ownedMetadata?.displayName) ?? name,
              description:
                summarizeToolDescriptionText({
                  rawDescription: ownedMetadata?.description,
                }) || `Plugin tool from ${entry.pluginName ?? entry.pluginId}`,
              fullDescription: ownedMetadata?.description,
              optional: entry.optional,
              risk: ownedMetadata?.risk,
              tags: ownedMetadata?.tags,
            });
          }
        }
        groups.push(
          ...Array.from(pluginGroups.values(), (group) => {
            group.tools.sort((a, b) => a.id.localeCompare(b.id));
            return group;
            // oxlint-disable-next-line unicorn/no-array-sort -- Array.from creates a fresh, private array.
          }).sort((a, b) => a.label.localeCompare(b.label)),
        );
        assertCurrent();
      } finally {
        try {
          await acquisition?.release();
        } finally {
          releaseWork();
        }
      }
      assertCurrent();
    }
    respond(
      true,
      {
        agentId,
        profiles: PROFILE_OPTIONS.map((profile) => ({ id: profile.id, label: profile.label })),
        groups,
      } satisfies ToolsCatalogResult,
      undefined,
    );
  },
};
