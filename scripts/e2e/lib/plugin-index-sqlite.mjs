// SQLite readers for plugin install indexes produced during E2E scenarios.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readPositiveIntEnv } from "./env-limits.mjs";
import {
  resolveOpenClawConfigPath as configPath,
  resolveOpenClawStateDir as stateDir,
} from "./openclaw-state-paths.mjs";
import { readTextFileBounded } from "./text-file-utils.mjs";

const STATE_KEY = "plugins.installedIndex";
const PRE_V13_INDEX_KEY = "installed-plugin-index";
const ERROR_DETAIL_TAIL_BYTES = 16 * 1024;
const JSON_ARTIFACT_MAX_BYTES = readPositiveIntEnv(
  "OPENCLAW_PLUGIN_INDEX_JSON_MAX_BYTES",
  1024 * 1024,
);

function readJsonMaybe(file) {
  try {
    const text = readTextFileBounded(file, "plugin index JSON artifact", JSON_ARTIFACT_MAX_BYTES, {
      tailBytes: ERROR_DETAIL_TAIL_BYTES,
    });
    return JSON.parse(text);
  } catch (error) {
    if (error?.code === "ETOOBIG") {
      throw error;
    }
    return {};
  }
}

function assertIndexJsonByteLength(bytesRaw, label) {
  const bytes = Number(bytesRaw);
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new Error(`${label} byte length was invalid: ${String(bytesRaw)}`);
  }
  if (bytes > JSON_ARTIFACT_MAX_BYTES) {
    throw Object.assign(
      new Error(`${label} exceeded ${JSON_ARTIFACT_MAX_BYTES} bytes (${bytes} bytes)`),
      { code: "ETOOBIG" },
    );
  }
}

function sqlitePath(root = stateDir()) {
  return path.join(root, "state", "openclaw.sqlite");
}

function legacyIndexPath(root = stateDir()) {
  return path.join(root, "plugins", "installs.json");
}

function indexSummarySql(records, plugins) {
  return `json_object('installRecords', json(${records}), 'plugins', json((
      SELECT json_group_array(json((
        SELECT json_group_object(field.key, json(plugin.value -> ('$.' || field.key)))
        FROM json_each(plugin.value) AS field
        WHERE field.key IN ('pluginId', 'enabled', 'rootDir')
      ))) FROM json_each(${plugins}) AS plugin
    ))) AS summary`;
}

function readBoundedIndexRow(
  db,
  table,
  keyColumn,
  key,
  jsonColumns,
  columns = "",
  projection = "",
) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
    return undefined;
  }
  const tableSource = `FROM ${table} WHERE ${keyColumn} = ?`;
  const source = projection ? `FROM (SELECT ${projection} ${tableSource})` : tableSource;
  const row = db
    .prepare(
      `SELECT ${columns ? `${columns},` : ""} ${jsonColumns
        .map(
          (column) =>
            `octet_length(${column}) AS ${column}_bytes,
         CASE WHEN octet_length(${column}) <= ${JSON_ARTIFACT_MAX_BYTES} THEN ${column} END AS ${column}`,
        )
        .join(", ")} ${source}`,
    )
    .get(key);
  if (!row) {
    return undefined;
  }
  for (const column of jsonColumns) {
    assertIndexJsonByteLength(row[`${column}_bytes`], `plugin index ${column}`);
  }
  return row;
}

function readCurrentSqlitePluginIndex(db, mode) {
  const summary = mode === "summary";
  const receipts = mode === "receipts";
  const row = readBoundedIndexRow(
    db,
    "config_machine_state",
    "state_key",
    STATE_KEY,
    summary ? ["summary"] : receipts ? ["install_records_json"] : ["value_json"],
    "",
    summary
      ? indexSummarySql(
          "json_extract(value_json, '$.index.installRecords')",
          "json_extract(value_json, '$.index.plugins')",
        )
      : receipts
        ? "value_json -> '$.index.installRecords' AS install_records_json"
        : "",
  );
  if (!row) {
    return {};
  }
  if (summary) {
    return JSON.parse(row.summary);
  }
  if (receipts) {
    return { installRecords: JSON.parse(row.install_records_json) };
  }
  const value = JSON.parse(row.value_json);
  return value?.index && typeof value.index === "object" ? value.index : {};
}

