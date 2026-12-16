import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelDecisionCapabilities } from "@openclaw/model-catalog-core/model-catalog-types";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import { decisionBatchV1ToV2 } from "../decisions/compatibility.js";
import type { PrepareDecisionState } from "../decisions/execution-types.js";
import type { DecisionProviderContextV2 } from "../decisions/provider-context.js";
import type { DecisionProviderV1 } from "../decisions/provider-types.js";
import type { DecisionRuntimeV2 } from "../decisions/runtime-types.js";
import {
  evaluateDecision,
  evaluateDecisionV2,
  evaluateDecisionV2InRegistry,
  evaluateDecisionV2Operation,
} from "../decisions/runtime.js";
import * as legacy from "../decisions/runtime.test-support.js";
import type { DecisionBatchResultV2, DecisionBatchV2 } from "../decisions/types-v2.js";
import {
  createContext,
  createOperatorClient,
} from "../gateway/server-plugin-in-process-dispatch.test-support.js";
import type { ProviderModelRouteCandidate } from "../plugin-sdk/provider-model-types.js";
import {
  assertProviderAuthAuthority,
  getProviderAuthAuthority,
} from "../plugins/provider-auth-authority.js";
import * as modelRoutes from "../plugins/provider-model-routes.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { getPluginRuntimeGenerationRegistry } from "../plugins/runtime/generation-state.js";
import { createColdPluginFixture } from "../plugins/test-helpers/cold-plugin-fixtures.js";
import { createDeferredCore } from "../shared/deferred.js";
import * as profileReader from "../state/user-profile-list.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { VERSION } from "../version.js";
import { executePreparedDecision } from "./decision-inference.js";
import * as harness from "./decision-inference.test-support.js";
import * as modelAuth from "./model-auth-provider.js";
import { isRecordedModelFallbackStop } from "./model-fallback-stop.js";
import { prepareOpenClawModelProfiles } from "./model-profile.js";
import type { PreparedTaskModelProfile } from "./model-profile.types.js";
import * as builtIn from "./model-profiles/built-in.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "./prepared-model-runtime.test-support.js";
import {
  getModelProviderRequestTransport,
  resolveProviderRequestHeaders,
} from "./provider-request-config.js";
import { createDecisionTool } from "./tools/decision-tool.js";

const roots = useAutoCleanupTempDirTracker(afterEach);
const traceKey = Symbol.for("openclaw.test.decision-prepared-path");
let profileState: OpenClawTestState | undefined;
const textBatch = (text = "synthetic evidence") => ({
  state: { type: "text" as const, text },
  questions: { q: { type: "boolean" as const } },
});
const decision: ModelDecisionCapabilities = {
  protocol: "fixture",
  input: ["text"],
  questions: { boolean: { probabilities: "none", abstention: true } },
};
const catalogTransport = {
  api: "openai-completions" as const,
  baseUrl: "https://catalog.fixture.invalid/v1",
};
const nativeModel = { id: "native", name: "Native fixture" };

function decisionProfiles(
  behavior: NonNullable<PreparedTaskModelProfile<"decision">["behavior"]>,
  {
    provider = "decision-prepared-fixture",
    modelId = "native",
    wireModelId,
  }: { provider?: string; modelId?: string; wireModelId?: string } = {},
) {
  const base = {
    apiVersion: "agentprofiles.io/v2",
    kind: "AgentProfile",
    metadata: { namespace: "openclaw", name: "base" },
    spec: { common: { behavior: { chat: { defaults: { reasoning: { level: "high" } } } } } },
  };
  return prepareOpenClawModelProfiles(
    {
      schemaVersion: 2,
      profiles: [
        base,
        {
          ...base,
          metadata: { namespace: "fixture", name: "defaults" },
          extends: "openclaw/base",
          spec: { common: { behavior: { decision: behavior } } },
        },
        {
          ...base,
          metadata: { namespace: "fixture", name: "decision" },
          extends: "fixture/defaults",
          appliesTo: {
            providers: [provider],
            ...(wireModelId ? { modelIds: [{ exact: wireModelId }] } : {}),
            tasks: ["decision"],
            runtimes: ["embedded"],
          },
          spec: {},
        },
      ],
      bindings: [{ selector: { canonicalModelId: modelId }, profileId: "fixture/decision" }],
    },
    { fallbackProfileId: "openclaw/base" },
  );
}

type Trace = {
  calls: number;
  context?: DecisionProviderContextV2;
  batch?: DecisionBatchV2;
  onDispatch?: () => void;
  prepare?: () => Promise<void>;
  exchange?: () => Promise<void>;
  exchangeCalls?: number;
  beforeRequest?: (context: DecisionProviderContextV2) => void;
  fetch?: typeof fetch;
  work?: Promise<void>;
  usage?: DecisionBatchResultV2["usage"];
  resultReads?: number;
  resultOverride?: { value: unknown };
  preparedApi?: string;
  preparedCapability?: string;
  preparedModelKeys?: string[];
  evaluate?: DecisionRuntimeV2["evaluateV2"];
};
afterEach(async () => {
  await harness.resetDecisionTestRuntime(traceKey, () => {
    vi.restoreAllMocks();
  });
  await profileState?.cleanup();
  profileState = undefined;
});

