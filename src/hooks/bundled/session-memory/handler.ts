import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { formatErrorStackWithMessage } from "@openclaw/normalization-core/error-coercion";
import {
  normalizeOptionalString,
  normalizeLowercaseStringOrEmpty,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  resolveAgentIdByWorkspacePath,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
} from "../../../agents/agent-scope.js";
import { prepareConversationCapabilityProfile } from "../../../agents/conversation-capability-profile.js";
import { projectConversationToolNames } from "../../../agents/conversation-tool-policy-pipeline.js";
import { resolveUserTimezone } from "../../../agents/date-time.js";
import { prepareCoreToolPolicy } from "../../../agents/prepared-tool-surface.js";
import { resolveAgentTimeoutMs } from "../../../agents/timeout.js";
import { resolveStateDir } from "../../../config/paths.js";
import { resolveSessionStorePathCore } from "../../../config/sessions/paths.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { isVitestRuntimeEnv } from "../../../infra/env.js";
import { publishSessionMemoryNote } from "../../../infra/fs-safe-filesystem-worker.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { manifestToolPolicyNames } from "../../../plugins/manifest-tool-operations.js";
import { getMemoryCapabilityRegistration } from "../../../plugins/memory-state.js";
import { getPluginRegistryForContext } from "../../../plugins/runtime.js";
import { getPluginRuntimeLoadContext } from "../../../plugins/runtime/load-context.js";
import { runWithGatewayIndependentRootWorkContinuation } from "../../../process/gateway-work-admission.js";
import {
  isIncognitoSessionKey,
  parseAgentSessionKey,
  toAgentStoreSessionKey,
} from "../../../routing/session-key.js";
import {
  extractLeadingHttpStatus,
  parseApiErrorPayload,
} from "../../../shared/assistant-error-format.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { shortenHomePath } from "../../../utils.js";
import { resolveHookConfig } from "../../config.js";
import type { HookHandler } from "../../hooks.js";
import { isSessionAutoResetReason } from "../../session-auto-reset.js";
import { captureSessionMemoryTranscript, type SessionMemoryTranscript } from "./capture.js";

const log = createSubsystemLogger("hooks/session-memory");
const slugGeneratorLog = createSubsystemLogger("llm-slug-generator");
const PROVIDER_ERROR_PREFIX_RE =
  /^(?:provider\s+)?(?:api|llm|model|openai|anthropic|codex|gateway)\s+(?:request\s+)?(?:error|failed|failure)\b/i;
const PROVIDER_ERROR_DETAIL_RE =
  /\b(?:insufficient[_ -]?quota|quota (?:exceeded|exhausted)|exceeded your current quota|payment required|insufficient credits|credit balance|insufficient[_ -]?(?:balance|funds)|rate[_ -]?limit(?:ed)?|too many requests|invalid[_ -]?api[_ -]?key|incorrect api key|authentication failed|oauth token refresh failed|missing (?:token|projectid|credentials)|google cloud credentials|re-?authenticate|unauthorized|forbidden|permission_error|billing hard limit|spend(?:ing)? limit)\b/i;

function isErrorSlugPayload(payload: { text?: string; isError?: boolean } | undefined): boolean {
  if (!payload) {
    return false;
  }
  if (payload.isError === true) {
    return true;
  }
  const text = payload.text?.trim();
  if (!text) {
    return false;
  }
  if (parseApiErrorPayload(text)) {
    return true;
  }
  const leadingStatus = extractLeadingHttpStatus(text);
  if (leadingStatus) {
    if ([401, 402, 403, 429].includes(leadingStatus.code)) {
      return true;
    }
    if (
      leadingStatus.code === 400 &&
      (parseApiErrorPayload(leadingStatus.rest) ||
        PROVIDER_ERROR_PREFIX_RE.test(leadingStatus.rest) ||
        PROVIDER_ERROR_DETAIL_RE.test(leadingStatus.rest))
    ) {
      return true;
    }
  }
  return PROVIDER_ERROR_PREFIX_RE.test(text) || PROVIDER_ERROR_DETAIL_RE.test(text);
}

