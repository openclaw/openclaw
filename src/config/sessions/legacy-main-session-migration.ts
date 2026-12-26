import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { listAgentIds, tryResolveSoleAgentId } from "../../agents/agent-scope-config.js";
import { withEngineStoreAdmission } from "../../infra/database-engine/admission-scope.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { groupPluginRecords as groupRecords } from "../../plugins/record-groups.js";
import { normalizeAgentId, normalizeMainKey } from "../../routing/session-key.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import type { DB as AgentDatabase } from "../../state/openclaw-agent-db.generated.js";
import {
  createOpenClawAgentDatabasePathMatcher,
  isSameOpenClawAgentDatabasePath,
} from "../../state/openclaw-agent-db.paths.js";
import { executeExistingOpenClawStateRead } from "../../state/openclaw-state-db-readonly.js";
import type { DB as OpenClawStateKyselyDatabase } from "../../state/openclaw-state-db.generated.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import { resolveStateDir } from "../paths.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import {
  inspectSessionStorePath,
  resolveMissingPhysicalPath,
  resolvePhysicalPathIdentity,
  resolveSourceLayout,
  readClaimsFromStores,
  prepareComparisonClaimsFromStores,
  storesHaveLegacyAgentSessionKey,
  readDeferredLegacyMainSessionInspection,
} from "./legacy-main-session-key-scan.js";
import { claimsMatch } from "./legacy-main-session-migration-claims.js";
import {
  processIdenticalClaims,
  describeIdenticalClaims,
  repairDivergentClaims,
  samePhysicalStore,
  warningForDivergence,
} from "./legacy-main-session-migration-operations.js";
import { restoreColdSessionClaims } from "./legacy-main-session-migration-restore.js";
import type {
  LegacyMainSessionMigrationMode,
  LegacyMainSessionMigrationOutcome,
  LegacyMainSessionMigrationResult,
  PhysicalStore,
  SessionComparisonClaim,
} from "./legacy-main-session-migration.contract.js";
import { resolveSessionArtifactDirectory, resolveSessionStorePathCore } from "./paths.js";
import { createDatabaseFolderOwnerResolver } from "./session-database-folder-owner.js";
import { resolveSqliteTargetFromSessionStorePath } from "./session-sqlite-target.js";
import { selectSessionStoreMaintenanceTargets } from "./targets-maintenance.js";
import {
  resolveAllAgentSessionStoreCandidateTargetsSync,
  resolveAgentSessionStoreTargetsSync,
  resolveSessionStoreCompatibilityAgentId,
} from "./targets.js";

const SOURCE_KEY = "legacy-main-session-keys";
const MIGRATION_KIND = "legacy-main-session-keys-v1";
const REPORT_VERSION = 1;

type LedgerDatabase = Pick<OpenClawStateKyselyDatabase, "migration_runs" | "migration_sources">;

type ArmingDecision =
  | { armed: false; reason: "legacy-agent-present" | "owner-unresolved" }
  | { armed: true; ownerAgentId: string };

type LedgerReport = {
  version: 1;
  legacyAgentId: string;
  mainKey: string;
  ownerAgentId: string;
  outcomes: LegacyMainSessionMigrationOutcome[];
  sourceLayout: string[];
  status: "complete";
};

function resolveArmingDecision(cfg: OpenClawConfig, legacyAgentId: string): ArmingDecision {
  const roster = new Set(listAgentIds(cfg).map(normalizeAgentId));
  if (roster.has(legacyAgentId)) {
    return { armed: false, reason: "legacy-agent-present" };
  }
  const sole = tryResolveSoleAgentId(cfg);
  if (sole && roster.has(normalizeAgentId(sole))) {
    return { armed: true, ownerAgentId: normalizeAgentId(sole) };
  }
  const sessionStoreOwner = cfg.agents?.defaults?.sessionStore?.agentId?.trim();
  if (sessionStoreOwner) {
    const normalized = normalizeAgentId(sessionStoreOwner);
    if (roster.has(normalized)) {
      return { armed: true, ownerAgentId: normalized };
    }
  }
  return { armed: false, reason: "owner-unresolved" };
}