it.each([
  "plugin",
  "plugin-route-fresh",
  "plugin-route-missing",
  "plugin-route-multiple",
  "plugin-route-cleared",
  "agent",
  "profile",
  "missing",
  "exchange",
  "exchange-local",
  "exchange-bearer",
  "exchange-bearer-override",
  "legacy-exchange",
  "exchange-deadline",
  "plugin-revoked-context",
  "plugin-revoked-model",
  "plugin-revoked-disabled",
  "plugin-preparation-deadline",
  "plugin-physical-deadline",
] as const)(
  "runs the retained decision SDK through real preparation without primary fallback or fabricated chat fields (%s)",
  async (authScope) => {
    const pluginAuth = authScope.startsWith("plugin");
    const deadlinePhase =
      authScope === "plugin-preparation-deadline"
        ? "preparation"
        : authScope === "plugin-physical-deadline"
          ? "provider"
          : authScope === "exchange-deadline"
            ? "exchange"
            : undefined;
    const exchange = authScope.startsWith("exchange");
    const exchangedRequestAuth =
      authScope === "exchange-bearer"
        ? undefined
        : authScope === "exchange-bearer-override"
          ? { mode: "authorization-bearer", token: "synthetic-request-bearer" }
          : {
              mode: "header",
              headerName: "x-fixture-auth",
              value: "synthetic-exchanged-header",
            };
    const root = roots.make("decision-prepared-integration-");
    const pluginRoot = path.join(root, "plugin");
    for (const directory of [pluginRoot, path.join(root, "bundled")]) {
      fs.mkdirSync(directory);
    }
    const id = "decision-prepared-fixture";
    const fixture = createColdPluginFixture({
      rootDir: pluginRoot,
      pluginId: id,
      providerId: id,
      manifest: {
        channels: [],
        channelConfigs: {},
        providerAuthChoices: [],
        contracts: { decisionProviders: [id] },
        modelCatalog: {
          providers: {
            [id]: {
              authScope: pluginAuth ? "plugin" : "agent",
              ...(pluginAuth ? {} : catalogTransport),
              models: [
                {
                  ...nativeModel,
                  inference: {
                    chat: false,
                    decision: {
                      ...decision,
                      billing: {
                        unit: "tokens",
                        source: "provider-catalog",
                        usdPerMillion: { input: 2, output: 0 },
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    });
    fs.writeFileSync(
      fixture.runtimeSource,
      [
        'const trace = globalThis[Symbol.for("openclaw.test.decision-prepared-path")];',
        "module.exports = { id: " + JSON.stringify(id) + ", register(api) {",
        "api.registerDecisionProvider({ id: " + JSON.stringify(id) + ", contractVersion: 2,",
        'provider: { label: "Synthetic", auth: [], authScope: ' +
          JSON.stringify(pluginAuth ? "plugin" : "agent") +
          ", " +
          "async augmentModelCatalog({ entries }) { await trace.prepare?.(); return entries; }," +
          (authScope === "profile" || authScope === "missing"
            ? ""
            : 'resolveSyntheticAuth() { return {apiKey: "synthetic-prepared-token", mode: "api-key", source: "synthetic fixture"}; },') +
          (authScope === "agent" || authScope === "profile" || authScope === "missing" || exchange
            ? 'normalizeTransport() { return { api: "openai-responses" }; },'
            : "") +
          (exchange
            ? "async prepareRuntimeAuthV2(context) { trace.exchangeCalls = (trace.exchangeCalls ?? 0) + 1; trace.preparedApi=context.model.api; trace.preparedCapability=context.capability; trace.preparedModelKeys=Object.keys(context.model); await trace.exchange?.(); return " +
              JSON.stringify({
                apiKey: "synthetic-exchanged-token",
                baseUrl:
                  authScope === "exchange-local"
                    ? "https://entitlement.localhost/v1"
                    : "https://entitlement.fixture.invalid/v1",
                request: {
                  headers: { "x-fixture-entitlement": "synthetic-entitlement" },
                  auth: exchangedRequestAuth,
                },
              }) +
              "; },"
            : authScope === "legacy-exchange"
              ? "prepareRuntimeAuth(context) { trace.exchangeCalls = (trace.exchangeCalls ?? 0) + 1; return { apiKey: context.apiKey }; },"
              : "") +
          "} ,",
        'async evaluate(batch, context) { trace.calls++; trace.context=context; trace.batch=batch; trace.onDispatch?.(); await trace.work; trace.beforeRequest?.(context); if (!context.isAdmissible()) return { status: "unavailable", reason: "unsupported-input" }; await trace.fetch?.("https://dispatch.fixture.invalid/v1/decisions", { method: "POST" }); let reads = 0; return { status: "ok", get result() { trace.resultReads = ++reads; if (trace.resultOverride) return trace.resultOverride.value; return { model: context.model.id, answers: { q: reads === 1 ? ' +
          JSON.stringify({
            type: "boolean",
            answer: null,
            ...(authScope === "plugin-route-fresh" ? { probabilityTrue: 0.75 } : {}),
          }) +
          ' : { type: "boolean", probabilityTrue: 0.75 } }, usage: trace.usage }; } }; }',
        "}); trace.evaluate = api.runtime.decisions.evaluateV2; } };",
      ].join("\n"),
    );
    const trace: Trace = { calls: 0, usage: { inputTokens: 100, costUsd: 0 } };
    Reflect.set(globalThis, traceKey, trace);
    if (authScope === "profile" || deadlinePhase) {
      profileState = await createOpenClawTestState({
        label: "decision-agent-profile",
        applyEnv: false,
      });
    }
    if (authScope === "profile") {
      await profileState!.writeAuthProfiles({
        version: 1,
        profiles: {
          [id + ":agent"]: { type: "api_key", provider: id, key: "synthetic-prepared-token" },
        },
      });
    }
    const cfg = harness.decisionConfig(
      root,
      id + "/native" + (authScope === "profile" ? "@" + id + ":agent" : ""),
      {
        load: { paths: [pluginRoot] },
        entries: {
          [id]: { enabled: true, llm: { allowedCompletionModels: [id + "/native"] } },
        },
      },
    );
    if (authScope === "plugin-route-fresh") {
      cfg.agents = {
        defaults: { ...cfg.agents?.defaults, modelProfile: "openclaw/base" },
        entries: { main: { modelProfile: "auto" } },
      };
    }
    if (!pluginAuth) {
      cfg.models = {
        providers: {
          [id]: {
            ...catalogTransport,
            authHeader: true,
            headers: {
              "x-provider": "provider",
              "X-Precedence": "provider",
              authorization: "Bearer stale-fixture-token",
            },
            request: { headers: { "x-precedence": "request", "x-request": "request" } },
            models: [
              {
                ...nativeModel,
                headers: { "x-model": "model", "X-PRECEDENCE": "model" },
                maxTokens: 256,
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
            ],
            ...(authScope === "profile" || authScope === "missing"
              ? {}
              : { apiKey: "synthetic-prepared-token" }),
          },
        },
      };
    }
    const env = harness.decisionEnv(root, {
      ...profileState?.envVars,
      OPENCLAW_STATE_DIR: profileState?.stateDir ?? path.join(root, "state"),
    });
    await withEnvAsync(env, async () => {
      const registry = await harness.activateDecisionRegistry(cfg, { env });
      const evaluate = trace.evaluate;
      if (!evaluate) {
        throw new Error("Decision registration omitted its runtime capability");
      }
      const usageEvents = harness.trackDecisionUsage();
      if (deadlinePhase) {
        const entered = createDeferredCore();
        const release = createDeferredCore();
        if (deadlinePhase === "preparation") {
          trace.prepare = async () => {
            entered.resolve();
            await release.promise;
          };
        } else if (deadlinePhase === "exchange") {
          trace.exchange = async () => {
            entered.resolve();
            await release.promise;
          };
        } else {
          trace.onDispatch = () => entered.resolve();
          trace.work = release.promise;
        }
        const context = createContext();
        context.getRuntimeConfig = () => cfg;
        const client = createOperatorClient({
          profileName: "decision-native-deadline",
          scopes: ["operator.write"],
        });
        let now = 1_000;
        const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
        const originalPrepare = profileReader.prepareUserProfileIdentity;
        const preparation = vi
          .spyOn(profileReader, "prepareUserProfileIdentity")
          .mockImplementationOnce(async (...args) => {
            const prepared = await originalPrepare(...args);
            now += 200;
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            return prepared;
          });
        const controller = new AbortController();
        const pending = withPluginRuntimeGatewayRequestScope(
          { client, context, hasCurrentClientAuthority: () => true, isWebchatConnect: () => false },
          () =>
            evaluate(
              textBatch("synthetic deadline"),
              harness.decisionOptions({ timeoutMs: 500, signal: controller.signal }),
            ),
        );
        let settled = false;
        const settlement = pending.then(
          (outcome) => {
            settled = true;
            return { outcome };
          },
          (error: unknown) => {
            settled = true;
            return { error };
          },
        );
        const providerHost = registry.decisionProviders[0]!.host;
        try {
          await Promise.race([entered.promise, settlement]);
          expect(preparation).toHaveBeenCalledOnce();
          expect(settled).toBe(false);
          expect(trace.calls).toBe(deadlinePhase === "provider" ? 1 : 0);
          now += 299;
          await vi.advanceTimersByTimeAsync(299);
          if (deadlinePhase === "provider") {
            expect(trace.context).toMatchObject({
              deadlineMonotonicMs: 1_500,
              signal: { aborted: false },
            });
          }
          now += 1;
          await vi.advanceTimersByTimeAsync(1);
          if (deadlinePhase === "provider") {
            expect(trace.context?.signal.aborted).toBe(true);
          }
          expect(settled).toBe(false);
          expect(providerHost.inspect(cfg).activeRequests).toBe(1);
          release.resolve();
          expect(await settlement).toEqual({ outcome: harness.unavailable("deadline") });
          expect(trace.calls).toBe(deadlinePhase === "provider" ? 1 : 0);
          expect(providerHost.inspect(cfg).activeRequests).toBe(0);
          expect(usageEvents).toEqual([]);
        } finally {
          release.resolve();
          controller.abort();
          await settlement;
          vi.useRealTimers();
          preparation.mockRestore();
          clock.mockRestore();
        }
        return;
      }
      const credentialPreparation = vi.spyOn(modelAuth, "resolveApiKeyForProviderCore");
      if (authScope.startsWith("plugin-route-")) {
        const candidate = {
          api: "openai-responses" as const,
          baseUrl: "https://selected.fixture.invalid/v1",
          authRequirement: "api-key" as const,
          requestTransportOverrides: "none" as const,
        };
        const original = modelRoutes.resolveProviderModelRoutes;
        const selected: ProviderModelRouteCandidate = {
          ...candidate,
          ...(authScope === "plugin-route-fresh"
            ? {
                inference: {
                  chat: false,
                  decision: {
                    ...decision,
                    protocol: "selected-decision",
                    reasoning: { modes: ["auto", "off"] },
                    questions: { boolean: { probabilities: "boolean", abstention: true } },
                    limits: { maxStateAndQuestionTokens: 32000 },
                  },
                },
              }
            : authScope === "plugin-route-cleared"
              ? { inference: { chat: false } }
              : {}),
        };
        vi.spyOn(modelRoutes, "resolveProviderModelRoutes").mockImplementation((params) => {
          if (params.provider !== id || params.capability !== "decision") {
            return original(params);
          }
          return {
            kind: "routes",
            routes:
              authScope === "plugin-route-multiple"
                ? [candidate, { ...candidate, baseUrl: "https://other.fixture.invalid/v1" }]
                : [selected],
          };
        });
      }
      const http = vi.fn<typeof fetch>(async () => new Response("{}"));
      let admitted = true;
      if (authScope.startsWith("plugin-revoked")) {
        trace.fetch = http;
        trace.beforeRequest = (context) => {
          expect(context.auth.apiKey).toBe("synthetic-prepared-token");
          expect(getProviderAuthAuthority(context.model)).toBeTypeOf("function");
          const prepared = getPluginRuntimeGenerationRegistry();
          expect(prepared).toBeDefined();
          const provider = prepared!.providers.find((entry) => entry.provider.id === id)!.provider;
          provider.resolveSyntheticAuth = undefined;
          if (authScope === "plugin-revoked-disabled") {
            admitted = false;
          }
          if (authScope !== "plugin-revoked-context") {
            assertProviderAuthAuthority(context.model);
          }
        };
      }
      const invoke: DecisionRuntimeV2["evaluateV2"] =
        authScope === "plugin-revoked-disabled"
          ? async (batch, options) => {
              const provider = registry.decisionProviders[0]!.host.provider;
              if (provider.contractVersion !== 2) {
                throw new Error("Fixture requires prepared Decision execution");
              }
              const outcome = await executePreparedDecision({
                provider,
                batch,
                modelId: "native",
                registration: registry.providers.find((entry) => entry.provider.id === id)!,
                config: cfg,
                options,
                signal: options.signal,
                deadlineMonotonicMs: performance.now() + options.timeoutMs,
                isAdmissible: () => admitted,
                resolveReasoning: () => options.reasoning,
              });
              if (outcome.status === "ok") {
                throw new Error("Revoked prepared admission unexpectedly returned a result");
              }
              return outcome;
            }
          : evaluate;
      const evaluateFixture = () =>
        invoke(
          textBatch(),
          harness.decisionOptions(authScope === "profile" ? { agentId: "main" } : {}),
        );
      if (authScope === "exchange-local") {
        const resolve = vi.spyOn(builtIn, "resolveBuiltInModelProfile");
        resolve.mockImplementationOnce(
          decisionProfiles({ requirements: { route: { endpointClasses: ["custom"] } } }),
        );
        await expect(evaluateFixture()).rejects.toThrow(
          "does not satisfy model profile fixture/decision requirements",
        );
        expect(trace.exchangeCalls).toBe(1);
        expect(trace.calls).toBe(0);
        expect(usageEvents).toEqual([]);
        resolve.mockImplementationOnce(
          decisionProfiles({ requirements: { route: { endpointClasses: ["local"] } } }),
        );
        await expect(evaluateFixture()).resolves.toMatchObject({ status: "ok" });
        expect(trace.context?.model.baseUrl).toBe("https://entitlement.localhost/v1");
        expect(trace.calls).toBe(1);
        return;
      }
      const outcome = await evaluateFixture();
      const rejectedRoute =
        authScope.startsWith("plugin-route-") && authScope !== "plugin-route-fresh";
      const revoked = authScope.startsWith("plugin-revoked");
      if (rejectedRoute || revoked || authScope === "missing") {
        expect(outcome).toEqual(
          harness.unavailable(
            rejectedRoute || authScope === "plugin-revoked-disabled"
              ? "unsupported-input"
              : "credentials-unavailable",
          ),
        );
        expect(trace.calls).toBe(revoked ? 1 : 0);
        expect(usageEvents).toEqual([]);
        if (rejectedRoute) {
          expect(
            credentialPreparation.mock.calls.filter(([params]) => params.capability === "decision"),
          ).toEqual([]);
        }
        if (revoked) {
          expect(http).not.toHaveBeenCalled();
          expect(registry.decisionProviders[0]!.host.inspect(cfg).callable).toBe(true);
        }
        return;
      }
      if (authScope === "plugin-route-fresh") {
        expect(trace.context?.model).toMatchObject({
          baseUrl: "https://selected.fixture.invalid/v1",
          api: "openai-responses",
        });
        expect(trace.context?.model.inference?.decision?.billing).toBeUndefined();
      }
      if (authScope === "legacy-exchange") {
        expect(outcome).toEqual({ status: "unavailable", reason: "unsupported-input" });
        expect(trace.calls).toBe(0);
        expect(trace.exchangeCalls).toBeUndefined();
        expect(usageEvents).toEqual([]);
        return;
      }
      expect(
        credentialPreparation.mock.calls.filter(([params]) => params.capability === "decision"),
      ).toHaveLength(1);
      expect(
        outcome,
        JSON.stringify({
          outcome,
          providerCalls: trace.calls,
        }),
      ).toMatchObject({
        status: "ok",
        result: { answers: { q: { answer: null } }, usage: { costUsd: 0 } },
      });
      expect(trace).toMatchObject({
        calls: 1,
        resultReads: 1,
        context: {
          auth: { apiKey: exchange ? "synthetic-exchanged-token" : "synthetic-prepared-token" },
        },
      });
      if (authScope === "profile") {
        expect(trace.context).toMatchObject({
          auth: { profileId: id + ":agent" },
          agentId: "main",
        });
      }
      expect(usageEvents).toMatchObject([
        { provider: id, model: "native", usage: { input: 100 }, costUsd: 0 },
      ]);
      trace.usage = { inputTokens: 100 };
      const unpriced = await evaluateFixture();
      expect(unpriced).toMatchObject({ status: "ok" });
      expect(unpriced.status === "ok" && unpriced.result.usage).toEqual({ inputTokens: 100 });
      expect(usageEvents).toHaveLength(2);
      if (authScope === "plugin") {
        expect(usageEvents[1]?.costUsd).toBe(0.0002);
      } else {
        expect(usageEvents[1]).not.toHaveProperty("costUsd");
      }
      if (exchange) {
        expect(trace.exchangeCalls).toBe(2);
        expect(trace.preparedCapability).toBe("decision");
        for (const key of ["cost", "contextWindow", "maxTokens"]) {
          expect(trace.preparedModelKeys).not.toContain(key);
        }
        expect(trace.context!.model.baseUrl).toBe("https://entitlement.fixture.invalid/v1");
        expect(trace.preparedApi).toBe("openai-responses");
        expect(trace.context!.model.api).toBe(trace.preparedApi);
        expect(trace.context?.model.inference?.decision?.billing).toBeUndefined();
        expect(getModelProviderRequestTransport(trace.context!.model)).toMatchObject({
          headers: { "x-fixture-entitlement": "synthetic-entitlement" },
          ...(exchangedRequestAuth ? { auth: exchangedRequestAuth } : {}),
        });
        expect(trace.context!.model.headers).toMatchObject({
          "x-fixture-entitlement": "synthetic-entitlement",
          ...(exchangedRequestAuth?.mode === "header"
            ? { "x-fixture-auth": "synthetic-exchanged-header" }
            : {
                Authorization:
                  authScope === "exchange-bearer-override"
                    ? "Bearer synthetic-request-bearer"
                    : "Bearer synthetic-exchanged-token",
              }),
        });
        expect(trace.context!.model.headers).not.toHaveProperty("authorization");
        if (exchangedRequestAuth?.mode === "header") {
          expect(trace.context!.model.headers).not.toHaveProperty("Authorization");
        }
        expect(
          resolveProviderRequestHeaders({
            provider: id,
            defaultHeaders: trace.context!.model.headers,
            request: getModelProviderRequestTransport(trace.context!.model),
          }),
        ).toEqual(trace.context!.model.headers);
      }
      expect(Object.keys(trace.context!.model)).not.toContain("cost");
      expect(Object.keys(trace.context!.model)).not.toContain("maxTokens");
      expect(trace.context!.model.contextWindow).toBeUndefined();
      if (authScope === "agent" || authScope === "profile") {
        expect(trace.context?.model.headers).toEqual({
          "x-provider": "provider",
          "x-model": "model",
          "x-precedence": "request",
          "x-request": "request",
          Authorization: "Bearer synthetic-prepared-token",
        });
        expect(getModelProviderRequestTransport(trace.context!.model)).toMatchObject({
          headers: { "x-precedence": "request", "x-request": "request" },
        });
        expect(trace.context?.model.api).toBe("openai-responses");
        setRuntimeConfigSnapshot({
          ...cfg,
          agents: {
            ...cfg.agents,
            defaults: {
              ...cfg.agents?.defaults,
              decisionModel: id + "/native@missing-fixture-profile",
            },
          },
        });
        await expect(
          evaluate(textBatch("explicit profile"), harness.decisionOptions()),
        ).resolves.toMatchObject(harness.unavailable("credentials-unavailable"));
        expect(trace.calls).toBe(2);
        setRuntimeConfigSnapshot(cfg);
      }

      if (authScope === "plugin") {
        for (const invalid of [
          { model: "native", answers: { q: { type: "boolean", probabilityTrue: 0.75 } } },
          { model: "native", answers: {} },
        ]) {
          trace.resultOverride = { value: invalid };
          expect(await evaluateFixture()).toEqual(harness.unavailable("invalid-response"));
          expect(trace.resultReads).toBe(1);
          expect(usageEvents).toHaveLength(2);
        }
        delete trace.resultOverride;
      }

      const dispatched = createDeferredCore();
      const work = createDeferredCore();
      trace.work = work.promise;
      trace.onDispatch = () => dispatched.resolve();
      const controller = new AbortController();
      const pending = evaluate(
        textBatch("synthetic cancellation"),
        harness.decisionOptions({ signal: controller.signal }),
      );
      let settled = false;
      void pending
        .finally(() => {
          settled = true;
        })
        .catch(() => {});
      await dispatched.promise;
      controller.abort(new Error("fixture cancelled"));
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(registry.decisionProviders[0]!.host.inspect(cfg).activeRequests).toBe(1);
      work.resolve();
      await expect(pending).rejects.toThrow("fixture cancelled");
      expect(usageEvents).toHaveLength(2);
      expect(registry.decisionProviders[0]!.host.inspect(cfg).activeRequests).toBe(0);
      if (authScope === "plugin-route-fresh") {
        trace.resultOverride = {
          value: { model: "native", answers: { q: { type: "boolean", probabilityTrue: 0.75 } } },
        };
        const batch = { state: "placeholder", questions: { q: { type: "boolean" as const } } };
        await expect(
          evaluateDecision(batch, harness.decisionOptions(), {
            prepareState: async (limits, signal) => {
              expect(limits).toEqual({ maxStateAndQuestionTokens: 32000 });
              signal.throwIfAborted();
              return { evidence: "bounded after route preparation" };
            },
          }),
        ).resolves.toMatchObject({ status: "ok" });
        expect(trace.batch?.state).toEqual({
          type: "json",
          value: { evidence: "bounded after route preparation" },
        });
        const calls = trace.calls;
        await expect(
          evaluateDecision(batch, harness.decisionOptions(), {
            prepareState: async () => undefined,
          }),
        ).resolves.toEqual(harness.unavailable("unsupported-input"));
        expect(trace.calls).toBe(calls);
        delete trace.resultOverride;

        const resolve = vi.spyOn(builtIn, "resolveBuiltInModelProfile").mockImplementation(
          decisionProfiles({
            reasoning: "off",
            requirements: {
              capabilities: ["decision"],
              route: {
                protocols: ["selected-decision"],
                endpointClasses: ["custom"],
              },
            },
          }),
        );
        const run = (reasoning?: DecisionProviderContextV2["reasoning"]) =>
          evaluate(textBatch(), harness.decisionOptions({ agentId: "main", reasoning }));
        await expect(run()).resolves.toMatchObject({ status: "ok" });
        expect(trace.context?.reasoning).toBe("off");
        await expect(run("auto")).resolves.toMatchObject({ status: "ok" });
        expect(trace.context?.reasoning).toBe("auto");
        resolve.mockImplementationOnce(decisionProfiles({ reasoning: "on" }));
        await expect(run("off")).resolves.toMatchObject({ status: "ok" });
        expect(trace.context?.reasoning).toBe("off");
        await expect(evaluateFixture()).resolves.toMatchObject({ status: "ok" });
        expect(trace.context?.reasoning).toBeUndefined();

        const dispatchedCalls = trace.calls;
        const billed = usageEvents.length;
        await expect(run("on")).resolves.toEqual(harness.unavailable("unsupported-input"));
        resolve.mockImplementationOnce(decisionProfiles({ reasoning: "on" }));
        const unsupportedDefault = run();
        await expect(unsupportedDefault).rejects.toThrow(
          'does not support model profile fixture/decision reasoning "on"',
        );
        await expect(unsupportedDefault).rejects.toSatisfy(isRecordedModelFallbackStop);
        for (const requirements of [
          { route: { protocols: ["fixture"] } },
          { route: { endpointClasses: ["local"] } },
          { route: { credentialKinds: ["api-key"] } },
          { route: { credentialKinds: ["oauth"] } },
          { capabilities: ["tool-calls"] },
        ] as const) {
          resolve.mockImplementationOnce(decisionProfiles({ requirements }));
          await expect(run("off")).rejects.toThrow(
            "does not satisfy model profile fixture/decision requirements",
          );
        }
        resolve.mockRestore();
        const incompatible = {
          name: "AgentProfilesError",
          message: "Explicit profile does not apply",
          issues: ["openclaw/gpt-5:mismatch:task"],
        };
        setRuntimeConfigSnapshot({
          ...cfg,
          agents: {
            ...cfg.agents,
            entries: { chat: { modelProfile: "openclaw/gpt-5" } },
          },
        });
        const tool = createDecisionTool("chat");
        await expect(
          tool!.execute("incompatible-profile", { contractVersion: 2, ...textBatch() }),
        ).rejects.toMatchObject(incompatible);
        setRuntimeConfigSnapshot({
          ...cfg,
          agents: {
            defaults: { ...cfg.agents?.defaults, modelProfile: "openclaw/gpt-5" },
            entries: { main: { modelProfile: "fixture/missing" } },
          },
        });
        await expect(run()).rejects.toThrow("Unknown profile: fixture/missing");
        await expect(evaluateFixture()).rejects.toMatchObject(incompatible);
        await expect(
          evaluateDecision(
            { state: "evidence", questions: textBatch().questions },
            harness.decisionOptions(),
          ),
        ).rejects.toMatchObject(incompatible);
        expect(trace.calls).toBe(dispatchedCalls);
        expect(usageEvents).toHaveLength(billed);
        expect(registry.decisionProviders[0]!.host.inspect(cfg).activeRequests).toBe(0);
      }
      await resetPreparedModelRuntimeSnapshotsForTest();
    });
  },
);

it("checks profiles for both callers without extending the V1 provider context", async () => {
  const evaluate = vi.fn<DecisionProviderV1["evaluate"]>(async () => legacy.answer);
  const host = legacy.registered(evaluate);
  const usage = harness.trackDecisionUsage();
  const model = "fixture-v1@fixture:agent";
  const cfg = {
    agents: {
      defaults: { decisionModel: `fixture/${model}`, modelProfile: "openclaw/gpt-5" },
      entries: { main: { modelProfile: "auto" }, other: { modelProfile: "fixture/missing" } },
    },
  };
  const runV1 = (agentId?: string) => host.run({ ...legacy.options(), agentId }, cfg);
  const runV2 = (agentId?: string, reasoning?: DecisionProviderContextV2["reasoning"]) =>
    evaluateDecisionV2InRegistry(
      decisionBatchV1ToV2(legacy.batch)!,
      { ...legacy.options(), agentId, reasoning },
      host.registry,
      cfg,
    );
  for (const run of [runV1, runV2]) {
    const incompatible = run();
    await expect(incompatible).rejects.toMatchObject({
      name: "AgentProfilesError",
      issues: ["openclaw/gpt-5:mismatch:task"],
    });
    await expect(incompatible).rejects.toSatisfy(isRecordedModelFallbackStop);
    await expect(run("other")).rejects.toThrow("Unknown profile: fixture/missing");
  }
  expect(evaluate).not.toHaveBeenCalled();
  expect(usage).toEqual([]);
  await expect(runV1("main")).resolves.toMatchObject({ status: "ok" });
  const target = { provider: "fixture", modelId: "fixture-v1" };
  const resolve = vi
    .spyOn(builtIn, "resolveBuiltInModelProfile")
    .mockImplementation(decisionProfiles({ reasoning: "on" }, target));
  const unsupported = runV2("main");
  await expect(unsupported).rejects.toThrow(
    'does not support model profile fixture/decision reasoning "on"',
  );
  await expect(unsupported).rejects.toSatisfy(isRecordedModelFallbackStop);
  await expect(runV2("main", "auto")).resolves.toMatchObject({ status: "ok" });
  resolve.mockImplementation(
    decisionProfiles({ requirements: { route: { protocols: ["fixture"] } } }, target),
  );
  await expect(runV1("main")).rejects.toThrow(
    "does not satisfy model profile fixture/decision requirements",
  );
  expect(evaluate).toHaveBeenCalledTimes(2);
  for (const [input, context] of evaluate.mock.calls) {
    expect(input).toStrictEqual(legacy.batch);
    expect(context).toStrictEqual({
      model,
      agentId: "main",
      signal: expect.any(AbortSignal),
      deadlineMonotonicMs: expect.any(Number),
      isAdmissible: expect.any(Function),
    });
  }
  expect(usage).toMatchObject([
    { provider: "fixture", model: "fixture-v1", agentId: "main" },
    { provider: "fixture", model: "fixture-v1", agentId: "main" },
  ]);
  const health = host.registry.decisionProviders[0]!.host.inspect(cfg);
  expect(health).toMatchObject({ activeRequests: 0, successCount: 2 });
  expect(health.reasons).toEqual({});
});

it.each([
  ["parallel", "decisions-fast"],
  ["openrouter", "parallel/decisions-fast"],
  ["openrouter", "parallel/decisions-fast:free"],
] as const)(
  "distinguishes admitted auto reasoning from wire omission for %s/%s",
  async (provider, modelId) => {
    const native = provider === "parallel";
    const root = roots.make("parallel-decision-profiles-");
    fs.mkdirSync(path.join(root, "bundled"));
    const cfg = harness.decisionConfig(root, `${provider}/${modelId}`, {
      load: { paths: [fileURLToPath(new URL(`../../extensions/${provider}`, import.meta.url))] },
      entries: { [provider]: { enabled: true } },
    });
    cfg.diagnostics = { enabled: true };
    const batch: DecisionBatchV2 = {
      state: { type: "text", text: "synthetic evidence" },
      questions: { q: { type: "boolean", instructions: "Is this supported?" } },
    };
    const endpoint = native
      ? "https://api.parallel.ai/v1/decisions"
      : "https://openrouter.ai/api/v1/systemone";
    const env = harness.decisionEnv(root, {
      OPENCLAW_COMPATIBILITY_HOST_VERSION: VERSION,
      [native ? "PARALLEL_API_KEY" : "OPENROUTER_API_KEY"]: "synthetic-decision-key",
    });
    await harness.withDecisionServer(
      () => ({
        status: 200,
        body: {
          ...(native
            ? { mode: "fast", decision_id: "decisions_fixture", citations: [] }
            : { model: modelId, provider: "Parallel", annotations: [] }),
          answers: { q: { type: "noul", noul: 0.75 } },
          usage: { input_tokens: 3, output_tokens: 0 },
        },
      }),
      async ({ requests, mockFetch }) => {
        mockFetch(endpoint);
        await withEnvAsync(env, async () => {
          const registry = await harness.activateDecisionRegistry(cfg, { env });
          const usage = harness.trackDecisionUsage();
          const run = (reasoning?: DecisionProviderContextV2["reasoning"]) =>
            evaluateDecisionV2(batch, harness.decisionOptions({ agentId: "main", reasoning }));
          const success = async (reasoning?: "auto") => {
            const count = requests.length;
            const dispatched = run(reasoning);
            await expect(dispatched).resolves.toMatchObject({
              status: "ok",
              result: { answers: { q: { type: "boolean", probabilityTrue: 0.75 } } },
            });
            expect(requests).toHaveLength(count + 1);
            expect(usage).toHaveLength(count + 1);
            expect(requests[count]?.url).toBe(endpoint);
            expect(requests[count]?.body).toStrictEqual({
              ...(native ? { mode: "fast" } : { model: modelId }),
              state: "synthetic evidence",
              questions: { q: { type: "noul", instructions: "Is this supported?" } },
            });
          };
          await success();
          const target = { provider, modelId };
          const resolve = vi.spyOn(builtIn, "resolveBuiltInModelProfile");
          const rejected = native ? (["auto", "on", "off"] as const) : (["on", "off"] as const);
          for (const value of rejected) {
            await expect(run(value)).resolves.toEqual(harness.unavailable("unsupported-input"));
          }
          expect(resolve).not.toHaveBeenCalled();
          expect(requests).toHaveLength(1);
          expect(usage).toHaveLength(1);
          if (!native) {
            await success("auto");
            resolve.mockImplementation(decisionProfiles({ reasoning: "auto" }, target));
            await success();
            expect(resolve.mock.results.at(-1)?.value).toMatchObject({
              origins: {
                "/behavior/decision/reasoning": { profileId: "fixture/defaults", inherited: true },
              },
            });
          }
          for (const value of rejected) {
            resolve.mockImplementation(decisionProfiles({ reasoning: value }, target));
            const count = requests.length;
            const pending = run();
            await expect(pending).rejects.toThrow(
              `does not support model profile fixture/decision reasoning "${value}"`,
            );
            await expect(pending).rejects.toSatisfy(isRecordedModelFallbackStop);
            expect(requests).toHaveLength(count);
            expect(usage).toHaveLength(count);
            if (!native) {
              await success("auto");
            }
          }
          const host = registry.decisionProviders.find(
            (entry) => entry.host.provider.id === provider,
          );
          expect(host?.host.inspect(cfg).activeRequests).toBe(0);
        });
      },
      [],
    );
  },
);

it("preserves Levanto reasoning omission and ClawRouter's adapter-owned wire ID", async () => {
  const root = roots.make("decision-profiles-");
  fs.mkdirSync(path.join(root, "bundled"));
  const cfg = harness.decisionConfig(root, "levanto/levanto-sage", {
    load: {
      paths: ["levanto", "clawrouter"].map((id) =>
        fileURLToPath(new URL(`../../extensions/${id}`, import.meta.url)),
      ),
    },
    entries: { levanto: { enabled: true }, clawrouter: { enabled: true } },
  });
  const routerModel = "openai/gpt-6-luna";
  cfg.agents = {
    defaults: { ...cfg.agents?.defaults, modelProfile: "fixture/decision" },
    entries: {
      main: { modelProfile: "openclaw/base" },
      sage: {},
      automatic: { modelProfile: "auto" },
      router: { decisionModel: `clawrouter/${routerModel}`, modelProfile: "auto" },
    },
  };
  const env = harness.decisionEnv(root, {
    OPENCLAW_COMPATIBILITY_HOST_VERSION: VERSION,
    LEVANTO_API_KEY: "synthetic-levanto-key",
    CLAWROUTER_API_KEY: "synthetic-router-key",
  });
  const sage = "https://sage.levanto.ai/decide";
  const router = "https://clawrouter.openclaw.ai/v1";
  const requests: { url: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push({
        url,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      if (url === sage) {
        return Response.json({
          id: "q",
          kind: "yesno",
          result: { answer: null, probability: 0.51 },
          meta: {},
        });
      }
      if (url === router + "/catalog") {
        return Response.json({
          providers: [
            {
              id: "openai",
              nativeBaseUrl: "/v1/native/openai",
              routes: [
                { path: "/v1/decisions", methods: ["POST"], requestFormat: "openai.decisions" },
              ],
              models: [
                { id: routerModel, upstream: "gpt-6-luna", capabilities: ["llm.decisions"] },
              ],
            },
          ],
        });
      }
      return Response.json({
        model: "gpt-6-luna",
        answers: [{ name: "q", type: "predicate", probability: 0.75 }],
        usage: { input_tokens: 4, output_tokens: 0 },
      });
    }),
  );
  await withEnvAsync(env, async () => {
    await harness.activateDecisionRegistry(cfg, { env });
    const run = (agentId: string, reasoning?: DecisionProviderContextV2["reasoning"]) =>
      evaluateDecisionV2(textBatch(), harness.decisionOptions({ agentId, reasoning }));
    const abstention = {
      status: "ok",
      result: { answers: { q: { answer: null, probabilityTrue: 0.51 } } },
    };
    await expect(run("main")).resolves.toMatchObject(abstention);
    await expect(run("automatic")).resolves.toMatchObject(abstention);
    const resolve = vi
      .spyOn(builtIn, "resolveBuiltInModelProfile")
      .mockImplementation(
        decisionProfiles({ reasoning: "on" }, { provider: "levanto", modelId: "levanto-sage" }),
      );
    await expect(run("sage")).resolves.toMatchObject(abstention);
    expect(resolve.mock.results[0]?.value).toMatchObject({
      selection: { source: "defaults-explicit" },
      origins: {
        "/behavior/decision/reasoning": { profileId: "fixture/defaults", inherited: true },
      },
    });
    await expect(run("sage", "off")).resolves.toMatchObject(abstention);
    await expect(run("sage", "auto")).resolves.toMatchObject(abstention);
    const body = {
      content: "synthetic evidence",
      question: { id: "q", kind: "yesno", instructions: "q" },
    };
    const sageRequests = [
      { url: sage, body },
      { url: sage, body },
      { url: sage, body: { ...body, reasoning: "on" } },
      { url: sage, body: { ...body, reasoning: "off" } },
      { url: sage, body: { ...body, reasoning: "auto" } },
    ];
    expect(requests).toStrictEqual(sageRequests);

    resolve.mockImplementation(
      decisionProfiles(
        { reasoning: "on" },
        { provider: "clawrouter", modelId: routerModel, wireModelId: routerModel },
      ),
    );
    await expect(run("router")).resolves.toMatchObject({ status: "ok" });
    expect(resolve.mock.lastCall?.[0]).toStrictEqual({
      task: "decision",
      runtime: "embedded",
      providerId: "clawrouter",
      canonicalModelId: routerModel,
    });
    expect(resolve.mock.results.at(-1)?.value).toMatchObject({
      selection: { source: "baseline" },
      diagnostics: [
        { profileId: "fixture/decision", reason: "fixture/decision:missing:wireModelId" },
      ],
    });
    expect(requests.slice(sageRequests.length)).toStrictEqual([
      { url: router + "/catalog", body: undefined },
      {
        url: router + "/native/openai/v1/decisions",
        body: {
          model: "gpt-6-luna",
          input: "synthetic evidence",
          questions: [{ name: "q", type: "predicate", instructions: "" }],
        },
      },
    ]);
  });
});

function localSystemOneBody(model: string) {
  return {
    model,
    state: "synthetic evidence",
    questions: { q: { type: "noul", instructions: null } },
  };
}

it.each(["hosted", "custom"])("binds TypeSafe Jev facts to the %s route", async (route) => {
  const hosted = route === "hosted";
  const baseUrl = hosted ? "https://api.typesafe.ai/v1" : "https://systemone.fixture.invalid/v1";
  const root = roots.make("decision-typesafe-route-");
  fs.mkdirSync(path.join(root, "bundled"));
  const model = "jev-1.13.0";
  const cfg = harness.decisionConfig(root, `typesafe/${model}`, {
    load: { paths: [fileURLToPath(new URL("../../extensions/typesafe", import.meta.url))] },
    entries: { typesafe: { enabled: true } },
  });
  cfg.models = {
    providers: { typesafe: { baseUrl, apiKey: "synthetic-typesafe-key", models: [] } },
  };
  await harness.withDecisionServer(
    () => ({
      status: 200,
      body: {
        model,
        answers: { q: { type: "noul", noul: 0.37 } },
        usage: { input_tokens: 3, output_tokens: 1 },
      },
    }),
    async ({ mockFetch, requests }) => {
      mockFetch(baseUrl + "/systemone");
      const env = harness.decisionEnv(root, { OPENCLAW_COMPATIBILITY_HOST_VERSION: VERSION });
      await withEnvAsync(env, async () => {
        const registry = await harness.activateDecisionRegistry(cfg);
        await using prepared = await harness.prepareDecisionRuntime(cfg, "typesafe", model);
        if (hosted) {
          expect(prepared.snapshot.modelCatalog.entries).toContainEqual(
            expect.objectContaining({ provider: "typesafe", id: model }),
          );
        } else {
          expect(prepared.snapshot.modelCatalog.entries).toStrictEqual([]);
        }
        const prepareState = vi.fn<PrepareDecisionState>(async () => "synthetic evidence");
        const text = await evaluateDecisionV2Operation(
          textBatch("placeholder"),
          harness.decisionOptions(),
          registry,
          cfg,
          undefined,
          undefined,
          undefined,
          { prepareState },
        );
        expect(text.outcome).toMatchObject({
          status: "ok",
          result: { answers: { q: { type: "boolean", probabilityTrue: 0.37 } } },
        });
        expect(prepareState).toHaveBeenCalledWith(
          hosted
            ? {
                image: {
                  maxBytes: 4194304,
                  mimeTypes: ["image/png", "image/jpeg"],
                  remoteUrls: false,
                },
                maxRequestTokens: 64000,
                maxStateAndQuestionTokens: 32000,
              }
            : undefined,
          expect.any(AbortSignal),
        );
        expect(text.usageFacts?.preparedBilling).toStrictEqual({
          provider: "typesafe",
          model,
          billing: hosted
            ? {
                unit: "tokens",
                source: "provider-docs",
                usdPerMillion: { input: 0.042, output: 0 },
              }
            : undefined,
        });
        expect(requests).toHaveLength(1);
        expect(requests[0]?.url).toBe(baseUrl + "/systemone");
        expect(requests[0]?.headers.get("authorization")).toBe("Bearer synthetic-typesafe-key");
        const questions = { q: { type: "noul" } };
        expect(requests[0]?.body).toStrictEqual(
          hosted ? { model, state: "synthetic evidence", questions } : localSystemOneBody(model),
        );
        expect(requests[0]?.headers.has("TypeSafe-Danger-Zone-Images")).toBe(false);

        const image = await evaluateDecisionV2InRegistry(
          {
            state: { type: "image", dataUri: "data:image/png;base64,AA==" },
            questions: textBatch().questions,
          },
          harness.decisionOptions(),
          registry,
          cfg,
        );
        if (!hosted) {
          expect(image).toEqual(harness.unavailable("unsupported-input"));
          expect(requests).toHaveLength(1);
          return;
        }
        expect(image.status).toBe("ok");
        expect(requests).toHaveLength(2);
        expect(requests[1]?.headers.get("TypeSafe-Danger-Zone-Images")).toBe("true");
        const body = requests[1]?.body;
        if (!isRecord(body) || typeof body.state !== "string") {
          throw new Error("Expected an image reference in the System One request");
        }
        expect(body).toStrictEqual({
          model,
          state: expect.stringMatching(/^[0-9a-f-]{36}$/),
          questions,
          assets: { [body.state]: { type: "image", format: "png", data_base64: "AA==" } },
        });
      });
    },
  );
});

it.each([false, true])("runs uncatalogued TypeSafe decision_evaluate (key %s)", async (withKey) => {
  const root = roots.make("decision-typesafe-custom-");
  fs.mkdirSync(path.join(root, "bundled"));
  const model = "decision";
  await harness.withDecisionServer(
    () => ({
      status: 200,
      body: {
        model,
        answers: { q: { type: "noul", noul: 0.37 } },
        usage: { input_tokens: 3, output_tokens: 1 },
      },
    }),
    async ({ origin, requests }) => {
      const cfg = harness.decisionConfig(root, `typesafe/${model}`, {
        load: { paths: [fileURLToPath(new URL("../../extensions/typesafe", import.meta.url))] },
        entries: { typesafe: { enabled: true } },
      });
      cfg.models = {
        providers: {
          typesafe: {
            baseUrl: origin + "/v1",
            models: [],
            ...(withKey ? { apiKey: "synthetic-typesafe-key", authHeader: false } : {}),
          },
        },
      };
      await withEnvAsync(
        harness.decisionEnv(root, { OPENCLAW_COMPATIBILITY_HOST_VERSION: VERSION }),
        async () => {
          await harness.activateDecisionRegistry(cfg);
          await using prepared = await harness.prepareDecisionRuntime(cfg, "typesafe", model);
          expect(prepared.snapshot.modelCatalog.entries).not.toContainEqual(
            expect.objectContaining({ provider: "typesafe", id: model }),
          );
          const tool = createDecisionTool("main", {
            config: cfg,
            preparedModelRuntime: prepared.snapshot,
          });
          vi.spyOn(builtIn, "resolveBuiltInModelProfile").mockImplementationOnce(
            decisionProfiles(
              { requirements: { route: { credentialKinds: ["api-key"] } } },
              { provider: "typesafe", modelId: model },
            ),
          );
          const required = tool!.execute("custom-required-key", {
            contractVersion: 2,
            ...textBatch(),
          });
          await expect(required).rejects.toThrow(
            "does not satisfy model profile fixture/decision requirements",
          );
          await expect(required).rejects.toSatisfy(isRecordedModelFallbackStop);
          expect(requests).toHaveLength(0);
          const result = await tool!.execute("custom", { contractVersion: 2, ...textBatch() });
          expect(result.details, JSON.stringify(result.details)).toMatchObject({
            status: "ok",
            result: { answers: { q: { type: "boolean", probabilityTrue: 0.37 } } },
          });
          const image = await tool!.execute("custom-image", {
            contractVersion: 2,
            state: { type: "image", dataUri: "data:image/png;base64,AA==" },
            questions: { q: { type: "boolean" } },
          });
          expect(image.details).toMatchObject(harness.unavailable("unsupported-input"));
          expect(requests).toHaveLength(1);
          expect(requests[0]).toMatchObject({
            url: origin + "/v1/systemone",
            body: { model, questions: { q: { type: "noul" } } },
          });
          expect(requests[0]?.body).toStrictEqual(localSystemOneBody(model));
          expect(requests[0]?.headers.has("TypeSafe-Danger-Zone-Images")).toBe(false);
          expect(requests[0]?.headers.get("authorization")).toBeNull();
        },
      );
    },
  );
});

it("runs both SDK versions through the source TypeSafe plugin, prepared auth, and loopback transport", async () => {
  const root = roots.make("decision-typesafe-host-");
  const consumerId = "decision-consumer-fixture";
  const { consumerRoot, trace } = harness.createDecisionConsumer(root, consumerId, traceKey);
  let status = 200;
  await harness.withDecisionServer(
    () => ({
      status,
      body:
        status === 200
          ? {
              model: "kev-latest",
              answers: { q: { type: "noul", noul: 0.37 } },
              usage: { input_tokens: 3, output_tokens: 1 },
            }
          : "synthetic-private-provider-body",
    }),
    async ({ origin: baseUrl, requests: received }) => {
      const cfg = harness.decisionConfig(root, "typesafe/kev-latest", {
        load: {
          paths: [
            fileURLToPath(new URL("../../extensions/typesafe", import.meta.url)),
            consumerRoot,
          ],
        },
        entries: {
          typesafe: { enabled: true, config: { baseUrl } },
          [consumerId]: { enabled: true },
        },
      });
      await withEnvAsync(
        harness.decisionEnv(root, {
          OPENCLAW_COMPATIBILITY_HOST_VERSION: VERSION,
        }),
        async () => {
          await harness.activateDecisionRegistry(cfg);
          await using prepared = await harness.prepareDecisionRuntime(
            cfg,
            "typesafe",
            "kev-latest",
          );
          expect(prepared.snapshot.modelCatalog.entries).toContainEqual(
            expect.objectContaining({ provider: "typesafe", id: "kev-latest" }),
          );
          const runtime = trace.runtime;
          if (!runtime) {
            throw new Error("Missing registered decision SDK");
          }
          const typesafeOptions = () =>
            harness.decisionOptions({ purpose: "actual-engine-fixture", rubricVersion: "1" });
          const batch = textBatch();
          const evaluate = (reasoning?: "auto" | "on" | "off") =>
            runtime.evaluateV2(batch, { ...typesafeOptions(), reasoning });
          const outcome = await evaluate("auto");
          expect(outcome).toMatchObject({
            status: "ok",
            result: {
              answers: { q: { type: "boolean", probabilityTrue: 0.37 } },
              usage: { inputTokens: 3, outputTokens: 1 },
            },
          });
          expect(
            await runtime.evaluate(
              { state: "synthetic evidence", questions: batch.questions },
              typesafeOptions(),
            ),
          ).toMatchObject({ status: "ok", result: { answers: { q: { probabilityTrue: 0.37 } } } });
          for (const reasoning of ["off", "on"] as const) {
            await expect(evaluate(reasoning)).resolves.toMatchObject(
              harness.unavailable("unsupported-input"),
            );
          }
          expect(received).toHaveLength(2);
          for (const rejection of [413, 422]) {
            status = rejection;
            expect(await evaluate()).toMatchObject(harness.unavailable("unsupported-input"));
          }
          expect(received).toHaveLength(4);
          for (const request of received) {
            expect(request.headers.get("authorization")).toBeNull();
            expect(request.headers.has("TypeSafe-Danger-Zone-Images")).toBe(false);
            expect(request.body).toStrictEqual(localSystemOneBody("kev-latest"));
            expect(request.url).toBe(baseUrl + "/v1/systemone");
            expect(request.body).toMatchObject({
              model: "kev-latest",
              questions: { q: { type: "noul" } },
            });
          }
        },
      );
    },
  );
});
