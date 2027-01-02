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
import { TOOL_NAME_SEPARATOR } from "./agent-bundle-mcp-names.js";
import { formatOperatorMcpOAuthLinkResult } from "./agent-bundle-mcp-requester-connect.js";
import { loadSessionMcpConfig } from "./agent-bundle-mcp-runtime-config.js";
import { startOperatorMcpOAuthLink } from "./mcp-oauth-link.js";
import { MCP_OAUTH_PENDING_STATE_TTL_MS } from "./mcp-oauth-store.types.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

type SignIn = Parameters<typeof startOperatorMcpOAuthLink>[0];
type Turn = { workspaceDir: string; toolNames?: readonly string[] };

/** Keyed by OAuth state. Chats asking for the same server share one link; the first one continues. */
const waitingChats = resolveGlobalSingleton(
  Symbol.for("openclaw.mcpSignInWaitingChats"),
  () =>
    new Map<
      string,
      { chat: string; expiry: NodeJS.Timeout; wake: () => Promise<void>; release: () => void }
    >(),
);

/** Callers omit `turn` when its own tool list was narrowed: continuing adds the server's tools. */
export async function startChatMcpSignIn(params: SignIn, turn?: Turn) {
  const started = await startOperatorMcpOAuthLink(params);
  const state =
    started.status === "redirect" && URL.parse(started.authorizationUrl)?.searchParams.get("state");
  const continues = Boolean(turn && state && (await armWake(state, params, turn)));
  return formatOperatorMcpOAuthLinkResult(started, continues);
}

async function armWake(state: string, { cfg, metadata, serverName }: SignIn, turn: Turn) {
  const caller = getGatewayToolCallerIdentity();
  if (!caller || isCronRunSessionKey(caller.sessionKey)) {
    return false;
  }
  const { agentId, sessionKey } = caller;
  const target = { agentId, sessionKey };
  const requester = await captureOperatorToolGatewayContinuationContext(target, {
    retainRequester: true,
  });
  try {
    const expectedTarget = await captureSessionEventTargetForHost(agentId, sessionKey, {
      operatorAuthority: requester?.operatorAuthority,
    });
    const turnTools = turn.toolNames ?? expectedTarget.toolsAllow;
    const safeName = loadSessionMcpConfig({
      cfg,
      workspaceDir: turn.workspaceDir,
      manifestRegistry: metadata?.pluginIds === undefined ? metadata?.manifestRegistry : undefined,
      logDiagnostics: false,
    }).safeServerNamesByServer.get(serverName);
    const chat = JSON.stringify(target);
    const waiting = waitingChats.get(state);
    if (
      !requester ||
      !safeName ||
      isExactToolGrant(turnTools) ||
      (waiting?.chat ?? chat) !== chat
    ) {
      requester?.release();
      return false;
    }
    expectedTarget.toolsAllow = turnTools && [...turnTools, `${safeName}${TOOL_NAME_SEPARATOR}*`];
    const wake = async () => {
      const text = `MCP server "${serverName}" is connected and its tools are available now. Continue the user's request.`;
      const contextKey = `mcp-sign-in:${randomUUID()}`;
      const { assertCurrent } = requester;
      const options = { ...target, contextKey, expectedTarget, assertCurrent };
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
    clearTimeout(waiting?.expiry);
    waiting?.release();
    const expiry = setTimeout(() => {
      waitingChats.delete(state);
      requester.release();
    }, MCP_OAUTH_PENDING_STATE_TTL_MS).unref();
    waitingChats.set(state, { chat, expiry, wake, release: requester.release });
    return true;
  } catch (error) {
    requester?.release();
    logWarn(`mcp: chat will not continue after sign-in (${formatErrorMessage(error)}).`);
    return false;
  }
}

export async function wakeChatAfterMcpSignIn(state: string): Promise<void> {
  const waiting = waitingChats.get(state);
  waitingChats.delete(state);
  clearTimeout(waiting?.expiry);
  try {
    await waiting?.wake();
  } catch (error) {
    logWarn(`mcp: chat did not continue after sign-in (${formatErrorMessage(error)}).`);
  } finally {
    waiting?.release();
  }
}
