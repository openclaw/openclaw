import { existsSync } from "node:fs";
import path from "node:path";
import type { OpenClawStateDatabaseSchemaMigration } from "openclaw/plugin-sdk/doctor-repair-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import type { PluginDoctorStateMigration } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveVoiceCallStorePath } from "./src/store-path.js";
import { preferredProviderVoice } from "./src/tts-provider-voice.js";
import { stateMigrations as retiredStateMigrations } from "./state-retention-api.js";

const VOICE_CALL_IDS = ["voice-call", "@openclaw/voice-call"];
const SPEAKER_ALIASES = ["voice", "voiceId", "voiceName"] as const;

function* legacySpeakerSettings(value: unknown) {
  const config = asOptionalRecord(value);
  const numbers = asOptionalRecord(config?.numbers);
  // Repair each route before it inherits the defaults. Otherwise a default
  // speakerVoice masks the route's legacy voice during the deep merge.
  for (const scope of [config, ...Object.values(numbers ?? {})]) {
    const tts = asOptionalRecord(asOptionalRecord(scope)?.tts);
    for (const [provider, settings] of Object.entries(asOptionalRecord(tts?.providers) ?? {})) {
      const record = asOptionalRecord(settings);
      if (record && SPEAKER_ALIASES.some((key) => typeof record[key] === "string")) {
        yield { provider, record };
      }
    }
  }
}

export const legacyConfigRules = VOICE_CALL_IDS.map((id) => ({
  path: ["plugins", "entries", id, "config"],
  match: (value: unknown) => !legacySpeakerSettings(value).next().done,
  message: 'Voice Call TTS settings use legacy speaker fields. Run "openclaw doctor --fix".',
}));

export function normalizeCompatibilityConfig({ cfg }: { cfg: OpenClawConfig }) {
  const config = structuredClone(cfg);
  let repaired = false;
  for (const id of VOICE_CALL_IDS) {
    const plugin = config.plugins?.entries?.[id]?.config;
    for (const { provider, record } of legacySpeakerSettings(plugin)) {
      repaired = true;
      // The Voice Call manifest accepts both aliases for a single field on
      // these providers. Other providers keep the generic name and ID slots.
      const field =
        provider === "elevenlabs"
          ? "speakerVoiceId"
          : provider === "openai" || provider === "microsoft" || provider === "edge"
            ? "speakerVoice"
            : undefined;
      if (field) {
        const preferred =
          preferredProviderVoice(record) ?? normalizeOptionalString(record.voiceName);
        if (preferred && !normalizeOptionalString(record[field])) {
          record[field] = preferred;
        }
      }
      for (const key of SPEAKER_ALIASES) {
        if (typeof record[key] !== "string") {
          continue;
        }
        if (!field) {
          record[key === "voiceId" ? "speakerVoiceId" : "speakerVoice"] ??= record[key];
        }
        delete record[key];
      }
    }
  }
  return repaired
    ? {
        config,
        changes: ["Normalized Voice Call TTS speaker settings for defaults and number routes."],
      }
    : { config: cfg, changes: [] };
}

type PluginDoctorStateMigrationParams = Parameters<
  PluginDoctorStateMigration["detectLegacyState"]
>[0];

export function resolveSessionStoreAgentIds(params: { cfg: OpenClawConfig }): string[] {
  const agentIds = new Set<string>();
  for (const pluginId of VOICE_CALL_IDS) {
    const entry = params.cfg.plugins?.entries?.[pluginId];
    if (!entry) {
      continue;
    }
    const config = entry.config === undefined ? {} : asOptionalRecord(entry.config);
    if (!config) {
      continue;
    }
    agentIds.add(normalizeAgentId(typeof config.agentId === "string" ? config.agentId : undefined));
    const numbers = asOptionalRecord(config.numbers);
    for (const route of Object.values(numbers ?? {})) {
      const agentId = asOptionalRecord(route)?.agentId;
      if (typeof agentId === "string") {
        agentIds.add(normalizeAgentId(agentId));
      }
    }
  }
  return [...agentIds].toSorted();
}

function resolveVoiceCallStateDatabaseEnv(
  params: PluginDoctorStateMigrationParams,
): NodeJS.ProcessEnv {
  return {
    ...params.env,
    OPENCLAW_STATE_DIR: resolveVoiceCallStorePath(params),
  };
}

