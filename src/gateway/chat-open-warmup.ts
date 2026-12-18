import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  type AdmittedRunOperatorAuthority,
  prepareAgentRunAdmission,
} from "../agents/admitted-run-context.js";
import {
  resolveAgentDir,
  resolveAgentRunCwd,
  resolveAgentWorkspaceDir,
} from "../agents/agent-scope-config.js";
import { loadEmbeddedAgentMcpConfig } from "../agents/embedded-agent-mcp.js";
import type { RunEmbeddedAgentInternalParams } from "../agents/embedded-agent-runner/run/internal-params.js";
import { createOperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import { resolveOwnerPromptNumbers } from "../agents/owner-display.js";
import { resolvePreparedSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import { resolveAgentTimeoutMs } from "../agents/timeout.js";
import { resolveCommandAuthorizationAsync } from "../auto-reply/command-auth.js";
import { finalizeInboundContext } from "../auto-reply/reply/inbound-context.js";
import { WEBCHAT_PROMPT_REACTIONS_CAPABILITY } from "../config/sessions/client-capabilities.js";
import { hasInternalHookListeners } from "../hooks/internal-hooks.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { loadEnabledBundleLspConfig } from "../plugins/bundle-lsp.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-context-binding.js";
import { getBackgroundOwnerLane } from "../process/background-work.js";
import { runWithGatewayDetachedWorkContinuation } from "../process/gateway-work-admission.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import { authorizeOperatorScopesForMethod } from "./method-scopes.js";
import { resolveChatSendCallerContext } from "./server-methods/gateway-client-identity.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/types.js";
import { buildDashboardSessionKey } from "./session-create-key.js";

const log = createSubsystemLogger("gateway/local-model-preload");
const TIMEOUT_MS = 60_000;
/** Plugin hooks an embedded run calls before its first model request ends. */
const RUN_HOOKS = [
  "before_model_resolve",
  "before_agent_reply",
  "before_model_request",
  "model_call_started",
  "model_call_ended",
  "before_message_write",
] as const;

/** The running warm-ups' stops, each with the provider whose server it warms. */
const running = resolveGlobalSingleton(
  Symbol.for("openclaw.promptWarmupsRunning"),
  () => new Map<AbortController, string>(),
);

/** Stops `provider`'s warm-ups: its server drops them while an accepted message is prepared. */
export function stopPromptWarmups(provider: string | undefined): void {
  for (const [stop, warmed] of running) {
    if (warmed === provider) {
      stop.abort();
    }
  }
}

type PageChoices = Pick<
  RunEmbeddedAgentInternalParams,
  "thinkLevel" | "permissionMode" | "toolOverrides"
> & { incognito?: boolean };

/**
 * Sends the tools and system prompt a New chat page's first message is likely to carry to the
 * local model the page's preload just loaded, so that message finds them in the prompt cache.
 * A guess: the server reuses only the part that matches. Stores and shows nothing.
 */
export async function warmShownNewChat(params: Parameters<typeof warm>[0]): Promise<void> {
  await warm(params).catch((error: unknown) =>
    log.debug(`Prompt warm-up not sent: ${formatErrorMessage(error)}`),
  );
}

async function warm(params: {
  context: GatewayRequestContext;
  agentId: string;
  provider: string;
  model: string;
  client: GatewayClient;
  operator: AdmittedRunOperatorAuthority | undefined;
  page: PageChoices;
}): Promise<void> {
  const { agentId, client, operator, page } = params;
  const cfg = params.context.getRuntimeConfig();
  const hooks = getGlobalHookRunner();
  const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
  const scopes = operator?.scopes ?? client.connect?.scopes ?? [];
  if (!authorizeOperatorScopesForMethod("chat.send", scopes).allowed) {
    return;
  }
  const sessionKey = buildDashboardSessionKey(agentId, { incognito: page.incognito });
  const hook =
    RUN_HOOKS.find((name) => hooks?.hasHooks(name, { trigger: "user" })) ??
    (hasInternalHookListeners("agent", "bootstrap") ? "agent:bootstrap" : undefined);
  const bundles = { workspaceDir, cfg, toolOverrides: page.toolOverrides };
  const role = operator?.rolePolicy?.sandboxRequired ? ({ sandbox: "required" } as const) : null;
  const sandbox = { cfg, agentId, sessionKey, preparedSessionEntry: role };
  const refusal =
    (hook && `a ${hook} hook is registered`) ||
    (!fs.existsSync(workspaceDir) && "no workspace") ||
    (resolvePreparedSandboxRuntimeStatus(sandbox).sandboxed && "the chat would be sandboxed") ||
    (Object.keys(loadEmbeddedAgentMcpConfig(bundles).mcpServers).length > 0 &&
      "an MCP server is configured") ||
    (Object.keys(loadEnabledBundleLspConfig(bundles).config.lspServers).length > 0 &&
      "an LSP server is configured");
  if (refusal) {
    log.debug(`Prompt warm-up not sent: ${refusal}`);
    return;
  }
  const releaseOperator = operator?.retain?.();
  const runId = `prompt-warmup:${randomUUID()}`;
  const sessionId = randomUUID();
  const stop = new AbortController();
  running.set(stop, params.provider);
  const closing = params.context.requestEntryLifetime?.signal;
  const signals = [stop.signal, AbortSignal.timeout(TIMEOUT_MS), closing, operator?.signal];
  const abortSignal = AbortSignal.any(signals.filter((signal) => signal !== undefined));
  let sent = false;
  let admission: ReturnType<typeof prepareAgentRunAdmission> | undefined;
  try {
    await runWithGatewayDetachedWorkContinuation(
      async () => {
        const callerContext = resolveChatSendCallerContext(client);
        const commandContext = {
          ctx: finalizeInboundContext({
            Body: "",
            SessionKey: sessionKey,
            AgentId: agentId,
            CommandAuthorized: true,
            ...callerContext,
            TurnGrant: operator?.grant,
          }),
          cfg,
          agentId,
          sessionKey,
          isGroup: false,
          commandAuthorized: true,
        };
        const auth = await resolveCommandAuthorizationAsync(commandContext);
        admission = prepareAgentRunAdmission({
          cfg,
          operationalRunInstance: createOperationalRunInstanceRef(runId),
          operatorAuthority: operator,
          executionGrant: { permissionMode: page.permissionMode },
          facts: {
            runId,
            agentId,
            ingress: { kind: "system", boundary: "core:prompt-warmup", state: "present" },
          },
          onAdmitted: (admitted) => bindGatewayContextResolver(admitted, () => params.context),
        });
        const { runEmbeddedAgent } = await import("../agents/embedded-agent.js");
        const run: RunEmbeddedAgentInternalParams = {
          runId,
          sessionId,
          sessionKey,
          sessionPersistence: "detached",
          preparedRunAdmission: admission,
          abortSignal,
          prompt: ".",
          prefixWarmup: {
            onSent: () => {
              sent = true;
              stop.abort();
            },
            sessionEntry: {
              sessionId,
              updatedAt: Date.now(),
              chatType: "direct",
              delivery: { kind: "internal" },
              clientCapabilities: [
                ...new Set([
                  ...(callerContext.GatewayClientCaps ?? []),
                  WEBCHAT_PROMPT_REACTIONS_CAPABILITY,
                ]),
              ],
            },
          },
          lane: getBackgroundOwnerLane("prompt-warmup"),
          agentHarnessId: "openclaw",
          agentHarnessRuntimeOverride: "openclaw",
          modelFallbacksOverride: [],
          deferTerminalLifecycle: true,
          config: cfg,
          agentId,
          agentDir: resolveAgentDir(cfg, agentId),
          workspaceDir,
          cwd: resolveAgentRunCwd(cfg, agentId),
          provider: params.provider,
          model: params.model,
          timeoutMs: resolveAgentTimeoutMs({ cfg }),
          trigger: "user",
          messageProvider: INTERNAL_MESSAGE_CHANNEL,
          chatType: "direct",
          clientCaps: callerContext.GatewayClientCaps,
          senderIsOwner: auth.senderIsOwner,
          ownerNumbers: resolveOwnerPromptNumbers({
            ownerNumbers: auth.ownerList,
            senderId: auth.senderId,
            senderIsOwner: auth.senderIsOwner,
          }),
          operatorProfileId: operator?.profileId,
          sessionPromptDelivery: { kind: "internal" },
          toolResultFormat: "markdown",
          thinkLevel: page.thinkLevel,
          toolOverrides: page.toolOverrides,
        };
        await runEmbeddedAgent(run);
      },
      "sessions:new-chat-warmup",
      closing,
    );
  } catch (error) {
    if (!sent) {
      log.debug(`Prompt warm-up not sent: ${formatErrorMessage(error)}`);
    }
  } finally {
    running.delete(stop);
    if (sent) {
      log.debug(`Prompt warm-up sent: ${params.provider}/${params.model}`);
    }
    admission?.close();
    releaseOperator?.();
  }
}
