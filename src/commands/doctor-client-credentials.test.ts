import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import type { DoctorDatabasePreflight } from "./doctor-database-preflight.js";
import type { DoctorPrompter } from "./doctor-prompter.js";

const mocks = vi.hoisted(() => ({
  isStatePostgres: vi.fn(() => true),
  resolveOpenClawStateSqlitePath: vi.fn(() => ""),
  openClientCredentialCustody: vi.fn(),
  preflightOpenClawDatabaseSchemas: vi.fn(),
  prepareDoctorDatabaseMigrations: vi.fn(),
  openOpenClawStateDatabase: vi.fn(),
  prepareClientCredentialRecoveryCustody: vi.fn(),
  recoverClientCredentialStore: vi.fn(),
}));

vi.mock("../state/openclaw-state-db-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/openclaw-state-db-engine.js")>()),
  isStatePostgres: mocks.isStatePostgres,
}));
vi.mock("../state/openclaw-state-db.paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/openclaw-state-db.paths.js")>()),
  resolveOpenClawStateSqlitePath: mocks.resolveOpenClawStateSqlitePath,
}));
vi.mock("../infra/client-credential-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/client-credential-store.js")>()),
  openClientCredentialCustody: mocks.openClientCredentialCustody,
}));
vi.mock("../state/openclaw-database-preflight.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/openclaw-database-preflight.js")>()),
  preflightOpenClawDatabaseSchemas: mocks.preflightOpenClawDatabaseSchemas,
}));
vi.mock("./doctor-schema-migrations.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./doctor-schema-migrations.js")>()),
  prepareDoctorDatabaseMigrations: mocks.prepareDoctorDatabaseMigrations,
}));
vi.mock("../state/openclaw-state-db.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/openclaw-state-db.js")>()),
  openOpenClawStateDatabase: mocks.openOpenClawStateDatabase,
}));
vi.mock("../infra/client-credential-migration.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/client-credential-migration.js")>()),
  prepareClientCredentialRecoveryCustody: mocks.prepareClientCredentialRecoveryCustody,
  recoverClientCredentialStore: mocks.recoverClientCredentialStore,
}));

const { prepareDoctorClientCredentials } = await import("./doctor-client-credentials.js");

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

beforeEach(() => {
  vi.clearAllMocks();
});

it.each([false, true])(
  "forwards skipRecoveryBackups=%s from Doctor client-credential preparation to PostgreSQL schema migrations",
  async (skipRecoveryBackups) => {
    const stateDir = tempDirs.make("doctor-pg-creds-");
    const statePath = path.join(stateDir, "state", "openclaw.sqlite");
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, "");

    const pendingStateMigration = {
      kind: "state" as const,
      path: statePath,
      foundVersion: CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION,
      supportedVersion: CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION + 1,
    };
    const schemas: DoctorDatabasePreflight = {
      incompatible: [],
      indeterminate: [],
      pendingMigrations: [pendingStateMigration],
    };
    const localCustody = { [Symbol.dispose]() {} };

    mocks.isStatePostgres.mockReturnValue(true);
    mocks.resolveOpenClawStateSqlitePath.mockReturnValue(statePath);
    mocks.openClientCredentialCustody.mockReturnValue(localCustody);
    mocks.preflightOpenClawDatabaseSchemas.mockResolvedValue(schemas);
    mocks.prepareDoctorDatabaseMigrations.mockResolvedValue({ changes: [], warnings: [] });
    mocks.openOpenClawStateDatabase.mockReturnValue({ path: statePath, db: {} });
    mocks.prepareClientCredentialRecoveryCustody.mockResolvedValue(undefined);
    mocks.recoverClientCredentialStore.mockReturnValue("unchanged");

    const ok = await prepareDoctorClientCredentials({
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
      options: { skipRecoveryBackups },
      prompter: {} as DoctorPrompter,
      maintenanceActive: true,
      schemas,
    });

    expect(ok).toBe(true);
    expect(mocks.prepareDoctorDatabaseMigrations).toHaveBeenCalledOnce();
    expect(mocks.prepareDoctorDatabaseMigrations).toHaveBeenCalledWith(
      expect.objectContaining({
        pendingDatabasePaths: [statePath],
        pendingMigrations: [pendingStateMigration],
        databasePaths: [statePath],
      }),
    );
    const call = mocks.prepareDoctorDatabaseMigrations.mock.calls[0]?.[0] as {
      skipRecoveryBackups?: boolean;
    };
    expect(call.skipRecoveryBackups).toBe(skipRecoveryBackups ? true : undefined);
  },
);
