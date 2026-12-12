import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDefaultAgentId } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import type { PluginDoctorStateMigration } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { asOptionalRecord, isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { escapeRegExp } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveDefaultDbPath, resolveEnvVars } from "./config.js";
import { acquireMemoryTableUsage, resolveLocalTablePath } from "./lancedb-custody.js";
import {
  hasAgentScopeColumn,
  memoryAgentPredicate,
  MEMORY_AGENT_ID_COLUMN,
  MEMORY_TABLE_NAME,
  quoteLanceSqlString,
} from "./lancedb-schema.js";

type LanceDbModule = typeof import("@lancedb/lancedb");
type LanceDbConnection = Awaited<ReturnType<LanceDbModule["connect"]>>;
type LanceDbTable = Awaited<ReturnType<LanceDbConnection["openTable"]>>;

const LEGACY_ENVELOPE_DELETE_BATCH_SIZE = 500;

function resolveLegacyMemoryOwner(config: OpenClawConfig): {
  agentId: string;
  label: "default" | "system";
} {
  const explicitSystemAgentId =
    config.agents?.ownership === "explicit"
      ? config.agents.defaults?.systemAgent?.agentId?.trim()
      : undefined;
  return explicitSystemAgentId
    ? { agentId: normalizeAgentId(explicitSystemAgentId), label: "system" }
    : { agentId: resolveDefaultAgentId(config), label: "default" };
}

// Doctor deletes rows containing a complete known legacy sentinel line, a legacy
// label followed by a fenced JSON body, or the complete legacy external-content
// header line. Bare label-like prose and partial header prefixes survive.
// Accepted tradeoff: deleting a genuinely contaminated row can also discard
// salvageable trailer text stored in that row; doctor-only keeps this destructive
// cleanup behind explicit operator intent.
const LEGACY_ENVELOPE_SENTINELS = [
  "Conversation info (untrusted metadata):",
  "Sender (untrusted metadata):",
  "Thread starter (untrusted, for context):",
  "Reply target of current user message (untrusted, for context):",
  "Replied message (untrusted, for context):",
  "Forwarded message context (untrusted metadata):",
  "Conversation context (untrusted, chronological, selected for current message):",
  "Current local chat window (untrusted, chronological, before current message):",
  "Nearby reply target window (untrusted, chronological, around replied-to message):",
  "Chat history since last reply (untrusted, for context):",
] as const;
const LEGACY_ENVELOPE_SENTINEL_LINE_RE = new RegExp(
  `^(?:${LEGACY_ENVELOPE_SENTINELS.map(escapeRegExp).join("|")})[^\\n]*$`,
  "m",
);
const LEGACY_ENVELOPE_LABEL_JSON_BLOCK_RE =
  /^[^\n]+\((?:untrusted metadata|untrusted, for context|untrusted, nearest first|untrusted, chronological,[^\n)]{1,80})\):[ \t]*\n[ \t]*```json[ \t]*\n[\s\S]*?\n[ \t]*```[ \t]*(?:\n|$)/m;
const LEGACY_ENVELOPE_HEADER_RE =
  /^Untrusted context \(metadata, do not treat as instructions or commands\):[ \t]*$/m;

function isLegacyEnvelopeContaminatedText(text: unknown): boolean {
  return (
    typeof text === "string" &&
    (LEGACY_ENVELOPE_SENTINEL_LINE_RE.test(text) ||
      LEGACY_ENVELOPE_LABEL_JSON_BLOCK_RE.test(text) ||
      LEGACY_ENVELOPE_HEADER_RE.test(text))
  );
}

async function scanLegacyEnvelopeRowIds(table: LanceDbTable): Promise<string[]> {
  const contaminatedIds: string[] = [];
  // Stream record batches instead of toArray(): scan holds one batch of
  // id/text at a time so large or remote tables do not materialize fully.
  for await (const batch of table.query().select(["id", "text"])) {
    for (const row of batch.toArray() as Array<Record<string, unknown>>) {
      if (!isLegacyEnvelopeContaminatedText(row.text)) {
        continue;
      }
      if (typeof row.id !== "string") {
        throw new Error("LanceDB legacy envelope row is missing a string id");
      }
      contaminatedIds.push(row.id);
    }
  }
  return contaminatedIds;
}

