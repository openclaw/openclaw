import { AcpRuntimeError } from "@openclaw/acp-core/runtime/errors";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, assert, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import {
  buildAgentRunTerminalOutcomeFromLifecycleEvent,
  classifyAgentRunTerminalOutcome,
} from "../agents/agent-run-terminal-outcome.js";
import { admitCliHistoryAccount } from "../agents/cli-runner/history-boundary.js";
import { loadCliSessionPromptContext } from "../agents/cli-runner/session-history.js";
import type { PreparedCliRunContext } from "../agents/cli-runner/types.js";
import { createAgentCommandLifecycle } from "../agents/command/lifecycle.js";
import { mergeEmbeddedAgentRunResultForModelFallbackExhaustion } from "../agents/embedded-agent-runner/result-fallback-classifier.js";
import {
  buildRunEntryTerminal,
  resolveRunEntryTerminalOutcome,
} from "../agents/embedded-agent-runner/run-entry-terminal.js";
import { resolveEmbeddedRunTerminal } from "../agents/embedded-agent-runner/run/terminal-resolution.js";
import { makeTerminalInput } from "../agents/embedded-agent-runner/run/terminal-resolution.test-support.js";
import { resolveEmbeddedRunTerminalTimeout } from "../agents/embedded-agent-runner/run/terminal-timeout.js";
import type { EmbeddedAgentRunResult } from "../agents/embedded-agent-runner/types.js";
import { FailoverError } from "../agents/failover-error.js";
import { renderAssistantRequestFailureCopy } from "../agents/failover/assistant-request-failure-copy.js";
import { resolveReplyFailoverFacts } from "../agents/failover/request-error-facts.js";
import { toSandboxProvisioningError } from "../agents/sandbox/provisioning-error.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import {
  buildEmbeddedRunnerAssistant,
  makeEmbeddedRunnerAttempt,
} from "../agents/test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { getReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import {
  createAgentLifecycleTerminalBackstop,
  resolveAgentLifecycleTerminalMetadata,
} from "../auto-reply/reply/agent-lifecycle-terminal.js";
import { buildExternalRunFailureReply } from "../auto-reply/reply/agent-runner-failure-reply.js";
import { settleAgentFallbackCycle } from "../auto-reply/reply/agent-runner-fallback-settlement.js";
import { normalizeReplyPayloadOutcome } from "../auto-reply/reply/normalize-reply.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  patchSessionEntryCore,
  readActiveTranscriptEntryAnchor,
  resolveSessionTranscriptRuntimeTarget,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { amendSessionFailureNotice } from "../config/sessions/session-run-failure-notice.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context-store.js";
import {
  SessionTranscriptWriterClaimReboundError,
  withOwnedSessionTranscriptWrites,
} from "../config/sessions/transcript-write-context.js";
import {
  getAgentEventLifecycleGeneration,
  onAgentEvent,
  type AgentEventPayload,
} from "../infra/agent-events.js";
import {
  captureAgentRunTerminalPersistence,
  drainAgentRunTerminalWrites,
} from "../infra/agent-run-terminal-writes.js";
import { rpcSourceTesting } from "../sessions/session-lifecycle-admission.test-support.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { readProviderRunFailurePresentation } from "../shared/provider-run-failure-presentation.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { abortChatRunById, registerChatAbortController, type ChatAbortOps } from "./chat-abort.js";
import { projectChatDisplayMessages } from "./chat-display-projection.core.js";
import { createChatRunState } from "./server-chat-state.js";
import { createAgentEventTestHarness } from "./server-chat.agent-events.test-harness.js";
import { captureRpcTargetForTest } from "./server-methods/rpc-source-fixtures.test-support.js";
import { buildGatewaySessionSnapshot } from "./session-event-payload.js";
import { createSessionLifecyclePersistenceOwner } from "./session-lifecycle-persistence-owner.js";
import {
  error,
  event,
  reports,
  runId,
  seed,
  target,
} from "./session-lifecycle-run-failure.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import { readSessionMessagesAsync } from "./session-transcript-readers.js";
import { claimRpcSourceForTest } from "./test-helpers.rpc-source.js";

afterEach(() => clearRuntimeConfigSnapshot());

function emitCommandResult(
  result: EmbeddedAgentRunResult,
  commandRunId: string,
  onTerminalEvent: (event: Pick<AgentEventPayload, "stream" | "data">) => void,
  fallbackExhausted = true,
) {
  const unsubscribe = onAgentEvent((terminalEvent) => {
    if (terminalEvent.runId === commandRunId && terminalEvent.stream === "lifecycle") {
      onTerminalEvent(terminalEvent);
    }
  });
  try {
    const terminal = buildRunEntryTerminal({
      result,
      outcome: resolveRunEntryTerminalOutcome({
        result,
        fallbackExhausted,
      }),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      runId: commandRunId,
      sessionId: target.sessionId,
      requested: { provider: "test-provider", model: "test-model" },
    });
    const lifecycle = createAgentCommandLifecycle({
      runId: commandRunId,
      lifecycleGeneration: getAgentEventLifecycleGeneration,
      startedAt: 1_000,
      state: {
        lifecycleFinishing: false,
        lifecycleEnded: false,
      },
    });
    lifecycle.emitResultError(result, fallbackExhausted, terminal);
  } finally {
    unsubscribe();
  }
}

function terminalHarness(id: string) {
  let persistence: Promise<void> | undefined;
  const h = createAgentEventTestHarness({
    lifecycleErrorRetryGraceMs: 0,
    persistGatewaySessionLifecycleEventForEvent: (params) =>
      persistGatewaySessionLifecycleEvent({ ...params, ...target }),
    trackTrackedRunTerminalPersistence: (params) => {
      persistence = params.persistence;
    },
  });
  onTestFinished(() => h.handler.dispose());
  h.register(id, target.sessionKey, id, { agentId: target.agentId });
  const deliveries: Promise<void>[] = [];
  function deliver({ stream, data }: Pick<AgentEventPayload, "stream" | "data">) {
    deliveries.push(Promise.resolve(h.emit(id, stream, data, { ...target, seq: 2, ts: 2_000 })));
  }
  async function persisted() {
    await Promise.all(deliveries);
    assert(persistence);
    await persistence;
  }
  return { h, deliver, persisted };
}

