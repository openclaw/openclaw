import { Value } from "typebox/value";
import {
  ChatBackgroundParamsSchema,
  type ChatBackgroundListResult,
} from "../../../packages/gateway-protocol/src/schema/chat-background.js";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/schema/error-codes.js";
import { selectBySessionId } from "../../config/sessions/session-entry-view.js";
import {
  getBackgroundSessionOperation,
  moveSessionOperationToBackground,
  prepareSessionBackgroundMove,
} from "../../sessions/session-controller.background.js";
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
): ChatBackgroundListResult["runs"] {
  let requester: ChatAbortRequester | undefined;
  const matchesGateway = captureGatewayScopeMatcher(context.resolveGatewayContext);
  return listRpcSourceEntriesForTarget(target).flatMap(([runId, source]) => {
    const run = getBackgroundSessionOperation(source.input.claim?.operation);
    if (
      !run ||
      !source.adapter.background ||
      !matchesGateway(source.input) ||
      !selectBySessionId(getRpcSourceIdentity(source), target.incarnation) ||
      !isRpcSourceActive(source)
    ) {
      return [];
    }
    requester ??= bindChatAbortManagedSession(resolveChatAbortRequester(client), session);
    const authority = getChatRunAbortAuthority(source);
    const starter = authority.initiatingPersonalOperator?.profileId;
    const canStop =
      canRequesterAbortChatRun(authority, requester) ||
      (starter !== undefined && starter === resolveAuthenticatedPersonalGatewayProfileId(client));
    return [{ runId, label: run.label, ...(!canStop && { canStop: false }) }];
  });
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
  let prepared: (() => Promise<void>) | undefined;
  const move = () =>
    withReadySessionRows(
      requireSessionRowProjection(context),
      (cfg) => [query(cfg)],
      (read) => {
        const selected = query(read.state.cfg);
        const presentation = prepareProjectedSessionPresentation(read, client);
        const denied = presentation.authorizeDescription(selected);
        if (denied) {
          respond(false, undefined, denied);
          return;
        }
        const row = presentation.target(selected);
        if (
          !row ||
          !presentation.sharing.canReadTarget(row) ||
          !selectBySessionId(row.entry, params.sessionId)
        ) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            "This chat is unavailable. Reopen it and try again.",
          );
          return;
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
          respondError(respond, ErrorCodes.INVALID_REQUEST, "unauthorized");
          return;
        }
        const operation = selectBySessionId(source?.input.claim?.operation, target.incarnation);
        const eligible = operation && source && canMoveChatRunToBackground(source);
        const prepare = eligible ? prepareSessionBackgroundMove(operation) : undefined;
        if (prepare && !prepared) {
          return prepare;
        }
        if (
          eligible &&
          (!prepare || prepare === prepared) &&
          moveSessionOperationToBackground(
            operation,
            params.runId,
            source.adapter.backgroundInput?.label() ?? "",
            source.adapter.backgroundInput?.messageId,
          )
        ) {
          source.adapter.background = {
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
        const runs = listBackgroundChatRuns(context, target, client, session);
        const moved = Boolean(operation && source?.adapter.background && isRpcSourceActive(source));
        respond(true, { moved, runs });
      },
    );
  prepared = await move();
  if (prepared) {
    await prepared();
    await move();
  }
};
