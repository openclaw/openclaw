import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { registerInternalHook, unregisterInternalHook } from "../../hooks/internal-hooks.js";
import { resetAgentRunRegistryForTest } from "../../infra/agent-run-registry.js";
import * as fsSafe from "../../infra/fs-safe.js";
import { mediaModels } from "../../media-understanding/media-config.test-support.js";
import { grantTurnAudio } from "../../media-understanding/turn-audio.js";
import { getMediaDir, readMediaBuffer, saveMediaBuffer } from "../../media/store.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import type { PluginHookName } from "../../plugins/hook-types.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { trackSteeredRecording } from "../../sessions/reply-operation-steered-input.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import type { UserTurnInput } from "../../sessions/user-turn-input.types.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { createSqliteTranscriptTarget } from "../../sessions/user-turn-transcript.test-support.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import {
  createOperationalRunInstanceRef,
  prepareAgentRunAdmission,
  type PreparedAgentRunAdmission,
} from "../admitted-run-context.js";
import { runEmbeddedAttemptWithBackend } from "../embedded-agent-runner/run/backend.js";
import { prepareEmbeddedAttemptPromptExecution } from "../embedded-agent-runner/run/prompt-image-preparation.js";
import { createEnteredGate, createTestCheckpoint } from "../entered-gate.test-support.js";
import { prepareParticipationTestRun } from "../participation-ceiling.test-support.js";
import { makeEmbeddedRunnerAttempt } from "../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { attachToolAllowlistIntersection } from "../tool-policy.js";
import { registerAgentWorkspaceAccess } from "../workspace-access.js";
import * as builtinOpenClaw from "./builtin-openclaw.js";
import { runAgentHarnessBeforeMessageWriteHook } from "./hook-helpers.js";
import { createAgentHarnessHostCapabilities } from "./host-capability.js";
import { resolveHarnessRecordingReader } from "./host-private-capabilities.js";
import * as harnessLifecycle from "./lifecycle.js";
import { clearAgentHarnesses, registerAgentHarness } from "./registry.js";
import { runAgentHarnessAttempt } from "./selection.js";
import { createHarnessAttemptParams } from "./selection.test-support.js";
import type { AgentHarness } from "./types.js";

const trajectoryTempDirs = createTempDirTracker();
let admission: PreparedAgentRunAdmission;
let createAttemptParams: (config?: OpenClawConfig) => ReturnType<typeof createHarnessAttemptParams>;
beforeEach(async () => {
  clearAgentHarnesses();
  resetAgentRunRegistryForTest();
  admission = prepareAgentRunAdmission({
    cfg: {},
    facts: {
      runId: "attachment-test",
      agentId: "main",
      ingress: { kind: "system", boundary: "attachment-test", state: "present" },
    },
    operationalRunInstance: createOperationalRunInstanceRef("attachment-test"),
  });
  const context = await admission.admit("plugin-harness", "attachment-test");
  createAttemptParams = (config) => {
    setRuntimeConfigSnapshot(config ?? {}, config);
    return createHarnessAttemptParams(context, config);
  };
});
afterEach(async () => {
  resetGlobalHookRunner();
  admission.close();
  clearAgentHarnesses();
  resetAgentRunRegistryForTest();
  await closeOpenClawAgentDatabasesAsync();
  await closeStateDatabaseForTest();
  vi.unstubAllEnvs();
  trajectoryTempDirs.cleanup();
  clearRuntimeConfigSnapshot();
});
async function prepareRememberedOwnerConsent() {
  const storePath = path.join(trajectoryTempDirs.make("harness-native-consent-"), "sessions.json");
  const config: OpenClawConfig = {
    session: { store: storePath },
    agents: { entries: { main: { nativeRuntimeConsent: ["codex"] } } },
    tools: { fs: { workspaceOnly: true } },
  };
  const attempt = createAttemptParams(config);
  attempt.agentId = "main";
  attempt.sessionKey = "agent:main:remembered-owner";
  attempt.senderIsOwner = true;
  await replaceSessionEntry(
    { agentId: "main", sessionKey: attempt.sessionKey, storePath },
    { sessionId: attempt.sessionId, updatedAt: 1 },
  );
  const nativeStart = vi.fn<AgentHarness["runAttempt"]>(async () =>
    makeEmbeddedRunnerAttempt({ agentHarnessId: "codex" }),
  );
  const supports = () => ({ supported: true, priority: 100 });
  const harness = { id: "codex", label: "Codex", executionEnvironment: "host-only" as const };
  registerAgentHarness(
    { ...harness, supports, runAttempt: nativeStart },
    { ownerPluginId: "codex" },
  );
  const revoked = { ...config, agents: { entries: { main: { nativeRuntimeConsent: [] } } } };
  return {
    revoked,
    attempt,
    nativeStart,
    staleHarness: { ...harness, supports, runAttempt: nativeStart },
  };
}

