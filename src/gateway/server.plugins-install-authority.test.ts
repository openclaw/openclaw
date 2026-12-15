import fs from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireGatewayTestClient } from "../../test/helpers/gateway-client.js";
import { awaitGateBeforeSettlement, withTestTimeout } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { getRuntimeConfig } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetLogger } from "../logging/logger.js";
import { readPersistedInstalledPluginIndexInstallRecordsAsync } from "../plugins/installed-plugin-index-records.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { getFreePort } from "../test-utils/ports.js";
import type { GatewayClient, GatewayClientOptions } from "./client.js";
import { pairOperatorDeviceFixture } from "./paired-device.test-support.js";
import type { GatewayRequestOptions } from "./server-methods/types.js";
import { startGatewayServerCore } from "./server-start.js";
import { KERNEL_TEST_ENV } from "./test-helpers.env.js";

const OLD_TOKEN = "shared-token-old";
type ConfigSnapshot = { hash: string; config: OpenClawConfig };
const wait = <T>(promise: Promise<T>, label: string) => withTestTimeout(promise, 10_000, label);

type Phase = "stage" | "index" | "runtime";
const observation = vi.hoisted(() => ({
  pause: async (_phase: Phase) => {},
  beforeRequest: async (_options: GatewayRequestOptions) => {},
  settled: (_error?: unknown) => {},
}));

vi.mock("../plugins/management-mutations.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/management-mutations.js")>();
  return {
    ...actual,
    installManagedPlugin: async (params: Parameters<typeof actual.installManagedPlugin>[0]) => {
      let effects = 0;
      const consent = params.onCapabilityConsent;
      try {
        const result = await actual.installManagedPlugin({
          ...params,
          ...(consent
            ? {
                onCapabilityConsent: async (review) => {
                  await observation.pause("stage");
                  return await consent(review);
                },
              }
            : {}),
          beforePersistentEffect: async () => {
            if (++effects === 2) {
              await observation.pause("index");
            }
            await params.beforePersistentEffect?.();
          },
          applyRuntime: async (change) => {
            await observation.pause("runtime");
            return await params.applyRuntime!(change);
          },
        });
        observation.settled();
        return result;
      } catch (error) {
        observation.settled(error);
        throw error;
      }
    },
  };
});

vi.mock(
  "./server/ws-connection/authenticated-request-dispatch.server-methods.runtime.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("./server/ws-connection/authenticated-request-dispatch.server-methods.runtime.js")
      >();
    return {
      ...actual,
      handleGatewayRequest: async (...args: Parameters<typeof actual.handleGatewayRequest>) => {
        await observation.beforeRequest(args[0]);
        return actual.handleGatewayRequest(...args);
      },
    };
  },
);

