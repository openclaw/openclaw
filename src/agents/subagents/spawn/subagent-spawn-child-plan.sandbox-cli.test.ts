import "./subagent-spawn-model.mocks.shared.js";

// oxfmt-ignore
import { installSpawnAuthorityFixture } from "./subagent-spawn.authority.test-support.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRuntimeConfig } from "../../../config/config.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { LegacyContextEngine } from "../../../context-engine/legacy.js";
import { testing as cliBackendsTesting } from "../../cli-backends.test-support.js";
import { buildDefaultTestCliBackend } from "../../cli-runner.test-helpers.js";
import { harnessRegistry } from "../../model-catalog-fixtures.test-support.js";
import { createModelRuntimeChoiceOwnerFixture } from "../../model-runtime-choice.test-support.js";
import { createParticipationTestAuthority } from "../../participation-ceiling.test-support.js";
import * as preparedCatalog from "../../prepared-model-catalog.js";
import { maybeSpawnVisibleSession } from "../../tools/sessions-spawn-visible.js";
import { resolveSubagentChildPlan } from "./subagent-spawn-child-plan.js";
import { resolveSubagentSpawnRequest } from "./subagent-spawn-request.js";
import * as spawnRuntime from "./subagent-spawn.runtime.js";
import { testing as spawnTesting } from "./subagent-spawn.test-support.js";

const fixture = installSpawnAuthorityFixture();

function useInProcessSpawns() {
  spawnTesting.setDepsForTest({
    hasInProcessGatewayContext: () => true,
    resolveContextEngine: async () => new LegacyContextEngine(),
    dispatchGatewayMethodInProcess: async (method: string) => {
      throw new Error(`Unexpected spawn RPC ${method}`);
    },
  });
}

