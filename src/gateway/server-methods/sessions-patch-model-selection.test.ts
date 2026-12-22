import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import { prepareCandidateModelProfile } from "../../agents/model-profile-selection.js";
import { resolveSessionModelRef } from "../../agents/session-model-ref.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { resolveModelFallbackOptions } from "../../auto-reply/reply/agent-runner-run-params.js";
import { handleDirectiveOnly } from "../../auto-reply/reply/directive-handling.impl.js";
import { parseInlineSessionDirectives } from "../../auto-reply/reply/directive-handling.parse.js";
import {
  enqueueFollowupRun,
  scheduleFollowupDrain,
  type FollowupRun,
} from "../../auto-reply/reply/queue.js";
import {
  clearFollowupQueue,
  getExistingFollowupQueue,
} from "../../auto-reply/reply/queue/state.js";
import type { InternalFollowupRun } from "../../auto-reply/reply/queue/types.js";
import { prepareReplyAgentTurn } from "../../auto-reply/reply/reply-agent-turn-preparation.js";
import * as replyAdmission from "../../auto-reply/reply/reply-turn-admission.js";
import type { AdmittedFollowupTurn } from "../../auto-reply/reply/reply-turn-admission.types.js";
import { createTypingController } from "../../auto-reply/reply/typing.js";
import type { SessionEntry } from "../../config/sessions.js";
import {
  createSessionEntryWithTranscript,
  loadSessionEntry,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as sessionMailbox from "../../sessions/session-controller.mailbox.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import type { OpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as modelsList from "./models-list-result.js";
import {
  createSessionMutationCatalog,
  startSessionMutationRequest,
} from "./sessions-mutations.native-consent.test-support.js";
import { createSessionMutationTestContext } from "./sessions-mutations.owner.test-support.js";
import { setupSessionMutationState } from "./sessions-mutations.state.test-support.js";
import * as catalogPreparation from "./sessions-patch-catalog-preparation.js";
import type { GatewayRequestContext } from "./types.js";

// mock-isolation: Provider discovery is outside this synthetic session/queue preference boundary.
vi.mock("../../plugins/provider-thinking.js", () => ({
  resolveEffectiveThinkingProfile: () => undefined,
}));
// mock-isolation: Keep paid inference and compaction side effects outside admission preference proof.
vi.mock("../../auto-reply/reply/agent-runner-memory.js", () => ({
  runSessionCompactionIfNeeded: async ({ sessionEntry }: { sessionEntry?: SessionEntry }) =>
    sessionEntry,
}));
// mock-isolation: Use the fixture config without ambient runtime or secret-Gateway state.
vi.mock("../../auto-reply/reply/agent-runner-utils.js", () => ({
  resolveQueuedReplyExecutionConfig: async (config: OpenClawConfig) => config,
}));

const withState = setupSessionMutationState();
const sessionKey = "agent:main:direct:queued-selection";
const sessionId = "queued-selection";
const initialEntry = {
  sessionId,
  updatedAt: 1,
  providerOverride: "fixture",
  modelOverride: "x",
  modelOverrideSource: "user" as const,
};
const initialAccess = { cyberAccessProgram: "daybreak_blue" } as const;
const catalog: ModelCatalogEntry[] = ["configured", "x", "y", "z"].map((id) => ({
  provider: "fixture",
  id,
  name: id,
  reasoning: id !== "z",
}));
const cfg: OpenClawConfig = {
  agents: {
    defaults: {
      model: "fixture/configured",
      thinkingDefault: "medium",
      models: Object.fromEntries(catalog.map(({ id }) => [`fixture/${id}`, {}])),
    },
  },
};
const selectionX = { provider: "fixture", model: "x", thinkLevel: "low" } as const;
const selectionY = { provider: "fixture", model: "y", thinkLevel: "high" } as const;
const selectionZ = { provider: "fixture", model: "z", thinkLevel: "off" } as const;
const highX = { ...selectionX, thinkLevel: "high" } as const;
const offX = { ...selectionX, thinkLevel: "off" } as const;
const effortHigh = { thinkingLevel: "high" };
const effortOff = { thinkingLevel: "off" };
const modelY = { model: "fixture/y", ...effortHigh };
const modelZ = { model: "fixture/z", ...effortOff };
const scope = { agentId: "main", sessionKey };
const queuedAccount = {
  model: "y",
  modelOverrideSource: "auto" as const,
  hasAutoFallbackProvenance: true,
  authProfileId: "fixture:queued-account",
  authProfileIdSource: "user" as const,
};

async function admitQueued(
  state: OpenClawTestState,
  queued: FollowupRun,
  onQueuedFollowupAdmitted?: () => Promise<void>,
) {
  const result = await prepareReplyAgentTurn({
    queued,
    defaults: {
      typing: createTypingController({}),
      typingMode: "never" as const,
      defaultModel: "configured",
      sessionKey,
      storePath: path.join(state.sessionsDir(), "sessions.json"),
      sessionEntry: loadSessionEntry(scope),
      ...(onQueuedFollowupAdmitted ? { opts: { onQueuedFollowupAdmitted } } : {}),
    },
  });
  if (result.kind !== "admitted") {
    throw new Error("Follow-up was not admitted");
  }
  return result.turn;
}

afterEach(() => {
  clearFollowupQueue(sessionKey, "reset");
});

async function seedSession(thinkingLevel = "low", overrides: Partial<SessionEntry> = {}) {
  await upsertSessionEntryCore(scope, {
    ...initialEntry,
    thinkingLevel,
    ...overrides,
  });
}

async function patchSession(patch: Record<string, unknown>, config = cfg, entries = catalog) {
  const params = { key: sessionKey, ...patch };
  const context = {
    ...createSessionMutationTestContext(config),
    loadGatewayModelCatalogSnapshot: async () =>
      createSessionMutationCatalog(
        config,
        { agentDir: () => "/fixture/agent", workspaceDir: "/fixture/workspace" },
        entries,
      ),
    getSessionEventSubscriberConnIds: () => new Set(),
    dedupe: new Map(),
  } satisfies GatewayRequestContext;
  const { responses, running } = startSessionMutationRequest("sessions.patch", params, {
    req: { type: "req", id: "selection-patch", method: "sessions.patch", params },
    client: null,
    context,
  });
  await running;
  expect(responses).toHaveLength(1);
  return expectDefined(responses[0], "patch response");
}

async function patchSuccessfully(patch: Record<string, unknown>, config = cfg) {
  expect((await patchSession(patch, config))[0]).toBe(true);
}

it("records inherited Blue falling back to Standard when the model changes", () =>
  withState(async (state) => {
    const entries = ["synthetic-blue-source", "synthetic-standard-target"].map<ModelCatalogEntry>(
      (id) => ({
        provider: "openai",
        id,
        name: id,
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
      }),
    );
    const config: OpenClawConfig = {
      agents: {
        defaults: {
          model: "openai/synthetic-blue-source",
          models: {
            "openai/synthetic-blue-source": {
              agentRuntime: { id: "openclaw" },
              params: { accessPrograms: { cyber: "daybreak_blue" } },
            },
            "openai/synthetic-standard-target": {
              agentRuntime: { id: "openclaw" },
              params: { accessPrograms: { cyber: "standard" } },
            },
          },
        },
      },
    };
    await seedSession("low", {
      providerOverride: "openai",
      modelOverride: "synthetic-blue-source",
      cyberAccessProgram: undefined,
    });
    const listing = vi.spyOn(modelsList, "buildModelsListResult").mockResolvedValue({
      models: [
        {
          provider: "openai",
          id: "synthetic-standard-target",
          name: "Synthetic target",
          agentRuntime: { id: "openclaw", source: "implicit" },
          availableAccessPrograms: { cyber: ["standard"] },
          cyberAccessProgramDefault: "standard",
        },
      ],
    });
    const result = await patchSession(
      { model: "openai/synthetic-standard-target", cyberAccessProgram: "standard" },
      config,
      entries,
    );
    expect(result[0]).toBe(true);
    expect(loadSessionEntry(scope)).toMatchObject({ cyberAccessProgram: "standard" });
    const notices = (
      await loadTranscriptEvents({
        ...scope,
        sessionId,
        storePath: path.join(state.sessionsDir(), "sessions.json"),
      })
    ).filter((event) => asOptionalRecord(event)?.customType === "openclaw.access-program-fallback");
    expect(notices).toEqual([
      expect.objectContaining({
        type: "custom_message",
        display: true,
        excludeFromContext: true,
        content: "Access level `blue` not available on this model, falling back to `standard`.",
      }),
    ]);
    expect(listing).toHaveBeenCalledWith(
      expect.objectContaining({
        readScope: expect.objectContaining({
          sessionEntry: expect.objectContaining({ cyberAccessProgram: "standard" }),
        }),
      }),
    );
  }));

it.each([false, true])(
  "does not write history for model selections before a message is sent (incognito: %s)",
  (incognito) =>
    withState(async (state) => {
      const target = {
        ...scope,
        sessionKey: incognito ? "agent:main:dashboard:incognito-model-selection" : sessionKey,
        sessionId,
        storePath: incognito
          ? resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env: state.env })
          : path.join(state.sessionsDir(), "sessions.json"),
      };
      if (incognito) {
        await createSessionEntryWithTranscript(target, () => ({
          ok: true,
          entry: {
            ...initialEntry,
            incognito: true,
            thinkingLevel: "high",
            modelProvider: "fixture",
            model: "x",
          },
        }));
      } else {
        await seedSession("high", { modelProvider: "fixture", model: "x" });
      }
      const manager = await SessionManager.openAsync(target, state.workspaceDir);
      const message = { role: "user" as const, content: "Keep the conversation.", timestamp: 1 };
      await manager.appendMessageAsync(message);
      for (const [model, accepted] of [
        ["fixture/y", true],
        ["fixture/y", true],
        ["fixture/not-allowed", false],
        ["fixture/z", true],
        ["fixture/x", true],
      ] as const) {
        expect((await patchSession({ key: target.sessionKey, model }))[0]).toBe(accepted);
        expect(loadSessionEntry(target)?.thinkingLevel).toBe("high");
        expect(loadSessionEntry(target)?.lastSubmittedModel).toEqual({
          provider: "fixture",
          model: "x",
        });
      }
      const followup = { role: "user" as const, content: "Continue.", timestamp: 2 };
      await manager.appendMessageAsync(followup);
      const reopened = await SessionManager.openAsync(target, state.workspaceDir);
      expect(reopened.getEntries()).toMatchObject([
        { type: "message", message },
        { type: "message", message: followup },
      ]);
      expect(reopened.buildSessionContext().messages).toEqual([message, followup]);
    }),
);

