import { createHash, randomUUID } from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveSessionAgentIds,
} from "../../agents/agent-scope.js";
import { DEFAULT_PROVIDER } from "../../agents/defaults.js";
import {
  resolveEmbeddedCliBackendDispatchEligibility,
  resolveEmbeddedCliBackendDispatchEligibilityAsync,
} from "../../agents/embedded-agent-runner/cli-backend-dispatch-eligibility.js";
import { resolveAgentIdentity } from "../../agents/identity.js";
import { isMemoryImportRequest, memoryImportResult } from "../../agents/knowledge-scribe-scope.js";
import { resolveThinkingDefault } from "../../agents/model-selection.js";
import { buildThinkingCatalog } from "../../agents/model-thinking-default-core.js";
import {
  concretizeAgentRuntime,
  resolveEffectiveAgentRuntime,
} from "../../agents/thinking-runtime.js";
import { resolveAgentTimeoutMs } from "../../agents/timeout.js";
import { normalizeThinkLevel, resolveThinkingProfile } from "../../auto-reply/thinking.js";
import { getRuntimeConfig } from "../../config/config.js";
import * as session from "../../config/sessions/lifecycle.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  listSessionEntriesCore as listAccessorSessionEntries,
  listSessionEntriesReadOnly as listAccessorSessionEntriesReadOnly,
  loadSessionEntryReadOnly,
} from "../../config/sessions/session-accessor.js";
import { captureMemoryExactSessionReader } from "../../config/sessions/session-accessor.memory-exact-read.js";
import { retainPreparedSessionEntryPredicate } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { withSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../../gateway/message-action-turn-capability.js";
import {
  getSessionEntryAsync,
  getSessionEntryByIdAsync,
  toSessionAccessScope,
} from "../../plugin-sdk/session-store-runtime-internal.js";
import {
  listSessionEntriesAsync,
  listSessionEntriesByKeyAsync,
  withSessionEntriesAsync,
  patchSessionEntry,
  prepareSessionEntryPatch,
  updateSessionStoreEntry,
  upsertSessionEntry,
} from "../../plugin-sdk/session-store-runtime.js";
import {
  GatewayDrainingError,
  captureGatewayRootWorkAdmissionContinuationScope,
  runWithGatewayDetachedWorkContinuation,
  tryBeginGatewayIndependentRootWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import {
  beginSessionEffect,
  captureSessionTarget,
} from "../../sessions/session-controller.lifecycle.js";
import { createLazyRuntimeMethod, createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import { warnPluginSdkDeprecation } from "../sdk-deprecation.js";
import { getPluginRuntimeGatewayRequestScope } from "./gateway-request-scope.js";
import { resolveAgentCatalogCreateTarget } from "./runtime-agent-session-catalog.js";
import { createRuntimeSessionEntry } from "./runtime-agent-session-create.js";
import { ensurePluginAgentWorkspace } from "./runtime-agent-workspace.js";
import { defineCachedValue } from "./runtime-cache.js";
import { createRuntimeConfig } from "./runtime-config.js";
import { readToolPolicyCeilingOrigin } from "./tool-policy-ceiling.js";
import type { PluginRuntime } from "./types.js";

type RuntimeSession = PluginRuntime["agent"]["session"];
type RuntimeSessionStoreReadParams = Parameters<RuntimeSession["getSessionEntry"]>[0];

const loadEmbeddedAgentRuntime = createLazyRuntimeModule(
  () => import("./runtime-embedded-agent.runtime.js"),
);
const loadToolAvailabilityRuntime = createLazyRuntimeModule(
  () => import("../../agents/tool-availability-explanation.js"),
);
const loadAgentCommandRuntime = createLazyRuntimeModule(async () => {
  const [command, identity, admission] = await Promise.all([
    import("../../agents/agent-command.js"),
    import("../../agents/agent-command-execution-identity.js"),
    import("../../gateway/operator-admission.js"),
  ]);
  return { command, identity, admission };
});

function memoryImportSessionId(agentId: string | undefined, requestId: string | undefined) {
  if (!requestId) {
    return randomUUID();
  }
  const hex = createHash("sha256")
    .update(JSON.stringify(["knowledge-memory-import", normalizeAgentId(agentId), requestId]))
    .digest("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `a${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

function getSessionEntry(params: RuntimeSessionStoreReadParams): SessionEntry | undefined {
  warnPluginSdkDeprecation({
    family: "session-store",
    method: "runtime.agent.session.getSessionEntry",
    replacement: "runtime.agent.session.getSessionEntryAsync",
  });
  return loadSessionEntryReadOnly(toSessionAccessScope(params));
}

const listSessionEntries: RuntimeSession["listSessionEntries"] = (params = {}) => {
  warnPluginSdkDeprecation({
    family: "session-store",
    method: "runtime.agent.session.listSessionEntries",
    replacement: "runtime.agent.session.listSessionEntriesAsync",
  });
  const listEntries = params.readOnly
    ? listAccessorSessionEntriesReadOnly
    : listAccessorSessionEntries;
  return listEntries({
    projection: params.projection,
    ...(params.sessionKeys !== undefined ? { sessionKeys: params.sessionKeys } : {}),
    ...(params.includeParticipants !== undefined
      ? { includeParticipants: params.includeParticipants }
      : {}),
    ...(params.captureSource ? { captureSource: params.captureSource } : {}),
    ...(params.agentId !== undefined ? { agentId: params.agentId } : {}),
    ...(params.env !== undefined ? { env: params.env } : {}),
    ...(params.hydrateSkillPromptRefs !== undefined
      ? { hydrateSkillPromptRefs: params.hydrateSkillPromptRefs }
      : {}),
    ...(params.storePath !== undefined ? { storePath: params.storePath } : {}),
  });
};

async function runWithSessionWorkAdmission<T>(
  input: { storePath: string; sessionKey: string; signal?: AbortSignal },
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const params = { ...input };
  const { withSessionTurn } = await import("../../sessions/session-controller.admission.js");
  const memory = captureMemoryExactSessionReader(params, () => params.signal?.throwIfAborted());
  if (memory) {
    return admit(memory.read(params.sessionKey, "list"), () =>
      memory.read(params.sessionKey, "list"),
    );
  }
  return runAdmittedWork();

  async function runAdmittedWork(): Promise<T> {
    return withSessionEntryReadOnlyInWorker(
      {
        storePath: params.storePath,
        sessionKey: params.sessionKey,
        readConsistency: "latest",
      },
      () => params.signal?.throwIfAborted(),
      async (read, owner) => {
        if (!read.ok) {
          throw read.error;
        }
        const initialEntry = read.value;
        const retained = owner.source?.databaseIdentity
          ? retainPreparedSessionEntryPredicate({
              databaseIdentity: `file:${owner.source.databaseIdentity}`,
              sessionKey: owner.scope?.sessionKey ?? params.sessionKey,
              entry: initialEntry,
              matches: (before, after) =>
                before?.sessionId === after?.sessionId &&
                before?.lifecycleRevision === after?.lifecycleRevision,
            })
          : undefined;
        try {
          return await admit(initialEntry, () => {
            owner.assertCurrent();
            const current = retained?.readCurrent();
            if (retained && !current) {
              throw session.createSessionWorkStartChangedError(
                params.sessionKey,
                "session state changed",
              );
            }
            return current ? current.entry : initialEntry;
          });
        } finally {
          retained?.release();
        }
      },
    );
  }

  async function admit(
    initialEntry: SessionEntry | undefined,
    readCurrentEntry: () => SessionEntry | undefined,
  ): Promise<T> {
    const agentId = resolveSessionAgentIds({
      config: getRuntimeConfig(),
      sessionKey: params.sessionKey,
    }).sessionAgentId;
    const target = captureSessionTarget({
      storeScope: params.storePath,
      sessionKey: params.sessionKey,
      incarnation: initialEntry?.sessionId,
      agentId,
    });
    return await withSessionTurn(
      {
        target,
        sessionKey: params.sessionKey,
        sessionId: initialEntry?.sessionId,
        agentId,
        abortSignal: params.signal,
      },
      async (operation, turnSignal) => {
        const interruption = new AbortController();
        const signal = AbortSignal.any([turnSignal, interruption.signal]);
        const effect = await beginSessionEffect({
          producer: "plugin-agent",
          target,
          operation,
          agentId,
          signal,
          onInterrupt: (reason) =>
            interruption.abort(
              reason ?? new Error("Agent work interrupted by a session lifecycle change."),
            ),
          assertAllowed: () => {
            const currentEntry = readCurrentEntry();
            if (memory) {
              const change = initialEntry
                ? !currentEntry
                  ? "session removed"
                  : currentEntry.sessionId !== initialEntry.sessionId && "session replaced"
                : currentEntry && "session created";
              if (change) {
                throw session.createSessionWorkStartChangedError(params.sessionKey, change);
              }
            }
            const startError = session.resolveSessionWorkStartError(
              params.sessionKey,
              currentEntry,
            );
            if (startError) {
              throw new Error(startError);
            }
          },
        });
        try {
          return await effect.run(async () => await run(signal));
        } finally {
          effect.release();
        }
      },
    );
  }
}

function bindDiscordVoiceRead(
  opts: Parameters<PluginRuntime["agent"]["runCommandFromIngress"]>[0],
) {
  const { accountId, agentId, runContext, sessionId, sessionKey } = opts;
  const room = normalizeOptionalString(runContext?.channelContext?.chat?.voiceChannelId);
  const senderId = runContext?.senderId;
  if (!room || !senderId || !accountId || !agentId || !sessionKey) {
    return undefined;
  }
  const runId = opts.runId ?? randomUUID();
  const token = mintMessageActionTurnCapability({
    agentId,
    runId,
    sessionKey,
    sessionId,
    channelReadSource: {
      requesterAccountId: accountId,
      requesterSenderId: senderId,
      toolContext: { currentChannelProvider: "discord", currentChannelId: room },
    },
  });
  return {
    command: { runId, messageActionTurnCapability: token },
    [Symbol.dispose]: () => revokeMessageActionTurnCapability(token),
  };
}

export function createRuntimeAgent(
  config: PluginRuntime["config"] = createRuntimeConfig(),
): PluginRuntime["agent"] {
  const agentRuntime = {
    defaults: { model: "gpt-6-astra", provider: DEFAULT_PROVIDER },
    resolveAgentDir,
    resolveAgentWorkspaceDir,
    resolveAgentIdentity,
    resolveSessionCatalogCreateTarget: resolveAgentCatalogCreateTarget,
    resolveThinkingDefault,
    normalizeThinkingLevel: normalizeThinkLevel,
    resolveThinkingPolicy: (params) => {
      const cfg = getRuntimeConfig();
      const effectiveRuntime = params.agentRuntime
        ? concretizeAgentRuntime(params.agentRuntime)
        : params.provider && params.model
          ? resolveEffectiveAgentRuntime({
              cfg,
              provider: params.provider,
              modelId: params.model,
            })
          : undefined;
      const catalog =
        params.catalog ??
        buildThinkingCatalog({
          cfg: getRuntimeConfig(),
          provider: params.provider,
          model: params.model,
        });
      const profile = resolveThinkingProfile({
        ...params,
        agentRuntime: effectiveRuntime,
        catalog: params.catalog ?? (catalog.length > 0 ? catalog : undefined),
      });
      const policy: Omit<
        ReturnType<PluginRuntime["agent"]["resolveThinkingPolicy"]>,
        "defaultLevel"
      > = {
        levels: profile.levels.map(({ id, label }) => ({ id, label })),
      };
      return profile.defaultLevel ? { ...policy, defaultLevel: profile.defaultLevel } : policy;
    },
    resolveAgentTimeoutMs,
    resolveCliBackendDispatchEligibility: resolveEmbeddedCliBackendDispatchEligibility,
    resolveCliBackendDispatchEligibilityAsync: resolveEmbeddedCliBackendDispatchEligibilityAsync,
    ensureAgentWorkspace: ensurePluginAgentWorkspace,
  } satisfies Omit<
    PluginRuntime["agent"],
    "runCommandFromIngress" | "runEmbeddedAgent" | "session" | "explainToolAvailability"
  > &
    Partial<
      Pick<
        PluginRuntime["agent"],
        "runCommandFromIngress" | "runEmbeddedAgent" | "session" | "explainToolAvailability"
      >
    >;

  defineCachedValue(agentRuntime, "runCommandFromIngress", () =>
    createLazyRuntimeMethod(
      loadAgentCommandRuntime,
      ({ command, identity, admission }) =>
        async (
          opts: Parameters<PluginRuntime["agent"]["runCommandFromIngress"]>[0],
          runtime: Parameters<PluginRuntime["agent"]["runCommandFromIngress"]>[1],
        ) => {
          const channelTurn = opts.messageChannel !== undefined;
          const { pluginId, pluginOrigin, pluginTrustedOfficialInstall } =
            getPluginRuntimeGatewayRequestScope() ?? {};
          const memoryImport = opts.toolBindings?.knowledge_memory_import_progress;
          if (
            memoryImport !== undefined &&
            (pluginId !== "knowledge" ||
              pluginOrigin !== "bundled" ||
              channelTurn ||
              opts.deliver !== false ||
              !opts.agentId ||
              opts.sessionKey ||
              opts.sessionId ||
              !isMemoryImportRequest(memoryImport))
          ) {
            throw new Error("Memory imports require the bundled Knowledge service.");
          }
          const voice =
            pluginId === "discord" &&
            opts.messageChannel === "discord" &&
            opts.messageProvider === "discord-voice" &&
            opts.deliver === false;
          if (channelTurn && opts.senderIsOwner === true) {
            warnPluginSdkDeprecation({
              family: "ingress-owner-claim",
              method: "runCommandFromIngress({ senderIsOwner })",
              replacement: "runContext.senderId",
              pluginId,
              compatibility: "The host ignores the claim and decides owner from the sender.",
            });
          }
          return await runWithGatewayDetachedWorkContinuation(
            async () => {
              const cfg = channelTurn ? config.current({ clone: true }) : undefined;
              using read =
                voice && (pluginOrigin === "bundled" || pluginTrustedOfficialInstall)
                  ? bindDiscordVoiceRead(opts)
                  : undefined;
              const { toolPolicyCeilingSessionKey, ...ingressOpts } = opts;
              const toolPolicyCeilingOrigin = toolPolicyCeilingSessionKey
                ? await readToolPolicyCeilingOrigin(
                    config.current({ clone: true }),
                    toolPolicyCeilingSessionKey,
                  )
                : undefined;
              const execute = () =>
                command.agentCommandFromGatewayIngress(
                  {
                    ...identity.sanitizePublicAgentCommandIngressOpts(ingressOpts),
                    ...read?.command,
                    toolPolicyCeilingOrigin,
                    senderIsOwner: cfg
                      ? admission.readIngressSenderAdmission(cfg, {
                          ...opts,
                          senderId: opts.runContext?.senderId,
                        }).grant.owner
                      : memoryImport
                        ? admission.LOCAL_HOST.grant.owner
                        : opts.senderIsOwner === true,
                    ...(memoryImport
                      ? {
                          sessionId: memoryImportSessionId(opts.agentId, memoryImport.requestId),
                          runId: randomUUID(),
                          operatorDirectRoot: true,
                          inputProvenance: {
                            kind: "internal_system",
                            sourceTool: "plugin",
                            internalPluginId: "knowledge",
                          },
                          toolBindings: { knowledge_scribe: memoryImport.selection },
                        }
                      : { toolBindings: opts.toolBindings }),
                  },
                  runtime,
                  undefined,
                );
              let result: Awaited<ReturnType<typeof execute>>;
              if (memoryImport) {
                const runImport = () => memoryImportResult.run(memoryImport.onResult, execute);
                if (memoryImport.selection.sources.includes("sessions")) {
                  const { requestId } = memoryImport;
                  const { agentId } = opts;
                  if (
                    !requestId ||
                    !agentId ||
                    config.current().plugins?.entries?.knowledge?.config?.memoryImportId !==
                      requestId
                  ) {
                    throw new Error("Retry the history import from Memory settings.");
                  }
                  const { runWithMemoryHistoryImportAdmission } =
                    await import("../../gateway/server-methods/memory-provider.js");
                  result = await memoryImportResult.run(memoryImport.onResult, () =>
                    runWithMemoryHistoryImportAdmission(
                      {
                        requestId,
                        agentId,
                        signal: opts.abortSignal,
                      },
                      execute,
                    ),
                  );
                } else {
                  result = await runImport();
                }
              } else {
                result = await execute();
              }
              if (cfg && voice) {
                const { resolveDiscordVoiceReply } = await import("./discord-voice-reply.js");
                return resolveDiscordVoiceReply(result, cfg, opts.accountId);
              }
              return result;
            },
            `plugin:${pluginId ?? "unknown"}:run-command-from-ingress`,
            opts.abortSignal,
          );
        },
    ),
  );
  defineCachedValue(agentRuntime, "runEmbeddedAgent", () =>
    createLazyRuntimeMethod(loadEmbeddedAgentRuntime, (runtime) => runtime.runPluginEmbeddedAgent),
  );
  defineCachedValue(agentRuntime, "explainToolAvailability", () =>
    createLazyRuntimeMethod(
      loadToolAvailabilityRuntime,
      (runtime) =>
        async (params: Parameters<PluginRuntime["agent"]["explainToolAvailability"]>[0]) =>
          await runtime.explainToolAvailability({
            ...params,
            config: config.current({ clone: true }),
          }),
    ),
  );
  defineCachedValue(agentRuntime, "session", (): RuntimeSession => ({
    resolveStorePath: resolveSessionStorePathCore,
    createSessionEntry: createRuntimeSessionEntry,
    getSessionEntry,
    getSessionEntryAsync,
    getSessionEntryByIdAsync,
    listSessionEntries,
    listSessionEntriesAsync,
    listSessionEntriesByKeyAsync,
    withSessionEntriesAsync,
    createSessionEntryListReader: async (
      params: Parameters<RuntimeSession["createSessionEntryListReader"]>[0],
    ) =>
      (
        await import("../../config/sessions/session-entry-read-runtime.js")
      ).createSessionEntryListReader(params),
    patchSessionEntry,
    prepareSessionEntryPatch,
    upsertSessionEntry,
    runWithWorkAdmission: async (params, run) => {
      const admission =
        captureGatewayRootWorkAdmissionContinuationScope() ??
        tryBeginGatewayIndependentRootWorkAdmission(
          `plugin:${getPluginRuntimeGatewayRequestScope()?.pluginId ?? "unknown"}:session-work`,
          { detachedWork: true },
        );
      if (!admission) {
        throw new GatewayDrainingError();
      }
      return admission
        .run(() => runWithSessionWorkAdmission(params, run))
        .finally(admission.release);
    },
    updateSessionStoreEntry,
  }));

  return agentRuntime as PluginRuntime["agent"];
}