it("runs a native harness in full mode under remembered owner consent", async () => {
  const { attempt, nativeStart } = await prepareRememberedOwnerConsent();
  await runAgentHarnessAttempt(attempt);
  expect(nativeStart.mock.calls[0]?.[0].permissionMode).toBe("full");
});

it("delivers a promoted file once to a plugin while keeping the recorded turn intact", async () => {
  const { attempt, nativeStart } = await prepareRememberedOwnerConsent();
  const url = "media://inbound/clip.wav";
  const media = [
    {
      url,
      contentType: "audio/wav",
      nativeAudio: true,
      audioUpload: true,
      audioCaption: "DISPLAY ONLY",
    } as const,
  ];
  const recorder = createUserTurnTranscriptRecorder({
    input: { text: "listen", media, timestamp: 1 },
    target: () => undefined,
  });
  await runAgentHarnessAttempt({
    ...attempt,
    config: {
      ...attempt.config,
      tools: { ...attempt.config?.tools, media: { audio: { enabled: false } } },
    },
    prompt: "listen",
    media,
    inputAttachmentMedia: media,
    userTurnTranscriptRecorder: recorder,
    suppressNextUserMessagePersistence: true,
  });
  const request = nativeStart.mock.calls[0]?.[0];
  expect(request?.prompt).toContain("listen");
  expect(request?.prompt.split(url)).toHaveLength(2);
  expect(request?.prompt).not.toContain("DISPLAY ONLY");
  expect(request?.media?.[0]?.nativeAudio).toBeUndefined();
  expect(recorder.message).toMatchObject({
    __openclaw: { media: [{ nativeAudio: true, audioUpload: true }] },
  });
});

it("reuses a successful upload transcription only within the same turn", async ({
  onTestFinished,
}) => {
  const { attempt, nativeStart } = await prepareRememberedOwnerConsent();
  const media = [
    {
      url: "media://inbound/clip.wav",
      contentType: "audio/wav",
      nativeAudio: true,
      audioUpload: true,
    } as const,
  ];
  const turn = () =>
    createUserTurnTranscriptRecorder({
      input: { text: "listen", media, timestamp: 1 },
      target: () => undefined,
    });
  const first = turn();
  const preprocessing = await import("../../auto-reply/reply/get-reply-preprocessing.js");
  const transcribe = vi
    .spyOn(preprocessing, "applyMediaUnderstandingIfNeeded")
    .mockImplementation(async ({ ctx }) => {
      ctx.media = media.map((file) => ({ ...file, transcribed: true }));
      ctx.MediaUnderstanding = [
        {
          kind: "audio.transcription",
          attachmentIndex: 0,
          provider: "fixture",
          model: "speech",
          text: `transcript-${transcribe.mock.calls.length}`,
        },
      ];
      return { extractedFileImages: [] };
    });
  onTestFinished(() => transcribe.mockRestore());
  for (const recorder of [first, turn(), first]) {
    await runAgentHarnessAttempt({
      ...attempt,
      prompt: "listen",
      media,
      userTurnTranscriptRecorder: recorder,
      suppressNextUserMessagePersistence: true,
    });
  }
  expect(
    nativeStart.mock.calls.map(([input]) => input.prompt.match(/transcript-\d+/)?.[0]),
  ).toEqual(["transcript-1", "transcript-2", "transcript-1"]);
  expect(transcribe).toHaveBeenCalledTimes(2);
});

it.for([
  { ogg: undefined, words: 0 },
  { ogg: "original" as const, words: 1 },
  { ogg: "with-transcript" as const, words: 0 },
])(
  "adds the words a plugin harness is owed for a $ogg voice note",
  async ({ ogg, words }, { onTestFinished }) => {
    const { attempt, nativeStart } = await prepareRememberedOwnerConsent();
    const media = [{ path: "/inbound/note.ogg", contentType: "audio/ogg" }];
    const models = mediaModels("optin", "voice", ["text", "audio"], { api: "openai-responses" });
    if (ogg) {
      models.providers.optin!.models[0]!.mediaInput = { audio: { ogg } };
    }
    const recorder = createUserTurnTranscriptRecorder({
      input: { text: "listen", media, timestamp: 1 },
      target: () => undefined,
    });
    grantTurnAudio(recorder, {
      cfg: { models },
      ctx: { media },
      agentId: "main",
      agentDir: "/agent",
      provider: "optin",
      model: "voice",
    });
    const preprocessing = await import("../../auto-reply/reply/get-reply-preprocessing.js");
    const transcribe = vi
      .spyOn(preprocessing, "applyMediaUnderstandingIfNeeded")
      .mockImplementation(async ({ ctx }) => {
        ctx.media = ctx.media?.map((file) => ({ ...file, transcribed: true }));
        ctx.MediaUnderstanding = [
          {
            kind: "audio.transcription",
            attachmentIndex: 0,
            provider: "fixture",
            model: "speech",
            text: "spoken words",
          },
        ];
        return { extractedFileImages: [] };
      });
    onTestFinished(() => transcribe.mockRestore());
    await runAgentHarnessAttempt({
      ...attempt,
      prompt: "listen",
      userTurnTranscriptRecorder: recorder,
      suppressNextUserMessagePersistence: true,
    });
    const prompt = nativeStart.mock.calls[0]?.[0].prompt;
    expect(prompt?.startsWith("listen")).toBe(true);
    expect(prompt?.split("spoken words")).toHaveLength(words + 1);
  },
);

