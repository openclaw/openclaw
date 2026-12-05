import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { expect, it } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadPluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { isPendingOAuthRefreshFence } from "./auth-profiles/oauth-refresh-marker.js";
import { prepareSharedAuthStoreOwnership } from "./auth-profiles/path-resolve.js";
import { loadPersistedAuthProfileStore } from "./auth-profiles/persisted.js";
import { apiKey as fixtureApiKey, oauth } from "./model-catalog-fixtures.test-support.js";
import { createPreparedModelCatalogWorkerInput } from "./prepared-model-catalog-worker.js";
import {
  catalogEntry,
  makeCatalogAgentFacts,
  PROVIDER_ID,
  writeFixtureFiles,
} from "./prepared-model-catalog-worker.test-support.js";
import { withHeldCatalogOAuthRefresh } from "./test-helpers/prepared-model-catalog-oauth-fixture.js";
import {
  catalogTask,
  usePreparedCatalogWorkerFixtures,
} from "./test-helpers/prepared-model-catalog-worker-fixture.js";

const { makeTempDir, createCatalogPool } = usePreparedCatalogWorkerFixtures();
const profileId = `${PROVIDER_ID}:oauth`;

it("rotates expiring local OAuth on a warm descriptor-only catalog worker", async ({ signal }) => {
  await using resources = new AsyncDisposableStack();
  const bundledRoot = makeTempDir("openclaw-oauth-catalog-bundled-");
  const state = await createOpenClawTestState({
    label: "catalog-descriptor-oauth",
    env: {
      OPENCLAW_BUNDLED_PLUGINS_DIR: bundledRoot,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0",
      OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
    },
  });
  resources.defer(state.cleanup);
  const { env, workspaceDir } = state;
  const agentId = "catalog-agent";
  const agentDir = state.agentDir(agentId);
  const key = fixtureApiKey(PROVIDER_ID);
  const keyId = `${PROVIDER_ID}:key`;
  const original = { ...oauth(PROVIDER_ID, Date.now() + 3_600_000), accountId: "fixture-account" };
  const rotated = {
    ...original,
    access: "rotated-access-not-real",
    refresh: "rotated-refresh-not-real",
  };
  const modelsByBearer = new Map([
    [`Bearer ${key.key}`, "api-key-model"],
    [`Bearer ${original.access}`, "original-oauth-model"],
    [`Bearer ${rotated.access}`, "rotated-oauth-model"],
  ]);
  const server = await reserveTestPortListener({
    offsets: [0],
    signal,
    createListener: () =>
      createServer((request, response) => {
        const id = modelsByBearer.get(request.headers.authorization ?? "");
        if (!id) {
          response.writeHead(401).end();
          return;
        }
        response.end(JSON.stringify([{ id, name: id }]));
      }),
  });
  resources.defer(() => server.claim.release());
  resources.defer(async () => {
    server.listener.closeAllConnections();
    await server.releaseListener();
  });
  const baseUrl = `http://127.0.0.1:${server.claim.port}/v1`;
  const registration = state.path("full-registration");
  const pluginDir = path.join(bundledRoot, PROVIDER_ID);
  fs.mkdirSync(pluginDir);
  writeFixtureFiles(pluginDir, {
    "package.json": {
      name: PROVIDER_ID,
      version: "1.0.0",
      openclaw: { extensions: ["./index.cjs"] },
    },
    "openclaw.plugin.json": {
      id: PROVIDER_ID,
      providers: [PROVIDER_ID],
      providerCatalogEntry: "./discovery.cjs",
      providerEndpoints: [{ endpointClass: "fixture", hosts: ["127.0.0.1"] }],
      modelCatalog: { discovery: { [PROVIDER_ID]: "refreshable" } },
      configSchema: { type: "object", additionalProperties: false },
    },
    "discovery.cjs": `module.exports = { id: ${JSON.stringify(PROVIDER_ID)}, label: "OAuth fixture",
  hookAliases: ["fixture-hook-alias"],
  auth: [{ id: "oauth", kind: "oauth", label: "OAuth", run: async () => ({ profiles: [] }) }],
  catalog: { async run(ctx) {
    const { discoveryApiKey } = ctx.resolveProviderAuth(${JSON.stringify(PROVIDER_ID)});
    const response = await fetch(${JSON.stringify(baseUrl + "/models")}, {
      headers: { authorization: "Bearer " + discoveryApiKey }
    });
    if (!response.ok) throw new Error("Catalog credential was rejected");
    return { provider: { api: "openai-completions", baseUrl: ${JSON.stringify(baseUrl)}, models: await response.json() } };
  } } };`,
    "index.cjs": `module.exports = { id: ${JSON.stringify(PROVIDER_ID)}, register(api) {
  require("node:fs").writeFileSync(${JSON.stringify(registration)}, "registered");
  api.registerProvider({ ...require("./discovery.cjs"), async refreshOAuth(credential) {
    if (credential.refresh !== ${JSON.stringify(original.refresh)}) throw new Error("Unexpected grant");
    return ${JSON.stringify(rotated)};
  } });
} };`,
  });
  await prepareSharedAuthStoreOwnership(env);
  const makeTask = (mode: "replace" | "merge") => {
    const config: OpenClawConfig = {
      models:
        mode === "replace"
          ? { mode }
          : { mode, providers: { [PROVIDER_ID]: { baseUrl: "   ", models: [] } } },
      plugins: { allow: [PROVIDER_ID], entries: { [PROVIDER_ID]: { enabled: true } } },
    };
    const task = catalogTask(
      createPreparedModelCatalogWorkerInput({
        agentFacts: makeCatalogAgentFacts({ agentId, agentDir, workspaceDir, config, env }),
        pluginMetadataSnapshot: loadPluginMetadataSnapshot({ config, env, workspaceDir }),
      }),
    );
    task.request = { ...task.request, kind: "catalog", providerIds: [PROVIDER_ID], refresh: true };
    return task;
  };
  const pool = createCatalogPool(env);
  resources.defer(() => pool.close());
  const discover = async (
    task: ReturnType<typeof catalogTask>,
    selected: string,
    expires: number,
    modelId?: string,
  ) => {
    await state.writeAuthProfiles(
      {
        version: 1,
        profiles: { [keyId]: key, [profileId]: { ...original, expires } },
        order: { [PROVIDER_ID]: [selected] },
      },
      agentId,
    );
    const result = await pool.run(task, { signal, timeoutMs: 30_000 });
    expect(result).toMatchObject({
      status: "ok",
      kind: "catalog",
      ...(modelId === "rotated-oauth-model" ? { oauthRefreshProviders: [PROVIDER_ID] } : {}),
      ...(modelId
        ? { snapshot: { entries: expect.arrayContaining([catalogEntry(modelId)]) } }
        : {}),
    });
  };
  await discover(makeTask("replace"), profileId, Date.now() + 120_000);
  const task = makeTask("merge");
  await discover(
    { ...task, request: { ...task.request, providerIds: ["fixture-hook-alias"] } },
    profileId,
    Date.now() + 120_000,
  );
  await discover(task, keyId, Date.now() + 120_000, "api-key-model");
  await discover(task, profileId, original.expires, "original-oauth-model");
  expect
    .soft(fs.existsSync(registration), "only a live catalog needing renewal loads the plugin")
    .toBe(false);
  // Keep the prepared context warm; only the selected credential expiry in the local store changes.
  await discover(task, profileId, Date.now() + 120_000, "rotated-oauth-model");
  expect(loadPersistedAuthProfileStore(agentDir)?.profiles[profileId]).toEqual(rotated);
  expect(pool.getSnapshot().workersCreated).toBe(1);
}, 60_000);

