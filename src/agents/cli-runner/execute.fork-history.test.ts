import path from "node:path";
import { assert, expect, it, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { forkCliSessionBindings } from "../../config/sessions/cli-session-binding.js";
import {
  forkSessionFromParentTranscript,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import { appendInjectedAssistantMessageToTranscript } from "../../gateway/server-methods/chat-transcript-inject.js";
import type { CliBackendExecuteContext } from "../../plugins/cli-backend.types.js";
import { STOPPED_PARTIAL_MODEL_TAG } from "../../shared/transcript-only-openclaw-assistant.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { requireArgAfter } from "../cli-runner.test-helpers.js";
import { persistCliCompactionCheckpoint, readCliCompactionInputTip } from "../cli-session-store.js";
import { SessionManager } from "../sessions/session-manager.js";
import { persistCliAssistantTranscript } from "./cli-run-transcript.js";
import {
  closePluginTestAdmissions,
  createExecution,
  SUCCESS_RESULT,
} from "./execute-plugin.test-support.js";
import { executePreparedCliRun } from "./execute.js";
import { buildCliCurrentPrompt } from "./prompt-context.js";
import { loadCliSessionPromptContext, readCliForkCheckpointEntryId } from "./session-history.js";

const forkAt = it.for(["reply", "compaction summary", "summary at reset"] as const);

forkAt("replays the stopped turn after a pinned %s", async (checkpoint, { onTestFinished }) => {
  const dir = useSessionStoreTempDirs(onTestFinished, "openclaw-fork-history-").make();
  const { context } = await createExecution({
    config: {},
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
  const replyTip = await readCliCompactionInputTip(parent);
  const rewrite = async (pin: string, inputTip?: typeof replyTip) => {
    await persistCliCompactionCheckpoint({
      ...parent,
      provider: "claude-cli",
      expectedSession: parentEntry,
      inputTip,
      binding: { ...native, resumeCheckpointId: pin },
    });
    const saved = await readSessionEntryReadOnlyInWorker({
      ...parent,
      readConsistency: "latest",
    });
    assert(saved?.cliSessionBindings?.["claude-cli"]?.resumeCheckpointId === pin);
    parentEntry = saved;
  };
  if (checkpoint !== "reply") {
    await appendUser("before compaction", "old-stop:user");
    const before = await appendInjectedAssistantMessageToTranscript({
      ...parent,
      message: "old stopped reply",
      abortMeta: { aborted: true, origin: "rpc", runId: "old-stop" },
    });
    assert(before.ok);
    if (checkpoint === "summary at reset") {
      await rewrite("previous-summary", replyTip);
      const manager = await SessionManager.openAsync(parent);
      await manager.appendResetBoundaryAsync("reset");
    }
    await rewrite("summary-checkpoint", await readCliCompactionInputTip(parent));
  }
  await appendUser("Remember STOPPED-123", "stopped:user");
  const partial = await appendInjectedAssistantMessageToTranscript({
    ...parent,
    message: "BEGIN-FABLE" + "```x".repeat(748),
    abortMeta: { aborted: true, origin: "rpc", runId: "stopped" },
  });
  assert(partial.ok);
  if (checkpoint === "compaction summary") {
    await rewrite("next-summary"); // Rewriting the native prefix did not consume the local stop.
  }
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
  const binding = forkCliSessionBindings(parentEntry, target.sessionId, () => true)?.["claude-cli"];
  assert(binding?.forkNextResume);
  if (checkpoint === "reply") {
    expect(await readCliForkCheckpointEntryId(target, binding)).toBe(replyTip?.id);
  }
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
    parentEntry.cliSessionBindings?.["claude-cli"]?.resumeCheckpointId,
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
    expect
      .soft(quoted)
      .toContain(
        checkpoint === "reply"
          ? 'using "other-cli/other-model"'
          : 'using "openclaw/gateway-injected", "other-cli/other-model"',
      );
    expect
      .soft(quoted)
      .toContain(`mcp__openclaw__sessions_history(${JSON.stringify({ sessionKey, limit: 100 })})`);
  }
  expect(quoted).not.toMatch(/other model (question|answer)/u);
  expect(request.promptContext?.prependContext).not.toMatch(
    /already at checkpoint|saved anchor|parent only after fork|unrelated queued input|before compaction|old stopped reply/,
  );
});
