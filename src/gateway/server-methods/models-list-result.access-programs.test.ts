import { expect, it } from "vitest";
import {
  dualRoutes,
  mockRouteResolverFactory,
  platformRoute,
  routeResolverFactory,
  subscriptionRoute,
} from "../../agents/model-auth-availability.test-support.js";
import { getPreparedModelRuntimeAuthMaterializations } from "../../agents/prepared-model-runtime-auth.js";
import { createCatalogAttemptReporter } from "../../agents/prepared-model-runtime.publication-events.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { WITHOUT_OPENAI_ENV_AUTH } from "../test-helpers.env.js";
import { createChatMetadataOwner } from "./chat-metadata-runtime.test-support.js";
import { prepareModelsListResult } from "./models-list-result.js";
import { listModels } from "./models-list-result.openai-routes.test-support.js";

it("publishes only explicit access metadata for the selected account, model and runtime", async () => {
  await withOpenClawTestState(
    {
      layout: "state-only",
      prefix: "access-catalog-",
      agentEnv: "main",
      env: WITHOUT_OPENAI_ENV_AUTH,
    },
    async (state) => {
      const id = "synthetic-access-model";
      const catalog = [{ id, name: id, provider: "openai", ...subscriptionRoute }];
      const profiles = {
        "openai:a": { type: "token" as const, provider: "openai", token: "synthetic-a" },
        "openai:b": { type: "token" as const, provider: "openai", token: "synthetic-b" },
      };
      const read = async (account: string, runtime = "openclaw") => {
        const result = await listModels({
          agentDir: state.agentDir("main"),
          workspaceDir: state.workspaceDir,
          cfg: {
            auth: { order: { openai: [account] } },
            agents: {
              defaults: {
                model: "openai/" + id,
                params: { accessPrograms: { cyber: "daybreak_blue" } },
                models: { ["openai/" + id]: { agentRuntime: { id: runtime } } },
              },
            },
          },
          catalog,
          preparedOnly: true,
          includeDefaultModels: false,
          preparedAuthStore: { version: 1, profiles },
          routeResolverFactory: routeResolverFactory(dualRoutes),
          catalogDiagnostics: {
            providerOutcomes: [
              {
                provider: "openai",
                profileId: "openai:a",
                status: "ready",
                modelAccessPrograms: [
                  {
                    modelId: id,
                    runtimeId: "openclaw",
                    api: subscriptionRoute.api,
                    baseUrl: subscriptionRoute.baseUrl,
                    cyber: ["standard", "daybreak_blue"],
                  },
                ],
              },
            ],
          },
        });
        return result.models.find((model) => model.id === id);
      };
      expect(await read("openai:a")).toMatchObject({
        availableAccessPrograms: { cyber: ["standard", "daybreak_blue"] },
        cyberAccessProgramDefault: "daybreak_blue",
      });
      const otherAccount = await read("openai:b");
      expect(otherAccount).not.toHaveProperty("availableAccessPrograms");
      expect(otherAccount).toHaveProperty("cyberAccessProgramDefault", "daybreak_blue");
      const native = await read("openai:a", "codex");
      expect(native).not.toHaveProperty("availableAccessPrograms");
      expect(native).toHaveProperty("cyberAccessProgramDefault", "daybreak_blue");
    },
  );
});