function readPreV13SqlitePluginIndex(db, mode) {
  const summary = mode === "summary";
  const receipts = mode === "receipts";
  const row = readBoundedIndexRow(
    db,
    "installed_plugin_index",
    "index_key",
    PRE_V13_INDEX_KEY,
    summary
      ? ["summary"]
      : receipts
        ? ["install_records_json"]
        : ["install_records_json", "plugins_json", "diagnostics_json"],
    mode === "full"
      ? `version, warning, host_contract_version, compat_registry_version,
     migration_version, policy_hash, generated_at_ms, refresh_reason`
      : "",
    summary ? indexSummarySql("install_records_json", "plugins_json") : "",
  );
  if (!row) {
    return {};
  }
  if (summary) {
    return JSON.parse(row.summary);
  }
  const installRecords = JSON.parse(row.install_records_json);
  if (receipts) {
    return { installRecords };
  }
  return {
    version: Number(row.version),
    ...(row.warning ? { warning: row.warning } : {}),
    hostContractVersion: row.host_contract_version,
    compatRegistryVersion: row.compat_registry_version,
    migrationVersion: Number(row.migration_version),
    policyHash: row.policy_hash,
    generatedAtMs: Number(row.generated_at_ms),
    ...(row.refresh_reason ? { refreshReason: row.refresh_reason } : {}),
    installRecords,
    plugins: JSON.parse(row.plugins_json),
    diagnostics: JSON.parse(row.diagnostics_json),
  };
}

function readSqlitePluginIndex(root, mode) {
  const dbPath = sqlitePath(root);
  if (!fs.existsSync(dbPath)) {
    return {};
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const schemaVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    // v13 retired the wide row. Versioned databases must never cross-read the
    // other schema; only unversioned E2E fixtures may probe current then legacy.
    if (schemaVersion >= 13) {
      return readCurrentSqlitePluginIndex(db, mode);
    }
    if (schemaVersion >= 1) {
      return readPreV13SqlitePluginIndex(db, mode);
    }
    const current = readCurrentSqlitePluginIndex(db, mode);
    return current.installRecords ? current : readPreV13SqlitePluginIndex(db, mode);
  } catch (error) {
    if (error?.code === "ETOOBIG") {
      throw error;
    }
    return {};
  } finally {
    db?.close();
  }
}

function readPluginIndex(options, mode) {
  const root = options.stateDir ?? stateDir();
  // Failure diagnostics may inspect the persisted index without consulting config.
  const config =
    options.configPath === null ? {} : readJsonMaybe(options.configPath ?? configPath());
  const sqliteIndex = readSqlitePluginIndex(root, mode);
  if (sqliteIndex.installRecords) {
    return sqliteIndex;
  }
  const legacyIndex = readJsonMaybe(legacyIndexPath(root));
  const installRecords =
    legacyIndex.installRecords ??
    legacyIndex.records ??
    options.fallbackRecords ??
    config.plugins?.installs ??
    {};
  return {
    ...legacyIndex,
    installRecords,
  };
}

export function readPluginInstallIndex(options = {}) {
  return readPluginIndex(options, options.summary ? "summary" : "full");
}

export function readPluginInstallRecords(options = {}) {
  return readPluginIndex(options, "receipts").installRecords;
}

