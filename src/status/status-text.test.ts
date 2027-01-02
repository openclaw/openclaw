import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { createOAuthRefreshCredential } from "../agents/auth-profiles/credential-fixtures.test-support.js";
import {
  beginPromptCacheObservation,
  completePromptCacheObservation,
} from "../agents/embedded-agent-runner/prompt-cache-observability.js";
import { prepareProviderPrompt } from "../agents/embedded-agent-runner/provider-prompt-serialization.js";
import * as profileSelection from "../agents/model-profile-selection.js";
import {
  prepareProfileOwnedThinkingRow,
  prepareThinkingProfileFixture,
} from "../agents/model-profile-thinking.test-support.js";
import { prepareOpenClawModelProfiles } from "../agents/model-profile.js";
import * as builtInProfiles from "../agents/model-profiles/built-in.js";
import { createModelRuntimeChoiceOwnerFixture } from "../agents/model-runtime-choice.test-support.js";
import * as modelsConfig from "../agents/models-config-state.js";
import * as preparedCatalog from "../agents/prepared-model-catalog.js";
import { bindPreparedModelRuntimeAuth } from "../agents/prepared-model-runtime-auth.js";
import {
  seedSubagentRunForReadTest,
  resetSubagentRegistryForTests,
} from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { resolveThinkingSelectionForModel } from "../auto-reply/thinking.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { contextBudgetStatusFixture } from "../config/sessions/context-budget.test-support.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessageSync,
  loadSessionEntryReadOnly,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.sqlite-entry.js";
import { appendTranscriptMessage } from "../config/sessions/session-accessor.sqlite-transcript-write.js";
import { SESSION_RUN_USAGE_CLEAR_PATCH } from "../config/sessions/session-entry-projection.js";
import { projectSessionUsageSnapshot } from "../config/sessions/session-entry-usage.js";
import {
  SessionTranscriptProjectionUnavailableError,
  SessionTranscriptStorageUnavailableError,
} from "../config/sessions/session-transcript-projection-error.js";
import { waitForSessionTranscriptProjection } from "../config/sessions/session-transcript-reconcile.js";
import {
  SESSION_TOTAL_TOKENS_VERSION,
  type InternalSessionEntry as Entry,
} from "../config/sessions/types.js";
import * as transcriptTail from "../gateway/session-transcript-readers.js";
import * as transcriptUsage from "../gateway/session-transcript-usage.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import * as providerPolicySurface from "../plugins/provider-policy-surface.js";
import * as providerPublicArtifacts from "../plugins/provider-public-artifacts.js";
import {
  PREPARED_THINKING_POLICY,
  type PreparedThinkingPolicy,
} from "../plugins/provider-thinking-catalog.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import * as pluginRuntime from "../plugins/runtime.js";
import { attachSessionTranscriptRunId } from "../sessions/transcript-events.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import { buildStatusText, buildStatusReplyParts } from "./status-text.js";

const mocks = vi.hoisted(() => ({ cost: vi.fn(), usage: vi.fn() }));
vi.mock(import("../infra/session-cost-usage.js"), async (original) => ({
  ...(await original()),
  loadSessionCostSummariesFromCache: mocks.cost,
}));
vi.mock(import("../infra/provider-usage.js"), async (original) => ({
  ...(await original()),
  loadProviderUsageSummary: mocks.usage,
}));

type Params = Parameters<typeof buildStatusText>[0];
const entry = (patch: Partial<Entry> = {}): Entry => ({
  sessionId: "status",
  updatedAt: 0,
  ...patch,
});
const selected = { provider: "deepseek", model: "deepseek-v4-flash" };
const active = { provider: "fallback", model: "small-model" };
const modelEntry = ({ provider, model }: typeof selected) => ({ modelProvider: provider, model });
const modelLimits = (provider: string, id: string, contextWindow?: number) => ({
  provider,
  id,
  contextWindow,
  contextTokens: contextWindow,
});
const tokenUsage = {
  totalTokens: 45_000,
  totalTokensFresh: true,
  totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
} satisfies Partial<Entry>;
const fallback = "fallback/small-model";
const fallbackNotice = {
  kind: "active",
  selectedModel: "deepseek/deepseek-v4-flash",
  activeModel: fallback,
} satisfies NonNullable<Entry["fallbackNotice"]>;
const notice = (patch: Partial<NonNullable<Entry["fallbackNotice"]>>) => ({
  fallbackNotice: { ...fallbackNotice, ...patch },
});
const catalog = [
  modelLimits(selected.provider, selected.model, 1_000_000),
  modelLimits(active.provider, active.model, 128_000),
];
const oauth = { modelAuthOverride: "oauth", activeModelAuthOverride: "oauth" };
const usageSummary = (enabled = true) => ({
  updatedAt: Date.now(),
  providers: enabled
    ? [{ provider: "openai", displayName: "Codex", windows: [{ label: "5h", usedPercent: 25 }] }]
    : [],
});
const params = (patch: Partial<Params> = {}): Params => ({
  cfg: {},
  sessionKey: "agent:main:main",
  statusChannel: "mobilechat",
  provider: "openai",
  model: "gpt-5.4-mini",
  resolvedHarness: "openclaw",
  resolvedVerboseLevel: "off",
  resolvedReasoningLevel: "off",
  resolveDefaultThinkingLevel: async () => undefined,
  isGroup: false,
  defaultGroupActivation: () => "mention",
  modelAuthOverride: "api-key",
  activeModelAuthOverride: "api-key",
  includeTranscriptUsage: false,
  pluginHealthLineOverride: "Plugins: test",
  ...patch,
});
const render = (patch: Partial<Params>) => buildStatusText(params(patch));
const prepared = (patch: Partial<Params> = {}) =>
  buildStatusReplyParts(
    params({
      sessionEntry: entry({ sessionId: "prepared-context", ...tokenUsage }),
      ...selected,
      thinkingCatalog: catalog,
      ...patch,
    }),
  );