function enqueue(
  state: OpenClawTestState,
  prompt: string,
  overrides: Partial<InternalFollowupRun["run"]> = {},
  storePath?: string,
) {
  const queued: InternalFollowupRun = {
    prompt,
    enqueuedAt: 1,
    run: {
      agentId: "main",
      agentDir: state.agentDir("main"),
      sessionId,
      sessionKey,
      sessionFile: path.join(state.sessionsDir(), "queued-selection.jsonl"),
      workspaceDir: state.workspaceDir,
      config: cfg,
      ...selectionX,
      hasSessionModelOverride: true,
      modelOverrideSource: "user" as const,
      timeoutMs: 30_000,
      blockReplyBreak: "message_end",
      ...overrides,
    },
  };
  expect(
    enqueueFollowupRun(
      sessionKey,
      queued,
      { mode: "followup", debounceMs: 0 },
      undefined,
      undefined,
      true,
      { storePath },
    ),
  ).toBe(true);
  return queued;
}

async function completeQueuedTurn(queued: FollowupRun, turn?: AdmittedFollowupTurn) {
  turn?.operation.complete();
  const claim = queued.controllerInput?.claim;
  if (claim) {
    sessionMailbox.releaseSessionControllerClaim(claim);
    await claim.settlement.promise;
  }
}

