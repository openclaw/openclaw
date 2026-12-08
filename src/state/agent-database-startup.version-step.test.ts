import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import {
  readSqliteCleanCloseSeal,
  writeSqliteCleanCloseSeal,
} from "../infra/sqlite-clean-close-seal.js";
import {
  readSqliteDatabaseIntegrityVerification,
  retireSqliteDatabaseAdmissionForPath,
} from "../infra/sqlite-database-admission.js";
import {
  readAgentDatabaseAdmissionRefusal,
  recordAgentDatabaseAdmissions,
} from "./agent-database-admission.js";
import { verifyAgentDatabaseStartupIntegrity } from "./agent-database-startup-verification.js";
import { withAgentDatabaseStartupAdmission } from "./agent-database-startup.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "./openclaw-agent-db.js";
import { sqliteDatabaseSealSchemaFor } from "./openclaw-database-seal-schema.js";
import { AGENT_SEARCH_CASE_SCHEMA_VERSION, agentReaderFloor } from "./openclaw-schema-versions.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "./openclaw-state-db.js";
import { upgradeStateDirectory } from "./state-upgrade.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(async () => {
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabaseForTest();
    vi.restoreAllMocks();
    cleanup();
  });
});

const day = 24 * 60 * 60 * 1_000;

type PriorProcess = "version-step" | "crash" | "crash-then-step" | "expired" | "replaced";

/** Leave the agent store as a prior process would: closed, with or without its seal. */
async function preparePriorProcess(source: PriorProcess) {
  const stateDir = fs.realpathSync(tempDirs.make("startup-version-step-"));
  const env = {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
  };
  fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, "{}");
  const options = { agentId: "main", env };
  const pathname = openOpenClawAgentDatabase(options).path;
  closeOpenClawAgentDatabasesForTest();
  const seal = readSqliteCleanCloseSeal(pathname, fs.statSync(pathname, { bigint: true }))!;
  await closeOpenClawStateDatabaseAsync();
  const crashed = source === "crash" || source === "crash-then-step";
  if (crashed) {
    // The prior process wrote after its last clean close, then died before closing cleanly.
    using agent = openNodeSqliteDatabase(pathname);
    agent.exec("INSERT INTO cache_entries (scope, key, updated_at) VALUES ('crash', 'k', 1)");
    // The first admitted write unlinks the seal before its effect.
    expect(fs.existsSync(`${pathname}.seal`)).toBe(false);
  }
  retireSqliteDatabaseAdmissionForPath(pathname);
  if (source === "crash") {
    return { env, pathname, verifiedAt: seal.verifiedAt };
  }
  {
    // The v47 file has its own floor and no v48 recipient-authority table.
    using agent = new DatabaseSync(pathname);
    agent.exec(`DROP TABLE session_recipient_authority;
      PRAGMA user_version = ${AGENT_SEARCH_CASE_SCHEMA_VERSION};
      UPDATE schema_meta SET schema_version = ${AGENT_SEARCH_CASE_SCHEMA_VERSION},
        min_reader = ${agentReaderFloor(undefined, AGENT_SEARCH_CASE_SCHEMA_VERSION)};
      PRAGMA wal_checkpoint(TRUNCATE);`);
  }
  const verifiedAt = source === "expired" ? Date.now() - 8 * day : seal.verifiedAt;
  if (!crashed) {
    writeSqliteCleanCloseSeal(pathname, "prior", fs.statSync(pathname, { bigint: true }), {
      verifiedAt,
      facts: String(seal.facts)
        .replace(/"userVersion":\d+/u, `"userVersion":${AGENT_SEARCH_CASE_SCHEMA_VERSION}`)
        .replace(
          `["sqlite.full-verification",false,${seal.verifiedAt}]`,
          `["sqlite.full-verification",false,${verifiedAt}]`,
        ),
      identity: { ...sqliteDatabaseSealSchemaFor("agent")!.identity, schema: "prior" },
    });
  }
  const lock = await acquireGatewayLock({ env, role: "sqlite-maintenance", allowInTests: true });
  try {
    await lock!.run(() => upgradeStateDirectory({ env, log: { info: vi.fn(), warn: vi.fn() } }));
  } finally {
    await lock?.release();
  }
  const upgradedVerifiedAt = readSqliteDatabaseIntegrityVerification(pathname)?.verifiedAt;
  if (upgradedVerifiedAt === undefined) {
    throw new Error("Strict-schema migration did not publish a full verification receipt");
  }
  expect(upgradedVerifiedAt).toBeGreaterThanOrEqual(verifiedAt);
  if (source === "replaced") {
    // A restore puts a different physical file at the same path after the step committed.
    const copy = `${pathname}.restored`;
    fs.copyFileSync(pathname, copy);
    fs.renameSync(copy, pathname);
  }
  return { env, pathname, verifiedAt: upgradedVerifiedAt };
}

it.each(["version-step", "crash", "crash-then-step", "expired", "replaced"] as const)(
  "deferred startup uses the committed strict-schema verification after a version step (%s)",
  async (source) => {
    const { env, pathname, verifiedAt } = await preparePriorProcess(source);
    const verifyIntegrity = vi.fn(verifyAgentDatabaseStartupIntegrity);
    await withAgentDatabaseStartupAdmission(async (admission) => {
      // The foreground budget expired before this store's inspection finished.
      const refusals = admission.defer({
        env,
        reason: "foreground budget expired",
        inspections: [
          {
            target: { agentId: "main", path: pathname },
            result: Promise.resolve({
              incompatible: [],
              indeterminate: [],
              readReadyAgentPaths: [pathname],
            }),
          },
        ],
      });
      recordAgentDatabaseAdmissions(refusals, { env, source: "startup" });
      const owner = admission.adopt();
      admission.activate({
        isCurrent: () => true,
        preparationReady: Promise.resolve(),
        openAgent: async () => {},
        migrateAgent: async () => {},
        publishAgent: async () => {},
        verifyIntegrity,
      });
      try {
        // Preparation schedules the background verifier; join it before stopping the owner.
        while (admission.pendingPreparation) {
          await admission.pendingPreparation;
        }
        expect(readAgentDatabaseAdmissionRefusal("main", { env })).toBeUndefined();
      } finally {
        await owner.stop();
      }
    });
    if (source !== "crash" && source !== "replaced") {
      expect(verifyIntegrity).not.toHaveBeenCalled();
      expect(readSqliteDatabaseIntegrityVerification(pathname)).toEqual({ verifiedAt });
    } else {
      // A crash before migration or a replacement after it has no proof for this file.
      expect(verifyIntegrity).toHaveBeenCalledOnce();
    }
  },
);
