import { expectDefined } from "@openclaw/normalization-core/expect";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import type { ModelsListResult } from "../../../packages/gateway-protocol/src/index.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import * as sessionRuntime from "../../agents/harness/session-runtime-ownership.js";
import { modelDefinition } from "../../agents/model-auth.fixtures.test-support.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { contextBudgetStatusFixture } from "../../config/sessions/context-budget.test-support.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareGatewayRecipientProfile } from "../expected-profile.js";
import { prepareOperatorModelPresentation } from "../operator-model-presentation.js";
import { invalidateOperatorRolePolicy } from "../operator-role-policy.js";
import { READ_SCOPE, SESSION_WRITE_SCOPE } from "../operator-scopes.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "../server-methods.js";
import {
  createModelsListTestContext,
  modelAuthStore,
} from "./models-list-result.openai-routes.test-support.js";
import { prepareChatComposerMetadata } from "./models-list-session.js";
import {
  identifiedClient,
  initializeSessionReadContext,
} from "./sessions-read-cache.test-support.js";
import type { RespondFn } from "./types.js";

const catalog: ModelCatalogEntry[] = ["primary", "fallback", "restricted-model", "custom"].map(
  (id) => ({ id, name: id, provider: "example", api: "openai-completions" }),
);

function createFixture(
  catalogDiagnostics?: Parameters<typeof createModelsListTestContext>[0]["catalogDiagnostics"],
) {
  const person = ensureProfileForEmail("model-reader@example.test");
  const cfg: OpenClawConfig = {
    agents: {
      defaults: {
        model: {
          primary: "example/primary",
          fallbacks: ["example/restricted-model", "example/fallback"],
        },
        models: { "example/custom": { alias: "custom-choice" } },
        modelPolicy: { allow: ["example/*"] },
      },
      entries: { main: {} },
    },
    models: {
      mode: "replace",
      providers: {
        example: {
          baseUrl: "https://example.invalid",
          models: catalog.map(({ id, name }) =>
            modelDefinition(id, { name, reasoning: false, maxTokens: 4096 }),
          ),
        },
      },
    },
    gateway: {
      roles: {
        default: "visitor",
        definitions: {
          visitor: {
            agents: ["main"],
            scopes: [SESSION_WRITE_SCOPE],
            sessions: { others: "view" },
            modelPolicy: { sourceAgent: "main", deny: ["example/restricted-*"] },
          },
          staff: {
            agents: "*",
            scopes: ["operator.admin", "operator.read", "operator.write"],
            sessions: { others: "write" },
          },
        },
      },
    },
  };
  const role = expectDefined(cfg.gateway?.roles?.definitions.visitor, "visitor role");
  const client = identifiedClient(person.id);
  client.connect.scopes = [SESSION_WRITE_SCOPE];
  const metadataSnapshot = createPluginMetadataSnapshotFixture({
    plugins: [{ id: "example", providers: ["example"], syntheticAuthRefs: ["example"] }],
  });
  const catalogContext = createModelsListTestContext({
    cfg,
    catalog,
    catalogComplete: true,
    preparedAuthStore: modelAuthStore({}),
    metadataSnapshot,
    catalogDiagnostics,
  });
  const readChatMetadata = vi.fn(async () => ({ models: catalog, swarmEnabled: false }));
  const context = createDirectChatContext({ ...catalogContext, readChatMetadata });
  const request = async (
    method:
      | "models.list"
      | "chat.metadata"
      | "chat.startup"
      | "chat.history"
      | "chat.message.get"
      | "agents.list"
      | "sessions.list"
      | "sessions.describe"
      | "sessions.get"
      | "sessions.patch",
    params: Record<string, unknown>,
  ) => {
    const respond = vi.fn<RespondFn>();
    await handleGatewayRequest({
      req: { type: "req", id: "model-policy", method, params },
      client,
      context,
      respond,
      isWebchatConnect: () => false,
    });
    return respond;
  };
  return { cfg, role, person, client, context, readChatMetadata, request };
}

