import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { DEFAULT_HUB_PERCENTILE } from "./page-budget.js";
import { parseRecallGate, RecallGateConfig, type RecallGatePolicy } from "./recall-gate.js";
import { AGENT_ID, STORE_KEY, type GrantAccess } from "./stores-contract.js";
export const agentIdPattern = new RegExp(AGENT_ID);

const NamedStore = Type.Object(
  {
    label: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
    agents: Type.Array(Type.String({ pattern: AGENT_ID }), { maxItems: 100 }),
  },
  { additionalProperties: false },
);
type NamedStore = Static<typeof NamedStore>;
export const StoresSection = Type.Record(Type.String({ pattern: STORE_KEY }), NamedStore, {
  additionalProperties: false,
});
export type StoresSection = Static<typeof StoresSection>;

const SemanticSearch = Type.Record(
  Type.String({ pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$" }),
  Type.Object(
    {
      provider: Type.String({ pattern: "^[a-z0-9][a-z0-9_-]{0,63}$" }),
      model: Type.String({ minLength: 1, maxLength: 200, pattern: "\\S" }),
      minScore: Type.Number({ exclusiveMinimum: 0, maximum: 1 }),
    },
    { additionalProperties: false },
  ),
  { additionalProperties: false },
);
export type SemanticPolicy = Static<typeof SemanticSearch>[string];
export const PluginConfig = Type.Object(
  {
    semanticSearch: Type.Optional(SemanticSearch),
    operatorRead: Type.Optional(Type.Boolean({ default: true })),
    writesEnabled: Type.Optional(Type.Boolean({ default: true })),
    stores: Type.Optional(StoresSection),
    pageBudgets: Type.Optional(
      Type.Object(
        {
          hubPercentile: Type.Optional(
            Type.Number({
              minimum: 50,
              maximum: 99.9,
              description:
                "Authored-link degree percentile, within each store partition, at which a page counts as a hub and gets the smaller body budget. Default 90.",
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    maintenance: Type.Optional(
      Type.Object(
        {
          enabled: Type.Optional(
            Type.Boolean({
              description:
                "Run the scheduled maintenance pass over every configured store. Default true.",
            }),
          ),
          schedule: Type.Optional(
            Type.String({
              minLength: 9,
              maxLength: 100,
              description: "Five-field cron expression. Default 30 3 * * * (03:30 daily).",
            }),
          ),
          timezone: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 100,
              description:
                "IANA time zone for the schedule. Default: the Gateway host's time zone.",
            }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    recallGate: Type.Optional(RecallGateConfig),
  },
  { additionalProperties: false },
);
export type PluginConfig = Static<typeof PluginConfig>;
type MaintenanceSettings = {
  enabled: boolean;
  schedule: string;
  timezone: string;
};
export type Policy = {
  semanticSearch?: Static<typeof SemanticSearch>;
  operatorRead: boolean;
  writesEnabled: boolean;
  hubPercentile: number;
  maintenance: MaintenanceSettings;
  recallGate?: RecallGatePolicy;
};
const DEFAULT_MAINTENANCE_SCHEDULE = "30 3 * * *";

export const STORES_CONFIG_PATH = ["plugins", "entries", "knowledge", "config", "stores"] as const;

export function parsePolicy(config: Record<string, unknown> | undefined): Policy {
  const value = config ?? {};
  if (!Check(PluginConfig, value)) {
    throw new Error("Knowledge configuration is invalid; review plugins.entries.knowledge.config.");
  }
  const maintenance = value.maintenance ?? {};
  const recallGate = parseRecallGate(value.recallGate);
  return {
    ...(value.semanticSearch ? { semanticSearch: value.semanticSearch } : {}),
    operatorRead: value.operatorRead ?? true,
    writesEnabled: value.writesEnabled ?? true,
    hubPercentile: value.pageBudgets?.hubPercentile ?? DEFAULT_HUB_PERCENTILE,
    maintenance: {
      enabled: maintenance.enabled ?? true,
      schedule: maintenance.schedule ?? DEFAULT_MAINTENANCE_SCHEDULE,
      timezone: maintenance.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
    ...(recallGate ? { recallGate } : {}),
  };
}

export function readStoresSection(hostConfig: unknown): unknown {
  let node: unknown = hostConfig;
  for (const key of STORES_CONFIG_PATH) {
    if (!node || typeof node !== "object") {
      return {};
    }
    // SAFETY: node is a non-null object (checked above); an absent key reads undefined.
    node = (node as Record<string, unknown>)[key];
  }
  return node ?? {};
}

export const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).toSorted(([a], [b]) => a.localeCompare(b)))
      : v,
  );

export function storesRevision(section: unknown): string {
  return createHash("sha256")
    .update(canonicalJson(section ?? {}))
    .digest("hex");
}

export type Membership = {
  section: StoresSection;
  revision: string;
  assigned: ReadonlyMap<string, string>;
  invalid: ReadonlySet<string>;
  issues: string[];
};

export function parseMembership(raw: unknown): Membership {
  const revision = storesRevision(raw),
    issues: string[] = [];
  const assigned = new Map<string, string>(),
    invalid = new Set<string>();
  if (!Check(StoresSection, raw)) {
    const entries: unknown[] = Object.values(raw && typeof raw === "object" ? raw : {});
    for (const entry of entries) {
      const agents = entry && typeof entry === "object" && "agents" in entry ? entry.agents : [];
      for (const agent of Array.isArray(agents) ? agents : []) {
        if (typeof agent === "string") {
          invalid.add(agent);
        }
      }
    }
    return {
      section: {},
      revision,
      assigned,
      invalid,
      issues: [
        "The stores configuration is invalid; affected agents are unavailable until it is repaired.",
      ],
    };
  }
  const labels = new Map<string, string>();
  for (const [key, store] of Object.entries(raw)) {
    const label = (store.label ?? key).trim().toLowerCase();
    if (labels.has(label)) {
      issues.push(`Stores "${labels.get(label)}" and "${key}" share a display name.`);
    }
    labels.set(label, key);
    for (const agent of store.agents) {
      const previous = assigned.get(agent);
      if (previous !== undefined && previous !== key) {
        invalid.add(agent);
        issues.push(`Agent "${agent}" is assigned to both "${previous}" and "${key}".`);
      } else {
        assigned.set(agent, key);
      }
    }
  }
  for (const agent of invalid) {
    assigned.delete(agent);
  }
  return { section: raw, revision, assigned, invalid, issues };
}

export type Binding = `agent:${string}` | `named:${string}`;
export function effectiveBinding(membership: Membership, agentId: string): Binding | undefined {
  if (membership.invalid.has(agentId)) {
    return undefined;
  }
  const key = membership.assigned.get(agentId);
  return key === undefined ? `agent:${agentId}` : `named:${key}`;
}

export type ConversationGrants = Record<string, GrantAccess>;
export const grantsRevision = (grants: ConversationGrants) => storesRevision(grants);

export function coveringGrant(
  grants: ConversationGrants,
  sessionKey: string,
): GrantAccess | undefined {
  for (let key = sessionKey; ;) {
    if (Object.hasOwn(grants, key)) {
      return grants[key];
    }
    const at = key.lastIndexOf(":");
    if (at <= 0) {
      return undefined;
    }
    key = key.slice(0, at);
  }
}
