import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import {
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../../../config/sessions/session-message-rewrite.js";
import { admitSessionShellCall } from "../../../config/sessions/session-shell-call.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { stripSessionsYieldArtifacts } from "./attempt-sessions-yield.js";
import { normalizeCompactionRecoveryTranscriptTail } from "./attempt-transcript-helpers.js";

type Caller = "recovery" | "yield";
type Exit = "none" | "after" | "loaded";

const user = { role: "user" as const, content: "Continue the task", timestamp: 1 };

async function cleanUpAfterExit(params: {
  caller: Caller;
  bounded: boolean;
  exit: Exit;
  editedBeforeReply?: boolean;
}) {
  const { caller, bounded, exit } = params;
  await withOpenClawTestState({ label: "late-notice" }, async (state) => {
    const runId = "running-turn";
    const target = {
      agentId: "main",
      sessionId: "late-notice",
      sessionKey: "agent:main:late-notice",
      storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
      expectedWriterRunId: runId,
      expectedLifecycleRevision: "revision",
    };
    await upsertSessionEntryCore(target, {
      sessionId: target.sessionId,
      updatedAt: 1,
      activeWriterRunId: runId,
      lifecycleRevision: target.expectedLifecycleRevision,
    });
    const openManager = async () =>
      guardSessionManager(
        await SessionManager.openAsync(
          target,
          state.workspaceDir,
          bounded ? { maxBytes: 64_000, maxEvents: 20 } : undefined,
        ),
        { agentId: target.agentId, sessionKey: target.sessionKey },
      );
    let sessionManager = await openManager();
    const receipt = await admitSessionShellCall({
      target,
      fallbackFence: target,
      runId,
      callId: "background-call",
      captureNotice: async () => undefined,
    });
    const asked = await sessionManager.appendMessageWithTranscriptAnchorAsync(user);
    if (params.editedBeforeReply) {
      const edited =
        asked.anchor &&
        (await rewritePreparedTranscriptMessageAtAnchor(asked.anchor, () => ({
          ...asked.message,
          __openclaw: { steerTargetRunId: "steered-run" },
        })));
      expect(edited?.generation).toBe(asked.anchor?.generation);
    }
    const failed = makeAgentAssistantMessage({
      content: [],
      stopReason: caller === "yield" ? "aborted" : "error",
      errorMessage: "stopped",
      timestamp: 2,
    });
    const failedId = await sessionManager.appendMessageAsync(failed);
    const exitIds = async () =>
      (await loadTranscriptEvents(target)).flatMap((event) =>
        isRecord(event) &&
        isRecord(event.message) &&
        event.message.customType === "openclaw:shell-approval-outcome"
          ? [event.id]
          : [],
      );
    if (exit !== "none") {
      await receipt.recordDeferredOutcome(
        { kind: "exited", exitCode: 0 },
        { requireAdmittingWriter: true, noticeStored: exit === "loaded" },
      );
    }
    const exits = await exitIds();
    expect(exits).toHaveLength(exit === "none" ? 0 : 1);
    if (exit === "loaded") {
      sessionManager = await openManager();
    }

    const messages = [user, failed];
    const activeSession = { agent: { state: { messages } }, messages, sessionManager };
    if (caller === "recovery") {
      await normalizeCompactionRecoveryTranscriptTail({ activeSession, sessionManager });
    } else {
      await stripSessionsYieldArtifacts(activeSession);
    }

    const hidden = bounded && exit === "loaded";
    const nextId = await sessionManager.appendMessageAsync({
      ...user,
      content: "Next",
      timestamp: 4,
    });
    const stored = (await loadTranscriptEvents(target)).filter(isRecord);
    expect(stored.map((event) => event.id)).not.toContain(failedId);
    expect(
      stored.filter((event) => event.type === "message").map((event) => [event.id, event.parentId]),
    ).toEqual([
      [asked.entryId, null],
      ...exits.map((id) => [id, asked.entryId]),
      [nextId, hidden ? asked.entryId : (exits[0] ?? asked.entryId)],
    ]);
    expect(sessionManager.getBranch()).toEqual((await openManager()).getBranch());
  });
}

it.each(
  (["recovery", "yield"] as const).flatMap((caller) =>
    [false, true].flatMap((bounded) =>
      (["after", "loaded"] as const).map((exit) => ({ caller, bounded, exit })),
    ),
  ),
)(
  "keeps a command exit stored behind the failed reply ($caller, bounded=$bounded, exit=$exit)",
  cleanUpAfterExit,
);

it.each([{ exit: "none" as const }, { exit: "after" as const }])(
  "shows an edit made before the failed reply (exit=$exit)",
  async ({ exit }) =>
    cleanUpAfterExit({ caller: "recovery", bounded: false, exit, editedBeforeReply: true }),
);