it("patches only the queued profile belonging to the selected store", () =>
  withState(async (state) => {
    await seedSession();
    const profile = prepareCandidateModelProfile({
      provider: "fixture",
      modelId: "x",
      wireModelId: "x",
      runtime: "openclaw",
    });
    const other = enqueue(
      state,
      "foreign",
      {
        preparedModelProfile: profile,
      },
      path.join(state.sessionsDir(), "other", "sessions.json"),
    );
    const chosen = enqueue(state, "primary", { preparedModelProfile: profile });
    try {
      expect(chosen.controllerInput?.mailbox).not.toBe(other.controllerInput?.mailbox);
      await patchSuccessfully(modelY);
      expect(chosen.run).toMatchObject(selectionY);
      expect(chosen.run.preparedModelProfile).toBeUndefined();
      expect(other.run).toMatchObject(selectionX);
      expect(other.run.preparedModelProfile).toBe(profile);
    } finally {
      const inputs = [chosen, other].flatMap((source) => source.controllerInput ?? []);
      for (const input of inputs) {
        sessionMailbox.retireSessionControllerInput(input);
      }
      await Promise.all(inputs.map((input) => input.settlement.promise));
    }
  }));

it.each(["standard", null] as const)(
  "refreshes queued Access to %s without changing admitted turns",
  (program) =>
    withState(async (state) => {
      await seedSession("low", initialAccess);
      const finished = createDeferredCore();
      let admittedA: AdmittedFollowupTurn | undefined;
      let failure: { error: unknown } | undefined;
      enqueue(state, "A", initialAccess);
      const b = enqueue(state, "B", initialAccess);
      const c = enqueue(state, "C", initialAccess);
      scheduleFollowupDrain(sessionKey, async (queued) => {
        let turn: AdmittedFollowupTurn | undefined;
        try {
          turn = await admitQueued(state, queued);
          if (queued.prompt === "A") {
            admittedA = turn;
            expect(turn.queued.run).toMatchObject(selectionX);
            await patchSuccessfully({ cyberAccessProgram: program });
            expect(loadSessionEntry(scope)?.cyberAccessProgram).toBe(program ?? undefined);
            expect([turn.queued.run, b.run, c.run].map((run) => run.cyberAccessProgram)).toEqual([
              "daybreak_blue",
              program ?? undefined,
              program ?? undefined,
            ]);
            await patchSuccessfully(effortHigh);
            expect([turn.queued.run, b.run, c.run]).toMatchObject([selectionX, highX, highX]);
            await patchSuccessfully(modelY);
            expect([turn.queued.run, b.run, c.run]).toMatchObject([
              selectionX,
              selectionY,
              selectionY,
            ]);
          } else if (queued.prompt === "B") {
            expect(turn.queued).toMatchObject({ prompt: "B", run: selectionY });
            expect(turn.queued.run.cyberAccessProgram).toBe(program ?? undefined);
            await patchSuccessfully(initialAccess);
            expect(turn.queued.run.cyberAccessProgram).toBe(program ?? undefined);
            await patchSuccessfully(modelZ);
            expect([
              expectDefined(admittedA, "admitted A").queued.run,
              turn.queued.run,
              c.run,
            ]).toMatchObject([selectionX, selectionY, selectionZ]);
          } else {
            expect(turn.queued).toMatchObject({ prompt: "C", run: selectionZ });
            expect(turn.queued.run.cyberAccessProgram).toBe("daybreak_blue");
          }
        } catch (error) {
          failure ??= { error };
        } finally {
          turn?.operation.complete();
          if (queued.prompt === "C") {
            if (failure) {
              finished.reject(failure.error);
            } else {
              finished.resolve();
            }
          }
        }
      });
      await finished.promise;
    }),
);

