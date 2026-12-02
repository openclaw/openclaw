import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as repairPlans from "../commands/doctor/shared/missing-configured-plugin-install.records.js";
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
import { readPersistedInstalledPluginIndexInstallRecordsAsync as readRecords } from "../plugins/installed-plugin-index-records.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import * as registryRefresh from "../plugins/registry-refresh.js";
import { seedInstalledPluginIndex } from "../plugins/test-helpers/installed-plugin-index.js";
import * as releaseCohort from "../plugins/update-cohort.js";
import { writeCohortPackage } from "../plugins/update-cohort.test-support.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { maintainPlugins } from "./plugins.js";

const createArchive = createClawHubArchiveFactory(afterEach);
const version = "2026.3.22";
const fixtureEnv = { CLAWHUB_TOKEN: "fixture-token" };
const readSource = (directory: string) => fs.readFile(path.join(directory, "index.js"), "utf8");

async function seedDemo(state: OpenClawTestState, clawhubUrl: string) {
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
  return { installPath, oldSource, records };
}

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
        { label: "boot-maintenance-clawhub", env: fixtureEnv },
        async (state) => {
          const { records } = await seedDemo(state, clawhubUrl);
          await expect(
            maintainPlugins({ channel: "stable", timeoutMs: 30_000, acceptCapabilities: false }),
          ).rejects.toThrow(/abort/i);
          expect(requestPath).toBe("/api/v1/packages/demo");
          expect(await disconnected.promise).toBe(true);
          await withPluginLifecycleLease({ waitMs: 0 }, async () => {
            expect(await readRecords()).toEqual(records);
          });
        },
      );
    },
  );
});

const runBoot = (acceptCapabilities: boolean) =>
  maintainPlugins({
    maintenanceParent: "gateway",
    channel: "stable",
    timeoutMs: 30_000,
    acceptCapabilities,
  });

async function withBootReplacement(
  run: (fixture: Awaited<ReturnType<typeof seedDemo>>) => Promise<void>,
) {
  const archive = await createArchive(DEMO_PLUGIN_ARCHIVE_ENTRIES);
  const bytes = await fs.readFile(archive.archivePath);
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
        { label: "boot-maintenance-clawhub-replace", env: fixtureEnv },
        async (state) => run(await seedDemo(state, clawhubUrl)),
      );
    },
  );
}

it("restores the installed ClawHub plugin when boot maintenance stops after backup", async () => {
  await withBootReplacement(async ({ installPath, oldSource, records }) => {
    const stop = maintenanceStop();
    const move = packageFilesystem.movePackageRoot;
    let displaced = false;
    using backupMove = vi.spyOn(packageFilesystem, "movePackageRoot");
    backupMove.mockImplementation(async (from, to, options) => {
      await move(from, to, options);
      if (options.operation === "plugin backup") {
        await expect(fs.stat(from)).rejects.toHaveProperty("code", "ENOENT");
        expect(await readSource(to)).toBe(oldSource);
        displaced = true;
        stop();
      }
    });
    await expect(runBoot(true)).rejects.toThrow(/abort/i);
    expect(displaced).toBe(true);
    await withPluginLifecycleLease({ waitMs: 0 }, async () => {
      expect(await readRecords()).toEqual(records);
      expect(await readSource(installPath)).toBe(oldSource);
    });
  });
});

it("restores the replaced ClawHub plugin when boot maintenance stops before record publication", async () => {
  await withBootReplacement(async ({ installPath, oldSource, records }) => {
    const stop = maintenanceStop();
    const converge = releaseCohort.convergePluginReleaseCohort;
    using boundary = vi.spyOn(releaseCohort, "convergePluginReleaseCohort");
    boundary.mockImplementation(async (params) => {
      const result = await converge(params);
      expect(result.config.plugins?.installs?.demo?.version).toBe(version);
      expect(await readSource(installPath)).toBe(DEMO_PLUGIN_ARCHIVE_ENTRIES["index.js"]);
      expect(await readRecords()).toEqual(records);
      stop();
      return result;
    });
    await expect(runBoot(true)).rejects.toThrow(/abort/i);
    await withPluginLifecycleLease({ waitMs: 0 }, async () => {
      expect(await readRecords()).toEqual(records);
      expect(await readSource(installPath)).toBe(oldSource);
    });
  });
});

it("keeps the published ClawHub plugin when boot maintenance stops during registry refresh", async () => {
  await withBootReplacement(async ({ installPath }) => {
    const stop = maintenanceStop();
    const publishedRecord = { installPath, version };
    const refresh = registryRefresh.refreshPluginRegistryAfterConfigMutation;
    using boundary = vi.spyOn(registryRefresh, "refreshPluginRegistryAfterConfigMutation");
    boundary.mockImplementation(async (params) => {
      expect((await readRecords())?.demo).toMatchObject(publishedRecord);
      stop();
      return refresh(params);
    });
    await expect(runBoot(true)).rejects.toThrow(/abort/i);
    await withPluginLifecycleLease({ waitMs: 0 }, async () => {
      expect((await readRecords())?.demo).toMatchObject(publishedRecord);
      expect(await readSource(installPath)).toBe(DEMO_PLUGIN_ARCHIVE_ENTRIES["index.js"]);
    });
  });
});

it("keeps the persisted record when boot maintenance stops during Doctor's stale path repair", async () => {
  await withOpenClawTestState({ label: "boot-maintenance-doctor-record" }, async (state) => {
    const loadPath = state.path("operator-plugin");
    writeCohortPackage(loadPath, "fixture");
    const config = {
      plugins: { load: { paths: [loadPath] }, entries: { fixture: { enabled: true } } },
    };
    const records = {
      fixture: { source: "path" as const, installPath: state.path("old-install") },
    };
    await state.writeConfig(config);
    await seedInstalledPluginIndex(records, { config, env: state.env });
    const stop = maintenanceStop();
    const plan = repairPlans.planBundledInstallRecordRepair;
    using boundary = vi.spyOn(repairPlans, "planBundledInstallRecordRepair");
    boundary.mockImplementation((params) => {
      const result = plan(params);
      expect(result.nextRecords).toEqual({});
      stop();
      return result;
    });
    await expect(runBoot(false)).rejects.toThrow(/abort/i);
    await withPluginLifecycleLease({ waitMs: 0 }, async () => {
      expect(await readRecords()).toEqual(records);
    });
  });
});