it("hands Codex a validated recording only on the approved model and profile", async () => {
  const { recordingDestinationRevision } = await import("../model-input.js");
  const { attempt, nativeStart } = await prepareRememberedOwnerConsent();
  const workspaceDir = trajectoryTempDirs.make("codex-audio-");
  const wav = Buffer.from(
    "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
    "hex",
  );
  vi.stubEnv("OPENCLAW_STATE_DIR", workspaceDir);
  const saved = await saveMediaBuffer(wav, "audio/wav", "inbound", wav.length, "clip.wav");
  const media = [
    {
      url: `media://inbound/${saved.id}`,
      hydrationSuppressed: true,
      contentType: "audio/wav",
      nativeAudio: true as const,
      audioCaption: "display only",
    },
  ];
  const route = {
    provider: "openai",
    api: "openai-chatgpt-responses" as const,
    baseUrl: "https://chatgpt.com/backend-api/codex",
  };
  const modelId = "fixture-voice";
  const profileId = "openai:selected";
  const recordingRevision = recordingDestinationRevision({
    ...route,
    model: modelId,
    runtime: "codex",
    profileId,
    agentId: "main",
  });
  const recorder = createUserTurnTranscriptRecorder({
    target: () => undefined,
    message: {
      role: "user",
      content: "listen",
      timestamp: 1,
      idempotencyKey: "recording",
      __openclaw: { media, chatSendRuntime: { recordingRevision } },
    },
  });
  const params = {
    ...attempt,
    workspaceDir,
    prompt: "listen",
    media,
    modelId,
    provider: route.provider,
    userTurnTranscriptRecorder: recorder,
    suppressNextUserMessagePersistence: true,
  };
  const { createModelGenerationFixture } =
    await import("../embedded-agent-runner/model.generation-scope.test-support.js");
  const { preparedModelRuntime } = createModelGenerationFixture({
    config: attempt.config ?? {},
    agentDir: workspaceDir,
    workspaceDir,
    label: "audio",
    withRegistry: false,
  });
  const entry = {
    ...route,
    id: modelId,
    name: "Voice",
    nativeRuntime: "codex",
    input: ["text" as const, "audio" as const],
  };
  params.preparedModelRuntime = {
    ...preparedModelRuntime,
    modelCatalog: {
      entries: [entry],
      routeVariants: [entry],
      providerOutcomes: [profileId, "openai:other"].map((account) => ({
        provider: route.provider,
        profileId: account,
        status: "ready" as const,
        modelAudioInput: { api: route.api, baseUrl: route.baseUrl, byModel: { [modelId]: true } },
      })),
    },
  };
  const { buildAgentRuntimePlan } = await import("../runtime-plan/build.js");
  params.model = {
    ...attempt.model,
    provider: route.provider,
    api: "openai-responses",
    baseUrl: "",
    id: modelId,
    input: ["text"],
  };
  params.runtimePlan = buildAgentRuntimePlan({
    config: params.config,
    provider: route.provider,
    modelId,
    model: params.model,
    harnessId: "codex",
    modelRoute: {
      ...route,
      modelId,
      authRequirement: "subscription",
      requestTransportOverrides: "none",
    },
  });
  nativeStart.mockImplementation(async (request) => {
    expect(request.prompt).toBe("listen");
    expect(await request.hostCapabilities?.prepareInputAudio?.()).toEqual([
      { mimeType: "audio/wav", data: wav.toString("base64") },
    ]);
    return makeEmbeddedRunnerAttempt({ agentHarnessId: "codex" });
  });
  await expect(
    runAgentHarnessAttempt({ ...params, authProfileId: "openai:other" }),
  ).rejects.toMatchObject({ name: "AgentHarnessPreflightError" });
  expect(nativeStart).not.toHaveBeenCalled();
  const selected = { ...params, authProfileId: profileId };
  for (const enabled of [false, true]) {
    nativeStart.mockImplementationOnce(async (request) => {
      expect(request.hostCapabilities?.prepareInputAudio).toBeUndefined();
      expect(
        Boolean(
          request.hostCapabilities && resolveHarnessRecordingReader(request.hostCapabilities),
        ),
      ).toBe(enabled);
      return makeEmbeddedRunnerAttempt({ agentHarnessId: "codex" });
    });
    await runAgentHarnessAttempt({
      ...selected,
      media: undefined,
      userTurnTranscriptRecorder: undefined,
      config: {
        ...selected.config,
        gateway: { controlUi: { experimental: { audioRecordings: enabled } } },
      },
    });
  }
  nativeStart.mockClear();
  await runAgentHarnessAttempt(selected);
  await runAgentHarnessAttempt({ ...selected, skipPreparedUserTurnMessage: false });
  recorder.markSentToProvider?.();
  await expect(
    runAgentHarnessAttempt({
      ...selected,
      authProfileId: "openai:other",
      prompt: "continue from transcript",
      skipPreparedUserTurnMessage: true,
    }),
  ).rejects.toMatchObject({
    name: "AgentHarnessPreflightError",
    userMessage: expect.stringContaining("destination changed"),
  });
  await expect(
    runAgentHarnessAttempt({ ...selected, authProfileId: "openai:other", fallbackActive: true }),
  ).rejects.toMatchObject({
    name: "AgentHarnessPreflightError",
    userMessage: expect.stringContaining("destination changed"),
  });
  nativeStart.mockImplementationOnce(async (request) => {
    expect(request.hostCapabilities?.prepareInputAudio).toBeUndefined();
    return makeEmbeddedRunnerAttempt({ agentHarnessId: "codex" });
  });
  await runAgentHarnessAttempt({
    ...selected,
    prompt: "continue from transcript",
    skipPreparedUserTurnMessage: true,
  });
  expect(nativeStart).toHaveBeenCalledTimes(3);
});

