import { describe, expect, it } from "vitest";
import { LEGACY_CONFIG_MIGRATIONS } from "./legacy-config-migrations.js";

describe("retired tuning notices", () => {
  it.each([
    {
      diagnostics: { enabled: true, memoryPressureSnapshot: false },
      expectedChanges: [
        "OpenClaw now uses its built-in limits and defaults instead of these runtime overrides: diagnostics.memoryPressureSnapshot.",
      ],
    },
    { diagnostics: { enabled: true }, expectedChanges: [] },
  ])("names only removed keys: $diagnostics", ({ diagnostics, expectedChanges }) => {
    const raw = { diagnostics: { ...diagnostics } };
    const changes: string[] = [];
    for (const migration of LEGACY_CONFIG_MIGRATIONS) {
      migration.apply(raw, changes);
    }
    expect(raw).toEqual({ diagnostics: { enabled: true } });
    expect(changes).toEqual(expectedChanges);
  });

  it("keeps removed wildcard paths on one notice line", () => {
    const raw = {
      channels: { "local\nlegacy": { streaming: { progress: { render: {} } } } },
    };
    const changes: string[] = [];
    for (const migration of LEGACY_CONFIG_MIGRATIONS) {
      migration.apply(raw, changes);
    }
    expect(changes).toEqual([
      "OpenClaw now uses its built-in limits and defaults instead of these runtime overrides: channels.*.streaming.progress.render.",
    ]);
  });
});
