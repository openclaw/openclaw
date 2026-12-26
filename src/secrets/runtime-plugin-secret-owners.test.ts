import fs from "node:fs/promises";
import path from "node:path";
import { assertPluginCapabilitySecretAvailable } from "openclaw/plugin-sdk/secret-input-runtime";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { stageBundledPluginSourceRoot } from "../plugins/test-helpers/vitest-plugin-host-graph.js";
import { withEnvAsync } from "../test-utils/env.js";
import { activateSecretsRuntimeSnapshot } from "./runtime.js";
import { asConfig, setupSecretsRuntimeSnapshotTestHooks } from "./runtime.test-support.js";

const origins = new Map([["tavily", "bundled" as const]]);
const keyPath = "plugins.entries.tavily.config.webSearch.apiKey";
const keyRef = {
  source: "exec",
  provider: "tavily-vault",
  id: "tavily/api-key",
} as const;
const { prepareSecretsRuntimeSnapshot } = setupSecretsRuntimeSnapshotTestHooks();
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.each([
  { scenario: "direct", scope: "webFetch", prepared: true },
  { scenario: "fallback", scope: "webSearch", prepared: true },
  { scenario: "missing saved reader", scope: "webSearch", prepared: true },
  { scenario: "missing saved reader with one connection", scope: "webSearch", prepared: true },
  { scenario: "primary configured", scope: "webSearch", prepared: false },
  { scenario: "cleared slot with standalone tool", scope: "webSearch", prepared: true },
  { scenario: "disabled plugin with a single connection", scope: "webSearch", prepared: false },
  { scenario: "fetch disabled", scope: "webSearch", prepared: true },
] as const)(
  "prepares only the active standalone Firecrawl credential without selecting fetch: $scenario",
  async ({ scenario, scope, prepared }) => {
    const secretFile = path.join(tempDirs.make("firecrawl-standalone-secret-"), "fixture.json");
    const ref = { source: "file", provider: "fixture", id: "/reader" } as const;
    await fs.writeFile(secretFile, JSON.stringify({ reader: "standalone-fixture-value" }), {
      mode: 0o600,
    });
    const missing = scenario.startsWith("missing saved reader");
    const single =
      scenario === "cleared slot with standalone tool" ||
      scenario === "disabled plugin with a single connection" ||
      scenario === "missing saved reader with one connection";
    const connection = {
      ...(single
        ? {}
        : {
            webFetch: {
              onlyMainContent: true,
              ...(scope === "webFetch"
                ? { apiKey: ref }
                : scenario === "primary configured"
                  ? { apiKey: "primary-fixture" }
                  : {}),
            },
          }),
      ...(scope === "webSearch"
        ? { webSearch: { apiKey: ref, baseUrl: "http://127.0.0.1:47819" } }
        : {}),
    };
    const config = asConfig({
      meta: { migrations: { webFetchProvider: true } },
      tools: {
        web: {
          search: { enabled: false },
          ...(scenario === "fetch disabled"
            ? { fetch: { enabled: false } }
            : missing
              ? { fetch: { provider: "removed-reader" } }
              : {}),
        },
      },
      agents: { entries: { main: {} } },
      plugins: {
        allow: ["firecrawl"],
        entries: {
          firecrawl: {
            enabled: scenario !== "disabled plugin with a single connection",
            config: connection,
          },
        },
      },
      secrets: { providers: { fixture: { source: "file", path: secretFile, mode: "json" } } },
    });
    await withEnvAsync(
      {
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
        OPENCLAW_BUNDLED_PLUGINS_DIR: stageBundledPluginSourceRoot("firecrawl"),
        OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
        FIRECRAWL_API_KEY: undefined,
      },
      async () => {
        const snapshot = await prepareSecretsRuntimeSnapshot({
          config,
          includeAuthStoreRefs: false,
          loadablePluginOrigins: new Map([["firecrawl", "bundled"]]),
        });
        expect(snapshot.config.plugins?.entries?.firecrawl?.config).toMatchObject({
          [scope]: { apiKey: prepared ? "standalone-fixture-value" : ref },
        });
        if (single) {
          expect(snapshot.config.plugins?.entries?.firecrawl?.config?.webFetch).toBeUndefined();
        }
        expect(snapshot.webTools.fetch.providerSource).toBe("none");
        expect(snapshot.webTools.fetch.selectedProvider).toBeUndefined();
        if (missing) {
          expect(snapshot.config.tools?.web?.fetch?.provider).toBe("removed-reader");
          expect(snapshot.webTools.fetch.diagnostics).toContainEqual(
            expect.objectContaining({ code: "WEB_FETCH_PROVIDER_INVALID" }),
          );
        } else {
          expect(snapshot.webTools.fetch.diagnostics).toEqual([]);
        }
        expect(snapshot.sourceConfig.plugins?.entries?.firecrawl?.config).toEqual(connection);
      },
    );
  },
);

function tavilyFixture() {
  const commandPath = path.join(tempDirs.make("openclaw-tavily-secret-"), "provider.sh");
  const config = asConfig({
    agents: { entries: { main: {} } },
    tools: { web: { search: { enabled: false } } },
    plugins: {
      entries: {
        tavily: { enabled: true, config: { webSearch: { apiKey: keyRef } } },
      },
    },
    secrets: {
      providers: {
        "tavily-vault": {
          source: "exec",
          command: commandPath,
          passEnv: ["PATH"],
          timeoutMs: 20_000,
          noOutputTimeoutMs: 20_000,
        },
      },
    },
  });
  return {
    writeProvider: (available: boolean) =>
      fs.writeFile(
        commandPath,
        available
          ? `#!/bin/sh\ncat >/dev/null\nprintf '%s' '${JSON.stringify({
              protocolVersion: 1,
              values: { [keyRef.id]: "resolved-tavily-key" },
            })}'`
          : "#!/bin/sh\nexit 1\n",
        { encoding: "utf8", mode: 0o700 },
      ),
    prepare: (allowUnavailableSecretOwners = false) =>
      prepareSecretsRuntimeSnapshot({
        config,
        env: { PATH: process.env.PATH ?? "", TAVILY_API_KEY: "ambient-must-not-be-used" },
        includeAuthStoreRefs: false,
        allowUnavailableSecretOwners,
        loadablePluginOrigins: origins,
      }),
  };
}

it.each([false, true])("isolates Tavily failure after activation: %s", async (reload) => {
  if (process.platform === "win32") {
    return;
  }
  const fixture = tavilyFixture();
  if (reload) {
    await fixture.writeProvider(true);
    const active = await fixture.prepare();
    activateSecretsRuntimeSnapshot(active);
  }
  await fixture.writeProvider(false);
  const snapshot = await fixture.prepare(true);
  expect(snapshot.config.plugins?.entries?.tavily?.config).toMatchObject({
    webSearch: { apiKey: keyRef },
  });
  expect(snapshot.degradedOwners).toMatchObject([{ degradationState: "cold" }]);
  activateSecretsRuntimeSnapshot(snapshot);
  expect(() => assertPluginCapabilitySecretAvailable(keyPath)).toThrow(
    expect.objectContaining({
      name: "SecretSurfaceUnavailableError",
      ownerKind: "capability",
      ownerId: keyPath,
    }),
  );
});