function formatLocalSessionTimestamp(
  date: Date,
  timeZone: string,
): {
  date: string;
  time: string;
  timeSlug: string;
} {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);

  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  const hour = parts.find((part) => part.type === "hour")?.value;
  const minute = parts.find((part) => part.type === "minute")?.value;
  const second = parts.find((part) => part.type === "second")?.value;
  return {
    date: `${year}-${month}-${day}`,
    time: `${hour}:${minute}:${second}`,
    timeSlug: `${hour}${minute}`,
  };
}

function resolveDisplaySessionKey(params: {
  cfg?: OpenClawConfig;
  workspaceDir?: string;
  sessionKey: string;
}): string {
  if (!params.cfg || !params.workspaceDir) {
    return params.sessionKey;
  }
  const workspaceAgentId = resolveAgentIdByWorkspacePath(params.cfg, params.workspaceDir);
  const parsed = parseAgentSessionKey(params.sessionKey);
  if (!workspaceAgentId || !parsed || workspaceAgentId === parsed.agentId) {
    return params.sessionKey;
  }
  return toAgentStoreSessionKey({
    agentId: workspaceAgentId,
    requestKey: parsed.rest,
  });
}

const pendingSessionMemoryWrites = new Set<Promise<void>>();

function requireSessionMemoryAgentId(event: Parameters<HookHandler>[0]): string {
  const agentId = normalizeOptionalString(event.context?.agentId);
  if (!agentId) {
    throw new Error("Session memory hook contract requires context.agentId");
  }
  return agentId;
}

export async function flushSessionMemoryWritesForTest(): Promise<void> {
  await Promise.allSettled(pendingSessionMemoryWrites);
}

