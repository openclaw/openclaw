import fs from "node:fs/promises";
import path from "node:path";
import { assert, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { forkCliSessionBindings } from "../../config/sessions/cli-session-binding.js";
import {
  forkSessionFromParentTranscript,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import { appendInjectedAssistantMessageToTranscript } from "../../gateway/server-methods/chat-transcript-inject.js";
import { saveMediaBuffer } from "../../media/store.js";
import type { CliBackendExecuteContext } from "../../plugins/cli-backend.types.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { STOPPED_PARTIAL_MODEL_TAG } from "../../shared/transcript-only-openclaw-assistant.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { rememberCliForkRequester, readLiveCliForkRequester } from "../cli-fork-requester.js";
import { requireArgAfter } from "../cli-runner.test-helpers.js";
import { persistCliCompactionCheckpoint } from "../cli-session-store.js";
import { FailoverError } from "../failover-error.js";
import { SessionManager } from "../sessions/session-manager.js";
import { runCliRecovery } from "./cli-run-recovery.js";
import { persistCliAssistantTranscript } from "./cli-run-transcript.js";
import {
  closePluginTestAdmissions,
  createExecution,
  SUCCESS_RESULT,
} from "./execute-plugin.test-support.js";
import { executePreparedCliRun } from "./execute.js";
import { selectCliForkImages } from "./helpers.js";
import { buildCliCurrentPrompt } from "./prompt-context.js";
import { loadCliSessionPromptContext, prepareCliSessionHistoryInput } from "./session-history.js";

const directive = "Report the final row.";
const openingRequest = "Inspect the table. ".padEnd(3_000 - directive.length, "x") + directive;

it.for([
  { split: 2, missing: false, anchored: false },
  { split: 1, missing: false, anchored: false },
  { split: 2, missing: true, anchored: false },
  { split: 2, missing: false, anchored: true },
])(
  "maps surviving fork images to their original messages: %j",
  async ({ split, missing, anchored }, { onTestFinished }) => {
    const dir = useSessionStoreTempDirs(onTestFinished, "openclaw-fork-images-").make();
    vi.stubEnv("OPENCLAW_STATE_DIR", dir);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    onTestFinished(closePluginTestAdmissions);
    const { context } = await createExecution({ config: {}, timeoutMs: 60_000 });
    const originalCaption =
      anchored || missing
        ? "Original screenshots ".padEnd(80_000, "x") + " Use the final row."
        : "Original screenshots";
    const maxHistoryChars = 64_000;
    const run = context.params.admittedRunContext.operationalRunInstance;
    const parent = {
      agentId: "main",
      sessionKey: "agent:main:parent",
      sessionId: "parent",
      storePath: path.join(dir, "openclaw-agent.sqlite"),
    };
    const native = { sessionId: "native-parent", resumeCheckpointId: "checkpoint" };
    const parentEntry = {
      sessionId: parent.sessionId,
      updatedAt: 1,
      cliSessionBindings: { "claude-cli": native },
    };
    await upsertSessionEntryCore(parent, parentEntry);
    await persistCliAssistantTranscript({
      runParams: { ...context.params, ...parent, persistAssistantTranscript: true },
      text: "checkpoint",
      modelId: "sonnet",
      stopReason: "stop",
      nativeIdentity: { cliSessionId: native.sessionId, externalId: native.resumeCheckpointId },
    });
    const images = await Promise.all(
      [
        { r: 255, g: 0, b: 0 },
        { r: 0, g: 255, b: 0 },
        { r: 0, g: 0, b: 255 },
      ].map(async (color) => {
        const png = createSolidPngBuffer(1, 1, color);
        return Object.assign(await saveMediaBuffer(png, "image/png"), {
          data: png.toString("base64"),
        });
      }),
    );
    const append = (text: string, selected: typeof images, steer = false) => {
      const message = {
        ...makeUserMessage(text, Date.now()),
        __openclaw: {
          ...(steer ? { steerTargetRunId: run.runId } : {}),
          media: selected.map(({ id }) => ({
            kind: "image" as const,
            url: `media://inbound/${id}`,
          })),
          mediaImageLayout: {
            slots: selected.map((_, factIndex) => ({ kind: "inline" as const, factIndex })),
          },
        },
      };
      return SessionManager.appendMessageToTranscriptAsync(parent, message);
    };
    const opener = await append(originalCaption, images.slice(0, split));
    await append("Use these instead", images.slice(split), true);
    const sessionKey = "agent:main:fork";
    const fork = await forkSessionFromParentTranscript({
      ...parent,
      parentEntry,
      parentSessionKey: parent.sessionKey,
      sessionKey,
    });
    assert(fork.status === "created");
    const target = { ...parent, sessionKey, sessionId: fork.transcript.sessionId };
    const binding = forkCliSessionBindings(parentEntry, () => true)?.["claude-cli"];
    assert(binding?.forkNextResume);
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
    if (missing) {
      await fs.unlink(images[1]!.path);
    }
    const sessionManager = anchored ? await SessionManager.openAsync(target) : undefined;
    const load = (nativeSessionId?: string) =>
      loadCliSessionPromptContext({
        sessionManager,
        ...context.params,
        ...target,
        sessionTarget: target,
        nativeSessionId,
        cliSessionBinding: binding,
        rawTranscriptReseedReason: "message-policy",
        allowRawTranscriptReseed: true,
        maxHistoryChars,
        forkRequesterUserEntryId: opener,
        liveForkRequester: { runId: run.runId },
        forkImageInput: { workspaceDir: dir },
        userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
          target: { ...target, sessionEntry: undefined },
          input: { text: "Review the correction" },
        }),
      });
    const applyHistory = async (history: Awaited<ReturnType<typeof load>>) =>
      Object.assign(
        context,
        history,
        await prepareCliSessionHistoryInput({
          messages: history.reseedMessages,
          prompt: context.params.prompt,
          workspaceDir: dir,
          maxHistoryChars,
        }),
      );
    const history = await load();
    const execute = vi.fn(async function* (_request: CliBackendExecuteContext) {
      yield SUCCESS_RESULT;
    });
    context.executionTarget = { kind: "plugin", execute };
    context.backendResolved.bundleMcp = false;
    context.reusableCliSession = { mode: "none" };
    await applyHistory(history);
    await executePreparedCliRun(context, undefined, {
      forkImages: selectCliForkImages(context.params.prompt, [], history.forkImages ?? []),
    });
    const request = execute.mock.lastCall?.[0];
    assert(request);
    const expectOnce = (input: CliBackendExecuteContext | undefined, keepTail = anchored) => {
      assert(input);
      const all = [
        input.prompt,
        input.promptContext?.prependContext,
        input.promptContext?.appendContext,
      ].join("\n");
      for (const caption of [
        keepTail ? "Use the final row." : "Original screenshots",
        "Use these instead",
      ]) {
        expect(all.split(caption)).toHaveLength(2);
      }
    };
    expectOnce(request);
    const captions: unknown = JSON.parse(
      request.promptContext?.prependContext?.split("```json\n")[1]?.split("\n```")[0] ?? "null",
    );
    if (!anchored) {
      assert(Array.isArray(captions));
      const captionChars = captions.reduce((sum: number, caption: unknown) => {
        assert(
          caption &&
            typeof caption === "object" &&
            "content" in caption &&
            typeof caption.content === "string",
        );
        return sum + caption.content.length;
      }, 0);
      expect(captionChars).toBeLessThanOrEqual(12 * 1024);
    }
    expect(captions).toMatchObject([
      {
        content: expect.stringContaining(anchored ? "Use the final row." : "Original screenshots"),
        images: split === 2 ? [1, 2] : [1],
      },
      { content: "Use these instead", images: split === 2 ? [3] : [2, 3] },
    ]);
    expect(request.promptContext?.appendContext).toContain(
      `Attached screenshots in order: ${missing ? "1, 3" : "1, 2, 3"}.`,
    );
    expect(request.images?.map(({ data }) => data)).toEqual(
      images.filter((_, index) => !missing || index !== 1).map(({ data }) => data),
    );
    if (missing) {
      await Promise.all([fs.unlink(images[0]!.path), fs.unlink(images[2]!.path)]);
      await applyHistory(await load());
      await executePreparedCliRun(context, undefined, { forkImages: context.forkImages });
      expect(execute.mock.lastCall?.[0].promptContext?.appendContext).toContain(
        "Attached screenshots in order: none. Other numbered screenshots are unavailable.",
      );
      await applyHistory(await load(binding.sessionId));
      context.reusableCliSession = { mode: "reuse", sessionId: binding.sessionId };
      context.params.forkCliSessionOnResume = true;
      await runCliRecovery({
        context,
        executeAttempt: async (sessionId, options) => {
          if (sessionId) {
            throw new FailoverError("cannot resume fork", { reason: "session_expired" });
          }
          return executePreparedCliRun(context, undefined, {
            ...options,
            forkImages: context.forkImages,
          });
        },
        finishAttempt: async () => ({ meta: { durationMs: 0 } }),
      });
      expectOnce(execute.mock.lastCall?.[0], true);
      expect(execute.mock.lastCall?.[0].promptContext?.appendContext).toContain(
        "Attached screenshots in order: none. Other numbered screenshots are unavailable.",
      );
      context.reusableCliSession = { mode: "none" };
      context.params.forkCliSessionOnResume = false;
      Object.assign(
        context,
        await prepareCliSessionHistoryInput({
          workspaceDir: dir,
          prompt: "Review the screenshots",
          messages: [
            {
              role: "user",
              content: "Original screenshots",
              images: images.map(({ id }, slot) => ({
                kind: "image",
                url: `media://inbound/${id}`,
                slot,
              })),
            },
          ],
        }),
      );
      context.params.controlOperation = "fork";
      await executePreparedCliRun(context);
      expect(execute.mock.lastCall?.[0].promptContext?.appendContext).toContain(
        "Attached screenshots in order: none. Other numbered screenshots are unavailable.",
      );
    }
  },
);