type ResolvedPhysicalStores = {
  jsonPaths: string[];
  formerJsonPaths: string[];
  stores: PhysicalStore[];
  /** Databases of a former folder. They are only read, never migrated. */
  formerStores: PhysicalStore[];
  unreadable: LegacyMainSessionMigrationOutcome[];
  warnings: string[];
};

function findFormerStoresWithLegacyRows(params: {
  env: NodeJS.ProcessEnv;
  legacyAgentId: string;
  stores: readonly PhysicalStore[];
}): Array<{ path: string; detail: string }> {
  // The whole key range of the legacy agent, so the primary key bounds the lookup.
  const prefix = `agent:${params.legacyAgentId}:`;
  const end = `agent:${params.legacyAgentId};`;
  return params.stores.flatMap((store) => {
    try {
      const result = withOpenClawAgentDatabaseReadOnly(
        ({ db }) =>
          executeSqliteQuerySync(
            db,
            getNodeSqliteKysely<Pick<AgentDatabase, "session_nodes">>(db)
              .selectFrom("session_nodes")
              .select("session_key")
              .where("session_key", ">=", prefix)
              .where("session_key", "<", end)
              .limit(1),
          ).rows.length > 0,
        { agentId: store.databaseAgentId, path: store.path, env: params.env },
      );
      return result.found && result.value
        ? [{ path: store.path, detail: `it still holds ${params.legacyAgentId} sessions` }]
        : [];
    } catch (error) {
      return [{ path: store.path, detail: `it could not be read: ${String(error)}` }];
    }
  });
}

function resolvePhysicalStores(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  legacyAgentId: string;
  mode: LegacyMainSessionMigrationMode;
  ownerAgentId?: string;
}): ResolvedPhysicalStores {
  const logicalTargets = [
    ...resolveAllAgentSessionStoreCandidateTargetsSync(params.cfg, { env: params.env }),
    ...resolveAgentSessionStoreTargetsSync(params.cfg, params.legacyAgentId, { env: params.env }),
    {
      agentId: params.legacyAgentId,
      storePath: resolveSessionStorePathCore(params.cfg.session?.store, {
        agentId: params.legacyAgentId,
        env: params.env,
      }),
    },
  ];
  if (params.ownerAgentId) {
    logicalTargets.push({
      agentId: params.ownerAgentId,
      storePath: resolveSessionStorePathCore(params.cfg.session?.store, {
        agentId: params.ownerAgentId,
        env: params.env,
      }),
    });
  }
  const defaultAgentId = params.ownerAgentId ?? resolveSessionStoreCompatibilityAgentId(params.cfg);
  const stores = new Map<string, PhysicalStore>();
  const isSameDatabasePath = createOpenClawAgentDatabasePathMatcher();
  const physicalStoreKey = isSameDatabasePath.createIndex();
  const jsonPaths = new Set<string>();
  const formerJsonPaths = new Set<string>();
  const unreadable: LegacyMainSessionMigrationOutcome[] = [];
  const warnings: string[] = [];
  const recordUnreadable = (storePath: string, error: unknown) => {
    if (params.mode === "doctor-fix") {
      throw new Error(`cannot inspect legacy session store ${storePath}: ${String(error)}`, {
        cause: error,
      });
    }
    unreadable.push({
      kind: "store-unreadable",
      detail: String(error),
      paths: [storePath],
    });
  };
  const candidates = logicalTargets.flatMap((target) => {
    try {
      const resolved = resolveSqliteTargetFromSessionStorePath(target.storePath, {
        agentId: target.agentId,
        defaultAgentId,
        env: params.env,
        isSameDatabasePath,
      });
      return [{ target, resolved, sqlitePath: resolved.path }];
    } catch (error) {
      recordUnreadable(target.storePath, error);
      return [];
    }
  });
  const resolveFolderOwner = createDatabaseFolderOwnerResolver(params.cfg, params.env);
  const formerStores = new Map<string, PhysicalStore>();
  for (const { target, resolved } of selectSessionStoreMaintenanceTargets(candidates, {
    ...params,
    onExcluded:
      params.mode === "doctor-fix"
        ? (pathname) =>
            warnings.push(
              `session: skipped legacy-main scan of held session store ${pathname}; preserved any legacy rows for explicit agent restoration`,
            )
        : undefined,
  })) {
    try {
      if (
        !target.storePath.endsWith(".sqlite") &&
        inspectSessionStorePath(target.storePath) === "present"
      ) {
        jsonPaths.add(path.resolve(target.storePath));
      }
      const folderAgentId = normalizeAgentId(resolved.agentId ?? target.agentId);
      const owner = resolveFolderOwner(folderAgentId, resolved.path);
      if (!owner.confirmed || owner.agentId !== folderAgentId) {
        const jsonPath = path.resolve(target.storePath);
        if (jsonPaths.delete(jsonPath)) {
          formerJsonPaths.add(jsonPath);
        }
        formerStores.set(resolved.path, {
          databaseAgentId: normalizeAgentId(owner.agentId),
          ownerStorePath: resolved.path,
          path: resolved.path,
        });
        continue;
      }
      const physical: PhysicalStore = {
        databaseAgentId: folderAgentId,
        ownerStorePath: target.storePath,
        path: resolved.path,
      };
      resolvePhysicalPathIdentity(physical.path);
      const key = physicalStoreKey(physical.path);
      if (!stores.has(key)) {
        stores.set(key, physical);
      }
    } catch (error) {
      recordUnreadable(target.storePath, error);
    }
  }
  return {
    jsonPaths: [...jsonPaths],
    formerJsonPaths: [...formerJsonPaths],
    stores: [...stores.values()],
    // One file can be reached by several candidates; an active one wins.
    formerStores: [...formerStores.values()].filter(
      (store) => !stores.has(physicalStoreKey(store.path)),
    ),
    unreadable,
    warnings: [...new Set(warnings)],
  };
}