export function writePluginInstallIndexForE2E(index, options = {}) {
  const root = options.stateDir ?? stateDir();
  const dbPath = sqlitePath(root);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    const now = Date.now();
    const storageMode =
      options.storageMode === "existing-schema"
        ? Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0) >= 13
          ? "current"
          : "pre-v13"
        : (options.storageMode ?? "current");
    if (storageMode === "current") {
      db.exec(`
        CREATE TABLE IF NOT EXISTS config_machine_state (
          state_key TEXT NOT NULL PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );
      `);
      const persisted = {
        revision: now,
        index: {
          version: index.version ?? 1,
          warning:
            index.warning ??
            "DO NOT EDIT. This row is generated by OpenClaw plugin registry commands.",
          hostContractVersion: index.hostContractVersion ?? "docker-e2e",
          compatRegistryVersion: index.compatRegistryVersion ?? "docker-e2e",
          migrationVersion: index.migrationVersion ?? 1,
          policyHash: index.policyHash ?? "docker-e2e",
          generatedAtMs: index.generatedAtMs ?? now,
          ...(index.workspaceDir ? { workspaceDir: index.workspaceDir } : {}),
          ...(index.refreshReason ? { refreshReason: index.refreshReason } : {}),
          installRecords: index.installRecords ?? {},
          plugins: index.plugins ?? [],
          diagnostics: index.diagnostics ?? [],
        },
      };
      db.prepare(
        `
          INSERT INTO config_machine_state (state_key, value_json, updated_at_ms)
          VALUES (?, ?, ?)
          ON CONFLICT(state_key) DO UPDATE SET
            value_json = excluded.value_json,
            updated_at_ms = excluded.updated_at_ms
        `,
      ).run(STATE_KEY, JSON.stringify(persisted), now);
      return;
    }
    if (storageMode !== "pre-v13") {
      throw new Error(`Unknown plugin index storage mode: ${String(storageMode)}`);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS installed_plugin_index (
        index_key TEXT NOT NULL PRIMARY KEY,
        version INTEGER NOT NULL,
        host_contract_version TEXT NOT NULL,
        compat_registry_version TEXT NOT NULL,
        migration_version INTEGER NOT NULL,
        policy_hash TEXT NOT NULL,
        generated_at_ms INTEGER NOT NULL,
        refresh_reason TEXT,
        install_records_json TEXT NOT NULL,
        plugins_json TEXT NOT NULL,
        diagnostics_json TEXT NOT NULL,
        warning TEXT,
        updated_at_ms INTEGER NOT NULL
      );
    `);
    db.prepare(
      `
        INSERT INTO installed_plugin_index (
          index_key, version, host_contract_version, compat_registry_version,
          migration_version, policy_hash, generated_at_ms, refresh_reason,
          install_records_json, plugins_json, diagnostics_json, warning, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(index_key) DO UPDATE SET
          version = excluded.version,
          host_contract_version = excluded.host_contract_version,
          compat_registry_version = excluded.compat_registry_version,
          migration_version = excluded.migration_version,
          policy_hash = excluded.policy_hash,
          generated_at_ms = excluded.generated_at_ms,
          refresh_reason = excluded.refresh_reason,
          install_records_json = excluded.install_records_json,
          plugins_json = excluded.plugins_json,
          diagnostics_json = excluded.diagnostics_json,
          warning = excluded.warning,
          updated_at_ms = excluded.updated_at_ms
      `,
    ).run(
      PRE_V13_INDEX_KEY,
      index.version ?? 1,
      index.hostContractVersion ?? "docker-e2e",
      index.compatRegistryVersion ?? "docker-e2e",
      index.migrationVersion ?? 1,
      index.policyHash ?? "docker-e2e",
      index.generatedAtMs ?? now,
      index.refreshReason ?? null,
      JSON.stringify(index.installRecords ?? {}),
      JSON.stringify(index.plugins ?? []),
      JSON.stringify(index.diagnostics ?? []),
      index.warning ?? "DO NOT EDIT. This row is generated by OpenClaw plugin registry commands.",
      now,
    );
  } finally {
    db.close();
  }
}
