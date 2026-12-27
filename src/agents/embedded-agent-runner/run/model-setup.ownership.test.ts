import { AgentProfilesError } from "agentprofiles";
import { describe, expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../../../test/helpers/sqlite-statement-execution-counter.js";
import { withAgentTurnCompletion } from "../../../auto-reply/reply/agent-runner-completion.js";
import { prepareReplyToolAuthority } from "../../../auto-reply/reply/reply-tool-authority.js";
import { prepareSessionUsageUpdate } from "../../../auto-reply/reply/session-usage.js";
import {
  loadSessionEntryReadOnly,
  patchSessionEntryCore,
  replaceSessionEntry,
  replaceSessionEntrySync,
} from "../../../config/sessions/session-accessor.js";
import { sessionStoreLane } from "../../../config/sessions/session-transcript-worker-resources.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { createReplyOperation } from "../../../sessions/session-controller.js";
import { sessionChanges } from "../../../sessions/session-row-changes.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import * as authRows from "../../auth-profiles/sqlite-read.js";
import { loadAuthProfileStoreForRuntimeAsync } from "../../auth-profiles/store-runtime.js";
import { persistAuthProfileBatch } from "../../auth-profiles/upsert-with-lock.js";
import { registerAgentHarness } from "../../harness/registry.js";
import { withPreparedEmbeddedRunToolAuthority } from "../../harness/tool-authority.runtime.js";
import type { AgentHarness } from "../../harness/types.js";
import { modelCatalogRowToEntry } from "../../model-catalog-entry.js";
import { withPreparedModelRuntimePluginGenerationScope } from "../../prepared-model-runtime-generation-scope.js";
import { capturePreparedModelRuntimeCatalog } from "../../prepared-model-runtime.capture.js";
import type { PreparedModelRuntimeSnapshot } from "../../prepared-model-runtime.types.js";
import { resolveSessionRuntimeOverrideForProvider } from "../../session-runtime-compat.js";
import {
  clearTestEmbeddedRun as clearActiveEmbeddedRun,
  createEmbeddedRunHandle,
  registerTestEmbeddedRun as setActiveEmbeddedRun,
  steerTestSessionTurn,
} from "../runs.test-support.js";
import { createModelOwnershipFixture as createFixture } from "./model-setup.ownership.test-support.js";
import { assertAgentHarnessRunAdmission } from "./session-bootstrap.js";

vi.mock("../../harness/runtime-plugin.js", () => ({
  ensureSelectedAgentHarnessPlugin: async () => undefined,
}));

describe("model chat and native model ownership", () => {
  it.each(["catalog", "renewal"] as const)(
    "rejects a non-chat native model from %s before turn setup",
    async (source) => {
      const fixture = await createFixture();
      const entry = {
        provider: fixture.generation.provider,
        id: fixture.generation.modelId,
        name: "Audio only",
        nativeRuntime: fixture.harness.id,
        inference: { chat: false },
      };
      const catalog = { entries: [entry], routeVariants: [entry] };
      fixture.harness.loadModelCatalog = vi.fn(async () => [entry]);
      registerAgentHarness(fixture.harness);
      const loadNativeModelCatalog = vi.fn(async () => catalog);
      await expect(
        fixture.resolve(undefined, {
          ...fixture.generation.preparedModelRuntime,
          modelCatalog: source === "renewal" ? { entries: [], routeVariants: [] } : catalog,
          loadNativeModelCatalog,
        }),
      ).rejects.toMatchObject({
        code: "model_chat_unsupported",
        reason: "format",
        provider: entry.provider,
        model: entry.id,
      });
      expect(loadNativeModelCatalog).toHaveBeenCalledTimes(source === "renewal" ? 1 : 0);
      expect(fixture.generation.resolveDynamicModel).not.toHaveBeenCalled();
    },
  );
  it("applies a late native recording restriction without replacing the admitted catalog", async () => {
    const fixture = await createFixture();
    const { provider, modelId, preparedModelRuntime } = fixture.generation;
    const route = {
      api: "openai-chatgpt-responses" as const,
      baseUrl: "https://chatgpt.com/backend-api/codex",
    };
    const row = {
      provider,
      id: modelId,
      name: "Native fixture",
      nativeRuntime: fixture.harness.id,
      input: ["text" as const],
    };
    fixture.harness.loadModelCatalog = async () => [row];
    registerAgentHarness(fixture.harness);
    const profileId = "openai:chat";
    const admitted = {
      entries: [],
      routeVariants: [],
      providerOutcomes: [
        {
          provider,
          profileId,
          status: "ready" as const,
          modelAudioInput: { ...route, byModel: { [modelId]: true } },
        },
      ],
    };
    const setup = await fixture.resolve(undefined, {
      ...preparedModelRuntime,
      modelCatalog: admitted,
      capturedModelCatalog: { admitted, published: admitted },
      loadNativeModelCatalog: async () => ({ entries: [row], routeVariants: [row] }),
    });
    const { resolveAttemptProviderInput } = await import("../../model-input.js");
    const attempt = (runtime: string) =>
      resolveAttemptProviderInput(
        { ...setup.model, ...route },
        undefined,
        admitted,
        undefined,
        profileId,
        undefined,
        runtime,
      );
    expect(attempt("codex")).toBeUndefined();
    expect(attempt("openclaw")).toContain("audio");
    expect(admitted.routeVariants).toEqual([]);
  });

  it("preserves native catalog capabilities for a turn", async () => {
    const fixture = await createFixture();
    const row = {
      provider: fixture.generation.provider,
      id: fixture.generation.modelId,
      name: "Native fixture",
      nativeRuntime: "codex",
      reasoning: false,
      input: ["text" as const],
      contextWindow: 65_536,
    };
    const catalog = { entries: [row], routeVariants: [row] };
    const source: PreparedModelRuntimeSnapshot = {
      ...fixture.generation.preparedModelRuntime,
      modelCatalog: catalog,
      readFullModelCatalog: () => catalog,
    };
    const setup = await fixture.resolve(
      undefined,
      capturePreparedModelRuntimeCatalog(source, source),
    );
    expect(setup.nativeModelOwned).toBe(true);
    expect(setup.model).toMatchObject({
      name: "Native fixture",
      reasoning: false,
      input: ["text"],
      contextWindow: 65_536,
      maxTokens: 32_768,
    });
    expect(fixture.generation.resolveDynamicModel).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "prepares native ownership through the async hook (sync hook present: %s)",
    async (hasSyncHook) => {
      const syncOwner = vi.fn(() => ({ model: "native" as const, auth: "native" as const }));
      const fixture = await createFixture({}, syncOwner);
      const asyncOwner = vi.fn<NonNullable<AgentHarness["resolveSessionRuntimeOwnershipAsync"]>>(
        async ({ assertCurrent, readPreviousSessionId }) => {
          expect(await readPreviousSessionId()).toBe("native-predecessor");
          assertCurrent();
          return { model: "native", auth: "native" };
        },
      );
      fixture.harness.resolveSessionRuntimeOwnershipAsync = asyncOwner;
      if (!hasSyncHook) {
        delete fixture.harness.resolveSessionRuntimeOwnership;
      }
      registerAgentHarness(fixture.harness);
      await patchSessionEntryCore(fixture.target, () => ({
        previousSessionId: "native-predecessor",
      }));

      const setup = await fixture.resolve();
      expect(setup.nativeModelOwned).toBe(true);
      await expect(setup.nativeSessionRuntime!.assertCurrent()).resolves.toBeUndefined();
      expect(asyncOwner).toHaveBeenCalledTimes(2);
      expect(syncOwner).not.toHaveBeenCalled();
      expect(fixture.generation.resolveDynamicModel).not.toHaveBeenCalled();
    },
  );

  it("keeps native ownership through unrelated runtime, auth and display publications", async () => {
    const nativeOwner = vi.fn<NonNullable<AgentHarness["resolveSessionRuntimeOwnership"]>>(
      ({ assertCurrent, sessionKey }) => {
        for (const scope of [
          "agent-runs",
          "subagent-runs",
          "profiles",
          "catalog",
          "config",
          "runtime",
          "acp",
          "worker-placements",
          "worker-environments",
        ]) {
          sessionChanges.emit({ all: true, scope });
          assertCurrent();
        }
        sessionChanges.emit({ sessionKey: sessionKey!, agentId: "main" });
        sessionChanges.emit({
          sessionKey: sessionKey!,
          agentId: "main",
          scope: "runtime",
        });
        sessionChanges.emit({
          sessionKey: "agent:main:other",
          storePath: fixture.target.storePath,
        });
        sessionChanges.emit({ all: true, scope: { agentId: "other" } });
        assertCurrent();
        return { model: "native", auth: "native" };
      },
    );
    const fixture = await createFixture({}, nativeOwner);
    const setup = await fixture.resolve();
    await expect(setup.nativeSessionRuntime!.assertCurrent()).resolves.toBeUndefined();
    expect(nativeOwner).toHaveBeenCalledTimes(2);
    expect(fixture.generation.resolveDynamicModel).not.toHaveBeenCalled();
  });

  it.each(["current", "revoked"] as const)(
    "reacquires initial model preparation after a shared OAuth refresh while authority is %s",
    async (outcome) => {
      const fixture = await createFixture();
      fixture.generation.resolveDynamicModel.mockClear();
      const profileId = "openai:refresh-race";
      const credential = {
        type: "oauth" as const,
        provider: "openai",
        access: "synthetic-original-access",
        refresh: "synthetic-original-refresh",
        expires: Date.now() + 86_400_000,
        accountId: "synthetic-account",
      };
      await persistAuthProfileBatch({
        stateDir: fixture.state.stateDir,
        profiles: [{ profileId, credential }],
      });
      fixture.runParams.authProfileId = profileId;
      const entered = createDeferredCore();
      const release = createDeferredCore();
      let active = true;
      const revoked = new Error("Model setup authority revoked");
      const rotated = {
        ...credential,
        access: "synthetic-refreshed-access",
        refresh: "synthetic-refreshed-refresh",
      };
      const publish = (next: typeof credential) =>
        persistAuthProfileBatch({
          stateDir: fixture.state.stateDir,
          profiles: [{ profileId, credential: next }],
          allowOAuthGenerationReplacement: true,
        });
      let reads = 0;
      const readShared = authRows.readSharedAuthProfileRows;
      const read = vi
        .spyOn(authRows, "readSharedAuthProfileRows")
        .mockImplementation(async (ctx) => {
          const rows = await readShared(ctx);
          reads += 1;
          if (reads === 1) {
            entered.resolve();
            await release.promise;
          }
          return rows;
        });
      const loading = fixture.resolve(() => {
        if (!active) {
          throw revoked;
        }
      });
      try {
        await Promise.race([
          entered.promise,
          loading.then(() => {
            throw new Error("Model setup completed before the shared auth read barrier");
          }),
        ]);
        expect(fixture.generation.resolveDynamicModel).not.toHaveBeenCalled();
        await publish(rotated);
        active = outcome !== "revoked";
        release.resolve();
        if (outcome === "current") {
          expect((await loading).model.id).toBe("fixture-model");
          expect(fixture.generation.resolveDynamicModel).toHaveBeenCalled();
        } else if (outcome === "revoked") {
          await expect(loading).rejects.toBe(revoked);
        }
        if (outcome !== "current") {
          expect(fixture.generation.resolveDynamicModel).not.toHaveBeenCalled();
        }
        const current = await loadAuthProfileStoreForRuntimeAsync(fixture.state.agentDir(), {
          readOnly: true,
          externalCli: { mode: "none" },
        });
        expect(current.profiles[profileId]).toEqual(rotated);
      } finally {
        release.resolve();
        await Promise.allSettled([loading]);
        read.mockRestore();
      }
    },
  );

  it("resolves the concrete locked model instead of treating a runtime request as native ownership", async () => {
    const fixture = await createFixture();
    const setup = await fixture.resolve();

    expect(setup.nativeModelOwned).toBe(false);
    expect(setup.model).toMatchObject({
      id: "fixture-model",
      baseUrl: "https://api.openai.com/v1",
      api: "openai-responses",
      contextWindow: 8_192,
      maxTokens: 2_048,
    });
  });

  it.each([false, true])(
    "keeps host model resolution when a harness catalog does not claim native ownership (catalog fails=%s)",
    async (catalogFails) => {
      const fixture = await createFixture();
      const entry = modelCatalogRowToEntry(fixture.generation.resolveDynamicModel());
      const catalog = { entries: [entry], routeVariants: [entry] };
      fixture.harness.loadModelCatalog = vi.fn(async () => [entry]);
      registerAgentHarness(fixture.harness);
      const loadNativeModelCatalog = vi.fn(async () => {
        if (catalogFails) {
          throw new Error("Optional catalog unavailable");
        }
        return catalog;
      });
      const setup = await fixture.resolve(undefined, {
        ...fixture.generation.preparedModelRuntime,
        loadNativeModelCatalog,
      });

      expect(loadNativeModelCatalog).toHaveBeenCalledWith({
        provider: "openai",
        modelId: "fixture-model",
        runtime: fixture.harness.id,
      });
      expect(setup.nativeModelOwned).toBe(false);
      expect(setup.model).toMatchObject({
        id: "fixture-model",
        baseUrl: "https://api.openai.com/v1",
        api: "openai-responses",
      });
    },
  );

  it("retains admitted account routes when projecting native model capabilities", async () => {
    for (const authoredContextTokenCap of [undefined, 500_000]) {
      const config: OpenClawConfig = {};
      if (authoredContextTokenCap !== undefined) {
        config.models = {
          providers: {
            openai: {
              baseUrl: "https://chatgpt.com/backend-api/codex",
              models: [
                {
                  id: "fixture-model",
                  name: "Configured account-only model",
                  reasoning: true,
                  input: ["text", "image"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  maxTokens: 20_000,
                  contextWindow: 1_000_000,
                  contextTokens: authoredContextTokenCap,
                },
              ],
            },
          },
        };
      }
      const fixture = await createFixture(config);
      const model = {
        provider: "openai",
        id: fixture.generation.modelId,
        name: "Account-only model",
      };
      const source: PreparedModelRuntimeSnapshot = {
        ...fixture.generation.preparedModelRuntime,
        readFullModelCatalog: () => ({
          entries: [{ ...model, nativeRuntime: "codex" }],
          routeVariants: [
            {
              ...model,
              api: "openai-chatgpt-responses",
              baseUrl: "https://chatgpt.com/backend-api/codex",
            },
          ],
        }),
      };
      const admitted = capturePreparedModelRuntimeCatalog(source, source);
      const projected = Object.freeze({ ...admitted, projectKey: null });
      expect(projected.modelCatalog.entries).toEqual([{ ...model, nativeRuntime: "codex" }]);
      expect(projected.modelCatalog.routeVariants).toEqual([]);
      await fixture.state.writeAuthProfiles({
        version: 1,
        profiles: {
          "openai:account-only": {
            type: "oauth",
            provider: "openai",
            access: "synthetic-account-access",
            refresh: "synthetic-account-refresh",
            expires: Date.now() + 86_400_000,
            accountId: "synthetic-account",
          },
        },
      });
      await withPreparedModelRuntimePluginGenerationScope(
        {
          remoteCatalog: null,
          pluginMetadataSnapshot: fixture.generation.metadataSnapshot,
          pluginRegistry: fixture.generation.pluginRegistry,
          inlineProviderModels: [],
          configuredCatalogEntries: [],
        },
        () =>
          fixture.withRuntime(
            { authProfileId: "openai:account-only", authProfileIdSource: "user" },
            (runtime) => {
              const snapshot = runtime.snapshot();
              expect(runtime.nativeModelOwned).toBe(true);
              expect(snapshot.agentHarness.id).toBe("codex");
              expect(snapshot.contextTokenBudget).toBe(authoredContextTokenCap);
              expect(snapshot.authoredContextTokenCap).toBe(authoredContextTokenCap);
              if (authoredContextTokenCap !== undefined) {
                expect(snapshot.contextWindowInfo?.source).toBe("modelsConfig");
                expect(snapshot.modelContextWindow).toBe(1_000_000);
                expect(snapshot.verifiedModelContextWindow).toBe(1_000_000);
              } else {
                expect(snapshot.verifiedModelContextWindow).toBeUndefined();
              }
              expect(snapshot.activePreparedAuthPlan).toMatchObject({
                forwardedAuthProfileId: "openai:account-only",
                selectedAuthMode: "oauth",
                modelRoute: {
                  api: "openai-chatgpt-responses",
                  baseUrl: "https://chatgpt.com/backend-api/codex",
                  authRequirement: "subscription",
                  runtimePolicy: { compatibleIds: ["openclaw", "codex"] },
                },
              });
              expect(fixture.generation.resolveDynamicModel).not.toHaveBeenCalled();
            },
            projected,
          ),
        () => admitted,
      );
    }
  });

  it("keeps model and plugin ownership across usage writes and subsequent turns", async () => {
    const fixture = await createFixture();
    for (const observation of [undefined, "codex", "openclaw"]) {
      if (observation) {
        const prepared = prepareSessionUsageUpdate({
          modelUsed: "fixture-model",
          providerUsed: "openai",
          agentHarnessId: observation,
        });
        const operation = createReplyOperation({
          sessionId: fixture.entry.sessionId,
          sessionKey: fixture.target.sessionKey,
          resetTriggered: false,
        });
        operation.setPhase("running");
        try {
          await withAgentTurnCompletion(
            {
              ...fixture.target,
              entry: loadSessionEntryReadOnly(fixture.target),
              operation,
              publish() {},
            },
            async (completion) => {
              if (!completion || !prepared) {
                throw new Error("Missing usage completion owner");
              }
              completion.patch(() => ({
                kind: "usage",
                update: prepared,
                updatedAt: Date.now(),
              }));
            },
          );
        } finally {
          operation.complete();
        }
      }
      const entry = loadSessionEntryReadOnly(fixture.target);
      expect(entry).toMatchObject({
        pluginOwnerId: "catalog-owner",
        providerOverride: "openai",
        modelOverride: "fixture-model",
        agentRuntimeOverride: "codex",
        modelSelectionLocked: true,
      });
      expect(entry?.agentHarnessId).toBe(observation);
      fixture.runParams.agentHarnessRuntimeOverride = resolveSessionRuntimeOverrideForProvider({
        provider: "openai",
        entry,
      });
      expect(fixture.runParams.agentHarnessRuntimeOverride).toBe("codex");
      const setup = await fixture.resolve();
      expect(setup.nativeModelOwned).toBe(false);
      expect(setup.pinnedHarnessId).toBeUndefined();
      expect(setup.model.baseUrl).toBe("https://api.openai.com/v1");
    }
  });

  it.each(["openai", "anthropic"])(
    "keeps a supervised connection independent of outer %s model/auth config on both turns",
    async (provider) => {
      const config: OpenClawConfig = {
        agents: {
          defaults: {
            models: {
              [`${provider}/fixture-model`]: {
                params: { fastMode: true },
              },
            },
          },
        },
      };
      const fixture = await createFixture(config, () => ({
        model: "native",
        auth: "native",
      }));
      for (let turn = 1; turn <= 2; turn++) {
        await fixture.withRuntime(
          {
            provider,
            runId: `native-ownership-${provider}-${turn}`,
            authProfileId: "openai:unrelated-host-profile",
            authProfileIdSource: "user",
          },
          (runtime) => {
            const snapshot = runtime.snapshot();
            expect(runtime.nativeSessionRuntime?.auth).toBe("native");
            expect(snapshot.agentHarness.id).toBe("codex");
            expect(snapshot.activePreparedAuthPlan.modelRoute).toBeUndefined();
            expect(snapshot.activePreparedAuthPlan.forwardedAuthProfileId).toBeUndefined();
            expect(snapshot.activePreparedAuthPlan.selectedAuthMode).toBeUndefined();
            expect(snapshot.apiKeyInfo).toBeNull();
            expect(snapshot.contextTokenBudget).toBeUndefined();
            expect(snapshot.authoredContextTokenCap).toBeUndefined();
          },
        );
      }
    },
  );

  it.each(["pending", "materialized"] as const)(
    "defers explicit profile validation for a %s supervised native identity",
    async (identity) => {
      const config: OpenClawConfig = {
        agents: {
          defaults: {
            model: { primary: "anthropic/claude-sonnet-4-6" },
            modelProfile: "openclaw/openai-gpt-5",
          },
        },
      };
      const nativeModelRef = { provider: "openai", model: "gpt-5.4" };
      const fixture = await createFixture(config, () => ({
        model: "native",
        auth: "native",
        ...(identity === "materialized" ? { modelRef: nativeModelRef } : {}),
      }));
      const runAttempt = vi.spyOn(fixture.harness, "runAttempt");
      await fixture.withRuntime(
        {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          authProfileId: "openai:unrelated-host-profile",
          authProfileIdSource: "user",
        },
        (runtime) => {
          const snapshot = runtime.snapshot();
          expect(runtime.provider).toBe("anthropic");
          expect(runtime.modelId).toBe("claude-sonnet-4-6");
          expect(runtime.nativeModelOwned).toBe(true);
          expect(runtime.nativeSessionRuntime?.auth).toBe("native");
          expect(runtime.nativeSessionRuntime?.modelRef).toEqual(
            identity === "materialized" ? nativeModelRef : undefined,
          );
          expect(snapshot.preparedModelProfile).toBeUndefined();
          expect(snapshot.agentHarness.id).toBe("codex");
          expect(snapshot.activePreparedAuthPlan.modelRoute).toBeUndefined();
          expect(snapshot.activePreparedAuthPlan.forwardedAuthProfileId).toBeUndefined();
          expect(snapshot.activePreparedAuthPlan.selectedAuthMode).toBeUndefined();
          expect(snapshot.apiKeyInfo).toBeNull();
          expect(snapshot.contextTokenBudget).toBeUndefined();
          expect(snapshot.authoredContextTokenCap).toBeUndefined();
        },
      );
      expect(fixture.generation.resolveDynamicModel).not.toHaveBeenCalled();
      expect(runAttempt).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["openclaw/openai-gpt-5", true],
    ["openclaw/anthropic-sonnet-5-5", false],
  ] as const)(
    "validates %s against the host-auth native identity",
    async (modelProfile, applies) => {
      const config: OpenClawConfig = {
        agents: {
          defaults: {
            model: { primary: "anthropic/claude-sonnet-4-6" },
            modelProfile,
          },
        },
      };
      const fixture = await createFixture(config, () => ({
        model: "native",
        auth: "host",
        modelRef: { provider: "openai", model: "gpt-5.4" },
      }));
      const runAttempt = vi.spyOn(fixture.harness, "runAttempt");
      await fixture.state.writeAuthProfiles({
        version: 1,
        profiles: { "openai:fixture": { type: "api_key", provider: "openai", key: "fixture-key" } },
      });
      const use = vi.fn<Parameters<typeof fixture.withRuntime>[1]>((runtime) => {
        const snapshot = runtime.snapshot();
        expect(runtime.nativeSessionRuntime?.auth).toBe("host");
        expect(runtime.nativeModelOwned).toBe(true);
        expect(runtime.provider).toBe("openai");
        expect(runtime.modelId).toBe("gpt-5.4");
        expect(snapshot.preparedModelProfile?.modelProfile.resolved).toMatchObject({
          profileId: modelProfile,
          context: {
            providerId: "openai",
            canonicalModelId: "gpt-5.4",
            wireModelId: "gpt-5.4",
            runtime: "codex",
          },
          selection: { source: "defaults-explicit" },
        });
      });
      const preparing = fixture.withRuntime(
        {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          authProfileId: "openai:fixture",
          authProfileIdSource: "user",
        },
        use,
      );
      if (applies) {
        await preparing;
        expect(use).toHaveBeenCalledOnce();
      } else {
        await expect(preparing).rejects.toBeInstanceOf(AgentProfilesError);
        await expect(preparing).rejects.toMatchObject({
          issues: [`${modelProfile}:mismatch:providerId`],
        });
        expect(use).not.toHaveBeenCalled();
      }
      expect(fixture.generation.resolveDynamicModel).not.toHaveBeenCalled();
      expect(runAttempt).not.toHaveBeenCalled();
    },
  );

  it("keeps guarded reply input aligned with a host-auth native model", async () => {
    const fixture = await createFixture({}, () => ({
      model: "native",
      auth: "host",
      modelRef: { provider: "openai", model: "bound-native-model" },
    }));
    const profile = { authProfileId: "openai:fixture", authProfileIdSource: "user" as const };
    await fixture.state.writeAuthProfiles({
      version: 1,
      profiles: { "openai:fixture": { type: "api_key", provider: "openai", key: "fixture-key" } },
    });
    const execution = {
      ...fixture.runParams,
      ...profile,
      sessionKey: fixture.target.sessionKey,
      sessionFile: `${fixture.state.workspaceDir}/native-ownership-transcript`,
      senderIsOwner: true,
      messageProvider: "telegram",
      senderId: "model-owner",
    };
    const caller = {
      senderId: execution.senderId,
      senderIsOwner: true,
      disableTools: false,
      traceAuthorized: true,
      messageProvider: execution.messageProvider,
      clientCaps: ["task_suggestions"],
      approvalReviewerDeviceId: "review-device",
    };
    const authority = prepareReplyToolAuthority({
      run: {
        ...profile,
        config: execution.config,
        agentId: execution.agentId,
        sessionId: execution.sessionId,
        sessionKey: execution.sessionKey,
        sessionFile: execution.sessionFile,
        workspaceDir: execution.workspaceDir,
        messageProvider: execution.messageProvider,
        senderId: execution.senderId,
        senderIsOwner: execution.senderIsOwner,
        traceAuthorized: caller.traceAuthorized,
        clientCaps: caller.clientCaps,
        approvalReviewerDeviceId: caller.approvalReviewerDeviceId,
        provider: fixture.generation.provider,
        model: fixture.generation.modelId,
      },
    });
    await authority.fingerprintAsync();
    await fixture.withRuntime(profile, async (runtime, admission) => {
      expect(runtime.nativeSessionRuntime?.auth).toBe("host");
      expect(runtime.modelId).toBe("bound-native-model");
      const operation = createReplyOperation({
        sessionId: execution.sessionId,
        sessionKey: execution.sessionKey,
        resetTriggered: false,
      });
      operation.bindToolAuthoritySnapshot(authority);
      try {
        await withPreparedEmbeddedRunToolAuthority(
          {
            admittedRunContext: await admission.admit("embedded", "ownership-test"),
            replyOperation: operation,
          },
          {
            ...execution,
            provider: runtime.provider,
            modelId: runtime.modelId,
            toolAuthorityFingerprint: operation.toolAuthorityFingerprint,
          },
          undefined,
          async (prepared) => {
            const queueMessage = vi.fn(async () => {});
            const handle = {
              ...createEmbeddedRunHandle({
                runId: execution.runId,
                toolAuthorityFingerprint: prepared.toolAuthorityFingerprint,
                queueMessage,
                guarded: true,
              }),
              kind: "embedded" as const,
              cancel: () => {},
            };
            setActiveEmbeddedRun(
              execution.sessionId,
              handle,
              execution.sessionKey,
              execution.sessionFile,
            );
            operation.setPhase("running");
            try {
              await expect(
                steerTestSessionTurn(execution.sessionId, "Keep the current task", {
                  isInboundUserMessage: true,
                  toolAuthorityOverlay: caller,
                }),
              ).resolves.toMatchObject({ status: "accepted" });
              await expect(
                steerTestSessionTurn(execution.sessionId, "Use different permissions", {
                  isInboundUserMessage: true,
                  toolAuthorityOverlay: { ...caller, clientCaps: [] },
                  toolAuthorityFingerprint: prepared.toolAuthorityFingerprint,
                }),
              ).resolves.toMatchObject({ status: "rejected", reason: "tool_authority_mismatch" });
              expect(queueMessage).toHaveBeenCalledOnce();
              expect(prepared.toolAuthorityFingerprint).not.toBe(authority.fingerprint());
            } finally {
              clearActiveEmbeddedRun(execution.sessionId, handle, execution.sessionKey);
            }
          },
        );
      } finally {
        operation.complete();
      }
    });
  });

  it("reuses admitted ownership and refreshes the predecessor at dispatch without main-thread SQL", async () => {
    const predecessors: Array<string | undefined> = [];
    const fixture = await createFixture({}, ({ assertCurrent, readPreviousSessionId }) => {
      for (let i = 0; i < 3; i++) {
        assertCurrent();
        predecessors.push(readPreviousSessionId?.());
      }
      return { model: "native", auth: "native" };
    });
    await patchSessionEntryCore(fixture.target, () => ({
      previousSessionId: "initial-predecessor",
    }));
    const admission = await assertAgentHarnessRunAdmission(fixture.runParams);
    const workerRead = vi.spyOn(sessionStoreLane.pool, "run");
    let setup: Awaited<ReturnType<typeof fixture.resolve>>;
    try {
      setup = await fixture.resolve(undefined, undefined, admission);
      expect(workerRead).not.toHaveBeenCalled();
      expect(predecessors).toEqual(Array(3).fill("initial-predecessor"));
    } finally {
      workerRead.mockRestore();
    }
    predecessors.length = 0;
    const hostSql = observeHostDataSql();
    try {
      await setup.nativeSessionRuntime!.assertCurrent();
      await setup.nativeSessionRuntime!.assertCurrent();
      expect(predecessors).toEqual(Array(6).fill("initial-predecessor"));
      expect(hostSql.calls.flatMap((call) => call.mock.calls)).toEqual([]);
    } finally {
      hostSql.restore();
    }
    await patchSessionEntryCore(fixture.target, () => ({ previousSessionId: "new-predecessor" }));
    predecessors.length = 0;
    await setup.nativeSessionRuntime!.assertCurrent();
    expect(predecessors).toEqual(Array(3).fill("new-predecessor"));
  });

  it.each([
    "sessionId",
    "lifecycleRevision",
    "activeWriterRunId",
    "agentHarnessId",
    "previousSessionId",
  ] as const)(
    "rejects a same-frame %s publication during the synchronous native hook",
    async (field) => {
      const fixture = await createFixture({}, ({ assertCurrent }) => {
        replaceSessionEntrySync(fixture.target, { ...fixture.entry, [field]: "changed" });
        assertCurrent();
        return { model: "native", auth: "native" };
      });
      await expect(fixture.resolve()).rejects.toMatchObject({ name: "AgentHarnessPreflightError" });
      expect(fixture.generation.resolveDynamicModel).not.toHaveBeenCalled();
    },
  );

  it("rereads native ownership when the writer claim follows run admission", async () => {
    const fixture = await createFixture({}, () => ({ model: "native", auth: "native" }));
    const admission = await assertAgentHarnessRunAdmission(fixture.runParams);
    await patchSessionEntryCore(fixture.target, () => ({ activeWriterRunId: "claimed-writer" }));
    fixture.runParams.sessionTarget = {
      ...fixture.target,
      sessionId: fixture.entry.sessionId,
      expectedWriterRunId: "claimed-writer",
    };
    const setup = await fixture.resolve(undefined, undefined, admission);
    expect(setup.nativeModelOwned).toBe(true);
    await expect(setup.nativeSessionRuntime!.assertCurrent()).resolves.toBeUndefined();
  });

  it("rechecks the admitted writer pin on each worker-prepared ownership read", async () => {
    const fixture = await createFixture({}, () => ({ model: "native", auth: "native" }));
    fixture.runParams.sessionTarget = {
      ...fixture.target,
      sessionId: fixture.entry.sessionId,
      expectedWriterRunId: "admitted-writer",
    };
    await patchSessionEntryCore(fixture.target, () => ({ activeWriterRunId: "admitted-writer" }));
    const setup = await fixture.resolve();
    await patchSessionEntryCore(fixture.target, () => ({
      activeWriterRunId: "replacement-writer",
    }));
    await expect(setup.nativeSessionRuntime!.assertCurrent()).rejects.toThrow("ownership changed");
  });

  it("rejects cancellation inside the synchronous ownership hook before publishing its result", async () => {
    const controller = new AbortController();
    const reason = new Error("native preparation canceled");
    const fixture = await createFixture({}, () => {
      controller.abort(reason);
      return { model: "native", auth: "native" };
    });
    fixture.runParams.abortSignal = controller.signal;
    await expect(fixture.resolve()).rejects.toBe(reason);
  });

  it("reads latest native lineage from the admitted store after a session rollover", async () => {
    const fixture = await createFixture({}, ({ readPreviousSessionId }) =>
      readPreviousSessionId?.() === "model-chat" ? { model: "native", auth: "native" } : undefined,
    );
    const target = {
      ...fixture.target,
      storePath: `${fixture.state.workspaceDir}/alternate/sessions.json`,
    };
    await replaceSessionEntry(target, fixture.entry);
    await patchSessionEntryCore(target, () => ({ sessionId: "successor" }));
    fixture.runParams.sessionId = "successor";
    fixture.runParams.sessionTarget = { ...target, sessionId: "successor" };

    const setup = await fixture.resolve();
    expect(setup.nativeModelOwned).toBe(true);
    await expect(setup.nativeSessionRuntime?.assertCurrent()).resolves.toBeUndefined();
    expect(fixture.generation.resolveDynamicModel).not.toHaveBeenCalled();

    await patchSessionEntryCore(target, () => ({ previousSessionId: "different-predecessor" }));
    await expect(setup.nativeSessionRuntime?.assertCurrent()).rejects.toThrow("ownership changed");
  });

  it("does not replace a pinned session whose native ownership is unavailable", async () => {
    const fixture = await createFixture({}, () => undefined);
    await expect(fixture.resolve()).rejects.toMatchObject({
      name: "AgentHarnessPreflightError",
      scope: undefined,
      message: expect.stringContaining("native session ownership is unavailable"),
    });
    expect(fixture.generation.resolveDynamicModel).not.toHaveBeenCalled();
  });

  it("rejects explicit request parameters rather than dropping them on a native connection", async () => {
    const fixture = await createFixture({}, () => ({ model: "native", auth: "native" }));
    fixture.runParams.streamParams = { temperature: 0.5 };
    await expect(fixture.resolve()).rejects.toThrow("cannot apply provider stream parameters");
    expect(fixture.runParams.streamParams).toEqual({ temperature: 0.5 });
  });

  it("closes host assertions and lineage reads after the ownership callback returns", async () => {
    let retained: (() => void) | undefined;
    let retainedRead: (() => Promise<string | undefined>) | undefined;
    const fixture = await createFixture(
      {},
      undefined,
      async ({ assertCurrent, readPreviousSessionId }) => {
        await readPreviousSessionId();
        retained = assertCurrent;
        retainedRead = readPreviousSessionId;
        return {
          model: "native",
          auth: "host",
          modelRef: { provider: "openai", model: "fixture-model" },
        };
      },
    );
    await fixture.resolve();
    expect(retained).toBeTypeOf("function");
    expect(() => retained?.()).toThrow("ownership changed");
    expect(retainedRead).toBeTypeOf("function");
    await expect(retainedRead?.()).rejects.toThrow("ownership changed");
  });

  it("propagates async ownership failure without selecting the legacy hook", async () => {
    const legacyOwner = vi.fn<NonNullable<AgentHarness["resolveSessionRuntimeOwnership"]>>(() => ({
      model: "native",
      auth: "native",
    }));
    const failure = new Error("ownership worker failed");
    const fixture = await createFixture({}, legacyOwner, async () => {
      throw failure;
    });

    await expect(fixture.resolve()).rejects.toBe(failure);
    expect(legacyOwner).not.toHaveBeenCalled();
    expect(fixture.generation.resolveDynamicModel).not.toHaveBeenCalled();
  });

  it("rejects a session replacement while async ownership is being read", async () => {
    const fixture = await createFixture({}, undefined, async () => {
      await patchSessionEntryCore(fixture.target, () => ({ lifecycleRevision: "replacement" }));
      return { model: "native", auth: "native" };
    });

    await expect(fixture.resolve()).rejects.toThrow("ownership changed");
    expect(fixture.generation.resolveDynamicModel).not.toHaveBeenCalled();
  });

  it("uses the native owner fact and rejects a lost binding before dispatch", async () => {
    let native = true;
    const fixture = await createFixture({}, () =>
      native
        ? {
            model: "native",
            auth: "host",
            modelRef: { provider: "openai", model: "fixture-model" },
          }
        : undefined,
    );
    const setup = await fixture.resolve();
    expect(setup.nativeModelOwned).toBe(true);
    expect(fixture.generation.resolveDynamicModel).not.toHaveBeenCalled();
    await expect(setup.nativeSessionRuntime?.assertCurrent()).resolves.toBeUndefined();
    native = false;
    await expect(setup.nativeSessionRuntime?.assertCurrent()).rejects.toThrow("ownership changed");
  });

  it("rejects harness replacement while native ownership is being read", async () => {
    const fixture = await createFixture({}, () => {
      registerAgentHarness({ ...fixture.harness });
      return { model: "native", auth: "native" };
    });
    await expect(fixture.resolve()).rejects.toThrow("ownership changed");
    expect(fixture.generation.resolveDynamicModel).not.toHaveBeenCalled();
  });

  it("rejects session generation replacement after preparing native ownership", async () => {
    const fixture = await createFixture({}, () => ({ model: "native", auth: "native" }));
    const setup = await fixture.resolve();
    await patchSessionEntryCore(fixture.target, () => ({ lifecycleRevision: "replacement" }));
    await expect(setup.nativeSessionRuntime?.assertCurrent()).rejects.toThrow("ownership changed");
    expect(fixture.generation.resolveDynamicModel).not.toHaveBeenCalled();
  });
});
