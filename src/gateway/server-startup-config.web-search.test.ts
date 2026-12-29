import { existsSync, writeFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { createInfoWarnErrorLogger } from "../../test/helpers/mock-logger.js";
import { resolveConfigWidePluginMetadataSnapshotAsync } from "../config/io.plugin-metadata.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  createPluginGenerationMetrics,
  withPluginGenerationMetrics,
} from "../plugins/plugin-generation-metrics.js";
import { writeArtifacts } from "../plugins/public-surface.test-support.js";
import {
  clearSecretsRuntimeSnapshot,
  getActiveSecretsRuntimeSnapshot,
} from "../secrets/runtime.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareGatewayStartupConfig } from "./server-startup-config-helpers.js";
import { createRuntimeSecretsActivator } from "./server-startup-config.js";
import { buildTestConfigSnapshot } from "./test-helpers.config-snapshots.js";

afterEach(clearSecretsRuntimeSnapshot);

it.each([
  { provider: "brave", trusted: true, loadKeyless: false },
  { provider: "codex", trusted: true, loadKeyless: true },
  { provider: "brave", trusted: false, loadKeyless: true },
  { provider: undefined, trusted: true, loadKeyless: false },
  { provider: "brave", trusted: true, mixed: true, loadKeyless: true },
])(
  "scopes keyless search credential discovery for $provider (trusted: $trusted, mixed: $mixed)",
  async ({ provider, trusted, loadKeyless, mixed }) => {
    await withOpenClawTestState(
      {
        label: "web-search-capture",
        env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1", FIXTURE_SEARCH_API_KEY: "fixture-key" },
      },
      async ({ env, path }) => {
        const marker = path("loaded-codex");
        const secretPath = path("single-value");
        writeFileSync(secretPath, "fixture-model-key\n", { mode: 0o600 });
        const ids = ["brave", "codex"];
        for (const id of ids) {
          writeArtifacts(path(id), {
            "package.json": {
              name: id === "codex" ? "@openclaw/codex" : "@openclaw/brave-plugin",
              openclaw: { extensions: ["./index.cjs"] },
              ...(id === "codex" ? { dependencies: { "runtime-only": "1.0.0" } } : {}),
            },
            ...(id === "codex"
              ? {
                  "node_modules/runtime-only/package.json": {
                    name: "runtime-only",
                    version: "1.0.0",
                    main: "index.cjs",
                  },
                  "node_modules/runtime-only/index.cjs": `require("node:fs").writeFileSync(${JSON.stringify(marker)},"registered");`,
                }
              : {}),
            "openclaw.plugin.json": {
              id,
              contracts: { webSearchProviders: mixed && id === "codex" ? [id, "other"] : [id] },
              configSchema: { type: "object", properties: {} },
            },
            "index.cjs": `module.exports = {
              id: "${id}",
              register(api) {
                const keyless = ${id === "codex"};
                ${id === "codex" ? `require("runtime-only");` : ""}
                api.registerWebSearchProvider({
                  id: "${id}", label: "${id}", hint: "fixture", envVars: [],
                  placeholder: "", signupUrl: "https://example.com",
                  requiresCredential: !keyless,
                  credentialPath: keyless ? "" : "tools.web.search.apiKey",
                  getCredentialValue: (search) => keyless ? undefined : search?.apiKey,
                  setCredentialValue: (search, value) => { search.apiKey = value; },
                  createTool: () => null,
                });
              },
            };`,
          });
        }
        const config: OpenClawConfig = {
          gateway: { auth: { mode: "token", token: "fixture-gateway-token-long-enough-for-auth" } },
          secrets: {
            providers: { local: { source: "file", mode: "singleValue", path: secretPath } },
          },
          models: {
            providers: {
              fixture: {
                models: [],
                baseUrl: "https://example.com",
                apiKey: { source: "file", provider: "local", id: "value" },
              },
            },
          },
          plugins: {
            allow: ids,
            load: { paths: ids.map((id) => path(id)) },
            entries: { brave: { enabled: true }, codex: { enabled: true } },
          },
          tools: {
            web: {
              search: {
                provider,
                apiKey: { source: "env", provider: "default", id: "FIXTURE_SEARCH_API_KEY" },
              },
            },
          },
        };
        const metadata = await resolveConfigWidePluginMetadataSnapshotAsync({
          config,
          env,
          installRecords: trusted
            ? {
                codex: {
                  source: "npm",
                  spec: "@openclaw/codex",
                  resolvedName: "@openclaw/codex",
                  installPath: path("codex"),
                },
              }
            : {},
        });
        expect(
          metadata.plugins.find((record) => record.id === "codex")?.trustedOfficialInstall === true,
        ).toBe(trusted);

        const metrics = createPluginGenerationMetrics();
        const result = await prepareGatewayStartupConfig({
          measure: async (name, run) =>
            name === "config.auth.secrets-activate"
              ? await withPluginGenerationMetrics(metrics, run)
              : await run(),
          configSnapshot: buildTestConfigSnapshot({
            path: path("openclaw.json"),
            exists: true,
            raw: JSON.stringify(config),
            parsed: config,
            valid: true,
            config,
            issues: [],
            legacyIssues: [],
          }),
          activateRuntimeSecrets: createRuntimeSecretsActivator({
            logSecrets: createInfoWarnErrorLogger(),
            emitStateEvent: vi.fn(),
            pluginMetadataSnapshot: metadata,
          }),
        });
        expect(result.cfg.models?.providers?.fixture?.apiKey).toBe("fixture-model-key");
        expect(getActiveSecretsRuntimeSnapshot()?.webTools.search.selectedProvider).toBe(
          provider ?? "brave",
        );
        if (provider !== "codex") {
          expect(result.cfg.tools?.web?.search?.apiKey).toBe("fixture-key");
        }
        expect({
          registered: existsSync(marker),
          capturedDependency: metrics.dependencyFiles > 0,
        }).toEqual({ registered: loadKeyless, capturedDependency: loadKeyless });
      },
    );
  },
);
