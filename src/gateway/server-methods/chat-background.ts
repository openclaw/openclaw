import { Value } from "typebox/value";
import {
  ChatBackgroundParamsSchema,
  type ChatBackgroundListResult,
} from "../../../packages/gateway-protocol/src/schema/chat-background.js";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/schema/error-codes.js";
import { listSubagentRunsForRequester } from "../../agents/subagents/registry/subagent-registry-read.js";
import { selectBySessionId } from "../../config/sessions/session-entry-view.js";
import {
  backgroundRequestRunIds,
  getBackgroundSessionOperation,
  prepareBackgroundShellMove,
  moveSessionOperationToBackground,
} from "../../sessions/session-controller.background.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import {
  canMoveChatRunToBackground,
  getRpcSourceForGateway,
  getRpcSourceIdentity,
  isRpcSourceActive,
  listRpcSourceEntriesForTarget,
} from "../../sessions/session-controller.rpc-sources.js";
import {
  captureSessionTarget,
  type SessionTarget,
} from "../../sessions/session-controller.target.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { withReadySessionRows } from "../session-row-prepared-read.js";
import { prepareProjectedSessionPresentation } from "../session-row-presentation.js";
import { requireSessionRowProjection } from "../session-row-projection-access.js";
import { captureGatewayScopeMatcher } from "../session-runtime-scope.js";
import {
  bindChatAbortManagedSession,
  canRequesterAbortChatRun,
  captureChatAbortAuthority,
  getChatRunAbortAuthority,
  resolveChatAbortRequester,
  type ChatAbortRequester,
} from "./chat-abort-authorization.js";
import type { ChatAbortSessionSnapshot } from "./chat-aborted-partial.js";
import { resolveAuthenticatedPersonalGatewayProfileId } from "./gateway-personal-caller.js";
import { respondError } from "./response.js";
import { emitSessionsChanged } from "./session-change-event.js";
import type { GatewayClient, GatewayRequestContext, GatewayRequestHandler } from "./types.js";

export function listBackgroundChatRuns(
  context: Pick<GatewayRequestContext, "resolveGatewayContext">,
  target: SessionTarget,
  client: GatewayClient | null,
  session: ChatAbortSessionSnapshot,
) {
  let requester: ChatAbortRequester | undefined;
  const matchesGateway = captureGatewayScopeMatcher(context.resolveGatewayContext);
  const moved = new Set<string>();
  const backgroundRuns: ChatBackgroundListResult["runs"] = listRpcSourceEntriesForTarget(
    target,
  ).flatMap(([runId, source]) => {
    const operation = source.input.claim?.operation;
    const run = getBackgroundSessionOperation(operation);
    if (
      !operation ||
      !run ||
      !source.adapter.background ||
      !matchesGateway(source.input) ||
      !selectBySessionId(getRpcSourceIdentity(source), target.incarnation) ||
      !isRpcSourceActive(source)
    ) {
      return [];
    }
    for (const id of backgroundRequestRunIds(operation)) {
      moved.add(id);
    }
    requester ??= bindChatAbortManagedSession(resolveChatAbortRequester(client), session);
    const authority = getChatRunAbortAuthority(source);
    const starter = authority.initiatingPersonalOperator?.profileId;
    const canStop =
      canRequesterAbortChatRun(authority, requester) ||
      (starter !== undefined && starter === resolveAuthenticatedPersonalGatewayProfileId(client));
    return [{ runId, label: run.label, ...(!canStop && { canStop: false }) }];
  });
  if (!backgroundRuns.length) {
    return undefined;
  }
  const hasForegroundSubagent = listSubagentRunsForRequester(target.sessionKey, {
    requesterAgentId: target.agentId,
  }).some(
    (child) => child.execution.endedAt === undefined && !moved.has(child.requesterTurnRunId ?? ""),
  );
  return { backgroundRuns, ...(hasForegroundSubagent && { hasForegroundSubagent }) };
}

