import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { harnessRegistry } from "../../agents/model-catalog-fixtures.test-support.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import { createModelRuntimeChoiceOwnerFixture } from "../../agents/model-runtime-choice.test-support.js";
import * as catalog from "../../agents/prepared-model-catalog.js";
import { bindPreparedModelRuntimeAuth } from "../../agents/prepared-model-runtime-auth.js";
import { recordPreparedModelCatalogReplacement } from "../../agents/prepared-model-runtime.lifecycle.js";
import * as selection from "../../auto-reply/reply/model-runtime-normalization.js";
import { getRuntimeConfig } from "../../config/config.js";
import { loadSessionEntryReadOnly } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { extractFirstTextBlock } from "../../shared/chat-message-content.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { disconnectGatewayClient, startGatewayWithClient } from "../test-helpers.e2e.js";
import { createGatewayBackgroundTestEnv } from "../test-helpers.env.js";

type ChatPayload = { runId: string; state: string; message?: unknown; errorMessage?: string };

it(
  "keeps an explicit Codex /model selection across equivalent catalog publication",
  { timeout: 120_000 },
  async () => {
    const token = randomUUID();
    const state = await createOpenClawTestState({
      label: "catalog-refresh-command-209617",
      env: {
        ...createGatewayBackgroundTestEnv(token),
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_GATEWAY_TOKEN: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      },
    });
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => state.cleanup());
    const storePath = state.statePath("proof-sessions.json");
    expect(storePath).toContain("catalog-refresh-command-209617");
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          workspace: state.workspaceDir,
          skipBootstrap: true,
          model: "openai/initial-model",
        },
      },
      session: { store: storePath },
      models: {
        catalogRefresh: { enabled: false },
        providers: {
          openai: {
            api: "openai-completions",
            apiKey: "synthetic-catalog-proof",
            baseUrl: "http://127.0.0.1:1/v1",
            models: ["initial-model", "gpt-5.5"].map((id) => ({ id, name: id, input: ["text"] })),
          },
        },
      },
      plugins: { enabled: false },
      update: { checkOnStart: false },
      gateway: { mode: "local", auth: { mode: "token", token }, controlUi: { enabled: false } },
    };
    const events: ChatPayload[] = [];
    const gateway = await startGatewayWithClient({
      cfg,
      token,
      configPath: state.configPath,
      scopes: ["operator.admin", "operator.read", "operator.write"],
      onEvent: (event) => {
        if (event.event === "chat") {
          events.push(event.payload as ChatPayload);
        }
      },
    });
    cleanup.defer(async () => {
      try {
        await disconnectGatewayClient(gateway.client);
      } finally {
        await gateway.server.close({ reason: "catalog race proof complete" });
      }
    });
    await gateway.server.startupSettled;
    const client = gateway.client;
    const sessionKey = "agent:main:main";
    await client.request("sessions.create", { key: sessionKey, agentId: "main" });
    const scope = { sessionKey, storePath };
    const initial = loadSessionEntryReadOnly(scope);
    expect(initial?.agentRuntimeOverride).toBeUndefined();

    // Only the catalog and refresh timing are synthetic. No live auth or model invocation.
    const route: ModelCatalogEntry = {
      provider: "openai",
      id: "gpt-5.5",
      name: "Codex fixture",
      nativeRuntime: "codex",
    };
    const registry = harnessRegistry("codex", {
      authBootstrap: "harness",
      executionEnvironment: "host-only",
      supports: ({ modelId }) => ({ supported: modelId === route.id }),
      readModelCatalogReadiness: () => ({ accountType: "oauth", authMode: "oauth" }),
    });
    // The configured loopback endpoint is only for Gateway bootstrap; the
    // substituted catalog publishes a native Codex route without an endpoint override.
    const currentConfig: OpenClawConfig = {
      ...getRuntimeConfig(),
      models: { catalogRefresh: { enabled: false } },
      plugins: { entries: { codex: { enabled: true } } },
    };
    let oldCurrent = true;
    const makeOwner = (row: ModelCatalogEntry, isCurrent?: () => boolean) => {
      const owner = createModelRuntimeChoiceOwnerFixture(currentConfig, isCurrent, {
        pluginRegistry: registry,
        modelCatalog: { entries: [row], routeVariants: [row] },
      });
      bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
      return owner;
    };
    const old = makeOwner(route, () => oldCurrent);
    const next = makeOwner({ ...route, name: "Codex fixture after refresh" });
    let owner = old;
    const getOwner = vi
      .spyOn(catalog, "getPublishedPreparedModelCatalogOwnerSnapshot")
      .mockImplementation(() => owner);
    const originalPrepare = selection.prepareModelSelectionRuntime;
    let preparations = 0;
    const prep = vi
      .spyOn(selection, "prepareModelSelectionRuntime")
      .mockImplementation(async (params) => {
        const prepared = await originalPrepare(params);
        if (params.rawRuntime === "codex" && params.model === route.id) {
          preparations += 1;
          if (preparations === 1) {
            expect(
              prepared,
              prepared.status === "rejected" ? prepared.message : undefined,
            ).toMatchObject({ status: "ready" });
            recordPreparedModelCatalogReplacement(old, next);
            owner = next;
            oldCurrent = false;
          }
        }
        return prepared;
      });
    cleanup.defer(() => {
      prep.mockRestore();
      getOwner.mockRestore();
    });

    const { runId } = await client.request<{ runId: string }>("chat.send", {
      sessionKey,
      message: "/model openai/gpt-5.5 --runtime codex",
      idempotencyKey: randomUUID(),
    });
    const run = await client.request("agent.wait", { runId, timeoutMs: 60_000 });
    console.info("MODEL-CATALOG-RACE-TERMINAL", JSON.stringify({ run, preparations, events }));
    expect(run).toMatchObject({ status: "ok" });
    await expect
      .poll(() => events.find((event) => event.runId === runId && event.state === "final"), {
        timeout: 15_000,
      })
      .toBeDefined();
    const terminal = events.find((event) => event.runId === runId && event.state === "final");
    const response = extractFirstTextBlock(terminal?.message);
    const persisted = loadSessionEntryReadOnly(scope);
    const observed = {
      response,
      preparations,
      model: persisted?.modelOverride,
      runtime: persisted?.agentRuntimeOverride,
    };
    console.info("MODEL-CATALOG-RACE", JSON.stringify(observed));
    expect(observed, JSON.stringify(observed)).toMatchObject({
      response: expect.stringContaining("Model set to"),
      preparations: 2,
      model: "gpt-5.5",
      runtime: "codex",
    });
  },
);
