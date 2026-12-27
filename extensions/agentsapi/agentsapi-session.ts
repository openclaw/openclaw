import { setTimeout as delay } from "node:timers/promises";
import { APIUserAbortError } from "openai";
import type { Turn } from "openai/resources/beta/agents/sessions/turns";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import {
  AgentsApiClient,
  isAgentsApiTerminalTurn,
  type AgentsApiEvent,
  type AgentsApiFunctionCall,
  type AgentsApiItem,
} from "./agentsapi-client.js";
import {
  AgentsApiError,
  isAgentsApiOptionalHistoryReadFailure,
  isAgentsApiTransportDisconnect,
} from "./agentsapi-errors.js";
import {
  createAgentsApiSessionHistory,
  waitForAgentsApiEventOrRecovery,
} from "./agentsapi-session-history.js";
import type { AgentsApiToolExecutionResult } from "./agentsapi-tools.js";

export function createAgentsApiSession(options: {
  config?: OpenClawConfig;
  client: AgentsApiClient;
  cleanupClient: AgentsApiClient;
  sessionId: string;
  signal: AbortSignal;
  assertCurrent: () => void;
  initialInputSubmitted?: true;
  onEvent: (event: AgentsApiEvent) => void | Promise<void>;
  onReconcile?: (turn: Turn, items: AgentsApiItem[]) => Promise<void | boolean>;
  onReconcileHistory?: (entries: Array<{ turn: Turn; items: AgentsApiItem[] }>) => Promise<void>;
  onSettled?: () => void;
  onUsageError?: (error: unknown) => void;
  onTranscriptOrderingGap?: () => void;
  executeFunction?: (call: AgentsApiFunctionCall) => Promise<AgentsApiToolExecutionResult>;
  onFunctionResult?: (
    call: AgentsApiFunctionCall,
    result: AgentsApiToolExecutionResult,
  ) => void | Promise<void>;
}) {
  const { client, cleanupClient, sessionId, signal, assertCurrent } = options;
  let streamController = new AbortController();
  let submitted = options.initialInputSubmitted ?? false;
  let inputAdmissionClosed = false;
  let stopped = false;
  let closed = false;
  let settled = false;
  let rootTurn: Turn | AgentsApiEvent["turn"];
  let turnFailure: AgentsApiError | undefined;
  let cancelled = false;
  let submission: Promise<void> = Promise.resolve();
  let admittedSubmission: Promise<void> = Promise.resolve();
  let cancellation: Promise<void> | undefined;
  let admittedMessageCount = submitted ? 1 : 0;
  let baselineTurnId: string | undefined;
  let baselineCaptured = submitted;
  const priorInputItemIds = new Set<string>();
  let observedInputItems = new Set<string>();
  const coordinatorTurnIds = new Set<string>();
  const excludedTurnIds = new Set<string>();
  const itemTurnIds = new Map<string, string>();
  const excludedItemIds = new Set<string>();
  let latestInputTurnId: string | undefined;
  let usageTurns: Promise<Turn[]> | undefined;
  let terminatedByTool = false;
  let reconciliationPending = options.initialInputSubmitted ?? false;

  const submissionSignal = () =>
    AbortSignal.timeout(resolveTimeoutMs("plugin.agentsapi.submission", 60_000, options.config));
  const cancelRemote = () =>
    cleanupClient.cancel(
      sessionId,
      AbortSignal.timeout(
        resolveTimeoutMs("plugin.agentsapi.cancellation", 30_000, options.config),
      ),
    );
  const isAvailable = () =>
    submitted && !inputAdmissionClosed && !stopped && !settled && !rootTurn && !signal.aborted;
  const submit = (text: string, persistInput?: () => Promise<void>) => {
    assertCurrent();
    signal.throwIfAborted();
    if (inputAdmissionClosed || stopped || settled || rootTurn) {
      throw new Error("Agents API turn is stopped");
    }
    submission = submission.then(async () => {
      assertCurrent();
      if (stopped || settled || rootTurn || signal.aborted) {
        throw new Error("Agents API turn settled before input was submitted");
      }
      await persistInput?.();
      assertCurrent();
      signal.throwIfAborted();
      if (stopped || settled || rootTurn) {
        throw new Error("Agents API turn settled before input was submitted");
      }
      admittedMessageCount++;
      submitted = true;
      admittedSubmission = client.message(sessionId, text, submissionSignal());
      return admittedSubmission;
    });
    void submission.catch(() => {});
    return submission;
  };
  const cancel = () => {
    stopped = true;
    streamController.abort();
    if (!submitted || settled) {
      return Promise.resolve();
    }
    cancellation ??= (async () => {
      let submissionError: unknown;
      try {
        await admittedSubmission;
      } catch (error) {
        submissionError = error;
      }
      await cancelRemote();
      settled = true;
      if (submissionError !== undefined) {
        throw submissionError instanceof Error
          ? submissionError
          : new Error(formatErrorMessage(submissionError), { cause: submissionError });
      }
    })();
    void cancellation.catch(() => {});
    return cancellation;
  };
  const onAbort = () => {
    void cancel();
  };
  signal.addEventListener("abort", onAbort, { once: true });

  const readAdmittedTurns = async (readClient: AgentsApiClient, readSignal: AbortSignal) => {
    const turns = await readClient.turns(sessionId, readSignal, baselineTurnId);
    readSignal.throwIfAborted();
    for (const turn of turns) {
      coordinatorTurnIds.add(turn.id);
      excludedTurnIds.delete(turn.id);
    }
    const latest = turns.at(-1);
    latestInputTurnId = latest?.id;
    rootTurn = latest && isAgentsApiTerminalTurn(latest.status) ? latest : undefined;
    turnFailure =
      latest?.status === "failed"
        ? new AgentsApiError(latest.error?.message ?? "Agents API turn failed", latest.error ?? {})
        : undefined;
    cancelled = !terminatedByTool && latest?.status === "cancelled";
    return turns;
  };
  const rememberItemTurn = (itemId: string, turnId: string) => {
    const previous = itemTurnIds.get(itemId);
    if (previous && previous !== turnId) {
      throw new Error("Agents API item belongs to different admitted turns");
    }
    itemTurnIds.set(itemId, turnId);
    excludedItemIds.delete(itemId);
  };

  const history = createAgentsApiSessionHistory({
    config: options.config,
    sessionId,
    cleanupClient,
    getBaselineTurnId: () => baselineTurnId,
    coordinatorTurnIds,
    priorInputItemIds,
    readAdmittedTurns,
    rememberItemTurn,
    observeInputItems: (items) => {
      observedInputItems = items;
    },
    callbacks: options,
  });

  return {
    isAvailable,
    wasSubmitted: () => submitted,
    isSettled: () => settled,
    queueMessage: submit,
    readUsageTurns() {
      if (!submitted || !settled) {
        return Promise.resolve([]);
      }
      return (usageTurns ??= history.readUsageTurns());
    },
    async run(prompt: string, persistInput: () => Promise<void>, onSubmitted: () => void) {
      signal.throwIfAborted();
      if (!options.initialInputSubmitted) {
        const latest = (await client.turns(sessionId, signal, undefined, true))[0];
        assertCurrent();
        baselineTurnId = latest?.id;
        if (latest && !isAgentsApiTerminalTurn(latest.status)) {
          const turns = await client.turns(sessionId, signal);
          assertCurrent();
          const latestIndex = turns.findIndex((turn) => turn.id === latest.id);
          if (latestIndex < 0) {
            throw new Error("Agents API continuation lost its active root turn");
          }
          baselineTurnId = turns[latestIndex - 1]?.id;
          const items = await client.items(sessionId, latest.id, signal);
          assertCurrent();
          for (const item of items) {
            if (item.type === "message" && item.role === "user") {
              priorInputItemIds.add(item.id);
            }
          }
        }
        baselineCaptured = true;
        if (baselineTurnId) {
          excludedTurnIds.add(baselineTurnId);
        }
      }
      const callAdmissions = new Map<string, { inputCount: number; relayed: boolean }>();
      const relayFunctions = async (): Promise<void> => {
        assertCurrent();
        signal.throwIfAborted();
        let submissionFence = submission;
        await awaitReceipt(submissionFence);
        assertCurrent();
        const inputCount = admittedMessageCount;
        const calls = await client.pendingFunctionCalls(sessionId, signal);
        if (!calls.length) {
          return;
        }
        if (!options.executeFunction) {
          throw new Error("Agents API MVP cannot continue: agent.session.requires_action");
        }
        for (const call of calls) {
          const identity = `${sessionId}:${call.turn_id}:${call.call_id}`;
          if (!callAdmissions.has(identity)) {
            callAdmissions.set(identity, { inputCount, relayed: false });
          }
        }
        const turns = await readAdmittedTurns(client, signal);
        assertCurrent();
        if (submissionFence !== submission) {
          return relayFunctions();
        }
        const latestTurn = turns.at(-1);
        if (!latestTurn) {
          throw new Error("Agents API function request has no current attempt root turn");
        }
        latestInputTurnId = latestTurn.id;
        const admittedCount = admittedMessageCount;
        let itemsByTurn: Map<string, AgentsApiItem[]> | undefined;
        const prefixSignal = AbortSignal.any([
          signal,
          AbortSignal.timeout(
            resolveTimeoutMs("plugin.agentsapi.history-prefix", 5_000, options.config),
          ),
        ]);
        try {
          itemsByTurn = await history.readItemsByTurn(client, prefixSignal);
          assertCurrent();
        } catch (error) {
          signal.throwIfAborted();
          assertCurrent();
          const prefixAborted =
            prefixSignal.aborted &&
            (error === prefixSignal.reason || error instanceof APIUserAbortError);
          if (!prefixAborted && !isAgentsApiOptionalHistoryReadFailure(error)) {
            throw error;
          }
          options.onTranscriptOrderingGap?.();
          assertCurrent();
        }
        for (const call of calls) {
          if (
            call.turn_id !== latestTurn.id ||
            !["in_progress", "waiting"].includes(latestTurn.status)
          ) {
            throw new Error(
              "Agents API function request belongs to a different or settled root turn",
            );
          }
          const identity = `${sessionId}:${call.turn_id}:${call.call_id}`;
          const admission = callAdmissions.get(identity)!;
          if (admission.relayed) {
            continue;
          }
          const items = itemsByTurn?.get(call.turn_id);
          const callIndex =
            items?.findIndex(
              (item) => item.type === "function_call" && item.call_id === call.call_id,
            ) ?? -1;
          if (items) {
            const prefix = callIndex >= 0 ? items.slice(0, callIndex) : items;
            const transcriptReady = await history.projectSavedState(
              turns.map((turn) => ({
                turn,
                items: turn.id === call.turn_id ? prefix : (itemsByTurn!.get(turn.id) ?? []),
              })),
              signal,
            );
            assertCurrent();
            if (!transcriptReady || callIndex < 0) {
              options.onTranscriptOrderingGap?.();
              assertCurrent();
            }
          } else {
            options.onTranscriptOrderingGap?.();
            assertCurrent();
          }
          if (submissionFence !== submission || admittedCount !== admittedMessageCount) {
            return relayFunctions();
          }
          admission.relayed = true;
          const result = await options.executeFunction(call);
          assertCurrent();
          signal.throwIfAborted();
          const terminate = result.terminate;
          if (terminate) {
            inputAdmissionClosed = true;
          }
          submission = submission.then(() => {
            assertCurrent();
            signal.throwIfAborted();
            admittedSubmission = client.toolResult(sessionId, call, result, submissionSignal());
            return admittedSubmission;
          });
          void submission.catch(() => {});
          const acknowledgementFence = submission;
          await awaitReceipt(acknowledgementFence);
          submissionFence = acknowledgementFence;
          await options.onFunctionResult?.(call, result);
          assertCurrent();
          if (terminate) {
            if (admittedMessageCount !== admission.inputCount) {
              inputAdmissionClosed = false;
              return relayFunctions();
            }
            await cancelRemote();
            terminatedByTool = true;
            await settleFromSavedState();
            if (
              !settled ||
              !rootTurn ||
              !["completed", "cancelled"].includes(rootTurn.status ?? "")
            ) {
              throw new Error(
                "Agents API tool termination did not settle its native root turn and inputs",
              );
            }
            streamController.abort();
            return;
          }
        }
      };
      let events = await client.subscribe(
        sessionId,
        AbortSignal.any([signal, streamController.signal]),
      );
      let nextEvent = events.next();
      void nextEvent.catch(() => {});
      const bufferedEvents: AgentsApiEvent[] = [];
      const reconnectEvents = async () => {
        reconciliationPending = true;
        streamController.abort();
        await events.return(undefined).catch((error: unknown) => {
          if (!isAgentsApiTransportDisconnect(error)) {
            throw error;
          }
        });
        while (true) {
          await delay(500, undefined, { signal });
          assertCurrent();
          streamController = new AbortController();
          try {
            events = await client.subscribe(
              sessionId,
              AbortSignal.any([signal, streamController.signal]),
            );
            break;
          } catch (error) {
            streamController.abort();
            signal.throwIfAborted();
            assertCurrent();
            if (!isAgentsApiTransportDisconnect(error)) {
              throw error;
            }
          }
        }
        nextEvent = events.next();
        void nextEvent.catch(() => {});
      };
      const disconnectedEvent = (error: unknown): IteratorReturnResult<undefined> => {
        signal.throwIfAborted();
        assertCurrent();
        if (!isAgentsApiTransportDisconnect(error)) {
          throw error;
        }
        return { done: true, value: undefined };
      };
      const awaitReceipt = async (receipt: Promise<void>) => {
        const acknowledged = receipt.then(
          () => ({ kind: "acknowledged" as const }),
          (error: unknown) => ({ kind: "failed" as const, error }),
        );
        while (true) {
          signal.throwIfAborted();
          let chunk: IteratorResult<AgentsApiEvent> | Awaited<typeof acknowledged>;
          try {
            chunk = await Promise.race([acknowledged, nextEvent]);
          } catch (error) {
            chunk = disconnectedEvent(error);
          }
          if ("kind" in chunk) {
            if (chunk.kind === "failed") {
              throw chunk.error;
            }
            return;
          }
          if (chunk.done) {
            await reconnectEvents();
            continue;
          }
          bufferedEvents.push(chunk.value);
          nextEvent = events.next();
          void nextEvent.catch(() => {});
        }
      };
      const settleFromSavedState = async (recover = false): Promise<void> => {
        const submissionFence = submission;
        await awaitReceipt(submissionFence);
        assertCurrent();
        const admittedCount = admittedMessageCount;
        const snapshot = await history.readSavedState(client, signal);
        assertCurrent();
        const session = await client.session(sessionId, signal);
        assertCurrent();
        if (session.status === "failed") {
          throw new Error(session.error ?? "Agents API session failed");
        }
        if (session.status === "requires_action") {
          await relayFunctions();
          if (settled) {
            return;
          }
        }
        settled = Boolean(
          rootTurn &&
          rootTurn.id === snapshot.turns.at(-1)?.id &&
          session.status === "idle" &&
          submissionFence === submission &&
          admittedCount === admittedMessageCount &&
          observedInputItems.size === admittedCount,
        );
        if (settled) {
          options.onSettled?.();
        }
        if (settled || recover) {
          if (settled) {
            await history.reconcilePriorHistory(client, signal, snapshot.itemsByTurn);
            assertCurrent();
          }
          await history.projectSavedState(snapshot.entries, signal);
          assertCurrent();
        }
      };
      const belongsToAttempt = async (event: AgentsApiEvent) => {
        if (event.item && event.item_id && event.item.id !== event.item_id) {
          throw new Error("Agents API event contains different item identities");
        }
        const itemId = event.item?.id ?? event.item_id;
        const turnIds = new Set(
          [
            event.turn?.id,
            event.turn_id,
            event.item?.turn_id,
            itemId ? itemTurnIds.get(itemId) : undefined,
          ].filter((id): id is string => typeof id === "string" && id.length > 0),
        );
        if (turnIds.size > 1) {
          throw new Error("Agents API event contains different turn identities");
        }
        const turnId = turnIds.values().next().value;
        if (!turnId) {
          if (itemId) {
            if (excludedItemIds.has(itemId)) {
              return false;
            }
            const snapshot = await history.readSavedState(client, signal);
            assertCurrent();
            if (!itemTurnIds.has(itemId)) {
              excludedItemIds.add(itemId);
              return false;
            }
            await history.projectSavedState(snapshot.entries, signal);
            assertCurrent();
            return true;
          }
          if (event.item || event.type === "agent.output.command_execution_output.delta") {
            throw new Error("Agents API output event is missing its turn ID");
          }
          return true;
        }
        if (excludedTurnIds.has(turnId)) {
          if (itemId) {
            excludedItemIds.add(itemId);
          }
          return false;
        }
        if (!coordinatorTurnIds.has(turnId)) {
          await readAdmittedTurns(client, signal);
          assertCurrent();
          if (!coordinatorTurnIds.has(turnId)) {
            excludedTurnIds.add(turnId);
            if (itemId) {
              excludedItemIds.add(itemId);
            }
            return false;
          }
        }
        if (event.item) {
          rememberItemTurn(event.item.id, turnId);
        }
        return true;
      };
      try {
        await persistInput();
        assertCurrent();
        signal.throwIfAborted();
        if (!options.initialInputSubmitted) {
          await awaitReceipt(submit(prompt));
        }
        onSubmitted();
        if (options.initialInputSubmitted) {
          await settleFromSavedState(true);
        }
        while (true) {
          if (settled) {
            break;
          }
          let chunk: IteratorResult<AgentsApiEvent> | undefined;
          let consumedBufferedEvent = false;
          try {
            const buffered = bufferedEvents.shift();
            if (buffered) {
              consumedBufferedEvent = true;
              chunk = { done: false, value: buffered };
            } else if (reconciliationPending) {
              chunk = await waitForAgentsApiEventOrRecovery(nextEvent, signal);
            } else {
              chunk = await nextEvent;
            }
          } catch (error) {
            chunk = disconnectedEvent(error);
          }
          if (!chunk) {
            await settleFromSavedState(true);
            continue;
          }
          if (chunk.done) {
            await reconnectEvents();
            await settleFromSavedState(true);
            continue;
          }
          const event = chunk.value;
          if (!consumedBufferedEvent) {
            nextEvent = events.next();
            void nextEvent.catch(() => {});
          }
          assertCurrent();
          if (!(await belongsToAttempt(event))) {
            continue;
          }
          assertCurrent();
          await options.onEvent(event);
          assertCurrent();
          if (event.type === "agent.session.idle") {
            reconciliationPending = true;
            await settleFromSavedState();
            continue;
          }
          if (
            (event.type === "agent.session.turn.item.added" ||
              event.type === "agent.session.turn.item.done") &&
            event.item?.type === "message" &&
            event.item.role === "user" &&
            event.item.id &&
            !priorInputItemIds.has(event.item.id) &&
            !observedInputItems.has(event.item.id)
          ) {
            observedInputItems.add(event.item.id);
            const inputTurnId =
              event.item.turn_id ?? event.turn_id ?? itemTurnIds.get(event.item.id);
            if (!inputTurnId) {
              throw new Error("Agents API input item is missing its turn ID");
            }
            await settleFromSavedState();
          }
          if (event.type === "error") {
            throw new AgentsApiError(
              event.error?.message ?? "Agents API stream error",
              event.error,
            );
          }
          if (event.type === "agent.session.requires_action") {
            await relayFunctions();
            continue;
          }
          if (event.type === "agent.session.failed") {
            const session = await client.session(sessionId, signal);
            assertCurrent();
            if (session.status !== "failed") {
              continue;
            }
            throw new AgentsApiError(session.error ?? "Agents API session failed", event.error);
          }
          if (event.type === "agent.session.environment.failed") {
            const nativeError = event.environment?.error ?? event.error;
            throw new AgentsApiError(
              nativeError?.message ??
                event.session?.error ??
                `Agents API cannot continue: ${event.type}`,
              nativeError ?? {},
            );
          }
          if (
            (event.type === "agent.session.turn.completed" ||
              event.type === "agent.session.turn.failed" ||
              event.type === "agent.session.turn.cancelled") &&
            event.turn?.subagent_id === null &&
            event.turn.id === latestInputTurnId
          ) {
            reconciliationPending = true;
            rootTurn = event.turn;
            turnFailure = event.type.endsWith(".failed")
              ? new AgentsApiError(
                  event.turn.error?.message ?? "Agents API turn failed",
                  event.turn.error ?? {},
                )
              : undefined;
            cancelled = event.type.endsWith(".cancelled");
            await settleFromSavedState();
          }
        }
      } finally {
        streamController.abort();
        await events.return(undefined);
      }
      if (!rootTurn || !settled) {
        throw new Error(
          "Agents API stream closed before the root turn settled; reset or inspect the session before retrying",
        );
      }
      if (turnFailure) {
        throw turnFailure;
      }
      return { turn: rootTurn, cancelled, terminatedByTool };
    },
    async reconcileAfterClose(cleanupSignal: AbortSignal): Promise<Turn | undefined> {
      if (!closed) {
        throw new Error("Agents API session cleanup requires a closed session attempt");
      }
      if (!submitted || !baselineCaptured) {
        return undefined;
      }
      cleanupSignal.throwIfAborted();
      const session = await cleanupClient.session(sessionId, cleanupSignal);
      cleanupSignal.throwIfAborted();
      if (session.status !== "idle" && session.status !== "failed") {
        throw new Error("Agents API session cleanup requires native work to be retired");
      }
      const snapshot = await history.readSavedState(cleanupClient, cleanupSignal);
      await history.reconcilePriorHistory(cleanupClient, cleanupSignal, snapshot.itemsByTurn);
      await history.projectSavedState(snapshot.entries, cleanupSignal);
      return snapshot.turns.at(-1);
    },
    async close() {
      signal.removeEventListener("abort", onAbort);
      streamController.abort();
      if (submitted && !settled) {
        await cancel();
      }
      await cancellation;
      stopped = true;
      closed = true;
    },
  };
}
