import { parseStrictNonNegativeInteger } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveSessionStableReplyMode } from "../../auto-reply/reply/session-stable-reply-mode.js";
import {
  formatThinkingLevels,
  normalizeThinkLevel,
  normalizeVerboseLevel,
} from "../../auto-reply/thinking.js";
import { formatCliCommand } from "../../cli/command-format.js";
import { assertAgentInitializationCompleteInWorker } from "../../config/sessions/agent-initialization.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { prepareSessionDelegatedOperatorAuthority } from "../../gateway/session-delegated-operator-source.js";
import { createAbortError, racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { assertAgentRunLifecycleGenerationCurrent } from "../../infra/agent-events.js";
import { resolveAgentExplicitRecipientSession } from "../../infra/outbound/agent-delivery.js";
import { buildOutboundSessionContext } from "../../infra/outbound/session-context.js";
import { labelRuntimeContextText } from "../../llm/types.js";
import { resolvePluginMetadataSnapshotAsync } from "../../plugins/plugin-metadata-snapshot.js";
import {
  classifySessionKeyShape,
  isUnscopedSessionKeySentinel,
  normalizeAgentId,
  resolveAgentIdFromSessionKey,
  scopeLegacySessionKeyToAgent,
} from "../../routing/session-key.js";
import type { RuntimeEnv } from "../../runtime.js";
import {
  AGENT_HARNESS_MODEL_RUN_FORBIDDEN_MESSAGE,
  resolveAgentHarnessSessionContextError,
} from "../../sessions/agent-harness-session-key.js";
import { isInterSessionInputProvenance } from "../../sessions/input-provenance.js";
import {
  assertAgentDatabaseAdmitted,
  evaluateAgentDatabaseAdmissions,
  hasAgentDatabaseAdmissions,
  recordAgentDatabaseAdmissions,
} from "../../state/agent-database-admission.js";
import { waitForAgentDatabaseWriteAdmission } from "../../state/agent-database-preparation-context.js";
import { resolveUserPath } from "../../utils.js";
import { isDeliverableMessageChannel, resolveMessageChannel } from "../../utils/message-channel.js";
import { resolveAgentRuntimeConfig } from "../agent-runtime-config.js";
import { resolveAgentRunCwd } from "../agent-scope-config.js";
import {
  listAgentIds,
  resolveAgentDir,
  resolveSessionAgentId,
  resolveSessionAgentIds,
  resolveAgentWorkspaceDir,
} from "../agent-scope.js";
import { DEFAULT_PROVIDER } from "../defaults.js";
import { AgentHarnessPreflightError } from "../harness/errors.js";
import { resolveAcpPromptBody, resolveInternalEventTranscriptBody } from "../internal-events.js";
import { projectRuntimeContextFragments } from "../internal-runtime-context.js";
import { AGENT_LANE_SUBAGENT } from "../lanes.js";
import type { ModelManifestNormalizationContext } from "../model-ref-shared.js";
import { buildConfiguredModelCatalog, resolveConfiguredModelRef } from "../model-selection.js";
import { buildThinkingCatalog } from "../model-thinking-default-core.js";
import { assertParticipationRuntime } from "../participation-ceiling.js";
import type { PreparedModelRuntimePluginGeneration } from "../prepared-model-runtime.types.js";
import { isSyntheticSourceReplyTurn } from "../reply-completion.js";
import { normalizeSpawnedRunMetadata } from "../spawned-context.js";
import { resolveEffectiveAgentRuntime } from "../thinking-runtime.js";
import { resolveAgentTimeoutMs } from "../timeout.js";
import { ensureAgentWorkspace } from "../workspace.js";
import { acquireWorktreeRunLease, resolveWorktreeForPath } from "../worktrees/run-lease.js";
import { resolveSessionWorktree } from "../worktrees/session-lifecycle.js";
import { loadAcpManagerRuntime } from "./runtime-loaders.js";
import { resolveSession } from "./session.js";
import type { AgentCommandOpts } from "./types.js";

export type PreparedAgentCommandRuntimeContext = Readonly<{
  config: OpenClawConfig;
  pluginGeneration: PreparedModelRuntimePluginGeneration;
  nativeSubagentLaunch?: boolean;
  nativeRecoveryModel?: string;
}>;

export async function prepareAgentCommandExecution(
  opts: AgentCommandOpts,
  runtime: RuntimeEnv,
  runtimeContext?: PreparedAgentCommandRuntimeContext,
) {
  const {
    abortSignal,
    assertSourceCurrent,
    lifecycleGeneration: preparationLifecycleGeneration,
  } = opts;
  const isRawModelRun = opts.modelRun === true || opts.promptMode === "none";
  const message = opts.message ?? "";
  const hasImages = Boolean(
    opts.images?.some((image) => image.type === "image" && image.data.length > 0 && image.mimeType),
  );
  if (!message.trim() && !hasImages) {
    throw new Error("Message (--message) is required");
  }
  const rawExplicitSessionKey = opts.sessionKey?.trim();
  const requestedSessionId = opts.sessionId?.trim() || undefined;
  const rawTo = opts.to?.trim();
  const toSessionKey =
    !rawExplicitSessionKey && !requestedSessionId && classifySessionKeyShape(rawTo) === "agent"
      ? rawTo
      : undefined;
  const recipientChannel = resolveMessageChannel(opts.channel);
  const shouldResolveExplicitRecipientSession = Boolean(
    !rawExplicitSessionKey &&
    !requestedSessionId &&
    !toSessionKey &&
    opts.agentId?.trim() &&
    recipientChannel &&
    isDeliverableMessageChannel(recipientChannel) &&
    rawTo,
  );
  if (!opts.to && !requestedSessionId && !rawExplicitSessionKey && !opts.agentId) {
    throw new Error(
      "Pass --to <E.164>, --session-key, --session-id, or --agent to choose a session",
    );
  }

  const cfg = await (runtimeContext?.config ??
    resolveAgentRuntimeConfig(runtime, {
      runtimeTargetsChannelSecrets: opts.deliver === true,
      runtimeChannelSecretScope:
        opts.deliver !== true && shouldResolveExplicitRecipientSession && recipientChannel
          ? { channel: recipientChannel, accountId: opts.accountId }
          : undefined,
    }));
  const normalizedSpawned = normalizeSpawnedRunMetadata(opts);
  const agentIdOverrideRaw = opts.agentId?.trim();
  const agentIdOverride = agentIdOverrideRaw ? normalizeAgentId(agentIdOverrideRaw) : undefined;
  if (agentIdOverride) {
    const knownAgents = listAgentIds(cfg);
    if (!knownAgents.includes(agentIdOverride)) {
      throw new Error(
        `Unknown agent id "${agentIdOverrideRaw}". Use "${formatCliCommand("openclaw agents list")}" to see configured agents.`,
      );
    }
  }
  const shouldScopeDefaultAgentKey = Boolean(
    rawExplicitSessionKey &&
    !agentIdOverride &&
    classifySessionKeyShape(rawExplicitSessionKey) === "legacy_or_alias" &&
    !isUnscopedSessionKeySentinel(rawExplicitSessionKey),
  );
  let explicitSessionKey = toSessionKey ?? rawExplicitSessionKey;
  if (toSessionKey === undefined && !isUnscopedSessionKeySentinel(rawExplicitSessionKey)) {
    const unscopedOwnerAgentId =
      classifySessionKeyShape(rawExplicitSessionKey) === "legacy_or_alias" &&
      (agentIdOverride || shouldScopeDefaultAgentKey)
        ? resolveSessionAgentIds({
            config: cfg,
            agentId: agentIdOverride,
            sessionKey: rawExplicitSessionKey,
          }).sessionAgentId
        : undefined;
    explicitSessionKey = scopeLegacySessionKeyToAgent({
      agentId: unscopedOwnerAgentId ?? agentIdOverride,
      sessionKey: rawExplicitSessionKey,
      mainKey: cfg.session?.mainKey,
    });
  }
  if (explicitSessionKey && classifySessionKeyShape(explicitSessionKey) === "malformed_agent") {
    throw new Error(
      `Invalid --session-key "${explicitSessionKey}". Agent-prefixed session keys must use agent:<agent-id>:<session-key>.`,
    );
  }
  if (
    agentIdOverride &&
    explicitSessionKey &&
    classifySessionKeyShape(explicitSessionKey) === "agent"
  ) {
    const sessionAgentId = resolveAgentIdFromSessionKey(explicitSessionKey);
    if (sessionAgentId !== agentIdOverride) {
      throw new Error(
        `Agent id "${agentIdOverrideRaw}" does not match session key agent "${sessionAgentId}".`,
      );
    }
  }
  if (agentIdOverride || explicitSessionKey) {
    if (!hasAgentDatabaseAdmissions()) {
      recordAgentDatabaseAdmissions(await evaluateAgentDatabaseAdmissions(cfg));
    }
    const admissionAgentId =
      agentIdOverride ?? resolveSessionAgentId({ sessionKey: explicitSessionKey, config: cfg });
    await waitForAgentDatabaseWriteAdmission(admissionAgentId, { signal: abortSignal });
    assertAgentDatabaseAdmitted(admissionAgentId);
  }
  const agentCfg = cfg.agents?.defaults;

  const verboseOverride = normalizeVerboseLevel(opts.verbose);
  if (opts.verbose && !verboseOverride) {
    throw new Error('Invalid verbose level. Use "on", "full", or "off".');
  }
  if (opts.verboseOnce && !normalizeVerboseLevel(opts.verboseOnce)) {
    throw new Error('Invalid one-shot verbose level. Use "on", "full", or "off".');
  }

  const isSubagentLane = normalizeOptionalString(opts.lane) === AGENT_LANE_SUBAGENT;
  const hasExplicitTimeoutOption = opts.timeout !== undefined;
  const timeoutSecondsRaw = hasExplicitTimeoutOption
    ? (parseStrictNonNegativeInteger(opts.timeout) ?? Number.NaN)
    : isSubagentLane
      ? 0
      : undefined;
  if (Number.isNaN(timeoutSecondsRaw)) {
    throw new Error("--timeout must be a non-negative integer (seconds; 0 means no timeout)");
  }
  const timeoutMs = resolveAgentTimeoutMs({ cfg, overrideSeconds: timeoutSecondsRaw });
  const runTimeoutOverrideMs = hasExplicitTimeoutOption ? timeoutMs : undefined;

  const selectedCommandOpts = toSessionKey
    ? { ...opts, to: undefined, sessionKey: explicitSessionKey }
    : opts;
  const explicitRecipientSession =
    shouldResolveExplicitRecipientSession && agentIdOverride && recipientChannel && rawTo
      ? await resolveAgentExplicitRecipientSession({
          cfg,
          agentId: agentIdOverride,
          channel: recipientChannel,
          to: rawTo,
          accountId: selectedCommandOpts.accountId,
          threadId: selectedCommandOpts.threadId,
        })
      : undefined;
  if (explicitRecipientSession?.error) {
    throw explicitRecipientSession.error;
  }
  let commandOpts: AgentCommandOpts = explicitRecipientSession?.sessionKey
    ? {
        ...selectedCommandOpts,
        channel: explicitRecipientSession.channel,
        to: explicitRecipientSession.to,
        accountId: explicitRecipientSession.accountId,
        threadId: explicitRecipientSession.threadId,
      }
    : selectedCommandOpts;
  const assertInitialPreparationCurrent = () => {
    if (abortSignal?.aborted) {
      throw createAbortError("Operation aborted", { cause: abortSignal.reason });
    }
    assertSourceCurrent?.();
    if (preparationLifecycleGeneration !== undefined) {
      assertAgentRunLifecycleGenerationCurrent(preparationLifecycleGeneration);
    }
  };
  const sessionResolution = await resolveSession({
    cfg,
    to: commandOpts.to,
    sessionId: commandOpts.sessionId,
    sessionKey: explicitSessionKey ?? explicitRecipientSession?.sessionKey,
    agentId: agentIdOverride,
    signal: abortSignal,
    assertCurrent: assertInitialPreparationCurrent,
  });
  assertInitialPreparationCurrent();
  const {
    sessionId,
    sessionKey,
    sessionEntry: sessionEntryRaw,
    sessionAgentId,
    storePath,
    isNewSession,
    previousSessionId,
    automaticReset,
    persistedThinking,
    persistedVerbose,
  } = sessionResolution;
  const participation = await prepareSessionDelegatedOperatorAuthority({
    authority: commandOpts.operatorAuthority,
    agentId: sessionAgentId,
    entry: sessionEntryRaw,
    assertCurrent: assertInitialPreparationCurrent,
  });
  const assertPreparationCurrent = () => {
    assertInitialPreparationCurrent();
    participation?.authority.signal?.throwIfAborted();
  };
  try {
    if (participation) {
      const previousAssertion = commandOpts.assertSourceCurrent;
      const source = participation.authority;
      commandOpts = {
        ...commandOpts,
        operatorAuthority: source,
        assertSourceCurrent: () => {
          previousAssertion?.();
          source.signal?.throwIfAborted();
        },
        abortSignal: AbortSignal.any(
          [commandOpts.abortSignal, source.signal].filter((signal): signal is AbortSignal =>
            Boolean(signal),
          ),
        ),
        approvalReviewerDeviceId: undefined,
      };
    }
    await assertAgentInitializationCompleteInWorker(cfg, sessionAgentId, assertPreparationCurrent);
    const harnessSessionError = sessionKey
      ? resolveAgentHarnessSessionContextError(sessionKey, sessionEntryRaw)
      : undefined;
    if (harnessSessionError) {
      throw new Error(harnessSessionError);
    }
    if (isRawModelRun && sessionKey && sessionEntryRaw?.modelSelectionLocked === true) {
      throw new Error(AGENT_HARNESS_MODEL_RUN_FORBIDDEN_MESSAGE);
    }
    const sessionStore: Record<string, InternalSessionEntry> =
      sessionKey && sessionEntryRaw ? { [sessionKey]: sessionEntryRaw } : {};

    assertAgentDatabaseAdmitted(sessionAgentId);
    const outboundSession = buildOutboundSessionContext({
      cfg,
      agentId: sessionAgentId,
      sessionKey,
    });
    const agentWorkspaceDir = resolveAgentWorkspaceDir(cfg, sessionAgentId);
    const workspaceDirRaw = normalizedSpawned.workspaceDir ?? agentWorkspaceDir;
    const workspaceDir = resolveUserPath(workspaceDirRaw);
    const { getAcpSessionManager } = await loadAcpManagerRuntime();
    const acpManager = getAcpSessionManager();
    const assertAcpPreparationCurrent = () => {
      assertPreparationCurrent();
      assertAgentDatabaseAdmitted(sessionAgentId);
    };
    const resolveAcpSession = (key: string) =>
      acpManager.resolveSessionAsync({
        cfg,
        sessionKey: key,
        agentId: sessionAgentId,
        assertCurrent: assertAcpPreparationCurrent,
      });
    let acpResolution = sessionKey ? await resolveAcpSession(sessionKey) : null;
    assertAcpPreparationCurrent();
    const configuredAcpTarget =
      !isRawModelRun && sessionEntryRaw && acpResolution?.kind === "none"
        ? opts.configuredAcpTarget
        : undefined;
    const isAcpPlacedSession =
      configuredAcpTarget !== undefined ||
      (acpResolution !== null && acpResolution.kind !== "none");
    if (isAcpPlacedSession && runtimeContext?.nativeRecoveryModel) {
      throw new Error("Subagent recovery requires the original native runtime.");
    }
    if (isAcpPlacedSession) {
      if (commandOpts.bootstrapContextMode === "none") {
        throw new AgentHarnessPreflightError("ACP execution cannot guarantee workspace isolation.");
      }
      assertParticipationRuntime(commandOpts.operatorAuthority?.participationCeiling, "acp");
    }
    const cwd =
      normalizeOptionalString(opts.cwd) ??
      normalizeOptionalString(sessionEntryRaw?.spawnedCwd) ??
      (isAcpPlacedSession ? undefined : resolveAgentRunCwd(cfg, sessionAgentId));
    const agentDir = resolveAgentDir(cfg, sessionAgentId);
    const pluginsEnabled = cfg.plugins?.enabled !== false;
    const preparedMetadataSnapshot = runtimeContext?.pluginGeneration.pluginMetadataSnapshot;
    const manifestMetadataSnapshot = pluginsEnabled
      ? (preparedMetadataSnapshot ??
        (await resolvePluginMetadataSnapshotAsync({ config: cfg, env: process.env, workspaceDir })))
      : undefined;
    const modelManifestContext = {
      manifestPlugins: manifestMetadataSnapshot ?? [],
    } satisfies ModelManifestNormalizationContext;
    const configuredModel = resolveConfiguredModelRef({
      cfg,
      agentId: sessionAgentId,
      defaultProvider: DEFAULT_PROVIDER,
      allowPluginNormalization: pluginsEnabled,
      ...modelManifestContext,
    });
    const configuredThinkingCatalog = buildConfiguredModelCatalog({
      cfg,
      workspaceDir,
      ...modelManifestContext,
    });
    const configuredThinkingRuntime =
      configuredModel &&
      resolveEffectiveAgentRuntime({
        cfg,
        provider: configuredModel.provider,
        modelId: configuredModel.model,
        agentId: sessionAgentId,
        sessionKey,
        sessionEntry: sessionEntryRaw,
      });
    const sessionStableReplyMode = await resolveSessionStableReplyMode({
      cfg,
      metadataSnapshot: manifestMetadataSnapshot,
      ctx: { CommandAuthorized: false },
      sessionEntry: sessionEntryRaw,
      sessionAgentId,
      sessionKey,
    });
    commandOpts = {
      ...commandOpts,
      cliSessionBindingFacts: commandOpts.cliSessionBindingFacts ?? {
        sourceReplyDeliveryMode: sessionStableReplyMode,
      },
      ...(sessionEntryRaw &&
      isSyntheticSourceReplyTurn({
        inputProvenance: commandOpts.inputProvenance,
      })
        ? {
            sourceReplyDeliveryMode: commandOpts.sourceReplyDeliveryMode ?? sessionStableReplyMode,
          }
        : {}),
    };
    const formatThinkingLevelsHint = () =>
      formatThinkingLevels(
        configuredModel?.provider,
        configuredModel?.model,
        ", ",
        configuredModel &&
          buildThinkingCatalog({
            cfg,
            provider: configuredModel.provider,
            model: configuredModel.model,
          }),
        configuredThinkingRuntime,
      );
    const thinkOverride = normalizeThinkLevel(opts.thinking);
    const thinkOnce = normalizeThinkLevel(opts.thinkingOnce);
    if (opts.thinking && !thinkOverride) {
      throw new Error(`Invalid thinking level. Use one of: ${formatThinkingLevelsHint()}.`);
    }
    if (opts.thinkingOnce && !thinkOnce) {
      throw new Error(
        `Invalid one-shot thinking level. Use one of: ${formatThinkingLevelsHint()}.`,
      );
    }
    const resolvedCwd = cwd ? resolveUserPath(cwd) : undefined;
    const worktreeSource =
      sessionKey && sessionEntryRaw?.worktree
        ? await resolveSessionWorktree({
            binding: sessionEntryRaw.worktree,
            label: sessionEntryRaw.label ?? sessionEntryRaw.displayName,
            sessionKey,
            createdAt: sessionEntryRaw.createdAt,
            updatedAt: sessionEntryRaw.updatedAt,
            assertCurrent: assertPreparationCurrent,
            turn: true,
            restore: {
              signal: commandOpts.abortSignal,
              runId: commandOpts.runId?.trim() || sessionId,
            },
          }).then((prepared) => {
            if (prepared?.notice) {
              commandOpts = {
                ...commandOpts,
                runtimeContextFragments: [
                  ...(commandOpts.runtimeContextFragments ?? []),
                  { kind: "runtime-instruction", text: prepared.notice },
                ],
              };
            }
            return prepared ? { record: prepared.worktree, context: prepared.context } : undefined;
          })
        : await racePromiseWithAbortSignal(
            () =>
              resolveWorktreeForPath({
                sessionEntry: sessionEntryRaw,
                candidatePaths: [resolvedCwd ?? workspaceDir, workspaceDir],
              }),
            commandOpts.abortSignal,
          );
    const runLease = worktreeSource
      ? await acquireWorktreeRunLease(worktreeSource.record.id, { source: worktreeSource })
      : undefined;
    try {
      const { resolveAcpAgentWorkspaceProvisioningForTurn } =
        await import("../acp-workspace-provisioning.js");
      const workspaceProvisioning = await resolveAcpAgentWorkspaceProvisioningForTurn({
        cfg,
        agentId: sessionAgentId,
        workspaceDir: agentWorkspaceDir,
        cwd: resolvedCwd,
        sessionKey: sessionKey ?? undefined,
        sessionEntry: sessionEntryRaw ?? undefined,
      });
      await ensureAgentWorkspace({
        dir: agentWorkspaceDir,
        ensureBootstrapFiles:
          !agentCfg?.skipBootstrap &&
          !opts.deferWorkspaceBootstrap &&
          !opts.oneShotCliRun &&
          !isSubagentLane &&
          !isInterSessionInputProvenance(opts.inputProvenance),
        skipOptionalBootstrapFiles: agentCfg?.skipOptionalBootstrapFiles,
        provisioning: workspaceProvisioning,
        guard: { assertHost: assertAcpPreparationCurrent },
      });
      const runId = opts.runId?.trim() || sessionId;
      let promptMessage = message;
      if (!isRawModelRun && (message.includes("$") || message.trimStart().startsWith("/"))) {
        const {
          expandExplicitSkillReferences,
          hasSkillReferenceCandidate,
          prepareSkillCommandsForWorkspace,
          resolveEffectiveAgentSkillFilter,
        } = await import("../../skills/discovery/chat-commands.runtime.js");
        const hasExplicitSkillCandidate =
          message.trimStart().startsWith("/") || hasSkillReferenceCandidate(message);
        if (hasExplicitSkillCandidate) {
          const skillFilter = resolveEffectiveAgentSkillFilter(cfg, sessionAgentId);
          const commandParams = {
            workspaceDir,
            cfg,
            agentId: sessionAgentId,
            sessionEntry: sessionEntryRaw,
            sessionKey,
            ...(preparedMetadataSnapshot
              ? { pluginMetadataSnapshot: preparedMetadataSnapshot }
              : {}),
            ...(skillFilter ? { skillFilter } : {}),
          };
          const lifecycleGeneration = opts.lifecycleGeneration;
          const assertCurrent =
            lifecycleGeneration !== undefined
              ? () => assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration)
              : undefined;
          const skillCommands = await prepareSkillCommandsForWorkspace(
            commandParams,
            assertCurrent,
          );
          const allSkillCommands = skillFilter
            ? await prepareSkillCommandsForWorkspace(
                { ...commandParams, includeAllowlistHidden: true },
                assertCurrent,
              )
            : skillCommands;
          const expansion = expandExplicitSkillReferences({
            text: message,
            skillCommands,
            allSkillCommands,
          });
          if (expansion.error) {
            throw new Error(expansion.error);
          }
          promptMessage = expansion.body;
        }
      }
      if (configuredAcpTarget && sessionKey) {
        const { ensureConfiguredAcpSession } =
          await import("../../acp/persistent-bindings.lifecycle.js");
        const placed = await ensureConfiguredAcpSession({
          assertActive: assertAcpPreparationCurrent,
          cfg,
          sessionKey,
          spec: resolvedCwd ? { ...configuredAcpTarget, cwd: resolvedCwd } : configuredAcpTarget,
        });
        if (!placed.ok) {
          throw new Error(placed.error);
        }
        acpResolution = await resolveAcpSession(sessionKey);
        assertAcpPreparationCurrent();
      }
      const acpRuntimeContext = projectRuntimeContextFragments(
        commandOpts.runtimeContextFragments ?? [],
      );
      const body =
        !isRawModelRun && acpResolution?.kind === "ready"
          ? [
              acpRuntimeContext ? labelRuntimeContextText(acpRuntimeContext) : "",
              resolveAcpPromptBody(promptMessage, opts.internalEvents, opts.inputProvenance),
            ]
              .filter(Boolean)
              .join("\n\n")
          : promptMessage;
      const transcriptBody =
        opts.transcriptMessage ??
        resolveInternalEventTranscriptBody(message, opts.internalEvents, opts.inputProvenance);

      return {
        opts: commandOpts,
        body,
        transcriptBody,
        cfg,
        configuredThinkingCatalog,
        normalizedSpawned,
        agentCfg,
        thinkOverride,
        thinkOnce,
        verboseOverride,
        timeoutMs,
        runTimeoutOverrideMs,
        sessionId,
        sessionKey,
        sessionEntry: sessionEntryRaw,
        sessionStore,
        storePath,
        isNewSession,
        previousSessionId,
        ...(automaticReset ? { automaticReset } : {}),
        persistedThinking,
        persistedVerbose,
        sessionAgentId,
        outboundSession,
        workspaceDir,
        cwd: resolvedCwd,
        agentDir,
        pluginsEnabled,
        manifestMetadataSnapshot,
        ...(runtimeContext ? { commandRuntimeContext: runtimeContext } : {}),
        modelManifestContext,
        runId,
        isSubagentLane,
        acpManager,
        acpResolution,
        runLease,
        releaseParticipation: participation?.release,
      };
    } catch (error) {
      await runLease?.release();
      throw error;
    }
  } catch (error) {
    participation?.release();
    throw error;
  }
}

export type PreparedAgentCommandExecution = Awaited<
  ReturnType<typeof prepareAgentCommandExecution>
>;