async function readLedger(
  env: NodeJS.ProcessEnv,
): Promise<{ report: LedgerReport; status: string } | undefined> {
  const reply = await executeExistingOpenClawStateRead(
    { env },
    { type: "legacySessionMigration.readLedger", input: undefined },
    { current: true },
  );
  if (reply && (!reply.ok || reply.type !== "legacySessionMigration.readLedger")) {
    throw new Error("Unexpected legacy session migration ledger result");
  }
  const row = reply?.row;
  if (!row) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(row.report_json) as unknown;
    if (
      !isRecord(parsed) ||
      parsed.version !== REPORT_VERSION ||
      typeof parsed.legacyAgentId !== "string" ||
      typeof parsed.mainKey !== "string" ||
      typeof parsed.ownerAgentId !== "string" ||
      !Array.isArray(parsed.outcomes) ||
      !Array.isArray(parsed.sourceLayout) ||
      parsed.sourceLayout.some((entry) => typeof entry !== "string") ||
      parsed.status !== "complete"
    ) {
      return undefined;
    }
    return { report: parsed as LedgerReport, status: row.status };
  } catch {
    return undefined;
  }
}

function ledgerMatches(
  ledger: { report: LedgerReport; status: string } | undefined,
  identity: Omit<LedgerReport, "outcomes" | "status" | "version">,
): ledger is { report: LedgerReport; status: "completed" } {
  return (
    ledger?.status === "completed" &&
    ledger.report.version === REPORT_VERSION &&
    ledger.report.status === "complete" &&
    ledger.report.legacyAgentId === identity.legacyAgentId &&
    ledger.report.ownerAgentId === identity.ownerAgentId &&
    ledger.report.mainKey === identity.mainKey &&
    ledger.report.sourceLayout.length === identity.sourceLayout.length &&
    ledger.report.sourceLayout.every((entry, index) => entry === identity.sourceLayout[index])
  );
}

