import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as packageFilesystem from "../infra/package-update-filesystem.js";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import {
  clawHubSecurityResponse,
  clawHubVersionMetadata,
} from "../plugins/clawhub.test-fixtures.js";
import {
  clawHubPackageDetail,
  createClawHubArchiveFactory,
  DEMO_PLUGIN_ARCHIVE_ENTRIES,
} from "../plugins/clawhub.test-support.js";
import { readPersistedInstalledPluginIndexInstallRecordsAsync } from "../plugins/installed-plugin-index-records.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import { seedInstalledPluginIndex } from "../plugins/test-helpers/installed-plugin-index.js";
import { writeCohortPackage } from "../plugins/update-cohort.test-support.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { maintainPlugins } from "./plugins.js";

const createArchive = createClawHubArchiveFactory(afterEach);

function maintenanceStop() {
  const previous = new Set(process.listeners("SIGTERM"));
  return () => {
    for (const listener of process.listeners("SIGTERM")) {
      if (!previous.has(listener)) {
        listener("SIGTERM");
      }
    }
  };
}

it("releases boot maintenance while ClawHub metadata is stalled", async () => {
  const stop = maintenanceStop();
  const disconnected = Promise.withResolvers<boolean>();
  let requestPath: string | undefined;
  await withServer(
    (request, response) => {
      requestPath = request.url;
      response.once("close", () => disconnected.resolve(!response.writableEnded));
      response.setTimeout(3_000, () => response.end("}"));
      response.write("{");
      stop();
    },
    async (clawhubUrl) => {
      await withOpenClawTestState(
        { label: "boot-maintenance-clawhub", env: { CLAWHUB_TOKEN: "fixture-token" } },
        async (state) => {
          const installPath = state.statePath("extensions", "fixture");
          writeCohortPackage(installPath, "fixture");
          const config = { plugins: { entries: { fixture: { enabled: true } } } };
          const records = {
            fixture: {
              source: "clawhub" as const,
              spec: "clawhub:fixture",
              clawhubPackage: "fixture",
              clawhubUrl,
              installPath,
              version: "1.0.0",
            },
          };
          await state.writeConfig(config);
          await seedInstalledPluginIndex(records, { config, env: state.env });

          await expect(
            maintainPlugins({ channel: "stable", timeoutMs: 30_000, acceptCapabilities: false }),
          ).rejects.toThrow(/abort/i);
          expect(requestPath).toBe("/api/v1/packages/fixture");
          expect(await disconnected.promise).toBe(true);
          await withPluginLifecycleLease({ waitMs: 0 }, async () => {
            expect(await readPersistedInstalledPluginIndexInstallRecordsAsync()).toEqual(records);
          });
        },
      );
    },
  );
});

it("restores the installed ClawHub plugin when boot maintenance stops after backup", async () => {
  const archive = await createArchive(DEMO_PLUGIN_ARCHIVE_ENTRIES);
  const bytes = await fs.readFile(archive.archivePath);
  const version = "2026.3.22";
  const responses = new Map([
    ["/api/v1/packages/demo", JSON.stringify(clawHubPackageDetail({ latestVersion: version }))],
    [
      `/api/v1/packages/demo/versions/${version}/artifact`,
      JSON.stringify(clawHubVersionMetadata({ sha256hash: archive.integrity })),
    ],
    [
      `/api/v1/packages/demo/versions/${version}/security`,
      JSON.stringify(clawHubSecurityResponse()),
    ],
  ]);
  await withServer(
    (request, response) => {
      if (request.url === `/api/v1/packages/demo/download?version=${version}`) {
        response.end(bytes);
        return;
      }
      const body = responses.get(request.url ?? "");
      response.writeHead(body ? 200 : 404).end(body);
    },
    async (clawhubUrl) => {
      await withOpenClawTestState(
        { label: "boot-maintenance-backup", env: { CLAWHUB_TOKEN: "fixture-token" } },
        async (state) => {
          const installPath = state.statePath("extensions", "demo");
          const oldSource = "export default { name: 'previous plugin' };\n";
          writeCohortPackage(installPath, "demo", { packageName: "demo", source: oldSource });
          const config = { plugins: { entries: { demo: { enabled: true } } } };
          const records = {
            demo: {
              source: "clawhub" as const,
              spec: "clawhub:demo",
              clawhubPackage: "demo",
              clawhubUrl,
              installPath,
              version: "1.0.0",
            },
          };
          await state.writeConfig(config);
          await seedInstalledPluginIndex(records, { config, env: state.env });
          const stop = maintenanceStop();
          const move = packageFilesystem.movePackageRoot;
          let displaced = false;
          using _move = vi
            .spyOn(packageFilesystem, "movePackageRoot")
            .mockImplementation(async (from, to, options) => {
              await move(from, to, options);
              if (options.operation === "plugin backup") {
                await expect(fs.stat(from)).rejects.toHaveProperty("code", "ENOENT");
                expect(await fs.readFile(path.join(to, "index.js"), "utf8")).toBe(oldSource);
                displaced = true;
                stop();
              }
            });
          await expect(
            maintainPlugins({ channel: "stable", timeoutMs: 30_000, acceptCapabilities: true }),
          ).rejects.toThrow(/abort/i);
          expect(displaced).toBe(true);
          await withPluginLifecycleLease({ waitMs: 0 }, async () => {
            expect(await readPersistedInstalledPluginIndexInstallRecordsAsync()).toEqual(records);
            expect(await fs.readFile(path.join(installPath, "index.js"), "utf8")).toBe(oldSource);
          });
        },
      );
    },
  );
});
