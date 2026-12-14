import fs from "node:fs/promises";
import path from "node:path";
import { assert, expect, it, vi, type TestContext } from "vitest";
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

async function createParent(onTestFinished: TestContext["onTestFinished"]) {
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
  const parentEntry: InternalSessionEntry = {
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
  const execute = vi.fn(async function* (_request: CliBackendExecuteContext) {
    yield SUCCESS_RESULT;
  });
  context.backendResolved.bundleMcp = false;
  context.executionTarget = { kind: "plugin", execute };
  const runFresh = (code?: string) =>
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
          {
            ...options,
            forkImages:
              context.forkImages &&
              selectCliForkImages(context.params.prompt, [], context.forkImages),
          },
        );
      },
      finishAttempt: async () => ({ meta: { durationMs: 0 } }),
    });
  const copyParent = async (entry = parentEntry) => {
    const sessionKey = "agent:main:fork";
    const fork = await forkSessionFromParentTranscript({
      ...parent,
      parentEntry: entry,
      parentSessionKey: parent.sessionKey,
      sessionKey,
    });
    assert(fork.status === "created");
    const target = { ...parent, sessionKey, sessionId: fork.transcript.sessionId };
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
    const binding = forkCliSessionBindings(entry, () => true)?.["claude-cli"];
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
    return { target, binding };
  };
  return { dir, context, native, parent, parentEntry, appendUser, execute, runFresh, copyParent };
}

