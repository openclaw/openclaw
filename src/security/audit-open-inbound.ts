import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  resolveChannelDmPolicy,
  type ChannelDmAllowFromMode,
} from "../channels/plugins/dm-access.js";
import { GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA } from "../config/bundled-channel-config-metadata.generated.js";
import {
  collectChannelDmPolicyMetadata,
  collectChannelSchemaMetadataWithOwnership,
  type ChannelDmPolicyMetadata,
} from "../config/channel-config-metadata.js";
import { resolveChannelSchemaSelection } from "../config/channel-schema-selection.js";
import { resolveLookupChildSchema } from "../config/schema.lookup.js";
import { asSchemaObject, type ConfigJsonSchemaObject } from "../config/schema.shared.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolvePluginControlPlaneWorkspace } from "../plugins/control-plane-workspace.js";
import type { PluginRegistrySnapshot } from "../plugins/plugin-registry-snapshot.js";
import { inlineLocalSchemaRefs } from "../shared/json-schema-defaults.js";

export type OpenInboundPolicy = {
  path: string;
  kind: "group" | "dm";
  resolved?: true;
};

type InboundPolicyMetadata = {
  dmPolicies?: ReadonlyMap<string, ChannelDmPolicyMetadata>;
  schemas?: ReadonlyMap<string, ConfigJsonSchemaObject>;
};

export async function loadInboundPolicyMetadata(
  config: OpenClawConfig,
  options: {
    env: NodeJS.ProcessEnv;
    stateDir: string;
    workspaceDir?: string;
    index?: PluginRegistrySnapshot;
  },
): Promise<InboundPolicyMetadata> {
  if (!config.channels) {
    return {};
  }
  const { loadPluginManifestRegistryForPluginRegistry } =
    await import("../plugins/plugin-registry.js");
  const registry = loadPluginManifestRegistryForPluginRegistry({
    config,
    ...options,
    workspaceDir: resolvePluginControlPlaneWorkspace({ config, ...options }).workspaceDir,
    includeDisabled: true,
  });
  const selection = resolveChannelSchemaSelection(registry, config, options.env);
  const schemas = new Map<string, ConfigJsonSchemaObject>();
  for (const entry of collectChannelSchemaMetadataWithOwnership(registry, selection)) {
    if (!entry.configSchema || !Object.hasOwn(config.channels, entry.id)) {
      continue;
    }
    const schema = asSchemaObject(inlineLocalSchemaRefs(entry.configSchema));
    if (schema) {
      schemas.set(entry.id, schema);
    }
  }
  return { dmPolicies: collectChannelDmPolicyMetadata(registry, selection), schemas };
}

export function listConfiguredOpenInboundPolicyPaths(
  cfg: OpenClawConfig,
  metadata: InboundPolicyMetadata = {},
): OpenInboundPolicy[] {
  const policies: OpenInboundPolicy[] = [];
  visitConfiguredOpenInboundPolicies(cfg, {
    ...metadata,
    onOpenGroupPolicy: (path) => policies.push({ path, kind: "group" }),
    onOpenDmPolicy: (path) => policies.push({ path, kind: "dm" }),
  });
  return policies.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function declaresPolicy(
  schema: ConfigJsonSchemaObject | null,
  key: "groupPolicy" | "dmPolicy" | "dm.policy" | "policy",
): boolean {
  return Boolean(
    schema &&
    ((key === "dm.policy"
      ? declaresPolicy(schema.properties?.dm ?? null, "policy")
      : Object.hasOwn(schema.properties ?? {}, key)) ||
      [schema.anyOf, schema.oneOf, schema.allOf].some((branches) =>
        branches?.some((branch) => declaresPolicy(branch, key)),
      )),
  );
}

export function visitConfiguredOpenInboundPolicies(
  cfg: OpenClawConfig,
  options: InboundPolicyMetadata & {
    onOpenGroupPolicy: (path: string, record: Record<string, unknown>) => void;
    onOpenDmPolicy?: (path: string) => void;
  },
): void {
  const policySchemas = new Map<ConfigJsonSchemaObject, boolean>();
  const hasPolicyScope = (schema: ConfigJsonSchemaObject): boolean => {
    const cached = policySchemas.get(schema);
    if (cached !== undefined) {
      return cached;
    }
    const result =
      declaresPolicy(schema, "groupPolicy") ||
      Boolean(
        options.onOpenDmPolicy &&
        (declaresPolicy(schema, "dmPolicy") || declaresPolicy(schema, "dm.policy")),
      ) ||
      [
        ...Object.values(schema.properties ?? {}),
        ...Object.values(schema.patternProperties ?? {}),
        schema.additionalProperties,
        ...(schema.anyOf ?? []),
        ...(schema.oneOf ?? []),
        ...(schema.allOf ?? []),
      ].some((node) => {
        const child = asSchemaObject(node);
        return child !== null && hasPolicyScope(child);
      });
    policySchemas.set(schema, result);
    return result;
  };
  const visit = (
    record: Record<string, unknown>,
    scope: string,
    mode: ChannelDmAllowFromMode,
    schema: ConfigJsonSchemaObject | null,
    baseScope: "channel" | "account" | false,
  ) => {
    if (record.groupPolicy === "open" && (baseScope || declaresPolicy(schema, "groupPolicy"))) {
      options.onOpenGroupPolicy(`${scope}.groupPolicy`, record);
    }
    if (options.onOpenDmPolicy && resolveChannelDmPolicy({ account: record, mode }) === "open") {
      const nestedWins =
        mode === "nestedOnly"
          ? asNullableRecord(record.dm)?.policy != null
          : record.dmPolicy == null;
      if (baseScope || declaresPolicy(schema, nestedWins ? "dm.policy" : "dmPolicy")) {
        options.onOpenDmPolicy(`${scope}.${nestedWins ? "dm.policy" : "dmPolicy"}`);
      }
    }
    for (const [key, nested] of Object.entries(record)) {
      const child = asNullableRecord(nested);
      if (!child) {
        continue;
      }
      const childSchema = schema && resolveLookupChildSchema(schema, key);
      if (baseScope === "channel" && key === "accounts") {
        for (const [accountId, value] of Object.entries(child)) {
          const account = asNullableRecord(value);
          if (account) {
            visit(
              account,
              `${scope}.accounts.${accountId}`,
              mode,
              childSchema && resolveLookupChildSchema(childSchema, accountId),
              "account",
            );
          }
        }
      } else if (childSchema && hasPolicyScope(childSchema)) {
        visit(child, `${scope}.${key}`, mode, childSchema, false);
      }
    }
  };
  for (const [id, channel] of Object.entries(cfg.channels ?? {})) {
    const record = asNullableRecord(channel);
    if (record && id !== "modelByChannel" && id !== "tools") {
      const bundled = GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA.find(
        (entry) => entry.channelId === id || entry.aliases?.includes(id),
      );
      const schema =
        options.schemas?.get(id) ??
        options.schemas?.get(bundled?.channelId ?? "") ??
        bundled?.schema ??
        null;
      const mode =
        options.dmPolicies?.get(id)?.dmAllowFromMode ??
        options.dmPolicies?.get(bundled?.channelId ?? "")?.dmAllowFromMode ??
        "topOnly";
      visit(record, `channels.${id}`, mode, schema, "channel");
    }
  }
}
