import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { createConfigIO } from "./io.factory.js";
import { readConfigHealthStateFromStore } from "./io.health-state.js";
import { observeConfigSnapshotSync } from "./io.observe.js";
import { normalizeConfigIoDeps } from "./io.read-helpers.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    cleanup();
  }),
);
const large = {
  gateway: {
    mode: "local" as const,
    trustedProxies: Array.from({ length: 80 }, (_, index) => `192.0.2.${index}`),
  },
};
const largeRaw = `${JSON.stringify(large, null, 2)}\n`;
const smallRaw = '{ "gateway": { "mode": "local" } }\n';

function fixture(copies: { active?: string; lastGood?: string; bak?: string }) {
  const home = tempDirs.make("openclaw-config-comparison-copy-");
  const configPath = path.join(home, ".openclaw", "openclaw.json");
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, copies.active ?? smallRaw);
  if (copies.lastGood !== undefined) {
    fs.writeFileSync(`${configPath}.last-good`, copies.lastGood);
  }
  if (copies.bak !== undefined) {
    fs.writeFileSync(`${configPath}.bak`, copies.bak);
  }
  const warn = vi.fn();
  const deps = normalizeConfigIoDeps({
    env: {},
    homedir: () => home,
    logger: { warn, error: vi.fn() },
  });
  const anomalies = () =>
    warn.mock.calls.filter(([message]) => String(message).startsWith("Config observe anomaly"));
  return { configPath, deps, io: createConfigIO(deps), anomalies };
}

describe("config comparison copy without recorded history", () => {
  it.each(["async", "sync"] as const)(
    "keeps the only good copy after five ordinary %s reads",
    async (mode) => {
      const { configPath, deps, io, anomalies } = fixture({ lastGood: largeRaw });
      const reader = createConfigIO({ ...deps, observe: false });
      for (let read = 0; read < 5; read += 1) {
        if (mode === "async") {
          await io.readConfigFileSnapshot();
        } else {
          observeConfigSnapshotSync(deps, await reader.readConfigFileSnapshot());
        }
      }
      expect(anomalies()).toHaveLength(1);

      const snapshot = await reader.readConfigFileSnapshot();
      const notice = await io.readConfigShrinkNotice(snapshot);
      expect(notice).toContain(`Your config shrank from ${Buffer.byteLength(largeRaw)} to`);
      expect(notice).toContain(`${configPath}.last-good`);
      await io.promoteConfigSnapshotToLastKnownGood(snapshot);
      expect(fs.readFileSync(`${configPath}.last-good`, "utf8")).toBe(largeRaw);
      expect(fs.readFileSync(configPath, "utf8")).toBe(smallRaw);
    },
  );

  it.each([
    ["empty", ""],
    ["damaged", largeRaw.slice(0, -20)],
    ["null", "null\n"],
    ["a list", "[]\n"],
  ])("compares with .bak when .last-good is %s", async (_name, lastGood) => {
    const { configPath, io, anomalies } = fixture({ lastGood, bak: largeRaw });
    const notice = await io.readConfigShrinkNotice(await io.readConfigFileSnapshot());
    expect(anomalies()).toHaveLength(1);
    expect(notice).toContain(`${configPath}.bak`);
    expect(notice).not.toContain(".last-good");
  });

  it("accepts a smaller file once the user copies it over .last-good", async () => {
    const { configPath, io } = fixture({ lastGood: largeRaw });
    expect(await io.readConfigShrinkNotice(await io.readConfigFileSnapshot())).not.toBeNull();
    fs.copyFileSync(configPath, `${configPath}.last-good`);
    for (let start = 0; start < 2; start += 1) {
      const snapshot = await io.readConfigFileSnapshot();
      expect(await io.readConfigShrinkNotice(snapshot)).toBeNull();
      expect(await io.promoteConfigSnapshotToLastKnownGood(snapshot)).toBe(true);
    }
  });

  it("reports nothing on a first start without copies", async () => {
    const { configPath, deps, io, anomalies } = fixture({});
    const snapshot = await io.readConfigFileSnapshot();
    expect(await io.readConfigShrinkNotice(snapshot)).toBeNull();
    expect(anomalies()).toEqual([]);
    expect(readConfigHealthStateFromStore(deps).entries?.[configPath]?.lastKnownGood?.bytes).toBe(
      Buffer.byteLength(smallRaw),
    );
  });

  it.each([
    ["only .last-good", { active: largeRaw, lastGood: largeRaw }],
    ["only .bak", { active: largeRaw, bak: largeRaw }],
  ])("accepts many small writes of its own with %s", async (_name, copies) => {
    const { configPath, deps, io, anomalies } = fixture(copies);
    const writer = createConfigIO({ ...deps, observe: false });
    for (const count of [60, 45, 34, 26, 20, 15, 11, 8, 5, 2]) {
      await writer.writeConfigFile({
        gateway: { mode: "local", trustedProxies: large.gateway.trustedProxies.slice(0, count) },
      });
    }
    const raw = fs.readFileSync(configPath, "utf8");
    expect(raw.length).toBeLessThan(largeRaw.length / 2);
    for (let start = 0; start < 2; start += 1) {
      const snapshot = await io.readConfigFileSnapshot();
      expect(await io.readConfigShrinkNotice(snapshot)).toBeNull();
      expect(await io.promoteConfigSnapshotToLastKnownGood(snapshot)).toBe(true);
    }
    expect(anomalies()).toEqual([]);
    expect(fs.readFileSync(`${configPath}.last-good`, "utf8")).toBe(raw);
  });

  it("keeps the notice when a small write follows a hand-shrunk file", async () => {
    const { configPath, deps, io } = fixture({ lastGood: largeRaw });
    const writer = createConfigIO({ ...deps, observe: false });
    for (const port of [19001, 19002]) {
      await writer.writeConfigFile({ gateway: { mode: "local", port } });
      const snapshot = await io.readConfigFileSnapshot();
      expect(await io.readConfigShrinkNotice(snapshot)).toContain(`${configPath}.last-good`);
      await io.promoteConfigSnapshotToLastKnownGood(snapshot);
      expect(fs.readFileSync(`${configPath}.last-good`, "utf8")).toBe(largeRaw);
    }
  });

  it("never points to a backup that a write has replaced with the shrunk file", async () => {
    const { configPath, deps, io } = fixture({ bak: largeRaw });
    const writer = createConfigIO({ ...deps, observe: false });
    for (const port of [19001, 19002]) {
      await writer.writeConfigFile({ gateway: { mode: "local", port } });
      expect(await io.readConfigShrinkNotice(await writer.readConfigFileSnapshot())).toBeNull();
    }
    expect(fs.readFileSync(`${configPath}.bak.2`, "utf8")).toBe(largeRaw);
  });

  it("records nothing for a refused write", async () => {
    const { configPath, deps } = fixture({ active: largeRaw, lastGood: largeRaw });
    const writer = createConfigIO({ ...deps, observe: false });
    await expect(writer.writeConfigFile({ gateway: { mode: "local" } })).rejects.toThrow();
    expect(fs.readFileSync(configPath, "utf8")).toBe(largeRaw);
    expect(fs.readFileSync(`${configPath}.last-good`, "utf8")).toBe(largeRaw);
    expect(readConfigHealthStateFromStore(deps).entries?.[configPath]).toBeUndefined();
  });
});