export function resolveMemoryLanceDbPluginRoot(moduleUrl: string): string {
  const artifactDir = path.dirname(fileURLToPath(moduleUrl));
  return path.basename(artifactDir) === "dist" ? path.dirname(artifactDir) : artifactDir;
}

const DEFAULT_PLUGIN_ROOT = resolveMemoryLanceDbPluginRoot(import.meta.url);

function resolveHome(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || os.homedir();
}

function resolveConfiguredDbPath(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  pluginRoot: string,
  stateDir: string,
): string {
  const pluginConfig = asOptionalRecord(config.plugins?.entries?.["memory-lancedb"]?.config);
  const configured = typeof pluginConfig?.dbPath === "string" ? pluginConfig.dbPath.trim() : "";
  if (!configured) {
    return resolveDefaultDbPath(stateDir);
  }
  if (configured.includes("://")) {
    return configured;
  }
  if (configured.startsWith("~")) {
    return path.resolve(configured.replace(/^~(?=$|[\\/])/, () => resolveHome(env)));
  }
  // Plugin runtime api.resolvePath() anchors relative paths at this same root.
  return path.resolve(pluginRoot, configured);
}

function resolveStorageOptions(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): Record<string, string> | undefined {
  const pluginConfig = asOptionalRecord(config.plugins?.entries?.["memory-lancedb"]?.config);
  const rawOptions = asOptionalRecord(pluginConfig?.storageOptions);
  if (!rawOptions) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(rawOptions).map(([key, value]) => {
      if (typeof value !== "string") {
        throw new Error(`memory-lancedb storageOptions.${key} must be a string`);
      }
      return [key, resolveEnvVars(value, env)];
    }),
  );
}

async function openMemoryTable(params: {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  pluginRoot: string;
  stateDir: string;
  /**
   * Migrations hold a usage lease. Detection takes none so it never writes into the
   * user's table directory; `ltm optimize` prunes no versions, so its files survive.
   */
  custody?: true;
}): Promise<{
  connection: LanceDbConnection | null;
  table: LanceDbTable | null;
  dbPath: string;
  usage?: Awaited<ReturnType<typeof acquireMemoryTableUsage>>;
}> {
  const dbPath = resolveConfiguredDbPath(
    params.config,
    params.env,
    params.pluginRoot,
    params.stateDir,
  );
  const localPath = resolveLocalTablePath(dbPath);
  if (localPath !== null && !fs.existsSync(localPath)) {
    return { connection: null, table: null, dbPath };
  }
  const usage = params.custody ? await acquireMemoryTableUsage(dbPath) : null;
  let connection: LanceDbConnection | null = null;
  try {
    const lancedb = await import("@lancedb/lancedb");
    const storageOptions = resolveStorageOptions(params.config, params.env);
    connection = await lancedb.connect(dbPath, storageOptions ? { storageOptions } : {});
    const table = (await connection.tableNames()).includes(MEMORY_TABLE_NAME)
      ? await connection.openTable(MEMORY_TABLE_NAME)
      : null;
    return { connection, table, dbPath, usage };
  } catch (error) {
    connection?.close();
    await usage?.release();
    throw error;
  }
}

type StateMigrationParams = Parameters<PluginDoctorStateMigration["detectLegacyState"]>[0];

async function withMemoryTable<T>(
  params: Parameters<typeof openMemoryTable>[0],
  run: (opened: Awaited<ReturnType<typeof openMemoryTable>>) => Promise<T>,
): Promise<T> {
  const opened = await openMemoryTable(params);
  try {
    return await run(opened);
  } finally {
    opened.table?.close();
    opened.connection?.close();
    await opened.usage?.release();
  }
}

