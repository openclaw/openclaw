import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import {
  prepareGatewayRunBootstrap,
  recheckGatewayRunBootstrap,
} from "../cli/gateway-cli/pre-bootstrap.js";
import { createConfigIO } from "../config/io.factory.js";
import { ExitError } from "../runtime.js";
import { writeConfigMachineStateAsync } from "../state/config-machine-state-async.js";
import { readConfigMachineState } from "../state/config-machine-state.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  trackDoctorPreflightCache,
  useDoctorConfigPreflightHome,
} from "./doctor-config-preflight.test-support.js";
import * as automaticRepair from "./doctor/shared/automatic-config-repair.js";
import { runStartupConfigPreflight } from "./startup-config-preflight.js";

const inPreflightHome = useDoctorConfigPreflightHome();

it("admits a plugin config repair after core-valid selection and still refuses authored drift", async () => {
  await inPreflightHome(async (home) => {
    const stateDir = path.join(home, ".openclaw");
    const configPath = path.join(stateDir, "openclaw.json");
    const bundledRoot = path.join(home, "bundled");
    const pluginRoot = path.join(bundledRoot, "memory-wiki");
    await fs.mkdir(pluginRoot, { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
    const manifest = JSON.parse(
      await fs.readFile("extensions/memory-wiki/openclaw.plugin.json", "utf8"),
    );
    await fs.writeFile(
      path.join(pluginRoot, "package.json"),
      JSON.stringify({ type: "module", openclaw: { extensions: ["./index.js"] } }),
    );
    await fs.writeFile(path.join(pluginRoot, "index.js"), "export default {};\n");
    await fs.writeFile(
      path.join(pluginRoot, "openclaw.plugin.json"),
      JSON.stringify({
        id: manifest.id,
        configSchema: manifest.configSchema,
        doctorContract: { configRepair: true },
      }),
    );
    const contract = `export * from ${JSON.stringify(pathToFileURL(path.resolve("extensions/memory-wiki/doctor-contract-api.ts")).href)};\n`;
    await fs.writeFile(path.join(pluginRoot, "doctor-contract-api.js"), contract);
    await withEnvAsync(
      {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_HOME: undefined,
        OPENCLAW_BUNDLED_PLUGINS_DIR: bundledRoot,
        OPENCLAW_PLUGIN_CATALOG_PATHS: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
      },
      async () => {
        const config = {
          gateway: { mode: "local" },
          plugins: {
            enabled: false,
            entries: {
              "memory-wiki": {
                config: { ingest: { autoCompile: false, maxConcurrentJobs: 4 } },
              },
            },
          },
        };
        await fs.writeFile(configPath, JSON.stringify(config));
        openOpenClawStateDatabase();
        await closeOpenClawStateDatabaseAsync();
        const selected = await createConfigIO({
          observe: false,
          pluginValidation: "core-only",
        }).readConfigFileSnapshot();
        expect(selected.valid).toBe(true);
        const pluginValidated = await createConfigIO({
          observe: false,
        }).readConfigFileSnapshot();
        expect(pluginValidated.valid).toBe(false);
        expect(pluginValidated.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: expect.stringContaining("plugins.entries.memory-wiki.config"),
            }),
          ]),
        );
        const runtime = {
          log() {},
          error() {},
          exit(code: number): never {
            throw new ExitError(code);
          },
        };
        const params = { opts: {}, runtime };
        expect(await prepareGatewayRunBootstrap(params)).toBe(true);

        const ready = trackDoctorPreflightCache(
          await runStartupConfigPreflight({
            gateway: true,
            observe: false,
            beforeStatePreparation: (snapshot) =>
              recheckGatewayRunBootstrap({ ...params, snapshot }),
          }),
        );

        expect(ready.snapshot.valid).toBe(true);
        const saved = JSON.parse(await fs.readFile(configPath, "utf8"));
        expect(saved.plugins.entries["memory-wiki"].config.ingest).toEqual({ autoCompile: false });
        expect(await recheckGatewayRunBootstrap(params)).toBe(true);
        saved.gateway.mode = "remote";
        await fs.writeFile(configPath, JSON.stringify(saved));
        await expect(recheckGatewayRunBootstrap(params)).rejects.toMatchObject({ code: 1 });
      },
    );
  });
});

