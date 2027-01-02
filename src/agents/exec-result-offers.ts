import { isDeepStrictEqual } from "node:util";
import { iterateSessionContextMessages } from "../../packages/agent-core/src/harness/session/session.js";
import type { InternalBackgroundResults } from "../../packages/agent-core/src/internal-hooks.js";
import { buildExecResultUpdate } from "../../packages/agent-core/src/operator-messages.js";
import type { Model } from "../llm/types.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type { ChatRef } from "../sessions/chat-ref.js";
import { getCurrentSessionControllerOwner } from "../sessions/session-controller.context.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import {
  getSessionControllerEntryForOperation,
  isCurrentSessionControllerOperation,
} from "../sessions/session-controller.identity.js";
import { readReplyOperationPermissionCeiling } from "../sessions/session-controller.message-injection.js";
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
  canRead?: boolean;
  message?: ResultMessage;
  attempt?: object;
};

const resultsByRun = new WeakMap<ReplyOperation, RunResults>();

export function launchingRun(): ProcessSession["startedBy"] {
  const run = getCurrentSessionControllerOwner();
  return run && new WeakRef(run);
}

export function startingRun({ agentId, sessionKey }: ChatRef, { startedBy }: ProcessSession) {
  const run = startedBy?.deref();
  return run &&
    !run.result &&
    isCurrentSessionControllerOperation(run) &&
    getSessionControllerEntryForOperation(run).aliases.has(sessionKey) &&
    (!run.agentId || run.agentId === normalizeAgentId(agentId))
    ? resultsByRun.get(run)
    : undefined;
}

function openRun(run: ReplyOperation): RunResults {
  const results: RunResults = {};
  resultsByRun.set(run, results);
  const end = () => {
    resultsByRun.delete(run);
    results.message = undefined;
    releaseOwedOfRun(results);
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
  readBranch: () => TranscriptBranch,
) {
  const results = run && (resultsByRun.get(run) ?? openRun(run));
  const attempt = {};
  if (results) {
    results.attempt = attempt;
    results.canRead = false;
  }
  const isCurrent = () => results?.attempt === attempt;
  let sent: ResultMessage | undefined;
  let route: string | undefined;
  let reportedRoute: string | undefined;
  const noteRoute = () => {
    if (run && results && isCurrent()) {
      results.canRead =
        route !== undefined && reportedRoute === route && !readReplyOperationPermissionCeiling(run);
    }
  };
  return {
    startCall() {
      sent = undefined;
    },
    noteSent(readUserTexts?: () => string[]) {
      const message = results?.message;
      reportedRoute = readUserTexts && route;
      noteRoute();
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
      route = JSON.stringify([model.provider, model.api, model.id, model.baseUrl]);
      noteRoute();
      const message = results?.message;
      const isLost = message && !message.wasSent && message.attempt !== attempt;
      if (
        !results ||
        !isCurrent() ||
        !results.canRead ||
        (!isLost && message?.results.isUnread())
      ) {
        return [];
      }
      const taken = takeOwedForRun(results);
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
