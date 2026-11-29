import { randomUUID } from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-operator-authority.types.js";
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
import { resolveLoadedSessionThreadInfo } from "../channels/plugins/session-thread-info-loaded.js";
import { buildSpawnAuthorityReceipt } from "../config/sessions/session-entry-lineage.js";
import {
  buildSessionCreationStamp,
  inheritSessionCreationPolicy,
} from "../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { RuntimeLogger, PluginRuntimeCore } from "../plugins/runtime/types-core.js";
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
import { rollOverStaleConsultSession } from "./voice-session-reset.js";

type RealtimeVoiceAgentConsultRuntime = PluginRuntimeCore["agent"];

export type RealtimeVoiceAgentConsultResult = { text: string; yielded?: true };

const REALTIME_VOICE_YIELD_ACK_MAX_CHARS = 500;
const REALTIME_VOICE_YIELD_ACK_FALLBACK =
  "I started that work and will share the result when it is ready.";

/**
 * Sender-auth contract revision for official realtime voice plugins.
 *
 * Revision 1 forwards ingress-authenticated `senderId` and `senderIsOwner` unchanged. A sender
 * listed in `commands.ownerAllowFrom` is also the owner. Ingress owns authentication; consumers
 * that require this handoff must fail closed on other revisions.
 */
export const REALTIME_VOICE_AGENT_CONSULT_SENDER_AUTH_VERSION = 1;

type RealtimeVoiceAgentConsultContextMode = "isolated" | "fork";

/**
 * `embedded` runs the consult with `runEmbeddedAgent` on the given provider/model. `agent-turn`
 * runs it as a turn of the consult session through `runCommandFromIngress`, so runtime selection
 * (Claude CLI, embedded, fallbacks) and tool policy match a typed message.
 */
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

/**
 * Fails closed when a realtime consult would cross a model-selection lock.
 */
export function assertRealtimeVoiceAgentConsultModelSelectionUnlocked(
  params: RealtimeVoiceAgentConsultModelLockParams,
): void {
  for (const candidate of collectModelSelectionLockCandidates(params)) {
    assertModelSelectionUnlocked(
      params.agentRuntime.session.getSessionEntry({ ...candidate, readConsistency: "latest" }),
    );
  }
}

/** Read current model locks through the existing session worker. */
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

// Session-runtime consults retain their locks in the typed-turn command owner.
async function assertConsultModelSelectionUnlocked(
  params: RealtimeVoiceAgentConsultModelLockParams & { skip?: boolean },
): Promise<void> {
  if (!params.skip) {
    await assertRealtimeVoiceAgentConsultModelSelectionUnlockedAsync(params);
  }
}

function assertModelSelectionUnlocked(entry: SessionEntry | undefined): void {
  // Realtime consults select a configured provider/model and may run fast-context first.
  // Until they preserve native bindings, a locked transcript must never cross runtimes.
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

/**
 * A session-runtime consult hands the turn to the typed-turn owner, which prepares the agent
 * workspace with its bootstrap policy. Preparing that same directory here under another policy
 * would leave it unseeded but attested, and the typed turn would then refuse it as vanished.
 */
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
  // Embedded agent runs expect agent-scoped sandbox keys; keep already-scoped keys intact so
  // callers can deliberately share a sandbox with an existing agent session.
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
  // Preserve the run owner's interruption before projecting partial or empty text
  // into speech. A timeout must remain a failure, not a silent cancellation.
  if (classification === "cancellation") {
    throw new DOMException("Realtime voice agent consult cancelled", "AbortError");
  }
  if (classification === "timeout") {
    throw new DOMException("Realtime voice agent consult timed out", "TimeoutError");
  }
}