it.for([1, 2])(
  "keeps screenshot numbers across a correction (opening count %i)",
  async (split, { onTestFinished }) => {
    const { dir, context, parent, appendUser, execute, runFresh, copyParent } =
      await createParent(onTestFinished);
    const run = context.params.admittedRunContext.operationalRunInstance;
    const images = await Promise.all(
      [
        { r: 255, g: 0, b: 0 },
        { r: 0, g: 255, b: 0 },
        { r: 0, g: 0, b: 255 },
      ].map(async (color) => {
        const png = createSolidPngBuffer(1, 1, color);
        const saved = await saveMediaBuffer(png, "image/png");
        return { id: saved.id, path: saved.path, data: png.toString("base64") };
      }),
    );
    const append = (text: string, selected: typeof images, steerTargetRunId?: string) => {
      const message = {
        ...makeUserMessage(text, Date.now()),
        __openclaw: {
          steerTargetRunId,
          media: selected.map(({ id }) => ({ kind: "image", url: `media://inbound/${id}` })),
          mediaImageLayout: {
            slots: selected.map((_, factIndex) => ({ kind: "inline", factIndex })),
          },
        },
      };
      return SessionManager.appendMessageToTranscriptAsync(parent, message);
    };
    const maxHistoryChars = 64_000;
    await appendUser("z".repeat(maxHistoryChars) + "Earlier task");
    const opener = await append(openingRequest, images.slice(0, split));
    const ending = "Final correction";
    const correctionText =
      "Use these instead".padEnd(split === 1 ? 10_000 : 70_000, "x") +
      "Use row 42.".padEnd(10_000 - ending.length, "y") +
      ending;
    await append(correctionText, images.slice(split), run.runId);
    const { target, binding } = await copyParent();
    const check = async (
      order: string,
      expected: typeof images,
      retry = false,
      budget = maxHistoryChars,
    ) => {
      execute.mockClear();
      const history = await loadCliSessionPromptContext({
        ...context.params,
        nativeSessionId: retry ? binding.sessionId : undefined,
        rawTranscriptReseedReason: retry ? "session-expired" : "message-policy",
        allowRawTranscriptReseed: true,
        forkRequesterUserEntryId: opener,
        liveForkRequester: { runId: run.runId },
        forkImageInput: { workspaceDir: dir },
        userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
          target: { ...target, sessionEntry: undefined },
          input: { text: context.params.prompt },
        }),
      });
      Object.assign(
        context,
        history,
        await prepareCliSessionHistoryInput({
          messages: history.reseedMessages,
          retryCaptions: history.retryCaptions,
          prompt: context.params.prompt,
          workspaceDir: dir,
          maxHistoryChars: budget,
        }),
      );
      context.reusableCliSession = retry
        ? { mode: "reuse", sessionId: binding.sessionId }
        : { mode: "none" };
      await runFresh();
      const request = execute.mock.lastCall?.[0];
      assert(request);
      const quoted = request.promptContext?.prependContext
        ?.split("```json\n")[1]
        ?.split("\n```")[0];
      assert(quoted);
      const captions: { content: string }[] = JSON.parse(quoted);
      const correction = retry ? ending : "Use these instead";
      if (retry) {
        expect(request.prompt, "earlier caption fits in full").toContain(openingRequest);
      } else {
        expect(captions[0]?.content).toBe(openingRequest);
      }
      if (retry && split === 1) {
        expect(request.prompt, "full correction fits in transcript").toContain(correctionText);
      } else if (retry) {
        expect(request.prompt, "oversized correction keeps its last instruction").toContain(
          correctionText.slice(-10_000) + "\n[Image message 2]",
        );
        expect(captions[1]?.content).toContain("Use these instead");
        expect(captions[1]?.content).not.toContain(ending);
      } else {
        expect(captions[1]?.content).toContain(correction);
      }
      expect(captions).toMatchObject([
        { images: split === 2 ? [1, 2] : [1] },
        { images: split === 2 ? [3] : [2, 3] },
      ]);
      expect(request.prompt).toContain("Earlier task");
      expect(
        captions.map((c) => c.content).join("").length,
        "private caption budget",
      ).toBeLessThanOrEqual(12 * 1024);
      const input = [
        request.prompt,
        request.promptContext?.prependContext,
        request.promptContext?.appendContext,
      ].join("\n");
      expect(input.split("Inspect the table.")).toHaveLength(2);
      expect(input.split(directive)).toHaveLength(2);
      expect(input.split(correction)).toHaveLength(2);
      if (retry) {
        expect(input.split("Use row 42.")).toHaveLength(2);
      }
      expect(request.promptContext?.appendContext).toContain(
        `Attached screenshots in order: ${order}. Other numbered screenshots are unavailable.`,
      );
      expect(request.images?.map(({ data }) => data) ?? []).toEqual(
        expected.map(({ data }) => data),
      );
    };
    await check("1, 2, 3", images);
    if (split === 1) {
      await check("1, 2, 3", images, true);
    } else {
      await fs.unlink(images[1]!.path);
      await check("1, 3", [images[0]!, images[2]!]);
      await check("1, 3", [images[0]!, images[2]!], true);
      await check("1, 3", [images[0]!, images[2]!], true, correctionText.length);
      await Promise.all([fs.unlink(images[0]!.path), fs.unlink(images[2]!.path)]);
      await check("none", []);
      await check("none", [], true);
    }
  },
);

