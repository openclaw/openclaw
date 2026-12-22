import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { z } from "zod";
import type { ChannelIngressQueue } from "../channels/message/ingress-queue.js";
import type {
  ChannelIngressLegacyImport,
  ChannelIngressLegacyImportResult,
} from "../channels/message/ingress-queue.migration.js";
import type { ChannelDoctorConfigMutation } from "../channels/plugins/types.adapters.js";
import type { LegacyConfigRule } from "../config/legacy.shared.js";
import type { SessionAcpMeta, SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.js";
import type {
  OpenKeyedStoreOptions,
  PluginDoctorRawStateEntry,
  PluginStateKeyedStore,
} from "../plugin-state/plugin-state-store.js";
import { coerceDoctorSessionRouteStateOwners } from "./doctor-session-route-state-owner-types.js";
import type { PluginManifestDoctorContract } from "./manifest-types.js";
import type { OpenClawPluginCliContext } from "./plugin-registration.types.js";

export type PluginDoctorStateMigrationDetection = {
  preview: string[];
};

export type PluginDoctorCronJob = {
  storeKey: string;
  id: string;
  sortOrder: number;
  definitionJson: string;
  definition: Record<string, unknown> | null;
  invalidReason?: string;
};

export type PluginDoctorCronInventory = {
  jobs: PluginDoctorCronJob[];
};

export type PluginDoctorCronChange = {
  job: PluginDoctorCronJob;
  definition: Record<string, unknown> | null;
};

export type PluginDoctorStateMigrationContext = {
  runAgentWorker?: (
    agentId: string,
    operation: (assertCurrent: () => void) => Promise<void>,
  ) => Promise<void>;
  inspectCronJobs?: () => Promise<PluginDoctorCronInventory>;
  repairCronJobs?: (
    inventory: PluginDoctorCronInventory,
    changes: readonly PluginDoctorCronChange[],
  ) => Promise<{ changed: number; backupPath?: string; warnings?: string[] }>;
  inspectAcpSessionClaims?: () => Promise<{
    claims: PluginDoctorAcpSessionClaim[];
    incomplete: string[];
  }>;
  updateAcpSessionIdentity?: (input: {
    claim: PluginDoctorAcpSessionClaim;
    runtimeSessionName: string;
    acpxRecordId: string;
  }) => void;
  openPluginStateKeyedStore: <T>(options: OpenKeyedStoreOptions) => PluginStateKeyedStore<T>;
  importPluginStateEntries?: (
    options: OpenKeyedStoreOptions,
    entries: readonly { key: string; value: unknown; createdAt: number; ttlMs?: number }[],
  ) => void;
  getPluginStateCapacity?: () => { liveEntries: number; maxEntries: number };
  readPluginStateEntriesInKeyRange?: (
    namespace: string,
    range: { prefix: string; after?: string; limit: number },
  ) => PluginDoctorRawStateEntry[];
  readSessionIdentityEvidenceBatch?: (
    requests: readonly { agentId: string; sessionId: string }[],
  ) => Promise<
    (
      | { agentId: string; sessionId: string; state: "current"; sessionKey: string }
      | { agentId: string; sessionId: string; state: "absent" | "unknown" }
    )[]
  >;
  deletePluginStateEntriesIfUnchanged?: (
    namespace: string,
    entries: readonly PluginDoctorRawStateEntry[],
  ) => { deleted: number; changed: number };
  movePluginStateEntriesIfUnchanged?: (
    namespace: string,
    moves: readonly { source: PluginDoctorRawStateEntry; targetKey: string }[],
  ) => { moved: number; changed: number };
  repairPluginStateEntries?: (
    namespace: string,
    replacements: readonly { entry: PluginDoctorRawStateEntry; value: unknown }[],
  ) => Promise<{ changes: string[]; warnings: string[] }>;
  channelIngressQueues?: readonly PluginDoctorChannelIngressQueueAccess[];
};

export type PluginDoctorAcpSessionClaim = {
  agentId: string;
  sessionKey: string;
  binding: Pick<SessionEntry, "sessionId" | "lifecycleRevision" | "sessionStartedAt">;
  meta: SessionAcpMeta;
};

export type PluginDoctorChannelIngressQueueInspection<TPayload, TMetadata = unknown> = Pick<
  ChannelIngressQueue<TPayload, TMetadata>,
  "listPending" | "listClaims" | "listFailed"
>;

export type PluginDoctorChannelIngressQueueAccess = {
  channelId: string;
  assertCurrent?: () => void;
  importLegacyEntries?: (params: {
    accountId: string;
    entries: readonly ChannelIngressLegacyImport[];
  }) => ChannelIngressLegacyImportResult;
  openChannelIngressQueueForInspection: <TPayload, TMetadata = unknown>(options?: {
    accountId?: string;
  }) => PluginDoctorChannelIngressQueueInspection<TPayload, TMetadata>;
  listChannelIngressQueueAccountIds: () => Promise<string[]>;
  openChannelIngressQueue?: <
    TPayload,
    TMetadata = unknown,
    TCompletedMetadata = unknown,
  >(options?: {
    accountId?: string;
  }) => ChannelIngressQueue<TPayload, TMetadata, TCompletedMetadata>;
};

type PluginDoctorStateMigrationInput = {
  invocationPurpose?: "startup" | "doctor";
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  stateDir: string;
  oauthDir: string;
  serviceWorkspaceDir?: string;
  context: PluginDoctorStateMigrationContext;
};

export type PluginDoctorRecoveryCliContext = Pick<
  OpenClawPluginCliContext,
  "program" | "parentPath" | "config"
> &
  Pick<PluginDoctorStateMigrationInput, "env" | "stateDir"> & {
    context: Pick<PluginDoctorStateMigrationContext, "openPluginStateKeyedStore">;
  };

export type PluginDoctorRecoveryCliRegistrar = (
  params: PluginDoctorRecoveryCliContext,
) => void | Promise<void>;

type PluginDoctorStateMigrationResult = {
  changes: string[];
  warnings: string[];
  notices?: string[];
  warningDisposition?: "recoverable";
};

export type PluginDoctorMigrationBackupResource = {
  path: string;
  kind: "sqlite" | "file" | "directory";
};

export type PluginDoctorMigrationBackupWarning = {
  kind: "undeclared-migration-resources";
  pluginId: string;
  message: string;
};

export type PluginDoctorStateMigration = {
  id: string;
  label: string;
  sqliteOnly?: {
    family: "state" | "agent" | "workboard" | "logbook" | "team-reports";
    postgresNote?: string;
  };
  doctorOnly?: boolean;
  phase?: "after-session-repair";
  collectBackupResources?: (
    params: Pick<
      PluginDoctorStateMigrationInput,
      "config" | "env" | "stateDir" | "serviceWorkspaceDir"
    > & {
      requireLocalResources?: boolean;
    },
  ) =>
    | readonly PluginDoctorMigrationBackupResource[]
    | Promise<readonly PluginDoctorMigrationBackupResource[]>;
  detectLegacyState: (
    params: PluginDoctorStateMigrationInput,
  ) =>
    | Promise<PluginDoctorStateMigrationDetection | null>
    | PluginDoctorStateMigrationDetection
    | null;
  migrateLegacyState: (
    params: PluginDoctorStateMigrationInput,
  ) => Promise<PluginDoctorStateMigrationResult> | PluginDoctorStateMigrationResult;
};

export type PluginDoctorStateMigrationEntry = {
  pluginId: string;
  channelIds: string[];
  trustedForDurableStores?: boolean;
  migration: PluginDoctorStateMigration;
};

export type PluginDoctorProviderRename = {
  from: string;
  to: string;
  baseUrl: string;
};

export type PluginDoctorContractModule = {
  registerRecoveryCli?: unknown;
  historicalWebhookListener?: unknown;
  normalizeHistoricalWebhookConfig?: unknown;
  legacyConfigRules?: unknown;
  normalizeCompatibilityConfig?: unknown;
  providerRenames?: unknown;
  resolveSessionStoreAgentIds?: unknown;
  /**
   * @deprecated Declare static ownership in openclaw.plugin.json sessionRouteStateOwners.
   * Removal plan: remove the module fallback in OpenClaw 2027.1 after external plugins migrate.
   */
  sessionRouteStateOwners?: unknown;
  stateMigrations?: unknown;
};

export type PluginDoctorCompatibilityNormalizer = (params: {
  cfg: OpenClawConfig;
}) => ChannelDoctorConfigMutation;

type PluginDoctorSessionStoreAgentIdsResolver = (params: {
  cfg: OpenClawConfig;
}) => readonly string[];

function coerceLegacyConfigRules(value: unknown): LegacyConfigRule[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is LegacyConfigRule => {
    const candidate = asOptionalObjectRecord(entry);
    return Array.isArray(candidate?.path) && typeof candidate?.message === "string";
  });
}

