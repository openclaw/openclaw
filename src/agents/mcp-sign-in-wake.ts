import { randomUUID } from "node:crypto";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "../auto-reply/reply/session-event-handoff.js";
import { matchesSessionGeneration } from "../config/sessions/session-delivery-generation.types.js";
import { captureOperatorToolGatewayContinuationContext } from "../gateway/server-plugin-in-process-dispatch.js";
import { formatErrorMessage } from "../infra/errors.js";
import { logWarn } from "../logger.js";
import { runOutsidePluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { isExactToolGrant } from "../shared/tool-grant.js";
import { isInternalRouteContext } from "../utils/delivery-context.shared.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import { TOOL_NAME_SEPARATOR } from "./agent-bundle-mcp-names.js";
import { formatOperatorMcpOAuthLinkResult } from "./agent-bundle-mcp-requester-connect.js";
import { loadSessionMcpConfig } from "./agent-bundle-mcp-runtime-config.js";
import { startOperatorMcpOAuthLink } from "./mcp-oauth-link.js";
import { MCP_OAUTH_PENDING_STATE_TTL_MS } from "./mcp-oauth-store.types.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

type SignIn = Parameters<typeof startOperatorMcpOAuthLink>[0];
type Turn = { workspaceDir: string; toolNames?: readonly string[] };

const waitingChats = resolveGlobalSingleton(
  Symbol.for("openclaw.mcpSignInWaitingChats"),
  () =>
    new Map<
      string,
      { chat: string; expiry: NodeJS.Timeout; wake: () => Promise<void>; release: () => void }
    >(),
);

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
      toolOverrides: expectedTarget.settings?.toolOverrides,
      manifestRegistry: metadata?.pluginIds === undefined ? metadata?.manifestRegistry : undefined,
      logDiagnostics: false,
    }).safeServerNamesByServer.get(serverName);
    const { turnSourceChannel: channel, turnSourceTo: to } = caller;
    const { turnSourceAccountId: account, turnSourceThreadId: thread } = caller;
    const chat = JSON.stringify({ ...target, channel, to, account, thread });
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
    const askedInternally = isInternalRouteContext({ channel }) && (!to || to === sessionKey);
    const deliveryContext = askedInternally
      ? { channel: INTERNAL_MESSAGE_CHANNEL }
      : channel && to
        ? { channel, to, accountId: account, threadId: thread }
        : undefined;
    const wake = async () => {
      const { sessionId, lifecycleRevision } = await captureSessionEventTargetForHost(
        agentId,
        sessionKey,
      );
      const current = sessionId ? { sessionId, lifecycleRevision } : undefined;
      if (!matchesSessionGeneration({ ...expectedTarget, exact: "lifecycle" }, current)) {
        return;
      }
      const text = `MCP server "${serverName}" is connected and its tools are available now. Continue the user's request.`;
      const contextKey = `mcp-sign-in:${randomUUID()}`;
      const { assertCurrent } = requester;
      const options = { ...target, contextKey, expectedTarget, deliveryContext, assertCurrent };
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

/** Returns whether a chat was waiting for this sign-in and now continues. */
export function wakeChatAfterMcpSignIn(state: string): boolean {
  const waiting = waitingChats.get(state);
  waitingChats.delete(state);
  clearTimeout(waiting?.expiry);
  void waiting
    ?.wake()
    .catch((error: unknown) =>
      logWarn(`mcp: chat did not continue after sign-in (${formatErrorMessage(error)}).`),
    )
    .finally(waiting.release);
  return waiting !== undefined;
}
