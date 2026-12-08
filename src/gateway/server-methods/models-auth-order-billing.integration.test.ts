import fs from "node:fs/promises";
import { expect, it } from "vitest";
import { resolveSharedAuthStoreOwnership } from "../../agents/auth-profiles/path-resolve.js";
import { maybeMigrateAuthProfileJsonStoresToSqlite } from "../../commands/doctor-auth-flat-profiles.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { disconnectGatewayClient, startGatewayWithClient } from "../test-helpers.e2e.js";
import { MODELS_AUTH_INTEGRATION_ENV } from "../test-helpers.env.js";

type OrderReceipt = {
  profileIds: string[] | null;
  warning?: string;
  billingRouteWarnings?: string[];
};

it("reports billing changes for every agent that inherits the reordered store", async () => {
  const state = await createOpenClawTestState({
    label: "models-auth-order-billing",
    env: { ...MODELS_AUTH_INTEGRATION_ENV },
  });
  const token = "auth-order-gateway-fixture-token";
  const model = "fixture/model-a";
  const planProfileId = "fixture:plan";
  const keyProfileId = "fixture:key";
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
        [keyProfileId]: { provider: "fixture", mode: "api_key" },
        [planProfileId]: { provider: "fixture", mode: "token" },
      },
    },
    gateway: { mode: "local", auth: { mode: "token", token }, reload: { mode: "off" } },
    plugins: { enabled: false },
  } satisfies OpenClawConfig;
  try {
    // Model an upgraded install: Doctor imports main's legacy credentials into main's store,
    // which stays the shared legacy-main owner that `secondary` inherits, including its order.
    await state.writeJson("agents/main/agent/auth-profiles.json", {
      version: 1,
      profiles: {
        [planProfileId]: { type: "token", provider: "fixture", token: "synthetic-plan-token" },
        [keyProfileId]: { type: "api_key", provider: "fixture", key: "synthetic-metered-key" },
      },
    });
    await maybeMigrateAuthProfileJsonStoresToSqlite({
      cfg,
      prompter: { confirmAutoFix: async () => true },
      env: state.env,
    });
    expect(resolveSharedAuthStoreOwnership(state.env)).toEqual({ location: "legacy-main" });
    const { client, server } = await startGatewayWithClient({
      cfg,
      configPath: state.configPath,
      token,
      scopes: ["operator.admin"],
    });
    try {
      await server.startupSettled;
      const request = { provider: "fixture", agentId: "main" };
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
      const subscription = `${model} via subscription/OAuth profile ${planProfileId}`;
      const metered = `${model} via metered API-key profile ${keyProfileId}`;
      const moved = (from: string, to: string) =>
        ["main", "secondary"].map((agent) =>
          expect.stringContaining(
            `agents.entries.${agent}.model.primary (agent ${agent}): ${from} -> ${to}`,
          ),
        );
      expect(ordered.profileIds).toEqual(profileIds);
      expect(cleared.profileIds).toBeNull();
      expect(persisted.auth?.order).toBeUndefined();
      expect(ordered.billingRouteWarnings).toEqual(
        expect.arrayContaining(moved(subscription, metered)),
      );
      expect(cleared.billingRouteWarnings).toEqual(
        expect.arrayContaining(moved(metered, subscription)),
      );
      expect(ordered.warning).toBeUndefined();
      expect(cleared.warning).toBeUndefined();
      expect(repeated.billingRouteWarnings).toBeUndefined();
    } finally {
      await disconnectGatewayClient(client);
      await server.close({ reason: "Billing-route proof complete" });
    }
  } finally {
    await state.cleanup();
  }
});
