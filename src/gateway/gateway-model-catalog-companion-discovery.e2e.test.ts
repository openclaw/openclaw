import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { loadPersistedPluginModelCatalogs } from "../agents/plugin-model-catalog-execution.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const PLUGIN_ID = "companion-discovery-e2e";
const PRIMARY_PROVIDER_ID = "companion-e2e-primary";
const COMPANION_PROVIDER_ID = "companion-e2e-primary-companion";
const SHARED_KEY = "shared-e2e-key-not-real";

function writePlugin(pluginDir: string, params: { restartModel: boolean }): Promise<void> {
  return fs.writeFile(
    path.join(pluginDir, "index.cjs"),
    pluginSource({
      primary: PRIMARY_PROVIDER_ID,
      companion: COMPANION_PROVIDER_ID,
      sharedKey: SHARED_KEY,
      restartModel: params.restartModel,
    }),
    "utf8",
  );
}

function pluginSource(params: {
  primary: string;
  companion: string;
  sharedKey: string;
  restartModel: boolean;
}): string {
  return `const model = (id, name) => ({ id, name });
const route = { api: "openai-completions", baseUrl: "https://companion-e2e.invalid/v1" };
module.exports = {
  id: ${JSON.stringify(PLUGIN_ID)},
  register(api) {
    api.registerProvider({
      id: ${JSON.stringify(params.primary)},
      label: "Companion discovery primary",
      auth: [],
      catalog: {
        run(context) {
          // The companion rows are only emitted when the companion's own apiKey
          // lookup resolves the shared credential through the plugin auth alias.
          const companionAuth = context.resolveProviderApiKey(${JSON.stringify(params.companion)}).apiKey;
          const companionResolved = companionAuth === ${JSON.stringify(params.sharedKey)};
          const companionModels = [
            ...(companionResolved
              ? [model("companion-learned", "Companion via " + companionAuth)]
              : []),
            ...(companionResolved && ${JSON.stringify(params.restartModel)}
              ? [model("companion-restart", "Companion restart via " + companionAuth)]
              : []),
          ];
          return {
            providers: {
              [${JSON.stringify(params.primary)}]: {
                ...route,
                models: [model("primary-learned", "Primary learned model")],
              },
              [${JSON.stringify(params.companion)}]: { ...route, models: companionModels },
            },
          };
        },
      },
    });
  },
};
`;
}

