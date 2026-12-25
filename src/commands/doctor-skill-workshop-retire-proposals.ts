import { existsSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { listAgentIds, resolveAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import { resolveCanonicalWorkspacePath } from "../agents/workspace-state-identity.js";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { sha256Hex } from "../infra/crypto-digest.js";
import { requireNativeDatabaseFile } from "../infra/database-engine/physical-facts.js";
import { listDirectoryTreeStrict } from "../infra/directory-walk.js";
import { isMissingPathError } from "../infra/errors.js";
import { pathExists, root } from "../infra/fs-safe.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { isPathInside } from "../infra/path-guards.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { readMainTableList } from "../infra/sqlite-strict.js";
import type { MigrationMessages } from "../infra/state-migrations.types.js";
import { isUpdateRehearsalReadOnlyPath } from "../infra/update-rehearsal-paths.js";
import { decodeUtf8Input } from "../infra/utf8-input.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import {
  prepareWorkspaceSkillRestoration,
  readWorkspaceSkillFile,
  readWorkspaceSupportFile,
  restoreWorkspaceSkillMutation,
} from "../skills/lifecycle/workspace-skill-write.js";
import { resolveAgentSkillsRoot } from "../skills/loading/skill-paths.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { isStatePostgres } from "../state/openclaw-state-db-engine.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import { dropRetiredSkillWorkshopProposalTables } from "../state/openclaw-state-db-table-retirements.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";

function resolveWorkshopSkillsDir(
  config: OpenClawConfig,
  agentId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveAgentSkillsRoot({ config, agentId, dirName: "workshop-skills", env });
}

function resolveWorkshopDraftsDir(
  config: OpenClawConfig,
  agentId: string,
  env?: NodeJS.ProcessEnv,
): string {
  return path.join(resolveWorkshopSkillsDir(config, agentId, env), ".drafts");
}

const LEGACY_PROPOSALS_DIR = path.join("skill-workshop", "proposals");
const LEGACY_PROPOSALS_MANIFEST = path.join("skill-workshop", "proposals.json");
const PROPOSAL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{5,120}$/u;
const DRAFT_FILE_PATTERN =
  /^(?:generations\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/)?PROPOSAL\.md$/u;
const MAX_EXPORT_FILE_BYTES = 8 * 1024 * 1024;
const MAX_ROLLBACK_BYTES = 128 * 1024 * 1024;
const EXPORTED_STATUSES = new Set(["pending", "quarantined"]);
const EARLIER_EXPORT_DIR = path.join(".archive", ".retired-proposals");

type RetiredProposal = {
  id: string;
  ownerAgentId: string | undefined;
  draftFile: string;
  supportFiles: string[];
};

type UnfinishedApply = {
  proposalId: string;
  skillFile: string;
  previousContent: string | null;
  supportFiles: Array<{
    path: string;
    previousContent: string | null;
    proposedContentHash: string;
  }>;
};

function parseRetiredProposal(
  id: string,
  record: unknown,
  ownerAgentId: string | undefined,
): RetiredProposal {
  if (!isRecord(record)) {
    throw new Error("proposal record is not an object");
  }
  const { draftFile = "PROPOSAL.md", supportFiles = [] } = record;
  if (typeof draftFile !== "string" || !DRAFT_FILE_PATTERN.test(draftFile)) {
    throw new Error("proposal record has an invalid draft path");
  }
  if (!Array.isArray(supportFiles)) {
    throw new Error("proposal record has invalid support files");
  }
  const supportPaths = supportFiles.map((file: unknown) => {
    const filePath = isRecord(file) ? file.path : undefined;
    if (
      typeof filePath !== "string" ||
      path.posix.isAbsolute(filePath) ||
      filePath.split("/").some((segment) => !segment || segment === "." || segment === "..") ||
      filePath === "SKILL.md"
    ) {
      throw new Error("proposal record has an invalid support file path");
    }
    return filePath;
  });
  return { id, ownerAgentId, draftFile, supportFiles: supportPaths };
}

function parseUnfinishedApply(
  proposalId: string,
  record: unknown,
  rollback: Record<string, unknown>,
): UnfinishedApply {
  const target = isRecord(record) && isRecord(record.target) ? record.target : {};
  const skillFile = rollback.targetSkillFile;
  if (
    typeof skillFile !== "string" ||
    !path.isAbsolute(skillFile) ||
    path.basename(skillFile) !== "SKILL.md" ||
    target.skillFile !== skillFile
  ) {
    throw new Error("rollback does not match its proposal target");
  }
  const proposedHashes = new Map(
    (isRecord(record) && Array.isArray(record.supportFiles) ? record.supportFiles : [])
      .filter(isRecord)
      .map((file) => [file.path, file.hash]),
  );
  const rollbackSupport = rollback.supportFiles ?? [];
  if (!Array.isArray(rollbackSupport)) {
    throw new Error("rollback has invalid support files");
  }
  const supportFiles = rollbackSupport.map((file: unknown) => {
    const filePath = isRecord(file) ? file.path : undefined;
    const proposedContentHash = proposedHashes.get(filePath);
    const previousContent = isRecord(file) && file.existed === true ? file.previousContent : null;
    if (
      typeof filePath !== "string" ||
      typeof proposedContentHash !== "string" ||
      (previousContent !== null && typeof previousContent !== "string")
    ) {
      throw new Error("rollback has an invalid support file");
    }
    return { path: filePath, previousContent, proposedContentHash };
  });
  const previousContent = rollback.previousContent ?? null;
  if (previousContent !== null && typeof previousContent !== "string") {
    throw new Error("rollback has invalid previous content");
  }
  return { proposalId, skillFile, previousContent, supportFiles };
}

const RETIRED_PROPOSAL_TABLES = [
  "skill_workshop_proposals",
  "skill_workshop_proposal_events",
  "skill_workshop_proposal_rollbacks",
  "skill_workshop_collection_reviews",
] as const;

function readDatabaseProposals(config: OpenClawConfig, env: NodeJS.ProcessEnv) {
  const { db } = openOpenClawStateDatabase({ env });
  const hasTables = RETIRED_PROPOSAL_TABLES.some((table) => tableExists(db, table));
  const proposals: RetiredProposal[] = [];
  const unfinishedApplies: UnfinishedApply[] = [];
  const recordedIds = new Set<string>();
  const failures: string[] = [];
  const result = { proposals, unfinishedApplies, recordedIds, failures, hasTables };
  if (!tableExists(db, "skill_workshop_proposals")) {
    return result;
  }
  const rows = db // sqlite-allow-raw -- Retired table has no generated Kysely type; Doctor reads it once before dropping it.
    .prepare(
      `SELECT proposal_id, record_json, owner_agent_id, status FROM skill_workshop_proposals
        ORDER BY proposal_id`,
    )
    .all();
  for (const row of rows) {
    const id = String(row.proposal_id);
    recordedIds.add(id);
    if (!EXPORTED_STATUSES.has(String(row.status))) {
      continue;
    }
    try {
      const record: unknown = JSON.parse(String(row.record_json));
      const rowOwner =
        typeof row.owner_agent_id === "string" ? normalizeAgentId(row.owner_agent_id) : undefined;
      const ownerAgentId =
        rowOwner !== undefined
          ? listAgentIds(config).includes(rowOwner)
            ? rowOwner
            : undefined
          : isRecord(record)
            ? inferOwnerAgentId(record, config, env)
            : undefined;
      proposals.push(parseRetiredProposal(id, record, ownerAgentId));
    } catch (error) {
      failures.push(`Could not read Skill Workshop proposal ${id}: ${String(error)}`);
    }
  }
  const rollbackRows = tableExists(db, "skill_workshop_proposal_rollbacks")
    ? db // sqlite-allow-raw -- Retired table has no generated Kysely type; Doctor reads it once before dropping it.
        .prepare(
          `SELECT r.proposal_id, r.target_skill_file, r.previous_content, r.support_files_json,
                  p.record_json
             FROM skill_workshop_proposal_rollbacks r
             JOIN skill_workshop_proposals p USING (proposal_id)
            WHERE p.status != 'applied'
            ORDER BY r.proposal_id`,
        )
        .all()
    : [];
  for (const row of rollbackRows) {
    const id = String(row.proposal_id);
    try {
      unfinishedApplies.push(
        parseUnfinishedApply(id, JSON.parse(String(row.record_json)), {
          targetSkillFile: row.target_skill_file,
          previousContent: row.previous_content,
          supportFiles:
            typeof row.support_files_json === "string" ? JSON.parse(row.support_files_json) : [],
        }),
      );
    } catch (error) {
      failures.push(
        `Could not read the unfinished apply of Skill Workshop proposal ${id}: ${String(error)}`,
      );
    }
  }
  return result;
}

function inferOwnerAgentId(
  record: Record<string, unknown>,
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const agentIds = listAgentIds(config);
  const soleAgentId = agentIds.length === 1 ? agentIds[0] : undefined;
  const origin = isRecord(record.origin) ? record.origin : {};
  const recordedOwner =
    (typeof origin.agentId === "string" && origin.agentId.trim()) ||
    (typeof origin.sessionKey === "string"
      ? parseAgentSessionKey(origin.sessionKey)?.agentId
      : undefined);
  if (recordedOwner) {
    const ownerAgentId = normalizeAgentId(recordedOwner);
    return agentIds.includes(ownerAgentId) ? ownerAgentId : undefined;
  }
  const target = isRecord(record.target) ? record.target : {};
  if (typeof target.skillDir !== "string") {
    return soleAgentId;
  }
  const skillDir = resolveCanonicalWorkspacePath(path.resolve(target.skillDir));
  const claims = agentIds.flatMap((agentId) => {
    const workspaceDir = resolveCanonicalWorkspacePath(
      resolveAgentWorkspaceDir(config, agentId, env),
    );
    return [
      path.join(workspaceDir, "skills"),
      path.join(workspaceDir, ".agents", "skills"),
      resolveCanonicalWorkspacePath(resolveWorkshopSkillsDir(config, agentId, env)),
    ]
      .filter((skillsRoot) => isPathInside(skillsRoot, skillDir))
      .map((skillsRoot) => ({ agentId, skillsRoot }));
  });
  const innermost = Math.max(...claims.map(({ skillsRoot }) => skillsRoot.length));
  const owners = new Set(
    claims
      .filter(({ skillsRoot }) => skillsRoot.length === innermost)
      .map(({ agentId }) => agentId),
  );
  return owners.size === 1 ? [...owners][0] : owners.size === 0 ? soleAgentId : undefined;
}

async function appendLegacyJsonProposals(params: {
  stateDir: string;
  inventory: ReturnType<typeof readDatabaseProposals>;
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
}) {
  const { proposals, unfinishedApplies, failures, recordedIds } = params.inventory;
  const stateRoot = await root(params.stateDir);
  const readOptions = { hardlinks: "reject", symlinks: "reject" } as const;
  for (const entry of await stateRoot.list(LEGACY_PROPOSALS_DIR, { withFileTypes: true })) {
    if (
      !entry.isDirectory ||
      !PROPOSAL_ID_PATTERN.test(entry.name) ||
      recordedIds.has(entry.name)
    ) {
      continue;
    }
    const bundleDir = path.join(params.stateDir, LEGACY_PROPOSALS_DIR, entry.name);
    try {
      const read = await stateRoot.read(`${LEGACY_PROPOSALS_DIR}/${entry.name}/proposal.json`, {
        ...readOptions,
        maxBytes: MAX_EXPORT_FILE_BYTES,
      });
      const record: unknown = JSON.parse(
        decodeUtf8Input(read.buffer, `Skill Workshop proposal ${entry.name}`),
      );
      if (!isRecord(record) || typeof record.status !== "string") {
        throw new Error("proposal record has no status");
      }
      if (record.status !== "applied") {
        const rollback = await stateRoot
          .read(`${LEGACY_PROPOSALS_DIR}/${entry.name}/rollback.json`, {
            ...readOptions,
            maxBytes: MAX_ROLLBACK_BYTES,
          })
          .catch((error: unknown) => {
            if (isMissingPathError(error)) {
              return undefined;
            }
            throw error;
          });
        if (rollback) {
          const facts: unknown = JSON.parse(
            decodeUtf8Input(rollback.buffer, `Skill Workshop rollback ${entry.name}`),
          );
          if (!isRecord(facts)) {
            throw new Error("rollback is not an object");
          }
          unfinishedApplies.push(parseUnfinishedApply(entry.name, record, facts));
        }
      }
      if (!EXPORTED_STATUSES.has(record.status)) {
        continue;
      }
      proposals.push(
        parseRetiredProposal(
          entry.name,
          record,
          inferOwnerAgentId(record, params.config, params.env),
        ),
      );
    } catch (error) {
      failures.push(
        isMissingPathError(error)
          ? `Skill Workshop proposal ${entry.name} has no record; kept ${bundleDir}. Copy anything worth keeping, delete that directory, then rerun openclaw doctor --fix.`
          : `Could not read Skill Workshop proposal ${entry.name}: ${String(error)}`,
      );
    }
  }
}

async function undoUnfinishedApply(apply: UnfinishedApply): Promise<boolean> {
  const skillDir = path.dirname(apply.skillFile);
  const support = await Promise.all(
    apply.supportFiles.map(async (file) => ({
      ...file,
      current: await readWorkspaceSupportFile({ skillDir, relativePath: file.path }),
    })),
  );
  if ((await readWorkspaceSkillFile(apply.skillFile)) !== apply.previousContent) {
    if (
      support.every(
        ({ current, proposedContentHash }) =>
          current !== null && sha256Hex(current) === proposedContentHash,
      )
    ) {
      return false;
    }
    throw new Error("SKILL.md is past its pre-apply content but its support files are not");
  }
  if (support.every(({ current, previousContent }) => current === previousContent)) {
    return false;
  }
  const restoration = await prepareWorkspaceSkillRestoration({
    skillsRoot: path.dirname(skillDir),
    skillDir,
    skillFile: apply.skillFile,
    previousContent: apply.previousContent,
    proposedContentHash: "",
    supportFiles: apply.supportFiles,
    mode: "update",
  });
  await restoreWorkspaceSkillMutation(restoration);
  if (apply.previousContent === null) {
    const entries = await listDirectoryTreeStrict(skillDir);
    if (entries.every(({ dirent }) => dirent.isDirectory())) {
      await fs.rm(skillDir, { recursive: true });
    }
  }
  return true;
}

async function exportProposal(
  proposal: RetiredProposal,
  stateDir: string,
  exportRoot: string,
): Promise<"exported" | "existing" | "missing-draft"> {
  const destination = path.join(exportRoot, proposal.id);
  if (await pathExists(destination)) {
    return "existing";
  }
  const bundleDir = path.join(
    stateDir,
    LEGACY_PROPOSALS_DIR,
    proposal.id,
    path.posix.dirname(proposal.draftFile),
  );
  const readOptions = {
    hardlinks: "reject",
    maxBytes: MAX_EXPORT_FILE_BYTES,
    symlinks: "reject",
  } as const;
  let files: Array<[string, Buffer]>;
  try {
    const bundle = await root(bundleDir);
    files = [["SKILL.md", (await bundle.read("PROPOSAL.md", readOptions)).buffer]];
    for (const supportFile of proposal.supportFiles) {
      files.push([supportFile, (await bundle.read(supportFile, readOptions)).buffer]);
    }
  } catch (error) {
    if (isMissingPathError(error) && !(await pathExists(path.join(bundleDir, "PROPOSAL.md")))) {
      return "missing-draft";
    }
    throw error;
  }
  const staging = path.join(exportRoot, `.${proposal.id}.partial`);
  await fs.rm(staging, { recursive: true, force: true });
  for (const [relativePath, content] of files) {
    const target = path.join(staging, ...relativePath.split("/"));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, { flag: "wx" });
  }
  await fs.rename(staging, destination);
  return "exported";
}

