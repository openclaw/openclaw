import { setTimeout as delay } from "node:timers/promises";
import { collectErrorGraphCandidates } from "@openclaw/normalization-core/error-coercion";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  buildAgentRunTerminalOutcomeFromLifecycleEvent,
  classifyAgentRunTerminalOutcome,
  mergeAgentRunTerminalOutcome,
  type AgentRunTerminalOutcome,
} from "../../agents/agent-run-terminal-outcome.js";
import {
  AGENT_RUN_SUPERSEDED_STOP_REASON,
  resolveAgentRunErrorLifecycleFields,
} from "../../agents/run-termination.js";
import { isWorkspaceAccessUnavailableError } from "../../agents/workspace-access.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { isOperatorAuthorityUnavailable } from "../../infra/operator-authority-error.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import {
  claimSystemEventTurn,
  consumeSelectedSystemEventEntries,
} from "../../infra/system-events.js";
import type { SubsystemLogger } from "../../logging/subsystem.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import type {
  SessionEventOptions,
  SessionEventOutcome,
  SessionEventReceipt,
} from "./session-event-contract.js";

export function resolveSessionEventTerminalOutcome(params: {
  operation?: Pick<ReplyOperation, "result" | "abortSignal">;
  signal: AbortSignal;
  failure?: Error | string;
  genericFailure?: string;
  terminalOutcome?: AgentRunTerminalOutcome;
  previouslyCommitted?: true;
}): {
  failure: Error | string | undefined;
  terminalOutcome: AgentRunTerminalOutcome;
  status: SessionEventOutcome["status"];
} {
  if (params.previouslyCommitted) {
    return {
      failure: undefined,
      terminalOutcome: buildAgentRunTerminalOutcomeFromLifecycleEvent({ phase: "end" }),
      status: "completed",
    };
  }
  const { operation, signal, genericFailure } = params;
  let { failure, terminalOutcome } = params;
  const result = operation?.result;
  const failed = result?.kind === "failed";
  const aborted = result?.kind === "aborted";
  const terminalSignal = operation?.abortSignal.aborted ? operation.abortSignal : signal;
  const cause = failed ? result.cause : undefined;
  const terminalError = cause ?? failure;
  if (!failure && cause !== undefined) {
    failure = cause instanceof Error ? cause : formatErrorMessage(cause);
  }
  failure ??= genericFailure;
  terminalOutcome = mergeAgentRunTerminalOutcome(
    terminalOutcome,
    buildAgentRunTerminalOutcomeFromLifecycleEvent({
      phase: failed || aborted || failure ? "error" : "end",
      data: {
        ...(failed && result.code === "run_stalled" ? { status: "timeout" } : {}),
        ...(aborted ? { aborted: true } : {}),
        ...(aborted && result.code === "aborted_for_supersession"
          ? { stopReason: AGENT_RUN_SUPERSEDED_STOP_REASON }
          : {}),
        ...resolveAgentRunErrorLifecycleFields(
          terminalError ?? terminalSignal.reason,
          failed ? undefined : terminalSignal,
        ),
        ...resolveAgentRunErrorLifecycleFields(terminalError ?? terminalSignal.reason, undefined),
        error: terminalError,
      },
      abortSignal: failed ? undefined : terminalSignal,
    }),
  );
  const classification = classifyAgentRunTerminalOutcome(terminalOutcome);
  const status =
    classification === "cancellation"
      ? "cancelled"
      : classification === "success"
        ? "completed"
        : "failed";
  return { failure, terminalOutcome, status };
}

const RESTART_WORKSPACE_RECONNECT_WINDOW_MS = 60_000;
const RESTART_WORKSPACE_RECONNECT_POLL_MS = 1_000;

export type SessionEventReadmission = {
  attempt: number;
  configAttempt: number;
  reconnectDeadline: number;
};

export function createSessionEventReadmission(): SessionEventReadmission {
  return {
    attempt: 0,
    configAttempt: 0,
    reconnectDeadline: Date.now() + RESTART_WORKSPACE_RECONNECT_WINDOW_MS,
  };
}

type SessionEventReadmissionFacts = {
  source: SessionEventOptions["source"];
  failure: unknown;
  configPolicy: { readonly changed: boolean; canReadmit(attempt: number): boolean };
  inputSettled: boolean;
  accepted: boolean;
  adopted: boolean;
  started: boolean;
  conversationResultCommitted?: true;
  previouslyCommitted?: true;
  delivery: { delivered: boolean; deliveryAttempted: boolean; deliveryAmbiguous: boolean };
  abandoned: boolean;
};

