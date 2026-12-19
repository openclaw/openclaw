import { createHash } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, expect, it } from "vitest";
import { buildAgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import { rotateAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { bindUserTurnTranscriptAnnotation } from "../../sessions/user-turn-transcript-annotation.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "./session-accessor.js";
import {
  stageSessionPendingInput,
  prepareForeignLiveSessionPendingInputEntries,
  type SessionPendingInputReceipt,
} from "./session-accessor.pending-inputs.js";
import { useTempSessionsFixture } from "./test-helpers.js";

const fixture = useTempSessionsFixture("pending-input-mirror-replay-");
const receipts: SessionPendingInputReceipt[] = [];
afterEach(async () => {
  for (const receipt of receipts.splice(0)) {
    receipt.finish("interrupted", "failed");
    await receipt.settled?.();
  }
  await closeOpenClawAgentDatabasesAsync();
});

async function commitMirroredInput(execution: "same" | "distinct") {
  const runId = "announce:settle-workers";
  const executionRunId = execution === "same" ? runId : "native-execution";
  const scope = {
    agentId: "main",
    sessionKey: "agent:main:subagent:lead",
    sessionId: "lead-session",
    storePath: fixture.storePath(),
  };
  await upsertSessionEntryCore(scope, {
    sessionId: scope.sessionId,
    lifecycleRevision: "lead-lifecycle",
    activeWriterRunId: executionRunId,
    updatedAt: 1,
  });
  const recorder = createUserTurnTranscriptRecorder({
    input: {
      text: "Worker integration ready",
      display: false,
      idempotencyKey: `${runId}:user`,
      requesterOrigin: { operatorProfileId: "gateway-owner", sessionKey: scope.sessionKey },
      provenance: {
        kind: "inter_session",
        sourceTool: "subagent_settle",
        sourceSessionKey: "worker-b",
      },
    },
    target: { ...scope, sessionEntry: loadSessionEntry(scope) },
    trackInputCompletion: true,
  });
  expect(await recorder.stageApproved?.({ runId, assertCurrent: () => {} })).toBe(true);
  await recorder.persistApproved();
  const original = structuredClone(
    expectDefined(recorder.getPersistedMessage?.(), "admitted input"),
  );
  const annotate = expectDefined(
    bindUserTurnTranscriptAnnotation({
      recorder,
      target: scope,
      runId: executionRunId,
      assertCurrent: () => {},
    }),
    "native annotation owner",
  );
  const upstreamUserText = "Native harness context\nWorker integration ready";
  await annotate({
    mirrorIdentity: "native-turn:prompt",
    mirrorOrigin: "codex-app-server",
    upstreamUserText,
    mirrorSourceFingerprint: createHash("sha256")
      .update(JSON.stringify({ role: "user", content: original.content, upstreamUserText }))
      .digest("hex")
      .slice(0, 32),
  });
  const committed = structuredClone(
    expectDefined(recorder.getPersistedMessage?.(), "native prompt"),
  );
  expect(committed).toMatchObject({
    idempotencyKey: `${runId}:user`,
    __openclaw: { runId: executionRunId },
  });
  const transcript = await loadTranscriptEvents(scope);
  recorder.finishPendingInput?.("interrupted", "failed");
  await closeOpenClawAgentDatabasesAsync();
  rotateAgentEventLifecycleGeneration();
  const replay = async (message: PersistedUserTurnMessage = original) => {
    const receipt = await stageSessionPendingInput(scope, {
      runId,
      message,
      trackCompletion: true,
      replaySourceSessionKeys: ["worker-a", "worker-b"],
      assertCurrent: () => {},
    });
    if (receipt) {
      receipts.push(receipt);
    }
    return expectDefined(receipt, "replayed input");
  };
  return { scope, original, committed, transcript, replay };
}

it.each(["same", "distinct"] as const)(
  "replays a committed native prompt with %s execution identity without duplication",
  async (execution) => {
    const { scope, original, committed, transcript, replay } = await commitMirroredInput(execution);
    const receipt = await replay({
      ...original,
      provenance: { ...original.provenance, kind: "inter_session", sourceSessionKey: "worker-a" },
    });
    expect(receipt.state).toBe("queued");
    expect(receipt.message).toEqual(committed);
    const readForeign = await prepareForeignLiveSessionPendingInputEntries(scope);
    expect(await readForeign()).toEqual(new Map([[receipt.inputId, committed.idempotencyKey]]));
    expect(
      await receipt.runAsync!(async () =>
        (await prepareForeignLiveSessionPendingInputEntries(scope))(),
      ),
    ).toEqual(new Map());
    expect(receipt.run(() => "continued")).toBe("continued");
    const outcome = buildAgentRunTerminalOutcome({ status: "ok" });
    await expect(receipt.completeAsync!(outcome)).resolves.toEqual(outcome);
    expect(await loadTranscriptEvents(scope)).toEqual(transcript);
    receipt.finish("interrupted", "failed");
    await receipt.settled?.();
    expect(await readForeign()).toEqual(new Map());
  },
);

it.each(["same", "distinct"] as const)(
  "rejects changed native prompt content and requester facts with %s execution identity",
  async (execution) => {
    const { scope, original, transcript, replay } = await commitMirroredInput(execution);
    const requesterOrigin = expectDefined(
      original["__openclaw"]?.requesterOrigin,
      "requester origin",
    );
    const changed: PersistedUserTurnMessage[] = [
      { ...original, content: "Different result" },
      {
        ...original,
        __openclaw: {
          ...original["__openclaw"],
          requesterOrigin: { ...requesterOrigin, operatorProfileId: "other" },
        },
      },
      { ...original, __openclaw: { ...original["__openclaw"], unexpected: "extra metadata" } },
    ];
    for (const message of changed) {
      await expect(replay(message)).rejects.toThrow(/conflicts|does not match/);
    }
    expect(await loadTranscriptEvents(scope)).toEqual(transcript);
  },
);
