import { isDeepStrictEqual } from "node:util";
import { iterateSessionContextMessages } from "../../packages/agent-core/src/harness/session/session.js";
import type { InternalBackgroundResults } from "../../packages/agent-core/src/internal-hooks.js";
import { buildExecResultUpdate } from "../../packages/agent-core/src/operator-messages.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { Model } from "../llm/types.js";
import { logWarn } from "../logger.js";
import type { ChatRef } from "../sessions/chat-ref.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { getSessionControllerOperation } from "../sessions/session-controller.js";
import { readReplyOperationPermissionCeiling } from "../sessions/session-controller.message-injection.js";
import { captureSessionTarget } from "../sessions/session-controller.target.js";
import { releaseOwedOfRun, takeOwedForRun } from "../sessions/wake.js";
import type { ProcessSession } from "./bash-process-registry.js";

type ExecResultUpdate = ReturnType<typeof buildExecResultUpdate>;
type TranscriptBranch = Parameters<typeof iterateSessionContextMessages>[0];

type ResultMessage = {
  update: ExecResultUpdate;
  results: NonNullable<ReturnType<typeof takeOwedForRun>>;
  attempt: object;
  wasSent?: true;
};

type RunResults = {
  startedBy: ReadonlySet<string | undefined>;
  message?: ResultMessage;
  attempt?: object;
};

const resultsByRun = new WeakMap<ReplyOperation, RunResults>();

export function startingRun(
  { agentId, storePath, sessionKey }: ChatRef,
  command: Pick<ProcessSession, "startedAt" | "startedByRunId">,
): ReplyOperation | undefined {
  try {
    const run = getSessionControllerOperation(
      sessionKey,
      captureSessionTarget({ storeScope: storePath, sessionKey, agentId }),
    );
    return run &&
      resultsByRun.get(run)?.startedBy.has(command.startedByRunId) &&
      run.startedAtMs <= command.startedAt
      ? run
      : undefined;
  } catch (error) {
    logWarn(
      `exec: completion stays queued because the starting run could not be resolved (${formatErrorMessage(error)}).`,
    );
    return undefined;
  }
}

function openRun(run: ReplyOperation, runId: string): RunResults {
  const results: RunResults = { startedBy: new Set([runId]) };
  resultsByRun.set(run, results);
  const end = () => {
    resultsByRun.delete(run);
    results.message = undefined;
    releaseOwedOfRun(run);
  };
  void run.ownerSettlement.then(end, end);
  return results;
}

function isReplayed(update: ExecResultUpdate, branch: TranscriptBranch): boolean {
  const { customType, content, details } = update;
  for (const message of iterateSessionContextMessages(branch)) {
    if (
      message.role === "custom" &&
      message.content === content &&
      message.customType === customType &&
      isDeepStrictEqual(message.details, details)
    ) {
      return true;
    }
  }
  return false;
}

export type AttemptResults = ReturnType<typeof createAttemptResults>;

export function createAttemptResults(
  run: ReplyOperation | undefined,
  runId: string,
  readBranch: () => TranscriptBranch,
) {
  const results = run && (resultsByRun.get(run) ?? openRun(run, runId));
  const attempt = {};
  if (results) {
    results.attempt = attempt;
  }
  const isCurrent = () => results?.attempt === attempt;
  let sent: ResultMessage | undefined;
  let nextRoute: string | undefined;
  let reportedRoute: string | undefined;
  return {
    startCall() {
      sent = undefined;
    },
    noteSent(readUserTexts?: () => string[]) {
      const message = results?.message;
      reportedRoute = readUserTexts && nextRoute;
      sent =
        message?.results.isUnread() &&
        readUserTexts?.().some((text) => text.includes(message.update.content))
          ? message
          : undefined;
      if (sent) {
        sent.wasSent = true;
      }
    },
    take(model: Pick<Model, "provider" | "api" | "id" | "baseUrl">) {
      nextRoute = JSON.stringify([model.provider, model.api, model.id, model.baseUrl]);
      const message = results?.message;
      const isLost = message && !message.wasSent && message.attempt !== attempt;
      if (
        !run ||
        !results ||
        !isCurrent() ||
        reportedRoute !== nextRoute ||
        (!isLost && message?.results.isUnread()) ||
        readReplyOperationPermissionCeiling(run)
      ) {
        return [];
      }
      const taken = takeOwedForRun(run);
      if (!taken) {
        return [];
      }
      const update = () => buildExecResultUpdate(taken.id, taken.text);
      results.message = { update: update(), results: taken, attempt };
      return [update()];
    },
    onTurnAccepted() {
      const message = sent;
      sent = undefined;
      return message &&
        message === results?.message &&
        isCurrent() &&
        message.results.isUnread() &&
        isReplayed(message.update, readBranch())
        ? message.results.confirm()
        : undefined;
    },
  } satisfies InternalBackgroundResults & Record<string, unknown>;
}
