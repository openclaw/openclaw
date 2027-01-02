import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { summarizeMigrationItems } from "../plugin-sdk/migration.js";
import type { MigrationApplyResult, MigrationPlan } from "../plugins/types.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createThrowingTestRuntime } from "./test-runtime-config-helpers.js";

const provider = vi.hoisted(() => ({
  id: "hermes",
  label: "Hermes",
  plan: vi.fn(),
  apply: vi.fn(),
}));

function withSummary<T extends Pick<MigrationPlan, "items">>(plan: T) {
  return { ...plan, summary: summarizeMigrationItems(plan.items) };
}

vi.mock("../plugins/migration-provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/migration-provider-runtime.js")>()),
  withPluginMigrationProviders: async (
    _params: unknown,
    run: Parameters<
      typeof import("../plugins/migration-provider-runtime.js").withPluginMigrationProviders
    >[1],
  ) => await run([provider], [{ pluginId: "fixture-migration", origin: "global", provider }]),
}));

import { runNonInteractiveSetup } from "./onboard-non-interactive.js";

afterEach(() => [provider.plan, provider.apply].forEach((mock) => mock.mockReset()));

it("stages, promotes, and acknowledges an explicit import", async () => {
  await withOpenClawTestState({ prefix: "openclaw-noninteractive-migration-" }, async (state) => {
    const { stateDir, configPath } = state;
    const source = path.join(stateDir, "hermes-home");
    const workspace = path.join(stateDir, "workspace");
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, "AGENTS.md"), "Imported agents.\n", "utf8");

    provider.plan.mockImplementation(async (): Promise<MigrationPlan> => {
      const target = path.join(workspace, "AGENTS.md");
      const items: MigrationPlan["items"] = [
        {
          id: "workspace:AGENTS.md",
          kind: "workspace",
          action: "copy",
          status: "planned",
          source: path.join(source, "AGENTS.md"),
          target,
        },
      ];
      return withSummary({ providerId: "hermes", source, target: workspace, items });
    });
    provider.apply.mockImplementation(async (ctx, plan): Promise<MigrationApplyResult> => {
      const item = plan?.items[0];
      if (!plan || !item?.source || !item.target) {
        throw new Error("missing migration plan item");
      }
      await fs.mkdir(path.dirname(item.target), { recursive: true });
      await fs.copyFile(item.source, item.target);
      const items = [{ ...item, status: "migrated" as const }];
      return withSummary({ ...plan, items, reportDir: ctx.reportDir });
    });

    await runNonInteractiveSetup(
      {
        nonInteractive: true,
        workspace,
        importFrom: "hermes",
        importSource: source,
      },
      createThrowingTestRuntime(),
    );

    expect(provider.plan).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ source, includeSecrets: false, overwrite: false }),
    );
    expect(await fs.readFile(path.join(workspace, "AGENTS.md"), "utf8")).toBe("Imported agents.\n");
    expect(JSON.parse(await fs.readFile(configPath, "utf8")).agents.defaults.workspace).toBe(
      workspace,
    );
    const [reportDir] = await fs.readdir(path.join(stateDir, "migration", "hermes"));
    await expect(
      fs.access(
        path.join(stateDir, "migration", "hermes", reportDir!, "onboarding-promotion.json"),
      ),
    ).rejects.toThrow();
  });
});

it("refuses a newly unreadable target after migration planning", async () => {
  await withOpenClawTestState(
    { prefix: "openclaw-noninteractive-read-failure-" },
    async (state) => {
      const { stateDir, configPath } = state;
      const source = path.join(stateDir, "hermes-home");
      const workspace = path.join(stateDir, "workspace");
      await fs.mkdir(source, { recursive: true });
      await fs.writeFile(path.join(source, "AGENTS.md"), "Imported agents.\n");
      const unreadable = '{"$include":"missing.json"}';
      provider.plan.mockImplementation(async (): Promise<MigrationPlan> => {
        await fs.writeFile(configPath, unreadable);
        return withSummary({
          providerId: "hermes",
          source,
          target: workspace,
          items: [
            {
              id: "workspace:AGENTS.md",
              kind: "workspace",
              action: "copy",
              status: "planned",
              source: path.join(source, "AGENTS.md"),
              target: path.join(workspace, "AGENTS.md"),
            },
          ],
        });
      });
      const result = runNonInteractiveSetup(
        { nonInteractive: true, workspace, importFrom: "hermes", importSource: source },
        createThrowingTestRuntime(),
      );
      await expect(result).rejects.toThrow("Failed to read include file: missing.json");
      await expect(result).rejects.not.toThrow("doctor --fix");
      expect(provider.apply).not.toHaveBeenCalled();
      expect(provider.plan).toHaveBeenCalledOnce();
      expect(await fs.readFile(configPath, "utf8")).toBe(unreadable);
      await expect(fs.access(path.join(workspace, "AGENTS.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );
});
