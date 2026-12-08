import fs from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { upsertAuthProfileWithLockOrThrow } from "../../agents/auth-profiles/profiles.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { disconnectGatewayClient, startGatewayWithClient } from "../test-helpers.e2e.js";
import { MODELS_AUTH_INTEGRATION_ENV } from "../test-helpers.env.js";
type OrderReceipt = {
  profileIds: string[] | null;
  warning?: string;
  billingRouteWarnings?: string[];
};

it("reports billing changes when setting and clearing one agent's auth order", async () => {
  const state = await createOpenClawTestState({
    label: "models-auth-order-billing",
    env: {
      ...MODELS_AUTH_INTEGRATION_ENV,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
      GEMINI_API_KEY: undefined,
      GOOGLE_API_KEY: undefined,
    },
  });
  const token = "auth-order-gateway-fixture-token";
  const model = "google/gemini-3.5-flash-lite";
  const planProfileId = "google:1076915035";
  const keyProfileId = "google:manual";
  const cfg = {
    agents: {
      ownership: "explicit",
      entries: {
        main: { workspace: state.workspaceDir, model },
        secondary: { model },
      },
    },
    auth: {
      profiles: {
        [keyProfileId]: { provider: "google", mode: "api_key" },
        [planProfileId]: { provider: "google", mode: "oauth" },
      },
    },
    gateway: { mode: "local", auth: { mode: "token", token }, reload: { mode: "off" } },
    plugins: { allow: ["google"], entries: { google: { enabled: true } } },
    models: { catalogRefresh: { enabled: false } },
  } satisfies OpenClawConfig;
  vi.stubGlobal("fetch", async () => {
    throw new Error("HTTP disabled for isolated Gateway test");
  });
  try {
    await upsertAuthProfileWithLockOrThrow({
      profileId: planProfileId,
      credential: {
        provider: "google",
        type: "oauth",
        access: "synthetic-plan-access",
        refresh: "synthetic-plan-refresh",
        expires: Date.now() + 86_400_000,
        email: "synthetic@example.test",
        accountId: "1076915035",
        subscriptionType: "google-ai-ultra",
      },
    });
    await upsertAuthProfileWithLockOrThrow({
      profileId: keyProfileId,
      credential: { provider: "google", type: "api_key", key: "synthetic-api-key" },
    });
    const { client, server } = await startGatewayWithClient({
      cfg,
      configPath: state.configPath,
      token,
      scopes: ["operator.admin"],
    });
    try {
      await server.startupSettled;
      const request = { provider: "google", agentId: "main" };
      const profileIds = [keyProfileId, planProfileId];
      const ordered = await client.request<OrderReceipt>("models.authOrderSet", {
        ...request,
        profileIds,
      });
      const repeated = await client.request<OrderReceipt>("models.authOrderSet", {
        ...request,
        profileIds,
      });
      const cleared = await client.request<OrderReceipt>("models.authOrderSet", request);
      const persisted: OpenClawConfig = JSON.parse(await fs.readFile(state.configPath, "utf8"));
      const subscription = model + " via subscription/OAuth profile " + planProfileId;
      const metered = model + " via metered API-key profile " + keyProfileId;
      expect(ordered.profileIds).toEqual(profileIds);
      expect(cleared.profileIds).toBeNull();
      expect(persisted.auth?.order).toBeUndefined();
      expect(ordered.billingRouteWarnings ?? []).toContainEqual(
        expect.stringContaining(
          "Billing route changed for agents.entries.main.model.primary (agent main): " +
            subscription +
            " -> " +
            metered,
        ),
      );
      expect(cleared.billingRouteWarnings ?? []).toContainEqual(
        expect.stringContaining(
          "Billing route changed for agents.entries.main.model.primary (agent main): " +
            metered +
            " -> " +
            subscription,
        ),
      );
      for (const result of [ordered, cleared]) {
        expect(result.billingRouteWarnings?.join("\n")).not.toContain("agent secondary");
        expect(result.warning).toBeUndefined();
      }
      expect(repeated.billingRouteWarnings).toBeUndefined();
    } finally {
      await disconnectGatewayClient(client);
      await server.close({ reason: "Billing-route proof complete" });
    }
  } finally {
    vi.unstubAllGlobals();
    await state.cleanup();
  }
}, 120_000);