describe("gateway plugin install authority", () => {
  let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
  let server: Awaited<ReturnType<typeof startGatewayServerCore>> | undefined;
  let port: number;
  const clients: GatewayClient[] = [];

  beforeEach(async () => {
    state = await createOpenClawTestState({
      label: "plugin-install-authority",
      env: {
        ...KERNEL_TEST_ENV,
        OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      },
    });
    port = await getFreePort();
    await state.writeConfig({
      gateway: {
        mode: "local",
        bind: "loopback",
        auth: { mode: "token", token: OLD_TOKEN },
        controlUi: { enabled: false, allowedOrigins: [`http://127.0.0.1:${port}`] },
        reload: { mode: "hybrid" },
      },
      logging: { level: "silent", consoleLevel: "silent" },
      agents: { defaults: { workspace: state.workspaceDir } },
    });
    const startupPlugins = await import("./server-startup-plugins.js");
    const runMaintenance = startupPlugins.runGatewayPostReadyStartupMaintenance;
    const maintenanceSettled = createDeferredCore();
    const observer = vi
      .spyOn(startupPlugins, "runGatewayPostReadyStartupMaintenance")
      .mockImplementation((params) => {
        const maintenance = runMaintenance(params);
        maintenanceSettled.resolve(maintenance);
        return maintenance;
      });
    try {
      server = await startGatewayServerCore(port, { controlUiEnabled: false });
      await server.startupSettled;
      await maintenanceSettled.promise;
    } finally {
      observer.mockRestore();
    }
  });

  afterEach(async () => {
    await runQaGatewayFixture(
      async () => {},
      ...clients.splice(0).map((client) => () => client.stopAndWait()),
      async () => {
        await server?.close();
        server = undefined;
      },
      () => state.cleanup(),
      resetLogger,
      clearPluginMetadataLifecycleCaches,
    );
  });

  async function connect(
    options: Pick<
      GatewayClientOptions,
      "token" | "deviceToken" | "deviceIdentity" | "clientName" | "mode" | "origin"
    >,
  ) {
    const closed = createDeferredCore();
    const client = await acquireGatewayTestClient(
      {
        url: `ws://127.0.0.1:${port}`,
        clientName: "gateway-client",
        clientVersion: "1.0.0",
        platform: "test",
        mode: "backend",
        deviceIdentity: null,
        scopes: ["operator.admin"],
        ...options,
        hostDeps: {
          loadDeviceAuthToken: () => null,
          storeDeviceAuthToken: () => {},
          clearDeviceAuthToken: () => {},
        },
        onClose: () => closed.resolve(),
      },
      {
        timeoutMs: 10_000,
        timeoutMessage: "gateway connect timeout",
        closeMessage: "closed",
      },
    );
    clients.push(client);
    return { client, closed: closed.promise };
  }

  async function openDeviceTokenClient(
    pluginId: string,
    client: { clientName: "test" | "cli"; mode: "test" | "cli" } = {
      clientName: "test",
      mode: "test",
    },
  ) {
    const { identity, issued: rotated } = await pairOperatorDeviceFixture({
      identityPath: state.path(`${pluginId}-identity`, "client", "credentials.sqlite"),
      scopes: ["operator.admin"],
      tokenScopes: ["operator.admin"],
      clientId: client.clientName,
      clientMode: client.mode,
      callerScopes: ["operator.admin"],
    });
    expect(rotated).toMatchObject({ ok: true, entry: { token: expect.any(String) } });
    if (!rotated.ok) {
      throw new Error("expected issued device token");
    }
    const credentials = {
      ...client,
      deviceIdentity: identity,
      deviceToken: rotated.entry.token,
    } satisfies Parameters<typeof connect>[0];
    const connection = await connect(credentials);
    return { ...connection, deviceId: identity.deviceId, reconnect: () => connect(credentials) };
  }

  async function writeProbePlugin(pluginId: string) {
    const sourceDir = `sources/${pluginId}`;
    await state.writeJson(`${sourceDir}/package.json`, {
      name: pluginId,
      version: "1.0.0",
      openclaw: { extensions: ["./index.cjs"] },
    });
    await state.writeJson(`${sourceDir}/openclaw.plugin.json`, {
      id: pluginId,
      activation: { onStartup: true },
      contracts: { tools: [`${pluginId.replaceAll("-", "_")}_probe`] },
      configSchema: { type: "object", additionalProperties: false },
    });
    await state.writeText(
      `${sourceDir}/index.cjs`,
      `module.exports = { id: ${JSON.stringify(pluginId)}, register(api) {
      api.registerGatewayMethod(${JSON.stringify(`${pluginId}.probe`)}, ({respond}) => respond(true, {active: true}));
      api.registerTool({name: ${JSON.stringify(`${pluginId.replaceAll("-", "_")}_probe`)}, description: "Report readiness", parameters: {type: "object", properties: {}}, execute: async () => ({content: [{type: "text", text: "ready"}]})});
    }};`,
    );
    return state.statePath(sourceDir);
  }

  it("requires the CLI's capability review before installing through the Gateway", async () => {
    const pluginId = "cli-review";
    const request = { source: "local", path: await writeProbePlugin(pluginId) };
    const cli = await openDeviceTokenClient(pluginId, { clientName: "cli", mode: "cli" });
    await expect(cli.client.request("plugins.install", request)).rejects.toMatchObject({
      details: { capabilityConsentCode: "PLUGIN_CAPABILITY_CONSENT_REQUIRED", pluginId },
    });
    expect((await readPersistedInstalledPluginIndexInstallRecordsAsync())?.[pluginId]).toBe(
      undefined,
    );
    const { reviewToken } = await cli.client.request<{ reviewToken?: string }>("plugins.inspect", {
      pluginId,
    });
    expect(reviewToken).toEqual(expect.any(String));
    await expect(
      cli.client.request("plugins.install", {
        ...request,
        acknowledgeCapabilities: { reviewToken },
      }),
    ).resolves.toMatchObject({ ok: true, runtime: { generation: expect.any(Number) } });
    const records = await readPersistedInstalledPluginIndexInstallRecordsAsync();
    expect(records?.[pluginId]?.acceptedSurfaceHash).toBe(reviewToken);
    await expect(cli.client.request(`${pluginId}.probe`)).resolves.toEqual({ active: true });
  });

  it("replaces a linked plugin using the replacement manifest's config defaults", async () => {
    const pluginId = "linked-downgrade";
    const source = await writeProbePlugin(pluginId);
    const writeVersion = async (version: string, configSchema: Record<string, unknown>) => {
      await state.writeJson(`sources/${pluginId}/openclaw.plugin.json`, {
        id: pluginId,
        activation: { onStartup: true },
        configSchema,
      });
      await state.writeText(
        `sources/${pluginId}/index.cjs`,
        `module.exports = { id: ${JSON.stringify(pluginId)}, register(api) {
        api.registerGatewayMethod(${JSON.stringify(`${pluginId}.probe`)}, ({respond}) => respond(true, {version: ${JSON.stringify(version)}, config: api.pluginConfig ?? null}));
      }};`,
      );
    };
    await writeVersion("newer", {
      type: "object",
      additionalProperties: false,
      properties: { mode: { type: "string", enum: ["dialog", "auto"], default: "dialog" } },
    });
    const admin = await connect({ token: OLD_TOKEN });
    const request = { source: "local", path: source, link: true } as const;
    await expect(admin.client.request("plugins.install", request)).resolves.toMatchObject({
      ok: true,
    });
    await expect(admin.client.request(`${pluginId}.probe`)).resolves.toEqual({
      version: "newer",
      config: { mode: "dialog" },
    });

    await writeVersion("older", { type: "object", additionalProperties: false, properties: {} });
    await expect(admin.client.request("plugins.install", request)).resolves.toMatchObject({
      ok: true,
      runtime: { generation: expect.any(Number) },
    });
    await expect(admin.client.request(`${pluginId}.probe`)).resolves.toMatchObject({
      version: "older",
    });
    const persisted = JSON.parse(await fs.readFile(state.configPath, "utf8")) as OpenClawConfig;
    expect(persisted.plugins?.entries?.[pluginId]?.config).toBeUndefined();
  });

  it("does not revive a disconnected request when shared auth rotates away and back", async () => {
    const requester = await connect({ token: OLD_TOKEN });
    const reached = createDeferredCore();
    const release = createDeferredCore();
    const authority = createDeferredCore<boolean | undefined>();
    observation.beforeRequest = async (options) => {
      if (options.req.method === "health") {
        reached.resolve();
        await release.promise;
        authority.resolve(options.hasCurrentClientAuthority?.());
      }
    };
    const request = requester.client.request("health").catch(() => undefined);
    try {
      await wait(reached.promise, "retained request did not start");
      await requester.client.stopAndWait();
      const config = structuredClone(getRuntimeConfig());
      for (const token of ["shared-token-replacement", OLD_TOKEN]) {
        await state.writeConfig({
          ...config,
          gateway: { ...config.gateway, auth: { mode: "token", token } },
        });
        await vi.waitFor(() => expect(getRuntimeConfig().gateway?.auth?.token).toBe(token), {
          timeout: 10_000,
        });
        const current = await connect({ token });
        await current.client.request("config.get");
      }
      release.resolve();
      expect(await wait(authority.promise, "retained authority did not settle")).toBe(false);
      await request;
    } finally {
      release.resolve();
      observation.beforeRequest = async () => {};
    }
  });

  it.each([
    { label: "authorized", phase: "stage", action: "keep" },
    { label: "reconnect", phase: "stage", action: "disconnect" },
  ] as const)(
    "$label preserves the initiating authority at $phase",
    async ({ label, phase, action }) => {
      const pluginId = `authority-${label}`;
      const source = await writeProbePlugin(pluginId);
      const admin = await connect({ token: OLD_TOKEN });
      const device = await openDeviceTokenClient(pluginId);
      const reached = createDeferredCore();
      const release = createDeferredCore();
      const finished = createDeferredCore<{ error?: unknown }>();
      observation.pause = async (current) => {
        if (current === phase) {
          reached.resolve();
          await release.promise;
        }
      };
      observation.settled = (error) => finished.resolve({ error });
      const request = device.client.request("plugins.install", { source: "local", path: source });
      const reply = request.then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      try {
        await wait(
          awaitGateBeforeSettlement(
            reached.promise,
            Promise.race([request, finished.promise]),
            "Install settled before boundary",
          ),
          "install boundary not reached",
        );
        if (action === "disconnect") {
          await device.client.stopAndWait();
          await device.reconnect();
        }
        release.resolve();
        const settled = await wait(finished.promise, "install did not settle");
        const response = await reply;
        if (action === "keep") {
          expect(response).toMatchObject({
            result: {
              ok: true,
              restartRequired: false,
              runtime: { generation: expect.any(Number) },
            },
          });
        }
        const records = await readPersistedInstalledPluginIndexInstallRecordsAsync();
        const after = await admin.client.request<ConfigSnapshot>("config.get");
        expect(Boolean(records?.[pluginId]?.acceptedSurface)).toBe(true);
        expect(Boolean(after.config.plugins?.entries?.[pluginId]?.enabled)).toBe(true);
        const persisted = JSON.parse(await fs.readFile(state.configPath, "utf8")) as OpenClawConfig;
        expect(persisted.plugins?.entries?.[pluginId]).toEqual({ enabled: true });
        expect(settled.error).toBeUndefined();
        await expect(admin.client.request(`${pluginId}.probe`)).resolves.toEqual({
          active: true,
        });
      } finally {
        release.resolve();
        observation.pause = async () => {};
      }
    },
  );
});