it.each(["standard", null] as const)(
  "captures Access %s when its claimed source waits for reply admission",
  (program) =>
    withState(async (state) => {
      await seedSession("low", initialAccess);
      const queued = enqueue(state, "waiting for admission", initialAccess);
      const entered = createDeferredCore();
      const release = createDeferredCore();
      const admit = replyAdmission.admitReplyTurn;
      vi.spyOn(replyAdmission, "admitReplyTurn").mockImplementation(async (params) => {
        entered.resolve();
        await release.promise;
        return admit(params);
      });
      const starting = admitQueued(state, queued);
      void starting.catch(entered.reject);
      let turn: AdmittedFollowupTurn | undefined;
      try {
        await entered.promise;
        await patchSuccessfully({ cyberAccessProgram: program });
        expect(queued.run.cyberAccessProgram).toBe(program ?? undefined);
        release.resolve();
        turn = await starting;
        expect(turn.queued.run.cyberAccessProgram).toBe(program ?? undefined);
      } finally {
        release.resolve();
        turn ??= await starting;
        await completeQueuedTurn(queued, turn);
      }
    }),
);

it("changes only effort on a queued fallback route", () =>
  withState(async (state) => {
    await seedSession();
    const queued = enqueue(state, "keep queued route", queuedAccount);
    await patchSuccessfully(effortHigh);
    expect(queued.run).toMatchObject({ ...queuedAccount, thinkLevel: "high" });
  }));