function isUndispatchedWorkspaceDisconnect(error: unknown): boolean {
  return (
    isWorkspaceAccessUnavailableError(error) &&
    collectErrorGraphCandidates(error, (current) => [current.cause]).some((candidate) => {
      const details = asNullableRecord(asNullableRecord(candidate)?.details);
      return (
        asNullableRecord(details?.nodeError)?.code === "NOT_CONNECTED" &&
        details?.nodeCommandDispatched === false
      );
    })
  );
}

function isSessionEventReadmissionGateOpen(
  facts: Pick<
    SessionEventReadmissionFacts,
    "previouslyCommitted" | "started" | "delivery" | "abandoned"
  >,
  signal: AbortSignal,
): boolean {
  return (
    !facts.previouslyCommitted &&
    !facts.started &&
    !facts.delivery.deliveryAttempted &&
    !signal.aborted &&
    !facts.abandoned
  );
}

export function isSessionEventConfigReadmissionEligible(
  readmission: Pick<SessionEventReadmission, "configAttempt">,
  facts: Pick<
    SessionEventReadmissionFacts,
    "previouslyCommitted" | "started" | "delivery" | "abandoned" | "configPolicy"
  >,
  signal: AbortSignal,
): boolean {
  return (
    isSessionEventReadmissionGateOpen(facts, signal) &&
    facts.configPolicy.changed &&
    facts.configPolicy.canReadmit(readmission.configAttempt)
  );
}

function resolveSessionEventReadmissionKind(
  readmission: SessionEventReadmission,
  facts: SessionEventReadmissionFacts,
  signal: AbortSignal,
  solePrivateExec: boolean,
): "config" | "reconnect" | "operator" | undefined {
  if (!isSessionEventReadmissionGateOpen(facts, signal)) {
    return undefined;
  }
  if (isSessionEventConfigReadmissionEligible(readmission, facts, signal)) {
    return "config";
  }
  const untouched =
    facts.inputSettled &&
    !facts.accepted &&
    !facts.adopted &&
    !facts.conversationResultCommitted &&
    !facts.delivery.delivered &&
    !facts.delivery.deliveryAmbiguous;
  if (!untouched) {
    return undefined;
  }
  if (
    solePrivateExec &&
    readmission.attempt === 0 &&
    isOperatorAuthorityUnavailable(facts.failure)
  ) {
    return "operator";
  }
  return facts.source === "restart" &&
    Date.now() < readmission.reconnectDeadline &&
    isUndispatchedWorkspaceDisconnect(facts.failure)
    ? "reconnect"
    : undefined;
}

async function prepareSessionEventReadmission(
  readmission: SessionEventReadmission,
  signal: AbortSignal,
  facts: () => SessionEventReadmissionFacts,
  solePrivateExec: boolean,
): Promise<SessionEventReadmission | undefined> {
  const resolveKind = () =>
    resolveSessionEventReadmissionKind(readmission, facts(), signal, solePrivateExec);
  const pending = resolveKind();
  if (!pending) {
    return undefined;
  }
  const delayMs =
    pending === "reconnect"
      ? RESTART_WORKSPACE_RECONNECT_POLL_MS
      : 100 * 2 ** readmission.configAttempt;
  await delay(delayMs, undefined, { signal }).catch((error: unknown) => {
    if (!signal.aborted) {
      throw error;
    }
  });
  const kind = resolveKind();
  return kind
    ? {
        ...readmission,
        attempt: readmission.attempt + 1,
        configAttempt: readmission.configAttempt + (kind === "config" ? 1 : 0),
      }
    : undefined;
}

function readmitSessionEventOccurrence(params: {
  text: string;
  options: SessionEventOptions &
    Required<Pick<SessionEventOptions, "agentId" | "sessionKey" | "occurrences">>;
  readmission: SessionEventReadmission;
  adopted: boolean;
  occurrenceId: string;
  enqueue: (
    text: string,
    options: SessionEventOptions,
    readmission: SessionEventReadmission,
  ) => SessionEventReceipt;
  log: Pick<SubsystemLogger, "error">;
}): { receipt?: SessionEventReceipt; failure?: Error | string } {
  const { options } = params;
  options.preserveOccurrenceOnRejection =
    options.preserveOccurrenceOnRejection && !params.adopted ? true : undefined;
  try {
    return { receipt: params.enqueue(params.text, options, params.readmission) };
  } catch (error) {
    if (!options.preserveOccurrenceOnRejection) {
      claimSystemEventTurn(
        resolveSystemEventQueueKey(options.sessionKey, options.agentId),
        options.occurrences,
        () => {},
        options.agentId,
      )?.cancel();
    }
    const failure = error instanceof Error ? error : String(error);
    params.log.error("session event policy readmission rejected", {
      source: options.source,
      agentId: options.agentId,
      sessionKey: options.sessionKey,
      eventId: params.occurrenceId,
      error: String(failure),
    });
    return { failure };
  }
}

