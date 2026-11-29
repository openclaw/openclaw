import { expect, it } from "vitest";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import { readPersistedInstalledPluginIndexInstallRecordsAsync } from "../plugins/installed-plugin-index-records.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import { seedInstalledPluginIndex } from "../plugins/test-helpers/installed-plugin-index.js";
import { writeCohortPackage } from "../plugins/update-cohort.test-support.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { maintainPlugins } from "./plugins.js";

it("releases boot maintenance while ClawHub metadata is stalled", async () => {
  const previous = new Set(process.listeners("SIGTERM"));
  const disconnected = Promise.withResolvers<boolean>();
  let requestPath: string | undefined;
  await withServer(
    (request, response) => {
      requestPath = request.url;
      response.once("close", () => disconnected.resolve(!response.writableEnded));
      response.setTimeout(3_000, () => response.end("}"));
      response.write("{");
      for (const listener of process.listeners("SIGTERM")) {
        if (!previous.has(listener)) {
          listener("SIGTERM");
        }
      }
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
