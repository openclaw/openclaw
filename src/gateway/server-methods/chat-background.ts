import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  ErrorCodes,
  validateChatBackgroundParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { ChatBackgroundParams } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { SESSION_PROCESS_REQUEST_MAX_CHARS } from "../../../packages/gateway-protocol/src/schema/session-processes.js";
import { selectBySessionId } from "../../config/sessions/session-entry-view.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import {
  getSessionControllerEntryForOperation,
  isCurrentSessionControllerOperation,
} from "../../sessions/session-controller.identity.js";
import {
  getRpcSourceForGateway,
  getRpcSourceIdentity,
  isRpcSourceActive,
} from "../../sessions/session-controller.rpc-sources.js";
import type { RpcSourceRef } from "../../sessions/session-controller.rpc-sources.types.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { authorizeOperatorScopesForMethod } from "../method-scopes.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { withReadySessionRows } from "../session-row-prepared-read.js";
import { prepareProjectedSessionPresentation } from "../session-row-presentation.js";
import { requireSessionRowProjection } from "../session-row-projection-access.js";
import { resolveSessionMutationAuthorizationAsync } from "../session-sharing-authorization-async.js";
import {
  bindChatAbortManagedSession,
  canRequesterAbortChatRun,
  captureChatAbortAuthority,
  getChatRunAbortAuthority,
  resolveChatAbortRequester,
} from "./chat-abort-authorization.js";
import { resolveAuthenticatedPersonalGatewayProfileId } from "./gateway-personal-caller.js";
import { respondError } from "./response.js";
import type { GatewayClient, GatewayRequestHandler } from "./types.js";
import { assertValidParams } from "./validation.js";

function commandBackgroundFor(source: RpcSourceRef | undefined) {
  const operation = source?.input.claim?.operation;
  if (
    source?.adapter.kind !== "chat-send" ||
    !source.adapter.backgroundInput ||
    source.adapter.terminalOutcomeObserved ||
    !isRpcSourceActive(source) ||
    !operation ||
    !isCurrentSessionControllerOperation(operation)
  ) {
    return undefined;
  }
  const attachment = getSessionControllerEntryForOperation(operation).attachment;
  return attachment?.operation === operation && "handle" in attachment
    ? attachment.handle.commandBackground
    : undefined;
}

function clientRequester(source: RpcSourceRef, client: GatewayClient | null) {
  const requester = resolveChatAbortRequester(client);
  const profileId = resolveAuthenticatedPersonalGatewayProfileId(client);
  const { agentId, sessionKey, sessionId } = getRpcSourceIdentity(source);
  return profileId && agentId && sessionId
    ? {
        ...requester,
        personalAuthority: {
          profileId,
          target: { agentId, sessionKey, sessionId },
          assertCurrent: () => {},
        },
      }
    : requester;
}

const STOP_METHOD = "sessions.processes.stop";
const MOVE_FORBIDDEN =
  "You don’t have permission to move this request. Wait for the reply or queue your message.";

function canStopProcesses(client: GatewayClient | null) {
  return authorizeOperatorScopesForMethod(STOP_METHOD, client?.connect.scopes ?? []).allowed;
}

type MoveOptions = Parameters<GatewayRequestHandler>[0];

function prepareProcessStop(options: MoveOptions, target: { key: string; agentId?: string }) {
  const { client, context } = options;
  const scope = authorizeOperatorScopesForMethod(STOP_METHOD, client?.connect.scopes ?? [], target);
  return client && scope.allowed
    ? resolveSessionMutationAuthorizationAsync({
        client,
        method: STOP_METHOD,
        requestParams: target,
        context,
        sessionScope: scope.sessionScope,
      })
    : undefined;
}

export function canClientMoveChatRun(source: RpcSourceRef, client: GatewayClient | null) {
  if (commandBackgroundFor(source)?.available() !== true || !canStopProcesses(client)) {
    return false;
  }
  try {
    return canRequesterAbortChatRun(
      getChatRunAbortAuthority(source),
      clientRequester(source, client),
    );
  } catch {
    return false;
  }
}

