import fs from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import * as transcripts from "../commands/doctor-session-transcripts.js";
import { loadDeviceAuthToken } from "../infra/device-auth-store.js";
import {
  generateStoredDeviceIdentity,
  readStoredDeviceIdentity,
} from "../infra/device-identity-store.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import * as migrations from "../infra/state-migrations.doctor.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { closeOpenClawAgentDatabasesAsync } from "./openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseAsync } from "./openclaw-state-db-cache.js";
import { upgradeStateDirectory } from "./state-upgrade.js";

afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  vi.restoreAllMocks();
});

it.each([
  ["identity", false],
  ["auth", false],
  ["both", false],
  ["identity", true],
] as const)(
  "imports pending %s once and skips repeated migration (active legacy directory: %s)",
  async (kind, standalone) => {
    await withOpenClawTestState(
      {
        label: "boot-legacy-credentials",
        layout: standalone ? "home" : "state-only",
        prepareProfileCatalog: false,
        env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
      },
      async (state) => {
        await state.writeConfig({ gateway: { mode: "local" }, plugins: { enabled: false } });
        const identity = generateStoredDeviceIdentity();
        const sources: string[] = [];
        if (kind !== "auth") {
          sources.push(await state.writeJson("identity/device.json", { version: 1, ...identity }));
        }
        if (kind !== "identity") {
          sources.push(
            await state.writeJson("identity/device-auth.json", {
              version: 1,
              deviceId: identity.deviceId,
              tokens: {
                operator: { token: "fixture-token", scopes: [], updatedAtMs: 1 },
              },
            }),
          );
        }
        const before = await Promise.all(sources.map((source) => fs.readFile(source)));
        const apply = vi.spyOn(migrations, "autoMigrateLegacyState");
        const repair = vi.spyOn(transcripts, "noteSessionTranscriptHealth");
        const warn = vi.fn();
        const lock = await acquireGatewayLock({
          env: state.env,
          role: "sqlite-maintenance",
          allowInTests: true,
        });
        try {
          const start = () =>
            lock!.run(() => upgradeStateDirectory({ env: state.env, log: { info() {}, warn } }));
          expect(await start()).toEqual({ status: "upgraded" });
          expect(apply).toHaveBeenCalledTimes(1);
          for (let attempt = 0; attempt < 3; attempt++) {
            expect((await start()).status).toBe("current");
          }
          expect(apply).toHaveBeenCalledTimes(1);
          expect(repair).toHaveBeenCalledTimes(1);
          expect(await Promise.all(sources.map((source) => fs.readFile(source)))).toEqual(before);
          if (kind !== "auth") {
            expect(readStoredDeviceIdentity({ env: state.env })?.deviceId).toBe(identity.deviceId);
          }
          if (kind !== "identity") {
            expect(
              (
                await loadDeviceAuthToken({
                  env: state.env,
                  deviceId: identity.deviceId,
                  role: "operator",
                })
              )?.token,
            ).toBe("fixture-token");
          }
          if (kind === "identity") {
            const orphan = await state.writeText("agent/openclaw-agent.sqlite-wal", "retained WAL");
            expect(await start()).toMatchObject({ status: standalone ? "refused" : "upgraded" });
            expect(apply).toHaveBeenCalledTimes(2);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining("main database is missing"));
            expect(await fs.readFile(orphan, "utf8")).toBe("retained WAL");
          }
        } finally {
          await lock?.release();
        }
      },
    );
  },
);

it("does not enter legacy apply for unrelated plugin discovery warnings", async () => {
  await withOpenClawTestState(
    {
      label: "boot-unrelated-warning",
      prepareProfileCatalog: false,
      env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
    },
    async (state) => {
      await state.writeConfig({ plugins: { enabled: false }, session: { idleMinutes: 45 } });
      const detect = migrations.detectLegacyStateMigrations;
      vi.spyOn(migrations, "detectLegacyStateMigrations").mockImplementation(async (...args) => {
        const result = await detect(...args);
        return {
          ...result,
          warnings: [...result.warnings, "Unrelated plugin discovery unavailable."],
        };
      });
      const apply = vi.spyOn(migrations, "autoMigrateLegacyState");
      const lock = await acquireGatewayLock({
        env: state.env,
        role: "sqlite-maintenance",
        allowInTests: true,
      });
      try {
        expect(
          await lock!.run(() =>
            upgradeStateDirectory({ env: state.env, log: { info() {}, warn() {} } }),
          ),
        ).toEqual({ status: "upgraded" });
        expect(apply).not.toHaveBeenCalled();
        expect(JSON.parse(await fs.readFile(state.configPath, "utf8"))).toHaveProperty(
          "session.reset.idleMinutes",
          45,
        );
      } finally {
        await lock?.release();
      }
    },
  );
});