it("keeps the agent's fallback list when the user picks a different model", () =>
  withState(async (state) => {
    const config = structuredClone(cfg);
    config.agents!.entries = {
      main: { model: { primary: "fixture/configured", fallbacks: ["fixture/z"] } },
    };
    await seedSession();
    const queued = enqueue(state, "manual pick", { config });
    await patchSuccessfully(modelY, config);
    expect(resolveModelFallbackOptions(queued.run)).toMatchObject({
      model: "y",
      fallbacksOverride: ["fixture/z"],
    });
  }));

it("keeps a parent request on its pinned model and restores backups for the next direct reply", () =>
  withState(async (state) => {
    const config = structuredClone(cfg);
    config.agents!.entries = {
      main: { model: { primary: "fixture/configured", fallbacks: ["fixture/z"] } },
    };
    await seedSession();
    const queued = enqueue(state, "parent request", { config });
    await patchSuccessfully(modelY, config);
    const child = {
      ...queued.run,
      sessionKey: "agent:main:dashboard:child",
      subagentSpawnLineage: true,
    };
    for (const inputProvenance of [
      { kind: "inter_session", sourceTool: "sessions_spawn", sourceSessionKey: sessionKey },
      { kind: "internal_system" },
    ] as const) {
      expect(resolveModelFallbackOptions({ ...child, inputProvenance })).toMatchObject({
        model: "y",
        modelFallbackAvailability: { kind: "disabled_by_model_override" },
        fallbacksOverride: [],
      });
    }
    expect(
      resolveModelFallbackOptions({ ...child, inputProvenance: { kind: "external_user" } }),
    ).toMatchObject({
      model: "y",
      fallbacksOverride: ["fixture/z"],
    });
  }));

