import { beforeEach, expect, it, vi } from "vitest";
import type { UsageLike } from "../../agents/usage.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createOperatorRecoveryFixture } from "../../gateway/operator-run-recovery.test-support.js";
import { createContext } from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { bindSessionRowProjection } from "../../gateway/session-row-projection-access.js";
import { createSessionRowProjection } from "../../gateway/session-row-projection.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createPluginRuntimeCapabilityLease } from "../capability-lease.js";
import { createEmptyPluginRegistry } from "../registry-empty.js";
import { createPluginServiceSessionWork } from "../service-session-work.js";
import { withPluginRuntimeGatewayRequestScope } from "./gateway-request-scope.js";
import { createRuntimeLlmFacade } from "./runtime-llm-facade.js";
import type { LlmIsolatedAgentRuntimeCompleteParams } from "./runtime-llm.types.js";

const { isolated } = vi.hoisted(() => ({
  isolated: vi.fn<typeof import("../../agents/isolated-completion.js").runIsolatedCompletion>(),
}));
// mock-isolation: record the external model-call request; policy, selection, admission and recovery stay real.
vi.mock("../../agents/isolated-completion.js", async (original) => ({
  ...(await original<typeof import("../../agents/isolated-completion.js")>()),
  runIsolatedCompletion: isolated,
}));

const pluginId = "deep-research";
const search: LlmIsolatedAgentRuntimeCompleteParams = {
  messages: [{ role: "user", content: "Find the official river survey." }],
  execution: { mode: "isolated-agent-runtime", webSearch: true },
};

let diagnosticUsage: UsageLike | undefined;

beforeEach(() => {
  diagnosticUsage = { input: 11, output: 7, total: 18 };
  isolated.mockReset();
  isolated.mockImplementation(async (input) => {
    input.assertCurrent?.();
    return {
      text: "",
      provider: input.provider,
      model: input.model,
      owner: { kind: "cli", id: "claude-cli" },
      usage: { input: 3, output: 2, total: 5 },
      diagnosticUsage,
      webSearchResults: [{ url: "https://example.test/survey", title: "River survey" }],
    };
  });
});

