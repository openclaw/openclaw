import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatAudioTranscriptForDisplay,
  formatMediaUnderstandingBody,
} from "../../../packages/media-understanding-common/src/format.js";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { useSqliteWorkerFault } from "../../../test/helpers/sqlite-worker-fault.js";
import {
  bindChildSessionPublication,
  prepareChildSessionPublication,
} from "../../channels/message-access/child-session-publication.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  appendTranscriptMessage,
  listSessionPendingInputs,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import * as pendingInputs from "../../config/sessions/session-accessor.pending-inputs.js";
import { readSessionQueuedInputPage } from "../../config/sessions/session-pending-input-history.js";
import { useTempSessionsFixture } from "../../config/sessions/test-helpers.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureGatewayRootWorkReleaseObserver } from "../../process/gateway-work-admission.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { MEDIA_ONLY_USER_TEXT } from "../../sessions/user-turn-media.js";
import {
  createUserTurnTranscriptRecorder,
  type UserTurnTranscriptRecorder,
} from "../../sessions/user-turn-transcript.js";
import {
  closeOpenClawAgentDatabasesForTest,
  closeOpenClawAgentDatabasesAsync,
} from "../../state/openclaw-agent-db.js";
import { executeAgentTurn } from "./agent-runner-execution.js";
import { runMemoryFlushIfNeeded } from "./agent-runner-memory.js";
import { executeFollowupTurn } from "./followup-turn-execution.js";
import { buildInboundUserContext } from "./inbound-meta.js";
import {
  admitFollowupRunLifecycle,
  enqueueFollowupRun,
  scheduleFollowupDrain,
  type FollowupRun,
} from "./queue.js";
import { createQueueTestRun } from "./queue.test-helpers.js";
import { clearFollowupQueue, getExistingFollowupQueue } from "./queue/state.js";
import { bindQueuedMessageRefresh } from "./queued-message-refresh.js";
import { createTypingController } from "./typing.js";

vi.mock("./agent-runner-execution.js", () => ({ executeAgentTurn: vi.fn() }));
// mock-isolation: Exercise real input custody with controlled maintenance failures, without loading provider compaction.
vi.mock("./agent-runner-memory.js", () => ({
  runMemoryFlushIfNeeded: vi.fn(),
}));

const fault = useSqliteWorkerFault([
  {
    name: "fail_second_source",
    match: /^insert into transcript_events\b/u,
    sql: `CREATE TEMP TRIGGER fail_second_source BEFORE INSERT ON main.transcript_events
      WHEN instr(NEW.event_json, 'second:user') > 0
      BEGIN SELECT RAISE(ABORT, 'injected second source failure'); END;`,
  },
]);