it(
  "ordinary models.list discovers and persists auth-alias companion providers across a restart",
  { timeout: 240_000 },
  async () => {
    const home = tempDirs.make("openclaw-companion-discovery-e2e-");
    const workspace = path.join(home, "workspace");
    await fs.mkdir(workspace);
    const pluginDir = path.join(home, "plugin");
    await fs.mkdir(pluginDir);
    await fs.writeFile(
      path.join(pluginDir, "openclaw.plugin.json"),
      JSON.stringify({
        id: PLUGIN_ID,
        providers: [PRIMARY_PROVIDER_ID, COMPANION_PROVIDER_ID],
        providerAuthAliases: { [COMPANION_PROVIDER_ID]: PRIMARY_PROVIDER_ID },
        configSchema: { type: "object", additionalProperties: false, properties: {} },
        modelCatalog: {
          discovery: {
            [PRIMARY_PROVIDER_ID]: "runtime",
            [COMPANION_PROVIDER_ID]: "runtime",
          },
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(pluginDir, "package.json"),
      JSON.stringify({
        name: PLUGIN_ID,
        version: "1.0.0",
        openclaw: { extensions: ["./index.cjs"] },
      }),
      "utf8",
    );
    await writePlugin(pluginDir, { restartModel: false });
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, "state"));
    vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
    vi.stubEnv("OPENCLAW_TEST_MINIMAL_GATEWAY", undefined);
    vi.stubEnv("OPENCLAW_TEST_GATEWAY_OVERRIDE_TOKEN", undefined);
    vi.stubEnv("OPENCLAW_TEST_RUNTIME_OVERRIDE_TOKEN", undefined);
    for (const name of [
      "CHANNELS",
      "CRON",
      "GMAIL_WATCHER",
      "CANVAS_HOST",
      "BROWSER_CONTROL_SERVER",
      "PROVIDERS",
    ]) {
      vi.stubEnv(`OPENCLAW_SKIP_${name}`, "1");
    }

    const config: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        defaults: {
          workspace,
          skipBootstrap: true,
          model: `${PRIMARY_PROVIDER_ID}/authored`,
        },
        entries: { main: {} },
      },
      plugins: {
        slots: { memory: "none" },
        allow: [PLUGIN_ID],
        load: { paths: [pluginDir] },
        entries: { [PLUGIN_ID]: { enabled: true } },
      },
      models: {
        providers: {
          // Only the primary provider holds a credential; the companion has none.
          [PRIMARY_PROVIDER_ID]: {
            api: "openai-completions",
            baseUrl: "https://companion-e2e.invalid/v1",
            apiKey: SHARED_KEY,
            models: [{ id: "authored", name: "Authored model" }],
          },
          [COMPANION_PROVIDER_ID]: {
            api: "openai-completions",
            baseUrl: "https://companion-e2e.invalid/v1",
            models: [],
          },
        },
      },
    };
    const configPath = path.join(home, "openclaw.json");

    const start = () =>
      startGatewayWithClient({
        cfg: config,
        configPath,
        token: "gateway-e2e-token-not-real",
        clientName: GATEWAY_CLIENT_NAMES.TEST,
        mode: GATEWAY_CLIENT_MODES.TEST,
      });

    const listModels = (client: Awaited<ReturnType<typeof start>>["client"]) =>
      client.request<{ models: { id: string; provider: string; name: string }[] }>(
        "models.list",
        // Ordinary listing: view all, no provider, no refresh flag.
        { agentId: "main", view: "all" },
      );

    // State-based wait: the ordinary listing triggers the background full-catalog
    // discovery; poll the same observable listing until the row is published.
    const waitForModel = async (
      gateway: Awaited<ReturnType<typeof start>>,
      expected: { provider: string; id: string; name: string },
    ) => {
      const deadline = Date.now() + 120_000;
      for (;;) {
        const result = await listModels(gateway.client);
        const row = result.models.find(
          (model) => model.provider === expected.provider && model.id === expected.id,
        );
        if (row) {
          expect(row.name).toBe(expected.name);
          return result;
        }
        if (Date.now() > deadline) {
          throw new Error(
            `models.list never listed ${expected.provider}/${expected.id}; saw providers: ${[
              ...new Set(result.models.map((model) => model.provider)),
            ].join(", ")}`,
          );
        }
        await new Promise((resolve) => {
          setTimeout(resolve, 1_000);
        });
      }
    };

    const first = await start();
    try {
      await first.server.startupSettled;
      const listed = await waitForModel(first, {
        provider: COMPANION_PROVIDER_ID,
        id: "companion-learned",
        name: `Companion via ${SHARED_KEY}`,
      });
      expect(
        listed.models.some(
          (model) => model.provider === PRIMARY_PROVIDER_ID && model.id === "primary-learned",
        ),
      ).toBe(true);
      // Ordinary discovery persisted the companion's learned rows.
      const persisted = await loadPersistedPluginModelCatalogs(
        path.join(home, "state", "agents", "main", "agent"),
        [PLUGIN_ID],
        { ...process.env, OPENCLAW_STATE_DIR: path.join(home, "state") },
      );
      expect(persisted[0]?.contents).toContain("companion-learned");
    } finally {
      await disconnectGatewayClient(first.client);
      await first.server.close({ reason: "companion discovery first pass complete" });
    }

    // Plugin update: the companion catalog adds a second model. A fresh Gateway
    // start must find it through ordinary discovery — no provider-scoped refresh.
    await writePlugin(pluginDir, { restartModel: true });
    const second = await start();
    try {
      await second.server.startupSettled;
      await waitForModel(second, {
        provider: COMPANION_PROVIDER_ID,
        id: "companion-restart",
        name: `Companion restart via ${SHARED_KEY}`,
      });
      const listed = await listModels(second.client);
      expect(
        listed.models.some(
          (model) => model.provider === COMPANION_PROVIDER_ID && model.id === "companion-learned",
        ),
      ).toBe(true);
    } finally {
      await disconnectGatewayClient(second.client);
      await second.server.close({ reason: "companion discovery restart complete" });
    }
  },
);
