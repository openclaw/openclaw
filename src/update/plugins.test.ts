import { createServer, type ServerResponse } from "node:http";
import { expect, it } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { writeCliPluginFixture } from "../cli/cli-fixtures.test-support.js";
import { CliPluginInvocationResources } from "../cli/plugin-invocation-resources.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import { seedInstalledPluginIndex } from "../plugins/test-helpers/installed-plugin-index.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { maintainPlugins } from "./plugins.js";

it("closes the ClawHub request and releases the lease on CLI interruption", async ({ signal }) => {
  await withOpenClawTestState(
    {
      label: "interrupted-plugin-maintenance",
      applyEnv: false,
      env: {
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        CLAWHUB_TOKEN: undefined,
        CLAWHUB_AUTH_TOKEN: undefined,
        no_proxy: "127.0.0.1",
      },
    },
    async (state) => {
      const pluginId = "maintenance-fixture";
      const installPath = state.statePath("extensions", pluginId);
      const config = { plugins: { allow: [pluginId], entries: { [pluginId]: { enabled: true } } } };
      await state.writeConfig(config);
      await writeCliPluginFixture(
        installPath,
        pluginId,
        { id: pluginId },
        "export default { register() {} };\n",
      );

      const arrived = createDeferred<string>();
      const closed = createDeferred();
      let held: ServerResponse | undefined;
      let cleaningUp = false;
      let requests = 0;
      const registry = await reserveTestPortListener({
        offsets: [0],
        signal,
        createListener: () =>
          createServer((req, res) => {
            requests++;
            if (cleaningUp || held) {
              res.writeHead(400).end();
              return;
            }
            held = res;
            req.socket.once("close", () => closed.resolve());
            arrived.resolve(`${req.method} ${req.url}`);
          }),
      });
      const invocation = new CliPluginInvocationResources();
      const interrupted = new DOMException("CLI stopping (SIGTERM)", "AbortError");
      try {
        const clawhubUrl = `http://127.0.0.1:${registry.claim.port}`;
        state.envVars.OPENCLAW_CLAWHUB_URL = clawhubUrl;
        state.envVars.CLAWHUB_CONFIG_PATH = state.path("unused-clawhub-config.json");
        state.applyEnv();
        await seedInstalledPluginIndex(
          {
            [pluginId]: {
              source: "clawhub",
              spec: `clawhub:${pluginId}`,
              clawhubPackage: pluginId,
              clawhubFamily: "code-plugin",
              clawhubUrl,
              installPath,
              version: "1.0.0",
            },
          },
          { config },
        );
        const tryLease = () =>
          withPluginLifecycleLease({ waitMs: 0 }, async (lease) => lease.assertOwned());
        const maintenance = invocation.run(() =>
          maintainPlugins({ channel: "stable", timeoutMs: 120_000, acceptCapabilities: false }),
        );
        // Surface the actual maintenance result if the fixture never reaches package work.
        const request = await withinTest(Promise.race([arrived.promise, maintenance]), signal);
        expect(request, "Expected the installed plugin's ClawHub metadata request").toBe(
          "GET /api/v1/packages/maintenance-fixture",
        );
        await expect(tryLease()).rejects.toMatchObject({ outcome: { kind: "held" } });
        expect(held?.socket?.destroyed).toBe(false);
        invocation.beginClose(interrupted);

        // Neither the much longer HTTP deadline nor fixture cleanup can supply this close.
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
        await expect(
          withinTest(closed.promise, deadline),
          "CLI interruption must close the held ClawHub metadata socket before the fixture replies",
        ).resolves.toBeUndefined();
        await expect(withinTest(maintenance, deadline)).rejects.toBe(interrupted);
        await expect(tryLease()).resolves.toBeUndefined();
        expect(requests).toBe(1);
      } finally {
        // Let even an uncancelled client finish without triggering transient network retries.
        cleaningUp = true;
        invocation.beginClose(interrupted);
        if (held && !held.destroyed) {
          held.writeHead(400).end();
        }
        try {
          await invocation.release();
        } finally {
          try {
            registry.listener.closeAllConnections();
            await registry.releaseListener();
          } finally {
            await registry.claim.release();
          }
        }
      }
    },
  );
});
