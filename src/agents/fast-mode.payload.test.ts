import { describe, expect, it, vi } from "vitest";
import {
  buildEmbeddedRunExecutionParams,
  resolveRunFastModeForFallbackCandidate,
} from "../auto-reply/reply/agent-runner-utils.js";
import type { FollowupRun } from "../auto-reply/reply/queue.js";
import type { AgentDefaultsConfig } from "../config/types.agent-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { streamSimple } from "../llm/stream.js";
import type { Model } from "../llm/types.js";
import { buildProviderStreamFamilyHooks } from "../plugin-sdk/provider-stream.js";
import { attachModelProviderRuntimePluginHandle } from "../plugins/provider-hook-runtime.js";
import { applyExtraParamsToAgent } from "./embedded-agent-runner/extra-params.js";
import { resolveFastModeState } from "./fast-mode.js";
import type { StreamFn } from "./runtime/index.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

const requests = vi.hoisted(() => [] as unknown[]);
vi.mock("openai", () => ({
  default: class MockOpenAI {
    responses = {
      create: (request: unknown) => {
        requests.push(request);
        throw new Error("captured before sending");
      },
    };
  },
}));

const model: Model<"openai-responses"> = makeProviderModelFixture({
  id: "speed-fixture",
  name: "Speed fixture",
  provider: "openai",
  api: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
  contextWindow: 1_050_000,
});

const selections = [
  [false, "default"],
  [true, "priority"],
  ["ultrafast", "ultrafast"],
] as const;
const config = (defaults: AgentDefaultsConfig): OpenClawConfig => ({ agents: { defaults } });
const models = (params: Record<string, unknown>) => ({ "openai/speed-fixture": { params } });

async function captureRequest(
  cfg: OpenClawConfig,
  fastMode: false | true | "auto" | "ultrafast" | undefined,
  turnOverride?: Record<string, unknown>,
  prepared = false,
) {
  const requestMode = prepared
    ? fastMode
    : resolveFastModeState({
        cfg,
        provider: "openai",
        model: model.id,
        sessionEntry: { fastMode },
      }).requestMode;
  const preparedModel = attachModelProviderRuntimePluginHandle(model, {
    provider: "openai",
    modelId: model.id,
    config: cfg,
    plugin: {
      id: "openai",
      label: "Speed fixture",
      auth: [],
      ...buildProviderStreamFamilyHooks("openai-responses-defaults"),
    },
  });
  const agent: { streamFn: StreamFn } = { streamFn: streamSimple };
  applyExtraParamsToAgent(
    agent,
    cfg,
    "openai",
    model.id,
    turnOverride ?? (requestMode === undefined ? undefined : { fastMode: requestMode }),
    undefined,
    undefined,
    undefined,
    preparedModel,
    undefined,
    undefined,
    { nativeWebSearchPolicyContext: { runtimeToolAllowlist: [] } },
  );
  const output = await agent.streamFn(
    preparedModel,
    { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
    { apiKey: "synthetic-test-key" },
  );
  expect((await output.result()).errorMessage).toBe("captured before sending");
  return requests.at(-1);
}

async function checkSpeeds(cfg: OpenClawConfig, inherited?: string, key?: string) {
  for (const [mode, tier] of [[undefined, inherited], ...selections] as const) {
    if (tier === undefined) {
      continue;
    }
    const override = key ? { [key]: mode } : undefined;
    const payload = await captureRequest(cfg, key ? true : mode, override);
    expect(payload).toMatchObject({ service_tier: tier });
  }
}

describe("fast-mode request assembly", () => {
  it.each(["serviceTier", "service_tier"])(
    "inherits %s without pinning it and honors session selections",
    async (key) => {
      for (const tier of ["flex", "auto", "ultrafast"]) {
        const cfg = config({
          params: { [key === "serviceTier" ? "service_tier" : "serviceTier"]: "priority" },
          models: models({ [key]: tier }),
        });
        await checkSpeeds(cfg, tier);
      }
    },
  );

  it.each(["fastMode", "fast_mode"])("honors per-turn %s ahead of stored defaults", async (key) => {
    const cfg = config({ params: { fastMode: "ultrafast", serviceTier: "flex" } });
    await checkSpeeds(cfg, undefined, key);
  });

  it.each(["fastModeDefault", "fastMode", "fast_mode"])(
    "lets session selections override %s",
    async (key) => {
      const cfg = config({
        ...(key === "fastModeDefault"
          ? { fastModeDefault: "ultrafast" }
          : { params: { [key]: "ultrafast" } }),
        models: models({ serviceTier: "flex" }),
      });
      await checkSpeeds(cfg, "ultrafast");
    },
  );

  it.each(["flex", "auto"])(
    "inherits the candidate's %s tier without leaking the primary speed",
    async (tier) => {
      const cfg = config({ models: models({ serviceTier: tier }) });
      for (const explicit of [false, true]) {
        const run: FollowupRun["run"] = {
          config: cfg,
          provider: "openai",
          model: "primary-fixture",
          agentId: "main",
          agentDir: "/tmp/speed-default-proof/agent",
          workspaceDir: "/tmp/speed-default-proof/workspace",
          sessionId: "fallback-speed",
          sessionFile: "/tmp/speed-default-proof/session.jsonl",
          timeoutMs: 60_000,
          blockReplyBreak: "text_end",
          skipProviderRuntimeHints: true,
          // The primary's inherited Ultrafast must not become a candidate override.
          fastMode: explicit ? false : "ultrafast",
          fastModeOverride: explicit,
          thinkingCatalog: [],
        };
        const candidate = resolveRunFastModeForFallbackCandidate({
          run,
          config: cfg,
          provider: "openai",
          model: model.id,
        });
        const invocation = await buildEmbeddedRunExecutionParams({
          run: { ...run, ...candidate },
          provider: "openai",
          model: model.id,
          runId: "fallback-speed-run",
          sessionCtx: {},
          hasRepliedRef: undefined,
        });
        expect(
          await captureRequest(invocation.config, invocation.fastMode, undefined, true),
        ).toMatchObject({
          service_tier: explicit ? "default" : tier,
        });
      }
    },
  );
});

it("stops requesting Fast for the model whose provider declined it in this session", () => {
  const run = {
    agentId: "main",
    provider: "anthropic",
    model: "claude-opus-5-5",
    thinkingCatalog: [],
  } as unknown as FollowupRun["run"];
  const sessionEntry = {
    fastMode: true,
    fastModeDeclined: {
      provider: "anthropic",
      model: "claude-opus-5-5",
      runtime: "claude-cli",
      reason: "extra_usage_disabled",
    },
  };
  const candidate = (modelId: string, agentRuntimeId?: string) =>
    resolveRunFastModeForFallbackCandidate({
      run: { ...run, model: modelId },
      config: {},
      provider: "anthropic",
      model: modelId,
      sessionEntry,
      sessionModel: { provider: "anthropic", model: modelId },
      agentRuntimeId,
    }).fastMode;

  // Claude CLI receives `--fast-mode on` only for `fastMode === true`.
  expect(candidate("claude-opus-5-5", "claude-cli")).toBe(false);
  expect(candidate("claude-fable-5-2", "claude-cli")).toBe(true);
  // The same model on an API route is a separate entitlement.
  expect(candidate("claude-opus-5-5")).toBe(true);
  expect(
    resolveFastModeState({
      cfg: {},
      provider: "anthropic",
      model: "claude-opus-5-5",
      sessionEntry,
      agentRuntimeId: "claude-cli",
    }),
  ).toMatchObject({
    mode: false,
    enabled: false,
    source: "session",
    declinedReason: "extra_usage_disabled",
  });
});