async function expectText(
  result: string | Promise<string | Awaited<ReturnType<typeof prepared>>>,
  contains: string[],
  absent: string[] = [],
) {
  const rendered = await result;
  const text = typeof rendered === "string" ? rendered : rendered.text;
  for (const value of contains) {
    expect(text).toContain(value);
  }
  for (const value of absent) {
    expect(text).not.toContain(value);
  }
}
describe("prepared status", () => {
  let state: OpenClawTestState;
  beforeEach(async () => {
    state = await createOpenClawTestState({ label: "status-text" });
    mocks.cost
      .mockReset()
      .mockResolvedValue({ summaries: [null], cacheStatus: { status: "partial" } });
    const actual = await vi.importActual<typeof import("../infra/provider-usage.js")>(
      "../infra/provider-usage.js",
    );
    mocks.usage.mockReset().mockImplementation(actual.loadProviderUsageSummary);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    clearRuntimeConfigSnapshot();
    await state.cleanup();
  });

  it("shows queue details for a zero debounce override", async () => {
    await expectText(
      prepared({ sessionEntry: entry({ queueMode: "collect", queueDebounceMs: 0, queueCap: 5 }) }),
      ["debounce 0ms", "cap 5"],
    );
  });

  it.each([{}, { queueDebounceMs: null, queueCap: null, queueDrop: null }])(
    "shows a plain collect queue line without option overrides: %j",
    async (fields) => {
      const sessionEntry = entry({ queueMode: "collect" });
      Object.assign(sessionEntry, fields);
      const { text } = await prepared({ sessionEntry });
      expect(text.split("\n")).toContain("🪢 Queue: collect");
    },
  );

  it("renders session status without a configured model", async () => {
    const cfg = {};
    const owner = createModelRuntimeChoiceOwnerFixture(cfg, undefined, {
      modelCatalog: { entries: [], routeVariants: [] },
    });
    bindPreparedModelRuntimeAuth(owner, { store: { version: 1, profiles: {} } });
    vi.spyOn(preparedCatalog, "getPreparedModelCatalogOwnerSnapshot").mockReturnValue(owner);

    await expectText(
      render({
        cfg,
        provider: "",
        model: "",
        modelAuthOverride: undefined,
        activeModelAuthOverride: undefined,
      }),
      ["Session: agent:main:main"],
      ["🔑 Auth:"],
    );
  });

  it.each([undefined, "auto"])(
    "honors named profile config and per-agent auto in status (%s)",
    async (agentProfile) => {
      const config = {
        agents: {
          defaults: { modelProfile: "unknown/missing" },
          entries: { main: { modelProfile: agentProfile } },
        },
      };
      const input = {
        cfg: config,
        provider: "fixture",
        model: "model",
        thinkingCatalog: [{ provider: "fixture", id: "model", reasoning: true }],
        resolvedThinkLevel: "low" as const,
        thinkingExplicit: true,
      };
      // An explicit level cannot hide a profile that execution would reject.
      const execute = () =>
        profileSelection.prepareCandidateModelProfile({
          config,
          agentId: "main",
          provider: "fixture",
          modelId: "model",
          wireModelId: "model",
          runtime: "openclaw",
        });
      if (agentProfile === undefined) {
        expect(execute).toThrow("Unknown profile: unknown/missing");
        await expect(prepared(input)).rejects.toThrow("Unknown profile: unknown/missing");
      } else {
        expect(execute().modelProfile.resolved.profileId).toBe("openclaw/base");
        await expect(prepared(input)).resolves.toHaveProperty(
          "text",
          expect.stringContaining("think low"),
        );
      }
    },
  );

  it.each([undefined, "low"] as const)(
    "preserves a counted model's named profile default and explicit thinking (%s)",
    async (resolvedThinkLevel) => {
      await expectText(
        render({
          cfg: { agents: { defaults: { modelProfile: "openclaw/zai-glm-5-3" } } },
          provider: "zai",
          model: "glm-5.2",
          thinkingCatalog: [
            { provider: "zai", id: "glm-5.2", reasoning: true, parameterCount: 25_000_000_000 },
          ],
          resolvedThinkLevel,
          thinkingExplicit: resolvedThinkLevel !== undefined,
        }),
        [`think ${resolvedThinkLevel ?? "max"}`],
        ["think off"],
      );
    },
  );

  it.each([
    { name: "pending Anthropic transport", provider: "anthropic", model: "claude-sonnet-4-6" },
    { name: "pending OpenAI transport", provider: "openai", model: "gpt-4o" },
    { name: "another runtime row", provider: "openai", model: "gpt-4o", rowRuntime: "claude-cli" },
    { name: "concrete native model", provider: "openai", model: "gpt-5.4", rowRuntime: "codex" },
    {
      name: "incompatible concrete native model",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      rowRuntime: "codex",
      error: "Explicit profile does not apply",
    },
    {
      name: "unknown profile on concrete native model",
      provider: "openai",
      model: "gpt-5.4",
      rowRuntime: "codex",
      profile: "unknown/missing",
      error: "Unknown profile: unknown/missing",
    },
    {
      name: "unknown profile before native identity",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      profile: "unknown/missing",
    },
    {
      name: "unknown profile before OpenAI native identity",
      provider: "openai",
      model: "gpt-5.4",
      profile: "unknown/missing",
    },
    {
      name: "incompatible embedded model without a catalog row",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      runtime: "openclaw",
      error: "Explicit profile does not apply",
    },
  ])(
    "validates named status profiles only against concrete native identity: $name",
    async (fixture) => {
      const result = prepared({
        cfg: { agents: { defaults: { modelProfile: fixture.profile ?? "openclaw/openai-gpt-5" } } },
        provider: fixture.provider,
        model: fixture.model,
        resolvedHarness: fixture.runtime ?? "codex",
        resolvedThinkLevel: "low",
        thinkingExplicit: true,
        thinkingCatalog: fixture.rowRuntime
          ? [{ provider: fixture.provider, id: fixture.model, nativeRuntime: fixture.rowRuntime }]
          : [],
      });
      if (fixture.error) {
        await expect(result).rejects.toThrow(fixture.error);
      } else {
        await expect(result).resolves.toHaveProperty("text", expect.stringContaining("think low"));
      }
    },
  );

  it.each([
    ["google", "gemini-3.5-flash", "openclaw", "medium", 1],
    ["google", "gemini-3.5-flash", "google-gemini-cli", "low", 0],
    ["meta", "muse-spark-1.3", "muse", "high", 1],
    ["meta", "muse-spark-1.2", "openclaw", "high", 1],
    ["meta", "muse-spark-1.2-preview", "openclaw", "low", 1],
  ] as const)(
    "prepares automatic reasoning only for applicable %s/%s profiles on %s",
    async (provider, model, runtime, expected, preparations) => {
      mocks.usage.mockResolvedValue(usageSummary(false));
      const prepare = vi.spyOn(profileSelection, "prepareCandidateModelProfile");
      const policy: PreparedThinkingPolicy = {
        resolve: ({ modelProfileDefaultThinkingLevel }) => ({
          levels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
          defaultLevel: "low",
          requestedDefaultLevel: modelProfileDefaultThinkingLevel,
        }),
      };
      const row = {
        provider,
        id: model,
        nativeRuntime: runtime === "openclaw" ? undefined : runtime,
        reasoning: true,
        [PREPARED_THINKING_POLICY]: policy,
      };
      const result = await prepared({
        provider,
        model,
        resolvedHarness: runtime,
        thinkingCatalog: [row],
        thinkingExplicit: false,
        resolvedThinkLevel: "low",
      });
      expect(result.text).toContain(`think ${expected}`);
      expect(prepare).toHaveBeenCalledTimes(preparations);
    },
  );

  it("still validates an agent's embedded profile on a native row", async () => {
    mocks.usage.mockResolvedValue(usageSummary(false));
    const provider = "google";
    const model = "gemini-3.5-flash";
    const nativeRuntime = "google-gemini-cli";
    await expect(
      prepared({
        cfg: {
          agents: { entries: { main: { modelProfile: "openclaw/google-gemini-3-5-flash" } } },
        },
        provider,
        model,
        resolvedHarness: nativeRuntime,
        thinkingCatalog: [{ provider, id: model, nativeRuntime, reasoning: true }],
      }),
    ).rejects.toThrow("Explicit profile does not apply");
  });

  it("keeps native verbosity before and after provider registration", async () => {
    const provider = "openai";
    const model = "gpt-5.4-mini";
    const hasDefault = builtInProfiles.hasBuiltInReasoningDefault;
    vi.spyOn(builtInProfiles, "hasBuiltInReasoningDefault").mockImplementation((id, runtime) =>
      hasDefault(id === provider ? "google" : id, runtime),
    );
    const policy = providerPolicySurface.resolveDirectBundledProviderPolicySurface(provider);
    if (!policy?.resolveModelProfileClasses) {
      throw new Error("Missing OpenAI model profile policy artifact");
    }
    const registry = createEmptyPluginRegistry();
    registry.providers.push({
      pluginId: provider,
      source: "test",
      provider: {
        id: provider,
        label: "OpenAI",
        auth: [],
        resolveModelProfileClasses: policy.resolveModelProfileClasses,
      },
    });
    const activeRegistry = vi.spyOn(pluginRuntime, "getActivePluginRegistry").mockReturnValue(null);
    const status = () =>
      prepared({
        provider,
        model,
        resolvedHarness: "codex",
        thinkingCatalog: [{ provider, id: model, nativeRuntime: "codex", reasoning: true }],
        thinkingExplicit: false,
        resolvedThinkLevel: "medium",
      });
    await expectText(status(), ["think medium", "text low"]);
    activeRegistry.mockReturnValue(registry);
    await expectText(status(), ["think medium", "text low"]);
  });

  it.each([
    { marked: true, expected: "medium (profile prefers high)" },
    { marked: true, excluded: true, expected: "off" },
    { marked: false, expected: "medium" },
    { marked: true, explicit: true, expected: "low" },
    { marked: true, configured: true, expected: "low" },
    { marked: true, session: true, expected: "low" },
  ])("renders the selected row's profile default and explicit precedence: %j", async (fixture) => {
    const original = prepareProfileOwnedThinkingRow({ thinkingLevelMap: { high: null } });
    if (fixture.excluded) {
      original.compat = { ...original.compat, thinkingLevels: ["high"] };
    }
    const row = fixture.marked ? original : structuredClone(original);
    const preparedModelProfile = prepareThinkingProfileFixture({
      provider: row.provider,
      modelId: row.id,
      wireModelId: row.id,
      level: "high",
    });
    vi.spyOn(builtInProfiles, "hasBuiltInReasoningDefault").mockReturnValue(true);
    const prepare = vi
      .spyOn(profileSelection, "prepareCandidateModelProfile")
      .mockReturnValue(preparedModelProfile);
    const result = await prepared({
      provider: row.provider,
      model: row.id,
      thinkingCatalog: [row],
      thinkingExplicit: fixture.explicit ?? false,
      resolvedThinkLevel:
        fixture.explicit || fixture.configured || fixture.session ? "low" : "medium",
      cfg: fixture.configured ? { agents: { defaults: { thinkingDefault: "low" } } } : {},
      ...(fixture.session ? { sessionEntry: entry({ thinkingLevel: "low" }) } : {}),
    });
    expect(result.text).toContain(`think ${fixture.expected}`);
    expect(result.text.includes("profile prefers")).toBe(
      fixture.expected.includes("profile prefers"),
    );
    if (!fixture.marked || fixture.excluded) {
      expect(result.text).not.toContain("requested high");
    }
    expect(prepare).toHaveBeenCalledTimes(
      fixture.explicit || fixture.configured || fixture.session ? 0 : 1,
    );
  });

  it.each([
    {
      name: "recorded zero",
      usage: { inputTokens: 100, estimatedCostUsd: 0 },
      cost: "Cost: $0.0000",
    },
    {
      name: "unavailable usage",
      usage: { usageReport: { state: "unavailable" as const } },
      cost: undefined,
    },
    { name: "no token usage", usage: {}, cost: undefined },
  ])("renders $name without optional pricing preparation", async ({ usage, cost }) => {
    using preparation = vi.spyOn(modelsConfig, "captureModelsJsonCostSource");
    const text = await render({
      ...selected,
      thinkingCatalog: catalog,
      sessionEntry: entry({ ...modelEntry(selected), ...usage }),
    });
    expect(preparation).not.toHaveBeenCalled();
    if (cost) {
      expect(text).toContain(cost);
    } else {
      expect(text).not.toContain("Cost:");
    }
  });

  it.each([
    { name: "admitted wire", nativeOnly: false, staleProfile: false, verbosity: "high" },
    { name: "stale prepared wire", nativeOnly: false, staleProfile: true, verbosity: "high" },
    { name: "unverified wire", nativeOnly: true, staleProfile: false, verbosity: "medium" },
  ])("projects status verbosity for $name", async ({ nativeOnly, staleProfile, verbosity }) => {
    const provider = "openai";
    const model = "gpt-5.4-mini";
    const wireModelId = model + "-wire";
    const row = { provider, id: model, name: "Fixture" };
    const cfg = {};
    const owner = createModelRuntimeChoiceOwnerFixture(cfg, undefined, {
      modelCatalog: {
        entries: [row],
        routeVariants: [
          { ...row, id: wireModelId, nativeRuntime: nativeOnly ? "codex" : undefined },
        ],
      },
    });
    vi.spyOn(preparedCatalog, "getPreparedModelCatalogOwnerSnapshot").mockReturnValue(owner);
    const readProviderPolicy = providerPolicySurface.resolveDirectBundledProviderPolicySurface;
    vi.spyOn(providerPolicySurface, "resolveDirectBundledProviderPolicySurface").mockImplementation(
      (providerId) => {
        const policy = readProviderPolicy(providerId);
        return providerId === provider
          ? {
              ...policy,
              normalizeModelCatalogId: (context) =>
                context.modelId === wireModelId
                  ? model
                  : (policy?.normalizeModelCatalogId?.(context) ?? null),
            }
          : policy;
      },
    );

    const profile = (name: string, textVerbosity: "medium" | "high") => ({
      apiVersion: "agentprofiles.io/v2",
      kind: "AgentProfile",
      metadata: { namespace: "fixture", name },
      spec: {
        common: { behavior: { chat: { defaults: { generation: { verbosity: textVerbosity } } } } },
      },
    });
    const resolve = prepareOpenClawModelProfiles(
      {
        schemaVersion: 2,
        profiles: [
          profile("base", "medium"),
          {
            ...profile("wire", "high"),
            extends: "fixture/base",
            appliesTo: { modelIds: [{ exact: wireModelId }] },
          },
        ],
        bindings: [{ profileId: "fixture/wire", selector: { canonicalModelId: model } }],
      },
      { fallbackProfileId: "fixture/base" },
    );
    const resolveProfile = vi
      .spyOn(builtInProfiles, "resolveBuiltInModelProfile")
      .mockImplementation((context) => resolve(context));
    const prepare = vi.spyOn(profileSelection, "prepareCandidateModelProfile");
    if (staleProfile) {
      vi.spyOn(builtInProfiles, "hasBuiltInReasoningDefault").mockReturnValue(true);
      prepare.mockReturnValue({
        modelProfile: resolve({
          providerId: provider,
          canonicalModelId: model,
          wireModelId: model + "-stale",
          runtime: "embedded",
          task: "chat",
        }),
        policy: undefined,
      });
    }
    const result = await prepared({
      cfg,
      provider,
      model,
      resolvedThinkLevel: "low",
      thinkingExplicit: !staleProfile,
    });
    expect(prepare).toHaveBeenCalledTimes(staleProfile ? 1 : 0);
    expect(resolveProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        canonicalModelId: model,
        wireModelId: nativeOnly ? undefined : wireModelId,
      }),
      undefined,
      expect.anything(),
    );
    expect(result.text).toContain("text " + verbosity);
  });

  it.each([
    {
      name: "a transcript model without a native row",
      selectedRuntime: "codex",
      displayedRuntime: "openclaw",
      hasRecordedModel: false,
      usesNamedProfile: true,
      namedProfile: "openclaw/base",
    },
    {
      name: "a native transcript model when the selected model has no native row",
      selectedRuntime: "openclaw",
      displayedRuntime: "codex",
      hasRecordedModel: false,
      usesNamedProfile: false,
      namedProfile: "openclaw/openai-gpt-6-astra",
    },
    {
      name: "a native transcript model when both models have native rows",
      selectedRuntime: "codex",
      displayedRuntime: "codex",
      hasRecordedModel: false,
      usesNamedProfile: true,
      namedProfile: "openclaw/base",
    },
    {
      name: "the recorded native fallback model",
      selectedRuntime: "openclaw",
      displayedRuntime: "codex",
      hasRecordedModel: true,
      usesNamedProfile: true,
      namedProfile: "openclaw/base",
    },
  ])("preserves named native status profile selection for $name", async (fixture) => {
    const provider = "openai";
    const model = "gpt-6.3-astra";
    const displayedModel = "gpt-6.2-sol";
    vi.spyOn(transcriptUsage, "readRecentSessionUsageFromTranscriptAsync").mockResolvedValue({
      modelProvider: provider,
      model: displayedModel,
      inputTokens: 10,
      outputTokens: 2,
    });
    const resolveProfile = vi.spyOn(builtInProfiles, "resolveBuiltInModelProfile");
    const result = await prepared({
      cfg: { agents: { entries: { main: { modelProfile: fixture.namedProfile } } } },
      provider,
      model,
      resolvedHarness: "codex",
      sessionEntry: entry(
        fixture.hasRecordedModel ? { modelProvider: provider, model: displayedModel } : {},
      ),
      includeTranscriptUsage: true,
      thinkingCatalog: [
        { provider, id: model, nativeRuntime: fixture.selectedRuntime },
        { provider, id: displayedModel, nativeRuntime: fixture.displayedRuntime },
      ],
    });
    expect(result.text).toContain("Runtime: OpenAI Codex");
    expect(resolveProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: provider,
        canonicalModelId: displayedModel,
        runtime: "codex",
        wireModelId: fixture.displayedRuntime === "codex" ? displayedModel : undefined,
      }),
      fixture.usesNamedProfile
        ? expect.objectContaining({ agent: fixture.namedProfile })
        : undefined,
      expect.anything(),
    );
  });

  it.each([
    { createPreparedCatalog: false, qualifyUsage: false },
    { createPreparedCatalog: true, qualifyUsage: false },
    { createPreparedCatalog: true, qualifyUsage: true },
  ])(
    "keeps the named native profile when transcript usage reports a catalog alias (%o)",
    async ({ createPreparedCatalog, qualifyUsage }) => {
      const provider = "openai";
      const model = "gpt-5.4";
      const alias = "gpt-5.4-codex";
      const row = { provider, id: model, name: "GPT-5.4", nativeRuntime: "codex" };
      const cfg = { agents: { entries: { main: { modelProfile: "openclaw/base" } } } };
      if (createPreparedCatalog) {
        const owner = createModelRuntimeChoiceOwnerFixture(cfg, undefined, {
          modelCatalog: { entries: [row], routeVariants: [row] },
        });
        vi.spyOn(preparedCatalog, "getPreparedModelCatalogOwnerSnapshot").mockReturnValue(owner);
      }
      vi.spyOn(transcriptUsage, "readRecentSessionUsageFromTranscriptAsync").mockResolvedValue({
        ...(qualifyUsage && { modelProvider: provider }),
        model: alias,
        inputTokens: 10,
        outputTokens: 2,
      });
      const resolveProfile = vi.spyOn(builtInProfiles, "resolveBuiltInModelProfile");
      const result = await prepared({
        cfg,
        provider,
        model,
        resolvedHarness: "codex",
        sessionEntry: entry(),
        includeTranscriptUsage: true,
        thinkingCatalog: [row],
      });
      expect(result.text).not.toContain("text low");
      expect(resolveProfile).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId: provider,
          canonicalModelId: qualifyUsage ? provider + "/" + alias : alias,
          runtime: "codex",
          wireModelId: model,
        }),
        expect.objectContaining({ agent: "openclaw/base" }),
        expect.anything(),
      );
    },
  );

  it("preserves named GPT-5 verbosity when usage reports a different qualified native alias", async () => {
    const provider = "openai";
    const model = "gpt-5.4-mini";
    const alias = "gpt-5.4-codex";
    const wireModelId = "gpt-5.4";
    const namedProfile = "openclaw/openai-gpt-5";
    const row = { provider, id: model, name: "GPT-5.4 mini", nativeRuntime: "codex" };
    const finalRow = { ...row, id: wireModelId, name: "GPT-5.4" };
    const cfg = { agents: { entries: { main: { modelProfile: namedProfile } } } };
    const owner = createModelRuntimeChoiceOwnerFixture(cfg, undefined, {
      modelCatalog: { entries: [row, finalRow], routeVariants: [row, finalRow] },
    });
    vi.spyOn(preparedCatalog, "getPreparedModelCatalogOwnerSnapshot").mockReturnValue(owner);
    vi.spyOn(transcriptUsage, "readRecentSessionUsageFromTranscriptAsync").mockResolvedValue({
      modelProvider: provider,
      model: alias,
      inputTokens: 10,
      outputTokens: 2,
    });
    const resolveProfile = vi.spyOn(builtInProfiles, "resolveBuiltInModelProfile");
    const result = await prepared({
      cfg,
      provider,
      model,
      resolvedHarness: "codex",
      sessionEntry: entry(),
      includeTranscriptUsage: true,
    });
    expect(result.text).toContain("text low");
    expect(resolveProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: provider,
        canonicalModelId: provider + "/" + alias,
        runtime: "codex",
        wireModelId,
      }),
      expect.objectContaining({ agent: namedProfile }),
      expect.anything(),
    );
  });

  it.each([
    [undefined, "text low"],
    [{ textVerbosity: "high" }, "text high"],
    [{ text_verbosity: null }, undefined],
    [{ text_verbosity: undefined }, undefined],
  ] as const)("preserves profile verbosity in status (%o)", async (modelParams, expected) => {
    const result = await prepared({
      provider: "openai",
      model: "gpt-5.4-mini",
      cfg:
        modelParams === undefined
          ? {}
          : {
              agents: { defaults: { models: { "openai/gpt-5.4-mini": { params: modelParams } } } },
            },
    });
    if (expected) {
      expect(result.text).toContain(expected);
    } else {
      expect(result.text).not.toMatch(/text (low|medium|high)/);
    }
  });

  it.each([
    [false, undefined, false, "high"],
    [false, undefined, true, "medium"],
    [undefined, undefined, false, "medium"],
    [false, "low", true, "low"],
  ] as const)(
    "projects effective profile thinking for derived status (%s, %s, %s)",
    async (thinkingExplicit, configured, disablesHigh, expected) => {
      const provider = "fixture-provider";
      const model = "fixture-model";
      const catalogCanonicalModelId = "fixture-backing";
      const owner: PreparedThinkingPolicy = {
        resolve: (context) => ({
          levels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
          defaultLevel: context.modelProfileDefaultThinkingLevel ?? "medium",
          requestedDefaultLevel: context.modelProfileDefaultThinkingLevel,
        }),
      };
      const row = {
        provider,
        id: model,
        name: "Fixture",
        reasoning: true,
        params: { canonicalModelId: catalogCanonicalModelId },
        thinkingLevelMap: disablesHigh ? { high: null } : undefined,
        [PREPARED_THINKING_POLICY]: owner,
      };
      vi.spyOn(builtInProfiles, "hasBuiltInReasoningDefault").mockReturnValue(true);
      const prepare = vi.spyOn(profileSelection, "prepareCandidateModelProfile").mockReturnValue(
        prepareThinkingProfileFixture({
          provider,
          modelId: model,
          wireModelId: model,
          catalogCanonicalModelId,
          level: "high",
        }),
      );
      const result = await prepared({
        provider,
        model,
        thinkingCatalog: [row],
        thinkingExplicit,
        cfg:
          configured === undefined ? {} : { agents: { defaults: { thinkingDefault: configured } } },
        resolvedThinkLevel: configured ?? "medium",
      });
      expect(result.text).toContain(`think ${expected}`);
      expect(prepare).toHaveBeenCalledTimes(
        thinkingExplicit === false && configured === undefined ? 1 : 0,
      );
    },
  );

  it("uses the same alternate Opus profile default for inference and rendered status", async () => {
    const provider = "anthropic";
    const model = "claude-opus-5-5";
    const policy = providerPolicySurface.resolveDirectBundledProviderPolicySurface(provider);
    if (!policy?.resolveThinkingProfile) {
      throw new Error("Missing Anthropic thinking policy artifact");
    }
    const row = {
      provider,
      id: model,
      api: "anthropic-messages",
      reasoning: true,
      [PREPARED_THINKING_POLICY]: { resolve: policy.resolveThinkingProfile },
    };
    const preparedModelProfile = prepareThinkingProfileFixture({
      provider,
      modelId: model,
      wireModelId: model,
      level: "high",
    });
    vi.spyOn(profileSelection, "prepareCandidateModelProfile").mockReturnValue(
      preparedModelProfile,
    );
    expect(
      resolveThinkingSelectionForModel({
        provider,
        model,
        agentRuntime: "openclaw",
        catalog: [row],
        preparedModelProfile,
      }).level,
    ).toBe("high");

    const result = await prepared({
      provider,
      model,
      thinkingCatalog: [row],
      thinkingExplicit: false,
      resolvedThinkLevel: "medium",
    });
    expect(result.text).toContain("think high");
  });

  it.each([
    {
      model: "claude-sonnet-5-5",
      reasoning: true,
      restricted: false,
      profileLevel: "medium",
      requested: "medium",
      effective: "medium",
    },
    {
      model: "claude-sonnet-5-5",
      reasoning: true,
      restricted: true,
      profileLevel: "high",
      requested: "high",
      effective: "medium",
    },
    {
      model: "claude-sonnet-5-5",
      reasoning: false,
      restricted: false,
      profileLevel: "high",
      requested: "off",
      effective: "off",
    },
    {
      model: "claude-sonnet-5-5",
      reasoning: false,
      restricted: true,
      profileLevel: "high",
      requested: "off",
      effective: "off",
    },
    {
      model: "claude-haiku-5-5",
      reasoning: true,
      restricted: false,
      profileLevel: "high",
      requested: "high",
      effective: "high",
    },
    {
      model: "claude-haiku-5-5",
      reasoning: true,
      restricted: true,
      profileLevel: "medium",
      requested: "medium",
      effective: "low",
    },
    {
      model: "claude-haiku-5-5",
      reasoning: false,
      restricted: false,
      profileLevel: "medium",
      requested: "off",
      effective: "off",
    },
    {
      model: "claude-haiku-5-5",
      reasoning: false,
      restricted: true,
      profileLevel: "medium",
      requested: "off",
      effective: "off",
    },
  ] as const)(
    "keeps $model profile intent and effective status distinct (reasoning=$reasoning, restricted=$restricted)",
    async ({ model, reasoning, restricted, profileLevel, requested, effective }) => {
      const provider = "anthropic";
      const policy = providerPolicySurface.resolveDirectBundledProviderPolicySurface(provider);
      if (!policy?.resolveThinkingProfile) {
        throw new Error("Missing Anthropic thinking policy artifact");
      }
      const row = {
        provider,
        id: model,
        api: "anthropic-messages",
        reasoning,
        thinkingLevelMap: restricted ? { [profileLevel]: null } : undefined,
        [PREPARED_THINKING_POLICY]: { resolve: policy.resolveThinkingProfile },
      };
      const preparedModelProfile = prepareThinkingProfileFixture({
        provider,
        modelId: model,
        wireModelId: model,
        level: profileLevel,
      });
      vi.spyOn(profileSelection, "prepareCandidateModelProfile").mockReturnValue(
        preparedModelProfile,
      );
      const selection = resolveThinkingSelectionForModel({
        provider,
        model,
        agentRuntime: "openclaw",
        catalog: [row],
        preparedModelProfile,
      });
      expect(selection).toMatchObject({ requestedLevel: requested, level: effective });
      expect(selection.requestedProfileDefault).toBe(reasoning ? true : undefined);

      const fallbackModelId = "claude-sonnet-4-6";
      expect(
        resolveThinkingSelectionForModel({
          provider,
          model: fallbackModelId,
          agentRuntime: "openclaw",
          level: selection.requestedLevel,
          catalog: [{ ...row, id: fallbackModelId, reasoning: true, thinkingLevelMap: undefined }],
        }).level,
      ).toBe(requested);

      const result = await prepared({
        provider,
        model,
        thinkingCatalog: [row],
        thinkingExplicit: false,
        resolvedThinkLevel: selection.requestedLevel,
      });
      expect(result.text).toContain(`think ${effective}`);
    },
  );

  it.each([
    { name: "projects the accepted default", owner: "captured", expected: "high" },
    {
      name: "uses the selected row to clamp the requested default",
      owner: "captured",
      disablesHigh: true,
      expected: "medium (profile prefers high)",
    },
    {
      name: "uses the active owner for the selected alias and backing model",
      owner: "active",
      aliased: true,
      expected: "high",
    },
    {
      name: "keeps the legacy default when the owner declines",
      owner: "decline",
      expected: "medium",
    },
    { name: "keeps a captured null authoritative", owner: "captured-null", expected: "medium" },
    {
      name: "keeps the legacy default without an active owner",
      owner: "unowned",
      expected: "medium",
    },
    { name: "keeps the row-owned ladder authoritative", rowOwned: true, expected: "medium" },
    { name: "keeps explicit thinking", explicit: true, prepares: false, expected: "medium" },
    {
      name: "ignores a missing native row",
      row: "missing",
      prepares: false,
      expected: "medium",
    },
    {
      name: "ignores a row for another runtime",
      row: "wrong-runtime",
      prepares: false,
      expected: "medium",
    },
    {
      name: "ignores an untagged row even when provider and runtime ids match",
      row: "untagged",
      prepares: false,
      expected: "medium",
    },
  ])(
    "$name in native status",
    async ({
      owner = "captured",
      row = "selected",
      aliased,
      disablesHigh,
      rowOwned,
      explicit = false,
      prepares = true,
      expected,
    }) => {
      const provider = "fixture-provider";
      const model = "fixture-model";
      const runtime = row === "untagged" ? provider : "fixture-native";
      const wireModelId = aliased ? model.toUpperCase() : model;
      const catalogCanonicalModelId = "fixture-backing";
      const modelParams = { canonicalModelId: catalogCanonicalModelId };
      const levels = [{ id: "low" }, { id: "medium" }, { id: "high" }] as const;
      const accept: PreparedThinkingPolicy["resolve"] = (context) => ({
        levels,
        defaultLevel: "low",
        requestedDefaultLevel: context.modelProfileDefaultThinkingLevel,
      });
      const captured = vi.fn<PreparedThinkingPolicy["resolve"]>(
        owner === "decline" ? () => ({ levels, defaultLevel: "low" }) : accept,
      );
      const activePolicy = vi.fn(accept);
      const registry = createEmptyPluginRegistry();
      registry.providers.push({
        pluginId: provider,
        source: "test",
        provider: {
          id: provider,
          label: "Fixture",
          auth: [],
          resolveThinkingProfile: activePolicy,
        },
      });
      vi.spyOn(pluginRuntime, "getActivePluginRegistry").mockReturnValue(
        owner === "active" || owner === "captured-null" ? registry : null,
      );
      const publicPolicy = vi.fn(accept);
      vi.spyOn(providerPublicArtifacts, "resolveProviderPolicySurface").mockReturnValue({
        resolveThinkingProfile: publicPolicy,
      });
      vi.spyOn(builtInProfiles, "hasBuiltInReasoningDefault").mockReturnValue(true);
      const prepare = vi.spyOn(profileSelection, "prepareCandidateModelProfile").mockReturnValue(
        prepareThinkingProfileFixture({
          provider,
          modelId: model,
          wireModelId,
          catalogCanonicalModelId,
          runtime,
          level: "high",
        }),
      );
      const catalogEntry = {
        provider,
        id: wireModelId,
        name: "Fixture",
        nativeRuntime: row === "untagged" ? undefined : row === "wrong-runtime" ? "other" : runtime,
        reasoning: true,
        params: modelParams,
        thinkingLevelMap: disablesHigh ? { high: null } : undefined,
        compat: rowOwned ? { defaultThinkingLevel: "low" } : undefined,
        [PREPARED_THINKING_POLICY]:
          owner === "captured-null"
            ? null
            : owner === "captured" || owner === "decline"
              ? { resolve: captured }
              : undefined,
      };
      const result = await prepared({
        provider,
        model,
        resolvedHarness: runtime,
        thinkingCatalog: row === "missing" ? [] : [catalogEntry],
        thinkingExplicit: explicit,
        resolvedThinkLevel: "medium",
      });
      expect(result.text).toContain(`think ${expected}`);
      if (!disablesHigh) {
        expect(result.text).not.toContain("clamped");
      }
      expect(prepare).toHaveBeenCalledTimes(prepares ? 1 : 0);
      if (prepares) {
        expect(prepare).toHaveBeenCalledWith(
          expect.objectContaining({ provider, modelId: model, wireModelId, modelParams, runtime }),
        );
      }
      if (owner === "active") {
        expect(activePolicy).toHaveBeenCalledWith(
          expect.objectContaining({
            agentRuntime: runtime,
            params: modelParams,
            modelProfileDefaultThinkingLevel: "high",
          }),
        );
      } else {
        expect(activePolicy).not.toHaveBeenCalled();
      }
      expect(publicPolicy).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["low", true, false, undefined, "low", undefined, undefined],
    ["medium", true, false, undefined, "medium", undefined, undefined],
    ["max", true, true, undefined, "xhigh", undefined, undefined],
    ["max", false, false, undefined, "off", undefined, undefined],
    ["max", false, true, undefined, "off", undefined, undefined],
    ["low", true, false, "high", "high", undefined, undefined],
    ["low", true, false, undefined, "off", false, undefined],
    ["low", true, false, undefined, "high", undefined, "high"],
  ] as const)(
    "renders MiniMax profile %s with reasoning=%s, restricted=%s and explicit=%s",
    async (
      profileLevel,
      reasoning,
      restricted,
      explicit,
      effective,
      configuredReasoning,
      rowDefault,
    ) => {
      const provider = "minimax";
      const model = "MiniMax-M3.1-Flash";
      const policy = providerPolicySurface.resolveDirectBundledProviderPolicySurface(provider);
      if (!policy?.resolveThinkingProfile) {
        throw new Error("Missing MiniMax thinking policy artifact");
      }
      const row = {
        provider,
        id: model,
        api: "anthropic-messages",
        reasoning,
        configuredReasoning,
        compat: rowDefault === undefined ? undefined : { defaultThinkingLevel: rowDefault },
        thinkingLevelMap: restricted ? { max: null } : undefined,
        [PREPARED_THINKING_POLICY]: { resolve: policy.resolveThinkingProfile },
      };
      const preparedModelProfile = prepareThinkingProfileFixture({
        provider,
        modelId: model,
        wireModelId: model,
        level: profileLevel,
      });
      vi.spyOn(profileSelection, "prepareCandidateModelProfile").mockReturnValue(
        preparedModelProfile,
      );
      const selection = resolveThinkingSelectionForModel({
        provider,
        model,
        agentRuntime: "openclaw",
        catalog: [row],
        preparedModelProfile,
        level: explicit,
      });
      const requested =
        explicit ??
        (!reasoning || configuredReasoning === false ? "off" : (rowDefault ?? profileLevel));
      expect(selection).toMatchObject({ requestedLevel: requested, level: effective });
      expect(selection.requestedProfileDefault).toBe(
        reasoning && configuredReasoning !== false && !rowDefault && !explicit ? true : undefined,
      );
      const result = await prepared({
        provider,
        model,
        thinkingCatalog: [row],
        thinkingExplicit: explicit !== undefined,
        resolvedThinkLevel: selection.requestedLevel,
      });
      expect(result.text).toContain(`think ${effective}`);
    },
  );

  it("bounds catalog identity work per status reply and renews changed provider policies", async () => {
    const entries = Array.from({ length: 24 }, (_, index) => ({
      provider: "fixture",
      id: `model-${index}`,
      name: `Model ${index}`,
    }));
    const routeVariants = entries.map((row) => ({
      ...row,
      id: `vendor/${row.id}`,
      nativeRuntime: "fixture-native",
      contextWindow: 128_000,
      contextTokens: 128_000,
    }));
    const cfg = {};
    const owner = createModelRuntimeChoiceOwnerFixture(cfg, undefined, {
      modelCatalog: { entries, routeVariants },
    });
    vi.spyOn(preparedCatalog, "getPreparedModelCatalogOwnerSnapshot").mockReturnValue(owner);
    const normalize = vi.fn(({ modelId }: { modelId: string }) =>
      modelId.replace(/^vendor\//u, ""),
    );
    const policy = vi
      .spyOn(providerPolicySurface, "resolveDirectBundledProviderPolicySurface")
      .mockImplementation((provider) =>
        provider === "fixture" ? { normalizeModelCatalogId: normalize } : null,
      );
    const reply = () =>
      prepared({
        cfg,
        provider: "fixture",
        model: "model-0",
        resolvedHarness: "fixture-native",
      });
    await expectText(reply(), ["Context: 45k/128k"]);
    expect(normalize.mock.calls.length).toBeLessThan(entries.length * 10);
    policy.mockImplementation((provider) =>
      provider === "fixture"
        ? {
            normalizeModelCatalogId: ({ modelId }) => modelId,
          }
        : null,
    );
    await expectText(reply(), ["Context: 45k/?"], ["45k/128k"]);
  });

  it.each([
    [undefined, undefined, "off", "channels.telegram.richMessages=true"],
    [true, undefined, "on", "sendRichMessage enabled"],
    [true, "session", "off", "enable richMessages for this Telegram account"],
    [true, "request", "off", "enable richMessages for this Telegram account"],
  ] as const)(
    "renders Telegram features (%s, account=%s)",
    async (richMessages, account, enabled, hint) => {
      const telegram = {
        richMessages,
        ...(account ? { accounts: { Work: { richMessages: false } } } : {}),
      };
      await expectText(
        render({
          cfg: { channels: { telegram } },
          statusChannel: "telegram",
          sessionEntry: entry({
            delivery:
              account === "session"
                ? normalizeSessionDeliveryState({
                    context: { channel: "telegram", accountId: "work" },
                  })
                : undefined,
          }),
          statusAccountId: account === "request" ? "work" : undefined,
        }),
        [`Telegram rich messages: ${enabled}`, hint],
      );
    },
  );

  it.each([
    [undefined, "off", "channels.telegram.widgets=true"],
    [true, "on", "Bot API 10.4 message widgets"],
  ] as const)("renders the Telegram widgets setting (%s)", async (widgets, enabled, hint) => {
    await expectText(
      render({
        cfg: { channels: { telegram: { widgets } } },
        statusChannel: "telegram",
        sessionEntry: entry({}),
      }),
      [`Telegram widgets: ${enabled}`, hint],
    );
  });

  it("shows the selected global agent's children instead of the default agent's", async () => {
    const cfg: Params["cfg"] = {
      agents: { defaults: { systemAgent: { agentId: "ops" } }, entries: { research: {}, ops: {} } },
      session: { scope: "global" },
    };
    await resetSubagentRegistryForTests({ persist: false });
    setRuntimeConfigSnapshot(cfg);
    try {
      for (const agentId of ["research", "ops"]) {
        seedSubagentRunForReadTest({
          runId: `status-global-${agentId}`,
          childSessionKey: `agent:${agentId}:subagent:status-worker`,
          controllerSessionKey: "global",
          requesterSessionKey: "global",
          requesterAgentId: agentId,
          requesterDisplayKey: "global",
          task: `${agentId} status worker`,
          cleanup: "keep",
          createdAt: Date.now() - 1_000,
          startedAt: Date.now() - 1_000,
        });
      }
      await expectText(
        render({ cfg, sessionKey: "global", agentId: "research" }),
        ["🤖 Subagents: 1 active", "research status worker"],
        ["ops status worker"],
      );
    } finally {
      await resetSubagentRegistryForTests({ persist: false });
    }
  });

  async function googleStatus(preparedCatalogAvailable = true) {
    const cfg = {};
    const model = { provider: "google", id: "gemini-4-neon", name: "Gemini" };
    const owner = createModelRuntimeChoiceOwnerFixture(cfg, undefined, {
      modelCatalog: { entries: [model], routeVariants: [model] },
    });
    const plan = (access: string) =>
      createOAuthRefreshCredential({
        provider: "google",
        subscriptionType: "google-ai-ultra",
        access,
        expires: Date.now() + 3_600_000,
      });
    const store = {
      version: 1 as const,
      profiles: {
        "google:first": plan("first"),
        "google:second": plan("second"),
        "google:third": plan("third"),
        "google:expired": { ...plan("expired"), expires: 1, refreshExpiresAt: 1 },
        "google:key": { type: "api_key" as const, provider: "google", key: "test-key" },
        "anthropic:last": createOAuthRefreshCredential({ provider: "anthropic" }),
      },
    };
    if (preparedCatalogAvailable) {
      bindPreparedModelRuntimeAuth(owner, { store });
    } else {
      await state.writeAuthProfiles(store);
    }
    vi.spyOn(preparedCatalog, "getPreparedModelCatalogOwnerSnapshot").mockReturnValue(
      preparedCatalogAvailable ? owner : undefined,
    );
    return (profileId: string, source: "auto" | "user" = "user", patch: Partial<Entry> = {}) => {
      const request = params({
        cfg,
        provider: model.provider,
        model: model.id,
        sessionEntry: entry({
          modelProvider: model.provider,
          model: model.id,
          authProfileOverride: profileId,
          authProfileOverrideSource: source,
          ...patch,
        }),
      });
      delete request.modelAuthOverride;
      delete request.activeModelAuthOverride;
      return buildStatusText(request);
    };
  }

  it.each([true, false])(
    "follows Google plan switches with prepared catalog %s",
    async (available) => {
      const status = await googleStatus(available);
      const used = new Map([
        ["google:second", 27],
        ["google:third", 61],
      ]);
      mocks.usage.mockImplementation(async ({ requiredAuthProfileId }) => ({
        updatedAt: Date.now(),
        providers: [
          {
            provider: "google",
            displayName: "Google",
            windows: [
              { label: "Monthly allowance", usedPercent: used.get(requiredAuthProfileId) ?? 100 },
            ],
          },
        ],
      }));
      await expectText(status("google:second", "auto"), [
        "oauth (google:second)",
        "Monthly allowance 73% left",
      ]);
      await expectText(status("google:third"), [
        "oauth (google:third)",
        "Monthly allowance 39% left",
      ]);
    },
  );

  it("never borrows a Google plan allowance for a saved API key", async () => {
    const status = await googleStatus();
    mocks.usage.mockResolvedValue(usageSummary());
    await expectText(status("google:key"), ["api-key (google:key)"], ["📊 Usage:"]);
    expect(mocks.usage).not.toHaveBeenCalled();
  });

  it("labels proxy balances separately from the selected account's usage", async () => {
    const profileId = "openrouter:work";
    await state.writeAuthProfiles({
      version: 1,
      profiles: { [profileId]: { type: "api_key", provider: "openrouter", key: "fixture" } },
    });
    const request = params({
      provider: "openrouter",
      model: "openai/gpt-4o",
      sessionEntry: entry({ authProfileOverride: profileId, authProfileOverrideSource: "user" }),
    });
    delete request.modelAuthOverride;
    delete request.activeModelAuthOverride;
    mocks.usage.mockResolvedValue({
      updatedAt: Date.now(),
      providers: [
        {
          provider: "openrouter",
          displayName: "OpenRouter",
          usageSource: "provider",
          windows: [{ label: "Credits", usedPercent: 25 }],
        },
      ],
    });
    await expectText(
      buildStatusText(request),
      ["api-key (openrouter:work)", "📊 Provider usage: Credits 75% left"],
      ["📊 Usage:"],
    );
    expect(mocks.usage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ requiredAuthProfileId: profileId, allowProviderScopedUsage: true }),
    );
  });

  it("does not look up a sibling key when the selected API key is missing", async () => {
    await state.writeAuthProfiles({
      version: 1,
      profiles: { "zai:other": { type: "api_key", provider: "zai", key: "test-key" } },
    });
    mocks.usage.mockResolvedValue(usageSummary());
    const request = params({
      provider: "zai",
      model: "glm-5.3",
      sessionEntry: entry({
        authProfileOverride: "zai:missing",
        authProfileOverrideSource: "user",
      }),
    });
    delete request.modelAuthOverride;
    delete request.activeModelAuthOverride;
    await expectText(buildStatusText(request), [], ["zai:other", "📊 Usage:"]);
    expect(mocks.usage).not.toHaveBeenCalled();
    await expectText(buildStatusText({ ...request, sessionEntry: entry() }), [
      "api-key (zai:other)",
      "📊 Usage:",
    ]);
    expect(mocks.usage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ providers: ["zai"], requiredAuthProfileId: "zai:other" }),
    );
  });

  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ] as const)(
    "keeps quota on Auth after a fallback reply with prepared catalog %s and explicit model %s",
    async (available, explicitModel) => {
      const status = await googleStatus(available);
      mocks.usage.mockResolvedValue(usageSummary());
      await expectText(
        status("google:third", "user", {
          ...(explicitModel ? { providerOverride: "google", modelOverride: "gemini-4-neon" } : {}),
          modelProvider: "anthropic",
          model: "claude-opus-4-6",
          ...notice({
            selectedModel: "google/gemini-4-neon",
            activeModel: "anthropic/claude-opus-4-6",
          }),
        }),
        ["Auth: oauth (google:third)", "Last reply: anthropic/claude-opus-4-6"],
      );
      expect(mocks.usage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ providers: ["google"], requiredAuthProfileId: "google:third" }),
      );
    },
  );

  it.each([true, false])(
    "does not borrow another allowance for an expired pin with prepared catalog %s",
    async (available) => {
      const status = await googleStatus(available);
      mocks.usage.mockResolvedValue(usageSummary());
      await expectText(
        status("google:expired"),
        ["Auth: google sign-in expired"],
        ["google:first", "📊 Usage:"],
      );
      expect(mocks.usage).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "distinguishes a missing pin from an expired automatic choice with prepared catalog %s",
    async (available) => {
      const status = await googleStatus(available);
      mocks.usage.mockResolvedValue(usageSummary());
      await expectText(status("google:missing"), [], ["google:first", "📊 Usage:"]);
      expect(mocks.usage).not.toHaveBeenCalled();
      await expectText(status("google:expired", "auto"), ["oauth (google:first)"]);
      expect(mocks.usage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ providers: ["google"], requiredAuthProfileId: "google:first" }),
      );
    },
  );

  it("reports missing quota for a selected plan instead of trying another account", async () => {
    const status = await googleStatus();
    mocks.usage.mockResolvedValue(usageSummary(false));
    await expectText(status("google:third"), [
      "oauth (google:third)",
      "quota unavailable for the selected account",
    ]);
    expect(mocks.usage).toHaveBeenCalledTimes(1);
  });

  it.each(["codex", "openclaw"] as const)("respects the %s usage binding", async (harness) => {
    mocks.usage.mockImplementation(async ({ providers, auth }) =>
      usageSummary(
        providers[0] === "openai" &&
          auth?.[0]?.provider === "openai" &&
          auth[0].hookProvider === "codex",
      ),
    );
    const text = await render({
      ...oauth,
      sessionEntry: entry({ agentRuntimeOverride: "openclaw", agentHarnessId: harness }),
    });
    if (harness === "codex") {
      expect(text).toContain("📊 Usage: 5h 75% left");
    } else {
      expect(text).not.toContain("📊 Usage:");
      expect(mocks.usage.mock.calls[0]?.[0].auth).toBeUndefined();
    }
  });

  it.each([
    ["fresh", 0, "💵 $1.23 · 456k tok (today)"],
    [
      "fresh",
      12,
      "💵 missing cost: 12 (openai/gpt-5.6-sol 10, openai-codex/gpt-5.5 2) · 456k tok (today)",
    ],
    ["stale", 0, undefined],
    ["failed", 0, undefined],
  ] as const)(
    "renders %s cost with %i missing prices",
    async (status, missingCostEntries, expected) => {
      mocks.usage.mockResolvedValue(usageSummary());
      if (status === "failed") {
        mocks.cost.mockRejectedValue(new Error("cache unavailable"));
      } else {
        mocks.cost.mockResolvedValue({
          cacheStatus: { status },
          summaries: [
            {
              totalTokens: 456_000,
              totalCost: 1.23,
              missingCostEntries,
              ...(missingCostEntries
                ? { missingCostByModel: { "openai/gpt-5.6-sol": 10, "openai-codex/gpt-5.5": 2 } }
                : {}),
            },
          ],
        });
      }
      const text = await render({
        ...oauth,
        sessionEntry: entry({ sessionId: "cost-session" }),
      });
      await expectText(
        text,
        ["📊 Usage: 5h 75% left", ...(expected ? [expected] : [])],
        expected ? [] : ["💵"],
      );
    },
  );

  it("reads session cost while the provider usage probe is still pending", async () => {
    let releaseUsage: (() => void) | undefined;
    mocks.usage.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseUsage = () => resolve(usageSummary());
        }),
    );
    mocks.cost.mockResolvedValue({
      cacheStatus: { status: "fresh" },
      summaries: [{ totalTokens: 456_000, totalCost: 1.23, missingCostEntries: 0 }],
    });
    const pending = render({ ...oauth, sessionEntry: entry({ sessionId: "cost-session" }) });
    await vi.waitFor(() => {
      expect(mocks.usage).toHaveBeenCalledTimes(1);
      expect(mocks.cost).toHaveBeenCalledTimes(1);
    });
    expect(mocks.cost.mock.calls[0]?.[0]).toMatchObject({
      requestRefresh: false,
      maxPublicationWaitMs: 1_000,
    });
    releaseUsage?.();
    const text = await pending;
    expect(text).toContain("📊 Usage: 5h 75% left\n💵 $1.23 · 456k tok (today)");
  });

  it.each([
    { reasoning: true, expected: "think high" },
    { reasoning: false, expected: "think off (requested high; clamped)" },
  ])("renders Ollama thinking (reasoning=$reasoning)", async ({ reasoning, expected }) => {
    await expectText(
      render({
        provider: "ollama",
        model: "glm-5.2:cloud",
        thinkingCatalog: [{ provider: "ollama", id: "glm-5.2:cloud", reasoning }],
        resolvedThinkLevel: "high",
      }),
      [expected],
    );
  });

  it("uses the prepared fast-mode override ahead of model config", async () => {
    await expectText(
      prepared({
        provider: "openai",
        model: "base-model",
        resolvedFastMode: false,
        sessionEntry: entry({ providerOverride: "anthropic", modelOverride: "selected-model" }),
        cfg: {
          agents: {
            defaults: {
              models: {
                "openai/base-model": { params: { fastMode: false } },
                "anthropic/selected-model": { params: { fastMode: true } },
              },
            },
          },
        },
      }),
      ["fast off"],
    );
  });

  it.each([false, true])("keeps mixed cache coverage after reopen (clear=%s)", async (clear) => {
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      sessionId: "mixed",
      sessionKey: "agent:main:mixed",
      storePath: state.statePath("status.sqlite"),
    };
    const usage = {
      input: 50,
      output: 4,
      cacheRead: 90,
      cacheWrite: 60,
      cacheTelemetry: { state: "unavailable" as const },
      cacheUnmeasuredInput: 100,
    };
    const committed = {
      ...entry({ sessionId: target.sessionId }),
      ...modelEntry(selected),
      ...tokenUsage,
      ...projectSessionUsageSnapshot(usage, undefined),
    };
    await replaceSessionEntry(target, committed);
    await appendTranscriptMessage(target, { message: { role: "assistant", content: "ok", usage } });
    await waitForSessionTranscriptProjection(target);
    if (clear) {
      await replaceSessionEntry(target, { ...committed, ...SESSION_RUN_USAGE_CLEAR_PATCH });
    }
    await closeOpenClawAgentDatabasesAsync(state.root);
    const sessionEntry = loadSessionEntryReadOnly(target);
    expect(sessionEntry).toBeDefined();
    const read = vi.spyOn(transcriptUsage, "readRecentSessionUsageFromTranscriptAsync");
    const { text } = await prepared({ ...target, sessionEntry, includeTranscriptUsage: true });
    expect(read).toHaveBeenCalledTimes(clear ? 1 : 0);
    expect(text).toContain("Tokens: 50 in / 4 out");
    expect(text).toContain("Cache: 90% hit");
  });

  it("uses the latest transcript until complete committed usage is available", async () => {
    const target = {
      agentId: "main",
      sessionId: "status-worker-usage",
      sessionKey: "agent:main:status-worker-usage",
      storePath: state.statePath("status.sqlite"),
    };
    const sessionEntry = entry({ sessionId: target.sessionId });
    const readUsage = vi.spyOn(transcriptUsage, "readRecentSessionUsageFromTranscriptAsync");
    await replaceSessionEntry(target, sessionEntry);
    const appendUsage = async (content: string, input: number, output: number) => {
      await appendTranscriptMessage(target, {
        message: {
          role: "assistant",
          content,
          usage: { input, output, totalTokens: input + output },
        },
      });
      await waitForSessionTranscriptProjection(target);
    };
    await appendUsage("x".repeat(300_000), 10, 2);
    openOpenClawAgentDatabase({ agentId: target.agentId, path: target.storePath });
    const reads: string[] = [];
    observeHostDataSql((sql, database) => {
      if (
        !database &&
        /\b(?:transcript_events|session_transcript_active_events|transcript_event_identities)\b/iu.test(
          sql,
        )
      ) {
        reads.push(sql);
      }
    });
    const renderUsage = (value = sessionEntry) =>
      prepared({
        sessionEntry: value,
        sessionKey: target.sessionKey,
        storePath: target.storePath,
        includeTranscriptUsage: true,
      });
    setRuntimeConfigSnapshot({});
    expect((await renderUsage()).text).toContain("Tokens: 10 in / 2 out");
    expect(reads).toEqual([]);
    await appendUsage("New usage", 30, 4);
    reads.length = 0;
    expect((await renderUsage()).text).toContain("Tokens: 30 in / 4 out");
    expect(reads).toEqual([]);
    const committed = {
      ...sessionEntry,
      ...modelEntry(selected),
      ...tokenUsage,
      inputTokens: 60,
      outputTokens: 6,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 60,
    } satisfies Entry;
    await replaceSessionEntry(target, committed);
    readUsage.mockClear();
    expect((await renderUsage(committed)).text).toContain("Tokens: 60 in / 6 out");
    expect(readUsage).not.toHaveBeenCalled();
  });

  it("does not restore a compacted cache sample from visible transcript history", async () => {
    const target = {
      agentId: "main",
      sessionId: "status-usage-after-compaction",
      sessionKey: "agent:main:status-usage-after-compaction",
      storePath: state.statePath("status.sqlite"),
    };
    const sessionEntry = entry({ sessionId: target.sessionId, ...modelEntry(selected) });
    await replaceSessionEntry(target, sessionEntry);
    const read = async () => {
      await waitForSessionTranscriptProjection(target);
      return (
        await prepared({
          sessionEntry,
          sessionKey: target.sessionKey,
          storePath: target.storePath,
          includeTranscriptUsage: true,
        })
      ).text;
    };
    const append = async (usage: { input: number; output: number; cacheRead?: number }) =>
      await appendTranscriptMessage(target, {
        message: { role: "assistant", content: "reply", usage },
      });
    setRuntimeConfigSnapshot({});
    const old = await append({ input: 10, output: 2, cacheRead: 90 });
    expect(await read()).toContain("90% hit");
    expect(
      await appendTranscriptEvent(target, {
        type: "compaction",
        id: "compact-usage",
        parentId: old.messageId,
        firstKeptEntryId: old.messageId,
        timestamp: "2026-10-11T00:00:00.000Z",
        summary: "Earlier context",
        tokensBefore: 102,
      }),
    ).toBe(true);
    expect(await read()).not.toContain("% hit");
    await append({ input: 40, output: 6, cacheRead: 10 });
    expect(await read()).toContain("20% hit");
  });

  it.each([
    ["current discovered limits", 262_144, "45k/262k", undefined, undefined],
    ["unknown limits", undefined, "45k/?", undefined, undefined],
    ["another runtime's limits", 262_144, "45k/?", "other-runtime", undefined],
    ["API limits for a native runtime", 262_144, "45k/?", undefined, "fixture-native"],
  ] as const)(
    "renders %s without stale estimates",
    async (_name, window, expected, nativeRuntime, harness) => {
      const provider = "ollama",
        model = "qwen3:8b";
      await expectText(
        prepared({
          provider,
          model,
          resolvedHarness: harness ?? "openclaw",
          contextTokens: 200_000,
          thinkingCatalog: [{ ...modelLimits(provider, model, window), nativeRuntime }],
        }),
        [`Context: ${expected}`],
      );
    },
  );

  const assistant = (patch: Record<string, unknown> = {}, runId = "settled-run") =>
    attachSessionTranscriptRunId(
      {
        role: "assistant",
        ...active,
        stopReason: "stop",
        content: [{ type: "text", text: "Synthetic response" }],
        ...patch,
      },
      runId,
    );
  type Terminal = {
    entry?: Partial<Entry>;
    live?: boolean;
    message?: Record<string, unknown>;
    laterMessage?: Record<string, unknown>;
    status?: Partial<Params>;
  };
  async function terminal(patch: Terminal = {}) {
    setRuntimeConfigSnapshot({});
    const scope = {
      agentId: "main",
      sessionId: "terminal-fallback",
      sessionKey: "agent:main:main",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    replaceSessionEntrySync(
      scope,
      entry({
        sessionId: scope.sessionId,
        status: "done",
        lastRunId: "settled-run",
        ...modelEntry(selected),
        agentHarnessId: "openclaw",
        contextTokens: 1_000_000,
        contextTokensSource: "runtime",
        ...tokenUsage,
        ...notice({ reason: "provider unavailable" }),
        ...patch.entry,
      }),
    );
    for (const message of [
      assistant(patch.message),
      ...(patch.laterMessage ? [patch.laterMessage] : []),
    ]) {
      expect(appendTranscriptMessageSync(scope, { message }).ok).toBe(true);
    }
    const original = loadSessionEntryReadOnly(scope),
      runId = "current-live-run";
    if (patch.live) {
      registerAgentRunContext(runId, { ...scope, projectSessionActive: true });
    }
    try {
      const parts = await prepared({
        sessionEntry: original,
        sessionKey: scope.sessionKey,
        storePath: scope.storePath,
        ...patch.status,
      });
      expect(loadSessionEntryReadOnly(scope)).toEqual(original);
      return parts;
    } finally {
      if (patch.live) {
        clearAgentRunContext(runId);
      }
    }
  }

  it.each<[string, string, Partial<Entry>, string]>([
    [selected.provider, selected.model, {}, "deepseek/deepseek-v4-flash"],
    ["MiXeD", "Vendor/Model:opaque", {}, "mixed/Vendor/Model:opaque"],
    [selected.provider, selected.model, { modelOverride: "MiXeD/Model:Case" }, "MiXeD/Model:Case"],
    ["", "Vendor/Model:opaque", { providerOverride: "" }, "Vendor/Model:opaque"],
  ])("retains %s/%s and its settled fallback", async (provider, model, patch, label) => {
    const parts = await terminal({
      entry: { ...patch, ...notice({ selectedModel: label }) },
      status: {
        provider,
        model,
        primaryModelLabelOverride: label,
        thinkingCatalog: [...catalog, modelLimits(provider, model, 128_000)],
      },
    });
    await expectText(parts.text, [`Model: ${label}`, `Last reply: ${fallback}`], ["45k/1.0m"]);
    expect(parts.text).toContain("Context: 45k/128k");
  });

  it.each<[string, Terminal]>([
    ["running session", { live: true }],
    ["missing run", { entry: { lastRunId: undefined } }],
    ["failed assistant", { message: { stopReason: "error" } }],
    ["hidden assistant", { message: { content: [] } }],
    ["undisplayed assistant", { message: { display: false } }],
    ["oversized tail", { message: { content: [{ type: "text", text: "x".repeat(300_000) }] } }],
    ["later user", { laterMessage: { role: "user", content: "New turn" } }],
    ["later run", { laterMessage: assistant({}, "other-run") }],
    ["unmatched active notice", { entry: notice({ activeModel: "fallback/other-model" }) }],
    ["stale selected notice", { entry: notice({ selectedModel: "deepseek/older-model" }) }],
  ])("does not project terminal fallback for %s", async (_name, patch) => {
    await expectText(terminal(patch), ["Context: 45k/1.0m"], [`Last reply: ${fallback}`]);
  });

  it.each([false, true])("caps the terminal window (choice=%s)", async (choice) => {
    const activeLimits = {
      ...catalog[1]!,
      contextTokens: 96_000,
      contextWindows: choice ? [{ id: "50k", label: "50K", contextWindow: 50_000 }] : [],
      contextWindowDefault: choice ? "50k" : undefined,
    };
    await expectText(
      terminal({
        entry: { providerOverride: selected.provider, modelOverride: selected.model },
        status: { ...active, thinkingCatalog: [catalog[0]!, activeLimits] },
      }),
      [`Last reply: ${fallback}`, `Context: 45k/${choice ? "50k" : "96k"}`],
    );
  });

  it.each([fallback, "usage/previous-model"])(
    "keeps %s through independent usage hydration",
    async (activeModel) => {
      vi.spyOn(transcriptUsage, "readRecentSessionUsageFromTranscriptAsync").mockResolvedValue({
        ...modelEntry({ provider: "usage", model: "previous-model" }),
        inputTokens: 10,
        outputTokens: 2,
      });
      await expectText(
        terminal({
          entry: {
            modelProvider: undefined,
            model: undefined,
            ...notice({ activeModel, reason: "provider unavailable" }),
          },
          status: { includeTranscriptUsage: true },
        }),
        [`Last reply: ${activeModel}`],
      );
    },
  );

  it.each([true, false])("matches terminal budget ownership (%s)", async (matching) => {
    const contextBudgetStatus = contextBudgetStatusFixture({
      ...(matching ? active : selected),
      estimatedPromptTokens: 64_000,
      contextTokenBudget: 128_000,
      sessionId: "terminal-fallback",
    });
    const parts = await terminal({ entry: { totalTokens: undefined, contextBudgetStatus } });
    await expectText(parts.text, [`Last reply: ${fallback}`, "128k"]);
    expect(parts.text.includes("64k")).toBe(matching);
  });

  it.each([
    { error: new SessionTranscriptProjectionUnavailableError("projection"), unavailable: true },
    { error: new SessionTranscriptStorageUnavailableError(), unavailable: true },
    { error: new Error("unexpected reader failure"), unavailable: false },
  ])("catches only unavailable terminal data ($error.name)", async ({ error, unavailable }) => {
    vi.spyOn(transcriptTail, "readSessionTranscriptBoundedMessageTailPageAsync").mockRejectedValue(
      error,
    );
    const result = prepared({
      sessionEntry: entry({
        sessionId: "projection",
        updatedAt: 1,
        status: "done",
        lastRunId: "settled-run",
        fallbackNotice,
      }),
    });
    if (unavailable) {
      expect((await result).text).not.toContain("Last reply:");
    } else {
      await expect(result).rejects.toBe(error);
    }
  });

  it.each([
    ["a keyless request to the selected relay model", "gpt-5.4", {}, true],
    ["a request that carried a key", "gpt-5.4", { prompt_cache_key: "session" }, false],
    ["a keyless request to another model", "gpt-5.4-mini", {}, false],
  ] as const)("names the cache key only after %s", async (_, modelId, fields, shown) => {
    const sessionId = `status-cache-key-${modelId}-${shown}`;
    const sessionKey = `agent:main:${sessionId}`;
    beginPromptCacheObservation({
      sessionId,
      sessionKey,
      provider: "openai",
      modelId,
      modelApi: "openai-completions",
      streamStrategy: "openai-completions",
      systemPrompt: "",
      tools: [],
      messages: [],
    });
    const { encoded: _encoded, ...fingerprint } = prepareProviderPrompt({
      payload: { model: modelId, messages: [], ...fields },
      encode: true,
    });
    completePromptCacheObservation({
      sessionId,
      sessionKey,
      providerPrompt: { scopeDigest: "scope", ...fingerprint },
    });
    const text = await buildStatusText(
      params({
        sessionKey,
        sessionEntry: entry({ sessionId }),
        provider: "openai",
        model: "gpt-5.4",
      }),
    );
    expect(text.includes("cache key: not sent")).toBe(shown);
  });
});

it("falls back on import failure and retries in the same module instance", async () => {
  const input = params({ sessionEntry: entry({ sessionId: "retry" }) });
  delete input.pluginHealthLineOverride;
  vi.doMock("./status-plugin-health.runtime.js", async () => {
    throw new Error("Module load failure");
  });
  vi.resetModules();
  try {
    const { buildStatusText: build } = await import("./status-text.js");
    expect(await build(input)).toContain("Plugins: health unavailable");
    vi.doMock("./status-plugin-health.runtime.js", () => ({
      collectRuntimePluginHealthSnapshot: () => ({
        plugins: [],
        diagnostics: [],
        contextEngineQuarantines: [],
        runtimeToolQuarantines: [],
        channelPluginFailures: [],
      }),
    }));
    expect(await build(input)).not.toContain("Plugins: health unavailable");
  } finally {
    vi.doUnmock("./status-plugin-health.runtime.js");
    vi.resetModules();
    vi.restoreAllMocks();
  }
});
