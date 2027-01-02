import { unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { assert, expect, it, vi } from "vitest";
import {
  createNoisyPngBuffer,
  createSolidPngBuffer,
} from "../../../test/helpers/image-fixtures.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { forkCliSessionBindings } from "../../config/sessions/cli-session-binding.js";
import {
  forkSessionFromParentTranscript,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import { appendInjectedAssistantMessageToTranscript } from "../../gateway/server-methods/chat-transcript-inject.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { saveMediaBuffer } from "../../media/store.js";
import type { CliBackendExecuteContextV2 } from "../../plugins/cli-backend.types.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { STOPPED_PARTIAL_MODEL_TAG } from "../../shared/transcript-only-openclaw-assistant.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { rememberCliForkRequester, readLiveCliForkRequester } from "../cli-fork-requester.js";
import { createClaudeParser, joinJsonlFrames } from "../cli-output.test-helpers.js";
import { requireArgAfter } from "../cli-runner.test-helpers.js";
import { persistCliCompactionCheckpoint } from "../cli-session-store.js";
import { FailoverError } from "../failover-error.js";
import { SessionManager } from "../sessions/session-manager.js";
import { resolveCliAssistantRows } from "./assistant-rows.js";
import { runCliRecovery } from "./cli-run-recovery.js";
import { collectCliNativeReplies, persistCliAssistantTranscript } from "./cli-run-transcript.js";
import {
  closePluginTestAdmissions,
  createExecution,
  SUCCESS_RESULT,
} from "./execute-plugin.test-support.js";
import { executePreparedCliRun } from "./execute.js";
import { buildCliCurrentPrompt } from "./prompt-context.js";
import { loadCliSessionPromptContext, prepareCliSessionHistoryInput } from "./session-history.js";

const directive = "Report the final row.";
const openingRequest = "Inspect the table. ".padEnd(3_000 - directive.length, "x") + directive;

function expectOpeningRequest(request: CliBackendExecuteContextV2 | undefined) {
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

function screenshotMedia(ids: string[]) {
  return {
    media: ids.map((id) => ({ kind: "image" as const, url: `media://inbound/${id}` })),
    mediaImageLayout: {
      slots: ids.map((_, factIndex) => ({ kind: "inline" as const, factIndex })),
    },
  };
}

const forkAt = it.for([
  "reply",
  "reply with caption",
  "native trailing thinking",
  "reply with stopped screenshot",
  "reply with image-only stopped screenshot",
  "reply with stopped screenshot image budget",
  "reply with stopped screenshot byte budget",
  "compaction summary",
  "summary at reset",
] as const);

forkAt("replays the stopped turn after a pinned %s", async (scenario, { onTestFinished }) => {
  const captioned = scenario === "reply with caption";
  const trailingThinking = scenario === "native trailing thinking";
  const imageOnly = scenario === "reply with image-only stopped screenshot";
  const byteBudget = scenario === "reply with stopped screenshot byte budget";
  const imageBudget = scenario === "reply with stopped screenshot image budget" || byteBudget;
  const stoppedImageCount = imageBudget
    ? byteBudget
      ? 2
      : 8
    : scenario === "reply with stopped screenshot" || imageOnly
      ? 1
      : 0;
  const checkpoint = captioned || trailingThinking || stoppedImageCount ? "reply" : scenario;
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
  const native = {
    sessionId: "native-parent",
    resumeCheckpointId: trailingThinking ? "held-thinking" : "completed-checkpoint",
    transcriptCursor:
      checkpoint === "compaction summary"
        ? { localSessionId: "parent", entryId: null, runId: "completed-parent" }
        : undefined,
  };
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
  const appendUser = (text: string, idempotencyKey?: string, imageIds: string[] = []) => {
    const message = {
      ...makeUserMessage(text, Date.now()),
      idempotencyKey,
      ...(imageIds.length > 0 && { __openclaw: screenshotMedia(imageIds) }),
    };
    return SessionManager.appendMessageToTranscriptAsync(parent, message);
  };
  await appendUser("already at checkpoint");
  if (trailingThinking) {
    const runParams = { ...context.params, ...parent, persistAssistantTranscript: true };
    const collector = collectCliNativeReplies(runParams, context.modelId);
    const parser = createClaudeParser(collector.callbacks);
    const snapshot = (uuid: string, content: unknown[]) => ({
      type: "assistant",
      session_id: native.sessionId,
      uuid,
      message: { id: "parent-response", content, stop_reason: null },
    });
    parser.push(
      joinJsonlFrames(
        snapshot("held-a", [{ type: "text", text: "saved anchor one" }]),
        snapshot("held-b", [{ type: "text", text: "saved anchor two" }]),
        snapshot("held-thinking", [
          { type: "thinking", thinking: "Internal.", signature: "fixture" },
        ]),
        {
          type: "result",
          subtype: "success",
          is_error: false,
          result: "saved anchor onesaved anchor two",
          session_id: native.sessionId,
          terminal_reason: "completed",
        },
      ),
    );
    parser.finish();
    const output = parser.getOutput();
    assert(output);
    expect(output.resumeCheckpointId).toBe("held-thinking");
    const seed = await persistCliAssistantTranscript({
      runParams,
      ...resolveCliAssistantRows({
        output,
        finalMessageText: output.text,
        cliSessionId: native.sessionId,
        nativeReplies: collector.replies.values(),
        sourceReplyWasDelivered: false,
      }),
      modelId: context.modelId,
      stopReason: "stop",
    });
    assert(seed.owned);
  } else {
    const seed = await persistCliAssistantTranscript({
      runParams: { ...context.params, ...parent, persistAssistantTranscript: true },
      text: "saved anchor",
      modelId: "sonnet",
      stopReason: "stop",
      nativeIdentity: { cliSessionId: native.sessionId, externalId: native.resumeCheckpointId },
    });
    assert(seed.owned);
  }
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
  const stoppedPngs = Array.from({ length: stoppedImageCount }, (_, index) =>
    byteBudget && index === 0
      ? createNoisyPngBuffer(960, 960)
      : createSolidPngBuffer(1, 1, { r: 0, g: index * 20, b: 255 }),
  );
  const stoppedImages = await Promise.all(
    stoppedPngs.map((png) => saveMediaBuffer(png, "image/png")),
  );
  await appendUser(
    imageOnly ? "" : "Remember STOPPED-123",
    "stopped:user",
    stoppedImages.map((image) => image.id),
  );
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
  const png = byteBudget
    ? createNoisyPngBuffer(961, 960)
    : createSolidPngBuffer(1, 1, { r: 255, g: 0, b: 0 });
  const middlePng = createSolidPngBuffer(1, 1, { r: 0, g: 255, b: 0 });
  const middle =
    checkpoint === "reply" && (!stoppedImageCount || imageBudget)
      ? await saveMediaBuffer(middlePng, "image/png")
      : undefined;
  const saved = middle ? await saveMediaBuffer(png, "image/png") : undefined;
  let requesterId: string | undefined;
  if (middle && saved) {
    const message = {
      ...makeUserMessage(captioned ? openingRequest : "", Date.now()),
      ...(captioned && { idempotencyKey: "captioned-stop:user" }),
      __openclaw: screenshotMedia(captioned ? [saved.id, middle.id] : [saved.id]),
    };
    requesterId = await SessionManager.appendMessageToTranscriptAsync(parent, message);
    const correction = {
      ...makeUserMessage("Use only the screenshot immediately before this message", Date.now()),
      __openclaw: { steerTargetRunId: context.params.runId },
    };
    await SessionManager.appendMessageToTranscriptAsync(parent, correction);
    if (captioned) {
      const stopped = await appendInjectedAssistantMessageToTranscript({
        ...parent,
        message: "Stopped screenshot reply",
        abortMeta: { aborted: true, origin: "rpc", runId: "captioned-stop" },
      });
      assert(stopped.ok);
    }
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
  const binding = forkCliSessionBindings(parentEntry, () => true, target.sessionId)?.["claude-cli"];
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
    rawTranscriptReseedReason: "session-expired" | "auth-unknown" | "missing-transcript",
    resumeCheckpointId = binding.resumeCheckpointId,
  ) =>
    loadCliSessionPromptContext({
      ...context.params,
      nativeSessionId:
        rawTranscriptReseedReason === "missing-transcript" ? undefined : binding.sessionId,
      cliSessionBinding: { ...binding, resumeCheckpointId },
      rawTranscriptReseedReason,
      allowRawTranscriptReseed: true,
      sessionEntry: { sessionId: target.sessionId, updatedAt: 1, spawnDepth: 1 },
      forkRequesterUserEntryId: imageBudget ? requesterId : undefined,
      forkImageInput: stoppedImageCount ? { workspaceDir: dir } : undefined,
      userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
        target: { ...target, sessionEntry: undefined },
        input: { text: context.params.prompt },
      }),
      tools: [{ name: "sessions_history" }],
    });
  expect((await load("auth-unknown")).resumeContext).toBeUndefined();
  expect((await load("session-expired", "missing-checkpoint")).resumeContext).toBeUndefined();
  const history = await load("session-expired");
  context.resumeContext = history.resumeContext;
  context.forkImages = history.forkImages;
  context.forkImageSources = history.forkImageSources;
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
  const execute = vi.fn(async function* (_request: CliBackendExecuteContextV2) {
    yield SUCCESS_RESULT;
  });
  context.executionTarget = { kind: "plugin", execute };
  await executePreparedCliRun(context, binding.sessionId, { forkImages: history.forkImages });
  const request = execute.mock.calls[0]?.[0];
  assert(request);
  const args = [...request.args];
  expect(requireArgAfter(args, "--resume")).toBe(native.sessionId);
  expect(request.args).toContain("--fork-session");
  expect(requireArgAfter(args, "--resume-session-at")).toBe(
    checkpoint === "reply" ? native.resumeCheckpointId : "summary-checkpoint",
  );
  expect(request.prompt).toBe("What was stopped?");
  expect(request.promptContext?.prependContext ?? "").toContain(
    imageOnly ? "[Image attachment]" : "Remember STOPPED-123",
  );
  const expectStoppedImages = (input: CliBackendExecuteContextV2 | undefined) => {
    const expected = imageBudget ? [png, ...stoppedPngs.slice(byteBudget ? 1 : 0, 7)] : stoppedPngs;
    expect(
      input?.promptContext?.forkInputImages?.map((image) =>
        sha256Hex(Buffer.from(image.data, "base64")),
      ),
    ).toEqual(expected.map((image) => sha256Hex(image)));
    const imageNumbers = byteBudget ? "3, 2" : imageBudget ? "9, 1, 2, 3, 4, 5, 6, 7" : "1";
    expect(input?.promptContext?.appendContext).toContain(
      `Attached screenshots in order: ${imageNumbers}.`,
    );
  };
  if (stoppedImageCount) {
    expectStoppedImages(request);
  }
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
  const retry = (code?: string, reason: "session_expired" | "timeout" = "session_expired") =>
    runCliRecovery({
      context,
      executeAttempt: async (sessionId, options) => {
        if (sessionId) {
          throw new FailoverError("cannot resume fork", { reason, code });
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
          { ...options, forkImages: context.forkImages },
        );
      },
      finishAttempt: async () => ({ meta: { durationMs: 0 } }),
      finishDeliveredFailure: async () => undefined,
      onTerminalFailure: async () => {},
    });
  if (stoppedImageCount) {
    Object.assign(
      context,
      history,
      await prepareCliSessionHistoryInput({
        messages: history.reseedMessages,
        prompt: context.params.prompt,
        workspaceDir: dir,
      }),
    );
    await retry();
    expect(execute.mock.lastCall?.[0].args).not.toContain("--resume");
    expectStoppedImages(execute.mock.lastCall?.[0]);
    const fresh = await load("missing-transcript");
    context.reusableCliSession = { mode: "invalidate", invalidatedReason: "missing-transcript" };
    Object.assign(
      context,
      fresh,
      await prepareCliSessionHistoryInput({
        messages: fresh.reseedMessages,
        prompt: context.params.prompt,
        workspaceDir: dir,
      }),
    );
    context.promptContext = {
      prependContext: buildCliCurrentPrompt(context.params, context.reusableCliSession, {
        ...fresh,
        privateContext: true,
      }).prependContext,
    };
    context.params.cliSessionResumeAt = undefined;
    await executePreparedCliRun(context, undefined, { forkImages: fresh.forkImages });
    const freshRequest = execute.mock.lastCall?.[0];
    expect(freshRequest?.args).not.toContain("--resume");
    expectStoppedImages(freshRequest);
    return;
  }
  if (requesterId) {
    assert(middle);
    assert(saved);
    rememberCliForkRequester(
      {
        agentId: target.agentId,
        canonicalKey: target.sessionKey,
        readSource: { agentId: target.agentId, path: target.storePath },
      },
      target,
      { userEntryId: requesterId, run: context.params.admittedRunContext.operationalRunInstance },
    );
    const middleImage = {
      type: "image",
      mimeType: "image/png",
      data: middlePng.toString("base64"),
    };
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
        sessionEntry: {
          sessionId: child.sessionId,
          updatedAt: 1,
          spawnDepth: child === target ? 1 : 2,
        },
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
      ...(captioned ? [middleImage] : []),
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
    const rejected = await fresh("session-expired", target, requesterId, binding.sessionId);
    Object.assign(
      context,
      rejected,
      await prepareCliSessionHistoryInput({
        messages: rejected.reseedMessages,
        prompt: context.params.prompt,
        workspaceDir: dir,
      }),
    );
    for (const [code, reason] of [
      ["cli_resume_at_unsupported", "session_expired"],
      [undefined, "session_expired"],
      ["cli_no_output_timeout", "timeout"],
    ] as const) {
      await retry(code, reason);
      const replacement = execute.mock.calls.at(-1)?.[0];
      const imageReference = rejected.freshForkImageContext?.match(/\[Image message \d+\]/u)?.[0];
      assert(imageReference);
      expect(replacement?.prompt.indexOf(imageReference)).toBeGreaterThanOrEqual(0);
      expect(replacement?.prompt.indexOf(imageReference)).toBeLessThan(
        replacement?.prompt.indexOf("Use only the screenshot immediately before this message") ??
          -1,
      );
      expect(replacement?.promptContext?.forkInputImages).toEqual(opening.forkImages);
      expect(replacement?.promptContext?.prependContext).toContain(
        captioned ? '"images":[1,2]' : '"images":[1]',
      );
      if (captioned) {
        expectOpeningRequest(replacement);
      }
      expect(replacement?.promptContext?.prependContext).not.toMatch(
        /STOPPED-123|BEGIN-FABLE|unrelated queued input/,
      );
    }
    await Promise.all([unlink(saved.path), unlink(middle.path)]);
    const unavailable = await fresh("session-expired", target, requesterId, binding.sessionId);
    const unavailablePrompt = "Read the unavailable screenshots";
    await executePreparedCliRun(
      {
        ...context,
        ...unavailable,
        ...(await prepareCliSessionHistoryInput({
          messages: unavailable.reseedMessages,
          prompt: unavailablePrompt,
          workspaceDir: dir,
        })),
        params: {
          ...context.params,
          prompt: unavailablePrompt,
          cliSessionResumeAt: undefined,
          forkCliSessionOnResume: false,
        },
      },
      undefined,
      { forkImages: unavailable.forkImages },
    );
    const unavailableRequest = execute.mock.lastCall?.[0];
    expect(unavailableRequest?.promptContext?.appendContext).toContain(
      "Attached screenshots in order: none.",
    );
    expect(unavailableRequest?.promptContext?.prependContext).toContain("[Image message ");
    if (captioned) {
      expectOpeningRequest(unavailableRequest);
    }
    await Promise.all([writeFile(saved.path, png), writeFile(middle.path, middlePng)]);
    assert(rejected.freshForkImageContext);
    context.openClawHistoryPrompt = rejected.freshForkImageContext;
    context.beforeModelRequest = async ({ prompt }) => ({ prompt });
    await retry();
    expect(execute.mock.calls.at(-1)?.[0].promptContext?.forkInputImages).toBeUndefined();
    context.openClawHistoryPrompt = undefined;
    context.reusableCliSession = { mode: "none" };
    context.params.cliSessionResumeAt = undefined;
    context.resumeContext = opening.resumeContext;
    context.forkImages = opening.forkImages;
    context.forkImageSources = opening.forkImageSources;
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
      const steerImage = await saveMediaBuffer(
        steerTargetRunId === run.runId ? steerPng : png,
        "image/png",
      );
      const message = {
        ...makeUserMessage("Look at this screenshot " + "```x".repeat(4_000), Date.now()),
        __openclaw: {
          steerTargetRunId,
          ...screenshotMedia(
            !captioned && steerTargetRunId === run.runId
              ? [middle.id, steerImage.id]
              : [steerImage.id],
          ),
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
    const steered = [
      ...(captioned ? [] : [middleImage]),
      { type: "image", mimeType: "image/png", data: steerPng.toString("base64") },
    ];
    rememberCliForkRequester(requesterTarget, leaf, requester);
    expect((await fresh("cwd", leaf, taskId)).forkImages).toEqual(steered);
    await executePreparedCliRun(context, undefined, { forkImages: opening.forkImages });
    expect((await fresh("message-policy", leaf, taskId)).forkImages).toEqual(steered);
    context.beforeModelRequest = undefined;
    await executePreparedCliRun(context, undefined, { forkImages: opening.forkImages });
    expect(execute.mock.lastCall?.[0].promptContext?.appendContext).toContain(
      captioned ? "Attached screenshots in order: 1, 2." : "Attached screenshots in order: 1.",
    );
    const inherited = await fresh("message-policy", leaf, taskId);
    expect(inherited.forkImages).toEqual([...steered, ...opening.forkImages]);
    expect(inherited.reseedMessages.slice(-2)).toMatchObject([
      { content: "[Image message 2]" },
      { content: "Use the revised design" },
    ]);
    const captions = inherited.resumeContext?.split("```json\n")[1]?.split("\n```")[0];
    assert(captions);
    expect(captions).toContain("…[truncated]");
    expect(captions).not.toContain("```");
    const quotedImages: { content: string }[] = JSON.parse(captions);
    const groups = captioned ? [[1, 2], [3]] : [[1], [2, 3]];
    expect(quotedImages).toMatchObject(groups.map((images) => ({ images })));
    expect(quotedImages[0]?.content).toBe(captioned ? openingRequest : "[Image attachment]");
    expect(quotedImages[1]).toMatchObject({
      reference: "[Image message 2]",
      content: expect.stringContaining("Look at this screenshot"),
    });
    expect(quotedImages.map(({ content }) => content).join("").length).toBeLessThanOrEqual(
      12 * 1024,
    );
    if (captioned) {
      for (const sent of [opening.forkImages.slice(0, 1), []]) {
        await executePreparedCliRun(context, undefined, { forkImages: sent });
        expect(execute.mock.lastCall?.[0].promptContext?.forkInputImages ?? []).toEqual(sent);
        expect((await fresh("cwd", leaf, taskId)).forkImages).toEqual([...steered, ...sent]);
      }
    }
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
    expect((await fresh("cwd", leaf, taskId)).forkImages).toEqual([
      ...steered,
      ...opening.forkImages,
    ]);
    rememberCliForkRequester(requesterTarget, checkpointLeaf, requester);
    expect((await fresh("cwd", leaf, taskId)).forkImages).toEqual(steered);
    await executePreparedCliRun(context, binding.sessionId, { forkImages: [] });
    expect(execute.mock.lastCall?.[0].args).toContain("--resume");
    expect(execute.mock.lastCall?.[0].promptContext?.forkInputImages ?? []).toEqual([]);
    expect((await fresh("cwd", leaf, taskId)).forkImages).toEqual(steered);
    await executePreparedCliRun(context, binding.sessionId, {
      forkImages: checkpointOpening.forkImages,
    });
    await unlink(middle.path);
    const missing = await fresh("cwd", leaf, taskId);
    await executePreparedCliRun(
      {
        ...context,
        ...missing,
        params: {
          ...context.params,
          prompt: "Read the screenshots",
          cliSessionResumeAt: undefined,
          forkCliSessionOnResume: false,
        },
        reusableCliSession: { mode: "none" },
      },
      undefined,
      { forkImages: missing.forkImages },
    );
    const sent = execute.mock.lastCall?.[0].promptContext;
    expect(sent?.forkInputImages?.map((image) => image.data)).toEqual(
      [steerPng, png].map((image) => image.toString("base64")),
    );
    expect(sent?.prependContext).toContain(captions);
    expect(sent?.appendContext).toContain("Attached screenshots in order: 3, 1.");
  }
  expect(quoted.match(/old stopped reply/gu) ?? []).toHaveLength(
    checkpoint === "compaction summary" ? 1 : 0,
  );
});
