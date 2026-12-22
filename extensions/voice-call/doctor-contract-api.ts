import { existsSync } from "node:fs";
import path from "node:path";
// Doctor enumeration cold-loads this closure; the state-DB helpers stay behind a
// lazy doctor-repair-runtime import so enumeration never pulls the kysely/state-db graph.
import type { OpenClawStateDatabaseSchemaMigration } from "openclaw/plugin-sdk/doctor-repair-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import type { PluginDoctorStateMigration } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { asOptionalRecord, readNonBlankString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveVoiceCallStorePath } from "./src/store-path.js";
import { stateMigrations as retiredStateMigrations } from "./state-retention-api.js";

const VOICE_CALL_IDS = ["voice-call", "@openclaw/voice-call"];
const SPEAKER_ALIASES = ["voice", "voiceId", "voiceName"] as const;
const SPEAKER_KEYS = [...SPEAKER_ALIASES, "speakerVoice", "speakerVoiceId"];

function speakerRepair(provider: string, record: Record<string, unknown>) {
  const byId = "voiceId" in record;
  if (
    "speakerVoice" in record ||
    "speakerVoiceId" in record ||
    "voiceName" in record ||
    (byId
      ? "voice" in record || provider === "openai" || provider === "microsoft"
      : provider === "elevenlabs")
  ) {
    return undefined;
  }
  const value = readNonBlankString(byId ? record.voiceId : record.voice);
  return value ? { [byId ? "speakerVoiceId" : "speakerVoice"]: value } : undefined;
}

function legacySpeakerSettings(value: unknown, root: unknown) {
  const config = asOptionalRecord(value);
  if (!config) {
    return [];
  }
  const shared = new Set<string>();
  const layered = new Set<string>();
  const candidates = [];
  const numbers = asOptionalRecord(config.numbers);
  for (const scope of [root, config, ...Object.values(numbers ?? {})]) {
    const seen = new Set<string>();
    const collisions = new Set<string>();
    const tts = asOptionalRecord(asOptionalRecord(scope)?.tts);
    for (const [id, settings] of Object.entries(asOptionalRecord(tts?.providers) ?? {})) {
      const record = asOptionalRecord(settings);
      if (!record || !SPEAKER_KEYS.some((key) => key in record)) {
        continue;
      }
      const name = id.trim().toLowerCase();
      const provider = name === "edge" ? "microsoft" : name;
      if (shared.has(provider)) {
        layered.add(provider);
      }
      if (scope === root || scope === config) {
        shared.add(provider);
      } else if (seen.has(provider)) {
        collisions.add(provider);
      }
      seen.add(provider);
      if (scope !== root && SPEAKER_ALIASES.some((key) => typeof record[key] === "string")) {
        candidates.push({ provider, record, collisions });
      }
    }
  }
  return candidates.map(({ provider, record, collisions }) => ({
    record,
    repair:
      layered.has(provider) || collisions.has(provider)
        ? undefined
        : speakerRepair(provider, record),
  }));
}

export const legacyConfigRules = VOICE_CALL_IDS.flatMap((id) =>
  [false, true].map((reviewOnly) => ({
    path: ["plugins", "entries", id, "config"],
    match: (value: unknown, root: unknown) =>
      legacySpeakerSettings(value, root).some(
        ({ repair }) => (repair === undefined) === reviewOnly,
      ),
    reviewOnly: reviewOnly ? (true as const) : undefined,
    message: reviewOnly
      ? "Check Voice Call TTS defaults, numbers and global TTS together. Choose speakerVoice or speakerVoiceId for each provider after comparing native and streaming playback."
      : 'Voice Call TTS settings use legacy speaker fields. Run "openclaw doctor --fix".',
  })),
);

export function normalizeCompatibilityConfig({ cfg }: { cfg: OpenClawConfig }) {
  const config = structuredClone(cfg);
  let repaired = false;
  for (const id of VOICE_CALL_IDS) {
    const plugin = config.plugins?.entries?.[id]?.config;
    for (const { record, repair } of legacySpeakerSettings(plugin, cfg)) {
      if (!repair) {
        continue;
      }
      Object.assign(record, repair);
      delete record.voice;
      delete record.voiceId;
      repaired = true;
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

/** Return Voice Call agents whose templated core session stores need migration. */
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

/** Doctor migrations owned by the voice-call plugin. */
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