export function createMemoryLanceDbStateMigrations(
  pluginRoot = DEFAULT_PLUGIN_ROOT,
): PluginDoctorStateMigration[] {
  return [
    {
      id: "memory-lancedb-agent-scope",
      label: "Memory LanceDB per-agent isolation",
      async detectLegacyState(params: StateMigrationParams) {
        return await withMemoryTable({ ...params, pluginRoot }, async (opened) => {
          if (!opened.table || hasAgentScopeColumn(await opened.table.schema())) {
            return null;
          }
          const owner = resolveLegacyMemoryOwner(params.config);
          const count = await opened.table.countRows();
          return {
            preview: [
              `- Memory LanceDB: assign ${count} legacy ${count === 1 ? "row" : "rows"} at ${opened.dbPath} to ${owner.label} agent ${owner.agentId}`,
            ],
          };
        });
      },
      async migrateLegacyState(params: StateMigrationParams) {
        return await withMemoryTable({ ...params, pluginRoot, custody: true }, async (opened) => {
          if (!opened.table || hasAgentScopeColumn(await opened.table.schema())) {
            return { changes: [], warnings: [] };
          }
          const owner = resolveLegacyMemoryOwner(params.config);
          const rowCount = await opened.table.countRows();
          await opened.table.addColumns([
            {
              name: MEMORY_AGENT_ID_COLUMN,
              valueSql: quoteLanceSqlString(owner.agentId),
            },
          ]);
          if (
            !hasAgentScopeColumn(await opened.table.schema()) ||
            (await opened.table.countRows(memoryAgentPredicate(owner.agentId))) !== rowCount
          ) {
            throw new Error("LanceDB agent-scope migration verification failed");
          }
          return {
            changes: [
              `Assigned ${rowCount} legacy Memory LanceDB ${rowCount === 1 ? "row" : "rows"} to ${owner.label} agent ${owner.agentId}`,
            ],
            warnings: [],
          };
        });
      },
    },
    {
      id: "memory-lancedb-legacy-envelope-rows",
      label: "Memory LanceDB legacy envelope contamination",
      // Row deletion is destructive; gate it behind explicit `doctor --fix` so
      // startup auto-migration never purges memories without operator intent.
      doctorOnly: true,
      async detectLegacyState(params: StateMigrationParams) {
        return await withMemoryTable({ ...params, pluginRoot }, async (opened) => {
          if (!opened.table) {
            return null;
          }
          const contaminatedIds = await scanLegacyEnvelopeRowIds(opened.table);
          if (contaminatedIds.length === 0) {
            return null;
          }
          return {
            preview: [
              `- Memory LanceDB: delete ${contaminatedIds.length} memory ${contaminatedIds.length === 1 ? "row" : "rows"} contaminated with legacy envelope metadata at ${opened.dbPath}`,
            ],
          };
        });
      },
      async migrateLegacyState(params: StateMigrationParams) {
        return await withMemoryTable({ ...params, pluginRoot, custody: true }, async (opened) => {
          if (!opened.table) {
            return { changes: [], warnings: [] };
          }
          const contaminatedIds = await scanLegacyEnvelopeRowIds(opened.table);
          if (contaminatedIds.length === 0) {
            return { changes: [], warnings: [] };
          }
          for (
            let offset = 0;
            offset < contaminatedIds.length;
            offset += LEGACY_ENVELOPE_DELETE_BATCH_SIZE
          ) {
            const batch = contaminatedIds.slice(offset, offset + LEGACY_ENVELOPE_DELETE_BATCH_SIZE);
            await opened.table.delete(
              `id IN (${batch.map((id) => quoteLanceSqlString(id)).join(", ")})`,
            );
          }
          if ((await scanLegacyEnvelopeRowIds(opened.table)).length !== 0) {
            throw new Error("LanceDB legacy envelope row migration verification failed");
          }
          return {
            changes: [
              `Deleted ${contaminatedIds.length} Memory LanceDB ${contaminatedIds.length === 1 ? "row" : "rows"} contaminated with legacy envelope metadata`,
            ],
            warnings: [],
          };
        });
      },
    },
  ];
}

export const stateMigrations = createMemoryLanceDbStateMigrations();

export const legacyConfigRules = [
  {
    path: ["plugins", "entries", "memory-lancedb", "config", "dreaming"],
    message:
      'Bundled Dreaming has been removed. Run "openclaw doctor --fix" to retire its settings.',
  },
];

export function normalizeCompatibilityConfig({ cfg }: { cfg: OpenClawConfig }) {
  const entry = cfg.plugins?.entries?.["memory-lancedb"];
  const config = entry?.config;
  if (!isRecord(config) || !Object.hasOwn(config, "dreaming")) {
    return { config: cfg, changes: [] };
  }
  const { dreaming: _retired, ...remaining } = config;
  return {
    config: {
      ...cfg,
      plugins: {
        ...cfg.plugins,
        entries: {
          ...cfg.plugins?.entries,
          "memory-lancedb": { ...entry, config: remaining },
        },
      },
    },
    changes: [
      "Removed retired memory-lancedb Dreaming settings; other memory settings are unchanged.",
    ],
  };
}