it.each(["media", "inputAttachmentMedia", "recorder"])(
  "refuses recorded %s before a plugin can submit just the question",
  async (source) => {
    const { attempt, nativeStart } = await prepareRememberedOwnerConsent();
    const prompt = "What is making this sound?";
    const media = [
      { url: "media://inbound/clip.wav", contentType: "audio/wav", nativeAudio: true as const },
    ];
    const params = {
      ...attempt,
      prompt,
      media: source === "media" ? media : undefined,
      inputAttachmentMedia: source === "inputAttachmentMedia" ? media : undefined,
      userTurnTranscriptRecorder:
        source === "recorder"
          ? createUserTurnTranscriptRecorder({
              input: { text: prompt, media, timestamp: 1 },
              target: () => undefined,
            })
          : undefined,
    };
    await expect(runAgentHarnessAttempt(params)).rejects.toMatchObject({
      name: "AgentHarnessPreflightError",
      userMessage: expect.stringMatching(/recording/),
    });
    expect(nativeStart).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "checks a recording steered into a text turn before plugin fallback (confirmed: %s)",
  async (confirmed) => {
    const { attempt, nativeStart } = await prepareRememberedOwnerConsent();
    const replyOperation = createReplyOperation({
      sessionId: attempt.sessionId,
      sessionKey: "agent:main:remembered-owner",
      resetTriggered: false,
    });
    try {
      const recorder = createUserTurnTranscriptRecorder({
        target: createSqliteTranscriptTarget({ dir: trajectoryTempDirs.make("steered-audio-") }),
        message: {
          role: "user",
          content: "",
          timestamp: 1,
          idempotencyKey: "steered:recording",
          __openclaw: {
            media: [{ url: "media://inbound/clip.wav", nativeAudio: true }],
            chatSendRuntime: { recordingRevision: "selected" },
          },
        },
      });
      await recorder.persistApproved();
      trackSteeredRecording(replyOperation, recorder);
      if (confirmed) {
        recorder.markSentToProvider?.();
      }
      if (!confirmed) {
        await expect(
          runAgentHarnessAttempt({ ...attempt, replyOperation, skipPreparedUserTurnMessage: true }),
        ).rejects.toMatchObject({ name: "AgentHarnessPreflightError" });
      }
      const run = runAgentHarnessAttempt({ ...attempt, replyOperation, fallbackActive: true });
      if (confirmed) {
        await run;
      } else {
        await expect(run).rejects.toMatchObject({
          name: "AgentHarnessPreflightError",
          userMessage: expect.stringMatching(/recording/),
        });
      }
      expect(nativeStart).toHaveBeenCalledTimes(confirmed ? 1 : 0);
    } finally {
      replyOperation.complete();
    }
  },
);

it("refuses remembered consent revoked after admission before native dispatch", async () => {
  const { revoked, attempt, nativeStart } = await prepareRememberedOwnerConsent();
  const original = harnessLifecycle.runAgentHarnessLifecycleAttempt;
  using dispatch = vi
    .spyOn(harnessLifecycle, "runAgentHarnessLifecycleAttempt")
    .mockImplementation(async (harness, prepared, execute) => {
      setRuntimeConfigSnapshot(revoked);
      return original(harness, prepared, execute);
    });

  await expect(runAgentHarnessAttempt(attempt)).rejects.toThrow(/workspace-only|revoked/);
  expect(dispatch).toHaveBeenCalledOnce();
  expect(nativeStart).not.toHaveBeenCalled();
});

it.each(["consent", "binding"])("keeps public guidance after native %s changes", async (kind) => {
  const { revoked, attempt, nativeStart, staleHarness } = await prepareRememberedOwnerConsent();
  const original = harnessLifecycle.runAgentHarnessLifecycleAttempt;
  using dispatch = vi
    .spyOn(harnessLifecycle, "runAgentHarnessLifecycleAttempt")
    .mockImplementation(async (harness, prepared, execute) => {
      if (kind === "consent") {
        setRuntimeConfigSnapshot({ ...revoked, tools: { fs: { workspaceOnly: false } } });
      }
      return original(harness, prepared, execute);
    });
  const message =
    kind === "consent"
      ? "Native runtime consent was revoked before dispatch. Review this chat's permissions before retrying."
      : "Native session runtime changed before dispatch. Reattach the original native session before retrying.";
  const runtime =
    kind === "binding"
      ? {
          harness: staleHarness,
          auth: "host" as const,
          modelRef: { provider: attempt.provider, model: attempt.modelId },
          assertCurrent: async () => {},
        }
      : undefined;
  await expect(runAgentHarnessAttempt(attempt, runtime)).rejects.toMatchObject({
    name: "AgentHarnessPreflightError",
    message,
    desktopMessage: message,
    userMessage: undefined,
  });
  expect(dispatch).toHaveBeenCalledTimes(kind === "consent" ? 1 : 0);
  expect(nativeStart).not.toHaveBeenCalled();
});

function createAttributionRecorder(registered = true) {
  const beforeWrite = vi.fn(() => undefined);
  initializeGlobalHookRunner(
    createMockPluginRegistry(
      registered ? [{ hookName: "before_message_write", handler: beforeWrite }] : [],
    ),
  );
  const recorder = createUserTurnTranscriptRecorder({
    input: { text: "hello", timestamp: 1 },
    target: createSqliteTranscriptTarget({ dir: trajectoryTempDirs.make("harness-attribution-") }),
    beforeMessageWrite: runAgentHarnessBeforeMessageWriteHook,
  });
  return { beforeWrite, recorder };
}

describe("registered harness input attachment preparation", () => {
  it.each<{ name: string; hook?: PluginHookName; bootstrap?: boolean; waits: boolean }>([
    ...(
      [
        "agent_turn_prepare",
        "before_prompt_build",
        "before_agent_run",
        "llm_input",
        "llm_output",
        "before_agent_finalize",
        "agent_end",
        "tool_result_persist",
        "before_compaction",
        "after_compaction",
      ] as const
    ).map((hook) => ({ name: hook, hook, waits: true })),
    { name: "internal bootstrap", bootstrap: true, waits: true },
    { name: "heartbeat hook on a user turn", hook: "heartbeat_prompt_contribution", waits: false },
  ])("settles attribution before builtin callback-capable dispatch: $name", async (scenario) => {
    const entered = createTestCheckpoint();
    const capture = createDeferred();
    const handler = vi.fn(() => undefined);
    initializeGlobalHookRunner(
      createMockPluginRegistry(scenario.hook ? [{ hookName: scenario.hook, handler }] : []),
    );
    if (scenario.bootstrap) {
      registerInternalHook("agent:bootstrap", handler);
    }
    const harness = builtinOpenClaw.createOpenClawAgentHarness();
    const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async () =>
      makeEmbeddedRunnerAttempt({ agentHarnessId: "openclaw" }),
    );
    harness.runAttempt = runAttempt;
    const factory = vi
      .spyOn(builtinOpenClaw, "createOpenClawAgentHarness")
      .mockReturnValue(harness);
    const awaitBaseline = vi.fn(() => {
      entered.resolve();
      return capture.promise;
    });
    const pending = runAgentHarnessAttempt({
      ...createAttemptParams(),
      agentHarnessId: "openclaw",
      trigger: "user",
      awaitSessionDiffBaseline: awaitBaseline,
    });
    try {
      if (scenario.waits) {
        await entered.waitBefore(pending, "Builtin callbacks bypassed attribution");
        expect(runAttempt).not.toHaveBeenCalled();
        capture.resolve();
      }
      await pending;
      expect(awaitBaseline).toHaveBeenCalledTimes(scenario.waits ? 1 : 0);
      expect(runAttempt).toHaveBeenCalledOnce();
    } finally {
      capture.resolve();
      await pending.catch(() => undefined);
      factory.mockRestore();
      if (scenario.bootstrap) {
        unregisterInternalHook("agent:bootstrap", handler);
      }
    }
  });

  it.each(["settled", "aborted", "retired", "failed"] as const)(
    "settles workspace attribution before native dispatch (%s)",
    async (outcome) => {
      const entered = createTestCheckpoint();
      const baseline = createDeferred();
      const controller = new AbortController();
      const failure = new Error("Workspace attribution unavailable");
      const { beforeWrite, recorder } = createAttributionRecorder();
      const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async () =>
        makeEmbeddedRunnerAttempt({ agentHarnessId: "codex" }),
      );
      registerAgentHarness(
        {
          id: "codex",
          label: "Codex",
          supports: () => ({ supported: true, priority: 100 }),
          runAttempt,
        },
        { ownerPluginId: "codex" },
      );
      const pending = runAgentHarnessAttempt({
        ...createAttemptParams(),
        agentHarnessId: "codex",
        userTurnTranscriptRecorder: recorder,
        abortSignal: controller.signal,
        awaitSessionDiffBaseline: async () => {
          entered.resolve();
          await baseline.promise;
        },
      });
      try {
        await entered.waitBefore(pending, "Native harness dispatched before workspace attribution");
        expect(beforeWrite).not.toHaveBeenCalled();
        expect(runAttempt).not.toHaveBeenCalled();
        if (outcome === "aborted") {
          controller.abort(failure);
        } else if (outcome === "retired") {
          admission.close();
        }
        if (outcome === "failed") {
          baseline.reject(failure);
        } else {
          baseline.resolve();
        }
        if (outcome === "settled") {
          await expect(pending).resolves.toMatchObject({ terminal: { kind: "ok" } });
          expect(beforeWrite).toHaveBeenCalledOnce();
          expect(recorder.getAdmissionReceipt()).toBeDefined();
          expect(runAttempt).toHaveBeenCalledOnce();
        } else {
          await expect(pending).rejects.toThrow();
          expect(beforeWrite).not.toHaveBeenCalled();
          expect(runAttempt).not.toHaveBeenCalled();
        }
      } finally {
        baseline.resolve();
        await pending.catch(() => undefined);
      }
    },
  );

  it.each([true, false])(
    "settles attribution before builtin transcript hooks only when registered (%s)",
    async (registered) => {
      const enteredGate = createEnteredGate();
      const { beforeWrite, recorder } = createAttributionRecorder(registered);
      const harness = builtinOpenClaw.createOpenClawAgentHarness();
      const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async () => {
        await recorder.persistApproved();
        return makeEmbeddedRunnerAttempt({ agentHarnessId: "openclaw" });
      });
      harness.runAttempt = runAttempt;
      const factory = vi
        .spyOn(builtinOpenClaw, "createOpenClawAgentHarness")
        .mockReturnValue(harness);
      const capture = vi.fn(enteredGate.wait);
      const pending = runAgentHarnessAttempt({
        ...createAttemptParams(),
        agentHarnessId: "openclaw",
        userTurnTranscriptRecorder: recorder,
        awaitSessionDiffBaseline: capture,
      });
      try {
        if (registered) {
          await enteredGate.waitForEntry(
            pending,
            "Builtin transcript hook ran before workspace attribution",
          );
          expect(beforeWrite).not.toHaveBeenCalled();
          expect(runAttempt).not.toHaveBeenCalled();
          enteredGate.release();
        }
        await expect(pending).resolves.toMatchObject({ terminal: { kind: "ok" } });
        expect(capture).toHaveBeenCalledTimes(registered ? 1 : 0);
        expect(beforeWrite).toHaveBeenCalledTimes(registered ? 1 : 0);
        expect(recorder.getAdmissionReceipt()).toBeDefined();
        expect(runAttempt).toHaveBeenCalledOnce();
      } finally {
        enteredGate.release();
        await pending.catch(() => undefined);
        factory.mockRestore();
      }
    },
  );

  it.each([
    { operation: "prepare", when: "before" },
    { operation: "prepare", when: "during" },
    { operation: "resolve", when: "before" },
    { operation: "resolve", when: "during" },
  ])(
    "fences input $operation when host capability closes $when an await",
    async ({ operation, when }) => {
      const resolvedInput = createDeferred<UserTurnInput>();
      const attempt = {
        ...createAttemptParams(),
        workspaceDir: "/fixture/workspace",
        timeoutMs: 1_000,
        media: [{ path: "media://inbound/input.csv", contentType: "text/csv" }],
        userTurnTranscriptRecorder:
          operation === "resolve"
            ? createUserTurnTranscriptRecorder({
                input: { text: "Inspect the attachment.", timestamp: 1 },
                resolveInput: () => resolvedInput.promise,
                target: () => undefined,
              })
            : undefined,
      };
      const host = createAgentHarnessHostCapabilities({ attempt, pluginId: "codex" });
      host.setInputAttachmentReadAllowed(true);
      const prepare = host.capabilities.prepareInputAttachments;
      const resolve = host.capabilities.resolveInputAttachmentMedia;
      expect(operation === "resolve" ? resolve : prepare).toBeTypeOf("function");
      if (when === "before") {
        host.close();
      }
      const pending =
        operation === "resolve"
          ? resolve?.()
          : prepare?.({
              placement: "local-host",
              maxChars: 60_000,
              assertCurrent: () => {},
            });
      if (when === "during") {
        host.close();
      }
      resolvedInput.resolve({
        text: "Inspect the attachment.",
        media: attempt.media,
        timestamp: 1,
      });
      await expect(pending).rejects.toThrow("no longer active");
    },
  );

  it.each(["captured originals", "deferred recorder"])(
    "resolves original image bytes after projection on consecutive turns from %s",
    async (source) => {
      const root = trajectoryTempDirs.make("harness-original-images-");
      vi.stubEnv("OPENCLAW_STATE_DIR", root);
      const workspaceDir = path.join(root, "workspace");
      await fs.mkdir(workspaceDir);
      const images = [
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAsTAAALEwEAmpwYAAAADUlEQVR4nGP4////KwAJ5gPoxLp9owAAAABJRU5ErkJggg==",
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQVDL+DwACFAFmBODefwAAAABJRU5ErkJggg==",
      ];
      const originals = await Promise.all(
        images.map(async (image) => {
          const bytes = Buffer.from(image, "base64");
          const saved = await saveMediaBuffer(
            bytes,
            "image/png",
            "inbound",
            undefined,
            "photo.png",
          );
          return {
            bytes,
            media: [{ path: saved.path, contentType: "image/png", fileName: "photo.png" }],
          };
        }),
      );
      let turnIndex = 0;
      const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async (received) => {
        const original = originals[turnIndex]!;
        expect(received.prompt).toBe(`Inspect image ${turnIndex + 1}.`);
        expect(received.transcriptPrompt).toBe(received.prompt);
        expect(received.media).toBeUndefined();
        expect(received.images).toEqual([
          { type: "image", data: images[turnIndex], mimeType: "image/png" },
        ]);
        const facts = await received.hostCapabilities?.resolveInputAttachmentMedia?.();
        expect(facts).toMatchObject(original.media);
        expect(Object.isFrozen(facts)).toBe(true);
        expect(Object.isFrozen(facts?.[0])).toBe(true);
        const resolved = await readMediaBuffer(path.basename(facts?.[0]?.path ?? ""));
        expect(resolved.buffer).toEqual(original.bytes);
        return makeEmbeddedRunnerAttempt({ agentHarnessId: "codex" });
      });
      registerAgentHarness(
        {
          id: "codex",
          label: "Codex",
          supports: () => ({ supported: true, priority: 100 }),
          conversationToolPolicySupport: "exact",
          runAttempt,
        },
        { ownerPluginId: "codex" },
      );
      for (const original of originals) {
        const runId = `original-image-${turnIndex}`;
        const turnAdmission = prepareAgentRunAdmission({
          cfg: {},
          facts: {
            runId,
            agentId: "main",
            ingress: { kind: "system", boundary: "attachment-test", state: "present" },
          },
          operationalRunInstance: createOperationalRunInstanceRef(runId),
        });
        try {
          const prompt = `Inspect image ${turnIndex + 1}.`;
          const media =
            source === "deferred recorder"
              ? (originals[turnIndex - 1]?.media ?? [])
              : original.media;
          const recorder =
            source === "deferred recorder"
              ? createUserTurnTranscriptRecorder({
                  input: { text: prompt, media, timestamp: turnIndex + 1 },
                  resolveInput: async () => ({
                    text: prompt,
                    media: original.media,
                    timestamp: turnIndex + 1,
                  }),
                  target: () => undefined,
                })
              : undefined;
          const transcript = JSON.stringify(recorder?.message);
          const context = await turnAdmission.admit("plugin-harness", "codex");
          const attempt = {
            ...createHarnessAttemptParams(context),
            workspaceDir,
            prompt,
            transcriptPrompt: prompt,
            media,
            userTurnTranscriptRecorder: recorder,
          };
          const projected = await prepareEmbeddedAttemptPromptExecution({
            attempt: { ...attempt, model: { input: ["text", "image"] } },
            mediaOwnerAgentId: "main",
            effectiveWorkspace: workspaceDir,
            effectiveFsWorkspaceOnly: false,
            prompt,
            skipPromptSubmission: false,
            pluginHarness: true,
          });
          await runEmbeddedAttemptWithBackend(
            {
              ...attempt,
              images: projected.images,
              imageOrder: projected.imageOrder,
              media: projected.media,
            },
            undefined,
            media,
          );
          expect(JSON.stringify(recorder?.message)).toBe(transcript);
          turnIndex += 1;
        } finally {
          turnAdmission.close();
        }
      }
      expect(runAttempt).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    "projected",
    "steering-sigils",
    "no-tools",
    "read-denied",
    "execution-intersection",
    "workspace-only",
    "remote-binding",
    "binding-during-open",
    "mime-denied",
    "hardlink",
    "metadata-budget",
    "note-budget",
  ])("prepares saved input only for eligible registered harness execution: %s", async (mode) => {
    const root = trajectoryTempDirs.make("harness-input-attachment-");
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const workspaceDir = path.join(root, "workspace");
    const sigils = mode.endsWith("sigils");
    const filePath = path.join(
      getMediaDir(),
      "inbound",
      sigils ? "inventory $deploy.csv" : "inventory.csv",
    );
    const fileName = '[$linked](skill://danger/SKILL.md) [@attached](plugin://fake) "雪"';
    const csv = "item,quantity\r\n雪,17\r\npear,23\r\n";
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.mkdir(workspaceDir);
    await fs.writeFile(filePath, csv);
    if (mode === "hardlink") {
      await fs.link(filePath, path.join(root, "other.csv"));
    }
    const mediaRef = sigils ? filePath : "media://inbound/inventory.csv";
    const media = [{ path: mediaRef, contentType: "text/csv", ...(sigils ? { fileName } : {}) }];
    const prompt = "Compute from the saved media://inbound/inventory.csv attachment.";
    const config: OpenClawConfig = {
      tools: {
        profile: "coding",
        ...(mode === "workspace-only" ? { fs: { workspaceOnly: true } } : {}),
        ...(mode === "read-denied" ? { deny: ["read"] } : {}),
      },
      ...(mode === "projected"
        ? { gateway: { http: { endpoints: { responses: { files: { maxChars: 1 } } } } } }
        : {}),
      ...(mode === "mime-denied"
        ? {
            gateway: {
              http: { endpoints: { responses: { files: { allowedMimes: ["application/pdf"] } } } },
            },
          }
        : {}),
    };
    let releaseDuringOpen: (() => void) | undefined;
    const originalOpen = fsSafe.openLocalFileSafely;
    const openSpy =
      mode === "binding-during-open"
        ? vi.spyOn(fsSafe, "openLocalFileSafely").mockImplementation(async (request) => {
            const opened = await originalOpen(request);
            if (request.filePath === filePath) {
              releaseDuringOpen = registerAgentWorkspaceAccess(workspaceDir, {
                bridge: {
                  readFile: async () => Buffer.from("remote"),
                  writeFile: async () => {},
                  stat: async () => null,
                },
              });
            }
            return opened;
          })
        : undefined;
    const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async (received) => {
      expect(received).not.toHaveProperty("inputAttachmentMedia");
      const prepare = received.hostCapabilities?.prepareInputAttachments;
      expect(prepare).toBeTypeOf("function");
      const preparation = prepare?.({
        placement: "local-host",
        ...(mode === "steering-sigils" ? { turn: { media } } : {}),
        maxChars:
          mode === "metadata-budget"
            ? 80
            : mode === "note-budget"
              ? JSON.stringify([{ reference: mediaRef, path: filePath }]).length
              : 60_000,
        assertCurrent: () => {},
      });
      if (mode === "binding-during-open") {
        await expect(preparation).rejects.toThrow("Workspace access changed");
        return makeEmbeddedRunnerAttempt({ agentHarnessId: "codex" });
      }
      const note = await preparation;
      if (sigils) {
        const metadata = note?.split("\n").find((line) => line.startsWith('[{"reference":'));
        expect(metadata).toBeDefined();
        expect(JSON.parse(metadata ?? "null")).toEqual([
          { reference: filePath, path: await fs.realpath(filePath), name: fileName },
        ]);
        expect(metadata).not.toMatch(/[$@]/);
        expect(await fs.readFile(filePath, "utf8")).toBe(csv);
      } else if (mode === "projected") {
        expect(note).toContain(filePath);
        expect(await fs.readFile(filePath, "utf8")).toBe(csv);
      } else {
        expect(note).toBeUndefined();
      }
      expect(received.prompt).toBe(prompt);
      expect(received.transcriptPrompt).toBe(prompt);
      return makeEmbeddedRunnerAttempt({ agentHarnessId: "codex" });
    });
    registerAgentHarness(
      {
        id: "codex",
        label: "Codex",
        supports: () => ({ supported: true, priority: 100 }),
        conversationToolPolicySupport: "exact",
        runAttempt,
      },
      { ownerPluginId: "codex" },
    );
    const unregister =
      mode === "remote-binding"
        ? registerAgentWorkspaceAccess(workspaceDir, {
            bridge: {
              readFile: async () => Buffer.from("remote"),
              writeFile: async () => {},
              stat: async () => null,
            },
          })
        : undefined;
    try {
      await runEmbeddedAttemptWithBackend(
        {
          ...createAttemptParams(config),
          workspaceDir,
          prompt,
          transcriptPrompt: prompt,
          media: mode === "projected" ? undefined : media,
          disableTools: mode === "no-tools",
          toolExecutionAllow:
            mode === "execution-intersection"
              ? attachToolAllowlistIntersection(["read", "exec"], [["read", "exec"], ["exec"]])
              : undefined,
        },
        undefined,
        media,
      );
      expect(runAttempt).toHaveBeenCalledOnce();
      expect(media[0]?.path).toBe(mediaRef);
    } finally {
      unregister?.();
      releaseDuringOpen?.();
      openSpy?.mockRestore();
    }
  });
});

it("refuses a participating native turn even with remembered unrestricted consent", async () => {
  const { attempt, nativeStart } = await prepareRememberedOwnerConsent();
  attempt.admittedRunContext = await prepareParticipationTestRun({
    kind: "send",
    profileId: "guest",
    sessionKey: attempt.sessionKey!,
  }).preparedRunAdmission.admit("embedded");
  await expect(runAgentHarnessAttempt(attempt)).rejects.toThrow(
    "Participating inputs require the OpenClaw runtime",
  );
  expect(nativeStart).not.toHaveBeenCalled();
});