function writeLedger(params: {
  beforePersistentApply?: () => void;
  env: NodeJS.ProcessEnv;
  identity: Omit<LedgerReport, "outcomes" | "status" | "version">;
  now: number;
  outcomes: LegacyMainSessionMigrationOutcome[];
  stateDir: string;
}): void {
  const report: LedgerReport = {
    version: REPORT_VERSION,
    ...params.identity,
    outcomes: params.outcomes,
    status: "complete",
  };
  const reportJson = JSON.stringify(report);
  const identityHash = sha256Hex(JSON.stringify(params.identity));
  const runId = `${SOURCE_KEY}:${identityHash.slice(0, 24)}`;
  params.beforePersistentApply?.();
  runOpenClawStateWriteTransaction(
    ({ db }) => {
      const kysely = getNodeSqliteKysely<LedgerDatabase>(db);
      const completion = {
        finished_at: params.now,
        status: "completed",
        report_json: reportJson,
      };
      executeSqliteQuerySync(
        db,
        kysely
          .insertInto("migration_runs")
          .values({
            id: runId,
            started_at: params.now,
            ...completion,
          })
          .onConflict((conflict) => conflict.column("id").doUpdateSet(completion)),
      );
      const sourceCompletion = {
        source_path: params.stateDir,
        source_sha256: identityHash,
        source_record_count: params.outcomes.length,
        last_run_id: runId,
        status: "completed",
        imported_at: params.now,
        removed_source: 1,
        report_json: reportJson,
      };
      executeSqliteQuerySync(
        db,
        kysely
          .insertInto("migration_sources")
          .values({
            source_key: SOURCE_KEY,
            migration_kind: MIGRATION_KIND,
            target_table: "session_nodes",
            source_size_bytes: null,
            ...sourceCompletion,
          })
          .onConflict((conflict) => conflict.column("source_key").doUpdateSet(sourceCompletion)),
      );
    },
    { env: params.env },
    { operationLabel: "session-migration.legacy-main-ledger" },
  );
}

function compareClaimGroup<Claim extends SessionComparisonClaim>(
  aliases: Claim[],
  canonicalClaims: Claim[],
  destination: PhysicalStore,
) {
  const destinationCanonical = canonicalClaims.find((claim) =>
    samePhysicalStore(claim.store, destination),
  );
  const foreignCanonical = canonicalClaims.some(
    (claim) => !samePhysicalStore(claim.store, destination),
  );
  const aliasesIdentical = aliases.every((claim) => claimsMatch(claim, aliases[0]!));
  const canonicalMatches = destinationCanonical
    ? aliases.every((claim) => claimsMatch(claim, destinationCanonical))
    : false;
  const divergence =
    foreignCanonical || (destinationCanonical && !canonicalMatches)
      ? ("divergent-canonical" as const)
      : !aliasesIdentical
        ? ("divergent-aliases" as const)
        : undefined;
  return {
    destinationCanonical,
    divergence,
    divergentClaims:
      divergence === "divergent-canonical" ? [...canonicalClaims, ...aliases] : aliases,
  };
}

function describeDivergentClaims(
  kind: "divergent-aliases" | "divergent-canonical",
  canonicalKey: string,
  claims: readonly SessionComparisonClaim[],
): LegacyMainSessionMigrationOutcome {
  return {
    kind,
    canonicalKey,
    paths: [...new Set(claims.map((claim) => claim.store.path))],
    sourceKeys: claims.map((claim) => claim.key),
  };
}

function isBlockingOutcome(outcome: LegacyMainSessionMigrationOutcome): boolean {
  return (
    outcome.kind === "legacy-json-store" ||
    outcome.kind === "store-unreadable" ||
    ((outcome.kind === "divergent-aliases" || outcome.kind === "divergent-canonical") &&
      outcome.resolved !== true)
  );
}