async function settleFailureResult(params: {
  result: EmbeddedAgentRunResult;
  route: "command-rpc" | "channel-delivery";
  config: Parameters<typeof settleAgentFallbackCycle>[0]["cycle"]["runtimeConfig"];
  requested: { provider: string; model: string };
  latest: { provider: string; model: string };
  fallbackExhausted?: boolean;
}) {
  const { result, route, config, requested, latest, fallbackExhausted = true } = params;
  const terminal = buildRunEntryTerminal({
    result,
    outcome: resolveRunEntryTerminalOutcome({ result, fallbackExhausted }),
    behavior:
      route === "command-rpc"
        ? { kind: route, hasCommittedSideEffect: () => false }
        : {
            kind: route,
            readDeliveryEvidence: () => ({
              hasRetryBlockedDelivery: false,
              hasDirectlySentBlockReply: false,
              hasBlockReplyPipelineOutput: false,
            }),
          },
    runId,
    sessionId: target.sessionId,
    requested,
  });
  const { h, deliver, persisted } = terminalHarness(runId);
  const commandEvents: Pick<AgentEventPayload, "stream" | "data">[] = [];
  if (route === "command-rpc") {
    emitCommandResult(
      result,
      runId,
      (terminalEvent) => {
        commandEvents.push(terminalEvent);
        deliver(terminalEvent);
      },
      fallbackExhausted,
    );
  } else {
    const backstop = createAgentLifecycleTerminalBackstop({
      runId,
      sessionKey: target.sessionKey,
      startedAt: 1_000,
      getLifecycleGeneration: getAgentEventLifecycleGeneration,
      resolveTerminationFields: () => ({}),
      onTerminalEvent: deliver,
    });
    type Cycle = Parameters<typeof settleAgentFallbackCycle>[0]["cycle"];
    const cycle: Omit<Partial<Cycle>, "turn" | "state"> & {
      turn: Pick<Cycle["turn"], "pendingToolTasks" | "sessionCtx"> & {
        followupRun: { run: Partial<Cycle["turn"]["followupRun"]["run"]> };
      };
      state: Partial<Cycle["state"]>;
    } = {
      runId,
      runtimeConfig: config,
      turn: { pendingToolTasks: new Set(), followupRun: { run: {} }, sessionCtx: {} },
      state: { pendingLifecycleTerminal: { ...latest, backstop } },
      modelPatch: { captureFallbackFailure: () => undefined, captureFailure: () => {} },
      commitTerminalOutcome: () => {},
    };
    const settled = await settleAgentFallbackCycle({
      cycle: cycle as Cycle,
      fallbackResult: {
        result,
        ...latest,
        outcome: "exhausted",
        attempts: [],
        terminal,
        settleSessionOverride: async () => {},
      },
    });
    expect(settled).toMatchObject({ kind: "completed", terminalRunFailed: true });
  }
  await persisted();
  return { ...h, commandEvents };
}

