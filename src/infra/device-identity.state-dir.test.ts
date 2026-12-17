import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { readStoredDeviceIdentityReadOnly } from "./device-identity-store.js";
import { loadOrCreateDeviceIdentity } from "./device-identity.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("device identity state dir defaults", () => {
  it.each(["writer-identity.sqlite", "state/openclaw.sqlite"])(
    "refuses unsupported identity path %s before creating state",
    async (relativePath) => {
      await withTempDir("openclaw-identity-path-", async (rootDir) => {
        const databasePath = path.join(rootDir, "fixtures", relativePath);
        expect(() => readStoredDeviceIdentityReadOnly({ path: databasePath })).toThrow(
          "client/credentials.sqlite",
        );
        expect(() => loadOrCreateDeviceIdentity({ path: databasePath })).toThrow(
          "client/credentials.sqlite",
        );
        expect(fs.readdirSync(rootDir)).toEqual([]);
      });
    },
  );

  it("keeps explicit canonical client roots independent", async () => {
    await withTempDir("openclaw-identity-roots-", async (rootDir) => {
      const firstPath = path.join(rootDir, "first", "client", "credentials.sqlite");
      const secondPath = path.join(rootDir, "second", "client", "credentials.sqlite");
      const first = loadOrCreateDeviceIdentity({ path: firstPath });
      const second = loadOrCreateDeviceIdentity({ path: secondPath });

      expect(first.deviceId).not.toBe(second.deviceId);
      expect(readStoredDeviceIdentityReadOnly({ path: firstPath })).toMatchObject(first);
      expect(readStoredDeviceIdentityReadOnly({ path: secondPath })).toMatchObject(second);
      expect(fs.readdirSync(rootDir).toSorted()).toEqual(["first", "second"]);
    });
  });

  it("writes the default identity to the local credential database", async () => {
    await withStateDirEnv("openclaw-identity-state-", async ({ stateDir }) => {
      const identity = loadOrCreateDeviceIdentity();
      const databasePath = path.join(stateDir, "client", "credentials.sqlite");

      expect(readStoredDeviceIdentityReadOnly()).toMatchObject(identity);
      expect(fs.existsSync(databasePath)).toBe(true);
      expect(fs.readdirSync(stateDir)).toEqual(["client"]);
    });
  });

  it("reuses the stored identity on subsequent loads", async () => {
    await withStateDirEnv("openclaw-identity-state-", async () => {
      const first = loadOrCreateDeviceIdentity();
      const second = loadOrCreateDeviceIdentity();

      expect(second).toEqual(first);
    });
  });

  it("uses the supplied client root without touching the default home", async () => {
    await withTempDir("openclaw-identity-env-state-", async (rootDir) => {
      const stateDir = path.join(rootDir, "selected-state");
      const fakeHome = path.join(rootDir, "home");
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(fakeHome, { recursive: true });
      const env = {
        ...process.env,
        HOME: fakeHome,
        OPENCLAW_HOME: fakeHome,
        OPENCLAW_STATE_DIR: stateDir,
      };

      const identity = loadOrCreateDeviceIdentity({ env });

      expect(readStoredDeviceIdentityReadOnly({ env })).toMatchObject(identity);
      expect(fs.readdirSync(stateDir)).toEqual(["client"]);
      expect(fs.existsSync(path.join(fakeHome, ".openclaw"))).toBe(false);
    });
  });

  it("keeps read-only lookup non-creating when the default database is absent", async () => {
    await withStateDirEnv("openclaw-identity-state-", async ({ stateDir }) => {
      const databasePath = path.join(stateDir, "client", "credentials.sqlite");

      expect(readStoredDeviceIdentityReadOnly()).toBeNull();
      expect(fs.existsSync(databasePath)).toBe(false);
    });
  });
});
