import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createStartupTestState } from "./server-startup.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { createTrackedProvider } from "./test-helpers.tracked-provider.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function readJsonFile<T>(filePath: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

it("lets a startup-lazy prepared provider read a retained channel context after unrelated plugin reload", async () => {
  await using state = await createStartupTestState("prepared-channel-context-reload", {
    OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
    OPENCLAW_SKIP_CHANNELS: undefined,
    OPENCLAW_SKIP_PROVIDERS: undefined,
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
  });
  const provider = createTrackedProvider(async (_raw, response) => {
    if (!response.destroyed) {
      writeOpenAiResponsesText(response, {
        text: "Context probe complete",
        messageId: randomUUID(),
        responseId: randomUUID(),
      });
    }
  });
  let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
  await runQaGatewayFixture(
    async () => {
      const channelStartsFile = state.path("channel-starts.json");
      const lazyProbeFile = state.path("lazy-provider-probe.json");

      const channelPluginDir = state.path("proof-channel");
      await fs.mkdir(channelPluginDir, { recursive: true });
      await writeJsonFile(path.join(channelPluginDir, "package.json"), {
        name: "proof-channel",
        version: "1.0.0",
        openclaw: { extensions: ["./index.cjs"] },
      });
      await writeJsonFile(path.join(channelPluginDir, "openclaw.plugin.json"), {
        id: "proof-channel",
        channels: ["proofchan"],
        activation: { onStartup: true },
        configSchema: { type: "object" },
      });
      await fs.writeFile(
        path.join(channelPluginDir, "index.cjs"),
        `const fs = require("node:fs");
const startsFile = ${JSON.stringify(channelStartsFile)};
module.exports = {
  id: "proof-channel",
  register(api) {
    api.registerChannel({
      plugin: {
        id: "proofchan",
        meta: {
          id: "proofchan",
          label: "ProofChan",
          selectionLabel: "ProofChan",
          docsPath: "/channels/proofchan",
          blurb: "Synthetic channel for retained runtime context proof",
        },
        capabilities: { chatTypes: ["direct"] },
        config: {
          listAccountIds: () => ["default"],
          resolveAccount: () => ({ accountId: "default", enabled: true }),
          isConfigured: () => true,
        },
        gateway: {
          startAccount(ctx) {
            let count = 0;
            try {
              count = JSON.parse(fs.readFileSync(startsFile, "utf8")).startCount ?? 0;
            } catch {}
            const startCount = count + 1;
            ctx.channelRuntime?.runtimeContexts.register({
              channelId: "proofchan",
              accountId: ctx.accountId,
              capability: "connection-controller",
              context: { token: "retained-account-v1", startCount },
              abortSignal: ctx.abortSignal,
            });
            fs.writeFileSync(startsFile, JSON.stringify({ startCount }));
            ctx.setStatus({ accountId: ctx.accountId, connected: true, lifecycle: "ready" });
            return new Promise((resolve) => {
              if (ctx.abortSignal.aborted) {
                resolve();
                return;
              }
              ctx.abortSignal.addEventListener("abort", () => resolve(), { once: true });
            });
          },
        },
      },
    });
  },
};
`,
      );

      const unrelatedPluginDir = state.path("unrelated-reloadable");
      await fs.mkdir(unrelatedPluginDir, { recursive: true });
      await writeJsonFile(path.join(unrelatedPluginDir, "package.json"), {
        name: "unrelated-reloadable",
        version: "1.0.0",
        openclaw: { extensions: ["./index.cjs"] },
      });
      await writeJsonFile(path.join(unrelatedPluginDir, "openclaw.plugin.json"), {
        id: "unrelated-reloadable",
        activation: { onStartup: true },
        configSchema: { type: "object" },
      });
      const writeUnrelated = (version: "v1" | "v2") =>
        fs.writeFile(
          path.join(unrelatedPluginDir, "index.cjs"),
          `module.exports = {
  id: "unrelated-reloadable",
  register(api) {
    api.registerGatewayMethod(
      "unrelated.probe",
      ({ respond }) => {
        const rootRead = api.runtime.channel.runtimeContexts.get({
          channelId: "proofchan",
          accountId: "default",
          capability: "connection-controller",
        });
        respond(true, { version: ${JSON.stringify(version)}, rootRead: rootRead ?? null });
      },
      { scope: "operator.read" },
    );
  },
};
`,
        );
      await writeUnrelated("v1");

      const lazyProviderDir = state.path("lazy-context-provider");
      await fs.mkdir(lazyProviderDir, { recursive: true });
      await writeJsonFile(path.join(lazyProviderDir, "package.json"), {
        name: "lazy-context-provider",
        version: "1.0.0",
        openclaw: { extensions: ["./index.cjs"] },
      });
      await writeJsonFile(path.join(lazyProviderDir, "openclaw.plugin.json"), {
        id: "lazy-context-provider",
        activation: { onStartup: false },
        providers: ["lazy-context-provider"],
        configSchema: { type: "object" },
      });
      await fs.writeFile(
        path.join(lazyProviderDir, "index.cjs"),
        `const fs = require("node:fs");
const probeFile = ${JSON.stringify(lazyProbeFile)};
module.exports = {
  id: "lazy-context-provider",
  register(api) {
    api.registerProvider({
      id: "lazy-context-provider",
      label: "Lazy Context Provider",
      auth: [],
      prepareExtraParams(ctx) {
        const key = {
          channelId: "proofchan",
          accountId: "default",
          capability: "connection-controller",
        };
        const before = api.runtime.channel.runtimeContexts.get(key) ?? null;
        const localLease = api.runtime.channel.runtimeContexts.register({
          ...key,
          context: { token: "prepared-local" },
        });
        const shadowed = api.runtime.channel.runtimeContexts.get(key) ?? null;
        localLease.dispose();
        const afterDispose = api.runtime.channel.runtimeContexts.get(key) ?? null;
        fs.writeFileSync(probeFile, JSON.stringify({ before, shadowed, afterDispose }));
        return ctx.extraParams;
      },
    });
  },
};
`,
      );

      const mockModel = buildMockOpenAiResponsesProvider(await provider.listen());
      const modelRef = `lazy-context-provider/${mockModel.modelId}`;
      const token = "prepared-channel-context-reload-token";
      const cfg: OpenClawConfig = {
        agents: {
          ownership: "explicit",
          defaults: {
            workspace: state.workspaceDir,
            skipBootstrap: true,
            model: { primary: modelRef },
            models: { [modelRef]: { params: { transport: "sse", openaiWsWarmup: false } } },
          },
          entries: { main: {} },
        },
        models: {
          mode: "replace",
          providers: { "lazy-context-provider": mockModel.config },
        },
        plugins: {
          allow: ["proof-channel", "unrelated-reloadable", "lazy-context-provider"],
          load: { paths: [channelPluginDir, unrelatedPluginDir, lazyProviderDir] },
          entries: {
            "proof-channel": { enabled: true },
            "unrelated-reloadable": { enabled: true },
            "lazy-context-provider": { enabled: true },
          },
          slots: { memory: "none" },
        },
        gateway: { auth: { mode: "token", token } },
      };

      state.applyEnv();
      gateway = await startGatewayWithClient({
        cfg,
        configPath: state.configPath,
        token,
        scopes: ["operator.admin", "operator.read", "operator.write"],
      });
      await gateway.server.startupSettled;

      await expect
        .poll(() => readJsonFile<{ startCount: number }>(channelStartsFile), { timeout: 15_000 })
        .toEqual({ startCount: 1 });

      const beforeReload = await gateway.client.request<{
        version: string;
        rootRead: { token: string; startCount: number } | null;
      }>("unrelated.probe", {});
      expect(beforeReload).toEqual({
        version: "v1",
        rootRead: { token: "retained-account-v1", startCount: 1 },
      });

      await writeUnrelated("v2");
      await gateway.client.request("plugins.reload", {
        plugins: [{ pluginId: "unrelated-reloadable" }],
      });

      const afterReload = await gateway.client.request<{
        version: string;
        rootRead: { token: string; startCount: number } | null;
      }>("unrelated.probe", {});
      expect(afterReload).toEqual({
        version: "v2",
        rootRead: null,
      });
      expect(await readJsonFile<{ startCount: number }>(channelStartsFile)).toEqual({
        startCount: 1,
      });

      const sessionKey = "agent:main:dashboard:prepared-context-reload";
      await gateway.client.request("sessions.create", { key: sessionKey });
      const { runId } = await gateway.client.request<{ runId: string }>("chat.send", {
        sessionKey,
        message: "Verify retained channel runtime context",
        idempotencyKey: randomUUID(),
      });
      const wait = await gateway.client.request<{ status?: string }>("agent.wait", {
        runId,
        timeoutMs: 30_000,
      });
      expect(wait.status).toBe("ok");

      expect(
        await readJsonFile<{
          before: { token: string; startCount: number } | null;
          shadowed: { token: string } | null;
          afterDispose: { token: string; startCount: number } | null;
        }>(lazyProbeFile),
      ).toEqual({
        before: { token: "retained-account-v1", startCount: 1 },
        shadowed: { token: "prepared-local" },
        afterDispose: { token: "retained-account-v1", startCount: 1 },
      });
      expect(await readJsonFile<{ startCount: number }>(channelStartsFile)).toEqual({
        startCount: 1,
      });
    },
    () => gateway && disconnectGatewayClient(gateway.client),
    () => gateway?.server.close({ reason: "prepared channel context reload proof complete" }),
    provider.close,
  );
}, 120_000);
