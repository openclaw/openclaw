import assert from "node:assert/strict";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveSharedAuthStoreOwnership } from "../../agents/auth-profiles/path-resolve.js";
import type { AuthProfileReadOwner } from "../../agents/auth-profiles/runtime-read.types.js";
import { prepareAgentAuthProfileRowsRead } from "../../agents/auth-profiles/sqlite-read.js";
import {
  deletePersistedAuthProfileStoreRaw,
  runAuthProfileWriteTransaction,
} from "../../agents/auth-profiles/sqlite.js";
import {
  loadAuthProfileStoreForRuntime,
  saveAuthProfileStore,
} from "../../agents/auth-profiles/store-runtime.js";
import { collectAuthProfileHealthFindings } from "../../commands/doctor-auth.js";
import { withMaintenance } from "../../commands/doctor-schema-migrations.test-support.js";
import { collectModelBillingRouteMigrationWarnings } from "../../commands/doctor/shared/model-billing-route-migration.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { isPostgresSqlConnection } from "../sql-connection.js";
import { publishSqliteDatabaseSchemaChange } from "../sqlite-database-admission.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import { mixedAgentConnection, useMixedAgentPair } from "./mixed-agent.conformance.test-support.js";

describe.skipIf(!mixedAgentConnection).each(["shared-state", "agent"] as const)(
  "native PostgreSQL auth loading (%s)",
  (kind) => {
    const fixture = useMixedAgentPair("postgres", "postgres");

    it("retains fresh/missing/unreadable behavior through the native read owner", () => {
      const agentDir =
        kind === "agent" ? path.join(fixture.root, "agents", "native-auth", "agent") : undefined;
      const database = withEngineStoreAdmission(() =>
        agentDir
          ? openOpenClawAgentDatabase({ agentId: "native-auth" })
          : openOpenClawStateDatabase(),
      );
      expect(isPostgresSqlConnection(database.db)).toBe(true);
      const save = (key: string, lastUsed: number) =>
        withEngineStoreAdmission(() =>
          saveAuthProfileStore(
            {
              version: 1,
              profiles: { fixture: { type: "api_key", provider: "fixture", key } },
              usageStats: { fixture: { lastUsed } },
            },
            agentDir,
            { filterExternalAuthProfiles: false, syncExternalCli: false },
          ),
        );
      save("synthetic-first", 100);
      if (!agentDir) {
        expect(resolveSharedAuthStoreOwnership()).toEqual({ location: "state-db" });
      }
      let owner: AuthProfileReadOwner | undefined;
      const load = () =>
        withEngineStoreAdmission(() =>
          loadAuthProfileStoreForRuntime(agentDir, {
            readOnly: true,
            syncExternalCli: false,
            externalCli: { mode: "none" },
            config: { plugins: { enabled: false } },
            ...(agentDir ? { inheritedAuthDir: agentDir } : {}),
            onReadOwner(value) {
              owner = value;
            },
          }),
        );
      expect(load()).toMatchObject({
        profiles: { fixture: { key: "synthetic-first" } },
        usageStats: { fixture: { lastUsed: 100 } },
      });
      assert(owner);
      expect(owner.databasePath).toBe(database.path);
      const readStore = owner.readStore;
      const read = () => withEngineStoreAdmission(readStore);
      save("synthetic-second", 200);
      expect(read()).toMatchObject({
        profiles: { fixture: { key: "synthetic-second" } },
        usageStats: { fixture: { lastUsed: 200 } },
      });
      withEngineStoreAdmission(() => deletePersistedAuthProfileStoreRaw(agentDir));
      expect(read()).toBeNull();
      expect(load().profiles).toEqual({});

      save("synthetic-corrupt-fixture", 400);
      // Inject malformed persisted bytes inside the real writer's transaction.
      withEngineStoreAdmission(() =>
        runAuthProfileWriteTransaction(agentDir, ({ db }) => {
          db.prepare(
            agentDir
              ? "UPDATE auth_profile_store SET store_json = ? WHERE store_key = 'primary'"
              : "UPDATE config_machine_state SET value_json = ? WHERE state_key = 'authProfiles.store'",
          ).run("{");
        }),
      );
      expect(read).toThrow("is unreadable");
      expect(load).toThrow("is unreadable");
    });
  },
);

describe.skipIf(!mixedAgentConnection)("PostgreSQL Doctor auth health", () => {
  const fixture = useMixedAgentPair("postgres", "postgres");

  it("refuses an unsealed agent store without repairing its metadata during inspection", async () => {
    const writer = withEngineStoreAdmission(() =>
      openOpenClawAgentDatabase({ agentId: "unsealed" }),
    );
    const db = writer.db;
    assert(isPostgresSqlConnection(db));
    const metadata = () =>
      withEngineStoreAdmission(() => db.prepare("SELECT * FROM openclaw_schema_meta").all());
    withEngineStoreAdmission(() => {
      db.exec("UPDATE openclaw_schema_meta SET fingerprint = NULL, ddl_hash = NULL");
      publishSqliteDatabaseSchemaChange(db.anchor);
    });
    const before = metadata();
    await withMaintenance(async () => {
      const reader = await prepareAgentAuthProfileRowsRead({
        databasePath: writer.path,
        agentId: writer.agentId,
        env: process.env,
      });
      try {
        await expect(reader.read()).rejects.toThrow(/matching schema seal/);
      } finally {
        await reader.dispose();
      }
    });
    expect(metadata()).toEqual(before);
  });

  it("reports an expired agent token during schema maintenance without auth.order", async () => {
    const agentDir = path.join(fixture.root, "agents", "alpha", "agent");
    withEngineStoreAdmission(() =>
      saveAuthProfileStore(
        {
          version: 1,
          profiles: {
            "fixture:expired": {
              type: "token",
              provider: "fixture",
              token: "synthetic",
              expires: 1,
            },
          },
        },
        agentDir,
        { filterExternalAuthProfiles: false, syncExternalCli: false },
      ),
    );
    const findings = await withMaintenance(() =>
      collectAuthProfileHealthFindings({
        cfg: { agents: { entries: { alpha: {} } }, plugins: { enabled: false } },
      }),
    );
    expect(findings).toContainEqual(
      expect.objectContaining({
        target: "fixture:expired",
        message: expect.stringContaining("fixture:expired is expired"),
      }),
    );
  });
});

describe.skipIf(!mixedAgentConnection)("PostgreSQL billing route comparison", () => {
  useMixedAgentPair("postgres", "postgres");

  it("compares persisted model credentials outside synchronous database admission", async () => {
    withEngineStoreAdmission(() =>
      saveAuthProfileStore(
        {
          version: 1,
          profiles: {
            "anthropic:metered": { type: "api_key", provider: "anthropic", key: "synthetic-key" },
            "anthropic:subscription": {
              type: "token",
              provider: "anthropic",
              token: "synthetic-token",
            },
          },
        },
        undefined,
        { filterExternalAuthProfiles: false, syncExternalCli: false },
      ),
    );
    const model = (profile: string) => ({
      agents: { defaults: { model: `anthropic/claude-opus-4-6@anthropic:${profile}` } },
      plugins: { enabled: false },
    });

    expect(
      await collectModelBillingRouteMigrationWarnings({
        before: model("metered"),
        after: model("subscription"),
      }),
    ).toContain(
      "Billing route changed for agents.entries.main.model.primary (agent main): anthropic/claude-opus-4-6 via metered API-key profile anthropic:metered -> anthropic/claude-opus-4-6 via subscription/OAuth profile anthropic:subscription. Review its model and authentication settings.",
    );
  });
});