export const handleChatBackground: GatewayRequestHandler = async (options) => {
  const { params, context, client, respond } = options;
  if (!Value.Check(ChatBackgroundParamsSchema, params)) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, "Invalid background request.");
    return;
  }
  const { requester, assertRequesterCurrent } = captureChatAbortAuthority(options);
  const query = (cfg: ReturnType<typeof context.getRuntimeConfig>) => {
    const agent = resolveRequestedSessionAgentId(cfg, params.sessionKey, params.agentId);
    if (!agent.ok) {
      throw new SessionMutationAuthorizationChangedError(agent.error);
    }
    return { key: params.sessionKey, agentId: agent.agentId };
  };
  const move = (saved?: ReplyOperation): Promise<() => void | Promise<void>> =>
    withReadySessionRows<() => void | Promise<void>>(
      requireSessionRowProjection(context),
      (cfg) => [query(cfg)],
      (read) => {
        const selected = query(read.state.cfg);
        const presentation = prepareProjectedSessionPresentation(read, client);
        const denied = presentation.authorizeDescription(selected);
        if (denied) {
          return () => respond(false, undefined, denied);
        }
        const row = presentation.target(selected);
        if (
          !row ||
          !presentation.sharing.canReadTarget(row) ||
          !selectBySessionId(row.entry, params.sessionId)
        ) {
          return () =>
            respondError(
              respond,
              ErrorCodes.INVALID_REQUEST,
              "This chat is unavailable. Reopen it and try again.",
            );
        }
        const target = captureSessionTarget({
          storeScope: row.storePath,
          physicalPaths: read.physicalPaths,
          sessionKey: row.canonicalKey,
          agentId: row.agentId,
          incarnation: row.entry.sessionId,
        });
        options.sessionMutationAuthorization?.assertCurrent();
        assertRequesterCurrent();
        const source = getRpcSourceForGateway(params.runId, context.resolveGatewayContext, target);
        const session = { ok: true as const, value: { ...row, cfg: read.state.cfg } };
        const runRequester = bindChatAbortManagedSession(requester, session);
        if (source && !canRequesterAbortChatRun(getChatRunAbortAuthority(source), runRequester)) {
          return () => respondError(respond, ErrorCodes.INVALID_REQUEST, "unauthorized");
        }
        const operation = selectBySessionId(source?.input.claim?.operation, target.incarnation);
        if (
          operation &&
          source &&
          (!saved || saved === operation) &&
          canMoveChatRunToBackground(source)
        ) {
          const input = source.adapter.backgroundInput?.(operation);
          if (!saved) {
            const saving = prepareBackgroundShellMove(operation, input?.messageId);
            if (saving) {
              return async () => {
                const finish = await saving(() => move(operation));
                await finish();
              };
            }
          }
          if (
            input &&
            moveSessionOperationToBackground(
              operation,
              params.runId,
              input.label,
              input.messageId,
              input.text,
            )
          ) {
            source.adapter.background = {
              runId: params.runId,
              label: input.label,
              replyToId: input.messageId,
              sessionId: row.entry.sessionId,
              lifecycleRevision: row.entry.lifecycleRevision,
            };
            context.chatRunState.clearRun(params.runId);
            emitSessionsChanged(
              context,
              { sessionKey: target.sessionKey, agentId: target.agentId, reason: "chat.background" },
              {
                accessChanged: false,
                rowScope: "runtime",
                preparedPublication: true,
                sessionRows: read,
              },
            );
          }
        }
        const moved = Boolean(operation && source?.adapter.background && isRpcSourceActive(source));
        return () => respond(true, { moved });
      },
    );
  const finish = await move();
  try {
    await finish();
  } catch (error) {
    if (error instanceof SessionMutationAuthorizationChangedError) {
      throw error;
    }
    respondError(
      respond,
      ErrorCodes.UNAVAILABLE,
      "Couldn’t move the request to the background. Queue your message or wait for the reply.",
    );
  }
};
