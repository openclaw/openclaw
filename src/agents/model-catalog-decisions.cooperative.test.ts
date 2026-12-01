import { performance } from "node:perf_hooks";
import { setImmediate as nextImmediate } from "node:timers/promises";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createChatMetadataOwner } from "../gateway/server-methods/chat-metadata-runtime.test-support.js";
import { prepareChatMetadataModelProjection } from "../gateway/server-methods/chat-metadata-session-projection.js";
import { WITHOUT_OPENAI_ENV_AUTH } from "../gateway/test-helpers.env.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginSetupRegistry } from "../plugins/setup-registry.test-support.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  createClaudeCliBackends,
  testing as cliBackendsTesting,
} from "./cli-backends.test-support.js";
import * as autoSelection from "./harness/auto-selection.js";
import * as harnessAvailability from "./harness/availability.js";
import {
  dualRoutes,
  platformRoute,
  routeResolverFactory,
  subscriptionRoute,
} from "./model-auth-availability.test-support.js";
import { createModelCatalogDecisions } from "./model-catalog-decisions.js";
import {
  apiKey,
  authStore,
  harnessRegistry,
  oauth,
  row as model,
  runtimeConfig,
  snapshot as catalogSnapshot,
  token,
} from "./model-catalog-fixtures.test-support.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import * as openaiRoutes from "./openai-model-routes.js";
import { createPreparedAccountCatalogAccess } from "./prepared-model-runtime.catalog-auth.js";
import { PreparedModelRuntimePublicationSupersededError as SupersededError } from "./prepared-model-runtime.errors.js";

const entry: ModelCatalogEntry = { provider: "openai", id: "gpt-5.4", name: "GPT" };
const config: OpenClawConfig = {
  plugins: { entries: { codex: { enabled: true } } },
  agents: { defaults: { models: { "openai/gpt-5.4": { agentRuntime: { id: "codex" } } } } },
};
const metadata = createPluginMetadataSnapshotFixture({
  plugins: [{ id: "codex", providers: ["codex"], syntheticAuthRefs: ["codex"] }],
});
type DecisionParams = Parameters<typeof createModelCatalogDecisions>[0];
const emptyAuth = authStore();
function decisions(overrides: Partial<DecisionParams>) {
  return createModelCatalogDecisions({
    cfg: {},
    agentId: "main",
    workspaceDir: "/tmp/catalog-workspace",
    snapshot: catalogSnapshot([entry]),
    metadataSnapshot: metadata,
    preparedAuthStore: emptyAuth,
    ...overrides,
  });
}
function setupClaudeCliBackends() {
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  cliBackendsTesting.setDepsForTest({
    resolvePluginSetupCliBackend: () => undefined,
    resolvePluginSetupRegistry: () => createEmptyPluginSetupRegistry(),
    resolveRuntimeCliBackends: createClaudeCliBackends,
  });
}

