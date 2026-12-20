import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { cancelBackgroundExecSession } from "../../agents/bash-process-control.js";
import {
  acknowledgeNotifyOnExitFrom,
  getFinishedSession,
  getSession,
  matchesSessionProcessScope,
} from "../../agents/bash-process-registry.js";
import { CHAT_BASH_SCOPE_KEY } from "../../agents/bash-process-scope.js";
import { renderExecExitLabel } from "../../agents/bash-tools.exec-output.js";
import { createExecTool } from "../../agents/bash-tools.js";
import { createBashSandboxConfig } from "../../agents/bash-tools.shared.js";
import { resolveReplyCompletion } from "../../agents/reply-completion.js";
import { resolveSandboxRuntimeStatusAsync } from "../../agents/sandbox/runtime-status.js";
import { isCommandFlagEnabled } from "../../config/commands.flags.js";
import type { SessionEntry } from "../../config/sessions.js";
import { isSameSessionOccurrence } from "../../config/sessions/session-archive-undo.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logVerbose } from "../../globals.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import type { MsgContext } from "../templating.js";
import type { ReplyPayload } from "../types.js";
import { isBangCommandInput } from "./bash-command-input.js";
import { buildDisabledCommandReply } from "./command-gates.js";
import { formatElevatedUnavailableMessage } from "./elevated-unavailable.js";
import { stripMentions } from "./mentions.js";
import type { resolveElevatedPermissions } from "./reply-elevated.js";
import {
  resolveReplyOperationRunState,
  type ReplyOptionsWithOperationRunState,
} from "./reply-operation-run-state.js";

const DEFAULT_FOREGROUND_MS = 2000;

type BashRequest =
  | { action: "help" }
  | { action: "run"; command: string }
  | { action: "poll"; sessionId?: string }
  | { action: "stop"; sessionId?: string };

type BashCommandTarget = {
  agentId: string;
  sessionKey: string;
  sessionId: string;
  runId: string;
};

type ActiveBashJob =
  | { state: "starting"; wait?: BashCommandTarget & { background: () => boolean } }
  | {
      state: "running";
      sessionId: string;
    };

const activeJobs = new Map<string, ActiveBashJob>();

export function backgroundBashChatCommand(target: BashCommandTarget): boolean {
  for (const key of [CHAT_BASH_SCOPE_KEY, `${CHAT_BASH_SCOPE_KEY}:${target.sessionKey}`]) {
    const job = activeJobs.get(key);
    const wait = job?.state === "starting" ? job.wait : undefined;
    if (
      wait &&
      wait.sessionKey === target.sessionKey &&
      wait.agentId === target.agentId &&
      isSameSessionOccurrence(wait, target) &&
      wait.runId === target.runId
    ) {
      return wait.background();
    }
  }
  return false;
}

function formatSessionSnippet(sessionId: string) {
  const trimmed = sessionId.trim();
  if (trimmed.length <= 12) {
    return trimmed;
  }
  return `${truncateUtf16Safe(trimmed, 8)}…`;
}

function formatOutputBlock(text: string) {
  const trimmed = text.trim();
  if (!trimmed) {
    return "(no output)";
  }
  return `\`\`\`txt\n${trimmed}\n\`\`\``;
}

function parseBashRequest(trimmed: string): BashRequest | null {
  const match = trimmed.match(/^\/bash(?:\s*:\s*|\s+|$)([\s\S]*)$/i);
  let restSource;
  if (match) {
    restSource = match[1] ?? "";
  } else if (isBangCommandInput(trimmed)) {
    restSource = trimmed.slice(1);
    if (restSource.trimStart().startsWith(":")) {
      restSource = restSource.trimStart().slice(1);
    }
  } else {
    return null;
  }

  const rest = restSource.trimStart();
  if (!rest) {
    return { action: "help" };
  }
  const tokenMatch = rest.match(/^(\S+)(?:\s+([\s\S]+))?$/);
  const remainder = normalizeOptionalString(tokenMatch?.[2]) ?? "";
  const lowered = tokenMatch?.[1]?.toLowerCase() ?? "";
  if (lowered === "poll" || lowered === "stop") {
    return { action: lowered, sessionId: remainder || undefined };
  }
  if (lowered === "help") {
    return { action: "help" };
  }
  return { action: "run", command: rest };
}

function getScopedSession(scopeKey: string, sessionId: string) {
  const running = getSession(sessionId);
  if (running && running.scopeKey === scopeKey) {
    return { running };
  }
  const finished = getFinishedSession(sessionId);
  if (finished && finished.scopeKey === scopeKey) {
    return { finished };
  }
  return {};
}