it("publishes configured-key access without borrowing a saved account's grants", async () => {
  await withOpenClawTestState(
    {
      layout: "state-only",
      prefix: "direct-access-catalog-",
      agentEnv: "main",
      env: WITHOUT_OPENAI_ENV_AUTH,
    },
    async (state) => {
      const id = "synthetic-access-model";
      const read = async (profileId?: string) =>
        listModels({
          agentDir: state.agentDir("main"),
          workspaceDir: state.workspaceDir,
          cfg: {
            agents: {
              defaults: {
                model: "openai/" + id,
                models: { ["openai/" + id]: { agentRuntime: { id: "openclaw" } } },
              },
            },
            models: {
              providers: {
                openai: {
                  ...platformRoute,
                  auth: "api-key",
                  apiKey: "synthetic-direct",
                  models: [],
                },
              },
            },
          },
          catalog: [{ id, name: id, provider: "openai", ...platformRoute }],
          preparedOnly: true,
          includeDefaultModels: false,
          preparedAuthStore: { version: 1, profiles: {} },
          routeResolverFactory: routeResolverFactory(dualRoutes),
          catalogDiagnostics: {
            providerOutcomes: [
              {
                provider: "openai",
                profileId,
                status: "ready",
                modelAccessPrograms: [
                  {
                    modelId: id,
                    runtimeId: "openclaw",
                    api: platformRoute.api,
                    baseUrl: platformRoute.baseUrl,
                    cyber: ["standard", "daybreak_blue"],
                  },
                ],
              },
            ],
          },
        });
      expect((await read()).models.find((model) => model.id === id)).toMatchObject({
        availableAccessPrograms: { cyber: ["standard", "daybreak_blue"] },
      });
      expect(
        (await read("openai:other")).models.find((model) => model.id === id),
      ).not.toHaveProperty("availableAccessPrograms");
    },
  );
});

it("keeps a prepared list's access grants in step with refresh failures and recovery", async () => {
  await withOpenClawTestState(
    {
      layout: "state-only",
      prefix: "access-refresh-catalog-",
      agentEnv: "main",
      env: WITHOUT_OPENAI_ENV_AUTH,
    },
    async () => {
      const id = "synthetic-access-model";
      const catalog = [{ id, name: id, provider: "openai", ...subscriptionRoute }];
      const config = {
        auth: { order: { openai: ["openai:prepared"] } },
        agents: {
          defaults: {
            model: "openai/" + id,
            models: { ["openai/" + id]: { agentRuntime: { id: "openclaw" } } },
          },
        },
      };
      const credential = {
        type: "oauth" as const,
        access: "synthetic-access",
        refresh: "synthetic-refresh",
        expires: Date.now() + 30 * 60_000,
      };
      const owner = createChatMetadataOwner(config, id, { openai: credential });
      const reporter = createCatalogAttemptReporter(
        {},
        { key: "synthetic", pluginFingerprint: "synthetic", credentials: {} },
        () => true,
      );
      mockRouteResolverFactory(routeResolverFactory(dualRoutes));
      // Chat metadata caches this reader and calls read() again as acquisition moves on.
      const prepared = await prepareModelsListResult({
        source: {
          kind: "published",
          owner: {
            ...owner,
            catalogOwner: owner.catalogOwner!,
            agentId: "main",
            workspaceDir: owner.catalogOwner!.workspaceDir,
            authStore: {
              version: 1,
              profiles: { "openai:prepared": { ...credential, provider: "openai" } },
            },
            authMaterializations: getPreparedModelRuntimeAuthMaterializations(owner),
            modelCatalog: reporter.withRefreshStatus({
              entries: catalog,
              routeVariants: catalog,
              providerOutcomes: [
                {
                  provider: "openai",
                  profileId: "openai:prepared",
                  status: "ready",
                  modelAccessPrograms: [
                    {
                      modelId: id,
                      runtimeId: "openclaw",
                      api: subscriptionRoute.api,
                      baseUrl: subscriptionRoute.baseUrl,
                      cyber: ["standard", "daybreak_blue"],
                    },
                  ],
                },
              ],
            }),
          },
        },
        agentId: "main",
        params: { view: "all", includeDefaultModels: false },
        preloadedOnly: true,
      });
      const programs = () =>
        prepared.read().models.find((model) => model.id === id)?.availableAccessPrograms;
      const granted = { cyber: ["standard", "daybreak_blue"] };
      expect(programs()).toEqual(granted);
      // Another provider's failure leaves this account's grant intact.
      reporter.failed(new Error("synthetic"), ["anthropic"]);
      expect(programs()).toEqual(granted);
      // This provider's own failure withdraws it until its refresh recovers.
      reporter.failed(new Error("synthetic"), ["openai"]);
      expect(programs()).toBeUndefined();
      reporter.published(["openai", "anthropic"], "provider");
      expect(programs()).toEqual(granted);
    },
  );
});