describe("followup queue durable input consumption", () => {
  const fixture = useTempSessionsFixture("openclaw-queue-pending-");
  let config: OpenClawConfig;
  let caseSequence = 0;
  let sessionKey = "";
  const sessionId = "queue-pending-session";
  const recorders: UserTurnTranscriptRecorder[] = [];
  const scope = () => ({ agentId: "main", sessionId, sessionKey, storePath: fixture.storePath() });

  beforeEach(async () => {
    config = { session: { store: fixture.storePath() } };
    setRuntimeConfigSnapshot(config);
    sessionKey = `agent:main:queue-pending-${++caseSequence}`;
    vi.mocked(executeAgentTurn).mockReset();
    vi.mocked(runMemoryFlushIfNeeded).mockReset();
    await upsertSessionEntryCore(scope(), { sessionId, updatedAt: 1 });
  });

  afterEach(async () => {
    clearFollowupQueue(sessionKey, "reset");
    for (const recorder of recorders.splice(0)) {
      recorder.finishPendingInput?.("interrupted", "failed");
    }
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
    clearRuntimeConfigSnapshot();
  });

  const createStagedRun = async (runId: string) => {
    const beforeMessageWrite = vi.fn((params: { message: PersistedUserTurnMessage }) => ({
      ...params.message,
      content: `${runId} approved`,
    }));
    const recorder = createUserTurnTranscriptRecorder({
      input: { text: `${runId} private source`, idempotencyKey: `${runId}:user` },
      target: { ...scope(), sessionEntry: undefined, config },
      beforeMessageWrite,
      updateMode: "none",
    });
    recorders.push(recorder);
    expect(await recorder.stageApproved?.({ runId, assertCurrent: () => {} })).toBe(true);
    const run = Object.assign(
      createQueueTestRun({ prompt: `${runId} approved`, messageId: runId }),
      {
        transcriptPrompt: `${runId} private source`,
        userTurnTranscriptRecorder: recorder,
        currentInboundContext: { text: `${runId} runtime context` },
        turnAdoptionLifecycle: { admission: "cancel-only", onAdopted: async () => {} },
      } satisfies Partial<FollowupRun>,
    );
    Object.assign(run.run, { agentId: "main", sessionKey, sessionId, config });
    return { run, beforeMessageWrite };
  };

  const persistQueuedRun = async (run: FollowupRun) => {
    const recorder = run.userTurnTranscriptRecorder;
    assert(recorder?.withPendingInput, "queued turn is missing its transcript owner");
    return await recorder.withPendingInput(() => recorder.persistApproved());
  };

  const enqueue = (...runs: FollowupRun[]) => {
    for (const run of runs) {
      expect(enqueueFollowupRun(sessionKey, run, { mode: "collect", debounceMs: 0 })).toBe(true);
    }
  };
  const drain = async (consume = async (_run: FollowupRun, _index: number) => {}) => {
    const calls: FollowupRun[] = [];
    const failures: unknown[] = [];
    scheduleFollowupDrain(sessionKey, async (run) => {
      calls.push(run);
      try {
        await consume(run, calls.length - 1);
      } catch (error) {
        failures.push(error);
      }
    });
    await vi.waitFor(() => expect(getExistingFollowupQueue(sessionKey)).toBeUndefined());
    expect(failures).toEqual([]);
    return calls;
  };
  const loadMessages = async (target = scope()) =>
    (await loadTranscriptEvents(target))
      .filter(isRecord)
      .filter((event) => event.type === "message");
  const expectWrites = (...sources: Awaited<ReturnType<typeof createStagedRun>>[]) => {
    for (const { beforeMessageWrite } of sources) {
      expect(beforeMessageWrite).toHaveBeenCalledOnce();
    }
  };
  const pending = () => listSessionPendingInputs(scope());
  const pair = async () =>
    [await createStagedRun("first"), await createStagedRun("second")] as const;
  const collected = (...texts: string[]) =>
    `[Queued messages while agent was busy]\n\n${texts.map((text, i) => `---\nQueued #${i + 1}\n${text}`).join("\n\n")}`;

  it("rejects a different run ID when reattaching a relinquished native queued input", async () => {
    const message = {
      role: "user",
      content: "Retain the original accepted native run identity.",
      idempotencyKey: "native-run-identity:user",
      timestamp: 1,
    } satisfies PersistedUserTurnMessage;
    const receipts: pendingInputs.SessionPendingInputReceipt[] = [];
    try {
      const original = await pendingInputs.stageSessionPendingInput(scope(), {
        runId: "native-original",
        message,
        assertCurrent() {},
      });
      assert(original, "Expected the original native receipt");
      receipts.push(original);
      original.relinquish();
      await original.settled?.();
      await expect(
        pendingInputs
          .stageSessionPendingInput(scope(), {
            runId: "native-different",
            message,
            reattachInputId: original.inputId,
            assertCurrent() {},
          })
          .then((receipt) => {
            if (receipt) {
              receipts.push(receipt);
            }
            return receipt;
          }),
      ).rejects.toThrow("Pending input idempotency key conflicts with the accepted input");
      await expect(
        pendingInputs.stageSessionPendingInput(scope(), {
          runId: "native-original",
          message,
          reattachInputId: "another-queued-input",
          assertCurrent() {},
        }),
      ).rejects.toThrow("Pending input ownership ended");
      expect((await pending()).items).toMatchObject([
        { runId: "native-original", state: "queued", message },
      ]);
      expect((await readSessionQueuedInputPage(scope())).rows).toMatchObject([
        { run_id: "native-original", state: "queued" },
      ]);
      expect(await loadMessages()).toEqual([]);
    } finally {
      for (const receipt of receipts) {
        if (receipt.state === "consumed") {
          receipt.release();
        } else {
          receipt.relinquish();
        }
        await receipt.settled?.();
      }
    }
  });

  it("admits one native owner when authorized retries race to reattach a relinquished queued input", async () => {
    const runId = "native-reattach-race";
    const message = {
      role: "user",
      content: "Execute the accepted native input exactly once.",
      idempotencyKey: `${runId}:user`,
      timestamp: 1,
    } satisfies PersistedUserTurnMessage;
    const receipts: pendingInputs.SessionPendingInputReceipt[] = [];
    try {
      const original = await pendingInputs.stageSessionPendingInput(scope(), {
        runId,
        message,
        assertCurrent() {},
      });
      assert(original, "Expected the original native receipt");
      receipts.push(original);
      original.relinquish();
      await original.settled?.();
      const attempts = await Promise.allSettled(
        [scope(), scope()].map((target) =>
          pendingInputs.stageSessionPendingInput(target, {
            runId,
            message,
            reattachInputId: original.inputId,
            assertCurrent() {},
          }),
        ),
      );
      const admitted = attempts.flatMap((result) =>
        result.status === "fulfilled" && result.value ? [result.value] : [],
      );
      receipts.push(...admitted);
      const refused = attempts.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      expect(admitted).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(refused[0]).toMatchObject({
        message: expect.stringMatching(/already admitted|already has a live owner/u),
      });
      const winner = admitted[0];
      assert(winner, "Expected one native reattachment owner");
      const execute = vi.fn(async () => appendTranscriptMessage(scope(), { message }));
      await winner.run(execute);
      expect(execute).toHaveBeenCalledOnce();
      winner.release();
      await winner.settled?.();
      const messages = await loadMessages();
      expect(messages).toHaveLength(1);
      expect(messages).toMatchObject([{ message }]);
      expect((await pending()).items).toEqual([]);
    } finally {
      for (const receipt of receipts) {
        if (receipt.state === "consumed") {
          receipt.release();
        } else {
          receipt.relinquish();
        }
        await receipt.settled?.();
      }
    }
  });

  it("preserves the committed prefix when a native batch falls back after a later source write fails", async () => {
    const [first, second] = await pair();
    await persistQueuedRun(first.run);
    fault.enable();
    try {
      await expect(persistQueuedRun(second.run)).rejects.toThrow("injected second source failure");
    } finally {
      fault.disable();
    }
    expect(first.run.userTurnTranscriptRecorder?.hasPersisted()).toBe(true);
    expect(second.run.userTurnTranscriptRecorder?.hasPersisted()).toBe(false);
    const before = await loadTranscriptEvents(scope());
    enqueue(first.run, second.run);
    const calls = await drain(async (run) => {
      await admitFollowupRunLifecycle(run);
      await persistQueuedRun(run);
    });
    expect(
      calls.map(({ prompt, userTurnTranscriptRecorder }) => [prompt, userTurnTranscriptRecorder]),
    ).toEqual([
      ["first approved", first.run.userTurnTranscriptRecorder],
      ["second approved", second.run.userTurnTranscriptRecorder],
    ]);
    const after = await loadTranscriptEvents(scope());
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.filter(isRecord).filter((event) => event.type === "message")).toMatchObject([
      { message: { content: "first approved", idempotencyKey: "first:user" } },
      { message: { content: "second approved", idempotencyKey: "second:user" } },
    ]);
    expect((await pending()).items).toEqual([]);
    expectWrites(first, second);
  });

  it.each([true, false])(
    "admits the source before reading or staging an edit (allowed: %s)",
    async (allowed) => {
      const recorder = createUserTurnTranscriptRecorder({
        input: { text: "Thursday", idempotencyKey: "source-edit:user" },
        target: { ...scope(), sessionEntry: undefined, config },
        updateMode: "none",
      });
      recorders.push(recorder);
      const prepare = vi.fn(async () => (allowed ? () => {} : null));
      const read = vi.fn(async () => "Friday");
      const run = createQueueTestRun(
        {
          prompt: "Thursday",
          transcriptPrompt: "Thursday",
          userTurnTranscriptRecorder: recorder,
          turnAdoptionLifecycle: {
            admission: "exclusive",
            onAdopted() {},
            queuedMessage: { original: "Thursday", read },
          },
        },
        { agentId: "main", sessionKey, sessionId, config },
      );
      bindChildSessionPublication(run.run, sessionKey, () => {}, prepare);
      bindQueuedMessageRefresh(run, {});
      const refresh = await recorder.prepareQueuedMessage?.(new AbortController().signal);
      expect(read).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(await recorder.stageApproved?.({ runId: "source-edit", assertCurrent() {} })).toBe(
        true,
      );
      refresh?.finish(true);
      expect((await pending()).items[0]?.message.content).toBe(allowed ? "Friday" : "Thursday");
      if (allowed) {
        await expect(prepareChildSessionPublication(run.run)).resolves.toBeUndefined();
      } else {
        await expect(prepareChildSessionPublication(run.run)).rejects.toMatchObject({
          name: "ChannelRunAuthorizationError",
          disposition: "denied",
        });
      }
      expect(prepare).toHaveBeenCalledOnce();
    },
  );

  it.for(["text", "discord-media", "legacy-media"] as const)(
    "refuses a queued edit after its save fails and source access is revoked (%s)",
    async (kind, { signal }) => {
      const prepared = kind !== "text";
      const read = vi.fn(async () => "Friday");
      const { createFollowupRunner } = await import("./followup-runner.js");
      let allowed = true;
      const decisions: boolean[] = [];
      const modelInputs: string[] = [];
      const beforeMessageWrite = vi.fn(
        ({ message }: { message: PersistedUserTurnMessage }) => message,
      );
      beforeMessageWrite.mockImplementationOnce(() => {
        allowed = false;
        throw new Error("busy");
      });
      const caption = prepared ? "Thursday\n\n[discord attachment unavailable]" : "Thursday";
      const outputs = [
        {
          kind: "audio.transcription" as const,
          attachmentIndex: 0,
          provider: "test",
          text: "Current speech",
        },
      ];
      const media = [
        { path: "/fixtures/current.ogg", contentType: "audio/ogg", transcribed: true },
      ];
      const prompt = prepared ? formatMediaUnderstandingBody({ body: caption, outputs }) : caption;
      const transcript = prepared
        ? formatAudioTranscriptForDisplay({ caption: "Thursday", transcript: "Current speech" })
        : caption;
      const recorder = createUserTurnTranscriptRecorder({
        input: {
          text: transcript,
          idempotencyKey: "retry-edit:user",
          ...(prepared ? { media } : {}),
        },
        target: { ...scope(), sessionEntry: undefined, config },
        beforeMessageWrite,
        updateMode: "none",
      });
      recorders.push(recorder);
      const run = createQueueTestRun(
        {
          prompt,
          summaryLine: prompt,
          transcriptPrompt: transcript,
          messageId: "retry-edit",
          userTurnTranscriptRecorder: recorder,
          turnAdoptionLifecycle: {
            admission: "exclusive",
            onAdopted() {},
            queuedMessage: {
              original: "Thursday",
              ...(kind === "legacy-media" ? {} : { deleted: false }),
              read,
            },
          },
        },
        { agentId: "main", sessionKey, sessionId, config },
      );
      bindChildSessionPublication(
        run.run,
        sessionKey,
        () => {},
        async () => {
          decisions.push(allowed);
          return allowed ? () => {} : null;
        },
      );
      bindQueuedMessageRefresh(
        run,
        prepared
          ? { MediaUnderstanding: outputs, MediaUnderstandingTranscriptText: transcript, media }
          : {},
      );
      vi.mocked(executeAgentTurn).mockImplementation(async ({ followupRun }) => {
        try {
          await prepareChildSessionPublication(followupRun.run);
        } catch (error) {
          expect(error).toMatchObject({
            name: "ChannelRunAuthorizationError",
            disposition: "denied",
          });
          return {
            runId: "retry-edit",
            outcome: { kind: "rejected", payload: { text: "refused" } },
          };
        }
        modelInputs.push(followupRun.prompt);
        return { runId: "retry-edit", outcome: { kind: "rejected", payload: { text: "done" } } };
      });
      enqueue(run);
      scheduleFollowupDrain(
        sessionKey,
        createFollowupRunner({
          storePath: fixture.storePath(),
          sessionKey,
          typingMode: "never",
          defaultModel: "gpt-test",
        }),
      );
      await withinTest(run.controllerInput!.settlement.promise, signal);
      expect(beforeMessageWrite).toHaveBeenCalledTimes(2);
      expect(modelInputs).toEqual([]);
      expect(decisions.at(-1)).toBe(false);
      expect(read).toHaveBeenCalledTimes(kind === "legacy-media" ? 0 : 1);
    },
  );

  it.for([
    ["/updated", false],
    ["", false],
    ["/updated", true],
  ] as const)(
    "refreshes a waiting caption: %j (rebind=%s)",
    async ([latest, rebind], { signal }) => {
      const executionSessionId = rebind ? sessionId + "-rebound" : sessionId;
      const { createFollowupRunner } = await import("./followup-runner.js");
      const beforeMessageWrite = vi.fn(
        ({ message }: { message: PersistedUserTurnMessage }) => message,
      );
      if (!rebind) {
        beforeMessageWrite.mockImplementationOnce(() => {
          throw new Error("busy");
        });
      }
      const recorder = createUserTurnTranscriptRecorder({
        input: {
          text: "",
          idempotencyKey: "edit:user",
          media: [{ path: "/tmp/photo.png", contentType: "image/png" }],
        },
        target: { ...scope(), sessionEntry: undefined, config },
        beforeMessageWrite,
        updateMode: "none",
      });
      recorders.push(recorder);
      const promptThreadId = latest ? "survivor" : undefined;
      let replyTarget = {
        messageId: "temporary",
        threadId: "temporary-thread",
        promptThreadId: latest ? "temporary" : undefined,
        timestamp: 2000,
      };
      const read = vi.fn(async (): Promise<string> => {
        replyTarget = {
          messageId: "survivor",
          threadId: "surviving-thread",
          promptThreadId,
          timestamp: 1000,
        };
        return latest;
      });
      if (!rebind) {
        read.mockResolvedValueOnce("temporary caption");
      }
      const turnAdoptionLifecycle = {
        admission: "exclusive" as const,
        onAdopted() {},
        queuedMessage: { original: "", read },
        readQueuedReplyTarget: () => replyTarget,
      };
      const prefix = "[media attached: photo.png]\n";
      const prompt = prefix + MEDIA_ONLY_USER_TEXT;
      const messageContext = {
        Provider: "slack",
        ChatType: "direct",
        MessageSid: "edit",
        MessageThreadId: latest ? "edit" : undefined,
        ReplyToId: "original-reply",
        Timestamp: 2000,
      };
      const context = buildInboundUserContext(messageContext).text;
      const expectedContext = buildInboundUserContext({
        ...messageContext,
        MessageSid: "survivor",
        MessageThreadId: promptThreadId,
        ReplyToId: undefined,
        Timestamp: 1000,
      }).text;
      const run = createQueueTestRun(
        {
          prompt,
          transcriptPrompt: prompt,
          summaryLine: "",
          messageId: "edit",
          sourceTurnId: "original-source",
          originatingThreadId: "original-thread",
          originatingReplyToId: "original-reply",
          currentInboundContext: {
            text: context,
            fragments: [{ kind: "conversation-data", text: context }],
          },
          userTurnTranscriptRecorder: recorder,
          turnAdoptionLifecycle,
        },
        {
          agentId: "main",
          sessionKey,
          sessionId,
          config,
          messageThreadId: latest ? "edit" : undefined,
        },
      );
      bindQueuedMessageRefresh(run, messageContext);
      vi.mocked(executeAgentTurn).mockImplementation(async ({ followupRun }) => {
        const message = await followupRun.userTurnTranscriptRecorder?.resolveMessage();
        assert(message);
        await appendTranscriptMessage(
          { ...scope(), sessionId: followupRun.run.sessionId },
          { message },
        );
        return { runId: "edited", outcome: { kind: "rejected", payload: { text: "done" } } };
      });
      enqueue(run);
      if (rebind) {
        await upsertSessionEntryCore(scope(), { sessionId: executionSessionId, updatedAt: 2 });
      }
      scheduleFollowupDrain(
        sessionKey,
        createFollowupRunner({
          storePath: fixture.storePath(),
          sessionKey,
          typingMode: "never",
          defaultModel: "gpt-test",
        }),
        undefined,
        rebind ? { from: sessionId, to: executionSessionId } : undefined,
      );
      await withinTest(run.controllerInput!.settlement.promise, signal);
      const expected = latest ? prefix + latest : prompt;
      expect(vi.mocked(executeAgentTurn).mock.calls[0]?.[0].followupRun.run.sessionId).toBe(
        executionSessionId,
      );
      expect(run.admissionSessionId).toBeUndefined();
      expect(run.currentInboundContext?.text).toContain('"message_id":"survivor"');
      expect(executeAgentTurn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          commandBody: expected,
          transcriptCommandBody: expected,
          followupRun: expect.objectContaining({
            messageId: "survivor",
            sourceTurnId: "original-source",
            originatingThreadId: "surviving-thread",
            originatingReplyToId: undefined,
            run: expect.objectContaining({
              messageThreadId: latest ? "surviving-thread" : undefined,
            }),
            currentInboundContext: expect.objectContaining({
              text: expect.stringContaining(expectedContext),
              fragments: [
                expect.objectContaining({
                  kind: "conversation-data",
                  text: expect.stringContaining(expectedContext),
                }),
              ],
            }),
          }),
        }),
      );
      expect(await loadMessages({ ...scope(), sessionId: executionSessionId })).toMatchObject([
        { message: { content: latest } },
      ]);
      expect(read).toHaveBeenCalledTimes(rebind ? 1 : 2);
    },
  );

  it.for(["keep", "remove", "deleted"] as const)(
    "keeps prepared pages only for surviving queued URLs: %s",
    async (change, { signal }) => {
      const keep = change === "keep";
      const deleted = change === "deleted";
      const { createFollowupRunner } = await import("./followup-runner.js");
      const url = "https://example.test/kept";
      const page = "Fetched page content";
      const original = "Read " + url + "\nRemove this message";
      const latest = keep ? "Read " + url : "Remove this message";
      let confirmedDeleted = false;
      const read = vi.fn(async () => {
        confirmedDeleted = deleted;
        return deleted ? undefined : latest;
      });
      const onAdopted = vi.fn(async () => {});
      if (deleted) {
        onAdopted.mockRejectedValueOnce(new Error("source retirement busy"));
      }
      const prompt = original + "\n\n" + page;
      const recorder = createUserTurnTranscriptRecorder({
        input: { text: prompt, idempotencyKey: "link:user" },
        target: { ...scope(), sessionEntry: undefined, config },
        updateMode: "none",
      });
      recorders.push(recorder);
      const run = createQueueTestRun(
        {
          prompt,
          transcriptPrompt: prompt,
          summaryLine: prompt,
          messageId: "link",
          ...(deleted ? { transcriptPrompt: "Separately formatted display text" } : {}),
          userTurnTranscriptRecorder: recorder,
          turnAdoptionLifecycle: {
            admission: "exclusive",
            onAdopted,
            queuedMessage: {
              original,
              get deleted() {
                return confirmedDeleted;
              },
              read,
            },
          },
        },
        { agentId: "main", sessionKey, sessionId, config },
      );
      bindQueuedMessageRefresh(run, { LinkUnderstanding: [page] }, (text) =>
        text.includes(url) ? page : "",
      );
      vi.mocked(executeAgentTurn).mockImplementation(async ({ followupRun }) => {
        const message = await followupRun.userTurnTranscriptRecorder?.resolveMessage();
        assert(message);
        await appendTranscriptMessage(scope(), { message });
        return { runId: "link", outcome: { kind: "rejected", payload: { text: "done" } } };
      });
      enqueue(run);
      scheduleFollowupDrain(
        sessionKey,
        createFollowupRunner({
          storePath: fixture.storePath(),
          sessionKey,
          typingMode: "never",
          defaultModel: "gpt-test",
        }),
      );
      await withinTest(run.controllerInput!.settlement.promise, signal);
      expect(onAdopted).toHaveBeenCalledTimes(deleted ? 2 : 1);
      expect(read).toHaveBeenCalledOnce();
      if (deleted) {
        expect(executeAgentTurn).not.toHaveBeenCalled();
        expect(await loadMessages()).toEqual([]);
        expect((await pending()).items).toEqual([]);
        return;
      }
      const expected = keep ? latest + "\n\n" + page : latest;
      expect(executeAgentTurn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ commandBody: expected, transcriptCommandBody: expected }),
      );
      expect(await loadMessages()).toMatchObject([{ message: { content: expected } }]);
      expect((await pending()).items).toEqual([]);
    },
  );

  it("keeps unstaged input out of an already-approved collect group", async () => {
    const staged = await createStagedRun("staged");
    const unstaged: FollowupRun = {
      ...staged.run,
      prompt: "unstaged runtime body",
      transcriptPrompt: "unstaged transcript body",
      messageId: "unstaged",
      userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
        input: { text: "unstaged transcript body" },
        target: { ...scope(), sessionEntry: undefined, config: staged.run.run.config },
      }),
      turnAdoptionLifecycle: { admission: "cancel-only", onAdopted: async () => {} },
    };
    enqueue(staged.run, unstaged);
    const calls = await drain();
    expect(calls.map((run) => run.prompt)).toEqual(["staged approved", "unstaged runtime body"]);
    expect(calls[1]?.transcriptPrompt).toContain("unstaged transcript body");
  });

  it.for([false, true])(
    "binds collected custody before runtime append (cancel during preparation: %s)",
    async (abortDuringPreparation, { signal }) => {
      const [first, second] = await pair();
      first.run.prompt = "first private source";
      second.run.prompt = "second private source";
      enqueue(first.run, second.run);
      const calls: FollowupRun[] = [];
      const failures: unknown[] = [];
      const pendingTotals: number[] = [];
      const drainReleased = createDeferred<"settled" | "reset">();
      vi.mocked(executeAgentTurn).mockImplementation(async (params) => {
        const message = await params.followupRun.userTurnTranscriptRecorder?.resolveMessage();
        if (!message) {
          throw new Error("runtime user message missing");
        }
        await appendTranscriptMessage(scope(), { message });
        return { runId: "collected-run", outcome: { kind: "rejected", payload: { text: "done" } } };
      });
      scheduleFollowupDrain(sessionKey, async (run) => {
        const observeRelease = captureGatewayRootWorkReleaseObserver();
        assert(observeRelease, "followup execution must own root admission");
        observeRelease(drainReleased.resolve);
        calls.push(run);
        const operation = createReplyOperation({
          sessionKey,
          sessionId,
          resetTriggered: false,
          mailboxClaim: run.controllerClaim ?? run.controllerInput!.claim,
        });
        const typing = createTypingController({});
        try {
          pendingTotals.push((await pending()).total);
          await admitFollowupRunLifecycle(run);
          if (abortDuringPreparation) {
            const recorder = second.run.userTurnTranscriptRecorder!;
            const resolveMessage = recorder.resolveMessage;
            vi.spyOn(recorder, "resolveMessage").mockImplementation(async () => {
              await Promise.resolve();
              operation.abortForRestart();
              return resolveMessage();
            });
          }
          await executeFollowupTurn({
            turn: {
              runId: "collected-run",
              queued: run,
              operation,
              config: run.run.config,
              session: {
                kind: "detached",
                current: () => undefined,
                publish: () => {},
              },
              sendPolicy: "allow",
              preflightCompactionApplied: false,
            },
            defaults: { typing, typingMode: "never", defaultModel: "gpt-test" },
            onToolResult: async () => {},
            onCompactionNoticePayload: async () => {},
          });
          pendingTotals.push((await pending()).total);
        } catch (error) {
          failures.push(error);
        } finally {
          operation.complete();
          typing.cleanup();
        }
      });
      expect(await withinTest(drainReleased.promise, signal)).toBe("settled");
      expect(getExistingFollowupQueue(sessionKey)).toBeUndefined();
      expect(failures).toHaveLength(abortDuringPreparation ? 1 : 0);
      expect(pendingTotals).toEqual(abortDuringPreparation ? [2] : [2, 0]);
      expect(calls).toHaveLength(1);
      expect(executeAgentTurn).toHaveBeenCalledTimes(abortDuringPreparation ? 0 : 1);
      const expected = collected("first approved", "second approved");
      expect(calls[0]).toMatchObject({ prompt: expected, transcriptPrompt: expected });
      expect(calls[0]?.currentInboundContext?.text).toBe(
        "Queued #1 context:\nfirst runtime context\n\nQueued #2 context:\nsecond runtime context",
      );
      expect(await loadMessages()).toMatchObject(
        abortDuringPreparation ? [] : [{ message: { role: "user", content: expected } }],
      );
      expect((await pending()).total).toBe(abortDuringPreparation ? 2 : 0);
      expectWrites(first, second);
    },
  );

  it("retains every overflow source until the combined turn commits", async () => {
    const sources = await Promise.all(["first", "second", "third"].map(createStagedRun));
    const settings = { mode: "followup", debounceMs: 0, cap: 1, dropPolicy: "summarize" } as const;
    for (const source of sources) {
      source.run.summaryLine = `${source.run.messageId} private summary`;
      expect(enqueueFollowupRun(sessionKey, source.run, settings)).toBe(true);
    }
    const pendingRunIds: string[][] = [];
    const calls: FollowupRun[] = [];
    const failures: unknown[] = [];
    scheduleFollowupDrain(sessionKey, async (run) => {
      calls.push(run);
      try {
        await admitFollowupRunLifecycle(run);
        await persistQueuedRun(run);
        pendingRunIds.push((await pending()).items.map((input) => input.runId));
      } catch (error) {
        failures.push(error);
      }
    });
    await Promise.all(sources.map(({ run }) => run.controllerInput!.settlement.promise));
    await Promise.all(
      sources.flatMap(({ run }) => {
        const claim = run.controllerInput!.claim;
        return claim ? [claim.settlement.promise] : [];
      }),
    );
    expect(getExistingFollowupQueue(sessionKey)).toBeUndefined();
    expect(failures).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.prompt).toMatch(
      /^\[Queued messages while agent was busy\]\n\n---\nQueued #1[^\n]*\nfirst approved\n\n---\nQueued #2[^\n]*\nsecond approved$/,
    );
    expect(calls[0]?.prompt).not.toContain("private summary");
    expect(calls[0]?.currentInboundContext?.text).toMatch(
      /first runtime context[\s\S]*second runtime context/,
    );
    expect(pendingRunIds).toEqual([["third"], []]);
    expect(await loadMessages()).toMatchObject([
      { message: { content: expect.stringMatching(/first approved[\s\S]*second approved/) } },
      { message: { content: "third approved" } },
    ]);
    expectWrites(...sources);
  });
});