function expectOpeningRequest(request: CliBackendExecuteContext | undefined) {
  assert(request);
  const input = [
    request.prompt,
    request.promptContext?.prependContext,
    request.promptContext?.appendContext,
  ].join("\n");
  expect(input.split("Inspect the table.")).toHaveLength(2);
  expect(input.split(directive)).toHaveLength(2);
  expect(input).toContain(openingRequest);
}

const forkAt = it.for([
  "reply",
  "reply with caption",
  "compaction summary",
  "summary at reset",
] as const);

forkAt("replays the stopped turn after a pinned %s", async (scenario, { onTestFinished }) => {
  const captioned = scenario === "reply with caption";
  const checkpoint = captioned ? "reply" : scenario;
  const dir = useSessionStoreTempDirs(onTestFinished, "openclaw-fork-history-").make();
  vi.stubEnv("OPENCLAW_STATE_DIR", dir);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const { context } = await createExecution({
    config: {},
    timeoutMs: 60_000,
    resumeArgs: ["--resume", "{sessionId}"],
  });
  onTestFinished(closePluginTestAdmissions);
  const native = { sessionId: "native-parent", resumeCheckpointId: "completed-checkpoint" };
  const parent = {
    agentId: "main",
    sessionKey: "agent:main:parent",
    sessionId: "parent",
    storePath: path.join(dir, "openclaw-agent.sqlite"),
  };
  let parentEntry: InternalSessionEntry = {
    sessionId: parent.sessionId,
    updatedAt: 1,
    cliSessionBindings: { "claude-cli": native },
  };
  await upsertSessionEntryCore(parent, parentEntry);
  const appendUser = (text: string, idempotencyKey?: string) => {
    const message = { ...makeUserMessage(text, Date.now()), idempotencyKey };
    return SessionManager.appendMessageToTranscriptAsync(parent, message);
  };
  await appendUser("already at checkpoint");
  const seed = await persistCliAssistantTranscript({
    runParams: { ...context.params, ...parent, persistAssistantTranscript: true },
    text: "saved anchor",
    modelId: "sonnet",
    stopReason: "stop",
    nativeIdentity: { cliSessionId: native.sessionId, externalId: native.resumeCheckpointId },
  });
  assert(seed.owned);
  if (checkpoint !== "reply") {
    await appendUser("before compaction", "old-stop:user");
    const before = await appendInjectedAssistantMessageToTranscript({
      ...parent,
      message: "old stopped reply",
      abortMeta: { aborted: true, origin: "rpc", runId: "old-stop" },
    });
    assert(before.ok);
    if (checkpoint === "summary at reset") {
      const manager = await SessionManager.openAsync(parent);
      await manager.appendResetBoundaryAsync("reset");
    }
    await persistCliCompactionCheckpoint({
      ...parent,
      provider: "claude-cli",
      expectedSession: parentEntry,
      binding: { ...native, resumeCheckpointId: "summary-checkpoint" },
    });
    const saved = await readSessionEntryReadOnlyInWorker({
      ...parent,
      readConsistency: "latest",
    });
    assert(saved?.cliSessionBindings?.["claude-cli"]?.resumeCheckpointId === "summary-checkpoint");
    parentEntry = saved;
  }
  await appendUser("Remember STOPPED-123", "stopped:user");
  const partial = await appendInjectedAssistantMessageToTranscript({
    ...parent,
    message: "BEGIN-FABLE" + "```x".repeat(748),
    abortMeta: { aborted: true, origin: "rpc", runId: "stopped" },
  });
  assert(partial.ok);
  await appendUser("other model question");
  const other = await persistCliAssistantTranscript({
    runParams: {
      ...context.params,
      ...parent,
      provider: "other-cli",
      runId: "other-run",
      persistAssistantTranscript: true,
    },
    text: "other model answer",
    modelId: "other-model",
    stopReason: "stop",
  });
  assert(other.owned);
  const png = createSolidPngBuffer(1, 1, { r: 255, g: 0, b: 0 });
  let requesterId: string | undefined;
  if (checkpoint === "reply") {
    const saved = await saveMediaBuffer(png, "image/png");
    const message = {
      ...makeUserMessage(captioned ? openingRequest : "", Date.now()),
      __openclaw: {
        media: [{ kind: "image", url: "media://inbound/" + saved.id }],
        mediaImageLayout: { slots: [{ kind: "inline", factIndex: 0 }] },
      },
    };
    requesterId = await SessionManager.appendMessageToTranscriptAsync(parent, message);
  }
  await appendUser("unrelated queued input");
  const sessionKey = "agent:main:fork";
  const fork = await forkSessionFromParentTranscript({
    ...parent,
    parentEntry,
    parentSessionKey: parent.sessionKey,
    sessionKey,
  });
  assert(fork.status === "created");
  const target = { ...parent, sessionKey, sessionId: fork.transcript.sessionId };
  await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
  await appendUser("parent only after fork");
  const binding = forkCliSessionBindings(parentEntry, () => true)?.["claude-cli"];
  assert(binding?.forkNextResume);
  context.params = {
    ...context.params,
    ...target,
    sessionTarget: target,
    cliSessionBinding: binding,
    cliSessionResumeAt: binding.resumeCheckpointId,
    forkCliSessionOnResume: binding.forkNextResume,
    prompt: "What was stopped?",
  };
  context.reusableCliSession = { mode: "reuse", sessionId: binding.sessionId };
  const load = (
    rawTranscriptReseedReason: "session-expired" | "auth-unknown",
    resumeCheckpointId = binding.resumeCheckpointId,
  ) =>
    loadCliSessionPromptContext({
      ...context.params,
      nativeSessionId: binding.sessionId,
      cliSessionBinding: { ...binding, resumeCheckpointId },
      rawTranscriptReseedReason,
      tools: [{ name: "sessions_history" }],
    });
  expect((await load("auth-unknown")).resumeContext).toBeUndefined();
  expect((await load("session-expired", "missing-checkpoint")).resumeContext).toBeUndefined();
  const history = await load("session-expired");
  context.resumeContext = history.resumeContext;
  context.promptContext = {
    prependContext: buildCliCurrentPrompt(context.params, context.reusableCliSession, {
      ...history,
      privateContext: true,
    }).prependContext,
  };
  context.backendResolved.bundleMcp = false;
  context.preparedBackend.backend = {
    ...context.preparedBackend.backend,
    forkArg: "--fork-session",
    resumeAtArg: "--resume-session-at",
    jsonlDialect: "claude-stream-json",
  };
  context.params.claimCliSessionFork = async () => true;
  context.params.persistCliSessionForkSuccessor = vi.fn();
  const execute = vi.fn(async function* (_request: CliBackendExecuteContext) {
    yield SUCCESS_RESULT;
  });
  context.executionTarget = { kind: "plugin", execute };
  await executePreparedCliRun(context, binding.sessionId);
  const request = execute.mock.calls[0]?.[0];
  assert(request);
  const args = [...request.args];
  expect(requireArgAfter(args, "--resume")).toBe(native.sessionId);
  expect(request.args).toContain("--fork-session");
  expect(requireArgAfter(args, "--resume-session-at")).toBe(
    checkpoint === "reply" ? native.resumeCheckpointId : "summary-checkpoint",
  );
  expect(request.prompt).toBe("What was stopped?");
  expect(request.promptContext?.prependContext ?? "").toContain("Remember STOPPED-123");
  expect(request.promptContext?.prependContext).toContain("BEGIN-FABLE");
  const quoted = request.promptContext?.prependContext ?? "";
  const partialText: unknown = JSON.parse(
    quoted.match(/"content":("BEGIN-FABLE[^"]*")/u)?.[1] ?? "null",
  );
  assert(typeof partialText === "string");
  expect.soft(partialText).toContain("…[truncated]");
  expect.soft(partialText.endsWith(STOPPED_PARTIAL_MODEL_TAG)).toBe(true);
  expect.soft(partialText.length).toBeLessThanOrEqual(2_000);
  if (checkpoint !== "summary at reset") {
    expect.soft(quoted).toContain('using "other-cli/other-model"');
    expect
      .soft(quoted)
      .toContain(`mcp__openclaw__sessions_history(${JSON.stringify({ sessionKey, limit: 100 })})`);
  }
  expect(quoted).not.toMatch(/other model (question|answer)/u);
  expect(request.promptContext?.prependContext).not.toMatch(
    /already at checkpoint|saved anchor|parent only after fork|unrelated queued input|before compaction/,
  );
  if (requesterId) {
    // Same copied transcript, but message policy invalidated its native checkpoint.
    const fresh = (
      reason: "message-policy" | "auth-unknown" | "cwd" | "session-expired" = "message-policy",
      child = target,
      opener = requesterId,
      nativeSessionId?: string,
    ) =>
      loadCliSessionPromptContext({
        ...context.params,
        ...child,
        sessionTarget: child,
        nativeSessionId,
        rawTranscriptReseedReason: reason,
        allowRawTranscriptReseed: true,
        forkRequesterUserEntryId: opener,
        liveForkRequester: opener
          ? readLiveCliForkRequester(child, "claude-cli", opener)
          : undefined,
        forkImageInput: { workspaceDir: dir },
        userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
          target: { ...child, sessionEntry: undefined },
          input: { text: "read the screenshot" },
        }),
      });
    expect((await fresh("auth-unknown")).forkImages).toBeUndefined();
    const opening = await fresh();
    expect(opening.forkImages).toEqual([
      { type: "image", mimeType: "image/png", data: png.toString("base64") },
    ]);
    assert(opening.resumeContext && opening.forkImages);
    if (captioned) {
      const freshHistory = await prepareCliSessionHistoryInput({
        messages: opening.reseedMessages,
        prompt: context.params.prompt,
        workspaceDir: dir,
      });
      await executePreparedCliRun(
        {
          ...context,
          ...freshHistory,
          resumeContext: opening.resumeContext,
          reusableCliSession: { mode: "none" },
          params: {
            ...context.params,
            forkCliSessionOnResume: false,
            cliSessionResumeAt: undefined,
          },
        },
        undefined,
        { forkImages: opening.forkImages },
      );
      const first = execute.mock.calls.at(-1)?.[0];
      expect(first?.promptContext?.forkInputImages).toEqual(opening.forkImages);
      expectOpeningRequest(first);
    } else {
      expect(opening.resumeContext).toContain("[Image attachment]");
    }
    // The copied spawning input survives the loss of a native checkpoint or conversation.
    const rejected = await fresh("session-expired", target, requesterId, binding.sessionId);
    Object.assign(context, rejected);
    context.openClawHistoryPrompt = context.params.prompt;
    const retry = (code?: string) =>
      runCliRecovery({
        context,
        executeAttempt: async (sessionId, options) => {
          if (sessionId) {
            throw new FailoverError("cannot resume fork", { reason: "session_expired", code });
          }
          return executePreparedCliRun(
            {
              ...context,
              params: {
                ...context.params,
                forkCliSessionOnResume: options?.forkCliSessionOnResume,
                cliSessionResumeAt: options?.resumeAt,
              },
            },
            sessionId,
            { ...options, forkImages: rejected.forkImages },
          );
        },
        finishAttempt: async () => ({ meta: { durationMs: 0 } }),
        finishDeliveredFailure: async () => undefined,
        onTerminalFailure: async () => {},
      });
    for (const code of ["cli_resume_at_unsupported", undefined]) {
      await retry(code);
      const replacement = execute.mock.calls.at(-1)?.[0];
      expect(replacement?.promptContext?.forkInputImages).toEqual(opening.forkImages);
      if (captioned) {
        expectOpeningRequest(replacement);
      }
      expect(replacement?.promptContext?.prependContext).not.toMatch(
        /STOPPED-123|BEGIN-FABLE|unrelated queued input/,
      );
    }
    assert(rejected.freshForkImageContext);
    context.openClawHistoryPrompt = rejected.freshForkImageContext;
    context.beforeModelRequest = async ({ prompt }) => ({ prompt });
    await retry();
    expect(execute.mock.calls.at(-1)?.[0].promptContext?.forkInputImages).toBeUndefined();
    context.openClawHistoryPrompt = undefined;
    context.reusableCliSession = { mode: "none" };
    context.params.cliSessionResumeAt = undefined;
    context.resumeContext = opening.resumeContext;
    context.forkImageSources = opening.forkImageSources;
    // The task can quote the complete handoff. Only the screened, private copy counts.
    context.params.prompt = opening.resumeContext;
    context.beforeModelRequest = async ({ prompt, prependContext }) => {
      expect(prependContext).toContain(opening.resumeContext);
      return { prompt };
    };
    await executePreparedCliRun(context, undefined, { forkImages: opening.forkImages });
    expect(execute.mock.calls.at(-1)?.[0].promptContext?.forkInputImages).toBeUndefined();
    const taskId = await SessionManager.appendMessageToTranscriptAsync(
      target,
      makeUserMessage("Delegate reading the screenshot", Date.now()),
    );
    expect((await fresh()).forkImages).toBeUndefined();
    const steerPng = createSolidPngBuffer(1, 1, { r: 0, g: 0, b: 255 });
    const run = context.params.admittedRunContext.operationalRunInstance;
    for (const steerTargetRunId of ["another-run", run.runId]) {
      const saved = await saveMediaBuffer(
        steerTargetRunId === run.runId ? steerPng : png,
        "image/png",
      );
      const message = {
        ...makeUserMessage("Look at this screenshot " + "```x".repeat(4_000), Date.now()),
        __openclaw: {
          steerTargetRunId,
          media: [{ kind: "image", url: `media://inbound/${saved.id}` }],
          mediaImageLayout: { slots: [{ kind: "inline", factIndex: 0 }] },
        },
      };
      await SessionManager.appendMessageToTranscriptAsync(target, message);
    }
    const correction = {
      ...makeUserMessage("Use the revised design", Date.now()),
      __openclaw: { steerTargetRunId: run.runId },
    };
    await SessionManager.appendMessageToTranscriptAsync(target, correction);
    const leafKey = "agent:main:leaf";
    const nested = await forkSessionFromParentTranscript({
      ...target,
      parentEntry: { sessionId: target.sessionId, updatedAt: 1 },
      parentSessionKey: sessionKey,
      sessionKey: leafKey,
    });
    assert(nested.status === "created");
    const leaf = { ...target, sessionKey: leafKey, sessionId: nested.transcript.sessionId };
    await upsertSessionEntryCore(leaf, { sessionId: leaf.sessionId, updatedAt: 1 });
    const requesterTarget = {
      canonicalKey: leafKey,
      agentId: leaf.agentId,
      readSource: { agentId: leaf.agentId, path: leaf.storePath },
    };
    const requester = { userEntryId: taskId, run };
    const checkpointLeaf = { ...leaf, cliSessionBindings: { "claude-cli": binding } };
    execute.mockImplementation(async function* (cliRequest) {
      const child = cliRequest.args.includes("--fork-session") ? checkpointLeaf : leaf;
      rememberCliForkRequester(requesterTarget, child, requester);
      yield SUCCESS_RESULT;
    });
    const steered = { type: "image", mimeType: "image/png", data: steerPng.toString("base64") };
    rememberCliForkRequester(requesterTarget, leaf, requester);
    expect((await fresh("cwd", leaf, taskId)).forkImages).toEqual([steered]);
    await executePreparedCliRun(context, undefined, { forkImages: opening.forkImages });
    expect((await fresh("message-policy", leaf, taskId)).forkImages).toEqual([steered]);
    context.beforeModelRequest = undefined;
    await executePreparedCliRun(context, undefined, { forkImages: opening.forkImages });
    const inherited = await fresh("message-policy", leaf, taskId);
    expect(inherited.forkImages).toEqual([...opening.forkImages, steered]);
    expect(inherited.reseedMessages.slice(-2)).toMatchObject([
      { content: "[Image message 2]" },
      { content: "Use the revised design" },
    ]);
    const captions = inherited.resumeContext?.split("```json\n")[1]?.split("\n```")[0];
    assert(captions);
    expect(captions).toContain("…[truncated]");
    expect(captions).not.toContain("```");
    const quotedImages: { content: string }[] = JSON.parse(captions);
    expect(quotedImages[0]?.content).toBe(captioned ? openingRequest : "[Image attachment]");
    expect(quotedImages[1]).toMatchObject({
      reference: "[Image message 2]",
      content: expect.stringContaining("Look at this screenshot"),
    });
    expect(quotedImages.map(({ content }) => content).join("").length).toBeLessThanOrEqual(
      12 * 1024,
    );
    const checkpointOpening = await loadCliSessionPromptContext({
      ...context.params,
      nativeSessionId: binding.sessionId,
      forkRequesterUserEntryId: requesterId,
      forkImageInput: { workspaceDir: dir },
    });
    Object.assign(context, checkpointOpening);
    context.reusableCliSession = { mode: "reuse", sessionId: binding.sessionId };
    context.params.cliSessionResumeAt = binding.resumeCheckpointId;
    await executePreparedCliRun(context, binding.sessionId, {
      forkImages: checkpointOpening.forkImages,
    });
    expect((await fresh("cwd", leaf, taskId)).forkImages).toEqual([...opening.forkImages, steered]);
    // Outside the opening turn, only the matching steer is inherited.
    rememberCliForkRequester(requesterTarget, checkpointLeaf, requester);
    expect((await fresh("cwd", leaf, taskId)).forkImages).toEqual([steered]);
  }
  expect(quoted.match(/old stopped reply/gu) ?? []).toHaveLength(
    checkpoint === "compaction summary" ? 1 : 0,
  );
});
