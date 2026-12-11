import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import {
  prepareGatewayRunBootstrap,
  recheckGatewayRunBootstrap,
} from "../cli/gateway-cli/pre-bootstrap.js";
import { createConfigIO } from "../config/io.factory.js";
import { ExitError } from "../runtime.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  trackDoctorPreflightCache,
  useDoctorConfigPreflightHome,
} from "./doctor-config-preflight.test-support.js";
import { runStartupConfigPreflight } from "./startup-config-preflight.js";

const inPreflightHome = useDoctorConfigPreflightHome();

it("admits a plugin config repair after core-valid selection and still refuses authored drift", async () => {
  await inPreflightHome(async (home) => {
    const stateDir = path.join(home, ".openclaw");
    const configPath = path.join(stateDir, "openclaw.json");
    const bundledRoot = path.join(home, "bundled");
    await fs.mkdir(stateDir, { recursive: true });
    for (const id of ["memory-wiki", "memory-core", "memory-lancedb"]) {
      const pluginRoot = path.join(bundledRoot, id);
      await fs.mkdir(pluginRoot, { recursive: true });
      const manifest = JSON.parse(
        await fs.readFile(`extensions/${id}/openclaw.plugin.json`, "utf8"),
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
      const contract = `export * from ${JSON.stringify(pathToFileURL(path.resolve(`extensions/${id}/doctor-contract-api.ts`)).href)};\n`;
      await fs.writeFile(path.join(pluginRoot, "doctor-contract-api.js"), contract);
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
        const config = {
          gateway: { mode: "local" },
          plugins: {
            enabled: false,
            entries: {
              "memory-wiki": {
                config: { ingest: { autoCompile: false, maxConcurrentJobs: 4 } },
              },
              "memory-core": {
                enabled: false,
                config: {
                  dreaming: { enabled: true },
                  memoryPolicy: { excludeSessions: { chatTypes: ["group"] } },
                },
              },
              "memory-lancedb": {
                enabled: false,
                config: { dreaming: { enabled: false }, autoCapture: false, autoRecall: true },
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
        for (const id of ["memory-wiki", "memory-core", "memory-lancedb"]) {
          expect(pluginValidated.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                path: expect.stringContaining(`plugins.entries.${id}.config`),
              }),
            ]),
          );
        }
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
        expect(saved.plugins.entries["memory-core"]).toEqual({
          enabled: false,
          config: { memoryPolicy: { excludeSessions: { chatTypes: ["group"] } } },
        });
        expect(saved.plugins.entries["memory-lancedb"]).toEqual({
          enabled: false,
          config: { autoCapture: false, autoRecall: true },
        });
        expect(JSON.parse(await fs.readFile(`${configPath}.bak`, "utf8"))).toEqual(config);
        expect(await recheckGatewayRunBootstrap(params)).toBe(true);
        saved.gateway.mode = "remote";
        await fs.writeFile(configPath, JSON.stringify(saved));
        await expect(recheckGatewayRunBootstrap(params)).rejects.toMatchObject({ code: 1 });
      },
    );
  });
});
