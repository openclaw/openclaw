import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LegacyConfigIssue, OpenClawConfig } from "../../../config/types.js";
import { createPluginDoctorConfigContractsFixture } from "../../../plugins/doctor-contract-registry.test-fixtures.js";

const validationMocks = vi.hoisted(() => ({
  validateConfigObjectWithPlugins: vi.fn(),
  findDoctorLegacyConfigIssues: vi.fn((): LegacyConfigIssue[] => []),
}));

vi.mock("../../../config/validation.js", () => ({
  validateConfigObjectWithPlugins: validationMocks.validateConfigObjectWithPlugins,
  validateConfigObjectRawWithPlugins: validationMocks.validateConfigObjectWithPlugins,
}));

vi.mock("./legacy-config-issues.js", () => ({
  findDoctorLegacyConfigIssues: validationMocks.findDoctorLegacyConfigIssues,
}));

const [{ maybeRepairInvalidPluginConfig }, { migrateLegacyConfig }] = await Promise.all([
  import("./invalid-plugin-config.js"),
  import("./legacy-config-migrate.js"),
]);

function invalidConfig(path: string, message: string) {
  validationMocks.validateConfigObjectWithPlugins.mockReturnValue({
    ok: false,
    warnings: [],
    issues: [{ path, message }],
  });
}

beforeEach(() => {
  validationMocks.validateConfigObjectWithPlugins.mockReset();
  validationMocks.findDoctorLegacyConfigIssues.mockReset();
});

describe("doctor invalid plugin config repair", () => {
  it.each(["pending", "other"])(
    "preserves only the plugin with a declared %s migration",
    async (migrationOwner) => {
      invalidConfig("plugins.entries.pending.config", "invalid config: retired root");
      validationMocks.findDoctorLegacyConfigIssues.mockReturnValue([
        { path: `plugins.entries.${migrationOwner}.config.root`, message: "Run doctor --fix" },
      ]);
      const cfg: OpenClawConfig = {
        plugins: { entries: { pending: { enabled: true, config: { root: "/legacy/documents" } } } },
      };
      const result = await maybeRepairInvalidPluginConfig(cfg);
      expect(result.config.plugins?.entries?.pending).toEqual(
        migrationOwner === "pending" ? cfg.plugins?.entries?.pending : { enabled: false },
      );
      expect(result.changes).toHaveLength(migrationOwner === "pending" ? 0 : 1);
    },
  );

  it.each([false, true])(
    "ignores advisory findings when checking for a pending repair (%s)",
    async (pending) => {
      invalidConfig("plugins.entries.example.config.mode", "invalid config: unknown mode");
      const path = "plugins.entries.example.config";
      validationMocks.findDoctorLegacyConfigIssues.mockReturnValue([
        { path, message: "Review the selected settings", reviewOnly: true },
        ...(pending ? [{ path: `${path}.root`, message: "Run doctor --fix" }] : []),
      ]);
      const entry = { enabled: true, config: { mode: "invalid", root: "/legacy/documents" } };
      const cfg = { plugins: { entries: { example: structuredClone(entry) } } };
      const { config, changes } = await maybeRepairInvalidPluginConfig(cfg);
      expect(config.plugins?.entries?.example).toEqual(pending ? entry : { enabled: false });
      expect(changes).toHaveLength(pending ? 0 : 1);
      expect(cfg.plugins.entries.example).toEqual(entry);
    },
  );

  it("ignores non-plugin validation issues", async () => {
    invalidConfig("gateway.mode", "Expected 'local' or 'remote'");
    const cfg = { gateway: { mode: "invalid" } } as unknown as OpenClawConfig;

    expect(await maybeRepairInvalidPluginConfig(cfg)).toEqual({ config: cfg, changes: [] });
  });
  it("keeps safe migrations when unrelated plugin validation issues remain (#76798)", () => {
    invalidConfig(
      "plugins.entries.brave.config.webSearch.mode",
      "invalid config: must be equal to one of the allowed values",
    );
    const model = { primary: "openai/gpt-5.5" };
    const raw = {
      agents: { defaults: { model: structuredClone(model) } },
      session: { typingMode: "thinking" },
    };
    const result = migrateLegacyConfig(raw, {
      sourceConfigBeforeMigrations: raw,
      pluginCompatibility: createPluginDoctorConfigContractsFixture(),
    });

    expect(result).toEqual({
      config: {
        agents: { defaults: { model, typingMode: "thinking" } },
        session: {},
      },
      changes: [
        "Moved session.typingMode → agents.defaults.typingMode.",
        "Migration applied; other validation issues remain — run doctor to review.",
      ],
      partiallyValid: true,
    });
  });
});