export const handleChatBackground: GatewayRequestHandler = async (options) => {
  const { params, respond } = options;
  if (!assertValidParams(params, validateChatBackgroundParams, "chat.background", respond)) {
    return;
  }
  const stop = await prepareProcessStop(options, {
    key: params.sessionKey,
    agentId: params.agentId,
  });
  try {
    if (!stop || stop.error) {
      respondError(respond, ErrorCodes.FORBIDDEN, MOVE_FORBIDDEN);
      return;
    }
    await moveChatRun(options, params, stop.authorization?.assertCurrent);
  } finally {
    stop?.authorization?.release?.();
  }
};

async function moveChatRun(
  options: MoveOptions,
  params: ChatBackgroundParams,
  assertStopCurrent: (() => void) | undefined,
) {
  const { context, client, respond } = options;
  const { requester, assertRequesterCurrent } = captureChatAbortAuthority(options);
  const assertCurrent = composeSessionSourceAssertion([
    options.sessionMutationAuthorization?.assertCurrent,
    assertRequesterCurrent,
    assertStopCurrent,
  ]);
  const query = (cfg: ReturnType<typeof context.getRuntimeConfig>) => {
    const agent = resolveRequestedSessionAgentId(cfg, params.sessionKey, params.agentId);
    if (!agent.ok) {
      throw new SessionMutationAuthorizationChangedError(agent.error);
    }
    return { key: params.sessionKey, agentId: agent.agentId };
  };
  const result = await withReadySessionRows(
    requireSessionRowProjection(context),
    (cfg) => [query(cfg)],
    (read) => {
      const selectedQuery = query(read.state.cfg);
      const presentation = prepareProjectedSessionPresentation(read, client);
      const denied = presentation.authorizeDescription(selectedQuery);
      if (denied) {
        return { kind: "denied", error: denied } as const;
      }
      const row = presentation.target(selectedQuery);
      if (
        !row ||
        !presentation.sharing.canReadTarget(row) ||
        !selectBySessionId(row.entry, params.sessionId)
      ) {
        return { kind: "unavailable" } as const;
      }
      assertCurrent();
      const source = getRpcSourceForGateway(
        params.runId,
        context.resolveGatewayContext,
        captureSessionTarget({
          storeScope: row.storePath,
          physicalPaths: read.physicalPaths,
          sessionKey: row.canonicalKey,
          agentId: row.agentId,
          incarnation: row.entry.sessionId,
        }),
      );
      if (!source) {
        return { kind: "idle" } as const;
      }
      const session = { ok: true as const, value: { ...row, cfg: read.state.cfg } };
      const runRequester = bindChatAbortManagedSession(requester, session);
      if (!canRequesterAbortChatRun(getChatRunAbortAuthority(source), runRequester)) {
        return { kind: "forbidden" } as const;
      }
      const operation = selectBySessionId(source.input.claim?.operation, row.entry.sessionId);
      const background = operation && commandBackgroundFor(source);
      const input = operation && source.adapter.backgroundInput?.();
      return background && input
        ? ({ kind: "movable", background, input } as const)
        : ({ kind: "idle" } as const);
    },
  );
  if (result.kind === "denied") {
    respond(false, undefined, result.error);
    return;
  }
  if (result.kind === "unavailable") {
    respondError(
      respond,
      ErrorCodes.INVALID_REQUEST,
      "This chat changed. Reopen it and try again.",
    );
    return;
  }
  if (result.kind === "forbidden") {
    respondError(respond, ErrorCodes.FORBIDDEN, MOVE_FORBIDDEN);
    return;
  }
  if (result.kind === "idle") {
    respond(true, { moved: false });
    return;
  }
  try {
    assertCurrent();
    const moved = await result.background.move({
      label: truncateUtf16Safe(result.input.label, SESSION_PROCESS_REQUEST_MAX_CHARS),
      replyToId: result.input.messageId,
    });
    respond(true, { moved });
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
}