type ConsultRealtimeVoiceAgentParams = {
  /** The Gateway caller's authority; a voice reset checks the session's Access program with it. */
  operatorAuthority?: AdmittedRunOperatorAuthority;
  cfg: OpenClawConfig;
  agentRuntime: RealtimeVoiceAgentConsultRuntime;
  logger: Pick<RuntimeLogger, "warn">;
  sessionKey: string;
  /** Prepared concrete store; omitted callers retain their configured store selection. */
  storePath?: string;
  messageProvider: string;
  lane: string;
  runIdPrefix: string;
  args: unknown;
  transcript: RealtimeVoiceAgentConsultTranscriptEntry[];
  onSessionReset?: () => Promise<void>;
  getTranscript?: () => Promise<RealtimeVoiceAgentConsultTranscriptEntry[]>;
  /** Owner-held caller authority (operator and device), rechecked when the reset commits. */
  assertSourceCurrent?: () => void;
  surface: string;
  userLabel: string;
  assistantLabel?: string;
  questionSourceLabel?: string;
  agentId?: string;
  spawnedBy?: string | null;
  /** Sender identity established by the caller's ingress authorization boundary. */
  senderId?: string | null;
  /** Trusted owner bit established by the caller's ingress authorization boundary. */
  senderIsOwner?: boolean;
  contextMode?: RealtimeVoiceAgentConsultContextMode;
  /** Defaults to `embedded`. `agent-turn` omits `thinkLevel` unless the caller sets it. */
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
  /** Gateway ingress adapts authenticated policy; channel bridges keep their own authority. */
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

/** Gateway-only entry point; deliberately not re-exported by the plugin SDK. */
export function consultRealtimeVoiceAgentInSessionRuntime(params: ConsultRealtimeVoiceAgentParams) {
  return consultRealtimeVoiceAgentInternal(params, true);
}

async function consultRealtimeVoiceAgentInternal(
  params: ConsultRealtimeVoiceAgentParams,
  dispatchesInSessionRuntime: boolean,
): Promise<RealtimeVoiceAgentConsultResult> {
  params.abortSignal?.throwIfAborted();
  const runsAgentTurn = params.runner === "agent-turn";
  if (runsAgentTurn && params.prepareToolContext) {
    // Tool context comes from the turn's own ingress; there is no embedded context to adapt.
    throw new Error("An agent-turn consult cannot adapt embedded tool context.");
  }
  const [{ beginSessionEffect }, { resolveSessionWorkStartError }, { readIngressSenderAdmission }] =
    await Promise.all([
      import("../sessions/session-controller.lifecycle.js"),
      import("../config/sessions/lifecycle.js"),
      import("../gateway/operator-admission.js"),
    ]);
  const senderIsOwner =
    params.senderIsOwner === true ||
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
  const resolvedDeliveryContext =
    (await (async () => {
      const { cfg, agentRuntime, sessionKey, spawnedBy } = params;
      const requesterSessionKey = spawnedBy?.trim();
      try {
        // Prefer the live requester session, then its base thread, then the voice consult session.
        // This preserves channel/account/thread routing when a voice bridge delegates back to agent.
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
      } catch {
        // Best-effort routing enrichment only; consults should still work without it.
      }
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
  // Reset before admission: rollover cleanup interrupts work bound to the old incarnation.
  const sessionReset = await rollOverStaleConsultSession({
    cfg: params.cfg,
    agentId,
    sessionKey: params.sessionKey,
    storePath,
    cwd: cwd ?? workspaceDir,
    entry: initialSessionEntry,
    logger: params.logger,
    abortSignal: params.abortSignal,
    assertSourceCurrent: params.assertSourceCurrent,
    operatorAuthority: params.operatorAuthority,
    messageProvider: params.messageProvider,
  });
  if (sessionReset) {
    await params.onSessionReset?.();
  }
  params.abortSignal?.throwIfAborted();
  const lifecycleAbortController = new AbortController();
  const lifecycleInterruption = new Error(
    "Realtime voice agent consult interrupted by a session lifecycle change.",
  );
  const sessionWorkAdmission = await beginSessionEffect({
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
      const changed = initialSessionEntry
        ? !currentEntry || currentEntry.sessionId !== initialSessionEntry.sessionId
        : Boolean(currentEntry);
      if (changed) {
        throw new Error(`Session "${params.sessionKey}" changed while starting work. Retry.`);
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
      // An agent turn prepares its workspace with the typed-turn bootstrap policy; preparing it
      // here first under another policy would leave it attested but unseeded.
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

      // The consult session stores normal session metadata so subsequent voice turns can keep
      // routing and, in fork mode, recover useful conversation context from the requester.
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
        // A consult child records the same lineage receipt as a native spawn: the requester's
        // exact incarnation and the caller's ingress-authenticated owner bit.
        const spawnLineage = requesterSessionKey
          ? {
              spawnedBy: requesterSessionKey,
              ...buildSpawnAuthorityReceipt(requesterEntry, senderIsOwner),
            }
          : {};
        const shouldFork =
          contextMode === "fork" &&
          requesterSessionKey &&
          (!requesterAgentId || requesterAgentId === agentId);
        let forkDecisionWarning: string | undefined;

        let patched: SessionEntry | null = null;
        if (shouldFork) {
          const { forkSessionEntryFromParent } =
            await import("../auto-reply/reply/session-fork.js");
          // An existing session counts this request as activity; only a current caller may.
          params.assertSourceCurrent?.();
          const forked = await forkSessionEntryFromParent({
            storePath,
            parentSessionKey: requesterSessionKey,
            agentId,
            config: cfg,
            sessionKey,
            fallbackEntry: {
              ...creationStamp,
              sessionId: "",
              updatedAt: now,
            },
            entryPatch: {
              skipExisting: true,
              skipped: { ...deliveryFields, updatedAt: now, lastInteractionAt: now },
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
            if (entry.sessionId?.trim()) {
              // A spoken request is user interaction for idle reset, whichever voice surface sent it;
              // a caller that lost its authority must not extend the session's activity.
              params.assertSourceCurrent?.();
              return { ...deliveryFields, updatedAt: now, lastInteractionAt: now };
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
        const transcript = params.getTranscript ? await params.getTranscript() : params.transcript;
        abortSignal.throwIfAborted();
        await assertConsultModelSelectionUnlocked(modelLockParams);
        abortSignal.throwIfAborted();
        if (runsAgentTurn) {
          // The command owner selects runtime, fallbacks and tool policy from the consult session
          // and the caller's sender, as for a typed message. The answer is spoken, not delivered,
          // but tools still see the resolved account, destination and thread.
          runPromise = params.agentRuntime.runCommandFromIngress(
            {
              message: buildRealtimeVoiceAgentConsultPrompt({ ...params, transcript }),
              agentId,
              sessionKey: params.sessionKey,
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
              // A bridge's one-run preference can fall back per selected model.
              thinkingOnceClosest: true,
              fastMode: params.fastMode,
              // Speech needs no run diagnostics; the session keeps its saved verbose level.
              verboseOnce: "off",
              timeout: String(Math.max(1, Math.ceil(timeoutMs / 1000))),
              runId,
              lane: params.lane,
              extraSystemPrompt: params.extraSystemPrompt ?? REALTIME_VOICE_CONSULT_SYSTEM_PROMPT,
              toolsAllow: params.toolsAllow,
              toolBindings: params.toolBindings,
              deliver: false,
              abortSignal,
            },
            createNonExitingRuntime(),
          );
        } else {
          // Voice consults suppress verbose/reasoning output because the bridge needs a short,
          // speakable answer, not agent-run diagnostics or hidden reasoning artifacts.
          runPromise = params.agentRuntime.runEmbeddedAgent({
            sessionId,
            sessionKey: params.sessionKey,
            sessionTarget: {
              agentId,
              sessionId,
              sessionKey: params.sessionKey,
              storePath,
            },
            spawnedBy: sessionEntry.spawnedBy,
            sandboxSessionKey: resolveRealtimeVoiceAgentSandboxSessionKey(
              agentId,
              params.sessionKey,
            ),
            agentId,
            ...toolAuthorityOverlay,
            // ASR voice ingress has no trace/client-tool or privileged handoff capability.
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
            prompt: buildRealtimeVoiceAgentConsultPrompt({ ...params, transcript }),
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
      // Earlier input answers remain in history; this completion speaks for the current input.
      const currentInputPayloads = (result.payloads ?? []).filter(
        (payload) => getReplyPayloadMetadata(payload)?.precedingInputAnswer !== true,
      );
      const text = collectRealtimeVoiceAgentConsultVisibleText(currentInputPayloads);
      if (!text) {
        params.logger.warn(
          "[talk] agent consult produced no answer: agent returned no speakable text",
        );
        return { text: params.fallbackText ?? "I need a moment to verify that before answering." };
      }
      return { text };
    });
  } finally {
    params.abortSignal?.removeEventListener("abort", abortFromCaller);
    sessionWorkAdmission.release();
  }
}
