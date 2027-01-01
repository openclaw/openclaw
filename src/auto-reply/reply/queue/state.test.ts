import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  apiKey,
  authStore,
  snapshot,
} from "../../../agents/model-catalog-fixtures.test-support.js";
import { recordingMatchesAttempt } from "../../../agents/model-input.js";
import { prepareCandidateModelProfile } from "../../../agents/model-profile-selection.js";
import { createModelRuntimeChoiceOwnerFixture } from "../../../agents/model-runtime-choice.test-support.js";
import * as catalogs from "../../../agents/prepared-model-catalog.js";
import { bindPreparedModelRuntimeAuth } from "../../../agents/prepared-model-runtime-auth.js";
import { makeProviderModelFixture } from "../../../agents/test-helpers/provider-model-fixture.js";
import { makeCronJob } from "../../../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_OCCURRENCE } from "../../../cron/scheduled-occurrence.test-support.js";
import { applySessionModelSelection } from "../../../plugin-sdk/model-session-runtime.js";
import {
  submitSessionControllerInput,
  retireSessionControllerInput,
  reserveSessionControllerSource,
  bindSessionControllerSource,
  sessionControllerMailboxes,
  releaseSessionControllerClaim,
  tryClaimSessionControllerTask,
  type SessionControllerMailbox,
} from "../../../sessions/session-controller.mailbox.js";
import { captureSessionTarget } from "../../../sessions/session-controller.target.js";
import { readUnsentRecording } from "../../../sessions/user-turn-transcript-admission.js";
import { createUserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.js";
import { createTestUserTurnTranscriptTarget } from "../../../sessions/user-turn-transcript.test-support.js";
import { createQueueTestRun } from "../queue.test-helpers.js";
import type { ScheduledSessionAutomation } from "../session-event-contract.js";
import { enqueueFollowupRun } from "./enqueue.js";
import {
  clearFollowupQueue,
  clearRemovedQueuedAuthProfiles,
  getFollowupQueue,
  hasPendingFollowupQueueWork,
  refreshQueuedFollowupSession,
} from "./state.js";
import type { FollowupRun, InternalFollowupRun } from "./types.js";

const QUEUE_KEY = "agent:main:dm:test";

async function clearOwnedQueues() {
  const queues = [...sessionControllerMailboxes()].filter((queue) =>
    queue.owner.aliases.has(QUEUE_KEY),
  );
  for (const queue of queues) {
    const sources = [
      ...queue.entries.flatMap((input) => (input.source ? [input.source] : [])),
      ...queue.summarySources,
    ];
    for (const source of sources.filter((candidate) => !candidate.controllerInput)) {
      const input = reserveSessionControllerSource(queue.key, {
        target: queue.owner.target,
        policy: { mode: queue.mode },
      });
      bindSessionControllerSource(input, source);
    }
    const inputs = [...queue.entries];
    const claim = queue.claim;
    clearFollowupQueue(QUEUE_KEY, "reset", queue);
    if (claim) {
      releaseSessionControllerClaim(claim);
    }
    await Promise.allSettled(
      [...inputs, ...(claim ? [claim] : [])].map((input) => input.settlement.promise),
    );
  }
}
afterEach(clearOwnedQueues);

function makeRun(overrides: Partial<InternalFollowupRun["run"]> = {}): InternalFollowupRun["run"] {
  return createQueueTestRun(
    { prompt: "queued message" },
    {
      agentId: "main",
      sessionId: "session-1",
      sessionKey: QUEUE_KEY,
      config: { session: { store: "/synthetic/queue-state/sessions.sqlite" } },
      provider: "anthropic",
      model: "claude-opus-4-6",
      requestedRouteResolution: "resolved",
      authProfileId: "profile-a",
      authProfileIdSource: "user",
      ...overrides,
    },
  ).run;
}

function makeSource(run = makeRun(), prompt = "queued message"): InternalFollowupRun {
  return { prompt, enqueuedAt: 1, run };
}

function populateRepresentations(
  queue: SessionControllerMailbox,
  overrides: Partial<InternalFollowupRun["run"]> = {},
) {
  const run = () => makeRun(overrides);
  const runs = [run(), run(), run(), run()] as const;
  queue.lastRun = runs[0];
  addSources(queue, makeSource(runs[1]!));
  queue.summarySources.push(makeSource(runs[2]!), makeSource(runs[3]!));
  return runs;
}

function refresh(
  queue: SessionControllerMailbox,
  params: Omit<Parameters<typeof refreshQueuedFollowupSession>[0], "target">,
) {
  refreshQueuedFollowupSession({
    target: expectDefined(queue.owner.target, "captured mailbox target"),
    ...params,
  });
}

it("binds a switched queued recording to the selected account and endpoint", async () => {
  const provider = "fixture";
  const modelId = "voice";
  const model = makeProviderModelFixture<"openai-responses">({
    provider,
    id: modelId,
    api: "openai-responses",
    baseUrl: "https://voice.example.test/v1",
  });
  const config = { plugins: { enabled: false } };
  const catalog = snapshot([{ ...model, input: ["text", "audio"] }]);
  const owner = createModelRuntimeChoiceOwnerFixture(config, () => true, { modelCatalog: catalog });
  const authProfileId = "fixture:chosen";
  bindPreparedModelRuntimeAuth(owner, { store: authStore({ [authProfileId]: apiKey(provider) }) });
  using published = vi.spyOn(catalogs, "getPublishedPreparedModelCatalogOwnerSnapshot");
  published.mockReturnValue(owner);
  const queue = getFollowupQueue(QUEUE_KEY, { mode: "followup" });
  const media = [{ url: "media://inbound/clip.wav", nativeAudio: true as const }];
  const recorder = createUserTurnTranscriptRecorder({
    target: createTestUserTurnTranscriptTarget(),
    message: {
      role: "user",
      content: "listen",
      timestamp: 1,
      __openclaw: { media, chatSendRuntime: { recordingRevision: "previous" } },
    },
  });
  const run = makeRun({ config });
  addSources(queue, { ...makeSource(run), media, userTurnTranscriptRecorder: recorder });
  const sessionEntry = { sessionId: run.sessionId, updatedAt: 1 };
  const selection = await applySessionModelSelection({
    cfg: config,
    agentId: "main",
    sessionKey: QUEUE_KEY,
    sessionEntry,
    sessionStore: { [QUEUE_KEY]: sessionEntry },
    defaultProvider: run.provider,
    defaultModel: run.model,
    modelCatalog: catalog.entries,
    thinkingCatalog: catalog.entries,
    request: { provider, model: modelId, isDefault: false, runtime: { kind: "unchanged" } },
    markLiveSwitchPending: true,
  });
  expect(selection).toMatchObject({ status: "applied", changed: true });
  expect(run).toMatchObject({ provider, model: modelId });
  const attempt = { provider, modelId, model, authProfileId };
  const unchanged = expectDefined(
    readUnsentRecording(recorder),
    "recording after plugin selection",
  );
  expect(await recordingMatchesAttempt(unchanged, attempt, "main")).toBe(false);

  refresh(queue, {
    explicitModelSelection: true,
    nextProvider: provider,
    nextModel: modelId,
    nextAuthProfileId: undefined,
    nextThinking: { agentRuntime: "openclaw", catalog: catalog.entries },
  });
  const recording = expectDefined(readUnsentRecording(recorder), "queued recording");
  expect(await recordingMatchesAttempt(recording, attempt, "main")).toBe(true);
  expect(
    await recordingMatchesAttempt(
      recording,
      { ...attempt, authProfileId: "fixture:other" },
      "main",
    ),
  ).toBe(false);
  expect(
    await recordingMatchesAttempt(
      recording,
      { ...attempt, model: { ...model, baseUrl: "https://other.example.test/v1" } },
      "main",
    ),
  ).toBe(false);

  expect(await recordingMatchesAttempt(recording, attempt, "main", "codex")).toBe(false);
  refresh(queue, {
    explicitModelSelection: true,
    nextProvider: provider,
    nextModel: modelId,
    nextThinking: { agentRuntime: "codex", catalog: catalog.entries },
  });
  const switched = expectDefined(readUnsentRecording(recorder), "queued Codex recording");
  expect(await recordingMatchesAttempt(switched, attempt, "main", "codex")).toBe(true);
  expect(await recordingMatchesAttempt(switched, attempt, "main")).toBe(false);

  refresh(queue, { explicitModelSelection: true, nextModel: "Voice" });
  const missing = expectDefined(readUnsentRecording(recorder), "missing exact model");
  await expect(missing.queuedRevision).resolves.toBeUndefined();
});

it.each(["store", "agent"] as const)(
  "limits profile and session changes to the queue with the requested %s",
  (difference) => {
    const provider = "fixture";
    const model = "old";
    const preparedModelProfile = prepareCandidateModelProfile({
      provider,
      modelId: model,
      wireModelId: model,
      runtime: "openclaw",
    });
    const owner = captureSessionTarget({
      agentId: "main",
      sessionKey: QUEUE_KEY,
      storeScope: "/synthetic/queue-state/owner/sessions.sqlite",
    });
    const other = captureSessionTarget({
      sessionKey: QUEUE_KEY,
      agentId: difference === "agent" ? "other" : owner.agentId,
      storeScope:
        difference === "store" ? "/synthetic/queue-state/other/sessions.sqlite" : owner.storeScope,
    });
    const populate = (target: typeof owner) =>
      populateRepresentations(getFollowupQueue(QUEUE_KEY, { mode: "followup" }, target), {
        provider,
        model,
        preparedModelProfile,
        agentId: expectDefined(target.agentId, "fixture agent"),
        config: { session: { store: target.storeScope } },
      });
    const foreignRuns = populate(other);
    const update = () =>
      refreshQueuedFollowupSession({
        target: owner,
        previousSessionId: "session-1",
        nextSessionId: "session-2",
        nextModel: "new",
      });
    const assertUnchanged = () => {
      for (const run of foreignRuns) {
        expect(run.sessionId).toBe("session-1");
        expect(run.model).toBe(model);
        expect(run.preparedModelProfile).toBe(preparedModelProfile);
      }
    };
    update();
    assertUnchanged();
    const selectedRuns = populate(owner);
    update();
    assertUnchanged();
    for (const run of selectedRuns) {
      expect(run.sessionId).toBe("session-2");
      expect(run.model).toBe("new");
      expect(run.preparedModelProfile).toBeUndefined();
    }
  },
);

it.each(["session", "thinking", "model", "runtime"] as const)(
  "retains only matching prepared profile facts after a queued %s change",
  (change) => {
    const preparedModelProfile = prepareCandidateModelProfile({
      provider: "openai",
      modelId: "gpt-5.4",
      wireModelId: "gpt-5.4",
      runtime: "openclaw",
    });
    const queue = getFollowupQueue(QUEUE_KEY, { mode: "followup" });
    const runs = populateRepresentations(queue, {
      provider: "openai",
      model: "gpt-5.4",
      preparedModelProfile,
    });
    if (change === "session") {
      refresh(queue, { previousSessionId: "session-1", nextSessionId: "session-2" });
    } else if (change === "model") {
      refresh(queue, { nextProvider: "anthropic", nextModel: "claude-sonnet-4-6" });
    } else {
      refresh(queue, {
        nextThinking: {
          level: "high",
          catalog: [{ provider: "openai", id: "gpt-5.4", name: "GPT-5.4", reasoning: true }],
          agentRuntime: change === "runtime" ? "codex" : "openclaw",
        },
      });
    }
    for (const run of runs) {
      expect(run.preparedModelProfile).toBe(
        change === "session" || change === "thinking" ? preparedModelProfile : undefined,
      );
    }
  },
);

it.each([20_000_000_001, undefined])(
  "reuses a queued profile within its size class and clears it for total %s",
  (nextTotal) => {
    const provider = "fixture";
    const model = "model";
    const preparedModelProfile = prepareCandidateModelProfile({
      provider,
      modelId: model,
      wireModelId: model,
      runtime: "openclaw",
      selectedModel: { parameterCount: 2_000_000_000 },
    });
    const queue = getFollowupQueue(QUEUE_KEY, { mode: "followup" });
    const runs = populateRepresentations(queue, { provider, model, preparedModelProfile });
    const update = (parameterCount?: number) =>
      refresh(queue, {
        nextThinking: {
          agentRuntime: "openclaw",
          catalog: [{ provider, id: model, name: "Fixture", parameterCount }],
        },
      });
    update(20_000_000_000);
    for (const run of runs) {
      expect(run.preparedModelProfile).toBe(preparedModelProfile);
    }
    update(nextTotal);
    for (const run of runs) {
      expect(run.preparedModelProfile).toBeUndefined();
    }
  },
);

function thinkingRoute(model: string, level?: string, reasoning = true) {
  return {
    nextProvider: "openai",
    nextModel: model,
    nextThinking: {
      level,
      catalog: reasoningModel(model, model, reasoning),
      agentRuntime: "codex",
    },
  };
}

function retarget(run: Partial<FollowupRun["run"]>, params: Parameters<typeof refresh>[1]) {
  const queue = getFollowupQueue(QUEUE_KEY, { mode: "followup" });
  addSources(queue, makeSource(makeRun(run)));
  refresh(queue, { nextRouteResolution: "resolved", ...params });
  return queue.items[0]?.run;
}

function scheduledAutomation(sessionModelOverrideSource?: "auto" | "user") {
  return {
    occurrence: TEST_SCHEDULED_OCCURRENCE,
    job: makeCronJob({ sessionTarget: `session:${QUEUE_KEY}` }),
    admissionSource: "operator-schedule",
    assertCurrent() {},
    modelFallbackPolicy: {
      useSubagentFallbacks: false,
      inheritDefaultFallbacksForAgentStringModel: false,
      ...(sessionModelOverrideSource ? { sessionModelOverrideSource } : {}),
    },
  } satisfies ScheduledSessionAutomation;
}

const modelThinking = (thinking: string) => ({ params: { thinking } });
const reasoningModel = (id: string, name = id, reasoning = true) => [
  { provider: "openai", id, name, reasoning },
];
const thinkingConfig = {
  agents: {
    defaults: {
      models: {
        "openai/gpt-5.6-sol": modelThinking("high"),
        "openai/gpt-5.6-luna": modelThinking("low"),
      },
    },
  },
};

describe("clearRemovedQueuedAuthProfiles", () => {
  it("releases removed accounts in every queued source without replacing newer choices", () => {
    const queue = getFollowupQueue(QUEUE_KEY, { mode: "followup" });
    const [lastRun, queued, summarized, elided] = populateRepresentations(queue);
    const newer = { ...makeRun(), authProfileId: "profile-b" };
    const otherAgent = { ...makeRun(), agentId: "other" };
    const retainedConfig = otherAgent.config;
    queued.autoFallbackPrimaryProbe = {
      provider: "anthropic",
      model: "primary",
      fallbackProvider: "anthropic",
      fallbackModel: queued.model,
      fallbackAuthProfileId: "profile-a",
      fallbackAuthProfileIdSource: "auto",
    };
    newer.autoFallbackPrimaryProbe = {
      ...queued.autoFallbackPrimaryProbe,
      fallbackAuthProfileId: "profile-b",
    };
    const otherAgentSource = makeSource(otherAgent);
    addSources(queue, makeSource(newer), otherAgentSource);
    const rewrittenConfig = { agents: { entries: { main: { model: "anthropic/model" } } } };

    clearRemovedQueuedAuthProfiles({
      removedByAgent: new Map([["main", new Set(["profile-a"])]]),
      rewriteConfig: () => rewrittenConfig,
    });

    for (const run of [lastRun, queued, summarized, elided]) {
      expect(run.authProfileId).toBeUndefined();
      expect(run.authProfileIdSource).toBeUndefined();
      expect(run.model).toBe("claude-opus-4-6");
      expect(run.config).toBe(rewrittenConfig);
    }
    expect(queued.autoFallbackPrimaryProbe.fallbackAuthProfileId).toBeUndefined();
    expect(queued.autoFallbackPrimaryProbe.fallbackAuthProfileIdSource).toBeUndefined();
    expect(newer.authProfileId).toBe("profile-b");
    expect(newer.authProfileIdSource).toBe("user");
    expect(newer.autoFallbackPrimaryProbe.fallbackAuthProfileId).toBe("profile-b");
    expect(newer.config).toBe(rewrittenConfig);
    expect(otherAgent.authProfileId).toBe("profile-a");
    expect(otherAgent.config).toBe(retainedConfig);
    expect(queue.items).toHaveLength(2);
    expect(otherAgentSource.controllerInput?.mailbox).not.toBe(queue);
    expect(otherAgentSource.controllerInput?.mailbox.items).toEqual([otherAgentSource]);
  });
});

describe("refreshQueuedFollowupSession", () => {
  it.each([
    { name: "clears", admitted: "user" as const, next: undefined },
    { name: "adopts", admitted: undefined, next: "user" as const },
    { name: "follows", admitted: "user" as const, next: "auto" as const },
  ])(
    "$name queued scheduled fallback provenance with the retargeted session selection",
    ({ admitted, next }) => {
      const automation = scheduledAutomation(admitted);
      const run = retarget(
        {
          scheduledAutomation: automation,
          hasSessionModelOverride: admitted !== undefined,
          modelOverrideSource: admitted,
          hasAutoFallbackProvenance: true,
        },
        { nextProvider: "openai", nextModel: "gpt-4o", nextModelOverrideSource: next },
      );

      expect(run).toMatchObject({
        provider: "openai",
        model: "gpt-4o",
        hasSessionModelOverride: next !== undefined,
        modelOverrideSource: next,
      });
      expect(run?.hasAutoFallbackProvenance).toBeUndefined();
      expect(run?.scheduledAutomation?.modelFallbackPolicy).toEqual({
        ...automation.modelFallbackPolicy,
        sessionModelOverrideSource: next,
      });
      expect(run?.scheduledAutomation?.job).toBe(automation.job);
      expect(automation.modelFallbackPolicy).toEqual(
        scheduledAutomation(admitted).modelFallbackPolicy,
      );
    },
  );

  it("keeps queued scheduled fallback provenance through session-only refreshes", () => {
    const automation = scheduledAutomation("user");
    const run = retarget(
      { scheduledAutomation: automation },
      { previousSessionId: "session-1", nextSessionId: "session-2" },
    );
    expect(run?.sessionId).toBe("session-2");
    expect(run?.scheduledAutomation).toBe(automation);
  });

  it.each([
    { requested: "high", stored: "low", expected: ["high", "high", "high"] },
    { requested: "off", stored: "high", expected: ["off", "off", "off"] },
    { requested: "ultra", stored: "off", expected: ["ultra", "ultra", "ultra"] },
    {
      requested: "persistent",
      stored: "off",
      expected: ["persistent", "persistent", "persistent"],
    },
    { requested: undefined, stored: "extra-high", expected: ["xhigh", "xhigh", "xhigh"] },
    { requested: "default", stored: "off", expected: ["high", undefined, "low"] },
    { requested: undefined, stored: "low", expected: ["low", "low", "low"] },
  ] as const)(
    "retains requested thinking $requested across repeated queued model switches",
    ({ requested, stored, expected }) => {
      const queue = getFollowupQueue(QUEUE_KEY, { mode: "followup" });
      const runs = populateRepresentations(queue, {
        config: thinkingConfig,
        thinkLevel: "high",
        thinkLevelOverride: requested,
      });
      for (const [index, model] of ["gpt-5.6-sol", "non-reasoner", "gpt-5.6-luna"].entries()) {
        refresh(queue, {
          ...thinkingRoute(model, stored, index !== 1),
          nextAuthProfileId: undefined,
          nextAuthProfileIdSource: undefined,
        });
        for (const run of runs) {
          expect(run).toMatchObject({
            provider: "openai",
            model,
            authProfileId: undefined,
            authProfileIdSource: undefined,
          });
          expect(run.thinkLevel).toBe(expected[index]);
          expect(run.thinkingExplicit).toBe(expected[index] !== undefined);
          expect(run.thinkLevelOverride).toBe(requested);
          expect(run.thinkingCatalog?.[0]?.id).toBe(model);
        }
      }
    },
  );

  it.each([undefined, "default"] as const)("resets implicit thinking (%s)", (override) => {
    const run = expectDefined(
      retarget(
        { thinkLevel: "ultra", thinkingExplicit: true, thinkLevelOverride: override },
        {
          nextProvider: "openai",
          nextModel: "gpt-5.6-sol",
          nextThinking: {
            agentRuntime: "codex",
            level: override === "default" ? "high" : undefined,
          },
        },
      ),
      "retargeted queued run",
    );

    expect(run.thinkingExplicit).toBe(false);
    expect(run.thinkLevel).toBeUndefined();
  });

  it("preserves the original target for a queued per-turn thinking override across model switches", () => {
    const queue = getFollowupQueue(QUEUE_KEY, { mode: "followup" });
    const runs = populateRepresentations(queue, {
      config: thinkingConfig,
      provider: "openai",
      model: "gpt-5.6-sol",
      thinkLevel: "off",
      thinkingExplicit: true,
      thinkLevelOverride: "off",
    });

    refresh(queue, {
      nextProvider: "acp-antigravity",
      nextModel: "selected",
      nextThinking: { level: "high" },
    });
    for (const run of runs) {
      expect(run.provider).toBe("acp-antigravity");
      expect(run.model).toBe("selected");
      expect(run.thinkLevelOverride).toBe("off");
      expect(run.thinkLevelOverrideTarget).toEqual({
        provider: "openai",
        model: "gpt-5.6-sol",
      });
    }

    refresh(queue, {
      nextProvider: "anthropic",
      nextModel: "claude-opus-4-6",
      nextThinking: { level: "high" },
    });
    for (const run of runs) {
      expect(run.thinkLevelOverrideTarget).toEqual({
        provider: "openai",
        model: "gpt-5.6-sol",
      });
    }
  });
});

describe("getFollowupQueue", () => {
  it.each([
    { mode: "collect", debounceMs: -12, cap: 9.8, dropPolicy: "new" },
    { mode: "steer", cap: 0 },
  ] as const)("normalizes supplied settings and retains omitted/invalid values: %j", (settings) => {
    const queue = getFollowupQueue(QUEUE_KEY, {
      mode: "followup",
      debounceMs: 1000,
      cap: 20,
      dropPolicy: "summarize",
    });
    const updated = getFollowupQueue(QUEUE_KEY, settings);
    expect(updated).toBe(queue);
    expect(updated).toMatchObject(
      settings.mode === "collect"
        ? { mode: "collect", debounceMs: 0, cap: 9, dropPolicy: "new" }
        : { mode: "steer", debounceMs: 1000, cap: 20, dropPolicy: "summarize" },
    );
  });

  it("aborts work owned by a cleared queue", () => {
    const queuedRun = makeSource();
    enqueueFollowupRun(QUEUE_KEY, queuedRun, { mode: "followup" });

    expect(queuedRun.queueAbortSignal?.aborted).toBe(false);
    clearFollowupQueue(QUEUE_KEY, "reset");
    expect(queuedRun.queueAbortSignal?.aborted).toBe(true);
  });
});

describe("hasPendingFollowupQueueWork", () => {
  it("checks separate pending mailboxes within one physical selection", async () => {
    const keys = [QUEUE_KEY, "session-id-only-queue"];
    const selection = captureSessionTarget({
      storeScope: "/synthetic/queue-state/two-mailboxes.sqlite",
      sessionKey: QUEUE_KEY,
      aliases: keys,
      agentId: "main",
    });
    const sources = keys.map((key, index) =>
      makeSource(
        makeRun({
          sessionKey: key,
          sessionId: `independent-incarnation-${index}`,
          config: { session: { store: selection.storeScope } },
        }),
        `Pending input ${index}`,
      ),
    );
    try {
      for (const [index, source] of sources.entries()) {
        expect(
          enqueueFollowupRun(keys[index]!, source, { mode: "followup" }, "none", undefined, false),
        ).toBe(true);
      }
      const [first, second] = sources.map((source) => source.controllerInput);
      if (!first || !second) {
        throw new Error("Expected two accepted queue inputs");
      }
      expect(first.mailbox).not.toBe(second.mailbox);
      expect(hasPendingFollowupQueueWork(keys, selection)).toBe(true);
      retireSessionControllerInput(first);
      await first.settlement.promise;
      expect(hasPendingFollowupQueueWork(keys, selection)).toBe(true);
    } finally {
      const inputs = sources.flatMap((source) => source.controllerInput ?? []);
      for (const input of inputs) {
        retireSessionControllerInput(input);
      }
      await Promise.all(inputs.map((input) => input.settlement.promise));
    }
  });

  it("detects each actionable queued-work representation", async () => {
    const cases = [
      (queue: SessionControllerMailbox) => addSources(queue, makeSource()),
      (queue: SessionControllerMailbox) => {
        const input = submitSessionControllerInput(queue.key, makeSource(), { mode: queue.mode });
        expect(tryClaimSessionControllerTask(input)).toBeDefined();
      },
      (queue: SessionControllerMailbox) => {
        queue.droppedCount = 1;
      },
    ];

    for (const populate of cases) {
      const queue = getFollowupQueue(QUEUE_KEY, { mode: "followup" });
      expect(hasPendingFollowupQueueWork([undefined, "", QUEUE_KEY])).toBe(false);
      populate(queue);
      expect(hasPendingFollowupQueueWork(["", ` ${QUEUE_KEY} `, QUEUE_KEY])).toBe(true);
      await clearOwnedQueues();
    }
  });
});

function addSources(queue: SessionControllerMailbox, ...sources: FollowupRun[]): void {
  for (const source of sources) {
    const input = submitSessionControllerInput(queue.key, source, { mode: queue.mode });
    input.payload = "ready";
    input.phase = "waiting";
  }
}