async function saveSessionMemoryNow(
  event: Parameters<HookHandler>[0],
  agentId: string,
  transcript: SessionMemoryTranscript,
): Promise<void> {
  try {
    const context = event.context || {};
    const cfg = context.cfg as OpenClawConfig | undefined;
    const contextWorkspaceDir = readNonBlankString(context.workspaceDir);
    const workspaceDir =
      contextWorkspaceDir ||
      (cfg
        ? resolveAgentWorkspaceDir(cfg, agentId)
        : path.join(resolveStateDir(process.env, os.homedir), "workspace"));
    const displaySessionKey = resolveDisplaySessionKey({
      cfg,
      workspaceDir: contextWorkspaceDir,
      sessionKey: event.sessionKey,
    });
    const memoryDir = path.join(workspaceDir, "memory");
    await fs.mkdir(memoryDir, { recursive: true });

    const now = new Date(event.timestamp);
    const userTimezone = resolveUserTimezone(cfg?.agents?.defaults?.userTimezone ?? process.env.TZ);
    const localTimestamp = formatLocalSessionTimestamp(now, userTimezone);
    const dateStr = localTimestamp.date;

    const sessionEntry = (
      event.type === "command"
        ? context.previousSessionEntry || context.sessionEntry || {}
        : context.sessionEntry || {}
    ) as Record<string, unknown>;
    const currentSessionId = normalizeOptionalString(sessionEntry.sessionId);

    const hookConfig = resolveHookConfig(cfg, "session-memory");
    let slug: string | null = null;
    if (transcript.status === "unavailable") {
      log.warn("Session transcript unavailable for memory capture", {
        sessionKey: event.sessionKey,
        error: transcript.reason,
      });
    }
    if (currentSessionId) {
      const isTestEnv = isVitestRuntimeEnv();
      const allowLlmSlug = !isTestEnv && hookConfig?.llmSlug === true;

      if (transcript.status === "available" && transcript.content && cfg && allowLlmSlug) {
        try {
          const helperWorkspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
          const agentDir = resolveAgentDir(cfg, agentId);
          const sessionId = `slug-generator-${randomUUID()}`;
          const sessionKey = `agent:${agentId}:helper:incognito-${sessionId}`;
          const prompt = `Based on this conversation, generate a short 1-2 word filename slug (lowercase, hyphen-separated, no file extension).

Conversation summary:
${truncateUtf16Safe(transcript.content, 2000)}

Reply with ONLY the slug, nothing else. Examples: "vendor-pitch", "api-design", "bug-fix"`;
          const timeoutMs =
            cfg.agents?.defaults?.timeoutSeconds === undefined
              ? 15_000
              : resolveAgentTimeoutMs({ cfg });
          const runId = `slug-gen-${Date.now()}`;
          const [
            { prepareSystemAgentRunAdmission },
            { runEmbeddedAgent },
            { SessionManager },
            { createScheduledGatewayRunner },
            { getPluginRuntimeGatewayRequestScope },
          ] = await Promise.all([
            import("../../../agents/admitted-run-context.js"),
            import("../../../agents/embedded-agent.js"),
            import("../../../agents/sessions/session-manager.js"),
            import("../../../gateway/scheduled-run-gateway-context.js"),
            import("../../../plugins/runtime/gateway-request-scope.js"),
          ]);
          const runScheduled = createScheduledGatewayRunner(
            getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
          );
          const preparedRunAdmission = prepareSystemAgentRunAdmission(
            cfg,
            runId,
            agentId,
            "hooks.slug-generator",
          );
          try {
            const result = await runScheduled(() =>
              runEmbeddedAgent({
                preparedRunAdmission,
                sessionId,
                sessionKey,
                sessionManager: SessionManager.inMemory(helperWorkspaceDir),
                agentId,
                workspaceDir: helperWorkspaceDir,
                agentDir,
                config: cfg,
                prompt,
                model: typeof hookConfig?.model === "string" ? hookConfig.model : undefined,
                timeoutMs,
                runId,
                disableTools: true,
                toolsAllow: [],
                disableTrajectory: true,
                cleanupBundleMcpOnRunEnd: true,
                authProfileFailurePolicy: "local",
              }),
            );
            const payload = result.payloads?.[0];
            const text = payload?.text;
            if (text && !isErrorSlugPayload(payload)) {
              slug =
                normalizeLowercaseStringOrEmpty(text)
                  .replace(/[^a-z0-9-]/g, "-")
                  .replace(/-+/g, "-")
                  .replace(/^-+|-+$/g, "")
                  .slice(0, 30)
                  .replace(/^-+|-+$/g, "") || null;
            }
          } finally {
            preparedRunAdmission.close();
          }
        } catch (err) {
          const message = err instanceof Error ? formatErrorStackWithMessage(err) : String(err);
          slugGeneratorLog.error(`Failed to generate slug: ${message}`);
        }
      }
    }

    if (!slug) {
      slug = localTimestamp.timeSlug;
    }

    const timeStr = localTimestamp.time;

    const sessionId = (sessionEntry.sessionId as string) || "unknown";
    const boundaryDetail =
      event.type === "session"
        ? `- **Reason**: ${(context.reason as string) || "unknown"}`
        : `- **Source**: ${(context.commandSource as string) || "unknown"}`;

    const entryParts = [
      `# Session: ${dateStr} ${timeStr} ${userTimezone}`,
      "",
      `- **Session Key**: ${displaySessionKey}`,
      `- **Session ID**: ${sessionId}`,
      boundaryDetail,
      "",
    ];

    if (transcript.status === "available" && transcript.content) {
      entryParts.push("## Conversation Summary", "", transcript.content, "");
    } else if (transcript.status === "unavailable") {
      entryParts.push(
        "## Conversation Summary",
        "",
        `> Transcript content was unavailable: ${JSON.stringify(transcript.reason)}`,
        "",
      );
    }

    const memoryFilePath = await publishSessionMemoryNote({
      memoryDir,
      basename: `${dateStr}-${slug}`,
      content: entryParts.join("\n"),
    });

    const relPath = shortenHomePath(memoryFilePath);
    log.info(`Session context saved to ${relPath}`);
  } catch (err) {
    if (err instanceof Error) {
      log.error("Failed to save session memory", {
        errorName: err.name,
        errorMessage: err.message,
        stack: err.stack,
      });
    } else {
      log.error("Failed to save session memory", { error: String(err) });
    }
  }
}