it.each([null, "fixture/configured", "Fixture/configured", "preferred"])(
  "follows the agent default and retains fallbacks after selecting %s",
  (model) =>
    withState(async (state) => {
      const config = structuredClone(cfg);
      config.agents!.defaults!.model = "fixture/x";
      config.agents!.defaults!.models!["fixture/configured"] = { alias: "preferred" };
      config.agents!.entries = {
        main: { model: { primary: "fixture/configured", fallbacks: ["fixture/z"] } },
      };
      await seedSession("high", { modelOverrideSource: "auto" });
      const queued = enqueue(state, "reset", {
        config,
        thinkLevel: "high",
        hasAutoFallbackProvenance: true,
      });
      await patchSuccessfully({ model, thinkingLevel: null }, config);
      const stored = loadSessionEntry(scope);
      expect(stored?.modelOverride).toBeUndefined();
      expect(stored?.providerOverride).toBeUndefined();
      expect(stored?.modelOverrideSource).toBe("default");
      expect(stored?.thinkingLevel).toBeUndefined();
      expect(queued.run).toMatchObject({
        provider: "fixture",
        model: "configured",
        thinkLevel: "medium",
        hasSessionModelOverride: false,
        modelOverrideSource: undefined,
      });
      expect(queued.run.hasAutoFallbackProvenance).toBeUndefined();
      expect(resolveModelFallbackOptions(queued.run).modelFallbackAvailability).toMatchObject({
        kind: "active",
        models: ["fixture/z"],
      });
      config.agents!.entries!.main!.model = "fixture/y";
      expect(resolveSessionModelRef(config, stored, "main")).toEqual({
        provider: "fixture",
        model: "y",
      });
    }),
);

it.each([
  { patch: { thinkingLevel: "not-a-level" }, error: "invalid thinkingLevel" },
  { patch: { model: "fixture/not-allowed", thinkingLevel: "high" }, error: "model not allowed" },
])("does not refresh or persist a rejected $patch patch", ({ patch, error }) =>
  withState(async (state) => {
    await seedSession();
    const queued = enqueue(state, "unchanged");
    const before = loadSessionEntry(scope);
    const response = await patchSession(patch);
    expect(response[0]).toBe(false);
    expect(response[2]?.message).toContain(error);
    expect(loadSessionEntry(scope)).toEqual(before);
    expect(queued.run).toMatchObject(selectionX);
  }),
);

it.each([
  ["/think high", "high", "high"],
  ["/think default", "medium", undefined],
  ["/think invalid", "low", "low"],
] as const)(
  "publishes %s without replacing waiting turns' route or thinking intent",
  (command, expected, stored) =>
    withState(async (state) => {
      await seedSession();
      const route = {
        ...queuedAccount,
        requestedRouteResolution: "resolved" as const,
        autoFallbackPrimaryProbe: {
          provider: "fixture",
          model: "y",
          fallbackProvider: "fixture",
          fallbackModel: "configured",
        },
      };
      const ordinary = enqueue(state, "ordinary", route);
      const explicit = enqueue(state, "explicit low", { ...route, thinkLevelOverride: "low" });
      const defaults = enqueue(state, "explicit default", {
        ...route,
        thinkLevel: "medium",
        thinkLevelOverride: "default",
      });
      const sessionEntry = expectDefined(loadSessionEntry(scope), "session entry");
      const reply = await handleDirectiveOnly({
        cfg,
        agentId: "main",
        sessionKey,
        runtimePolicySessionKey: sessionKey,
        storePath: path.join(state.sessionsDir(), "sessions.json"),
        sessionEntry,
        sessionStore: { [sessionKey]: sessionEntry },
        directives: parseInlineSessionDirectives(command),
        elevatedEnabled: false,
        elevatedAllowed: false,
        defaultProvider: "fixture",
        defaultModel: "configured",
        provider: "fixture",
        model: "x",
        initialModelLabel: "fixture/x",
        formatModelSwitchEvent: (label) => label,
        aliasIndex: { byAlias: new Map(), byKey: new Map() },
        allowedModelKeys: new Set(catalog.map(({ id }) => `fixture/${id}`)),
        allowedModelCatalog: catalog,
        resetModelOverride: false,
        messageProvider: "telegram",
        commandAuthorized: true,
      });
      expect(reply?.text).toContain(
        command === "/think invalid" ? "Unrecognized thinking level" : "Thinking level",
      );
      expect(loadSessionEntry(scope)?.thinkingLevel).toBe(stored);
      expect([ordinary.run, explicit.run, defaults.run]).toMatchObject([
        { ...route, thinkLevel: expected },
        { ...route, thinkLevel: "low", thinkLevelOverride: "low" },
        { ...route, thinkLevel: "medium", thinkLevelOverride: "default" },
      ]);
    }),
);