async function withConvergedNotesPlugin(
  run: (fixture: {
    configPath: string;
    render: (config: Record<string, unknown>, mode?: string) => string;
    start: (afterAdmission?: () => Promise<void>) => Promise<boolean>;
  }) => Promise<void>,
) {
  await inPreflightHome(async (home) => {
    const stateDir = path.join(home, ".openclaw");
    const configPath = path.join(stateDir, "openclaw.json");
    const bundledRoot = path.join(home, "bundled");
    const pluginRoot = path.join(bundledRoot, "example-notes");
    await fs.mkdir(pluginRoot, { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
    const files = {
      "package.json": JSON.stringify({ type: "module", openclaw: { extensions: ["./index.js"] } }),
      "index.js": "export default {};\n",
      "openclaw.plugin.json": JSON.stringify({
        id: "example-notes",
        configSchema: {
          type: "object",
          additionalProperties: false,
          properties: { title: { type: "string" } },
        },
        doctorContract: { configRepair: true },
      }),
      "doctor-contract-api.js": `export function normalizeCompatibilityConfig({ cfg }) {
  const next = structuredClone(cfg);
  const config = next.plugins?.entries?.["example-notes"]?.config;
  if (!config || !("retired" in config)) return { config: cfg, changes: [] };
  delete config.retired;
  return { config: next, changes: ["Removed example-notes retired."] };
}
`,
    };
    for (const [name, content] of Object.entries(files)) {
      await fs.writeFile(path.join(pluginRoot, name), content);
    }
    await withEnvAsync(
      {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_HOME: undefined,
        OPENCLAW_BUNDLED_PLUGINS_DIR: bundledRoot,
        OPENCLAW_PLUGIN_CATALOG_PATHS: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
      },
      async () => {
        const render = (config: Record<string, unknown>, mode = "local") =>
          JSON.stringify({
            gateway: { mode },
            plugins: { enabled: false, entries: { "example-notes": { enabled: false, config } } },
          });
        const params = {
          opts: {},
          runtime: {
            log() {},
            error() {},
            exit(code: number): never {
              throw new ExitError(code);
            },
          },
        };
        const start = async (afterAdmission?: () => Promise<void>) => {
          expect(await prepareGatewayRunBootstrap(params)).toBe(true);
          trackDoctorPreflightCache(
            await runStartupConfigPreflight({
              gateway: true,
              observe: false,
              beforeStatePreparation: async (snapshot) => {
                const admitted = await recheckGatewayRunBootstrap({ ...params, snapshot });
                await afterAdmission?.();
                return admitted;
              },
            }),
          );
          return await recheckGatewayRunBootstrap(params);
        };
        await fs.writeFile(configPath, render({ title: "first" }));
        openOpenClawStateDatabase();
        await closeOpenClawStateDatabaseAsync();
        expect(await start()).toBe(true);
        expect(readConfigMachineState("state.upgrade.convergedBuild")).toBeDefined();
        await run({ configPath, render, start });
      },
    );
  });
}

it("saves an accepted plugin config repair once this build has already started", async () => {
  await withConvergedNotesPlugin(async ({ configPath, render, start }) => {
    const valid = await fs.readFile(configPath, "utf8");
    expect(await start()).toBe(true);
    expect(await fs.readFile(configPath, "utf8")).toBe(valid);

    await fs.writeFile(configPath, render({ title: "second", retired: true }));
    await expect(start()).resolves.toBe(true);
    const saved = await fs.readFile(configPath, "utf8");
    expect(JSON.parse(saved).plugins.entries["example-notes"]).toEqual({
      enabled: false,
      config: { title: "second" },
    });

    const { mtimeMs } = await fs.stat(configPath);
    expect(await start()).toBe(true);
    expect(await fs.readFile(configPath, "utf8")).toBe(saved);
    expect((await fs.stat(configPath)).mtimeMs).toBe(mtimeMs);
  });
});

it("keeps a config edit made between reading and saving the repair", async () => {
  await withConvergedNotesPlugin(async ({ configPath, render, start }) => {
    const edited = render({ title: "edited by the user" });
    await fs.writeFile(configPath, render({ title: "second", retired: true }));
    const commit = automaticRepair.commitAutomaticConfigRepair;
    const save = vi
      .spyOn(automaticRepair, "commitAutomaticConfigRepair")
      .mockImplementationOnce(async (...args) => {
        await fs.writeFile(configPath, edited);
        await commit(...args);
      });
    await expect(start()).rejects.toMatchObject({ code: 1 });
    expect(save).toHaveBeenCalledOnce();
    save.mockRestore();
    expect(await fs.readFile(configPath, "utf8")).toBe(edited);

    await expect(start()).resolves.toBe(true);
    expect(await fs.readFile(configPath, "utf8")).toBe(edited);
  });
});

it.each(["same", "new"])("leaves a replaced config alone on the %s build", async (build) => {
  await withConvergedNotesPlugin(async ({ configPath, render, start }) => {
    const replacement = render({ title: "third", retired: true }, "remote");
    await fs.writeFile(configPath, render({ title: "second", retired: true }));
    if (build === "new") {
      await writeConfigMachineStateAsync("state.upgrade.convergedBuild", "earlier-build");
      await closeOpenClawStateDatabaseAsync();
    }
    await expect(start(() => fs.writeFile(configPath, replacement))).rejects.toThrow(
      "config changed during startup",
    );
    expect(await fs.readFile(configPath, "utf8")).toBe(replacement);
  });
});
