import { describe, expect, it } from "vitest";
import { listModels } from "../gateway/server-methods/models-list-result.openai-routes.test-support.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import {
  createFailedOAuthRefreshFence,
  createOAuthRefreshFence,
} from "./auth-profiles/oauth-refresh-marker.js";
import { routeResolverFactory, subscriptionRoute } from "./model-auth-availability.test-support.js";
import {
  apiKey,
  authStore,
  harnessRegistry,
  oauth,
  row as model,
} from "./model-catalog-fixtures.test-support.js";

describe("catalog OAuth grants", () => {
  it.each(["google", "openai", "xai", "github-copilot"])(
    "lists expired-access %s models without loading the refresh runtime",
    async (provider) => {
      const entry = model(provider, provider === "google" ? "gemini-4-neon" : "chat-model");
      const result = await listModels({
        cfg: { agents: { defaults: { modelPolicy: { allow: [`${provider}/*`] } } } },
        catalog: [entry],
        catalogComplete: true,
        includeDefaultModels: false,
        view: "default",
        routeResolverFactory: routeResolverFactory({
          kind: "routes",
          defaultRuntimeId: "openclaw",
          routes: [subscriptionRoute],
        }),
        metadataSnapshot: createPluginMetadataSnapshotFixture({
          plugins: [{ id: provider, providers: [provider] }],
        }),
        pluginRegistry: harnessRegistry("openclaw"),
        preparedAuthStore: authStore({
          [`${provider}:user`]: {
            ...oauth(provider, Date.now() - 60_000),
            refreshExpiresAt: Date.now() + 3_600_000,
          },
        }),
      });

      expect(result.models).toContainEqual(
        expect.objectContaining({ provider, id: entry.id, available: true }),
      );
    },
  );

  it.each(["ended-grant", "failed-refresh", "failed-api-key"] as const)(
    "retains only OAuth sign-in failures (%s)",
    async (state) => {
      const credential = {
        ...oauth("google", Date.now() + 3_600_000),
        refreshExpiresAt: state === "ended-grant" ? 1 : Date.now() + 3_600_000,
      };
      const result = await listModels({
        cfg: { agents: { defaults: { modelPolicy: { allow: ["google/*"] } } } },
        catalog: [
          model("google", state === "failed-api-key" ? "gemini-2.5-flash" : "gemini-4-neon"),
        ],
        catalogComplete: true,
        includeDefaultModels: false,
        view: "default",
        routeResolverFactory: routeResolverFactory(null),
        metadataSnapshot: createPluginMetadataSnapshotFixture({
          plugins: [{ id: "google", providers: ["google"] }],
        }),
        pluginRegistry: harnessRegistry("openclaw"),
        preparedAuthStore: authStore({
          "google:user":
            state === "failed-api-key"
              ? apiKey("google", "")
              : state === "failed-refresh"
                ? createFailedOAuthRefreshFence(
                    createOAuthRefreshFence({ profileId: "google:user", credential }),
                  )
                : credential,
        }),
      });

      if (state === "failed-api-key") {
        expect(result.models).toEqual([]);
        return;
      }

      expect(result.models).toContainEqual(
        expect.objectContaining({
          provider: "google",
          id: "gemini-4-neon",
          available: false,
          unavailableReason: "auth-failed",
        }),
      );
    },
  );
});
