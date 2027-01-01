import { copyReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import {
  buildHandledBeforeAgentReplyPayloads,
  runBeforeAgentReplyForTurn,
} from "../../plugins/before-agent-reply.js";
import {
  buildAgentHookContextChannelFields,
  buildAgentHookContextIdentityFields,
} from "../../plugins/hook-agent-context.js";
import { prepareAgentRunTerminalReply } from "../agent-run-terminal-reply.js";
import { resolveCliBackendConfig } from "../cli-backends.js";
import type { EmbeddedAgentRunResult } from "../embedded-agent-runner/types.js";
import { cliBackendLog, formatCliBackendOutputDigest } from "./log.js";
import { startCliHookExecution } from "./turn-admission.js";
import type { RunCliAgentParams } from "./types.js";

export async function runCliBeforeAgentReply(
  params: RunCliAgentParams,
  assertCurrent?: () => void,
): Promise<EmbeddedAgentRunResult | undefined> {
  const hookStartedAt = Date.now();
  const hookResult =
    params.isolatedCompletion || params.controlOperation
      ? undefined
      : await runBeforeAgentReplyForTurn({
          runId: params.runId,
          trigger: params.trigger,
          assertCurrent,
          event: { cleanedBody: params.prompt },
          context: {
            runId: params.runId,
            jobId: params.jobId,
            agentId: params.agentId,
            sessionKey: params.sessionKey,
            sessionId: params.sessionId,
            workspaceDir: params.workspaceDir,
            trigger: params.trigger,
            ...(params.privateSession || params.sessionEntry?.privateSession
              ? { privateSession: true }
              : {}),
            inputProvenance: params.inputProvenance,
            ...buildAgentHookContextChannelFields(params),
            ...buildAgentHookContextIdentityFields(params),
          },
          onDispatch: async () => {
            await startCliHookExecution(params, assertCurrent);
            params.onExecutionPhase?.({
              phase: "before_agent_reply",
              provider: params.provider,
              model: params.model ?? "",
            });
          },
          onDeclined: () =>
            params.onExecutionPhase?.({
              phase: "runtime_plugins",
              provider: params.provider,
              model: params.model ?? "",
            }),
          diagnosticOwner: params.diagnosticOwner,
        });
  if (hookResult?.handled) {
    const finalText = hookResult.reply?.text ?? "";
    const prepared = prepareAgentRunTerminalReply({ rawText: finalText });
    const syntheticBackend = resolveCliBackendConfig(params.provider, params.config, {
      agentId: params.agentId,
    });
    const sessionBindingDisabled = syntheticBackend?.config.sessionMode === "none";
    cliBackendLog.info(
      `cli synthetic turn: provider=${params.provider} model=<synthetic> requestedModel=${params.model ?? ""} durationMs=${Date.now() - hookStartedAt} ${formatCliBackendOutputDigest(finalText)}`,
    );
    return {
      payloads: hookResult.reply
        ? buildHandledBeforeAgentReplyPayloads(
            copyReplyPayloadMetadata(hookResult.reply, {
              ...hookResult.reply,
              text: prepared.text,
            }),
          )
        : [],
      meta: {
        durationMs: Date.now() - hookStartedAt,
        agentMeta: {
          sessionId: "",
          provider: params.modelProvider ?? params.provider,
          model: params.model ?? "",
          ...(sessionBindingDisabled ? { clearCliSessionBinding: true } : {}),
        },
        finalAssistantVisibleText: prepared.text,
        finalAssistantRawText: finalText,
        terminalReply: hookResult.reply ? prepared.terminalReply : { disposition: "silent" },
        providerStarted: false,
      },
    };
  }
  return undefined;
}
