import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { readUpdatePhysicalDatabaseGenerations } from "../infra/update-physical-database-generations.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareDoctorDatabasePreflight } from "./doctor-database-preflight.js";

const oldVersion = OPENCLAW_AGENT_SCHEMA_VERSION - 1;

it.each([undefined, "portable", "server"] as const)(
  "captures retention only for explicitly selected server copies: %s",
  async (recoveryCaptures) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      await state.writeConfig({
        plugins: { enabled: false },
        database: {
          postgres: { recoveryCaptures, recoveryCaptureRetention: { maxEntries: 2 } },
        },
      });
      const preflight = await prepareDoctorDatabasePreflight();
      expect(preflight.recoveryCaptureRetention).toEqual(
        recoveryCaptures === "server" ? { maxEntries: 2 } : undefined,
      );
    });
  },
);

it.skipIf(process.platform === "win32")(
  "reports a real sync child's SIGTERM as interrupted and refuses Doctor repair",
  async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      await state.writeConfig({ plugins: { enabled: false } });
      const source = openOpenClawStateDatabase({ env: state.env }).path;
      await closeStateDatabaseForTest();
      const original = fs.readFileSync(source);
      const preload = state.path("interrupt-read.mjs");
      fs.writeFileSync(
        preload,
        `import fs from "node:fs";
const read = fs.readSync;
fs.readSync = (fd, ...args) => {
  const count = read(fd, ...args);
  if (process.argv.includes("sync") && fs.fstatSync(fd).ino === fs.statSync(${JSON.stringify(source)}).ino) {
    process.kill(process.pid, "SIGTERM");
  }
  return count;
};`,
      );
      vi.stubEnv(
        "NODE_OPTIONS",
        `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(preload).href}`,
      );
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const failure = await prepareDoctorDatabasePreflight({ scope: "state" }).catch(
        (cause: unknown) => cause,
      );
      expect(failure).toMatchObject({
        name: "DoctorUnreadableStateDatabaseError",
        cause: { cause: { signal: "SIGTERM" } },
      });
      expect(String(failure)).toContain("state database inspection was interrupted");
      expect(String(failure)).toContain("rerun the command");
      expect(String(failure)).not.toContain("restore this file");
      expect(fs.readFileSync(source)).toEqual(original);
    });
  },
);

it.skipIf(process.platform === "win32").each(["shared", "separate"] as const)(
  "names an unsafe update temp directory and its chmod fix instead of asking for a rerun (%s state root)",
  async (layout) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      await state.writeConfig({ plugins: { enabled: false } });
      const source = openOpenClawStateDatabase({ env: state.env }).path;
      await closeStateDatabaseForTest();
      const original = fs.readFileSync(source);
      const unsafe = layout === "shared" ? state.root : path.join(state.root, "shared-tmp");
      const updateTmp = path.join(unsafe, "update-tmp");
      fs.mkdirSync(updateTmp, { recursive: true, mode: 0o700 });
      fs.chmodSync(unsafe, 0o775);
      if (layout === "separate") {
        fs.rmSync(path.join(state.stateDir, "tmp"), { recursive: true, force: true });
        fs.writeFileSync(path.join(state.stateDir, "tmp"), "");
      }
      vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", "1");
      vi.stubEnv("TMPDIR", updateTmp);
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });

      const failure = await prepareDoctorDatabasePreflight({ scope: "state" }).catch(
        (cause: unknown) => cause,
      );

      expect(failure).toMatchObject({ name: "DoctorUnreadableStateDatabaseError" });
      expect(String(failure)).toContain("found no safe temp directory");
      expect(String(failure)).toContain(`chmod go-w '${fs.realpathSync(unsafe)}'`);
      expect(String(failure)).not.toContain("rerun the command; if it repeats");
      expect(String(failure)).not.toContain("OPENCLAW_STATE_DIR");
      expect(String(failure)).not.toContain("#first-run-workaround");
      expect(fs.readFileSync(source)).toEqual(original);
    });
  },
);