describe("subagent spawn sandbox-CLI admission", () => {
  beforeEach(() => {
    cliBackendsTesting.setDepsForTest({
      resolveRuntimeCliBackends: (() => [buildDefaultTestCliBackend()]) as never,
    });
  });

  afterEach(() => {
    cliBackendsTesting.resetDepsForTest();
  });

  async function configureSpawnConfig(params: {
    sandboxMode?: "off" | "all";
    childModel?: string;
    visibleWorker?: boolean;
  }) {
    const stateDir = fixture.stateDir;
    const defaults = { workspace: stateDir, model: { primary: "openai/gpt-5.4" } };
    const sandbox = params.sandboxMode ? { sandbox: { mode: params.sandboxMode } } : {};
    const cfg: OpenClawConfig = {
      logging: { audit: { enabled: false } },
      tools: { swarm: { enabled: true, maxConcurrent: 1 } },
      agents: {
        defaults: { ...defaults, ...sandbox },
        entries: {
          main: {
            workspace: stateDir,
            ...sandbox,
            subagents: params.visibleWorker
              ? { allowAgents: ["worker"] }
              : params.childModel
                ? { model: params.childModel }
                : undefined,
          },
          ...(params.visibleWorker
            ? {
                worker: {
                  workspace: stateDir,
                  sandbox: { mode: "all" as const },
                  subagents: { model: "test-cli/haiku" },
                },
              }
            : {}),
        },
        ...(params.visibleWorker ? { ownership: "explicit" as const } : {}),
      },
    };
    await fixture.configure(cfg);
  }

  async function checkChildPlan(
    params: {
      childModel?: string;
      sandboxMode?: "off" | "all";
      sandbox?: "inherit" | "require";
    },
    check: (plan: Awaited<ReturnType<typeof resolveSubagentChildPlan>>) => void,
  ) {
    await configureSpawnConfig(params);
    await fixture.writeSession(fixture.parentSessionKey, "sandbox-cli-requester");
    const request = { task: "delegated containment work", context: "isolated" as const };
    const ctx = { agentSessionKey: fixture.parentSessionKey };
    const preparation = await resolveSubagentSpawnRequest(request, ctx);
    if (!preparation.ok) {
      throw new Error(JSON.stringify(preparation.result));
    }
    try {
      check(
        await resolveSubagentChildPlan({
          ...preparation.resolved,
          request,
          ctx,
          sandboxMode: params.sandbox ?? "require",
          swarmEnabled: false,
        }),
      );
    } finally {
      preparation.resolved.admissionReservation?.release();
    }
  }

  it("rejects a sandbox-classified child whose resolved model runs on a host CLI backend", async () => {
    await checkChildPlan({ childModel: "test-cli/haiku", sandboxMode: "all" }, (plan) => {
      expect(plan).toMatchObject({ ok: false, result: { status: "forbidden" } });
      if (plan.ok) {
        throw new Error("Expected the sandboxed CLI child to be rejected");
      }
      expect(plan.result.error).toContain("test-cli");
      expect(plan.result.error).toContain("cannot honor the sandbox");
    });
  });

  it.each([
    {
      sandboxMode: "all",
      sandbox: "require",
      childModel: undefined,
      model: "openai/gpt-5.4",
      runtime: "openclaw",
    },
    {
      sandboxMode: undefined,
      sandbox: "inherit",
      childModel: "test-cli/haiku",
      model: "test-cli/haiku",
      runtime: "test-cli",
    },
  ] as const)("admits $model with sandbox=$sandboxMode", async ({ model, runtime, ...params }) => {
    await checkChildPlan(params, (plan) => {
      if (!plan.ok) {
        throw new Error(JSON.stringify(plan.result));
      }
      expect(plan.resolved).toMatchObject({
        childRuntimeSandboxed: params.sandboxMode === "all",
        resolvedModelMetadata: {
          resolvedProvider: params.sandboxMode === "all" ? "openai" : "test-cli",
          resolvedModel: model,
        },
        acceptedModelFields: { resolvedRuntime: runtime },
      });
    });
  });

  it("names the API-key billing route on the spawn receipt", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-anthropic-key");
    try {
      await checkChildPlan(
        { childModel: "anthropic/claude-opus-4-6", sandbox: "inherit" },
        (plan) => {
          if (!plan.ok) {
            throw new Error(JSON.stringify(plan.result));
          }
          expect(plan.resolved.acceptedModelFields).toMatchObject({
            resolvedModel: "anthropic/claude-opus-4-6",
            resolvedRuntime: "openclaw",
            resolvedAuth: "api-key",
          });
        },
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects a sandbox-classified visible child whose model runs on a host CLI backend", async () => {
    useInProcessSpawns();
    await configureSpawnConfig({ visibleWorker: true });
    const controllerKey = "agent:main:dashboard:controller";
    await fixture.writeSession(controllerKey, "controller-session");
    const callGateway = vi.fn(async () => {
      throw new Error("sessions.create must not run for a CLI-backed sandboxed child");
    });
    const result = await maybeSpawnVisibleSession({
      raw: { visible: true },
      requestedAgentId: "worker",
      task: "visible delegated containment work",
      label: "",
      runtime: "subagent",
      sandbox: "require",
      expectsCompletionMessage: true,
      options: {
        agentSessionKey: controllerKey,
        config: getRuntimeConfig(),
        callGateway: callGateway as never,
      },
    });
    expect(result).toMatchObject({ status: "forbidden" });
    expect((result as { error?: string }).error).toContain("test-cli");
    expect((result as { error?: string }).error).toContain("cannot honor the sandbox");
    expect(callGateway).not.toHaveBeenCalled();
  });
});

describe("cold native spawn admission", () => {
  const provider = "private-native";
  const model = `${provider}/unlisted`;
  const fallback = "fixture-api/fallback";
  const loadModelCatalog = vi.fn(async () => {
    throw new Error("Native discovery must not start");
  });

  async function setup({
    sandbox,
    useFallback = false,
  }: {
    sandbox: boolean;
    useFallback?: boolean;
  }) {
    loadModelCatalog.mockClear();
    const workspace = fixture.stateDir;
    const sessionKey = "agent:main:dashboard:controller";
    await fixture.configure({
      logging: { audit: { enabled: false } },
      tools: { swarm: { enabled: true, maxConcurrent: 1 } },
      models: {
        providers: {
          "fixture-api": {
            api: "openai-completions",
            apiKey: "synthetic-key",
            baseUrl: "https://fallback.example.invalid/v1",
            models: [
              {
                id: "fallback",
                name: "Fallback",
                reasoning: false,
                input: ["text"],
                contextWindow: 16_384,
                maxTokens: 1024,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
            ],
          },
        },
      },
      agents: {
        ownership: "explicit",
        defaults: {
          workspace,
          model: { primary: model, ...(useFallback ? { fallbacks: [fallback] } : {}) },
          ...(sandbox ? { sandbox: { mode: "all" } } : {}),
        },
        entries: {
          main: { workspace, subagents: { allowAgents: ["worker"] } },
          worker: { workspace },
        },
      },
    });
    await fixture.writeSession(sessionKey, "cold-native-parent");
    const cfg = getRuntimeConfig();
    const registry = harnessRegistry(provider, {
      authBootstrap: "harness",
      autoSelection: { providerIds: [provider] },
      modelCatalogProviderIds: [provider],
      isolatedModelCatalogLookup: true,
      executionEnvironment: "host-only",
      loadModelCatalog,
    });
    const owner = Object.assign(
      createModelRuntimeChoiceOwnerFixture(cfg, () => true, { pluginRegistry: registry }),
      { loadNativeModelCatalog: vi.fn(loadModelCatalog) },
    );
    const catalog = vi.spyOn(preparedCatalog, "withPublishedPreparedModelCatalogOwner");
    catalog.mockImplementation(async (_params, read) => await read(owner));
    vi.mocked(spawnRuntime.prepareModelChoice).mockRestore();
    return { cfg, sessionKey, owner, catalog };
  }

  it.each(["hidden", "visible"] as const)(
    "refuses the sandboxed %s plan before lookup",
    async (kind) => {
      await checkSandboxPlan(kind, false);
    },
  );

  it.each(["hidden", "visible"] as const)(
    "admits the sandboxed %s plan with a usable fallback",
    async (kind) => {
      await checkSandboxPlan(kind, true);
    },
  );

  async function checkSandboxPlan(kind: "hidden" | "visible", useFallback: boolean) {
    const { cfg, sessionKey, owner, catalog } = await setup({ sandbox: true, useFallback });
    const task = "Sandboxed delegated work";
    const callGateway = vi.fn(async () => ({
      key: "agent:worker:dashboard:child",
      sessionId: "child",
    }));
    try {
      if (kind === "hidden") {
        const plan = await resolveSubagentChildPlan({
          cfg,
          requesterInternalKey: sessionKey,
          requesterAgentId: "main",
          requesterEntry: undefined,
          targetAgentId: "worker",
          sandboxMode: "require",
          swarmEnabled: false,
          request: { task },
          ctx: { agentSessionKey: sessionKey },
        });
        expect(plan, JSON.stringify(plan)).toMatchObject(
          useFallback
            ? { ok: true }
            : {
                ok: false,
                result: { status: "forbidden", error: expect.stringContaining("sandboxed child") },
              },
        );
      } else {
        useInProcessSpawns();
        const result = await maybeSpawnVisibleSession({
          raw: { visible: true },
          requestedAgentId: "worker",
          task,
          label: "",
          runtime: "subagent",
          sandbox: "require",
          expectsCompletionMessage: false,
          options: {
            agentSessionKey: sessionKey,
            config: cfg,
            independent: true,
            callGateway: callGateway as never,
          },
        });
        expect(result, JSON.stringify(result)).toMatchObject(
          useFallback
            ? { status: "created" }
            : {
                status: "forbidden",
                error: expect.stringContaining("sandboxed child"),
              },
        );
        expect(callGateway).toHaveBeenCalledTimes(useFallback ? 1 : 0);
      }
      expect(catalog).toHaveBeenCalledOnce();
      expect(owner.loadNativeModelCatalog).not.toHaveBeenCalled();
      expect(loadModelCatalog).not.toHaveBeenCalled();
    } finally {
      catalog.mockRestore();
    }
  }

  it("refuses a hidden participant's cold native helper before lookup", async () => {
    const { cfg, sessionKey, owner, catalog } = await setup({ sandbox: false });
    const operatorAuthority = createParticipationTestAuthority({
      kind: "send",
      profileId: "participant",
      sessionKey,
      permission: "read-only",
      tools: ["read"],
      source: {
        agentId: "main",
        sessionId: "cold-native-parent",
        lifecycleRevision: null,
        creatorProfileId: "creator",
        root: fixture.stateDir,
      },
    });
    try {
      await expect(
        resolveSubagentChildPlan({
          cfg,
          requesterInternalKey: sessionKey,
          requesterAgentId: "main",
          requesterEntry: undefined,
          targetAgentId: "main",
          sandboxMode: "inherit",
          swarmEnabled: false,
          request: { task: "Participating helper" },
          ctx: { agentSessionKey: sessionKey },
          operatorAuthority,
        }),
      ).resolves.toMatchObject({
        ok: false,
        result: {
          status: "forbidden",
          error: expect.stringContaining("Participating helpers require the OpenClaw runtime"),
        },
      });
      expect(catalog).toHaveBeenCalledOnce();
      expect(owner.loadNativeModelCatalog).not.toHaveBeenCalled();
      expect(loadModelCatalog).not.toHaveBeenCalled();
    } finally {
      catalog.mockRestore();
    }
  });
});
