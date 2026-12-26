import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { findLegacyConfigIssues } from "../../../config/legacy.js";
import { validateConfigObjectWithPlugins } from "../../../config/validation.js";
import { writeArtifacts } from "../../../plugins/public-surface.test-support.js";
import { applyLegacyDoctorMigrations } from "./legacy-config-compat.js";
import { LEGACY_CONFIG_MIGRATIONS } from "./legacy-config-migrations.js";

it("retires only bundled Dreaming settings once", () => {
  const dreaming = { enabled: true };
  const memoryPolicy = { excludeSessions: { channels: ["test"] } };
  const entries = {
    "memory-core": { enabled: true, config: { dreaming, memoryPolicy } },
    "memory-lancedb": { config: { dreaming, autoRecall: true } },
    custom: { config: { dreaming } },
  };
  const raw = { plugins: { entries } };
  const migrate = () => {
    const changes: string[] = [];
    for (const migration of LEGACY_CONFIG_MIGRATIONS) {
      migration.apply(raw, changes);
    }
    return changes;
  };
  expect(findLegacyConfigIssues(raw)).toHaveLength(2);
  expect(migrate()).toHaveLength(2);
  expect(entries).toEqual({
    "memory-core": { enabled: true, config: { memoryPolicy } },
    "memory-lancedb": { config: { autoRecall: true } },
    custom: { config: { dreaming: { enabled: true } } },
  });
  expect(findLegacyConfigIssues(raw)).toEqual([]);
  expect(migrate()).toEqual([]);
});

it("ignores retired settings without requesting an unsafe rewrite of split includes", () => {
  const memoryPolicy = { excludeSessions: { channels: ["telegram"] } };
  const config = { dreaming: { enabled: false }, memoryPolicy };
  const resolved = { plugins: { entries: { "memory-core": { config } } } };
  const source = { plugins: { $include: ["./plugins.json", "./extras.json"] } };
  const result = validateConfigObjectWithPlugins(resolved);
  expect(result.ok && result.config.plugins?.entries?.["memory-core"]?.config).toEqual({
    memoryPolicy,
  });
  expect(config.dreaming).toEqual({ enabled: false });
  expect(findLegacyConfigIssues(resolved, source)).toEqual([]);
  const wiki = validateConfigObjectWithPlugins({
    plugins: {
      entries: {
        "memory-wiki": {
          enabled: true,
          config: { bridge: { indexDreamReports: true, indexDailyNotes: false } },
        },
      },
    },
  });
  expect(wiki.ok && wiki.config.plugins?.entries?.["memory-wiki"]?.config).toEqual({
    bridge: { indexDailyNotes: false },
  });
  const invalid = { ...config, misspelledPolicy: true };
  expect(
    validateConfigObjectWithPlugins({
      plugins: { entries: { "memory-core": { config: invalid } } },
    }).ok,
  ).toBe(false);
});

it.each(["UTC", "America/Los_Angeles"])(
  "explains changed session import dates only when retiring a differing override (%s)",
  (timezone) => {
    const defaults = { userTimezone: "UTC" };
    const raw = {
      agents: { defaults },
      plugins: { entries: { "memory-core": { config: { dreaming: { timezone } } } } },
    };
    const changes: string[] = [];
    for (const migration of LEGACY_CONFIG_MIGRATIONS) {
      migration.apply(raw, changes);
      migration.apply(raw, changes);
    }
    expect(defaults.userTimezone).toBe("UTC");
    expect(changes).toHaveLength(1);
    if (timezone === "UTC") {
      expect(changes[0]).not.toContain("session-backfill");
    } else {
      expect(changes[0]).toContain("agents.defaults.userTimezone");
      expect(changes[0]).toContain("openclaw memory session-backfill");
      expect(changes[0]).toContain("adjacent days");
    }
  },
);

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("keeps a selected replacement's settings while retiring a disabled bundled sibling", () => {
  const root = tempDirs.make("doctor-memory-replacement-");
  writeArtifacts(root, {
    "openclaw.plugin.json": {
      id: "memory-core",
      configSchema: { type: "object", properties: { dreaming: { type: "object" } } },
    },
    "index.js": "module.exports = {};",
  });
  const replacement = { enabled: true, config: { dreaming: { custom: true } } };
  const raw = {
    plugins: {
      load: { paths: [root] },
      entries: {
        "memory-core": replacement,
        "memory-lancedb": { enabled: false, config: { dreaming: {}, autoRecall: true } },
      },
    },
  };
  expect(findLegacyConfigIssues(raw).map((issue) => issue.path)).toEqual([
    "plugins.entries.memory-lancedb.config.dreaming",
  ]);
  const result = applyLegacyDoctorMigrations(raw, {
    sourceConfigBeforeMigrations: raw,
    pluginContracts: false,
  });
  expect(result.next).toEqual({
    plugins: {
      load: raw.plugins.load,
      entries: {
        "memory-core": replacement,
        "memory-lancedb": { enabled: false, config: { autoRecall: true } },
      },
    },
  });
});