describe("durable pre-reply run failure", () => {
  it.each([
    {
      reason: "model_not_found",
      message: "Internal error: 404 This model is no longer available to new users.",
      title: "This model was not found.",
      history: false,
    },
    {
      reason: "route_unavailable",
      message:
        "Internal error: model requires more system memory (10.2 GiB) than is available (5.1 GiB). models/retired-model https://provider.invalid/retired",
      title: "Model unavailable",
      history: true,
    },
  ])(
    "keeps a classified native $reason actionable through settlement and history",
    async ({ reason, message, title, history }) => {
      for (const { route, fallbackExhausted } of [
        { route: "command-rpc", fallbackExhausted: false },
        { route: "command-rpc", fallbackExhausted: true },
        { route: "channel-delivery", fallbackExhausted: true },
      ] as const) {
        await withOpenClawTestState({ scenario: "minimal" }, async () => {
          const config = {
            messages: { providerErrorDetails: { direct: !history, group: history, history } },
          };
          setRuntimeConfigSnapshot(config);
          await seed();
          const requested = { provider: "fixture-native", model: "retired-model" };
          const failure = new AcpRuntimeError("ACP_TURN_FAILED", "401 PRIVATE_WRAPPER_DIAGNOSTIC", {
            agentResponse: { message, code: -32603 },
          });
          const input = makeTerminalInput({
            assistant: undefined,
            runParams: { ...target, runId, config },
            activeErrorContext: requested,
            attemptOverrides: {
              terminal: { kind: "failed", source: "prompt", error: failure },
              replayMetadata: { hadPotentialSideEffects: false, replaySafe: false },
            },
          });
          const resolved = await resolveEmbeddedRunTerminal(input);
          assert(resolved.action === "complete");
          expect(resolved.result.meta.error).toMatchObject({
            reason,
            fallbackSafe: false,
            message: failure.message,
          });
          expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
          const selected = resolved.result.payloads?.find((payload) => payload.isError);
          assert(selected);
          const cause = { ...requested, failoverReason: reason };
          expect(selected.failure).toBeUndefined();
          expect(getReplyPayloadMetadata(selected)?.providerFailure?.cause).toEqual(cause);
          expect(normalizeReplyPayloadOutcome(selected)).toMatchObject({
            kind: "deliver",
            payload: selected,
          });
          const latest = { provider: "fallback-provider", model: "fallback-model" };
          const result = mergeEmbeddedAgentRunResultForModelFallbackExhaustion({
            preferredResult: resolved.result,
            latestResult: {
              meta: {
                durationMs: 1,
                agentMeta: { sessionId: target.sessionId, ...latest },
                error: { kind: "incomplete_turn", message: "503 PRIVATE_FALLBACK_DIAGNOSTIC" },
              },
            },
          });
          expect(result.meta.agentMeta).toMatchObject(latest);
          const h = await settleFailureResult({
            result,
            route,
            config,
            requested,
            latest,
            fallbackExhausted,
          });
          if (route === "command-rpc") {
            expect(h.commandEvents.at(-1)?.data.summaryAsTitle).toBeUndefined();
            if (!fallbackExhausted) {
              expect(h.commandEvents.at(-1)?.data.error).toBe(failure.message);
            }
          }
          const live = h.chat().at(-1)?.[1];
          expect(live).toMatchObject({ state: "error", errorDetail: cause });
          expect(readProviderRunFailurePresentation(live?.errorDetail)).toMatchObject({
            title,
            recoveries: ["choose_model"],
          });
          const visible = projectChatDisplayMessages(
            await readSessionMessagesAsync(target, {
              mode: "full",
              reason: "classified native failure",
            }),
          );
          expect(visible.at(-1)).toMatchObject({
            openclawRunError: { cause, presentation: { title, recoveries: ["choose_model"] } },
          });
          const saved = await reports();
          expect(saved).toMatchObject([
            { details: { cause, presentation: { title, recoveries: ["choose_model"] } } },
          ]);
          if (route === "command-rpc" && !fallbackExhausted && history) {
            expect(saved).toMatchObject([{ details: { error: failure.message } }]);
          }
          expect(
            JSON.stringify([
              selected,
              live,
              h.agent(),
              visible,
              saved.map((record) => record.content),
            ]),
          ).not.toMatch(/unexpected|try again|PRIVATE_|models\/|\[path\]|\[url\]|Error details:/i);
        });
      }
    },
  );

  it("carries bounded native access codes through settlement and history", async () => {
    for (const route of ["command-rpc", "channel-delivery"] as const) {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({});
        await seed();
        const requested = { provider: "fixture-native", model: "selected" };
        const failure = new AcpRuntimeError("ACP_TURN_FAILED", "404 PRIVATE_WRAPPER_DIAGNOSTIC", {
          agentResponse: {
            message:
              'Internal error: 401 {"error":{"message":"API key expired","code":"api_key_expired"}}',
            code: -32603,
          },
        });
        const resolved = await resolveEmbeddedRunTerminal(
          makeTerminalInput({
            assistant: undefined,
            activeErrorContext: requested,
            attemptOverrides: {
              terminal: { kind: "failed", source: "prompt", error: failure },
              replayMetadata: { hadPotentialSideEffects: false, replaySafe: false },
            },
          }),
        );
        assert(resolved.action === "complete");
        const cause = { ...requested, failoverReason: "auth", code: "api_key_expired" };
        const selected = resolved.result.payloads?.find((payload) => payload.isError);
        assert(selected);
        const curatedText = selected.text;
        expect(curatedText).toContain("Your API key has expired.");
        expect(curatedText).toContain("Create a new key");
        const normalized = normalizeReplyPayloadOutcome(selected);
        assert(normalized.kind === "deliver");
        expect(normalized.payload.text).toBe(curatedText);
        expect(getReplyPayloadMetadata(normalized.payload)?.providerFailure?.cause).toEqual(cause);
        resolved.result.payloads = resolved.result.payloads?.map((payload) =>
          payload === selected ? normalized.payload : payload,
        );
        const h = await settleFailureResult({
          result: resolved.result,
          route,
          config: {},
          requested,
          latest: requested,
        });
        expect(h.chat().at(-1)?.[1]).toMatchObject({
          state: "error",
          errorDetail: { ...requested, failoverReason: "auth", providerErrorCode: cause.code },
        });
        const visible = projectChatDisplayMessages(
          await readSessionMessagesAsync(target, {
            mode: "full",
            reason: "bounded native access code",
          }),
        );
        expect(visible.at(-1)).toMatchObject({ openclawRunError: { cause } });
        expect(await reports()).toMatchObject([{ details: { cause } }]);
        expect(JSON.stringify([h.chat(), visible, await reports()])).not.toMatch(
          /PRIVATE_|choose_model|model_not_found/,
        );
      });
    }
  });

  it.each([true, false].flatMap((direct) => [true, false].map((history) => ({ direct, history }))))(
    "preserves native timeout details through live=$direct and history=$history audiences",
    async ({ direct, history }) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({ messages: { providerErrorDetails: { direct, history } } });
        await seed();
        const generic = "The request timed out.";
        const notice =
          generic +
          "\n\nError details: Execution time limit reached; elapsed: 1200.004s; limit: 1200s; pending stage: saving conversation progress.";
        const input = makeTerminalInput({
          runParams: { ...target, runId },
          attempt: makeEmbeddedRunnerAttempt({
            terminal: { kind: "timeout", phase: "prompt", source: "runtime", aborted: true },
            promptTimeoutOutcome: { message: notice, replayInvalid: true },
          }),
        });
        const result = resolveEmbeddedRunTerminalTimeout({
          ...input,
          terminalPrepared: input.prepared,
        });
        assert(result);
        expect(result.payloads?.at(-1)?.text).toBe(notice);
        const { h, deliver, persisted } = terminalHarness(runId);
        emitCommandResult(result, runId, deliver);
        await persisted();
        expect(h.chat().at(-1)?.[1]).toMatchObject({
          state: "error",
          errorMessage: direct ? notice : generic,
        });
        const visible = projectChatDisplayMessages(
          await readSessionMessagesAsync(target, {
            mode: "full",
            reason: "native timeout details",
          }),
        );
        const savedGeneric = renderAssistantRequestFailureCopy({ reason: "timeout" });
        expect(visible.at(-1)).toMatchObject({
          openclawRunError: {
            runId,
            summary: history ? savedGeneric + notice.slice(generic.length) : savedGeneric,
          },
        });
      });
    },
  );

  it("keeps runner-produced mount timeout guidance in saved Chat", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      await seed();
      const failure = toSandboxProvisioningError(
        new Error("Sandbox container mount inspection timed out.", {
          cause: new DOMException("Aborted", "AbortError"),
        }),
        "docker",
      );
      const reply = buildExternalRunFailureReply(
        { message: failure.message, error: failure },
        {
          failoverFacts: resolveReplyFailoverFacts(failure, failure.message),
          shouldSurfaceToControlUi: true,
        },
      );
      const { deliver, persisted } = terminalHarness(runId);
      createAgentLifecycleTerminalBackstop({
        runId,
        sessionKey: target.sessionKey,
        startedAt: 1_000,
        getLifecycleGeneration: getAgentEventLifecycleGeneration,
        resolveTerminationFields: () => ({}),
        onTerminalEvent: deliver,
      }).emit("error", failure, { errorNotice: reply.text });
      await persisted();
      const notice =
        "Sandbox setup timed out while checking the container mounts. Try again. If it happens again, ask an operator to check the container engine.";
      const visible = projectChatDisplayMessages(
        await readSessionMessagesAsync(target, { mode: "full", reason: "mount timeout notice" }),
      );
      expect(visible.at(-1)).toMatchObject({ openclawRunError: { runId, summary: notice } });
      expect(reply).toEqual({ text: notice, isGenericRunnerFailure: false });
      expect(await reports()).toMatchObject([{ content: notice, details: { runId } }]);
    });
  });

  it.each([
    { reason: "rate_limit", recoveries: ["choose_model"] },
    { reason: "server_error", recoveries: ["retry"] },
    { reason: "model_not_found", recoveries: ["choose_model"] },
    { reason: "auth", recoveries: ["open_models"] },
    { reason: "tls_certificate", recoveries: [] },
    { reason: undefined, recoveries: ["retry"] },
    { reason: "server_error", recoveries: ["retry"], history: false },
  ])(
    "amends only the wording of a $reason failure receipt after a rewrite",
    async ({ reason, recoveries, history }) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({ messages: { providerErrorDetails: { history } } });
        await seed();
        const original = "Choose another model.";
        const storedError =
          history === false
            ? "The AI service is having trouble. Please try again in a moment."
            : error;
        const observation = reason && { provider: "openai", failoverReason: reason };
        await persistGatewaySessionLifecycleEvent({
          ...target,
          event: {
            ...event,
            data: {
              ...event.data,
              errorNotice: original,
              desktopErrorNotice: original,
              errorObservation: observation,
            },
          },
        });
        const [before] = await reports();
        assert(isRecord(before));
        expect(before).toMatchObject({
          content: original,
          details: { runId, error: storedError },
        });
        if (!observation) {
          expect(before.details).not.toHaveProperty("presentation");
        }
        const notice = "Please try this request again later.";
        const input = readActiveTranscriptEntryAnchor({ ...target, entryId: "user-turn" });
        assert(input);
        const liveNotice =
          history === false ? `${notice}\n\nError details: Provider refused` : notice;
        expect(
          await amendSessionFailureNotice(input, event, { runId, notice: liveNotice }, () => {}),
        ).toBe(liveNotice);
        const presentation = { title: notice, recoveries };
        const originalCause = observation ? { cause: observation } : {};
        expect(await reports()).toEqual([
          expect.objectContaining({
            id: before.id,
            content: notice,
            details: {
              runId,
              error: storedError,
              ...originalCause,
              summaryAsTitle: true,
              presentation,
            },
          }),
        ]);
        const visible = projectChatDisplayMessages(
          await readSessionMessagesAsync(target, { mode: "full", reason: "rewritten failure" }),
        );
        expect(visible.at(-1)?.openclawRunError).toEqual({
          runId,
          summary: notice,
          summaryAsTitle: true,
          ...originalCause,
          presentation,
        });
        expect(loadSessionEntry(target)).toMatchObject({
          lastRunId: runId,
          lastRunError: notice,
          status: "failed",
          endedAt: event.ts,
          goal: { status: "active" },
        });
      });
    },
  );

  it.each(["embedded", "command-rpc"] as const)(
    "keeps an internal missing result failed without blaming the prior successful user request through %s",
    async (route) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({});
        await seed("success");
        const previous = await loadTranscriptEvents(target);
        for (const entry of previous) {
          if (isRecord(entry) && isRecord(entry.message) && entry.message.role === "assistant") {
            entry.message["__openclaw"] = { runId: "successful-user-run" };
          }
        }
        await replaceTranscriptEvents(target, previous);
        const attemptRunIds = route === "command-rpc" ? [runId, `${runId}:retry-1`] : [runId];
        for (const [index, attemptRunId] of attemptRunIds.entries()) {
          await patchSessionEntryCore(target, () => ({
            lifecycleRunId: attemptRunId,
            activeWriterRunId: attemptRunId,
          }));
          const input = makeTerminalInput({
            runParams: {
              ...target,
              runId: attemptRunId,
              messageChannel: "internal",
              terminalReplyExpectation: "result-required",
              inputProvenance: {
                kind: "inter_session",
                sourceTool: "subagent_settle",
                sourceChannel: "internal",
              },
            },
          });
          expect(await resolveEmbeddedRunTerminal(input)).toEqual({ action: "retry" });
          const resolved = await resolveEmbeddedRunTerminal(input);
          assert(resolved.action === "complete");
          expect(resolved.result.payloads ?? []).toEqual([]);
          expect(resolved.result.meta).toMatchObject({
            stopReason: "error",
            terminalReplyExpectation: "result-required",
            error: { kind: "incomplete_turn" },
          });
          const { h, deliver, persisted } = terminalHarness(attemptRunId);
          const onTerminalEvent = (terminalEvent: Pick<AgentEventPayload, "stream" | "data">) => {
            expect(
              classifyAgentRunTerminalOutcome(
                buildAgentRunTerminalOutcomeFromLifecycleEvent({
                  phase: "error",
                  data: terminalEvent.data,
                }),
              ),
            ).toBe("failure");
            deliver(terminalEvent);
          };
          if (route === "command-rpc") {
            emitCommandResult(resolved.result, attemptRunId, onTerminalEvent);
          } else {
            const terminal = createAgentLifecycleTerminalBackstop({
              runId: attemptRunId,
              sessionKey: target.sessionKey,
              startedAt: 1_000,
              getLifecycleGeneration: () => "internal-result-generation",
              resolveTerminationFields: () => ({}),
              onTerminalEvent,
            });
            terminal.emit(
              "error",
              new Error(resolved.result.meta.error?.message),
              resolveAgentLifecycleTerminalMetadata(resolved.result.meta),
            );
          }
          await persisted();
          expect(h.chat().map(([, payload]) => payload)).toMatchObject([
            { state: "error", suppressErrorNotice: true },
          ]);
          expect(await reports()).toMatchObject(
            attemptRunIds
              .slice(0, index + 1)
              .map((id) => ({ display: false, details: { runId: id } })),
          );
          const history = projectChatDisplayMessages(
            await readSessionMessagesAsync(target, { mode: "recent", maxMessages: 10 }),
          );
          expect(JSON.stringify(history)).not.toContain("No answer was returned");
          expect(JSON.stringify(history)).toContain("Running it now.");
          expect(loadSessionEntry(target)).toMatchObject({
            status: "failed",
            lastRunId: attemptRunId,
            suppressErrorNotice: true,
          });
          const stored = loadSessionEntry(target);
          assert(stored);
          expect(
            buildGatewaySessionSnapshot({
              sessionRow: {
                key: target.sessionKey,
                kind: "direct",
                sessionId: stored.sessionId,
                updatedAt: stored.updatedAt,
                status: stored.status,
                lastRunId: stored.lastRunId,
                lastRunError: stored.lastRunError,
                suppressErrorNotice: stored.suppressErrorNotice,
              },
            }),
          ).toMatchObject({
            status: "failed",
            suppressErrorNotice: true,
            session: { status: "failed", suppressErrorNotice: true },
          });
        }
        expect((await loadTranscriptEvents(target)).slice(0, previous.length)).toEqual(previous);
        await persistGatewaySessionLifecycleEvent({
          ...target,
          event: {
            ...event,
            runId: "next-user-run",
            ts: 3_000,
            data: { phase: "start", startedAt: 3_000 },
          },
        });
        expect(loadSessionEntry(target)?.suppressErrorNotice).toBe(false);
      });
    },
  );

  it("publishes and persists one incomplete-turn notice after the model stops without an answer", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      await seed();
      const assistant = buildEmbeddedRunnerAssistant({
        content: [{ type: "thinking", thinking: "Still deciding." }],
      });
      await replaceTranscriptEvents(target, [
        ...(await loadTranscriptEvents(target)),
        {
          type: "message",
          id: "reasoning-only-assistant",
          parentId: "user-turn",
          message: { ...assistant, __openclaw: { runId } },
        },
      ]);
      const resolved = await resolveEmbeddedRunTerminal(
        makeTerminalInput({
          runParams: { ...target, runId },
          attemptAssistant: assistant,
          retryState: { reasoningOnlyAttempts: 2 },
        }),
      );
      assert(resolved.action === "complete");
      const result = resolved.result;
      const notice = "No answer was returned. Ask again if you still need one.";
      const { h, deliver, persisted } = terminalHarness(runId);
      emitCommandResult(result, runId, deliver);
      await persisted();

      expect(h.chat().map(([, payload]) => payload)).toEqual([
        expect.objectContaining({ runId, state: "error", errorMessage: notice }),
      ]);
      expect(h.chat()[0]?.[1]).not.toHaveProperty("suppressErrorNotice");
      expect(await reports()).toMatchObject([
        {
          content: notice,
          display: true,
          details: { runId, error: notice },
        },
      ]);
      const visible = projectChatDisplayMessages(
        await readSessionMessagesAsync(target, { mode: "full", reason: "missing reply notice" }),
      );
      expect(visible.at(-1)).toMatchObject({ openclawRunError: { runId, summary: notice } });
      expect(loadSessionEntry(target)).toMatchObject({
        status: "failed",
        abortedLastRun: false,
        lastRunId: runId,
      });
    });
  });

  it.each(["timeout", "rpc", "auth-revoked", undefined])(
    "preserves the active turn when a queued follow-up ends with %s",
    async (stopReason) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({});
        await seed();
        const before = structuredClone(loadSessionEntry(target));
        assert(before);
        const transcriptBefore = await loadTranscriptEvents(target);
        const chatRunState = createChatRunState();
        const ops: ChatAbortOps = {
          chatRunState,
          removeChatRun: () => undefined,
          agentRunSeq: new Map(),
          broadcast: vi.fn(),
          nodeSendToSession: vi.fn(),
        };
        const active = registerChatAbortController({
          ...target,
          target: captureRpcTargetForTest(target),
          runId,
          timeoutMs: 60_000,
          kind: "agent",
        });
        if (!active.entry) {
          throw new Error("Missing active source");
        }
        active.initializeTiming();
        const releaseActive = await claimRpcSourceForTest(active.entry);
        expect(active.markExecutionStarted()).toBe(true);
        const queuedRunId = "queued-follow-up";
        const queued = registerChatAbortController({
          ...target,
          target: captureRpcTargetForTest(target),
          runId: queuedRunId,
          timeoutMs: 60_000,
          kind: "agent",
        });
        queued.initializeTiming();
        const events: AgentEventPayload[] = [];
        const unsubscribe = onAgentEvent((queuedEvent) => {
          if (queuedEvent.runId === queuedRunId && queuedEvent.stream === "lifecycle") {
            events.push(queuedEvent);
          }
        });
        try {
          expect(
            abortChatRunById(ops, {
              diagnosticReason: stopReason === "timeout" ? "timeout" : "rpc",
              runId: queuedRunId,
              stopReason,
            }),
          ).toEqual({ aborted: true });
          expect(queued.controller.signal.aborted).toBe(true);
          expect(rpcSourceTesting.has(queuedRunId)).toBe(false);
          expect(active.controller.signal.aborted).toBe(false);
          expect(rpcSourceTesting.get(runId)?.input.abortSignal).toBe(active.controller.signal);
          expect(events).toHaveLength(1);
          for (const queuedEvent of events) {
            expect(
              classifyAgentRunTerminalOutcome(
                buildAgentRunTerminalOutcomeFromLifecycleEvent({
                  phase: "end",
                  data: queuedEvent.data,
                }),
              ),
            ).toBe(stopReason === "timeout" ? "timeout" : "cancellation");
            expect(
              buildGatewaySessionSnapshot({
                sessionRow: {
                  key: target.sessionKey,
                  sessionId: target.sessionId,
                  kind: "direct",
                  updatedAt: before.updatedAt,
                  startedAt: before.startedAt,
                  goal: before.goal,
                },
                lifecycleRunId: runId,
                activeRunState: { active: true, runIds: [runId] },
                event: queuedEvent,
                lifecycle: true,
              }),
            ).toMatchObject({
              status: "running",
              session: { status: "running", goal: { status: "active" } },
            });
            await persistGatewaySessionLifecycleEvent({ ...target, event: queuedEvent });
          }
          expect(loadSessionEntry(target)).toEqual(before);
          expect(await loadTranscriptEvents(target)).toEqual(transcriptBefore);
          expect(events[0]?.data).toMatchObject({
            executionStarted: false,
            providerStarted: false,
            startedAt: undefined,
          });
          expect(events[0]?.data.timeoutPhase).toBe(stopReason === "timeout" ? "queue" : undefined);
          await persistGatewaySessionLifecycleEvent({
            ...target,
            event: { ...event, data: { phase: "end", startedAt: 1_000, endedAt: 3_000 } },
          });
          expect(loadSessionEntry(target)).toMatchObject({ status: "done", lastRunId: runId });
          expect(await reports()).toEqual([]);
        } finally {
          unsubscribe();
          queued.cleanup();
          releaseActive();
          active.cleanup();
          chatRunState.clear();
        }
      });
    },
  );

  it("records one child failure outside its requester's ended turn and retains it after the next run", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      await seed();
      const requester = await resolveSessionTranscriptRuntimeTarget({
        ...target,
        sessionKey: "agent:main:requester",
        sessionId: "requester-session",
      });
      await withOwnedSessionTranscriptWrites(
        {
          sessionTarget: { ...requester, expectedWriterRunId: "requester-run" },
          assertCommitAllowed: () => {
            throw new Error("Requester turn has ended");
          },
          withTranscriptWrite: async (write) => await write(),
        },
        () => persistGatewaySessionLifecycleEvent({ ...target, event }),
      );
      const goal = loadSessionEntry(target)?.goal;
      expect(goal).toMatchObject({ id: "failure-goal", status: "active" });
      expect(goal?.lastStatusNote).toBeUndefined();
      expect(await reports()).toMatchObject([
        {
          type: "custom_message",
          customType: "run-failed-before-reply",
          content: "Your request couldn't be completed.",
          display: true,
          details: { runId, error },
        },
      ]);
      await persistGatewaySessionLifecycleEvent({ ...target, event });
      await persistGatewaySessionLifecycleEvent({
        ...target,
        event: {
          ...event,
          runId: "next-run",
          ts: 3_000,
          data: { phase: "start", startedAt: 3_000 },
        },
      });
      expect(await reports()).toHaveLength(1);
      expect(loadSessionEntry(target)?.goal).toEqual(goal);
    });
  });

  it.each(["raw", "auth", "auth_permanent", "api_key_expired", "route_unavailable"] as const)(
    "keeps %s provider guidance through terminal persistence and history",
    async (kind) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({});
        await seed();
        const secret = "synthetic-provider-diagnostic-secret";
        const reason = kind === "raw" || kind === "api_key_expired" ? "auth" : kind;
        const code = kind === "api_key_expired" ? kind : undefined;
        const providerError =
          kind === "route_unavailable"
            ? `400 Your credit balance is too low. Authorization: Bearer ${secret}`
            : `unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses, request id: req_401, Authorization: Bearer ${secret}`;
        const failureCopy =
          kind === "api_key_expired"
            ? "⚠️ Your API key has expired. Create a new key with your model provider and replace the one OpenClaw uses."
            : kind === "route_unavailable"
              ? "⚠️ The provider cannot serve this model right now. Choose another model."
              : kind === "auth_permanent"
                ? "⚠️ The AI service isn't accepting your login. Sign in again under Models in the OpenClaw app or run `openclaw configure`."
                : "⚠️ Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run `openclaw configure`.";
        const canonicalCopy = renderAssistantRequestFailureCopy({
          reason,
          code,
        });
        assert(canonicalCopy);
        const terminalError =
          kind === "raw"
            ? new Error(providerError)
            : new FailoverError(canonicalCopy, {
                reason,
                code,
                provider: "openai",
                status: reason === "route_unavailable" ? 400 : reason === "auth" ? 401 : 403,
                rawError: providerError,
              });
        let persistence: Promise<void> | undefined;
        const terminal = createAgentLifecycleTerminalBackstop({
          runId,
          sessionKey: target.sessionKey,
          getLifecycleGeneration: getAgentEventLifecycleGeneration,
          resolveTerminationFields: () => ({}),
          onTerminalEvent: (terminalEvent) => {
            persistence = persistGatewaySessionLifecycleEvent({
              ...target,
              event: { ...terminalEvent, ts: Date.now() },
            });
          },
        });
        terminal.emit("error", terminalError);
        await persistence;
        const [report] = await reports();
        expect(report).toMatchObject({ content: failureCopy, details: { runId } });
        if (kind === "raw") {
          expect(report).toMatchObject({
            details: { error: expect.stringContaining("Missing bearer or basic authentication") },
          });
        }
        const visible = projectChatDisplayMessages(
          await readSessionMessagesAsync(target, { mode: "full", reason: "failure presentation" }),
        );
        expect(visible.at(-1)).toMatchObject({
          openclawRunError: { runId, summary: failureCopy },
        });
        if (kind === "auth") {
          expect(visible.at(-1)).toMatchObject({
            openclawRunError: {
              cause: { provider: "openai", failoverReason: "auth" },
              presentation: {
                title: "OpenClaw couldn’t sign in to the model provider.",
              },
            },
          });
          expect(canonicalCopy).toBe(failureCopy);
          expect(JSON.stringify(visible.at(-1)?.openclawRunError)).not.toContain(
            "providerErrorMessagePreview",
          );
        }
        if (kind === "raw") {
          expect(visible.at(-1)?.openclawRunError).not.toHaveProperty("presentation");
        }
        expect(JSON.stringify(report)).not.toContain(secret);
        expect(JSON.stringify(visible)).not.toContain(secret);
      });
    },
  );

  it.each(["full", "incomplete"])(
    "presents a %s placeholder refusal through a goal failure",
    async (kind) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({});
        await seed();
        const prefix =
          "unexpected status 403 Forbidden: A credential placeholder in the request body cannot be forwarded.";
        const full = kind === "full";
        const raw = full
          ? `${prefix} Remove the reference from conversation history or restore provider access; body credential rewriting is disabled., url: https://example.invalid/responses, request id: req_fixture`
          : prefix;
        const guidance =
          "A credential placeholder blocked the request. Check what ran. If the placeholder is in history, start a new chat without that output.";
        const expected = full ? guidance : prefix;
        const { h, deliver, persisted } = terminalHarness(runId);
        deliver({ stream: "lifecycle", data: { ...event.data, error: raw } });
        await persisted();
        expect(h.chat().map(([, payload]) => payload)).toMatchObject([
          { state: "error", errorMessage: expected },
        ]);
        expect(loadSessionEntry(target)).toMatchObject({
          status: "failed",
          lastRunError: expected,
          goal: { status: "active" },
        });
        expect(await reports()).toMatchObject([
          { content: full ? guidance : expect.not.stringContaining(guidance) },
        ]);
      });
    },
  );

  it("keeps verbose provider format diagnostics out of normal notices", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      await seed();
      const providerError = `400 ${JSON.stringify({
        error: {
          type: "invalid_request_error",
          message: `${"PRIVATEPROVIDERDETAIL ".repeat(40)}Unsupported parameter`,
        },
      })}`;
      await persistGatewaySessionLifecycleEvent({
        ...target,
        event: { ...event, data: { ...event.data, error: providerError } },
      });
      expect(await reports()).toMatchObject([
        { details: { error: expect.stringContaining("Unsupported parameter") } },
      ]);
      const visible = projectChatDisplayMessages(
        await readSessionMessagesAsync(target, { mode: "full", reason: "failure presentation" }),
      );
      expect(visible.at(-1)).toMatchObject({
        openclawRunError: {
          runId,
          summary:
            "⚠️ The AI service couldn't accept this request. Try a new conversation with /new, or choose another model in the OpenClaw app.",
        },
      });
      expect(JSON.stringify(visible)).not.toContain("PRIVATEPROVIDERDETAIL");
    });
  });

  it.each(["active", "inactive", "other-run", "commentary", "success"] as const)(
    "persists one terminal receipt despite assistant output on the %s branch",
    async (branch) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({});
        await seed(branch);
        await persistGatewaySessionLifecycleEvent({ ...target, event });
        await persistGatewaySessionLifecycleEvent({ ...target, event });
        expect(await reports()).toMatchObject([{ details: { runId, error } }]);
      });
    },
  );

  it.each([
    { phase: "end", error: undefined, reason: "Run timed out" },
    { phase: "error", error: "request timed out", reason: "request timed out" },
    {
      phase: "end",
      error: undefined,
      reason: "Run timed out",
      timeoutPhase: "queue",
      providerStarted: false,
    },
  ] as const)(
    "records a run-timeout kill delivered as an aborted $phase event",
    async ({ phase, error: timeoutError, reason, ...timeoutFields }) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({});
        await seed();
        await persistGatewaySessionLifecycleEvent({
          ...target,
          event: {
            ...event,
            data: {
              ...event.data,
              ...timeoutFields,
              phase,
              aborted: true,
              stopReason: "timeout",
              error: timeoutError,
            },
          },
        });
        expect(await reports()).toMatchObject([
          {
            type: "custom_message",
            customType: "run-failed-before-reply",
            content:
              "⚠️ The request took too long. Check the conversation for any completed work before trying again.",
            details: { runId, error: reason },
          },
        ]);
      });
    },
  );

  it.each([
    { phase: "start" },
    { phase: "end" },
    { phase: "error", aborted: true, stopReason: "aborted" },
    { phase: "aborted" },
    { phase: "completed" },
  ])("does not report $phase / $stopReason", async (data) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      await seed();
      await persistGatewaySessionLifecycleEvent({ ...target, event: { ...event, data } });
      expect(await reports()).toEqual([]);
    });
  });

  it.each([false, true])(
    "sanitizes and bounds the stored error (notice=%s)",
    async (publicNotice) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({});
        await seed();
        const secret = [
          String.fromCharCode(115, 107),
          "proj",
          "failure",
          "abcdefghijklmnopqrstuvwxyz",
        ].join("-");
        await persistGatewaySessionLifecycleEvent({
          ...target,
          event: {
            ...event,
            data: {
              ...event.data,
              errorNotice: publicNotice
                ? `Selected failure: ${"safe detail ".repeat(80)}Choose another model.`
                : undefined,
              error: `Worker rejected token=${secret}\n${"detail ".repeat(150)}token=${secret}: upload failed`,
            },
          },
        });
        const entries = await reports();
        expect(entries).toHaveLength(1);
        expect(JSON.stringify(entries)).not.toContain(secret);
        expect(entries[0]).toMatchObject({ details: { runId, error: expect.any(String) } });
        const report = entries[0] as { details: { error: string } };
        expect(report.details.error.length).toBeLessThanOrEqual(512);
        expect(report.details.error).not.toContain("\n");
        expect(report.details.error).toMatch(/upload failed$/);
        const lastRunError = loadSessionEntry(target)?.lastRunError;
        expect(lastRunError).not.toContain(secret);
        expect(lastRunError).not.toContain("abcdefghijklmnopqrstuvwxyz");
        expect(lastRunError).toMatch(
          publicNotice ? /^Selected failure:/ : /^Worker rejected token=/,
        );
        expect(lastRunError).toMatch(publicNotice ? /Choose another model[.]$/ : /upload failed$/);
        expect(lastRunError?.length).toBeLessThanOrEqual(160);
        const goal = loadSessionEntry(target)?.goal;
        expect(goal?.status).toBe("active");
        expect(goal?.lastStatusNote).toBeUndefined();
      });
    },
  );

  it.each([
    {
      name: "nested workspace transfer failure",
      prefix:
        "Cloud worker finished, but its workspace result could not be reconciled: workspace-transfer-failed: operation=upload stage=capture: ",
      context: "Cloud worker finished",
      cause: "Cloud workspace reconciliation exceeds the 25000 entry limit.",
    },
    {
      name: "warning-prefixed stderr",
      prefix: `codex app-server exited: code=1 signal=null stderr="${"warning: ".repeat(50)}`,
      context: "codex app-server exited:",
      cause: 'fatal: startup owner unavailable"',
    },
    {
      name: "Unicode diagnostic context",
      prefix: `Worker: ${"🦞".repeat(200)}: `,
      context: "Worker:",
      cause: "Cloud workspace reconciliation exceeds the 25000 entry limit.",
    },
  ])("retains the terminal cause of a bounded $name", async ({ prefix, context, cause }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      await seed();
      await persistGatewaySessionLifecycleEvent({
        ...target,
        event: { ...event, data: { ...event.data, error: `${prefix}${cause}` } },
      });
      const failed = loadSessionEntry(target);
      expect(failed?.status).toBe("failed");
      expect(failed?.lastRunError).toContain(context);
      expect(failed?.lastRunError).toContain(cause);
      expect(failed?.lastRunError?.length).toBeLessThanOrEqual(160);
      expect(failed?.lastRunError).not.toMatch(/[\uD800-\uDFFF]/u);
      const [report] = (await reports()) as Array<{ content: string; details: { error: string } }>;
      expect(report?.details.error).toContain(context);
      expect(report?.details.error).toContain(cause);
      expect(report?.details.error.length).toBeLessThanOrEqual(512);
      expect(report?.details.error).not.toMatch(/[\uD800-\uDFFF]/u);
      const visible = projectChatDisplayMessages(
        await readSessionMessagesAsync(target, { mode: "full", reason: "failure diagnostic" }),
      );
      expect(visible.at(-1)).toMatchObject({
        openclawRunError: { runId, summary: "Your request couldn't be completed." },
      });
      expect(visible.at(-1)).not.toHaveProperty("details.error");
      expect(report?.content).toBe("Your request couldn't be completed.");
    });
  });

  it.each(["session", "run"])("does not report a stale %s error", async (stale) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      await seed();
      await persistGatewaySessionLifecycleEvent({
        ...target,
        event: {
          ...event,
          sessionId: stale === "session" ? "previous-session" : target.sessionId,
          runId: "previous-run",
          data: { ...event.data, startedAt: 500 },
        },
      });
      expect(await reports()).toEqual([]);
    });
  });

  it.each(["before", "after"])(
    "rejects authority revoked %s the lifecycle commit",
    async (when) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({});
        await seed();
        let current = when === "after";
        onTestFinished(
          sessionChanges.subscribe((change) => {
            if ("sessionKey" in change && change.sessionKey === target.sessionKey) {
              current = false;
            }
          }),
        );
        await expect(
          persistGatewaySessionLifecycleEvent({
            ...target,
            event,
            assertCommitAllowed: () => {
              if (!current) {
                throw new Error("Run authority expired");
              }
            },
          }),
        ).rejects.toThrow("Run authority expired");
        expect(loadSessionEntry(target)?.status).toBe(when === "after" ? "failed" : undefined);
        expect(await reports()).toEqual([]);
      });
    },
  );

  it("refuses a receipt after another writer claims the accepted terminal's session", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      await seed();
      let replacement: Promise<unknown> | undefined;
      const unsubscribe = sessionChanges.subscribe((change) => {
        if (!("sessionKey" in change) || change.sessionKey !== target.sessionKey) {
          return;
        }
        unsubscribe();
        replacement = patchSessionEntryCore(target, () => ({ activeWriterRunId: "successor-run" }));
      });
      onTestFinished(unsubscribe);
      await expect(persistGatewaySessionLifecycleEvent({ ...target, event })).rejects.toThrow(
        SessionTranscriptWriterClaimReboundError,
      );
      await replacement;
      expect(loadSessionEntry(target)).toMatchObject({
        status: "failed",
        lastRunError: error,
        activeWriterRunId: "successor-run",
      });
      expect(await reports()).toEqual([]);
    });
  });
});

