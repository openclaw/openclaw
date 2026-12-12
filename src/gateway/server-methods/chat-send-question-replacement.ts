import { performance } from "node:perf_hooks";
import type { TurnGrant } from "../../agents/admitted-run-operator-authority.types.js";
import {
  getActiveAgentRunDelegatedAuthority,
  getAgentRunContext,
} from "../../infra/agent-run-registry.js";
import { QUESTION_COMPOSER_REPLACEMENT } from "../../shared/question-composer-replacement.js";
import { canSelectQuestion } from "../question-access.js";
import {
  prepareQuestionAuthorization,
  withPreparedQuestionSessions,
} from "../question-session-access.js";
import { isChatSendTextCommand, type NormalizedChatSendRequest } from "./chat-send-request.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

/** The composer can answer one ordinary question; other prompts yield to the new instruction. */
export async function prepareChatSendQuestionReplacement(
  options: GatewayRequestHandlerOptions,
  request: NormalizedChatSendRequest,
  sessionKey: string,
  runId: string | undefined,
  grant: TurnGrant | undefined,
) {
  if (
    !grant?.questionReplace ||
    !runId ||
    isChatSendTextCommand(request) ||
    (request.p.queueMode !== undefined && request.p.queueMode !== "steer") ||
    !request.rawMessage.trim()
  ) {
    return undefined;
  }
  const manager = options.context.questionManager;
  const authority = getAgentRunContext(runId)?.delegatedAuthority;
  if (!manager || !authority) {
    return undefined;
  }
  const receivedAtMs = performance.timeOrigin + request.chatSendReceivedAtMs;
  const questions = manager.list(
    (record) =>
      record.sessionKey === sessionKey &&
      record.createdAtMs <= receivedAtMs &&
      (record.questions.length > 1 ||
        record.questions.some(
          (item) =>
            item.isSecret ||
            item.secretStore ||
            (item.questionId === "required_action" && !item.isOther),
        )) &&
      canSelectQuestion(manager, record.id, options.client),
  );
  for (const question of questions) {
    const observation = manager.observe(question.id, question);
    // Host decisions and MCP forms keep their own input/consent contracts.
    if (
      !observation?.requesterRun ||
      observation.authorizeClient ||
      question.questions.some((item) => item.presentation === "form") ||
      getActiveAgentRunDelegatedAuthority(observation.requesterRun) !== authority
    ) {
      continue;
    }
    const authorization = prepareQuestionAuthorization(options, observation, question.id, "mutate");
    const allowed = await withPreparedQuestionSessions(
      options,
      [authorization.target],
      ([prepared]) => !authorization.authorize(prepared),
      { assertCurrent: authorization.assertCurrent },
    );
    if (!allowed) {
      return undefined;
    }
    const requester = observation.requesterRun;
    return () => {
      if (
        getAgentRunContext(runId)?.delegatedAuthority === authority &&
        getActiveAgentRunDelegatedAuthority(requester) === authority &&
        manager.get(question.id) === question
      ) {
        manager.cancel(question.id, QUESTION_COMPOSER_REPLACEMENT);
      }
    };
  }
  return undefined;
}