type SessionEventTerminal = ReturnType<typeof resolveSessionEventTerminalOutcome>;

export async function settleSessionEventAttempt(params: {
  text: string;
  options: SessionEventOptions &
    Required<Pick<SessionEventOptions, "agentId" | "sessionKey" | "occurrences">>;
  signal: AbortSignal;
  occurrenceId: string;
  ownership: { release: () => void; cancel: () => void };
  retry: SessionEventReadmission;
  privateExec: boolean;
  facts: () => SessionEventReadmissionFacts;
  waitingProvider?: string;
  onSettling: (error?: Error | string) => SessionEventTerminal;
  enqueue: (
    text: string,
    options: SessionEventOptions,
    readmission: SessionEventReadmission,
  ) => SessionEventReceipt;
  log: Pick<SubsystemLogger, "error">;
}): Promise<{
  terminal: SessionEventTerminal;
  receipt?: SessionEventReceipt;
  failure?: Error | string;
}> {
  const { signal, ownership, options, privateExec } = params;
  const finish = (terminal: SessionEventTerminal) => {
    if (terminal.status === "failed") {
      params.log.error("session event execution failed", {
        source: options.source,
        agentId: options.agentId,
        sessionKey: options.sessionKey,
        eventId: params.occurrenceId,
        error: String(terminal.failure),
      });
    }
    return { terminal };
  };
  const next = await prepareSessionEventReadmission(
    params.retry,
    signal,
    params.facts,
    privateExec && !options.execResultStored,
  );
  const facts = params.facts();
  const provider =
    !next &&
    facts.inputSettled &&
    !facts.started &&
    !facts.previouslyCommitted &&
    !facts.conversationResultCommitted &&
    !facts.delivery.delivered &&
    !facts.delivery.deliveryAttempted &&
    !facts.delivery.deliveryAmbiguous &&
    !facts.abandoned &&
    !signal.aborted
      ? params.waitingProvider
      : undefined;
  const terminal = params.onSettling();
  const unavailable = !signal.aborted && isOperatorAuthorityUnavailable(terminal.failure);
  if (next || provider !== undefined) {
    try {
      const automation = options.scheduledAutomation;
      if (provider !== undefined) {
        await automation?.providerRunSlot?.wait(provider, signal);
      }
      if (automation?.readmitOperator) {
        const admission = await automation.readmitOperator(signal);
        options.scheduledAutomation = { ...automation, ...admission };
      }
      signal.throwIfAborted();
    } catch (error) {
      const stopped = params.onSettling(error instanceof Error ? error : String(error));
      ownership.cancel();
      return finish(stopped);
    }
    ownership.release();
    const readmitted = readmitSessionEventOccurrence({
      text: params.text,
      options,
      readmission: next ?? { ...params.retry, attempt: params.retry.attempt + 1 },
      occurrenceId: params.occurrenceId,
      adopted: facts.adopted,
      enqueue: params.enqueue,
      log: params.log,
    });
    return {
      ...readmitted,
      terminal:
        provider !== undefined && readmitted.failure !== undefined
          ? params.onSettling(readmitted.failure)
          : terminal,
    };
  }
  const untouched = !facts.previouslyCommitted && !facts.adopted && !facts.started;
  if (untouched && unavailable && options.execResultStored) {
    // The saved row is retried, so a copy left here would add one more on every try. Removing it
    // must not cancel this turn: its outcome still has to say that the refusal was temporary.
    ownership.release();
    consumeSelectedSystemEventEntries(
      resolveSystemEventQueueKey(options.sessionKey, options.agentId),
      options.occurrences,
    );
  } else if (
    untouched &&
    (options.preserveOccurrenceOnRejection ||
      (!privateExec && unavailable && options.source !== "restart" && !options.recoverScriptWake))
  ) {
    ownership.release();
  } else {
    ownership.cancel();
  }
  return finish(terminal);
}