async function createCliHistoryFixture() {
  const cliTarget = {
    agentId: "main",
    sessionId: "cli-timeout-history",
    sessionKey: "agent:main:main",
  };
  const cliRunId = "cli-timeout-run";
  await upsertSessionEntryCore(cliTarget, {
    sessionId: cliTarget.sessionId,
    updatedAt: 1_000,
    startedAt: 1_000,
    lifecycleRunId: cliRunId,
    activeWriterRunId: cliRunId,
  });
  const scope = await resolveSessionTranscriptRuntimeTarget(cliTarget);
  const admission = prepareSystemAgentRunAdmission({}, cliRunId, "main", "cli-timeout-test");
  const params: PreparedCliRunContext["params"] = {
    admittedRunContext: await admission.admit("embedded"),
    ...cliTarget,
    runId: cliRunId,
    sessionTarget: scope,
    sessionFile: cliTarget.sessionKey,
    provider: "test-cli",
    model: "test-model",
    prompt: "Continue the saved work.",
    workspaceDir: process.cwd(),
    timeoutMs: 1_000,
  };
  const credential = { type: "token" as const, provider: "test-cli", token: "account-a" };
  expect((await admitCliHistoryAccount(params, { credential }))?.replaysHistory).toBe(true);
  SessionManager.open(scope).appendMessage({
    role: "user",
    content: "Prior account-owned request",
    timestamp: 1_000,
  });
  const owner = createSessionLifecyclePersistenceOwner();
  const captured = captureAgentRunTerminalPersistence(cliRunId).writeContext;
  if (!captured) {
    throw new Error("Expected the admitted runtime's terminal write context");
  }
  const persist = (phase: "end" | "error") =>
    runWithoutOwnedSessionTranscriptWrites(() => {
      const pending = owner.observe({
        ...cliTarget,
        writeContext: captured,
        event: {
          ...cliTarget,
          runId: cliRunId,
          stream: "lifecycle",
          seq: phase === "end" ? 2 : 3,
          ts: 2_000,
          data: { phase, startedAt: 1_000, endedAt: 2_000, aborted: true, stopReason: "timeout" },
        },
      });
      captured.track(pending);
      return pending;
    });
  const laterContext = async (token: string) => {
    const next = prepareSystemAgentRunAdmission({}, "next-cli-run", "main", "cli-timeout-test");
    await patchSessionEntryCore(scope, () => ({ activeWriterRunId: "next-cli-run" }));
    try {
      const nextParams = {
        ...params,
        runId: "next-cli-run",
        admittedRunContext: await next.admit("embedded"),
      };
      const admitted = await admitCliHistoryAccount(nextParams, {
        credential: { ...credential, token },
      });
      return await loadCliSessionPromptContext({
        ...nextParams,
        allowRawTranscriptReseed: true,
        rawTranscriptReseedReason: admitted?.replaysHistory ? "missing-transcript" : "auth-unknown",
      });
    } finally {
      next.close();
    }
  };
  return { cliTarget, admission, captured, persist, laterContext };
}

