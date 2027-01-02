import { randomUUID } from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  buildAgentRunTerminalOutcomeFromLifecycleEvent,
  classifyAgentRunTerminalOutcome,
} from "../agents/agent-run-terminal-outcome.js";
import { resolveAgentRunCwd } from "../agents/agent-scope-config.js";
import { resolveSessionAgentId } from "../agents/agent-scope.js";
import type { RunEmbeddedAgentParams } from "../agents/embedded-agent-runner/run/params.js";
import type { EmbeddedAgentRunMeta } from "../agents/embedded-agent-runner/types.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "../agents/spawned-context.js";
import { getReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import { parseReplyDirectives } from "../auto-reply/reply/reply-directives.js";
import { resolveLoadedSessionThreadInfo } from "../channels/plugins/session-thread-info-loaded.js";
import { buildSpawnAuthorityReceipt } from "../config/sessions/session-entry-lineage.js";
import {
  buildSessionCreationStamp,
  inheritSessionCreationPolicy,
  resolveSessionLimitSource,
} from "../config/sessions/session-entry-provenance.js";
import type { SessionWorkTargetOptions } from "../config/sessions/session-work-start.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { formatSessionWorkStartChange } from "../config/sessions/work-start-error.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { RuntimeLogger, PluginRuntimeCore } from "../plugins/runtime/types-core.js";
import {
  GatewayDrainingError,
  tryBeginGatewayRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { createNonExitingRuntime } from "../runtime.js";
import { isModelSelectionLocked, ModelSelectionLockedError } from "../sessions/model-overrides.js";
import type { ReplyToolAuthorityOverlay } from "../sessions/session-controller.contracts.js";
import { deliveryContextFromSession } from "../utils/delivery-context.read.js";
import {
  hasDeliveryTargetFields,
  normalizeDeliveryContext,
  normalizeSessionDeliveryState,
  type DeliveryContext,
} from "../utils/delivery-context.shared.js";
import {
  buildRealtimeVoiceAgentConsultPrompt,
  collectRealtimeVoiceAgentConsultVisibleText,
  type RealtimeVoiceAgentConsultTranscriptEntry,
} from "./agent-consult-tool.js";

type RealtimeVoiceAgentConsultRuntime = PluginRuntimeCore["agent"];

export type RealtimeVoiceAgentConsultResult = { text: string; yielded?: true };

const REALTIME_VOICE_MEDIA_ONLY_ACK = "I've put it in the chat.";
const REALTIME_VOICE_PARTIAL_MEDIA_ACK =
  "I've put part of it in the chat, but some of it couldn't be attached.";
const REALTIME_VOICE_YIELD_ACK_MAX_CHARS = 500;
const REALTIME_VOICE_YIELD_ACK_FALLBACK =
  "I started that work and will share the result when it is ready.";

export const REALTIME_VOICE_AGENT_CONSULT_SENDER_AUTH_VERSION = 1;

type RealtimeVoiceAgentConsultContextMode = "isolated" | "fork";

type RealtimeVoiceAgentConsultRunner = "embedded" | "agent-turn";

const REALTIME_VOICE_CONSULT_SYSTEM_PROMPT =
  "You are the configured OpenClaw agent receiving delegated requests from a live voice bridge. Act on behalf of the user, use available tools when appropriate, and return a brief speakable result.";

type RealtimeVoiceAgentConsultRunRegistration = {
  abortSignal?: AbortSignal;
  cleanup?: () => void;
  cleanupBeforeRun?: () => void;
};

type RealtimeVoiceAgentConsultModelLockParams = {
  cfg: OpenClawConfig;
  agentRuntime: RealtimeVoiceAgentConsultRuntime;
  agentId: string;
  sessionKey: string;
  spawnedBy?: string | null;
  storePath?: string;
};

export function assertRealtimeVoiceAgentConsultModelSelectionUnlocked(
  params: RealtimeVoiceAgentConsultModelLockParams,
): void {
  for (const candidate of collectModelSelectionLockCandidates(params)) {
    assertModelSelectionUnlocked(
      params.agentRuntime.session.getSessionEntry({ ...candidate, readConsistency: "latest" }),
    );
  }
}

export async function assertRealtimeVoiceAgentConsultModelSelectionUnlockedAsync(
  params: RealtimeVoiceAgentConsultModelLockParams,
): Promise<void> {
  for (const candidate of collectModelSelectionLockCandidates(params)) {
    assertModelSelectionUnlocked(
      await params.agentRuntime.session.getSessionEntryAsync({
        ...candidate,
        readConsistency: "latest",
      }),
    );
  }
}

async function assertConsultModelSelectionUnlocked(
  params: RealtimeVoiceAgentConsultModelLockParams & { skip?: boolean },
): Promise<void> {
  if (!params.skip) {
    await assertRealtimeVoiceAgentConsultModelSelectionUnlockedAsync(params);
  }
}

function assertModelSelectionUnlocked(entry: SessionEntry | undefined): void {
  if (isModelSelectionLocked(entry)) {
    throw new ModelSelectionLockedError();
  }
}

function collectModelSelectionLockCandidates(params: RealtimeVoiceAgentConsultModelLockParams) {
  const candidates = new Map<string, { agentId: string; sessionKey: string; storePath: string }>();
  const remember = (sessionKey: string, fallbackAgentId: string, storePath?: string) => {
    const candidateAgentId = parseAgentSessionKey(sessionKey)?.agentId ?? fallbackAgentId;
    const candidateStorePath =
      storePath ??
      params.agentRuntime.session.resolveStorePath(params.cfg.session?.store, {
        agentId: candidateAgentId,
      });
    candidates.set(`${candidateStorePath}\u0000${sessionKey}`, {
      agentId: candidateAgentId,
      sessionKey,
      storePath: candidateStorePath,
    });
  };

  remember(params.sessionKey, params.agentId, params.storePath);
  const requesterSessionKey = params.spawnedBy?.trim();
  const requesterAgentId = parseAgentSessionKey(requesterSessionKey)?.agentId;
  const targetAgentId = parseAgentSessionKey(params.sessionKey)?.agentId ?? params.agentId;
  if (requesterSessionKey && (!requesterAgentId || requesterAgentId === targetAgentId)) {
    const requesterAgent = requesterAgentId ?? params.agentId;
    remember(requesterSessionKey, requesterAgent);
    const { baseSessionKey } = resolveLoadedSessionThreadInfo(requesterSessionKey);
    if (baseSessionKey && baseSessionKey !== requesterSessionKey) {
      remember(baseSessionKey, requesterAgent);
    }
  }

  return candidates.values();
}

async function resolveSessionRuntimeWorkspacePreparation(params: {
  dispatchesInSessionRuntime: boolean;
  cfg: OpenClawConfig;
  agentRuntime: RealtimeVoiceAgentConsultRuntime;
  agentId: string;
  sessionKey: string;
  workspaceDir: string;
  cwd?: string;
  sessionEntry?: SessionEntry;
}) {
  if (
    !params.dispatchesInSessionRuntime ||
    params.workspaceDir !== params.agentRuntime.resolveAgentWorkspaceDir(params.cfg, params.agentId)
  ) {
    return {};
  }
  const { resolveAcpAgentWorkspaceProvisioningForTurn } =
    await import("../agents/acp-workspace-provisioning.js");
  const defaults = params.cfg.agents?.defaults;
  return {
    ensureBootstrapFiles: !defaults?.skipBootstrap,
    skipOptionalBootstrapFiles: defaults?.skipOptionalBootstrapFiles,
    provisioning: await resolveAcpAgentWorkspaceProvisioningForTurn({
      cfg: params.cfg,
      agentId: params.agentId,
      workspaceDir: params.workspaceDir,
      cwd: params.cwd,
      sessionKey: params.sessionKey,
      sessionEntry: params.sessionEntry,
    }),
  };
}

function resolveRealtimeVoiceAgentSandboxSessionKey(agentId: string, sessionKey: string): string {
  const trimmed = sessionKey.trim();
  if (trimmed.toLowerCase().startsWith("agent:")) {
    return trimmed;
  }
  return `agent:${agentId}:${trimmed}`;
}

function resolveDeliverySessionFields(context?: DeliveryContext): Partial<SessionEntry> {
  const normalized = normalizeDeliveryContext(context);
  if (!normalized?.channel || !normalized.to) {
    return {};
  }
  return {
    delivery: normalizeSessionDeliveryState({ context: normalized }),
  };
}

export function buildRealtimeVoiceAgentToolAuthorityOverlay(params: {
  sessionEntry?: SessionEntry;
  deliveryContext?: DeliveryContext;
  messageProvider: string;
  spawnedBy?: string | null;
  senderId?: string | null;
  senderIsOwner?: boolean;
  toolsAllow?: string[];
}): ReplyToolAuthorityOverlay {
  return {
    permissionMode: params.sessionEntry?.permissionMode,
    toolOverrides: params.sessionEntry?.toolOverrides,
    messageProvider: params.deliveryContext?.channel ?? params.messageProvider,
    agentAccountId: params.deliveryContext?.accountId,
    spawnedBy: params.spawnedBy ?? undefined,
    senderId: params.senderId ?? undefined,
    senderIsOwner: params.senderIsOwner === true,
    toolsAllow: params.toolsAllow,
    disableTools: false,
    traceAuthorized: false,
  };
}

function assertRealtimeVoiceConsultNotInterrupted(
  abortSignal: AbortSignal,
  meta?: EmbeddedAgentRunMeta,
): void {
  const outcome = buildAgentRunTerminalOutcomeFromLifecycleEvent({
    phase: "end",
    data: meta,
    abortSignal,
  });
  const classification = classifyAgentRunTerminalOutcome(outcome);
  if (classification === "cancellation") {
    throw new DOMException("Realtime voice agent consult cancelled", "AbortError");
  }
  if (classification === "timeout") {
    throw new DOMException("Realtime voice agent consult timed out", "TimeoutError");
  }
}

type ConsultRealtimeVoiceAgentParams = SessionWorkTargetOptions & {
  cfg: OpenClawConfig;
  agentRuntime: RealtimeVoiceAgentConsultRuntime;
  logger: Pick<RuntimeLogger, "warn">;
  sessionKey: string;
  storePath?: string;
  messageProvider: string;
  lane: string;
  runIdPrefix: string;
  args: unknown;
  transcript: RealtimeVoiceAgentConsultTranscriptEntry[];
  surface: string;
  userLabel: string;
  assistantLabel?: string;
  questionSourceLabel?: string;
  agentId?: string;
  spawnedBy?: string | null;
  toolPolicyCeilingSessionKey?: string;
  senderId?: string | null;
  senderIsOwner?: boolean;
  contextMode?: RealtimeVoiceAgentConsultContextMode;
  runner?: RealtimeVoiceAgentConsultRunner;
  provider?: RunEmbeddedAgentParams["provider"];
  model?: RunEmbeddedAgentParams["model"];
  thinkLevel?: RunEmbeddedAgentParams["thinkLevel"];
  fastMode?: RunEmbeddedAgentParams["fastMode"];
  timeoutMs?: number;
  toolsAllow?: string[];
  toolBindings?: RunEmbeddedAgentParams["toolBindings"];
  extraSystemPrompt?: string;
  fallbackText?: string;
  abortSignal?: AbortSignal;
  prepareToolContext?: (
    sessionEntry: SessionEntry,
  ) => Partial<
    Pick<
      RunEmbeddedAgentParams,
      | "permissionMode"
      | "toolOverrides"
      | "senderIsOwner"
      | "senderId"
      | "messageProvider"
      | "agentAccountId"
      | "approvalReviewerDeviceId"
      | "clientCaps"
      | "gatewayUiCommandTarget"
      | "execOverrides"
      | "bashElevated"
      | "currentChannelId"
      | "currentThreadTs"
    >
  >;
  onRunStarted?: (params: {
    runId: string;
    sessionId: string;
    timeoutMs: number;
  }) =>
    | RealtimeVoiceAgentConsultRunRegistration
    | void
    | Promise<RealtimeVoiceAgentConsultRunRegistration | void>;
};

export function consultRealtimeVoiceAgent(params: ConsultRealtimeVoiceAgentParams) {
  return consultRealtimeVoiceAgentInternal(params, false);
}

export function consultRealtimeVoiceAgentInSessionRuntime(
  params: ConsultRealtimeVoiceAgentParams,
  receipts: RealtimeVoiceAgentConsultSessionReceipts = {},
) {
  return consultRealtimeVoiceAgentInternal(params, true, receipts);
}

type RealtimeVoiceAgentConsultSessionReceipts = {
  chatMediaDelivery?: (runId: string) => "complete" | "partial" | "none" | undefined;
};

async function consultRealtimeVoiceAgentInternal(
  params: ConsultRealtimeVoiceAgentParams,
  dispatchesInSessionRuntime: boolean,
  receipts: RealtimeVoiceAgentConsultSessionReceipts = {},
): Promise<RealtimeVoiceAgentConsultResult> {
  const admission = tryBeginGatewayRootWorkAdmission("realtime-voice-agent-consult");
  if (!admission) {
    throw new GatewayDrainingError();
  }
  try {
    return await admission.run(() =>
      runRealtimeVoiceAgentConsult(params, dispatchesInSessionRuntime, receipts),
    );
  } finally {
    admission.release();
  }
}

async function runRealtimeVoiceAgentConsult(
  params: ConsultRealtimeVoiceAgentParams,
  dispatchesInSessionRuntime: boolean,
  receipts: RealtimeVoiceAgentConsultSessionReceipts,
): Promise<RealtimeVoiceAgentConsultResult> {
  params.abortSignal?.throwIfAborted();
  const runsAgentTurn = params.runner === "agent-turn";
  if (runsAgentTurn && params.prepareToolContext) {
    throw new Error("An agent-turn consult cannot adapt embedded tool context.");
  }
  const [
    { beginSessionEffect },
    { captureSessionWorkTarget, resolveSessionWorkStartError },
    { readIngressSenderAdmission },
  ] = await Promise.all([
    import("../sessions/session-controller.lifecycle.js"),
    import("../config/sessions/session-work-start.js"),
    import("../gateway/operator-admission.js"),
  ]);
  const senderIsOwner =
    params.senderIsOwner ??
    readIngressSenderAdmission(params.cfg, {
      messageChannel: params.messageProvider,
      senderId: params.senderId,
    }).grant.owner;
  params.abortSignal?.throwIfAborted();
  const agentId =
    params.agentId ?? resolveSessionAgentId({ config: params.cfg, sessionKey: params.sessionKey });
  const storePath =
    params.storePath ??
    params.agentRuntime.session.resolveStorePath(params.cfg.session?.store, { agentId });
  const initialSessionEntry = await params.agentRuntime.session.getSessionEntryAsync({
    agentId,
    storePath,
    sessionKey: params.sessionKey,
    readConsistency: "latest",
  });
  const target = captureSessionWorkTarget(params);
  target?.assertAvailable(params.sessionKey, initialSessionEntry);
  const resolvedDeliveryContext =
    (await (async () => {
      const { cfg, agentRuntime, sessionKey, spawnedBy } = params;
      const requesterSessionKey = spawnedBy?.trim();
      try {
        const candidates: Array<{ sessionKey: string; storePath?: string }> = [];
        if (requesterSessionKey) {
          const { baseSessionKey } = resolveLoadedSessionThreadInfo(requesterSessionKey);
          for (const key of [requesterSessionKey, baseSessionKey]) {
            if (key) {
              candidates.push({ sessionKey: key });
            }
          }
        }
        candidates.push({ sessionKey, storePath });
        const visited = new Set<string>();
        for (const candidate of candidates) {
          const candidateAgentId = parseAgentSessionKey(candidate.sessionKey)?.agentId ?? agentId;
          const candidateStorePath =
            candidate.storePath ??
            agentRuntime.session.resolveStorePath(cfg.session?.store, {
              agentId: candidateAgentId,
            });
          const identity = `${candidateStorePath}\u0000${candidate.sessionKey}`;
          if (visited.has(identity)) {
            continue;
          }
          visited.add(identity);
          const entry =
            candidateStorePath === storePath && candidate.sessionKey === sessionKey
              ? initialSessionEntry
              : await agentRuntime.session.getSessionEntryAsync({
                  agentId: candidateAgentId,
                  storePath: candidateStorePath,
                  sessionKey: candidate.sessionKey,
                });
          const context = deliveryContextFromSession(entry);
          if (hasDeliveryTargetFields(context)) {
            return context;
          }
        }
      } catch {}
      return undefined;
    })()) ?? deliveryContextFromSession(initialSessionEntry);
  const agentDir = params.agentRuntime.resolveAgentDir(params.cfg, agentId);
  const workspaceDir =
    resolveIngressWorkspaceOverrideForSessionRun({
      spawnedBy: initialSessionEntry?.spawnedBy,
      workspaceDir: initialSessionEntry?.spawnedWorkspaceDir,
      cwd: initialSessionEntry?.spawnedCwd,
    }) ?? params.agentRuntime.resolveAgentWorkspaceDir(params.cfg, agentId);
  const cwd =
    normalizeOptionalString(initialSessionEntry?.spawnedCwd) ??
    resolveAgentRunCwd(params.cfg, agentId);
  if (dispatchesInSessionRuntime && (params.provider || params.model)) {
    throw new Error("Session-runtime consults use the session's own model selection");
  }
  const modelLockParams = {
    skip: dispatchesInSessionRuntime,
    cfg: params.cfg,
    agentRuntime: params.agentRuntime,
    agentId,
    sessionKey: params.sessionKey,
    spawnedBy: params.spawnedBy,
    storePath,
  };
  await assertConsultModelSelectionUnlocked(modelLockParams);
  const lifecycleAbortController = new AbortController();
  const lifecycleInterruption = new Error(
    "Realtime voice agent consult interrupted by a session lifecycle change.",
  );
  const sessionWorkAdmission = await beginSessionEffect({
    producer: "talk-consult",
    agentId,
    scope: storePath,
    identities: [params.sessionKey, initialSessionEntry?.sessionId],
    onInterrupt: () => lifecycleAbortController.abort(lifecycleInterruption),
    assertAllowed: async () => {
      const currentEntry = await params.agentRuntime.session.getSessionEntryAsync({
        agentId,
        storePath,
        sessionKey: params.sessionKey,
        readConsistency: "latest",
      });
      const change = initialSessionEntry
        ? !currentEntry
          ? "session removed"
          : currentEntry.sessionId !== initialSessionEntry.sessionId && "session replaced"
        : currentEntry && "session created";
      if (change) {
        throw new Error(formatSessionWorkStartChange(params.sessionKey, change));
      }
      const archivedSessionError = resolveSessionWorkStartError(params.sessionKey, currentEntry);
      if (archivedSessionError) {
        throw new Error(archivedSessionError);
      }
      await assertConsultModelSelectionUnlocked(modelLockParams);
    },
  });
  const abortFromCaller = () => lifecycleAbortController.abort(params.abortSignal?.reason);
  if (params.abortSignal?.aborted) {
    abortFromCaller();
  } else {
    params.abortSignal?.addEventListener("abort", abortFromCaller, { once: true });
  }

  try {
    return await sessionWorkAdmission.run(async () => {
      if (!runsAgentTurn) {
        await params.agentRuntime.ensureAgentWorkspace({
          dir: workspaceDir,
          ...(await resolveSessionRuntimeWorkspacePreparation({
            ...params,
            dispatchesInSessionRuntime,
            agentId,
            workspaceDir,
            cwd,
            sessionEntry: initialSessionEntry,
          })),
          guard: {
            assertHost: () => {
              lifecycleAbortController.signal.throwIfAborted();
              if (!sessionWorkAdmission.isActive()) {
                throw lifecycleInterruption;
              }
            },
          },
        });
      }

      const sessionEntry = await (async () => {
        const { cfg, sessionKey, spawnedBy, contextMode, agentRuntime, logger } = params;
        const now = Date.now();
        const deliveryFields = resolveDeliverySessionFields(resolvedDeliveryContext);
        const requesterSessionKey = spawnedBy?.trim();
        const requesterAgentId = parseAgentSessionKey(requesterSessionKey)?.agentId;
        const requesterEntry = requesterSessionKey
          ? await agentRuntime.session.getSessionEntryAsync({
              agentId: requesterAgentId ?? agentId,
              storePath: agentRuntime.session.resolveStorePath(cfg.session?.store, {
                agentId: requesterAgentId ?? agentId,
              }),
              sessionKey: requesterSessionKey,
              readConsistency: "latest",
            })
          : undefined;
        const creationStamp = buildSessionCreationStamp({
          via: "talk",
          ...inheritSessionCreationPolicy(
            requesterEntry,
            requesterSessionKey ? { type: "agent", id: requesterSessionKey } : undefined,
          ),
        });
        const spawnLineage = requesterSessionKey
          ? {
              spawnedBy: requesterSessionKey,
              ...buildSpawnAuthorityReceipt(requesterEntry, senderIsOwner),
            }
          : {};
        const shouldFork =
          !target &&
          contextMode === "fork" &&
          requesterSessionKey &&
          (!requesterAgentId || requesterAgentId === agentId);
        let forkDecisionWarning: string | undefined;

        let patched: SessionEntry | null = null;
        if (shouldFork) {
          const { forkSessionEntryFromParent } =
            await import("../auto-reply/reply/session-fork.js");
          const forked = await forkSessionEntryFromParent({
            storePath,
            parentSessionKey: requesterSessionKey,
            agentId,
            config: cfg,
            sessionKey,
            signal: lifecycleAbortController.signal,
            fallbackEntry: {
              ...creationStamp,
              sessionId: "",
              updatedAt: now,
            },
            entryPatch: {
              skipExisting: true,
              skipped: { ...deliveryFields, updatedAt: now },
              forked: { ...deliveryFields, ...spawnLineage, updatedAt: now },
            },
          });
          if (forked.status === "forked" || forked.status === "skipped") {
            if (forked.status === "skipped" && forked.decision?.status === "skip") {
              forkDecisionWarning = forked.decision.message;
            }
            if (forked.sessionEntry.sessionId?.trim()) {
              patched = forked.sessionEntry;
            }
          }
        }

        patched ??= await agentRuntime.session.prepareSessionEntryPatch({
          agentId,
          storePath,
          sessionKey,
          fallbackEntry: {
            ...creationStamp,
            sessionId: "",
            updatedAt: now,
          },
          authority: {
            kind: "host",
            assertCurrent: () => {
              lifecycleAbortController.signal.throwIfAborted();
              if (!sessionWorkAdmission.isActive()) {
                throw lifecycleInterruption;
              }
            },
          },
          prepare: (entry) => {
            target?.assertAvailable(params.sessionKey, entry);
            if (entry.sessionId?.trim()) {
              return { ...deliveryFields, updatedAt: now };
            }
            return {
              ...deliveryFields,
              sessionId: randomUUID(),
              ...spawnLineage,
              updatedAt: now,
            };
          },
        });
        if (forkDecisionWarning) {
          logger.warn(`[talk] ${forkDecisionWarning}`);
        }
        if (patched?.sessionId?.trim()) {
          return patched;
        }
        throw new Error("realtime voice agent consult session could not be initialized");
      })();
      const consultDeliveryContext =
        resolvedDeliveryContext ?? deliveryContextFromSession(sessionEntry);
      const toolAuthorityOverlay = buildRealtimeVoiceAgentToolAuthorityOverlay({
        ...params,
        senderIsOwner,
        sessionEntry,
        deliveryContext: consultDeliveryContext,
      });
      const sessionId = sessionEntry.sessionId;
      await assertConsultModelSelectionUnlocked(modelLockParams);

      const runId = `${params.runIdPrefix}-${randomUUID()}`;
      const timeoutMs =
        params.timeoutMs ?? params.agentRuntime.resolveAgentTimeoutMs({ cfg: params.cfg });
      const runRegistration = await params.onRunStarted?.({ runId, sessionId, timeoutMs });
      const abortSignal = runRegistration?.abortSignal
        ? AbortSignal.any([lifecycleAbortController.signal, runRegistration.abortSignal])
        : lifecycleAbortController.signal;
      let runPromise: Promise<
        Awaited<
          ReturnType<RealtimeVoiceAgentConsultRuntime["runEmbeddedAgent" | "runCommandFromIngress"]>
        >
      >;
      try {
        abortSignal.throwIfAborted();
        await assertConsultModelSelectionUnlocked(modelLockParams);
        if (target) {
          target.assertAvailable(
            params.sessionKey,
            await params.agentRuntime.session.getSessionEntryAsync({
              agentId,
              storePath,
              sessionKey: params.sessionKey,
              readConsistency: "latest",
            }),
          );
        }
        abortSignal.throwIfAborted();
        if (runsAgentTurn) {
          runPromise = params.agentRuntime.runCommandFromIngress(
            {
              message: buildRealtimeVoiceAgentConsultPrompt(params),
              agentId,
              sessionKey: params.sessionKey,
              ...(target ? { sessionId: target.requiredSessionId } : {}),
              messageProvider: toolAuthorityOverlay.messageProvider,
              runContext: {
                senderId: params.senderId ?? undefined,
                accountId: toolAuthorityOverlay.agentAccountId,
                currentChannelId: consultDeliveryContext?.to,
                currentThreadTs:
                  consultDeliveryContext?.threadId != null
                    ? String(consultDeliveryContext.threadId)
                    : undefined,
              },
              workspaceDir,
              senderIsOwner,
              allowModelOverride: Boolean(params.provider || params.model),
              provider: params.provider,
              model: params.model,
              thinkingOnce: params.thinkLevel,
              thinkingOnceClosest: true,
              fastMode: params.fastMode,
              verboseOnce: "off",
              timeout: String(Math.max(1, Math.ceil(timeoutMs / 1000))),
              runId,
              lane: params.lane,
              extraSystemPrompt: params.extraSystemPrompt ?? REALTIME_VOICE_CONSULT_SYSTEM_PROMPT,
              toolsAllow: params.toolsAllow,
              toolBindings: params.toolBindings,
              toolPolicyCeilingSessionKey: params.toolPolicyCeilingSessionKey,
              deliver: false,
              abortSignal,
            },
            createNonExitingRuntime(),
          );
        } else {
          runPromise = params.agentRuntime.runEmbeddedAgent({
            sessionId,
            sessionKey: params.sessionKey,
            sessionTarget: {
              agentId,
              sessionId,
              sessionKey: params.sessionKey,
              storePath,
            },
            spawnedBy: resolveSessionLimitSource(sessionEntry).sessionKey,
            sandboxSessionKey: resolveRealtimeVoiceAgentSandboxSessionKey(
              agentId,
              params.sessionKey,
            ),
            agentId,
            ...toolAuthorityOverlay,
            messageProvider: toolAuthorityOverlay.messageProvider,
            messageTo: consultDeliveryContext?.to,
            messageThreadId: consultDeliveryContext?.threadId,
            currentChannelId: consultDeliveryContext?.to,
            currentThreadTs:
              consultDeliveryContext?.threadId != null
                ? String(consultDeliveryContext.threadId)
                : undefined,
            workspaceDir,
            cwd,
            config: params.cfg,
            prompt: buildRealtimeVoiceAgentConsultPrompt(params),
            provider: params.provider,
            model: params.model,
            thinkLevel: params.thinkLevel ?? "high",
            fastMode: params.fastMode,
            verboseLevel: "off",
            reasoningLevel: "off",
            toolResultFormat: "plain",
            execSession: sessionEntry,
            sessionRoot: normalizeOptionalString(sessionEntry.sessionRoot),
            toolsAllow: params.toolsAllow,
            toolBindings: params.toolBindings,
            toolPolicyCeilingSessionKey: params.toolPolicyCeilingSessionKey,
            timeoutMs,
            runId,
            lane: params.lane,
            extraSystemPrompt: params.extraSystemPrompt ?? REALTIME_VOICE_CONSULT_SYSTEM_PROMPT,
            agentDir,
            ...params.prepareToolContext?.(sessionEntry),
            abortSignal,
          });
        }
      } catch (error) {
        try {
          runRegistration?.cleanupBeforeRun?.();
        } finally {
          runRegistration?.cleanup?.();
        }
        throw error;
      }
      const result = await runPromise
        .catch((error: unknown) => {
          assertRealtimeVoiceConsultNotInterrupted(abortSignal);
          throw error;
        })
        .finally(() => runRegistration?.cleanup?.());
      assertRealtimeVoiceConsultNotInterrupted(abortSignal, result.meta);

      if (result.meta?.yielded === true) {
        const acknowledgment =
          typeof result.meta.yieldAcknowledgment === "string"
            ? truncateUtf16Safe(
                result.meta.yieldAcknowledgment.replaceAll(/\s+/g, " ").trim(),
                REALTIME_VOICE_YIELD_ACK_MAX_CHARS,
              )
            : "";
        return {
          text: acknowledgment || REALTIME_VOICE_YIELD_ACK_FALLBACK,
          yielded: true,
        };
      }
      const currentInputPayloads = (result.payloads ?? []).filter(
        (payload) => getReplyPayloadMetadata(payload)?.precedingInputAnswer !== true,
      );
      const mediaDelivery = receipts.chatMediaDelivery?.(runId);
      const text = collectRealtimeVoiceAgentConsultVisibleText(
        mediaDelivery !== undefined
          ? currentInputPayloads.map((payload) => {
              const flags: Parameters<
                typeof collectRealtimeVoiceAgentConsultVisibleText
              >[0][number] = payload;
              return {
                text: parseReplyDirectives(typeof payload.text === "string" ? payload.text : "")
                  .text,
                isError: flags.isError,
                isReasoning: flags.isReasoning,
                isCommentary: flags.isCommentary,
              };
            })
          : currentInputPayloads,
      );
      if (!text) {
        if (mediaDelivery === "complete" || mediaDelivery === "partial") {
          return {
            text:
              mediaDelivery === "partial"
                ? REALTIME_VOICE_PARTIAL_MEDIA_ACK
                : REALTIME_VOICE_MEDIA_ONLY_ACK,
          };
        }
        params.logger.warn(
          "[talk] agent consult produced no answer: agent returned no speakable text",
        );
        return { text: params.fallbackText ?? "I couldn't find an answer to that." };
      }
      return { text };
    });
  } finally {
    params.abortSignal?.removeEventListener("abort", abortFromCaller);
    sessionWorkAdmission.release();
  }
}
