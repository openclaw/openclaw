import { setTimeout as delay } from "node:timers/promises";
import type { Turn } from "openai/resources/beta/agents/sessions/turns";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import { racePromiseWithAbortSignal, resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  AgentsApiClient,
  isAgentsApiTerminalTurn,
  type AgentsApiEvent,
  type AgentsApiFunctionCall,
  type AgentsApiItem,
} from "./agentsapi-client.js";
import { AgentsApiError, isAgentsApiTransportDisconnect } from "./agentsapi-errors.js";
import {
  createAgentsApiSessionHistory,
  waitForAgentsApiEventOrRecovery,
} from "./agentsapi-session-history.js";
import { readAgentsApiFinalText } from "./agentsapi-text.js";
import type { AgentsApiToolExecutionResult } from "./agentsapi-tools.js";

export function createAgentsApiSession(options: {
  config?: OpenClawConfig;
  client: AgentsApiClient;
  cleanupClient: AgentsApiClient;
  sessionId: string;
  signal: AbortSignal;
  assertCurrent: () => void;
  initialInputSubmitted?: true;
  onFirstEvent?: () => void;
  countUndeliveredInputs?: (turn: Turn) => Promise<number>;
  onEvent: (event: AgentsApiEvent) => void | Promise<void>;
  onReconcile?: (turn: Turn, items: AgentsApiItem[]) => Promise<void>;
  onReconcileHistory?: (entries: Array<{ turn: Turn; items: AgentsApiItem[] }>) => Promise<void>;
  onSettled?: () => void;
  onUsageError?: (error: unknown) => void;
  onPriorHistoryError?: (error: unknown) => void;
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
  let pendingHistory: Promise<void> | undefined;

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
    readUsageTurns(readSignal = signal) {
      if (!submitted || !settled) {
        return Promise.resolve([]);
      }
      return (usageTurns ??= history.readUsageTurns(readSignal));
    },
    async run(prompt: string, persistInput: () => Promise<void>, onSubmitted: () => void) {
      signal.throwIfAborted();
      let joinedTurnId: string | undefined;
      let alreadyAnswered = false;
      if (!options.initialInputSubmitted) {
        const latest = (await client.turns(sessionId, signal, undefined, true))[0];
        assertCurrent();
        baselineTurnId = latest?.id;
        const undelivered = latest && (await options.countUndeliveredInputs?.(latest));
        assertCurrent();
        if (latest && (undelivered || !isAgentsApiTerminalTurn(latest.status))) {
          const turns = await client.turns(sessionId, signal);
          assertCurrent();
          const latestIndex = turns.findIndex((turn) => turn.id === latest.id);
          if (latestIndex < 0) {
            throw new Error("Agents API continuation lost its active root turn");
          }
          const items = await client.items(sessionId, latest.id, signal);
          assertCurrent();
          const isInput = (item: AgentsApiItem) => item.type === "message" && item.role === "user";
          const inputs = items.filter(isInput);
          const replies = items.slice(items.findLastIndex(isInput) + 1);
          const last = replies.at(-1);
          alreadyAnswered =
            inputs.length > 0 &&
            inputs.length === undelivered &&
            (latest.status === "completed"
              ? readAgentsApiFinalText(replies) !== ""
              : !isAgentsApiTerminalTurn(latest.status) &&
                last?.phase === "final_answer" &&
                last.status === "completed");
          if (alreadyAnswered || !isAgentsApiTerminalTurn(latest.status)) {
            joinedTurnId = latest.id;
            baselineTurnId = turns[latestIndex - 1]?.id;
          }
          if (alreadyAnswered) {
            submitted = true;
            reconciliationPending = true;
            admittedMessageCount = inputs.length;
          } else if (joinedTurnId) {
            for (const item of inputs) {
              priorInputItemIds.add(item.id);
            }
          }
        }
        baselineCaptured = true;
        if (baselineTurnId) {
          excludedTurnIds.add(baselineTurnId);
        }
      }
      const needsInputEvidence = Boolean(baselineTurnId || joinedTurnId);
      const callAdmissions = new Map<string, { inputCount: number; relayed: boolean }>();
      const relayFunctions = async (): Promise<void> => {
        assertCurrent();
        signal.throwIfAborted();
        let submissionFence = submission;
        await bufferUntil(submissionFence);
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
          await bufferUntil(acknowledgementFence);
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
      const progressProbe = new AbortController();
      let onFirstEvent = options.onFirstEvent;
      const markFirstEvent = () => {
        assertCurrent();
        onFirstEvent?.();
        onFirstEvent = undefined;
        progressProbe.abort();
      };
      if (alreadyAnswered) {
        markFirstEvent();
      }
      const bufferedEvents: AgentsApiEvent[] = [];
      const readUntilSubmission = async () => {
        while (true) {
          const chunk = await events.next();
          if (chunk.done || submitted) {
            return chunk;
          }
          bufferedEvents.push(chunk.value);
        }
      };
      let nextEvent = readUntilSubmission();
      void nextEvent.catch(() => {});
      let missedEvents = Boolean(options.initialInputSubmitted || joinedTurnId);
      const reconnectEvents = async () => {
        reconciliationPending = true;
        missedEvents = true;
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
      const eventIdentity = (event: AgentsApiEvent) => {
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
        return { itemId, turnId: turnIds.values().next().value };
      };
      const isNewInput = (item: AgentsApiItem) =>
        item.type === "message" &&
        item.role === "user" &&
        item.id.length > 0 &&
        !priorInputItemIds.has(item.id);
      const hasNewSessionInput = async (readSignal: AbortSignal, event?: AgentsApiEvent) => {
        const identity = event ? eventIdentity(event) : undefined;
        let turnId = identity?.turnId;
        if (turnId && excludedTurnIds.has(turnId)) {
          return false;
        }
        if (turnId && turnId === joinedTurnId && event?.item && isNewInput(event.item)) {
          return true;
        }
        if (!identity && !needsInputEvidence) {
          return true;
        }
        let items: AgentsApiItem[] | undefined;
        if (!turnId && identity?.itemId) {
          items = await client.items(sessionId, undefined, readSignal);
          readSignal.throwIfAborted();
          assertCurrent();
          turnId = items.find((item) => item.id === identity.itemId)?.turn_id;
          if (!turnId) {
            return false;
          }
        }
        const turns = await client.turns(sessionId, readSignal, baselineTurnId);
        readSignal.throwIfAborted();
        assertCurrent();
        const turn = turnId ? turns.find((entry) => entry.id === turnId) : turns.at(-1);
        if (!turn) {
          return false;
        }
        if (turn.id !== joinedTurnId) {
          return true;
        }
        items ??= await client.items(sessionId, turn.id, readSignal);
        return items.some((item) => item.turn_id === turn.id && isNewInput(item));
      };
      const hasCurrentWork = (turnId?: string) =>
        (turnId !== undefined && turnId !== joinedTurnId) || observedInputItems.size > 0;
      const readSignal = AbortSignal.any([signal, progressProbe.signal]);
      const observeActivity = async (event?: AgentsApiEvent) => {
        const confirmed = await racePromiseWithAbortSignal(
          () => hasNewSessionInput(readSignal, event),
          readSignal,
        ).catch(() => false);
        if (confirmed && !readSignal.aborted && onFirstEvent) {
          markFirstEvent();
        }
      };
      const createActivityObserver = () => {
        const pending = new Map<string | undefined, AgentsApiEvent | undefined>();
        let checking: Promise<void> | undefined;
        const check = async () => {
          for (const [id, event] of pending) {
            if (readSignal.aborted) {
              break;
            }
            pending.delete(id);
            await observeActivity(event);
          }
          checking = undefined;
        };
        return (event?: AgentsApiEvent, id?: string) => {
          pending.set(id, event);
          if (!checking) {
            checking = check();
            void checking.catch(() => {});
          }
        };
      };
      const checkStatus = createActivityObserver();
      const checkJoinedTurn = createActivityObserver();
      const checkNewTurn = createActivityObserver();
      const checkItem = createActivityObserver();
      const observeProgress = async (event: AgentsApiEvent, afterReceipt: boolean) => {
        if (!submitted || !onFirstEvent) {
          return;
        }
        if (event.type === "agent.session.idle") {
          if (afterReceipt) {
            checkStatus();
          }
          return;
        }
        const turnId = event.turn?.id ?? event.turn_id ?? event.item?.turn_id;
        if (turnId && turnId === joinedTurnId) {
          if (event.item && isNewInput(event.item)) {
            await observeActivity(event);
          } else {
            checkJoinedTurn(event);
          }
        } else if (turnId) {
          checkNewTurn(event, turnId);
        } else if (event.item || event.item_id) {
          checkItem(event, event.item?.id ?? event.item_id);
        } else if (
          event.type === "agent.session.in_progress" ||
          event.type === "agent.session.requires_action"
        ) {
          checkStatus();
        }
      };
      const bufferUntil = async (
        pending: Promise<void>,
        phase: "receipt" | "history" = "receipt",
      ) => {
        const ready = pending.then(
          () => ({ kind: "ready" as const }),
          (error: unknown) => ({ kind: "failed" as const, error }),
        );
        while (true) {
          if (phase === "history" && !onFirstEvent) {
            break;
          }
          signal.throwIfAborted();
          let chunk: IteratorResult<AgentsApiEvent> | Awaited<typeof ready>;
          try {
            chunk = await Promise.race([ready, nextEvent]);
          } catch (error) {
            chunk = disconnectedEvent(error);
          }
          if ("kind" in chunk) {
            if (chunk.kind === "failed") {
              throw chunk.error;
            }
            return;
          }
          if (phase === "history" && !onFirstEvent) {
            break;
          }
          if (chunk.done) {
            await reconnectEvents();
            continue;
          }
          const event = chunk.value;
          if (phase === "history") {
            eventIdentity(event);
          }
          bufferedEvents.push(event);
          await observeProgress(event, phase === "history");
          nextEvent = events.next();
          void nextEvent.catch(() => {});
        }
        await pending;
      };
      const settleFromSavedState = async (recover = false): Promise<void> => {
        const submissionFence = submission;
        await bufferUntil(submissionFence);
        assertCurrent();
        const admittedCount = admittedMessageCount;
        const snapshot = await history.readSavedState(client, signal);
        assertCurrent();
        const latest = snapshot.turns.at(-1);
        if (
          onFirstEvent &&
          needsInputEvidence &&
          latest &&
          !isAgentsApiTerminalTurn(latest.status) &&
          hasCurrentWork(latest.id)
        ) {
          markFirstEvent();
        }
        const session = await client.session(sessionId, signal);
        assertCurrent();
        if (session.status === "failed") {
          throw new Error(session.error ?? "Agents API session failed");
        }
        if (session.status === "requires_action") {
          await history.projectSavedState(snapshot.entries, signal);
          assertCurrent();
          await relayFunctions();
          if (settled) {
            return;
          }
        }
        settled = Boolean(
          rootTurn &&
          rootTurn.id === latest?.id &&
          session.status === "idle" &&
          submissionFence === submission &&
          admittedCount === admittedMessageCount &&
          observedInputItems.size === admittedCount,
        );
        if (settled) {
          options.onSettled?.();
        }
        if (settled || recover) {
          await history.projectSavedState(snapshot.entries, signal);
          assertCurrent();
        }
      };
      const admitEvent = async (event: AgentsApiEvent) => {
        const { itemId, turnId } = eventIdentity(event);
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
            return { turnId: itemTurnIds.get(itemId), snapshot };
          }
          if (event.item || event.type === "agent.output.command_execution_output.delta") {
            throw new Error("Agents API output event is missing its turn ID");
          }
          return { turnId };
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
        return { turnId };
      };
      try {
        await persistInput();
        assertCurrent();
        signal.throwIfAborted();
        pendingHistory = history.reconcilePriorHistory(client, signal).catch((error: unknown) => {
          if (!signal.aborted) {
            options.onPriorHistoryError?.(error);
          }
        });
        if (!options.initialInputSubmitted && !alreadyAnswered) {
          await bufferUntil(submit(prompt));
        }
        onSubmitted();
        assertCurrent();
        if (!needsInputEvidence) {
          progressProbe.abort();
        } else if (onFirstEvent) {
          for (const event of bufferedEvents) {
            eventIdentity(event);
            await observeProgress(event, true);
          }
          await bufferUntil(pendingHistory, "history");
          pendingHistory = undefined;
          signal.throwIfAborted();
          assertCurrent();
        }
        while (true) {
          if (settled) {
            break;
          }
          if (missedEvents && !pendingHistory) {
            missedEvents = false;
            await settleFromSavedState(true);
            continue;
          }
          let chunk: IteratorResult<AgentsApiEvent> | undefined;
          const buffered = bufferedEvents.shift();
          try {
            if (buffered) {
              chunk = { done: false, value: buffered };
            } else if (pendingHistory) {
              const next = await Promise.race([pendingHistory, nextEvent]);
              if (!next) {
                pendingHistory = undefined;
                signal.throwIfAborted();
                assertCurrent();
                continue;
              }
              chunk = next;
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
            continue;
          }
          const event = chunk.value;
          if (!buffered) {
            nextEvent = events.next();
            void nextEvent.catch(() => {});
          }
          assertCurrent();
          const admission = await admitEvent(event);
          if (!admission) {
            continue;
          }
          if (onFirstEvent) {
            if (!needsInputEvidence || hasCurrentWork(admission.turnId)) {
              markFirstEvent();
            } else if (!buffered) {
              await observeProgress(event, true);
            }
          }
          if (pendingHistory) {
            await pendingHistory;
            pendingHistory = undefined;
            signal.throwIfAborted();
            assertCurrent();
            if (missedEvents) {
              bufferedEvents.unshift(event);
              continue;
            }
          }
          if (admission.snapshot) {
            await history.projectSavedState(admission.snapshot.entries, signal);
            assertCurrent();
          }
          await options.onEvent(event);
          assertCurrent();
          if (
            (joinedTurnId || reconciliationPending) &&
            event.type === "agent.session.turn.item.done" &&
            event.item?.type === "command_execution" &&
            event.item.output == null
          ) {
            await settleFromSavedState(true);
            continue;
          }
          if (event.type === "agent.session.idle") {
            reconciliationPending = true;
            await settleFromSavedState();
            continue;
          }
          if (
            (event.type === "agent.session.turn.item.added" ||
              event.type === "agent.session.turn.item.done") &&
            event.item &&
            isNewInput(event.item) &&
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
            await (reconciliationPending ? settleFromSavedState(true) : relayFunctions());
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
        progressProbe.abort();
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
      if (pendingHistory) {
        await racePromiseWithAbortSignal(pendingHistory, cleanupSignal);
      }
      const snapshot = await history.readSavedState(cleanupClient, cleanupSignal);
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