it.for([
  { opener: 61_000, tool: 0, fromEnd: 15_000 },
  { opener: 30_000, tool: 0, fromEnd: 45_000 },
  { opener: 8, tool: 0, fromEnd: 55_000, earlier: 24_000 },
  { opener: 8, tool: 0, fromEnd: 60_000, earlier: 15_000, split: true },
  { opener: 7_000, tool: 0, fromEnd: 5_800, compacted: true },
  { opener: 8, tool: 60_000, fromEnd: 15_000 },
  { opener: 3_000, tool: 30_000, fromEnd: 40_000 },
])(
  "keeps the latest correction on retry ($opener opener, $tool tool, $fromEnd from end)",
  async ({ opener, tool, fromEnd, compacted, earlier, split }) => {
    const tail = "Use row 42.".padEnd(fromEnd, "y");
    const retryCaptions = [
      "Original".padEnd(opener, "a"),
      ...(earlier ? ["First correction".padEnd(earlier, "c")] : []),
      tail.padStart(compacted ? 13_000 : 80_000, "b"),
    ].map((content, index) => {
      const reference = `[Image message ${index + 1}]`;
      return {
        message: { role: "user" as const, content: reference },
        caption: { role: "user", reference, content, images: [index + 1] },
      };
    });
    const history = await prepareCliSessionHistoryInput({
      messages: [
        ...(compacted ? [{ role: "compactionSummary" as const, summary: "s".repeat(13_000) }] : []),
        retryCaptions[0]!.message,
        ...(tool ? [{ role: "toolResult" as const, content: "t".repeat(tool) }] : []),
        ...retryCaptions.slice(1).map(({ message }) => message),
      ],
      retryCaptions,
      prompt: "Review the screenshots.",
      workspaceDir: ".",
      maxHistoryChars: compacted ? 12_288 : 64_000,
    });
    if (split) {
      expect(history?.openClawHistoryPrompt).toContain(retryCaptions[1]!.caption.content);
      expect(history?.freshForkImageContext).toContain("Use row 42.");
      expect(history?.openClawHistoryPrompt).toContain(tail.slice(-40_000) + "\n[Image message 3]");
      return;
    }
    expect(history?.openClawHistoryPrompt).toContain(
      tail + "\n" + retryCaptions.at(-1)!.caption.reference,
    );
    expect(history?.freshForkImageContext).toContain(earlier ? "First correction" : "Original");
    if (tool) {
      expect(history?.freshForkImageContext).toContain(retryCaptions[0]!.caption.content);
    }
  },
);

const forkAt = it.for([
  "reply",
  "reply with caption",
  "compaction summary",
  "summary at reset",
] as const);

forkAt("replays the stopped turn after a pinned %s", async (scenario, { onTestFinished }) => {
  const captioned = scenario === "reply with caption";
  const checkpoint = captioned ? "reply" : scenario;
  const setup = await createParent(onTestFinished);
  const { dir, context, native, parent, appendUser, execute, runFresh, copyParent } = setup;
  let { parentEntry } = setup;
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
  const { target, binding } = await copyParent(parentEntry);
  const { sessionKey } = target;
  await appendUser("parent only after fork");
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
  context.preparedBackend.backend = {
    ...context.preparedBackend.backend,
    forkArg: "--fork-session",
    resumeAtArg: "--resume-session-at",
    jsonlDialect: "claude-stream-json",
  };
  context.params.claimCliSessionFork = async () => true;
  context.params.persistCliSessionForkSuccessor = vi.fn();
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
    const rejected = await fresh("session-expired", target, requesterId, binding.sessionId);
    Object.assign(
      context,
      rejected,
      await prepareCliSessionHistoryInput({
        messages: rejected.reseedMessages,
        retryCaptions: rejected.retryCaptions,
        prompt: context.params.prompt,
        workspaceDir: dir,
      }),
    );
    for (const code of ["cli_resume_at_unsupported", undefined]) {
      await runFresh(code);
      const replacement = execute.mock.calls.at(-1)?.[0];
      expect(replacement?.promptContext?.forkInputImages).toEqual(opening.forkImages);
      if (captioned) {
        expectOpeningRequest(replacement);
      }
      expect(replacement?.promptContext?.prependContext).not.toMatch(
        /STOPPED-123|BEGIN-FABLE|unrelated queued input/,
      );
    }
    assert(context.freshForkImageContext);
    context.openClawHistoryPrompt = context.freshForkImageContext;
    context.beforeModelRequest = async ({ prompt }) => ({ prompt });
    await runFresh();
    expect(execute.mock.calls.at(-1)?.[0].promptContext?.forkInputImages).toBeUndefined();
    context.openClawHistoryPrompt = undefined;
    context.reusableCliSession = { mode: "none" };
    context.params.cliSessionResumeAt = undefined;
    context.resumeContext = opening.resumeContext;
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
    rememberCliForkRequester(requesterTarget, checkpointLeaf, requester);
    expect((await fresh("cwd", leaf, taskId)).forkImages).toEqual([steered]);
  }
  expect(quoted.match(/old stopped reply/gu) ?? []).toHaveLength(
    checkpoint === "compaction summary" ? 1 : 0,
  );
});