function response(respond: ReturnType<typeof vi.fn<RespondFn>>) {
  expect(respond.mock.calls).toHaveLength(1);
  expect(respond.mock.calls[0]?.[0]).toBe(true);
  expect(respond.mock.calls[0]?.[2]).toBeUndefined();
  return expectDefined(asOptionalRecord(respond.mock.calls[0]?.[1]), "response payload");
}

function onlyRecord(value: unknown) {
  const rows = expectDefined(Array.isArray(value) ? value : undefined, "record list");
  expect(rows).toHaveLength(1);
  return expectDefined(asOptionalRecord(rows[0]), "record");
}

describe("operator model discovery at registered reads", () => {
  it.each([true, undefined] as const)(
    "avoids a false default (unsupported: %s)",
    async (unsupportedChat) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        const f = createFixture();
        const primary = { provider: "example", id: "primary", name: "Default" };
        f.context.readPreparedModelsList = async () => ({ models: [primary] });
        const model = unsupportedChat ? "primary" : "fallback";
        const turnModel = { provider: "example", model, unsupportedChat };
        const scope = { agentId: "main", sessionKey: "agent:main:selection", turnModel };
        const read = await prepareChatComposerMetadata(f, scope, () => {});
        expect(read(f.cfg)).toMatchObject({ currentModel: null, recording: { supported: false } });
      });
    },
  );

  it.each(["user", "auto", "alternate", "native", "role"] as const)(
    "keeps the selected model's recording decision (%s)",
    async (source) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const f = createFixture();
        f.client.connect.caps = ["model-selection-policy"];
        const allow = ["example/primary", "custom-choice", "extra/new"];
        f.role.modelPolicy = { sourceAgent: "main", allow };
        const defaults = expectDefined(f.cfg.agents?.defaults, "agent defaults");
        defaults.modelPolicy = { allow: ["example/*", "extra/*"] };
        if (source === "role") {
          const model = { primary: "example/custom", fallbacks: ["example/primary"] };
          expectDefined(f.cfg.agents?.entries, "agents").voice = { model };
          f.role.modelPolicy = { sourceAgent: "voice" };
          defaults.model = { primary: "example/primary", fallbacks: ["example/custom"] };
        }
        if (source === "auto") {
          const fallbacks = ["example/primary", "example/custom"];
          defaults.model = { primary: "example/restricted-model", fallbacks };
        }
        await state.writeConfig(f.cfg);
        setRuntimeConfigSnapshot(f.cfg);
        const scope = { agentId: "main", sessionKey: "agent:main:recording" };
        const native = source === "native";
        using ownership = vi.spyOn(sessionRuntime, "readSessionRuntimeOwnershipAsync");
        if (native) {
          const modelRef = { provider: "example", model: "custom" };
          ownership.mockResolvedValue({ model: "native", auth: "host", modelRef });
        }
        await upsertSessionEntryCore(scope, {
          sessionId: "recording",
          updatedAt: 1,
          createdActor: { type: "human", source: "profile", id: f.person.id },
          providerOverride: "example",
          modelOverride: native ? "primary" : source === "role" ? "restricted-model" : "custom",
          modelSelectionLocked: native,
          modelOverrideSource: source === "auto" ? "auto" : "user",
          agentRuntimeOverride: source === "alternate" ? "openclaw" : undefined,
          modelOverrideFallbackOriginProvider: source === "auto" ? "example" : undefined,
          modelOverrideFallbackOriginModel: source === "auto" ? "restricted-model" : undefined,
        });
        type Choice = ModelsListResult["models"][number];
        const voice: Choice = { provider: "example", id: "custom", name: "Voice" };
        if (source === "alternate") {
          voice.available = false;
          voice.agentRuntime = { id: "other", source: "model" };
          const agentRuntime = { id: "openclaw", source: "model" } as const;
          voice.runtimeChoices = [{ agentRuntime, available: true, input: ["text", "audio"] }];
        } else {
          voice.input = ["text", "audio"];
        }
        f.context.readPreparedModelsList = async ({ readScope }) => {
          if (native) {
            expect(readScope?.turnModel).toEqual({ provider: "example", model: "custom" });
          }
          if (source === "auto") {
            const probe = { model: "restricted-model", probeFallback: { model: "custom" } };
            expect(readScope?.turnModel).toMatchObject(probe);
          }
          return {
            models: [{ provider: "example", id: "primary", name: "Default" }, voice],
            accountSelection: { kind: "automatic", label: "Automatic" },
            pendingProviders: ["extra"],
          };
        };
        const full = response(await f.request("models.list", { ...scope, view: "configured" }));
        expect(full.models).toContainEqual(expect.objectContaining({ id: "custom" }));
        const composer = response(await f.request("chat.metadata", { ...scope, mode: "composer" }));
        expect(composer.modelSelectionPolicy).toMatchObject({ defaultModel: "example/primary" });
        const expected = { provider: "example", id: "custom", input: ["text", "audio"] };
        expect(composer.currentModel).toMatchObject(expected);
        expect(composer.recording).toEqual({ supported: true, revision: expect.any(String) });
        expect(composer).toMatchObject({ hasChoices: !native, pending: source !== "role" });
        expect(composer.recording).toEqual(full.recording);
        expect(composer.sessionModelRevision).toEqual(full.sessionModelRevision);
        expect(composer).not.toHaveProperty("accountSelection");
        expect(composer).not.toHaveProperty("models");
        expect(f.readChatMetadata).not.toHaveBeenCalled();
      });
    },
  );

  it.each([
    { policy: { allow: [] }, defaultModel: null, acceptsReset: false },
    {
      policy: { deny: ["example/restricted-*"] },
      defaultModel: "example/fallback",
      acceptsReset: true,
    },
  ])("keeps registered Default resets aligned with $defaultModel", async (expected) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const f = createFixture();
      expectDefined(f.cfg.agents?.defaults, "agent defaults").model = {
        primary: "example/restricted-model",
        fallbacks: ["example/fallback"],
      };
      f.role.modelPolicy = expected.policy;
      await state.writeConfig(f.cfg);
      setRuntimeConfigSnapshot(f.cfg);
      const scope = { agentId: "main", sessionKey: "agent:main:model-default" };
      await upsertSessionEntryCore(scope, {
        sessionId: "model-default",
        updatedAt: 1,
        createdActor: { type: "human", source: "profile", id: f.person.id },
        providerOverride: "example",
        modelOverride: "restricted-model",
        modelOverrideSource: "user",
      });
      const saved = expectDefined(loadSessionEntry(scope), "saved session");
      f.context.readPreparedGatewayModelCatalog = async () => ({ entries: catalog });
      await initializeSessionReadContext(f.context);

      const models = await f.request("models.list", { agentId: "main" });
      expect(models.mock.calls).toHaveLength(1);
      expect(models.mock.calls[0]?.[0]).toBe(true);
      expect(models.mock.calls[0]?.[1]).toMatchObject({
        modelSelectionPolicy: { restricted: true, defaultModel: expected.defaultModel },
      });
      const composer = response(await f.request("chat.metadata", { ...scope, mode: "composer" }));
      expect(composer).toMatchObject({
        currentModel: expected.defaultModel ? { id: "fallback", provider: "example" } : null,
        modelSelectionPolicy: { restricted: true, defaultModel: expected.defaultModel },
        hasChoices: expected.acceptsReset,
      });
      expect(JSON.stringify(composer)).not.toContain("restricted-model");
      const reset = await f.request("sessions.patch", { key: scope.sessionKey, model: null });
      expect(reset.mock.calls).toHaveLength(1);
      expect(reset.mock.calls[0]?.[0]).toBe(expected.acceptsReset);
      const after = expectDefined(loadSessionEntry(scope), "reset session");
      if (expected.acceptsReset) {
        expect(after.modelOverride).toBeUndefined();
      } else {
        expect(reset.mock.calls[0]?.[2]).toMatchObject({ code: "FORBIDDEN" });
        expect(after).toEqual(saved);
      }
    });
  });

  it("filters every catalog view and metadata, while preserving Staff and permitted custom choices", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const diagnostics = {
        pendingProviders: ["example", "hidden-family"],
        providerOutcomes: [
          { provider: "example", status: "ready" as const },
          { provider: "example", profileId: "example:private", status: "auth-rejected" as const },
          {
            provider: "hidden-family",
            profileId: "hidden-family:private",
            status: "unavailable" as const,
          },
        ],
        refreshFailed: true,
      };
      const f = createFixture(diagnostics);
      expectDefined(f.cfg.models?.providers, "configured providers")["hidden-family"] = {
        baseUrl: "https://hidden.example.invalid",
        models: [],
        name: "Private model-less provider",
        icon: { source: "builtin", name: "server" },
      };
      await state.writeConfig(f.cfg);
      setRuntimeConfigSnapshot(f.cfg);
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      prepareGatewayRecipientProfile(f.client);
      const read = async (method: "models.list" | "chat.metadata", view?: string) => {
        const respond = await f.request(method, { agentId: "main", ...(view ? { view } : {}) });
        expect(respond.mock.calls).toHaveLength(1);
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        return respond.mock.calls[0]?.[1] as ModelsListResult;
      };
      for (const view of ["default", "configured", "all", "provider-config"]) {
        const result = await read("models.list", view);
        expect(result.models.map(({ id }) => id).toSorted()).toEqual(["fallback", "primary"]);
        expect(result.modelSelectionPolicy).toEqual({
          restricted: true,
          defaultModel: "example/primary",
        });
        expect(result.pendingProviders).toEqual(["example"]);
        expect(result.providerOutcomes).toEqual([{ provider: "example", status: "ready" }]);
        expect(result.refreshFailed).toBe(false);
        expect(result.providerPresentations?.["hidden-family"]).toBeUndefined();
      }
      expect((await read("chat.metadata")).models.map(({ id }) => id).toSorted()).toEqual([
        "fallback",
        "primary",
      ]);

      const tentative = structuredClone(f.cfg);
      delete expectDefined(tentative.gateway?.roles?.definitions.visitor, "tentative role")
        .modelPolicy;
      f.context.getRuntimeConfig = () => tentative;
      f.context.getCommittedRuntimeConfig = () => f.cfg;
      for (const view of ["default", "configured", "all", "provider-config"]) {
        expect((await read("models.list", view)).models.map(({ id }) => id).toSorted()).toEqual([
          "fallback",
          "primary",
        ]);
      }
      expect((await read("chat.metadata")).models.map(({ id }) => id).toSorted()).toEqual([
        "fallback",
        "primary",
      ]);
      f.context.getRuntimeConfig = () => f.cfg;

      f.role.modelPolicy = {
        sourceAgent: "main",
        allow: ["example/primary", "example/fallback", "custom-choice"],
        deny: ["example/restricted-*"],
      };
      const custom = await read("models.list", "configured");
      expect(custom.models.map(({ id }) => id).toSorted()).toEqual([
        "custom",
        "fallback",
        "primary",
      ]);
      expect(custom.models.find(({ id }) => id === "custom")?.alias).toBe("custom-choice");

      const presentation = expectDefined(
        prepareOperatorModelPresentation({ cfg: f.cfg, policyConfig: f.cfg, client: f.client }),
        "restricted presentation",
      ).forAgent("main", catalog);
      const accountResult = {
        ...custom,
        ...diagnostics,
        utilityModel: { modelRef: "example/fallback@example:private", source: "config" as const },
        accountSelection: {
          kind: "personal" as const,
          label: "Selected account",
          authProfileId: "example:private",
        },
      };
      expect(presentation.catalog(accountResult)).toMatchObject({
        providerOutcomes: diagnostics.providerOutcomes.slice(0, 2),
        utilityModel: { modelRef: "example/fallback@example:private", source: "config" },
        refreshFailed: true,
      });
      expect(
        presentation.catalog({
          ...accountResult,
          accountSelection: { kind: "personal", label: "Personal account" },
        }),
      ).toMatchObject({
        providerOutcomes: [{ provider: "example", status: "ready" }],
        utilityModel: { modelRef: "example/fallback", source: "config" },
        refreshFailed: false,
      });

      f.role.modelPolicy = { sourceAgent: "main", allow: [] };
      expect(await read("models.list", "all")).toMatchObject({
        models: [],
        modelSelectionPolicy: { restricted: true, defaultModel: null },
        pendingProviders: [],
        providerOutcomes: [],
        refreshFailed: false,
      });
      setUserProfileRole(f.person.id, "staff");
      invalidateOperatorRolePolicy(f.person.id);
      f.client.connect.scopes = ["operator.admin", "operator.read", "operator.write"];
      const staff = await read("models.list", "all");
      expect(staff.models.map(({ id }) => id).toSorted()).toEqual([
        "custom",
        "fallback",
        "primary",
        "restricted-model",
      ]);
      expect(staff).not.toHaveProperty("modelSelectionPolicy");
      expect(staff).toMatchObject(diagnostics);
    });
  });

  it.each([
    { utilityModel: "example/fallback", routeVisible: true, visibleModel: "example/fallback" },
    { utilityModel: "example/restricted-model", routeVisible: false, visibleModel: undefined },
    {
      utilityModel: "example/fallback@work",
      routeVisible: false,
      visibleModel: "example/fallback",
    },
    { utilityModel: "example/restricted-model@work", routeVisible: false, visibleModel: undefined },
  ])(
    "discloses only permitted utility metadata for $utilityModel at the response publisher",
    async ({ utilityModel, routeVisible, visibleModel }) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const f = createFixture();
        expectDefined(f.cfg.agents?.defaults, "agent defaults").utilityModel = utilityModel;
        expectDefined(f.cfg.models?.providers?.example, "example provider").apiKey =
          "synthetic-key";
        await state.writeConfig(f.cfg);
        setRuntimeConfigSnapshot(f.cfg);
        const respond = await f.request("models.list", {
          agentId: "main",
          view: "configured",
          includeDefaultModels: true,
        });
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        const result = expectDefined(
          respond.mock.calls[0]?.[1] as ModelsListResult | undefined,
          "models.list result",
        );
        expect(result.utilityModel).toEqual(
          visibleModel ? { modelRef: visibleModel, source: "config" } : undefined,
        );
        expect(f.cfg.agents?.defaults?.utilityModel).toBe(utilityModel);
        const { defaultModels } = result;
        if (routeVisible) {
          expect(defaultModels?.utilityRuntime).toEqual({
            id: "openclaw",
            kind: "api",
            label: "OpenClaw Default",
          });
        } else {
          expect(defaultModels).toBeDefined();
          expect(defaultModels).not.toHaveProperty("utilityRuntime");
        }
      });
    },
  );

  it("filters held utility metadata against committed policy at the models.list publisher", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const f = createFixture();
      expectDefined(f.cfg.agents?.defaults, "agent defaults").utilityModel =
        "example/fallback@work";
      await state.writeConfig(f.cfg);
      setRuntimeConfigSnapshot(f.cfg);
      let committedConfig = f.cfg;
      f.context.getCommittedRuntimeConfig = () => committedConfig;
      const entered = createDeferred();
      const release = createDeferred();
      f.context.readPreparedModelsList = async () => {
        entered.resolve();
        await release.promise;
        return undefined;
      };
      const pending = f.request("models.list", {
        agentId: "main",
        view: "all",
        includeDefaultModels: true,
      });
      const settled = Promise.allSettled([pending]);
      try {
        await Promise.race([entered.promise, pending]);
        committedConfig = structuredClone(f.cfg);
        expectDefined(
          committedConfig.gateway?.roles?.definitions.visitor,
          "committed role",
        ).modelPolicy = { allow: ["example/primary"] };
      } finally {
        release.resolve();
        await settled;
      }
      const payload = response(await pending);
      expect(payload.models).toEqual([expect.objectContaining({ id: "primary" })]);
      expect(payload).not.toHaveProperty("utilityModel");
      expect(f.cfg.agents?.defaults?.utilityModel).toBe("example/fallback@work");
    });
  });

  it("filters held chat metadata against the newly committed model policy", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const f = createFixture();
      await state.writeConfig(f.cfg);
      setRuntimeConfigSnapshot(f.cfg);
      const entered = createDeferred();
      const release = createDeferred();
      f.readChatMetadata.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return { models: catalog, swarmEnabled: false };
      });
      const scope = { agentId: "main" };
      const pending = f.request("chat.metadata", scope);
      const settled = Promise.allSettled([pending]);
      try {
        await awaitGateBeforeSettlement(entered.promise, pending, "Metadata read settled early");
        const committedConfig = structuredClone(f.cfg);
        expectDefined(
          committedConfig.gateway?.roles?.definitions.visitor,
          "committed role",
        ).modelPolicy = { allow: ["example/primary"] };
        f.context.getRuntimeConfig = () => committedConfig;
        f.context.getCommittedRuntimeConfig = () => committedConfig;
      } finally {
        release.resolve();
        await settled;
      }
      const visibleModels = [expect.objectContaining({ id: "primary" })];
      expect(response(await pending).models).toEqual(visibleModels);
      expect(response(await f.request("chat.metadata", scope)).models).toEqual(visibleModels);
    });
  });

  it("hides forbidden historical models without rewriting stored selections or transcript content", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const f = createFixture();
      expectDefined(f.cfg.agents?.defaults, "agent defaults").model = {
        primary: "example/restricted-model",
        fallbacks: ["example/fallback"],
      };
      await state.writeConfig(f.cfg);
      setRuntimeConfigSnapshot(f.cfg);
      const tentative = structuredClone(f.cfg);
      const tentativeRole = expectDefined(
        tentative.gateway?.roles?.definitions.visitor,
        "tentative role",
      );
      delete tentativeRole.modelPolicy;
      f.context.getRuntimeConfig = () => tentative;
      f.context.getCommittedRuntimeConfig = () => f.cfg;
      const scope = { agentId: "main", sessionKey: "agent:main:historical-model" };
      const budget = contextBudgetStatusFixture({
        provider: "example",
        model: "restricted-model",
        sessionId: "historical-model",
      });
      await upsertSessionEntryCore(scope, {
        sessionId: "historical-model",
        updatedAt: 1,
        createdActor: { type: "human", source: "profile", id: f.person.id },
        providerOverride: "example",
        modelOverride: "restricted-model",
        modelOverrideSource: "user",
        modelProvider: "example",
        model: "restricted-model",
        agentHarnessId: "openclaw",
        contextTokens: 200_000,
        contextTokensSource: "runtime",
        contextBudgetStatus: budget,
      });
      const transcriptScope = { ...scope, sessionId: "historical-model" };
      const content = "The text example/restricted-model remains part of the conversation.";
      await appendTranscriptMessage(transcriptScope, {
        eventId: "historical-reply",
        message: {
          role: "assistant",
          provider: "example",
          model: "restricted-model",
          content,
          stopReason: "stop",
        },
      });
      const saved = loadSessionEntry(scope);
      const savedTranscript = await loadTranscriptEvents(transcriptScope);
      f.context.readPreparedGatewayModelCatalog = async () => ({ entries: catalog });
      f.context.readChatStartupProjection = async () => ({
        metadata: { models: catalog, swarmEnabled: false },
        sessionModelCatalog: catalog,
        defaultModelCatalog: catalog,
      });
      await initializeSessionReadContext(f.context);

      const startupPayload = response(await f.request("chat.startup", scope));
      expect(startupPayload).toMatchObject({
        defaults: { model: "fallback", modelProvider: "example" },
        sessionInfo: { sessionId: "historical-model" },
        metadata: expect.objectContaining({
          models: [expect.objectContaining({ id: "fallback" })],
          modelSelectionPolicy: { restricted: true, defaultModel: "example/fallback" },
        }),
      });
      expect(startupPayload.sessionInfo).not.toHaveProperty("model");
      expect(startupPayload.sessionInfo).not.toHaveProperty("modelProvider");
      expect(startupPayload.sessionInfo).not.toHaveProperty("contextBudgetStatus");
      const startupMessage = onlyRecord(startupPayload.messages);
      expect(startupMessage).toMatchObject({ role: "assistant", content });
      expect(startupMessage).not.toHaveProperty("model");
      expect(startupMessage).not.toHaveProperty("provider");

      f.role.scopes = [READ_SCOPE];
      tentativeRole.scopes = [READ_SCOPE];
      f.client.connect.scopes = [READ_SCOPE];
      expect(response(await f.request("agents.list", {}))).toMatchObject({
        agents: expect.arrayContaining([
          expect.objectContaining({
            id: "main",
            model: { primary: "example/fallback", fallbacks: ["example/fallback"] },
          }),
        ]),
      });

      for (const staff of [false, true]) {
        if (staff) {
          setUserProfileRole(f.person.id, "staff");
          invalidateOperatorRolePolicy(f.person.id);
          f.client.connect.scopes = ["operator.admin", "operator.read", "operator.write"];
        }
        for (const method of [
          "chat.history",
          "chat.message.get",
          "sessions.get",
          "sessions.describe",
          "sessions.list",
        ] as const) {
          const payload = response(
            await f.request(method, {
              agentId: scope.agentId,
              ...(method.startsWith("chat.")
                ? { sessionKey: scope.sessionKey }
                : method === "sessions.list"
                  ? {}
                  : { key: scope.sessionKey }),
              ...(method === "chat.message.get" ? { messageId: "historical-reply" } : {}),
            }),
          );
          if (
            method === "chat.history" ||
            method === "sessions.describe" ||
            method === "sessions.list"
          ) {
            if (method === "sessions.list" && !staff) {
              expect(payload.defaults).toMatchObject({
                model: "fallback",
                modelProvider: "example",
              });
            }
            const row =
              method === "sessions.list"
                ? onlyRecord(payload.sessions)
                : expectDefined(payload.sessionInfo ?? payload.session, `${method} row`);
            expect(row).toMatchObject({ key: scope.sessionKey });
            if (staff) {
              expect(row).toMatchObject({ modelProvider: "example", model: "restricted-model" });
              expect(row).toHaveProperty("contextBudgetStatus", budget);
            } else {
              expect(row).not.toHaveProperty("model");
              expect(row).not.toHaveProperty("modelProvider");
              expect(row).not.toHaveProperty("contextBudgetStatus");
            }
          }
          if (
            method === "chat.history" ||
            method === "chat.message.get" ||
            method === "sessions.get"
          ) {
            const message =
              method === "chat.message.get"
                ? expectDefined(payload.message, "exact message")
                : onlyRecord(payload.messages);
            expect(message).toMatchObject({ role: "assistant", content });
            if (staff) {
              expect(message).toMatchObject({ provider: "example", model: "restricted-model" });
            } else {
              expect(message).not.toHaveProperty("model");
              expect(message).not.toHaveProperty("provider");
            }
          }
        }
      }
      expect(loadSessionEntry(scope)).toEqual(saved);
      expect(await loadTranscriptEvents(transcriptScope)).toEqual(savedTranscript);
    });
  });
});