function earlierExportDirs(config: OpenClawConfig, env: NodeJS.ProcessEnv): string[] {
  return listAgentIds(config)
    .map((agentId) => path.join(resolveWorkshopSkillsDir(config, agentId, env), EARLIER_EXPORT_DIR))
    .filter((from) => !isUpdateRehearsalReadOnlyPath(from, env));
}

export function hasSkillWorkshopProposalRetirementWork(params: {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
}): boolean {
  const { config, env } = params;
  if (isStatePostgres()) {
    throw new Error("Skill Workshop proposal tables are read through the PostgreSQL state owner.");
  }
  if (
    existsSync(path.join(resolveStateDir(env), LEGACY_PROPOSALS_DIR)) ||
    earlierExportDirs(config, env).some((from) => existsSync(from))
  ) {
    return true;
  }
  const databasePath = resolveOpenClawStateSqlitePath(env);
  if (!existsSync(databasePath)) {
    return false;
  }
  using db = openNodeSqliteDatabase(databasePath, { readOnly: true });
  const tables = new Set(readMainTableList(db).map((row) => row.name));
  return RETIRED_PROPOSAL_TABLES.some((table) => tables.has(table));
}

async function moveEarlierExports(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  assertCurrent: () => void,
): Promise<MigrationMessages> {
  const changes: string[] = [];
  const warnings: string[] = [];
  for (const agentId of listAgentIds(config)) {
    const from = path.join(resolveWorkshopSkillsDir(config, agentId, env), EARLIER_EXPORT_DIR);
    if (isUpdateRehearsalReadOnlyPath(from, env)) {
      continue;
    }
    let entries: string[];
    try {
      entries = await fs.readdir(from);
    } catch (error) {
      if (isMissingPathError(error)) {
        continue;
      }
      throw error;
    }
    const to = resolveWorkshopDraftsDir(config, agentId, env);
    await fs.mkdir(to, { recursive: true });
    let moved = 0;
    for (const entry of entries.filter((name) => !name.startsWith("."))) {
      assertCurrent();
      if (await pathExists(path.join(to, entry))) {
        warnings.push(
          `Kept Skill Workshop proposal export ${path.join(from, entry)}: a draft with the same id already exists in ${to}. Compare the two, keep the one you want in ${to}, and delete the other.`,
        );
        continue;
      }
      await fs.rename(path.join(from, entry), path.join(to, entry));
      moved += 1;
    }
    await fs.rmdir(from).catch(() => undefined);
    if (moved > 0) {
      changes.push(
        `Moved ${moved} exported Skill Workshop proposal draft${moved === 1 ? "" : "s"} from ${from} to ${to}; review them with /learn drafts.`,
      );
    }
  }
  return { changes, warnings };
}

