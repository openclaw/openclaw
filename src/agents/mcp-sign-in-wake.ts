import { randomUUID } from "node:crypto";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "../auto-reply/reply/session-event-handoff.js";
import { captureOperatorToolGatewayContinuationContext } from "../gateway/server-plugin-in-process-dispatch.js";
import { formatErrorMessage } from "../infra/errors.js";
import { logWarn } from "../logger.js";
import { runOutsidePluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { isExactToolGrant } from "../shared/tool-grant.js";
import { sanitizeServerName, TOOL_NAME_SEPARATOR } from "./agent-bundle-mcp-names.js";
import { formatOperatorMcpOAuthLinkResult } from "./agent-bundle-mcp-requester-connect.js";
import { startOperatorMcpOAuthLink, type McpOAuthLinkStart } from "./mcp-oauth-link.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

const waitingChats = resolveGlobalSingleton(
  Symbol.for("openclaw.mcpSignInWaitingChats"),
  () => new Map<string, { state: string; wake: () => Promise<void>; release: () => void }>(),
);

/** Callers omit `wake` for a turn whose own tool list was narrowed: waking adds the server's tools. */
export async function startChatMcpSignIn(
  params: Parameters<typeof startOperatorMcpOAuthLink>[0],
  wake?: { turnToolNames?: readonly string[] },
) {
  const started = await startOperatorMcpOAuthLink(params);
  const continues = wake !== undefined && (await armWake(started, wake.turnToolNames));
  return formatOperatorMcpOAuthLinkResult(started, continues);
}

async function armWake(
  { serverName, ...start }: McpOAuthLinkStart,
  turnToolNames?: readonly string[],
) {
  const caller = getGatewayToolCallerIdentity();
  const state =
    start.status === "redirect" && URL.parse(start.authorizationUrl)?.searchParams.get("state");
  if (!caller || !state || isCronRunSessionKey(caller.sessionKey)) {
    return false;
  }
  const { agentId, sessionKey } = caller;
  const requester = await captureOperatorToolGatewayContinuationContext(
    { agentId, sessionKey },
    { retainRequester: true },
  );
  if (!requester) {
    return false;
  }
  try {
    const expectedTarget = await captureSessionEventTargetForHost(agentId, sessionKey, {
      operatorAuthority: requester.operatorAuthority,
    });
    const turnTools = turnToolNames ?? expectedTarget.toolsAllow;
    if (isExactToolGrant(turnTools)) {
      throw new Error("the turn has an exact tool grant");
    }
    const serverTools = `${sanitizeServerName(serverName, new Set())}${TOOL_NAME_SEPARATOR}*`;
    expectedTarget.toolsAllow = turnTools && [...turnTools, serverTools];
    const wake = async () => {
      const text = `MCP server "${serverName}" is connected and its tools are available now. Continue the user's request.`;
      const contextKey = `mcp-sign-in:${randomUUID()}`;
      const { assertCurrent } = requester;
      const options = { agentId, sessionKey, contextKey, expectedTarget, assertCurrent };
      const event = await requester.runWithRequester(async () =>
        runOutsidePluginRuntimeRegistryScope(() =>
          enqueueSessionEventForHost(text, { ...options, source: "tool_handoff" }),
        ),
      );
      const outcome = await event.settled;
      if (outcome.status === "failed") {
        throw new Error(outcome.error);
      }
    };
    const key = JSON.stringify([agentId, sessionKey, serverName]);
    waitingChats.get(key)?.release();
    waitingChats.set(key, { state, wake, release: requester.release });
    return true;
  } catch (error) {
    requester.release();
    logWarn(`mcp: chat will not continue after sign-in (${formatErrorMessage(error)}).`);
    return false;
  }
}

export function wakeChatsAfterMcpSignIn(state: string): void {
  for (const [key, chat] of waitingChats) {
    if (chat.state === state) {
      waitingChats.delete(key);
      void chat
        .wake()
        .catch((error: unknown) =>
          logWarn(`mcp: chat did not continue after sign-in (${formatErrorMessage(error)}).`),
        )
        .finally(chat.release);
    }
  }
}