function coerceNormalizeCompatibilityConfig(
  value: unknown,
): PluginDoctorCompatibilityNormalizer | undefined {
  return typeof value === "function" ? (value as PluginDoctorCompatibilityNormalizer) : undefined;
}

function coerceSessionStoreAgentIdsResolver(
  value: unknown,
): PluginDoctorSessionStoreAgentIdsResolver | undefined {
  return typeof value === "function"
    ? (value as PluginDoctorSessionStoreAgentIdsResolver)
    : undefined;
}

function isPluginDoctorStateMigration(value: unknown): value is PluginDoctorStateMigration {
  const candidate = asOptionalObjectRecord(value);
  return (
    typeof candidate?.id === "string" &&
    candidate.id.trim().length > 0 &&
    typeof candidate.label === "string" &&
    candidate.label.trim().length > 0 &&
    typeof candidate.detectLegacyState === "function" &&
    typeof candidate.migrateLegacyState === "function"
  );
}

function coercePluginDoctorStateMigrations(value: unknown): PluginDoctorStateMigration[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(isPluginDoctorStateMigration).map((migration) => {
    const result: PluginDoctorStateMigration = {
      id: migration.id.trim(),
      label: migration.label.trim(),
      doctorOnly: migration.doctorOnly === true ? true : undefined,
      phase: migration.phase === "after-session-repair" ? migration.phase : undefined,
      collectBackupResources: migration.collectBackupResources,
      detectLegacyState: migration.detectLegacyState,
      migrateLegacyState: migration.migrateLegacyState,
    };
    if (migration.sqliteOnly !== undefined) {
      result.sqliteOnly = z
        .strictObject({
          family: z.enum(["state", "agent", "workboard", "logbook", "team-reports"]),
          postgresNote: z.string().trim().min(1).optional(),
        })
        .parse(migration.sqliteOnly);
    }
    return result;
  });
}

