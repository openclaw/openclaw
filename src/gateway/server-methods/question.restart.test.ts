import { expect, it, vi } from "vitest";
import { formatRestartedQuestionResult } from "../../agents/tools/ask-user-tool-normalization.js";
import * as sessionEvents from "../../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.sqlite-entry-replace.js";
import { readSessionTranscriptContextMessages } from "../../config/sessions/session-accessor.sqlite-model-context.js";
import { preparePhysicalSessionStorePath } from "../../config/sessions/session-store-path.js";
import {
  clearAgentRunContext,
  registerAgentRunContext,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { QuestionManager } from "../question-manager.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import {
  persistRunningSessionsForRestart,
  resumeMarkedSessions,
} from "../session-restart-resume.js";
import * as systemTurnAuthority from "../session-sharing-authorization-async.js";
import { sharingPolicyClient } from "../session-sharing.test-utils.js";
import * as support from "./question.test-support.js";

support.installQuestionTestHooks();
const cfg = { agents: { entries: { main: {} } } };
const { agentId, sessionKey, runId } = support.requestParams;

async function restartGateway() {
  await persistRunningSessionsForRestart({ cfg, questions: support.manager.carryForRestart() });
  releaseAgentRunDelegatedAuthority(support.requesterAuthority);
  clearAgentRunContext(runId);
  support.replaceQuestionManager(new QuestionManager(createTestGatewayScheduler()));
  const context = createContext([], () => cfg);
  context.questionManager = support.manager;
  context.broadcast = support.broadcast;
  await resumeMarkedSessions({ context, signal: new AbortController().signal, log: { warn() {} } });
}

function withAskingSession(run: (readerId: string) => Promise<void>) {
  return withOpenClawTestState({ scenario: "minimal" }, async () => {
    vi.useRealTimers();
    setRuntimeConfigSnapshot(cfg);
    const reader = ensureProfileForEmail("question-reader@example.test");
    replaceSessionEntrySync(
      { agentId, sessionKey },
      {
        sessionId: "asking",
        updatedAt: 1,
        createdActor: { type: "human", source: "profile", id: reader.id },
      },
    );
    registerAgentRunContext(runId, { sessionKey, agentId, sessionId: "asking" });
    // mock-isolation: a session turn's recorded principal is outside this boundary.
    vi.spyOn(systemTurnAuthority, "prepareSessionSystemTurnAuthority").mockResolvedValue(undefined);
    vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockReturnValue({
      id: "session-turn",
      accepted: Promise.resolve({ ok: true }),
      settled: new Promise(() => {}),
      cancel: () => false,
    });
    const profiles = await prepareUserProfileCatalog();
    try {
      await run(reader.id);
    } finally {
      profiles.release();
    }
  });
}

it("keeps an ordinary question answerable across restarts and continues the session once", () =>
  withAskingSession(async (readerId) => {
    const enqueue = vi.mocked(sessionEvents.enqueueSessionEventForHost);
    const otherClient = sharingPolicyClient({
      user: readerId,
      scopes: ["operator.questions", "operator.read"],
    });
    const reached: unknown[][] = [];
    support.broadcast.mockImplementation((event, payload, options) => {
      if (options?.questionRecipient?.(otherClient)) {
        reached.push([event, payload]);
      }
    });
    const requested = await support.callQuestionRpc(
      "question.request",
      { ...support.requestParams, timeoutMs: 60_000 },
      { client: support.adminRequestClient },
    );
    const id = (requested[1] as { id: string }).id;
    reached.length = 0;
    const carried = support.manager.carryForRestart();
    expect(carried.map(({ record }) => record.id)).toEqual([id]);
    expect(
      (
        await support.callQuestionRpc("question.resolve", {
          id,
          answers: { answers: { destination: ["Rome"] } },
        })
      )[2],
    ).toMatchObject({ code: "UNAVAILABLE" });
    await restartGateway();
    await restartGateway();
    expect((await support.callQuestionRpc("question.list", {}))[1]).toMatchObject({
      questions: [{ id, status: "pending" }],
    });
    expect(reached.at(-1)).toEqual([
      "question.requested",
      expect.objectContaining({ id, status: "pending" }),
    ]);
    expect(enqueue).not.toHaveBeenCalled();
    replaceSessionEntrySync(
      { agentId, sessionKey },
      {
        sessionId: "current",
        updatedAt: 2,
        createdActor: { type: "human", source: "profile", id: readerId },
      },
    );
    const answer = { id, answers: { answers: { destination: ["Paris"] } } };
    expect((await support.callQuestionRpc("question.resolve", answer))[0]).toBe(true);
    await vi.waitFor(() =>
      expect(reached.at(-1)).toEqual([
        "question.resolved",
        { id, status: "answered", answers: { answers: { destination: ["Paris"] } } },
      ]),
    );
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1), 10_000);
    expect(enqueue).toHaveBeenCalledWith(
      formatRestartedQuestionResult(support.manager.get(id)!),
      expect.objectContaining({ source: "tool_handoff", contextKey: `question:${id}` }),
    );
    expect(formatRestartedQuestionResult(support.manager.get(id)!)).toContain("Destination: Paris");
    expect((await support.callQuestionRpc("question.resolve", answer))[2]).toMatchObject({
      details: { reason: "QUESTION_ALREADY_TERMINAL" },
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
  }));

it("never carries host-authorized or secret questions across a restart", () =>
  withAskingSession(async () => {
    const hostAuthorized = support.manager.request({
      ...support.requestParams,
      timeoutMs: 60_000,
      authorizeClient: () => true,
    });
    const ids = [hostAuthorized.id, await support.requestSecretQuestion()];
    await restartGateway();
    for (const id of ids) {
      const [ok, , error] = await support.callQuestionRpc(
        "question.get",
        { id },
        { client: support.adminRequestClient },
      );
      expect(ok).toBe(false);
      expect(error).toMatchObject({ details: { reason: "QUESTION_NOT_FOUND" } });
    }
  }));

it("does not replace an unavailable recorded requester with the session principal", () =>
  withAskingSession(async () => {
    vi.mocked(systemTurnAuthority.prepareSessionSystemTurnAuthority).mockRestore();
    const record = support.manager.request({ ...support.requestParams, timeoutMs: 60_000 });
    replaceSessionEntrySync(
      { agentId, sessionKey },
      {
        sessionId: "asking",
        updatedAt: 1,
        resumeAfterRestart: { operatorSource: { kind: "unavailable", reason: "no-auth-method" } },
      },
    );
    await restartGateway();
    await restartGateway();
    expect(
      (
        await support.callQuestionRpc("question.resolve", {
          id: record.id,
          answers: { answers: { destination: ["Paris"] } },
        })
      )[0],
    ).toBe(true);
    const storePath = await preparePhysicalSessionStorePath({ agentId, sessionKey }, cfg);
    await vi.waitFor(() => {
      const history = readSessionTranscriptContextMessages(
        { agentId, sessionKey, sessionId: "asking", storePath },
        (messages) => JSON.stringify([...messages]),
      );
      expect(history).toContain("Destination: Paris");
      expect(history).toContain("Send a message to continue from it");
    }, 10_000);
    expect(sessionEvents.enqueueSessionEventForHost).not.toHaveBeenCalled();
  }));
