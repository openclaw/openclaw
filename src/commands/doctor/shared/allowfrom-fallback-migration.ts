import { expectDefined } from "@openclaw/normalization-core";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import { normalizeAnyChannelId } from "../../../channels/registry.js";
import { GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA } from "../../../config/bundled-channel-config-metadata.generated.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { getDoctorChannelCapabilities } from "../channel-capabilities.js";
import { iterateDoctorChannelAccounts } from "./allowlist.js";
import { hasRestrictedOpenDm, resolveDoctorDmAccess } from "./open-policy-allowfrom.js";

const PSEUDO_CHANNEL_KEYS = new Set(["defaults", "modelByChannel", "tools"]);
const ACCOUNT_SCHEMA_WILDCARD = "*";
const CHANNEL_GROUP_ALLOW_FROM_PATH = ["groupAllowFrom"] as const;
const ACCOUNT_GROUP_ALLOW_FROM_PATH = [
  "accounts",
  ACCOUNT_SCHEMA_WILDCARD,
  "groupAllowFrom",
] as const;

type ChannelRecord = Record<string, unknown>;
type SchemaPath = readonly string[];

function normalizeAllowFrom(raw: unknown): string[] {
  return normalizeUniqueStringEntries(Array.isArray(raw) ? raw : []);
}

function readDmAllowFrom(
  channelName: string,
  account: ChannelRecord,
  parent?: ChannelRecord,
): string[] {
  return normalizeAllowFrom(resolveDoctorDmAccess(channelName, { account, parent }).allowFrom);
}

function schemaAllowsConfigPath(schema: unknown, path: SchemaPath): boolean {
  if (path.length === 0) {
    return true;
  }
  const node = asNullableRecord(schema);
  if (!node) {
    return true;
  }

  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = node[key];
    if (Array.isArray(branches)) {
      return branches.some((branch) => schemaAllowsConfigPath(branch, path));
    }
  }
  const allOf = Array.isArray(node.allOf) ? node.allOf : undefined;
  if (allOf) {
    return allOf.every((branch) => schemaAllowsConfigPath(branch, path));
  }

  const segment = expectDefined(path[0], "schema path segment");
  const rest = path.slice(1);
  const properties = asNullableRecord(node.properties);
  if (segment !== ACCOUNT_SCHEMA_WILDCARD && properties && Object.hasOwn(properties, segment)) {
    return schemaAllowsConfigPath(expectDefined(properties[segment], "schema property"), rest);
  }

  const additionalProperties = node.additionalProperties;
  if (additionalProperties === false) {
    return false;
  }
  if (additionalProperties && typeof additionalProperties === "object") {
    return schemaAllowsConfigPath(additionalProperties, rest);
  }
  return true;
}

function generatedSchemaAllowsGroupAllowFrom(channelName: string, path: SchemaPath): boolean {
  const normalizedChannelId = normalizeAnyChannelId(channelName);
  const schema = GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA.find(
    (entry) => entry.channelId === channelName || entry.channelId === normalizedChannelId,
  )?.schema;
  return schema !== undefined && schemaAllowsConfigPath(schema, path);
}

export const namesGroupSender = (value: unknown) =>
  typeof value === "number" || normalizeOptionalString(value) !== undefined;

function migrateRecord(params: {
  account: ChannelRecord;
  canWriteGroupAllowFrom: boolean;
  channelName: string;
  changes: string[];
  defaultGroupPolicy?: unknown;
  parent?: ChannelRecord;
  parentHadGroupAllowFrom?: boolean;
  prefix: string;
}): void {
  const groupAllowFrom = params.account.groupAllowFrom ?? params.parent?.groupAllowFrom;
  if (
    !params.canWriteGroupAllowFrom ||
    Array.isArray(params.account.groupAllowFrom) ||
    namesGroupSender(groupAllowFrom) ||
    params.parentHadGroupAllowFrom ||
    (params.account.groupPolicy ?? params.parent?.groupPolicy ?? params.defaultGroupPolicy) ===
      "disabled"
  ) {
    return;
  }
  const ownAllowFrom = readDmAllowFrom(params.channelName, params.account);
  if (Array.isArray(params.parent?.groupAllowFrom) && ownAllowFrom.length === 0) {
    return;
  }
  const allowFrom = readDmAllowFrom(params.channelName, params.account, params.parent);
  if (allowFrom.length === 0) {
    return;
  }
  params.account.groupAllowFrom = allowFrom;
  const noun = allowFrom.length === 1 ? "entry" : "entries";
  params.changes.push(
    `${params.prefix}.groupAllowFrom: copied ${allowFrom.length} sender ${noun} from allowFrom for explicit group allowlist.`,
  );
}

export function maybeRepairGroupAllowFromFallback(cfg: OpenClawConfig): {
  config: OpenClawConfig;
  changes: string[];
} {
  const channels = asNullableRecord(cfg.channels);
  if (!channels) {
    return { config: cfg, changes: [] };
  }

  const next = structuredClone(cfg);
  const nextChannels = next.channels as Record<string, ChannelRecord>;
  const changes: string[] = [];

  for (const [channelName, channelConfig] of Object.entries(nextChannels)) {
    if (
      PSEUDO_CHANNEL_KEYS.has(channelName) ||
      !channelConfig ||
      typeof channelConfig !== "object"
    ) {
      continue;
    }
    if (channelConfig.enabled === false) {
      continue;
    }
    if (!getDoctorChannelCapabilities(channelName).groupAllowFromFallbackToAllowFrom) {
      continue;
    }

    const hadGroupAllowFrom = Array.isArray(channelConfig.groupAllowFrom);
    const inheritors = [...iterateDoctorChannelAccounts(channelConfig, channelName)].filter(
      ({ account }) => !Array.isArray(account.groupAllowFrom),
    );
    const canWriteChannelGroupAllowFrom =
      !inheritors.some((entry) => hasRestrictedOpenDm(channelName, entry)) &&
      generatedSchemaAllowsGroupAllowFrom(channelName, CHANNEL_GROUP_ALLOW_FROM_PATH);
    migrateRecord({
      account: channelConfig,
      defaultGroupPolicy: nextChannels.defaults?.groupPolicy,
      canWriteGroupAllowFrom: canWriteChannelGroupAllowFrom,
      channelName,
      changes,
      prefix: `channels.${channelName}`,
    });

    const accounts = asNullableRecord(channelConfig.accounts);
    if (!accounts) {
      continue;
    }
    const canWriteAccountGroupAllowFrom = generatedSchemaAllowsGroupAllowFrom(
      channelName,
      ACCOUNT_GROUP_ALLOW_FROM_PATH,
    );
    for (const [accountId, accountConfig] of Object.entries(accounts)) {
      const account = asNullableRecord(accountConfig);
      if (!account || account.enabled === false) {
        continue;
      }
      migrateRecord({
        account,
        defaultGroupPolicy: nextChannels.defaults?.groupPolicy,
        canWriteGroupAllowFrom:
          canWriteAccountGroupAllowFrom &&
          !hasRestrictedOpenDm(channelName, { account, parent: channelConfig }),
        channelName,
        changes,
        parent: channelConfig,
        parentHadGroupAllowFrom: hadGroupAllowFrom,
        prefix: `channels.${channelName}.accounts.${accountId}`,
      });
    }
  }

  return { config: changes.length > 0 ? next : cfg, changes };
}