async function withResearch(
  run: (fixture: {
    setSearchDenied: () => void;
    setSandboxRequired: () => void;
    checkSearchAllowed: () => Promise<unknown>;
    search: () => Promise<unknown>;
    checkRemainingTools: () => Promise<unknown>;
  }) => Promise<void>,
  runtime: "claude-cli" | "auto" = "claude-cli",
) {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      const profile = ensureProfileForEmail("researcher@example.test");
      const config: OpenClawConfig = {
        agents: {
          entries: { main: {} },
          defaults: {
            model: "openai/gpt-4.1@openai:primary",
            models: {
              "openai/gpt-4.1": { agentRuntime: { id: "openclaw" } },
              "anthropic/claude-sonnet-4-5-20250929": {},
            },
            workspace: state.workspaceDir,
          },
        },
      };
      setRuntimeConfigSnapshot(config);
      const fixture = await createOperatorRecoveryFixture({
        stateDir: state.stateDir,
        profileId: profile.id,
        context: createContext(),
        config,
        parentSessionKey: null,
      });
      await replaceSessionEntry(fixture.target, {
        ...fixture.entry,
        providerOverride: "anthropic",
        modelOverride: "claude-sonnet-4-5-20250929",
        modelOverrideSource: "user",
        agentRuntimeOverride: runtime === "auto" ? undefined : runtime,
        authProfileOverride: "anthropic:research",
        authProfileOverrideSource: "user",
      });
      const projection = await createSessionRowProjection({
        cfg: config,
        getConfig: fixture.context.getRuntimeConfig,
        modelCatalog: [],
      });
      const context = bindSessionRowProjection(fixture.context, () => projection);
      const registry = createEmptyPluginRegistry();
      registry.tools.push({
        pluginId,
        source: "fixture",
        names: ["deep_research"],
        optional: false,
        factory: () => null,
      });
      const lease = createPluginRuntimeCapabilityLease(pluginId);
      const service = createPluginServiceSessionWork({
        pluginId,
        serviceId: "research",
        registry,
        lease,
        signal: new AbortController().signal,
        isStopping: () => false,
        resolveGatewayContext: () => context,
      });
      const work = new AsyncWorkScope();
      const scope = { pluginId, context, isWebchatConnect: () => false };
      const accepted = {
        id: "river-survey",
        agentId: fixture.target.agentId,
        sessionKey: fixture.target.sessionKey,
        toolName: "deep_research",
        delegatedTools: ["web_search", "web_fetch"],
      };
      const llm = createRuntimeLlmFacade(context.getRuntimeConfig);
      const asOriginal = async <T>(operation: () => Promise<T>) => {
        const original = await fixture.restore();
        try {
          return await work.track(() =>
            withPluginRuntimeGatewayRequestScope(
              {
                ...scope,
                client: {
                  ...fixture.client,
                  internal: {
                    ...fixture.client.internal,
                    operatorRunAuthority: original.authority,
                  },
                },
              },
              operation,
            ),
          );
        } finally {
          original.release();
        }
      };
      try {
        await projection.ensureMaterialized();
        await asOriginal(async () => {
          await expect(service.admit(accepted)).resolves.toMatchObject({ recoverable: true });
        });
        await run({
          setSearchDenied: () => {
            const denied = { ...config, tools: { deny: ["web_search"] } };
            fixture.setConfig(denied);
            setRuntimeConfigSnapshot(denied);
          },
          setSandboxRequired: () => {
            const sandboxed: OpenClawConfig = {
              ...config,
              gateway: {
                ...config.gateway,
                roles: {
                  default: "sandboxed-researcher",
                  definitions: {
                    "sandboxed-researcher": {
                      agents: [fixture.target.agentId],
                      sessions: { others: "none" },
                      scopes: ["operator.admin"],
                      sandbox: "required",
                    },
                  },
                },
              },
            };
            fixture.setConfig(sandboxed);
            setRuntimeConfigSnapshot(sandboxed);
            setUserProfileRole(profile.id, "sandboxed-researcher");
          },
          checkSearchAllowed: () =>
            asOriginal(() => service.withCurrent(accepted, async () => "allowed")),
          search: () =>
            work.track(() =>
              withPluginRuntimeGatewayRequestScope(scope, () =>
                service.run(accepted.id, () => llm.complete(search)),
              ),
            ),
          checkRemainingTools: () =>
            asOriginal(async () => {
              await service.admit({
                ...accepted,
                id: "remaining-tools",
                delegatedTools: ["web_fetch"],
              });
              return "allowed";
            }),
        });
      } finally {
        await work.drain();
        lease.revoke();
        projection.dispose();
      }
    },
  );
}

it("denies the next recovered native search under current tools.deny before any model call", async () => {
  await withResearch(async (fixture) => {
    fixture.setSearchDenied();
    await expect(fixture.checkRemainingTools()).resolves.toBe("allowed");
    await expect(fixture.search()).rejects.toMatchObject({ code: "LLM_COMPLETION_NOT_AUTHORIZED" });
    expect(isolated).not.toHaveBeenCalled();
  });
});

it("denies recovered native search when the requester now requires a sandbox before any model call", async () => {
  await withResearch(async (fixture) => {
    fixture.setSandboxRequired();
    await expect(fixture.checkSearchAllowed()).resolves.toBe("allowed");
    await expect(fixture.checkRemainingTools()).resolves.toBe("allowed");
    await expect(fixture.search()).rejects.toMatchObject({
      code: "LLM_COMPLETION_NOT_AUTHORIZED",
      cause: { refusal: "sandbox-required" },
    });
    expect(isolated).not.toHaveBeenCalled();
  });
});

it.each(["claude-cli", "auto"] as const)(
  "uses conversation selection and aggregate usage on recovery (%s)",
  async (runtime) => {
    if (runtime === "auto") {
      diagnosticUsage = undefined;
    }
    await withResearch(async (fixture) => {
      const result = await fixture.search();
      expect(result).toMatchObject({
        status: "completed",
        value: { webSearchResults: [{ url: "https://example.test/survey" }] },
      });
      if (diagnosticUsage) {
        expect(result).toHaveProperty("value.usage.totalTokens", 18);
      } else {
        expect(result).not.toHaveProperty("value.usage.totalTokens");
      }
      expect(isolated).toHaveBeenCalledTimes(1);
      expect(isolated).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "anthropic",
          model: "claude-sonnet-4-5-20250929",
          agentHarnessRuntimeOverride: runtime === "auto" ? undefined : runtime,
          authProfileId: "anthropic:research",
          webSearch: true,
        }),
      );
    }, runtime);
  },
);