function coerceProviderRenames(value: unknown): PluginDoctorProviderRename[] {
  return z
    .array(
      z
        .object({
          from: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/),
          to: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/),
          baseUrl: z.string().url(),
        })
        .refine(({ from, to }) => from !== to),
    )
    .parse(value ?? []);
}

function isPluginDoctorRecoveryCliRegistrar(
  value: unknown,
): value is PluginDoctorRecoveryCliRegistrar {
  return typeof value === "function";
}

export function coercePluginDoctorContractModule(
  mod: PluginDoctorContractModule,
  allowedChannels?: readonly string[],
) {
  const defaultExport = (mod as { default?: PluginDoctorContractModule }).default;
  const historicalWebhookListener = z
    .object({
      channelId: z
        .string()
        .trim()
        .min(1)
        .refine(
          (id) => !allowedChannels || allowedChannels.includes(id),
          "Historical webhook listener channel must belong to the plugin",
        ),
      port: z.number().int().min(1).max(65535),
      host: z.string().trim().min(1).optional(),
      preserveAuthoredActivation: z.literal(true).optional(),
    })
    .optional()
    .parse(
      mod.historicalWebhookListener === undefined
        ? defaultExport?.historicalWebhookListener
        : mod.historicalWebhookListener,
    );
  const rules = coerceLegacyConfigRules(defaultExport?.legacyConfigRules ?? mod.legacyConfigRules);
  const normalizeCompatibilityConfig = coerceNormalizeCompatibilityConfig(
    mod.normalizeCompatibilityConfig ?? defaultExport?.normalizeCompatibilityConfig,
  );
  const normalizeHistoricalWebhookConfig = coerceNormalizeCompatibilityConfig(
    mod.normalizeHistoricalWebhookConfig ?? defaultExport?.normalizeHistoricalWebhookConfig,
  );
  const resolveSessionStoreAgentIds = coerceSessionStoreAgentIdsResolver(
    mod.resolveSessionStoreAgentIds ?? defaultExport?.resolveSessionStoreAgentIds,
  );
  const sessionRouteStateOwners = coerceDoctorSessionRouteStateOwners(
    mod.sessionRouteStateOwners ?? defaultExport?.sessionRouteStateOwners,
  );
  const stateMigrations = coercePluginDoctorStateMigrations(
    mod.stateMigrations ?? defaultExport?.stateMigrations,
  );
  const recoveryCli = mod.registerRecoveryCli ?? defaultExport?.registerRecoveryCli;
  if (recoveryCli !== undefined && !isPluginDoctorRecoveryCliRegistrar(recoveryCli)) {
    throw new Error("Doctor registerRecoveryCli must be a function");
  }
  const registerRecoveryCli = recoveryCli;
  const providerRenames = coerceProviderRenames(
    mod.providerRenames ?? defaultExport?.providerRenames,
  );
  const summary: Record<keyof PluginManifestDoctorContract, boolean> = {
    recoveryCli: Boolean(registerRecoveryCli),
    configRepair:
      rules.length > 0 || Boolean(normalizeCompatibilityConfig) || providerRenames.length > 0,
    resolveSessionStoreAgentIds: Boolean(resolveSessionStoreAgentIds),
    sessionRouteStateOwners: sessionRouteStateOwners.length > 0,
    stateMigrations: stateMigrations.length > 0,
  };
  return {
    historicalWebhookListener,
    normalizeHistoricalWebhookConfig,
    rules,
    normalizeCompatibilityConfig,
    providerRenames,
    resolveSessionStoreAgentIds,
    sessionRouteStateOwners,
    stateMigrations,
    registerRecoveryCli,
    summary,
  };
}

export type PluginDoctorHistoricalWebhookListener = NonNullable<
  ReturnType<typeof coercePluginDoctorContractModule>["historicalWebhookListener"]
>;