describe("CLI history through Gateway terminal persistence", () => {
  it.each(["end", "error"] as const)(
    "retains same-account context after %s outside the CLI stack",
    async (phase) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot({});
        const f = await createCliHistoryFixture();
        try {
          await f.persist(phase);
          await f.persist(phase === "end" ? "error" : "end");
        } finally {
          f.admission.close();
        }
        const context = await f.laterContext("account-a");
        expect(JSON.stringify(context.reseedMessages)).toContain("Prior account-owned request");
        expect(context.durableContext).toBeUndefined();
        const transcript = await loadTranscriptEvents(f.cliTarget);
        expect(
          transcript.filter((entry) => isRecord(entry) && entry.type === "custom_message"),
        ).toEqual([
          expect.objectContaining({
            customType: "run-failed-before-reply",
            content:
              "⚠️ The request took too long. Check the conversation for any completed work before trying again.",
            display: true,
            excludeFromContext: true,
            details: { runId: "cli-timeout-run", error: "Run timed out" },
          }),
        ]);
        const otherAccount = await f.laterContext("account-b");
        expect(otherAccount.reseedMessages).toEqual([]);
        expect(otherAccount.durableContext).toBeUndefined();
      });
    },
  );

  it("keeps normal completion pending until its accepted write finishes", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const f = await createCliHistoryFixture();
      const release = createDeferred();
      const pending = release.promise.then(() => f.persist("end"));
      f.captured.track(pending);
      let completed = false;
      const finish = drainAgentRunTerminalWrites(f.admission.operationalRunInstance).finally(() => {
        f.admission.close();
        completed = true;
      });
      await Promise.resolve();
      expect(completed).toBe(false);
      release.resolve();
      await finish;
      expect(await loadTranscriptEvents(f.cliTarget)).toContainEqual(
        expect.objectContaining({
          type: "custom_message",
          customType: "run-failed-before-reply",
          content:
            "⚠️ The request took too long. Check the conversation for any completed work before trying again.",
          display: true,
          excludeFromContext: true,
          details: { runId: "cli-timeout-run", error: "Run timed out" },
        }),
      );
    });
  });

  it("settles a closed writer", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const f = await createCliHistoryFixture();
      const before = await loadTranscriptEvents(f.cliTarget);
      const pending = f.persist("end");
      f.admission.close();
      await pending;
      await f.persist("error");
      expect(loadSessionEntry(f.cliTarget)?.status).toBe("timeout");
      expect(await loadTranscriptEvents(f.cliTarget)).toHaveLength(before.length + 1);
      expect((await f.laterContext("account-a")).reseedMessages).toContainEqual(
        expect.objectContaining({ role: "user", content: "Prior account-owned request" }),
      );
    });
  });
});