it.each([
  [effortHigh, highX, effortOff, offX, false],
  [modelY, selectionY, modelZ, selectionZ, true],
  [effortHigh, highX, modelZ, selectionZ, true],
  [
    { cyberAccessProgram: "standard" },
    { ...selectionX, cyberAccessProgram: "standard" },
    { cyberAccessProgram: null },
    { ...selectionX, cyberAccessProgram: undefined },
    false,
  ],
] as const)(
  "binds %j at writer-ordered admission (selection %j, later %j, next %j, probe=%s)",
  (patch, selected, later, next, probe) =>
    withState(async (state) => {
      await seedSession("low", {
        ...initialAccess,
        ...(probe
          ? {
              modelOverride: "configured",
              modelOverrideSource: "auto",
              modelOverrideFallbackOriginProvider: "fixture",
              modelOverrideFallbackOriginModel: "x",
            }
          : {}),
      });
      const b = enqueue(state, "B waiting for settings", {
        ...initialAccess,
        autoFallbackPrimaryProbe: probe
          ? {
              provider: "fixture",
              model: "x",
              fallbackProvider: "fixture",
              fallbackModel: "configured",
            }
          : undefined,
      });
      const c = enqueue(state, "C still waiting", initialAccess);
      const committed = createDeferredCore();
      const releaseRefresh = createDeferredCore();
      const requestingClaim = createDeferredCore();
      const prepareCatalog = catalogPreparation.createSessionPatchCatalogPreparation;
      let held = false;
      vi.spyOn(catalogPreparation, "createSessionPatchCatalogPreparation").mockImplementation(
        (...args) => {
          const owner = prepareCatalog(...args);
          return {
            ...owner,
            available: async (agentId) => {
              const availableCatalog = await owner.available(agentId);
              if (
                !held &&
                (loadSessionEntry(scope)?.thinkingLevel === "high" ||
                  loadSessionEntry(scope)?.cyberAccessProgram === "standard")
              ) {
                held = true;
                committed.resolve();
                await releaseRefresh.promise;
              }
              return availableCatalog;
            },
          };
        },
      );
      const requestClaim = sessionMailbox.claimSessionControllerInput;
      vi.spyOn(sessionMailbox, "claimSessionControllerInput").mockImplementation((queued) => {
        const result = requestClaim(queued);
        requestingClaim.resolve();
        return result;
      });
      const changing = patchSession(patch);
      void changing.catch(committed.reject);
      let starting: ReturnType<typeof admitQueued> | undefined;
      let turn: AdmittedFollowupTurn | undefined;
      try {
        await committed.promise;
        expect(b.run).toMatchObject(selectionX);
        starting = admitQueued(state, b, async () => {
          await patchSuccessfully(later);
        });
        void starting.catch(requestingClaim.reject);
        await requestingClaim.promise;
        expect(expectDefined(b.controllerInput, "queued input").claim).toBeUndefined();
        releaseRefresh.resolve();
        expect((await changing)[0]).toBe(true);
        turn = await starting;
        expect(turn.queued.run).toMatchObject(selected);
        expect(c.run).toMatchObject(next);
        expect(getExistingFollowupQueue(sessionKey)?.lastRun).toMatchObject(next);
      } finally {
        releaseRefresh.resolve();
        await changing;
        turn ??= await starting;
        await completeQueuedTurn(b, turn);
      }
    }),
);