it.each([false, true])(
  "keeps an idle WAL agent store's update generation when preserving sources: %s",
  async (preserveSourceArtifacts) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      await state.writeConfig({ agents: { entries: { main: {} } }, plugins: { enabled: false } });
      const agentPath = openOpenClawAgentDatabase({ agentId: "main", env: state.env }).path;
      await closeOpenClawAgentDatabasesAsync();
      await closeStateDatabaseForTest();
      const family = state.path("exited-writer");
      fs.mkdirSync(family);
      {
        using writer = new DatabaseSync(agentPath);
        writer.exec(
          "PRAGMA journal_mode=WAL; CREATE TABLE fixture_tick(x); DROP TABLE fixture_tick;",
        );
        for (const suffix of ["", "-wal", "-shm"]) {
          fs.copyFileSync(`${agentPath}${suffix}`, path.join(family, suffix || "db"));
        }
      }
      for (const suffix of ["", "-wal", "-shm"]) {
        fs.copyFileSync(path.join(family, suffix || "db"), `${agentPath}${suffix}`);
      }
      const captured = await readUpdatePhysicalDatabaseGenerations([agentPath]);

      const result = await prepareDoctorDatabasePreflight(
        preserveSourceArtifacts ? { preserveSourceArtifacts } : {},
      );

      expect(result).toMatchObject({ incompatible: [], indeterminate: [] });
      expect(
        (await readUpdatePhysicalDatabaseGenerations([agentPath]))[agentPath] ===
          captured[agentPath],
      ).toBe(preserveSourceArtifacts);
    });
  },
);

it.each([true, false])(
  "preserves an unregistered custom WAL store before repair (known history: %s)",
  async (knownHistory) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const sharedStatePath = knownHistory
        ? openOpenClawStateDatabase({ env: state.env }).path
        : undefined;
      closeOpenClawStateDatabaseForTest();
      const storeDir = state.path("custom-store");
      fs.mkdirSync(storeDir);
      const pathname = path.join(storeDir, "sessions.sqlite");
      {
        using writer = new DatabaseSync(state.path("fixture-writer.sqlite"));
        writer.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA wal_autocheckpoint=0;
        CREATE TABLE schema_meta (
          meta_key TEXT PRIMARY KEY, role TEXT, schema_version INTEGER, agent_id TEXT,
          app_version TEXT, created_at INTEGER, updated_at INTEGER
        );
        INSERT INTO schema_meta VALUES ('primary', 'agent', ${oldVersion}, 'retired-owner', 'fixture', 1, 1);
        PRAGMA user_version=${oldVersion};
      `);
        fs.copyFileSync(state.path("fixture-writer.sqlite"), pathname);
        fs.copyFileSync(state.path("fixture-writer.sqlite-wal"), `${pathname}-wal`);
      }
      await state.writeConfig({
        agents: { entries: { main: {} } },
        session: { store: pathname },
      });
      const sourceFiles = [
        pathname,
        `${pathname}-wal`,
        state.configPath,
        ...(sharedStatePath ? [sharedStatePath] : []),
      ];
      const before = sourceFiles.map((file) => fs.readFileSync(file));
      const sharedStateDir = state.statePath("state");
      expect(fs.existsSync(sharedStateDir)).toBe(knownHistory);

      const result = await prepareDoctorDatabasePreflight();

      expect(result).toMatchObject({ incompatible: [], indeterminate: [] });
      expect(result.pendingMigrations ?? []).toMatchObject(
        knownHistory ? [{ kind: "agent", path: pathname, foundVersion: oldVersion }] : [],
      );
      if (!knownHistory) {
        expect(result.agentDatabaseMigrationDiscovery?.discovery).toMatchObject({
          deletionJournal: {
            status: "unavailable",
            reason: "shared state database missing",
          },
          targets: [],
          unverifiedTargets: [
            expect.objectContaining({
              agentId: "retired-owner",
              path: pathname,
              source: "configured",
            }),
          ],
        });
      }
      expect(result.agentRefusals ?? []).toEqual([]);
      expect(fs.readdirSync(storeDir).toSorted()).toEqual([
        "sessions.sqlite",
        "sessions.sqlite-wal",
      ]);
      expect(sourceFiles.map((file) => fs.readFileSync(file))).toEqual(before);
      expect(fs.existsSync(sharedStateDir)).toBe(knownHistory);
    });
  },
);