async function migrateLegacyMainSessionKeysInternal(
  params: Parameters<typeof migrateLegacyMainSessionKeys>[0],
): Promise<LegacyMainSessionMigrationResult> {
  const { cfg, mode } = params;
  const env = params.env ?? process.env;
  const legacyAgentId = normalizeAgentId(params.legacyAgentId ?? "main");
  const mainKey = normalizeMainKey(params.cfg.session?.mainKey);
  const arming = resolveArmingDecision(params.cfg, legacyAgentId);
  const base = {
    changes: [] as string[],
    legacyAgentId,
    mainKey,
    warnings: [] as string[],
  };
  if (mode === "detect" && (arming.armed || arming.reason === "owner-unresolved")) {
    const deferred = readDeferredLegacyMainSessionInspection({
      env,
      legacyAgentId,
      mainKey,
      ...(arming.armed ? { ownerAgentId: arming.ownerAgentId } : {}),
    });
    if (deferred) {
      return deferred;
    }
  }
  if (!arming.armed) {
    let former: LegacyMainSessionMigrationOutcome | undefined;
    if (arming.reason === "owner-unresolved") {
      let rowsMayExist: boolean;
      try {
        const resolved = withEngineStoreAdmission(() =>
          resolvePhysicalStores({ cfg, env, legacyAgentId, mode }),
        );
        base.warnings = resolved.warnings;
        const formerRows = findFormerStoresWithLegacyRows({
          env,
          legacyAgentId,
          stores: resolved.formerStores,
        });
        rowsMayExist =
          resolved.unreadable.length > 0 ||
          resolved.jsonPaths.length > 0 ||
          (await storesHaveLegacyAgentSessionKey({ env, legacyAgentId, stores: resolved.stores }));
        const formerPaths = [...resolved.formerJsonPaths, ...formerRows.map((row) => row.path)];
        if (!rowsMayExist && formerPaths.length > 0) {
          rowsMayExist = true;
          former = {
            formerStore: true,
            kind: "not-armed",
            detail: "history of a former agent database",
            paths: formerPaths,
          };
        }
      } catch {
        rowsMayExist = true;
      }
      if (!rowsMayExist) {
        return {
          ...base,
          armed: false,
          complete: true,
          ledgerComplete: false,
          outcomes: [{ kind: "no-legacy-rows", detail: "no configured owner" }],
        };
      }
    }
    const unresolved = arming.reason === "owner-unresolved";
    return {
      ...base,
      armed: false,
      complete: false,
      ledgerComplete: false,
      outcomes: [former ?? { kind: "not-armed", detail: arming.reason }],
      warnings:
        unresolved && !former
          ? [
              ...base.warnings,
              `session: legacy ${legacyAgentId} rows have no unambiguous configured owner; preserve them and run openclaw doctor --fix after assigning agents.defaults.sessionStore.agentId`,
            ]
          : base.warnings,
    };
  }
  const ownerAgentId = arming.ownerAgentId;
  const resolved = withEngineStoreAdmission(() =>
    resolvePhysicalStores({ cfg, env, legacyAgentId, mode, ownerAgentId }),
  );
  const outcomes: LegacyMainSessionMigrationOutcome[] = [
    ...resolved.jsonPaths.map((pathname) => ({
      kind: "legacy-json-store" as const,
      paths: [pathname],
      detail: "Doctor must migrate JSON sessions to SQLite before legacy-main key migration",
    })),
    ...resolved.formerJsonPaths.map((pathname) => ({
      formerStore: true as const,
      kind: "legacy-json-store" as const,
      paths: [pathname],
      detail: "JSON store of a former agent database was not imported",
    })),
    ...resolved.unreadable,
  ];
  const warnings = [...base.warnings, ...resolved.warnings];
  for (const former of findFormerStoresWithLegacyRows({
    env,
    legacyAgentId,
    stores: resolved.formerStores,
  })) {
    outcomes.push({
      formerStore: true,
      kind: "store-unreadable",
      detail: `former agent database was not migrated: ${former.detail}`,
      paths: [former.path],
    });
    warnings.push(
      `session: did not migrate the former agent database ${former.path}: ${former.detail}; the file is unchanged`,
    );
  }
  for (const unreadable of resolved.unreadable) {
    warnings.push(
      `session: could not inspect ${unreadable.paths?.[0] ?? "session store"}: ${unreadable.detail ?? "unknown error"}; run openclaw doctor --fix`,
    );
  }
  for (const pathname of resolved.jsonPaths) {
    warnings.push(
      `session: deferred legacy-main session migration for JSON store ${pathname}; run openclaw doctor --fix`,
    );
  }
  const scanParams = {
    env,
    legacyAgentId,
    ownerAgentId,
    stores: resolved.stores,
    onUnreadable: (store: PhysicalStore, error: unknown) => {
      if (params.mode === "doctor-fix") {
        throw new Error(`cannot read legacy session store ${store.path}: ${String(error)}`, {
          cause: error,
        });
      }
      outcomes.push({ kind: "store-unreadable", detail: String(error), paths: [store.path] });
      warnings.push(
        `session: could not inspect ${store.path}: ${String(error)}; run openclaw doctor --fix`,
      );
    },
  };
  const comparisonScan =
    params.mode === "detect" ? prepareComparisonClaimsFromStores(scanParams) : undefined;
  const identityBase = { legacyAgentId, mainKey, ownerAgentId };
  const identity = { ...identityBase, sourceLayout: resolveSourceLayout(resolved) };
  let matchingCompletedLedger = false;
  if (params.mode !== "doctor-fix" && outcomes.length === 0) {
    try {
      const ledger = await readLedger(env);
      comparisonScan?.assertCurrent();
      if (ledgerMatches(ledger, identity)) {
        matchingCompletedLedger = true;
        if (!params.forceScan) {
          return {
            ...base,
            armed: true,
            complete: true,
            ledgerComplete: true,
            ownerAgentId,
            warnings,
            outcomes: [{ kind: "no-legacy-rows", detail: "matching completed ledger" }],
          };
        }
      }
    } catch (error) {
      return {
        ...base,
        armed: true,
        complete: false,
        ledgerComplete: false,
        ownerAgentId,
        outcomes: [{ kind: "store-unreadable", detail: String(error) }],
        warnings: [
          `session: could not read the legacy-main migration ledger: ${String(error)}; run openclaw doctor --fix`,
        ],
      };
    }
  }

  const destinationLogical = resolveSessionStorePathCore(params.cfg.session?.store, {
    agentId: ownerAgentId,
    env,
  });
  const destinationResolved = resolveSqliteTargetFromSessionStorePath(destinationLogical, {
    agentId: ownerAgentId,
    defaultAgentId: ownerAgentId,
    env,
  });
  const destination: PhysicalStore = resolved.stores.find((store) =>
    isSameOpenClawAgentDatabasePath(store.path, destinationResolved.path),
  ) ?? {
    databaseAgentId: normalizeAgentId(destinationResolved.agentId ?? ownerAgentId),
    ownerStorePath: destinationLogical,
    path: destinationResolved.path,
  };
  if (comparisonScan) {
    const { legacy, canonical } = await comparisonScan.read();
    comparisonScan.assertCurrent();
    if (legacy.length > 0) {
      warnings.push(
        `session: ${legacy.length} retained legacy ${legacyAgentId} session claim(s) require Doctor repair; run openclaw doctor --fix`,
      );
    }
    for (const [canonicalKey, aliases] of groupRecords(legacy, (claim) => claim.canonicalKey)) {
      const compared = compareClaimGroup(
        aliases,
        canonical.filter((claim) => claim.key === canonicalKey),
        destination,
      );
      if (compared.divergence) {
        outcomes.push(
          describeDivergentClaims(compared.divergence, canonicalKey, compared.divergentClaims),
        );
        warnings.push(
          warningForDivergence(compared.divergence, canonicalKey, compared.divergentClaims),
        );
      } else {
        outcomes.push(
          describeIdenticalClaims({
            aliases,
            canonical: compared.destinationCanonical,
            canonicalKey,
            destination,
          }),
        );
      }
    }
    if (legacy.length === 0 && outcomes.length === 0) {
      outcomes.push({ kind: "no-legacy-rows" });
    }
    const complete = !outcomes.some(isBlockingOutcome);
    return {
      ...base,
      armed: true,
      complete,
      ledgerComplete: complete && matchingCompletedLedger && legacy.length === 0,
      outcomes,
      ownerAgentId,
      warnings,
    };
  }
  const { legacy: allLegacy, canonical: allCanonical } = readClaimsFromStores(scanParams);
  const destinationArchiveDirectory =
    params.mode !== "doctor-fix"
      ? undefined
      : resolveMissingPhysicalPath(
          path.join(resolveSessionArtifactDirectory(destinationResolved.path), "cold"),
        );

  for (const [canonicalKey, aliases] of groupRecords(allLegacy, (claim) => claim.canonicalKey)) {
    const canonicalClaims = allCanonical.filter((claim) => claim.key === canonicalKey);
    if (
      params.mode === "doctor-fix" &&
      [...aliases, ...canonicalClaims].some(
        (claim) =>
          !samePhysicalStore(claim.store, destination) ||
          resolveMissingPhysicalPath(
            path.join(resolveSessionArtifactDirectory(claim.store.path), "cold"),
          ) !== destinationArchiveDirectory,
      )
    ) {
      await restoreColdSessionClaims(aliases, env, params.beforePersistentApply);
      await restoreColdSessionClaims(canonicalClaims, env, params.beforePersistentApply);
    }
    const { destinationCanonical, divergence, divergentClaims } = compareClaimGroup(
      aliases,
      canonicalClaims,
      destination,
    );
    if (divergence) {
      const outcome = describeDivergentClaims(divergence, canonicalKey, divergentClaims);
      if (params.mode === "doctor-fix") {
        const repaired = await repairDivergentClaims({
          beforePersistentApply: params.beforePersistentApply,
          canonicalKey,
          claims: divergentClaims,
          destination,
          ...(divergence === "divergent-canonical" && destinationCanonical
            ? { destinationCanonical }
            : {}),
          env,
          ownerAgentId,
        });
        outcome.quarantinedKeys = repaired.quarantinedKeys;
        if (repaired.resolved) {
          outcome.resolved = true;
        }
      }
      if (!outcome.resolved) {
        warnings.push(warningForDivergence(divergence, canonicalKey, divergentClaims));
      }
      outcomes.push(outcome);
      continue;
    }

    const outcome = await processIdenticalClaims({
      beforePersistentApply: params.beforePersistentApply,
      aliases,
      ...(destinationCanonical ? { canonical: destinationCanonical } : {}),
      canonicalKey,
      destination,
      env,
      mode: params.mode,
    });
    outcomes.push(outcome);
    if (outcome.kind === "divergent-aliases" || outcome.kind === "divergent-canonical") {
      warnings.push(warningForDivergence(outcome.kind, canonicalKey, aliases));
    }
  }

  if (allLegacy.length === 0 && outcomes.length === 0) {
    outcomes.push({ kind: "no-legacy-rows" });
  }
  const blocking = outcomes.some(isBlockingOutcome);
  const complete = !blocking;
  const onlyFormerStoresBlock =
    blocking && outcomes.filter(isBlockingOutcome).every((outcome) => outcome.formerStore);
  const changes =
    params.mode !== "doctor-fix"
      ? []
      : outcomes.flatMap((outcome) =>
          outcome.kind === "migrated-in-place" ||
          outcome.kind === "migrated-cross-store" ||
          outcome.kind === "canonical-exists-identical"
            ? [`Migrated legacy ${legacyAgentId} session claim ${outcome.canonicalKey}.`]
            : outcome.quarantinedKeys?.length
              ? [
                  `Quarantined ${outcome.quarantinedKeys.length} legacy ${legacyAgentId} session conflict(s).`,
                ]
              : [],
        );
  if (complete && params.mode === "doctor-fix") {
    writeLedger({
      beforePersistentApply: params.beforePersistentApply,
      env,
      identity: { ...identityBase, sourceLayout: resolveSourceLayout(resolved) },
      now: params.now?.() ?? Date.now(),
      outcomes,
      stateDir: resolveStateDir(env),
    });
  }
  return {
    armed: true,
    changes,
    complete,
    ...(onlyFormerStoresBlock ? { onlyFormerStoresBlock } : {}),
    ledgerComplete:
      complete &&
      (params.mode === "doctor-fix" || (matchingCompletedLedger && allLegacy.length === 0)),
    legacyAgentId,
    mainKey,
    outcomes,
    ownerAgentId,
    warnings,
  };
}

export async function migrateLegacyMainSessionKeys(params: {
  beforePersistentApply?: () => void;
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  forceScan?: boolean;
  legacyAgentId?: string;
  mode: LegacyMainSessionMigrationMode;
  now?: () => number;
}): Promise<LegacyMainSessionMigrationResult> {
  try {
    return await migrateLegacyMainSessionKeysInternal(params);
  } catch (error) {
    params.beforePersistentApply?.();
    if (params.mode === "doctor-fix") {
      throw error;
    }
    const legacyAgentId = normalizeAgentId(params.legacyAgentId ?? "main");
    const mainKey = normalizeMainKey(params.cfg.session?.mainKey);
    const arming = resolveArmingDecision(params.cfg, legacyAgentId);
    return {
      armed: arming.armed,
      changes: [],
      complete: false,
      ledgerComplete: false,
      legacyAgentId,
      mainKey,
      outcomes: [{ kind: "store-unreadable", detail: String(error) }],
      ...(arming.armed ? { ownerAgentId: arming.ownerAgentId } : {}),
      warnings: [
        `session: legacy-main session migration deferred: ${String(error)}; run openclaw doctor --fix`,
      ],
    };
  }
}