it.for(["empty", "matching"] as const)(
  "refreshes shared OAuth from a real catalog worker with %s historical peers and empty agent databases",
  async (peers, { signal }) => {
    await withHeldCatalogOAuthRefresh(
      { makeTempDir, signal, sharedStatePeers: peers },
      async (fixture) => {
        await withinTest(fixture.waitForRefresh(), signal);
        const ownerFence = fixture.readCredential();
        expect(ownerFence?.type === "oauth" && isPendingOAuthRefreshFence(ownerFence)).toBe(true);
        if (peers === "matching") {
          expect(fixture.readPeerStore()?.profiles[profileId]).toEqual(ownerFence);
        }
        expect(fixture.readEmptyStore()).toBeNull();
        expect(fixture.refreshCalls()).toBe(1);

        expect(fixture.discoveryStarted()).toBe(true);
        fixture.releaseResponse();
        const result = await withinTest(fixture.pending, signal);
        expect(result.status).toBe("ok");
        if (result.status !== "ok" || result.kind !== "catalog") {
          throw new Error("Expected the real worker to finish catalog discovery");
        }
        expect(result.snapshot.entries).toContainEqual(
          expect.objectContaining({ provider: PROVIDER_ID, id: "oauth-model" }),
        );
        expect(fixture.readCredential()).toEqual(fixture.rotated);
        expect(result.authCredentials).toContainEqual(
          expect.objectContaining({
            facts: new Map([
              [
                "store",
                {
                  kind: "postimage",
                  value: expect.objectContaining({ profiles: { [profileId]: fixture.rotated } }),
                },
              ],
            ]),
          }),
        );
        // The shared owner supplies the rotated credential; historical local copies are removed.
        expect(fixture.readPeerStore()?.profiles[profileId]).toBeUndefined();
        expect(fixture.readEmptyStore()).toBeNull();
        expect(fixture.refreshCalls()).toBe(1);
      },
    );
  },
);

it("rolls back shared and historical OAuth claims when a later peer blocks catalog refresh admission", async ({
  signal,
}) => {
  await withHeldCatalogOAuthRefresh(
    { makeTempDir, signal, sharedStatePeers: "conflicting" },
    async (fixture) => {
      const result = await withinTest(fixture.pending, signal);
      expect(fixture.discoveryStarted()).toBe(true);
      expect(fixture.readRefreshFailure()).toContain("already claimed by another owner");
      if (result.status === "ok" && result.kind === "catalog") {
        expect(result.snapshot.entries).not.toContainEqual(
          expect.objectContaining({ provider: PROVIDER_ID, id: "oauth-model" }),
        );
      } else if (result.status === "failed") {
        expect(result.error).toMatch(/historical OAuth refresh peer|already claimed/);
      }
      expect(fixture.refreshCalls()).toBe(0);
      expect(fixture.readCredential()).toEqual(fixture.original);
      expect(fixture.readPeerStore()?.profiles[profileId]).toEqual(fixture.original);
      expect(fixture.readEmptyStore()).toBeNull();
      expect(fixture.readConflictingCredential()).toEqual(fixture.conflictingFence);
      expect(result.authCredentials).toContainEqual(
        expect.objectContaining({
          facts: new Map([
            [
              "store",
              {
                kind: "postimage",
                value: expect.objectContaining({ profiles: { [profileId]: fixture.original } }),
              },
            ],
          ]),
        }),
      );
    },
  );
});