const saveSessionToMemory: HookHandler = async (event) => {
  const isResetCommand = event.action === "new" || event.action === "reset";
  const isAutoReset =
    event.type === "session" &&
    event.action === "auto-reset" &&
    isSessionAutoResetReason(event.context.reason);
  if ((event.type !== "command" || !isResetCommand) && !isAutoReset) {
    return undefined;
  }
  const context = event.context;
  const sessionEntry = (
    event.type === "command"
      ? (context.previousSessionEntry ?? context.sessionEntry)
      : context.sessionEntry
  ) as Partial<SessionEntry> | undefined;
  if (isIncognitoSessionKey(event.sessionKey) || sessionEntry?.incognito === true) {
    return undefined;
  }
  const agentId = requireSessionMemoryAgentId(event);
  const cfg = context.cfg as OpenClawConfig | undefined;
  const registry = getPluginRegistryForContext();
  const pluginMetadataSnapshot = getPluginRuntimeLoadContext(
    registry ?? undefined,
  )?.metadataSnapshot;
  const policyContext = {
    config: cfg,
    agentId,
    modelProvider: sessionEntry?.modelProvider,
    modelId: sessionEntry?.model,
  };
  const capabilityProfile = await prepareConversationCapabilityProfile({
    ...policyContext,
    sessionKey: event.sessionKey,
    pluginMetadataSnapshot,
  });
  const permitted = (toolNames: readonly string[], pluginId?: string) =>
    projectConversationToolNames({
      capabilityProfile,
      toolNames,
      toolMeta: () => (pluginId ? { pluginId } : undefined),
      warn: () => {},
    }).length > 0;
  const core = prepareCoreToolPolicy(policyContext);
  if (
    !permitted(
      core.readOnly ? [] : ["write", "edit", ...(core.applyPatchEnabled ? ["apply_patch"] : [])],
    )
  ) {
    const memory = getMemoryCapabilityRegistration();
    const registered = (registry?.tools ?? [])
      .filter((tool) => memory && tool.pluginId === memory.pluginId)
      .flatMap((tool) => tool.names);
    const available = new Set(
      memory?.capability.toolNamesForAgent
        ? memory.capability.toolNamesForAgent({
            config: cfg ?? {},
            agentId,
            agentSessionKey: event.sessionKey,
          })
        : registered,
    );
    const manifest = memory && pluginMetadataSnapshot?.byPluginId.get(memory.pluginId);
    const names = registered
      .filter((name) => available.has(name))
      .flatMap((name) => (manifest ? manifestToolPolicyNames(manifest, name) : [name]));
    if (!permitted(names, memory?.pluginId)) {
      return undefined;
    }
  }
  const captureComplete = createDeferredCore();
  const captureAndSave = async () => {
    const transcript =
      (context.previousSessionMemory as SessionMemoryTranscript | undefined) ??
      (sessionEntry?.sessionId
        ? await captureSessionMemoryTranscript(
            {
              agentId,
              sessionId: sessionEntry.sessionId,
              sessionKey: event.sessionKey,
              storePath:
                normalizeOptionalString(context.storePath) ??
                resolveSessionStorePathCore(cfg?.session?.store, { agentId }),
            },
            cfg,
          )
        : ({ status: "available", content: null, originClass: "agent" } as const));
    captureComplete.resolve();
    await saveSessionMemoryNow(event, agentId, transcript);
  };
  const writePromise = isAutoReset
    ? captureAndSave()
    : runWithGatewayIndependentRootWorkContinuation(captureAndSave, "hooks:session-memory");
  pendingSessionMemoryWrites.add(writePromise);
  void writePromise.then(
    () => pendingSessionMemoryWrites.delete(writePromise),
    (error: unknown) => {
      pendingSessionMemoryWrites.delete(writePromise);
      captureComplete.reject(error);
    },
  );
  await captureComplete.promise;
  if (isAutoReset) {
    return writePromise;
  }
  return undefined;
};

export default saveSessionToMemory;