export async function handleBashChatCommand(params: {
  ctx: MsgContext;
  cfg: OpenClawConfig;
  opts?: ReplyOptionsWithOperationRunState;
  agentId?: string;
  sessionKey: string;
  sessionEntry?: SessionEntry;
  runtimePolicySessionKey: string;
  workspaceDir: string;
  isGroup: boolean;
  elevated: ReturnType<typeof resolveElevatedPermissions>;
}): Promise<ReplyPayload> {
  if (!isCommandFlagEnabled(params.cfg, "bash")) {
    return buildDisabledCommandReply({
      label: "bash",
      configKey: "bash",
      docsUrl: "https://docs.openclaw.ai/tools/slash-commands#configuration",
    });
  }

  const agentId =
    params.agentId ??
    resolveSessionAgentId({
      sessionKey: params.sessionKey,
      config: params.cfg,
    });

  const runtime = await resolveSandboxRuntimeStatusAsync({
    cfg: params.cfg,
    agentId,
    sessionKey: params.sessionKey,
    classificationSessionKey: params.runtimePolicySessionKey,
  });
  const scopeKey = runtime.sandboxRequired
    ? `${CHAT_BASH_SCOPE_KEY}:${params.sessionKey}`
    : CHAT_BASH_SCOPE_KEY;
  if (!params.elevated.enabled || !params.elevated.allowed) {
    return {
      text: formatElevatedUnavailableMessage({
        runtimeSandboxed: runtime.sandboxed,
        failures: params.elevated.failures,
        sessionKey: params.sessionKey,
      }),
    };
  }

  const raw = params.ctx.commandText ?? "";
  const rawBody = (
    params.isGroup ? stripMentions(raw, params.ctx, params.cfg, agentId) : raw
  ).trim();
  const request = parseBashRequest(rawBody);
  if (!request) {
    return { text: "⚠️ Unrecognized bash request." };
  }

  let liveJob = activeJobs.get(scopeKey);
  if (liveJob?.state === "running") {
    const { running, finished } = getScopedSession(scopeKey, liveJob.sessionId);
    if (!running) {
      activeJobs.delete(scopeKey);
      if (
        request.action !== "poll" ||
        !params.ctx.GatewayUiCommandTarget ||
        !finished ||
        !matchesSessionProcessScope(finished, [params.sessionKey], agentId)
      ) {
        liveJob = undefined;
      }
    }
  }

  if (request.action === "help") {
    return {
      text: [
        "⚙️ Usage:",
        "- ! <command>",
        "- !poll | ! poll",
        "- !stop | ! stop",
        "- /bash ... (alias; same subcommands as !)",
      ].join("\n"),
    };
  }

  if (request.action === "poll" || request.action === "stop") {
    const sessionId = request.sessionId || (liveJob?.state === "running" ? liveJob.sessionId : "");
    if (!sessionId) {
      return { text: "⚙️ No active bash job." };
    }
    const { running, finished } = getScopedSession(scopeKey, sessionId);
    if (!running && liveJob?.state === "running" && liveJob.sessionId === sessionId) {
      activeJobs.delete(scopeKey);
    }
    if (request.action === "poll") {
      if (running) {
        const runtimeSec = Math.max(0, Math.floor((Date.now() - running.startedAt) / 1000));
        const tail = running.tail || "(no output yet)";
        return {
          text: [
            `⚙️ bash still running (session ${formatSessionSnippet(sessionId)}, ${runtimeSec}s).`,
            formatOutputBlock(tail),
            "Hint: !stop (or /bash stop)",
          ].join("\n"),
        };
      }
      if (finished) {
        const exitLabel = renderExecExitLabel(finished);
        const prefix = finished.terminalStatus === "completed" ? "⚙️" : "⚠️";
        return setReplyPayloadMetadata(
          {
            text: [
              `${prefix} bash finished (session ${formatSessionSnippet(sessionId)}).`,
              `Exit: ${exitLabel}`,
              formatOutputBlock(finished.aggregated || finished.tail),
            ].join("\n"),
          },
          {
            onFinalDeliverySuccess: () =>
              acknowledgeNotifyOnExitFrom(finished, { agentId, sessionKey: params.sessionKey }),
          },
        );
      }
      return {
        text: `⚙️ No bash session found for ${formatSessionSnippet(sessionId)}.`,
      };
    }

    if (!running) {
      return {
        text: `⚙️ No running bash job found for ${formatSessionSnippet(sessionId)}.`,
      };
    }
    if (!running.backgrounded) {
      return {
        text: `⚠️ Session ${formatSessionSnippet(sessionId)} is not backgrounded.`,
      };
    }
    if (!cancelBackgroundExecSession(sessionId)) {
      return {
        text: `⚠️ Unable to stop bash session ${formatSessionSnippet(sessionId)} because no active cancellation handle is available. Use !poll ${sessionId} to check whether it is already exiting.`,
      };
    }
    return {
      text: `⚙️ bash stopping (session ${formatSessionSnippet(sessionId)}). Use !poll ${sessionId} to confirm exit.`,
    };
  }

  if (liveJob) {
    const label =
      liveJob.state === "running" ? formatSessionSnippet(liveJob.sessionId) : "starting";
    return {
      text: `⚠️ A bash job is already running (${label}). Use !poll / !stop (or /bash poll / /bash stop).`,
    };
  }

  const commandText = request.command;

  const job: ActiveBashJob = { state: "starting" };
  activeJobs.set(scopeKey, job);

  try {
    const foregroundMs = params.cfg.commands?.bashForegroundMs ?? DEFAULT_FOREGROUND_MS;
    const shouldBackgroundImmediately = foregroundMs <= 0;
    const timeoutSec = params.cfg.tools?.exec?.timeoutSeconds;
    const notifyOnExit = params.cfg.tools?.exec?.notifyOnExit;
    const notifyOnExitEmptySuccess = params.cfg.tools?.exec?.notifyOnExitEmptySuccess;
    const entrySessionId = params.sessionEntry?.sessionId;
    using placement =
      runtime.sandboxRequired && entrySessionId
        ? await (
            await import("../../agents/session-placement-admission.js")
          ).prepareSessionPlacementSandbox({
            agentId,
            config: params.cfg,
            sessionId: entrySessionId,
            sessionKey: params.sessionKey,
            workspaceDir: params.workspaceDir,
            // The command runs through the Gateway's exec tool, which needs the
            // placement's executable backend, as in an agent turn.
            nativeTools: true,
          })
        : undefined;
    const sandbox = runtime.sandboxRequired
      ? (placement?.sandbox ??
        (await (
          await import("../../agents/sandbox/context.js")
        ).resolveSandboxContext({
          config: params.cfg,
          agentId,
          sessionKey: params.sessionKey,
          workspaceDir: params.workspaceDir,
          preparedRuntimeStatus: runtime,
        })))
      : null;
    using sandboxLifetime = {
      [Symbol.dispose]: () => {
        if (!placement?.sandbox) {
          sandbox?.[Symbol.dispose]?.();
        }
      },
    };
    void sandboxLifetime;
    const runId = params.ctx.GatewayUiCommandTarget ? params.ctx.MessageSid : undefined;
    const execTool = createExecTool({
      scopeKey,
      agentId,
      allowBackground: true,
      onForegroundWait:
        runId && entrySessionId && foregroundMs > DEFAULT_FOREGROUND_MS
          ? (background) => {
              const sessionKey = params.sessionKey;
              job.wait = { runId, sessionId: entrySessionId, sessionKey, agentId, background };
              emitAgentEvent({
                runId,
                sessionKey,
                agentId,
                stream: "run_status",
                data: { phase: "waiting_for_command" },
              });
            }
          : undefined,
      timeoutSec,
      sessionKey: params.sessionKey,
      ...(runtime.sandboxRequired ? { sandboxRequired: true } : {}),
      sandbox: sandbox ? createBashSandboxConfig(sandbox) : undefined,
      eventRouting: {
        mainKey: params.cfg.session?.mainKey,
        sessionScope: params.cfg.session?.scope,
      },
      notifyOnExit,
      notifyOnExitEmptySuccess,
      elevated: {
        enabled: params.elevated.enabled,
        allowed: params.elevated.allowed,
        defaultLevel: "on",
      },
    });
    const result = await execTool.execute("chat-bash", {
      command: commandText,
      background: shouldBackgroundImmediately,
      yieldMs: shouldBackgroundImmediately ? undefined : foregroundMs,
      timeoutSeconds: timeoutSec,
      elevated: !runtime.sandboxRequired,
    });

    if (result.details?.status === "running") {
      const sessionId = result.details.sessionId;
      activeJobs.set(scopeKey, {
        state: "running",
        sessionId,
      });
      logVerbose(`Started bash session ${formatSessionSnippet(sessionId)}`);
      if (params.ctx.GatewayUiCommandTarget) {
        const state = resolveReplyOperationRunState(params.opts);
        if (state && state.replyCompletion?.outcome !== "blocked") {
          state.replyCompletion = resolveReplyCompletion(
            state.replyCompletion?.expectation ?? "optional",
            "silent",
          );
        }
        return {};
      }
      return {
        text: `⚙️ bash started (session ${sessionId}). Still running; use !poll / !stop (or /bash poll / /bash stop).`,
      };
    }

    activeJobs.delete(scopeKey);
    const exitDetails =
      result.details?.status === "completed" || result.details?.status === "failed"
        ? result.details
        : {};
    const exitLabel = renderExecExitLabel(exitDetails);
    const output =
      result.details?.status === "completed"
        ? [result.details.warningText, result.details.aggregated].filter(Boolean).join("\n\n")
        : result.content.map((chunk) => (chunk.type === "text" ? chunk.text : "")).join("\n");
    return {
      text: [
        `⚙️ bash: ${commandText}`,
        `Exit: ${exitLabel}`,
        formatOutputBlock(output || "(no output)"),
      ].join("\n"),
    };
  } catch (err) {
    activeJobs.delete(scopeKey);
    const message = formatErrorMessage(err);
    return {
      text: [`⚠️ bash failed: ${commandText}`, formatOutputBlock(message)].join("\n"),
    };
  }
}