async function retireProposals(params: {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  assertCurrent: () => void;
}): Promise<MigrationMessages> {
  const { config, env, assertCurrent } = params;
  const stateDir = resolveStateDir(env);
  const legacyDirExists = await pathExists(path.join(stateDir, LEGACY_PROPOSALS_DIR));
  const inventory = readDatabaseProposals(config, env);
  const earlier = await moveEarlierExports(config, env, assertCurrent);
  const changes = earlier.changes;
  const withEarlierWarnings = (warnings: string[]): MigrationMessages => {
    const all = [...warnings, ...earlier.warnings];
    return {
      changes,
      warnings: all,
      ...(all.length > 0 ? { warningDisposition: "recoverable" as const } : {}),
    };
  };
  if (!inventory.hasTables && !legacyDirExists) {
    return withEarlierWarnings([]);
  }
  if (legacyDirExists) {
    await appendLegacyJsonProposals({ stateDir, inventory, config, env });
  }
  const warnings = inventory.failures;
  let blocked = warnings.length > 0;
  const migrationResult = () => withEarlierWarnings(warnings);
  for (const apply of inventory.unfinishedApplies) {
    assertCurrent();
    const skillDir = path.dirname(apply.skillFile);
    if (isUpdateRehearsalReadOnlyPath(skillDir, env)) {
      blocked = true;
      continue;
    }
    try {
      if (await undoUnfinishedApply(apply)) {
        changes.push(
          `Restored ${skillDir} from the unfinished apply of Skill Workshop proposal ${apply.proposalId}.`,
        );
      }
    } catch (error) {
      blocked = true;
      const causes = error instanceof AggregateError ? error.errors : [error];
      warnings.push(
        `Could not undo the unfinished apply of Skill Workshop proposal ${apply.proposalId} in ${skillDir}: ${causes.map(String).join("; ")}. Its proposal tables and files are kept with the recorded pre-apply contents; restore those files by hand, then rerun openclaw doctor --fix.`,
      );
    }
  }
  const exportedIds = new Set<string>();
  const exportedByRoot = new Map<string, number>();
  for (const proposal of inventory.proposals) {
    assertCurrent();
    const proposalDir = path.join(stateDir, LEGACY_PROPOSALS_DIR, proposal.id);
    if (!(await pathExists(proposalDir))) {
      warnings.push(
        `Skill Workshop proposal ${proposal.id} has no draft left to export; retired its record.`,
      );
      exportedIds.add(proposal.id);
      continue;
    }
    if (!proposal.ownerAgentId) {
      blocked = true;
      warnings.push(
        `No configured agent owns Skill Workshop proposal ${proposal.id}; kept ${proposalDir}. To keep it, add its agent back to your config and rerun openclaw doctor --fix, or have an agent save that whole directory (draft and support files) with /learn and then delete the directory; otherwise delete the directory and rerun openclaw doctor --fix.`,
      );
      continue;
    }
    const exportRoot = resolveWorkshopDraftsDir(config, proposal.ownerAgentId, env);
    if (isUpdateRehearsalReadOnlyPath(exportRoot, env)) {
      blocked = true;
      continue;
    }
    try {
      await fs.mkdir(exportRoot, { recursive: true });
      const outcome = await exportProposal(proposal, stateDir, exportRoot);
      if (outcome === "missing-draft") {
        blocked = true;
        warnings.push(
          `Skill Workshop proposal ${proposal.id} has no draft; kept ${proposalDir}. Copy anything worth keeping, delete that directory, then rerun openclaw doctor --fix.`,
        );
        continue;
      }
      if (outcome === "exported") {
        exportedByRoot.set(exportRoot, (exportedByRoot.get(exportRoot) ?? 0) + 1);
      }
      exportedIds.add(proposal.id);
    } catch (error) {
      blocked = true;
      warnings.push(
        `Could not export Skill Workshop proposal ${proposal.id} to ${exportRoot}: ${String(error)}. Its proposal tables and files are kept; rerun openclaw doctor --fix after fixing the cause.`,
      );
    }
  }
  for (const [exportRoot, count] of exportedByRoot) {
    changes.push(
      `Exported ${count} pending Skill Workshop proposal draft${count === 1 ? "" : "s"} to ${exportRoot}${path.sep}; review them with /learn drafts.`,
    );
  }
  if (blocked) {
    return migrationResult();
  }
  assertCurrent();
  const dropped = runOpenClawStateWriteTransaction(
    ({ db }) => {
      if (isPostgresSqlConnection(db)) {
        requireNativeDatabaseFile("postgres", "repair");
      }
      assertCurrent();
      const pending = tableExists(db, "skill_workshop_proposals")
        ? db // sqlite-allow-raw -- Retired table has no generated Kysely type.
            .prepare(
              "SELECT proposal_id FROM skill_workshop_proposals WHERE status IN ('pending', 'quarantined')",
            )
            .all()
        : [];
      if (pending.some((row) => !exportedIds.has(String(row.proposal_id)))) {
        return undefined;
      }
      if (legacyDirExists) {
        rmSync(path.join(stateDir, LEGACY_PROPOSALS_DIR), { recursive: true, force: true });
        rmSync(path.join(stateDir, LEGACY_PROPOSALS_MANIFEST), { force: true });
      }
      return dropRetiredSkillWorkshopProposalTables(db);
    },
    { env },
    { operationLabel: "doctor.skill-workshop.retire-proposals" },
  );
  if (dropped === undefined) {
    warnings.push(
      "Skill Workshop proposals changed during export; rerun openclaw doctor --fix to finish retiring the proposal tables.",
    );
    return migrationResult();
  }
  if (dropped) {
    changes.push("Retired the Skill Workshop proposal tables.");
  }
  if (legacyDirExists) {
    changes.push(
      `Removed retired Skill Workshop proposal files from ${path.join(stateDir, LEGACY_PROPOSALS_DIR)}.`,
    );
  }
  return migrationResult();
}

export async function retireSkillWorkshopProposals(params: {
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): Promise<MigrationMessages> {
  const env = params.env ?? process.env;
  if (
    !isStatePostgres() &&
    !hasSkillWorkshopProposalRetirementWork({ config: params.config, env })
  ) {
    return { changes: [], warnings: [] };
  }
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  if (maintenance?.ownsSchemaMaintenance) {
    return await maintenance.run(() =>
      retireProposals({
        config: params.config,
        env,
        assertCurrent: () => maintenance.assertOwnerCurrent(),
      }),
    );
  }
  const owner = await acquireGatewayLock({ env, role: "sqlite-maintenance", allowInTests: true });
  if (!owner) {
    throw new Error("Skill Workshop proposal retirement requires exclusive state ownership");
  }
  try {
    return await owner.run(() =>
      retireProposals({ config: params.config, env, assertCurrent: () => owner.assertCurrent() }),
    );
  } finally {
    await owner.release();
  }
}