const schemaMigrationDescriptions = {
  "agent-databases-composite-primary-key": "agent database registry primary key -> agent_id,path",
  "agent-databases-relative-paths-v9": "agent database registry paths -> state-relative paths",
  "audit-events-v2": "audit event ledger -> versioned message lifecycle schema",
  "commitments-retirement-v7": "retired commitments storage -> discarded rows, table, and indexes",
  "state-table-retirement-v10": "retired shared-state tables -> removed tables and indexes",
  "state-table-retirement-v11": "retired skill curator tables -> removed tables and indexes",
  "singleton-state-foldin-v12": "singleton state tables -> shared configuration state",
  "state-consolidation-v13": "cron jobs and subagent runs -> current JSON storage",
  "creator-namespace-v14": "cron creators -> explicit principal namespaces",
  "conversation-binding-targets-v15":
    "conversation bindings -> exact target keys without agent/session projections",
  "prepared-worker-ownership-v17":
    "prepared workers -> one-use capacity and fixed workspace ownership",
  "github-publication-requester-authority-v18":
    "GitHub publication receipts -> original requesting authority",
  "portable-identity-columns-v22": "ACP resume keys and receipt cursors -> portable columns",
  "task-run-indexes-v24": "retained task indexes -> ordered cron history and runtime/run lookup",
  "session-state-head-layout-v26": "session state heads -> primary-key table layout",
  "state-write-indexes-v27": "replay, skill usage, and lease writes -> smaller index maintenance",
  "github-publication-draft-v28": "GitHub publication requests -> durable draft choice",
  "local-client-credentials-v29": "client credentials and native socket material -> local owner",
  "automation-policy-fence-v30":
    "heartbeat monitors -> ordinary automation timing and delivery policy fence",
  "local-workspace-manifests-v31": "local workspace baselines -> incremental checkpoint manifests",
  "local-workspace-cas-v35":
    "local workspace baselines -> shared immutable trees and scan fingerprints",
  "template-names-v36": "starter installs and provenance -> canonical Template storage names",
  "worker-resource-receipts-v37": "worker environments -> immutable provider resource receipts",
  "repository-disk-authority-v38": "repository authority and pending-result disk identity retained",
  "subagent-operator-recovery-v25": "subagent recovery -> original operator authority required",
  "meeting-transcript-start-time": "meeting transcript start times -> persisted chronology",
  "predicate-columns-v21":
    "meeting transcripts and delivery retention -> derived predicate columns",
  "worker-placement-execution-mode-v8": "cloud worker placements -> execution-mode claims",
  "operator-approvals-system-agent": "operator approvals -> OpenClaw system changes",
  "session-watch-cursor-provenance-v4": "session watch cursors -> provenance column",
  "strict-tables-v3": "tables -> SQLite STRICT typing",
} satisfies Record<OpenClawStateDatabaseSchemaMigration["kind"], string>;

export const stateMigrations: PluginDoctorStateMigration[] = [
  ...retiredStateMigrations,
  {
    id: "voice-call-sqlite-schema",
    label: "Voice Call SQLite schema",
    collectBackupResources(params) {
      const database = path.join(resolveVoiceCallStorePath(params), "state", "openclaw.sqlite");
      return existsSync(database) ? [{ path: database, kind: "sqlite" }] : [];
    },
    async detectLegacyState(params) {
      const storePath = resolveVoiceCallStorePath(params);
      if (!existsSync(storePath)) {
        return null;
      }
      const { detectOpenClawStateDatabaseSchemaMigrations } =
        await import("openclaw/plugin-sdk/doctor-repair-runtime");
      const schemaMigrations = detectOpenClawStateDatabaseSchemaMigrations({
        env: resolveVoiceCallStateDatabaseEnv(params),
      });
      if (schemaMigrations.length === 0) {
        return null;
      }
      return {
        preview: schemaMigrations.map(
          (migration) =>
            `- Voice Call SQLite schema: ${schemaMigrationDescriptions[migration.kind]}`,
        ),
      };
    },
    async migrateLegacyState(params) {
      const changes: string[] = [];
      const warnings: string[] = [];
      const storePath = resolveVoiceCallStorePath(params);
      if (!existsSync(storePath)) {
        return { changes, warnings };
      }
      const { detectOpenClawStateDatabaseSchemaMigrations, repairOpenClawStateDatabaseSchema } =
        await import("openclaw/plugin-sdk/doctor-repair-runtime");
      const stateDatabaseEnv = resolveVoiceCallStateDatabaseEnv(params);
      const schemaMigrations = detectOpenClawStateDatabaseSchemaMigrations({
        env: stateDatabaseEnv,
      });
      if (schemaMigrations.length > 0) {
        const repaired = repairOpenClawStateDatabaseSchema({ env: stateDatabaseEnv });
        warnings.push(...repaired.warnings);
        if (repaired.warnings.length > 0) {
          return { changes, warnings };
        }
        changes.push(
          ...repaired.changes.map((change) =>
            change
              .replace(/^Migrated shared state /, "Migrated Voice Call SQLite ")
              .replaceAll("→", "->"),
          ),
        );
      }
      return { changes, warnings };
    },
  },
];
