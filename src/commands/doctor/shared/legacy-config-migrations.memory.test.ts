import { expect, it } from "vitest";
import { findLegacyConfigIssues } from "../../../config/legacy.js";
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