it("persists explicit agent-default and named channel-model patches over a differing channels.modelByChannel wildcard, and clears on model=null", () =>
  withState(async (state) => {
    const discordKey = "agent:main:discord:channel:wildcard-patch";
    const discordScope = { agentId: "main", sessionKey: discordKey };
    const wildcardCfg: OpenClawConfig = {
      ...cfg,
      channels: {
        modelByChannel: {
          discord: { "*": "fixture/y" },
        },
      },
    };
    await upsertSessionEntryCore(discordScope, {
      sessionId: "discord-wildcard-patch",
      updatedAt: 1,
      chatType: "channel",
      groupId: "wildcard-patch",
    });

    const queued: InternalFollowupRun = {
      prompt: "queued discord followup",
      enqueuedAt: 1,
      run: {
        agentId: "main",
        agentDir: state.agentDir("main"),
        sessionId: "discord-wildcard-patch",
        sessionKey: discordKey,
        sessionFile: path.join(state.sessionsDir(), "discord-wildcard-patch.jsonl"),
        workspaceDir: state.workspaceDir,
        config: wildcardCfg,
        ...selectionY,
        hasSessionModelOverride: false,
        timeoutMs: 30_000,
        blockReplyBreak: "message_end",
      },
    };
    expect(enqueueFollowupRun(discordKey, queued, { mode: "followup", debounceMs: 0 })).toBe(true);

    const patchDiscord = async (patch: Record<string, unknown>) => {
      const params = { key: discordKey, ...patch };
      const context = {
        ...createSessionMutationTestContext(wildcardCfg),
        loadGatewayModelCatalogSnapshot: async () =>
          createSessionMutationCatalog(
            wildcardCfg,
            { agentDir: () => "/fixture/agent", workspaceDir: "/fixture/workspace" },
            catalog,
          ),
        getSessionEventSubscriberConnIds: () => new Set(),
        dedupe: new Map(),
      } satisfies GatewayRequestContext;
      const { responses, running } = startSessionMutationRequest("sessions.patch", params, {
        req: { type: "req", id: "discord-wildcard-patch", method: "sessions.patch", params },
        client: null,
        context,
      });
      await running;
      expect(responses).toHaveLength(1);
      return expectDefined(responses[0], "patch response");
    };

    try {
      const [okSetDefault] = await patchDiscord({ model: "fixture/configured" });
      expect(okSetDefault).toBe(true);
      const afterSetDefault = expectDefined(
        loadSessionEntry(discordScope),
        "persisted discord session after selecting agent default",
      );
      expect(afterSetDefault).toMatchObject({
        providerOverride: "fixture",
        modelOverride: "configured",
        modelOverrideSource: "user",
      });
      expect(resolveSessionModelRef(wildcardCfg, afterSetDefault, "main")).toEqual({
        provider: "fixture",
        model: "configured",
      });
      expect(queued.run).toMatchObject({
        provider: "fixture",
        model: "configured",
        hasSessionModelOverride: true,
        modelOverrideSource: "user",
      });

      const [okSetChannel] = await patchDiscord({ model: "fixture/y" });
      expect(okSetChannel).toBe(true);
      const afterSetChannel = expectDefined(
        loadSessionEntry(discordScope),
        "persisted discord session after selecting named channel model",
      );
      expect(afterSetChannel).toMatchObject({
        providerOverride: "fixture",
        modelOverride: "y",
        modelOverrideSource: "user",
      });
      expect(resolveSessionModelRef(wildcardCfg, afterSetChannel, "main")).toEqual({
        provider: "fixture",
        model: "y",
      });
      expect(queued.run).toMatchObject({
        provider: "fixture",
        model: "y",
        hasSessionModelOverride: true,
        modelOverrideSource: "user",
      });

      const [okClear] = await patchDiscord({ model: null });
      expect(okClear).toBe(true);
      const afterClear = expectDefined(loadSessionEntry(discordScope), "cleared discord session");
      expect(afterClear.providerOverride).toBeUndefined();
      expect(afterClear.modelOverride).toBeUndefined();
      expect(afterClear.modelOverrideSource).toBe("default");
      expect(queued.run).toMatchObject({
        provider: "fixture",
        model: "y",
        hasSessionModelOverride: false,
        modelOverrideSource: undefined,
      });
    } finally {
      clearFollowupQueue(discordKey, "reset");
    }
  }));