const ROW_COUNT = 12;
function cooperativeCatalog(visit?: (count: number) => void, extra?: Partial<DecisionParams>) {
  const rows = Array.from(Array<undefined>(ROW_COUNT).keys(), (i) => model("openai", `row-${i}`));
  const routes = vi.fn(() => {
    visit?.(routes.mock.calls.length);
    return dualRoutes;
  });
  const now = () => routes.mock.calls.length * 9;
  const time = vi.spyOn(performance, "now").mockImplementation(now);
  onTestFinished(() => time.mockRestore());
  const snapshot = catalogSnapshot(rows);
  return { owner: decisions({ snapshot, routeResolverFactory: () => routes, ...extra }), routes };
}
const accountState = { layout: "state-only", env: WITHOUT_OPENAI_ENV_AUTH } as const;
const fallback = { supported: false, fallbackRuntime: "openclaw" } as const;
const requestAuthority = { assertCurrent() {} };
type Harness = ReturnType<typeof harnessRegistry>["agentHarnesses"][number]["harness"];
describe("cooperative catalog projection regressions", () => {
  it("runs callbacks between host route evaluations", async () => {
    const { owner, routes } = cooperativeCatalog();
    let interleaved = 0;
    const probe = (async () => {
      for (let i = 0; i < ROW_COUNT; i++) {
        await nextImmediate();
        const count = routes.mock.calls.length;
        interleaved += Number(count > 0 && count < ROW_COUNT);
      }
    })();
    onTestFinished(() => probe);
    expect(await owner.projectCatalog(requestAuthority)).toHaveLength(ROW_COUNT);
    expect(interleaved).toBeGreaterThanOrEqual(3);
  });
  it("finishes an admitted projection after authority revokes mid-scan", async () => {
    const revoked = new Error("Fixture read revoked");
    const assertCurrent = vi.fn();
    let callsAtStart = 0;
    let rowsAtRevocation = ROW_COUNT;
    const { owner, routes } = cooperativeCatalog((count) => {
      if (count === 1) {
        callsAtStart = assertCurrent.mock.calls.length;
        const revocation = nextImmediate().then(() => {
          rowsAtRevocation = routes.mock.calls.length;
          assertCurrent.mockImplementation(() => {
            throw revoked;
          });
        });
        onTestFinished(() => revocation);
      }
    });
    expect(await owner.projectCatalog({ assertCurrent })).toHaveLength(ROW_COUNT);
    expect(rowsAtRevocation).toBeLessThan(ROW_COUNT);
    expect(callsAtStart).toBeGreaterThanOrEqual(1);
    expect(assertCurrent).toHaveBeenCalledTimes(callsAtStart);
  });
  it.each(["owner", "expiry"] as const)("stops on %s changes", async (change) => {
    let current = true;
    const expiry = Date.now() + 3_600_000;
    using time = vi.spyOn(Date, "now");
    const visit = (count: number) => {
      if (count === 3) {
        const invalidation = nextImmediate().then(() => {
          current = false;
          if (change === "expiry") {
            time.mockReturnValue(expiry + 1);
          }
        });
        onTestFinished(() => invalidation);
      }
    };
    const { owner, routes } = cooperativeCatalog(visit, {
      isCurrent: () => change !== "owner" || current,
      preparedAuthStore: authStore({ "openai:fixture": token("synthetic", expiry) }),
    });
    await expect(owner.projectCatalog(requestAuthority)).rejects.toBeInstanceOf(SupersededError);
    expect(routes).toHaveBeenCalledTimes(3);
  });
  it("shares prepared catalog fallback and runtime override decisions", async () => {
    using availabilitySpy = vi.spyOn(
      harnessAvailability,
      "resolveAgentHarnessAvailabilityDecision",
    );
    const base = model("projection-fixture", "model", { contextWindow: 10_000 });
    const preferred = { ...base, nativeRuntime: "preferred", contextWindow: 30_000 };
    const snapshot = catalogSnapshot([base], { routeVariants: [base, preferred] });
    const pluginRegistry = harnessRegistry("preferred", { supports: () => fallback });
    const cfg = runtimeConfig({ "projection-fixture/model": "preferred" });
    const rows = await decisions({ snapshot, cfg, pluginRegistry }).projectCatalog();
    expect(rows).toMatchObject([{ contextWindow: 10_000 }]);
    const policy = expect.objectContaining({ runtime: "openclaw", runtimeSource: "model" });
    const declaredFallback = expect.objectContaining({ kind: "declared-fallback", policy });
    expect(availabilitySpy).toHaveReturnedWith(declaredFallback);
    availabilitySpy.mockClear();
    const openclawConfig = runtimeConfig({ "projection-fixture/model": "openclaw" });
    const owner = decisions({ snapshot, cfg: openclawConfig, pluginRegistry });
    const host = owner.evaluateEntry(base, [base, preferred], "preferred");
    expect(owner.resolveDecisionRuntime(base, host)).toEqual({ id: "openclaw", source: "model" });
    expect(availabilitySpy).toHaveReturnedWith(declaredFallback);
    expect((await decisions({ snapshot, cfg }).projectCatalog())[0]?.contextWindow).toBe(30_000);
  });
  it("returns a retired owner's rows without caching them", async () => {
    const cfg = runtimeConfig({ "openai/gpt-5.4": "openclaw" });
    const pluginRegistry = harnessRegistry("codex");
    const owner = decisions({ cfg, pluginRegistry, isCurrent: () => false });
    const [first, second] = [await owner.projectCatalog(), await owner.projectCatalog()];
    expect([first.length, second === first, second]).toEqual([1, false, first]);
    const host = owner.evaluateEntry(entry, [entry], "default");
    const runtime = owner.resolveDecisionRuntime(entry, host);
    expect(runtime).toEqual({ id: "openclaw", source: "model" });
  });
  it.each(["withCurrent", "assertCurrent"] as const)(
    "joins both account publications before projecting with %s and no elapsed slice",
    (kind) =>
      withOpenClawTestState(accountState, async ({ workspaceDir }) => {
        const clock = vi.spyOn(performance, "now").mockReturnValue(0);
        onTestFinished(() => clock.mockRestore());
        const { api, baseUrl } = subscriptionRoute;
        const base = { api, baseUrl, contextWindow: 128_000 };
        const entries = ["gpt-5.4", "gpt-5.5-pro"].map((id) => model("openai", id, base));
        const native = { nativeRuntime: "codex", contextWindow: 272_000 };
        const routeVariants = [...entries, ...entries.map((row) => ({ ...row, ...native }))];
        const modelCatalog = catalogSnapshot(entries, { routeVariants });
        const cfg = runtimeConfig({ "openai/gpt-5.4": "codex", "openai/gpt-5.5-pro": "codex" });
        const primary = "openai:primary";
        const sibling = "openai:sibling";
        cfg.agents!.defaults!.workspace = workspaceDir;
        cfg.agents!.defaults!.model = `openai/gpt-5.4@${primary}`;
        const chatgpt = oauth("openai", Date.now() + 3_600_000);
        const profiles = authStore({ [primary]: chatgpt, [sibling]: chatgpt });
        const accountCatalog = createPreparedAccountCatalogAccess(() => true);
        const invoke = accountCatalog.acquire.bind(accountCatalog);
        using acquire = vi.spyOn(accountCatalog, "acquire").mockImplementation(async (req) => {
          await nextImmediate();
          const { profileId } = req;
          const listedModelIds = profileId === sibling ? ["gpt-5.5-pro"] : [];
          const row = {
            provider: "openai",
            profileId,
            status: "ready" as const,
            listedModelIds,
          };
          return invoke({ ...req, refresh: true, allowDiscovery: true, load: async () => [row] });
        });
        const pluginRegistry = harnessRegistry("codex", {
          supports: ({ modelProvider }) =>
            modelProvider?.preparedAuth ? { supported: true } : fallback,
        });
        const owner = {
          ...createChatMetadataOwner(cfg, "gpt-5.4", {}, "openai", api),
          accountCatalog,
          pluginRegistry,
          metadataSnapshot: metadata,
          modelCatalog,
          isCurrent: () => true,
        };
        const routeSpy = vi
          .spyOn(openaiRoutes, "createOpenAIModelRoutesResolver")
          .mockImplementation(
            routeResolverFactory({ ...dualRoutes, preferredAuthRequirement: "subscription" }),
          );
        onTestFinished(() => routeSpy.mockRestore());
        const context = {
          getRuntimeConfig: () => cfg,
          loadGatewayModelCatalogSnapshot: vi.fn(),
          logGateway: { debug: vi.fn() },
        };
        const auth = { authStore: profiles, authModes: {} };
        const facts = { agentId: "main", owner, modelCatalog, ...auth };
        const authority =
          kind === "withCurrent"
            ? { withCurrent: async <T>(consume: () => T): Promise<Awaited<T>> => await consume() }
            : requestAuthority;
        const projection = await prepareChatMetadataModelProjection({
          context,
          facts,
          ...authority,
          preferredProfileId: sibling,
          profileProvider: "openai",
        });
        expect(acquire.mock.calls.map(([r]) => r.profileId)).toEqual([sibling, primary]);
        expect(projection.modelCatalog.map((m) => m.contextWindow)).toEqual([128_000, 272_000]);
        const rows = (projection.read().models ?? []).map((row) => [row.id, row.available]);
        expect(rows).toHaveLength(2);
        expect(Object.fromEntries(rows)).toEqual({ "gpt-5.4": false, "gpt-5.5-pro": true });
      }),
  );
});
describe("cooperative catalog projection compatibility invariants", () => {
  it("selects an available CLI binding without asking the same-named harness", () => {
    setupClaudeCliBackends();
    onTestFinished(() => {
      cliBackendsTesting.resetDepsForTest();
      vi.unstubAllEnvs();
    });
    const row = model("anthropic", "claude-listed");
    const supports = vi.fn(() => ({ supported: false as const }));
    const owner = decisions({
      snapshot: catalogSnapshot([row]),
      pluginRegistry: harnessRegistry("claude-cli", { supports }),
      cfg: runtimeConfig({ "anthropic/claude-listed": "openclaw" }),
      preparedRuntimeAuthModes: { "claude-cli": "oauth" },
      preparedSyntheticAuthComplete: true,
    });
    expect(owner.runtimeChoices(row)).toContain("claude-cli");
    expect(supports).not.toHaveBeenCalled();
  });
  it("keeps authorized results uncached and expired credentials unavailable", async () => {
    const owner = decisions({
      pinnedProfileId: "openai:fixture",
      preparedAuthStore: authStore({ "openai:fixture": token("expired", 1) }),
    });
    const requested = await owner.projectCatalog(requestAuthority);
    const offline = await owner.projectCatalog();
    expect([offline === requested, offline]).toEqual([false, requested]);
    expect(owner.evaluateEntry(entry).availability).toBe(false);
  });
  it("honors auto selection hints and live priorities", async () => {
    const base = model("projection-fixture", "model", { contextWindow: 10_000 });
    const hint = { ...base, nativeRuntime: "hinted", contextWindow: 20_000 };
    const preferred = { ...base, nativeRuntime: "preferred", contextWindow: 30_000 };
    const snapshot = catalogSnapshot([base], { routeVariants: [base, hint, preferred] });
    const supports = vi.fn(() => ({ supported: true as const }));
    const registry = harnessRegistry("hinted", { supports });
    const ranked = () => ({ supported: true as const, priority: 5 });
    const other = harnessRegistry("preferred", { supports: ranked });
    registry.agentHarnesses.push(...other.agentHarnesses);
    let priority = 10;
    using hintSpy = vi.spyOn(autoSelection, "resolveAgentHarnessAutoSelectionHint");
    hintSpy.mockImplementation(({ harness }) =>
      harness.id === "hinted" ? { supported: true, priority } : undefined,
    );
    const owner = decisions({ snapshot, pluginRegistry: registry });
    const read = () => owner.projectCatalog(requestAuthority);
    expect(await read()).toMatchObject([{ contextWindow: 20_000 }]);
    priority = 1;
    expect(await read()).toMatchObject([{ contextWindow: 30_000 }]);
    expect(supports).not.toHaveBeenCalled();
  });
  it("keeps distinct route policies and provider ownership in harness support", async () => {
    const row = { ...entry, api: platformRoute.api, baseUrl: platformRoute.baseUrl };
    const supports = vi.fn<Harness["supports"]>(({ modelProvider }) => ({
      supported: modelProvider?.runtimePolicy?.compatibleIds.includes("codex") === true,
    }));
    const owner = decisions({
      cfg: config,
      snapshot: catalogSnapshot([row]),
      preparedAuthStore: authStore({ "openai:fixture": apiKey("openai") }),
      pluginRegistry: harnessRegistry("codex", { supports }),
      routeResolverFactory:
        () =>
        ({ observedRoutes }) => {
          const compatibleIds = observedRoutes?.length === 2 ? ["codex"] : ["openclaw", "codex"];
          const routes = [{ ...platformRoute, runtimePolicy: { compatibleIds } }] as const;
          return { ...dualRoutes, routes };
        },
    });
    await owner.projectCatalog(requestAuthority);
    const donor = { ...row, baseUrl: subscriptionRoute.baseUrl };
    expect(owner.runtimeChoices(row, [row, donor])).toContain("codex");
    const facts = supports.mock.calls.map(([ctx]) => [
      Boolean(ctx.providerOwnerStatus),
      ctx.modelProvider?.runtimePolicy?.compatibleIds,
    ]);
    const compatible = [false, ["openclaw", "codex"]];
    expect(facts).toEqual(expect.arrayContaining([compatible, [true, ["codex"]]]));
  });
});
