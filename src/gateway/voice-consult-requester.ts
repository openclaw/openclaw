import { readAcpSessionMetaForEntries } from "../acp/runtime/session-meta-readonly.js";
import {
  assertAdmittedRunOperatorAuthority,
  createAdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { prepareCommandModelCatalog } from "../agents/command/model-selection-catalog.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { resolveRunEntryCandidateRoute } from "../agents/embedded-agent-runner/run-entry-runtime.js";
import { assertModelSupportsChat } from "../agents/failover/error.js";
import {
  assertWorkspaceIsolatedHarness,
  resolveAgentHarnessSelectionDecision,
} from "../agents/harness/selection-decision.js";
import { findModelInCatalog } from "../agents/model-catalog-lookup.js";
import { resolveNativeCommandAuthRoute } from "../agents/model-native-command-auth.js";
import { resolveSessionRuntimeOverrideForProvider } from "../agents/session-runtime-compat.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { resolveSessionWorkStartBlock } from "../config/sessions/session-work-start.js";
import { getGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import {
  getInProcessGatewayRequestContext,
  getPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { isModelSelectionLocked } from "../sessions/model-overrides.js";
import { resolveSessionDispatchKind } from "../sessions/session-key-utils.js";
import { isIncognitoSessionKey } from "../shared/incognito-session-key.js";
import { admitOperatorTurnModel, decideTurnGrant } from "./operator-admission.js";
import { captureAmbientGatewayOperatorAuthority } from "./operator-invocation-authority.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import { restoreGatewayQueuedOperatorRecovery } from "./operator-run-recovery.js";
import { resolveEffectiveSessionModelRef } from "./session-utils-model-selection.js";
import { voiceConsultScope } from "./voice-consult-scope.js";

type Target = {
  responseModel?: { provider: string; model: string };
  agentId: string;
  sessionKey: string;
  sessionId: string;
  storePath: string;
};
const unavailable = () =>
  new Error("Voice consult requires an available requesting chat and its authorized operator.");

export async function captureVoiceConsultRequesterV1(target: Target) {
  const { agentId, sessionKey, sessionId, storePath } = target;
  const scope = getPluginRuntimeGatewayRequestScope();
  if (scope?.pluginId !== "voice-call" || scope.pluginOrigin !== "bundled") {
    throw unavailable();
  }
  const caller = getGatewayToolCallerIdentity();
  if (
    !sessionId ||
    caller?.sessionKey !== sessionKey ||
    caller.agentId !== agentId ||
    isIncognitoSessionKey(sessionKey)
  ) {
    throw unavailable();
  }
  const resolve = caller.gatewayContextResolver ?? scope.resolveGatewayContext;
  if (!resolve) {
    throw unavailable();
  }
  const captured = await captureAmbientGatewayOperatorAuthority({
    missingBindingError: unavailable,
  });
  try {
    const source = captureQueuedOperatorRecoverySource(captured.authority);
    if (!captured.authority?.grant.owner || !source || source.kind === "unavailable") {
      throw unavailable();
    }
    const read = async () => {
      const entry = await readSessionEntryReadOnlyInWorker({
        agentId,
        storePath,
        sessionKey,
        readConsistency: "latest",
      });
      if (
        !entry ||
        entry.incognito ||
        resolveSessionDispatchKind(sessionKey, entry) === "acp" ||
        isModelSelectionLocked(entry) ||
        resolveSessionWorkStartBlock(sessionKey, entry, { expectedSessionId: sessionId })
      ) {
        throw unavailable();
      }
      return entry;
    };
    const revision = (await read()).lifecycleRevision;
    async function admit<T>(
      assertCurrent: () => void,
      work: (selection: { provider: string; model: string }) => Promise<T>,
      model?: { provider: string; model: string },
    ): Promise<T> {
      assertCurrent();
      const context = getInProcessGatewayRequestContext(resolve);
      if (!context) {
        throw unavailable();
      }
      const admitted = await restoreGatewayQueuedOperatorRecovery({
        source,
        agentId,
        session: { agentId, sessionKey },
        context,
        assertCurrent: () => {
          if (resolve?.() !== context) {
            throw unavailable();
          }
        },
      });
      try {
        const entry = await read();
        if (!admitted.authority.grant.owner || entry.lifecycleRevision !== revision) {
          throw unavailable();
        }
        const [acp] = await readAcpSessionMetaForEntries(
          { entries: [{ agentId, sessionKey, entry }] },
          { current: true },
        );
        if (acp) {
          throw unavailable();
        }
        assertAdmittedRunOperatorAuthority(admitted.authority);
        const metadataSnapshot = getGatewayPluginMetadataSnapshot();
        const { visibilityPolicy: visibility, modelCatalog } = prepareCommandModelCatalog({
          cfg: admitted.config,
          agentId,
          sessionEntry: entry,
          hasExplicitRunOverride: Boolean(model),
          metadataSnapshot,
          pluginsEnabled: admitted.config.plugins?.enabled !== false,
          workspaceDir: resolveAgentWorkspaceDir(admitted.config, agentId),
          defaultProvider: DEFAULT_PROVIDER,
          defaultModel: undefined,
          modelManifestContext: { manifestPlugins: metadataSnapshot ?? [] },
        });
        const selected =
          model ??
          resolveEffectiveSessionModelRef({ cfg: admitted.config, entry, agentId, sessionKey });
        if (!selected || !visibility.allows(selected)) {
          throw unavailable();
        }
        assertModelSupportsChat(
          findModelInCatalog(modelCatalog, selected.provider, selected.model)?.inference?.chat,
          selected,
        );
        admitOperatorTurnModel(admitted.authority, selected);
        const route = { config: admitted.config, agentId, provider: selected.provider };
        if (
          resolveNativeCommandAuthRoute({
            ...route,
            modelId: selected.model,
            metadataSnapshot,
            workspaceDir: resolveAgentWorkspaceDir(admitted.config, agentId),
          })
        ) {
          throw new Error("Requester consults cannot use native-command authentication.");
        }
        const sessionRuntimeOverride = resolveSessionRuntimeOverrideForProvider({
          provider: selected.provider,
          entry,
          cfg: admitted.config,
        });
        if (
          resolveRunEntryCandidateRoute({
            ...route,
            model: selected.model,
            sessionRuntimeOverride,
            authProfileId: entry.authProfileOverride,
          }).kind === "cli"
        ) {
          throw new Error("Requester consults cannot use standalone CLI runtimes.");
        }
        const selection = resolveAgentHarnessSelectionDecision({
          ...route,
          modelId: selected.model,
          sessionKey,
          agentHarnessRuntimeOverride: sessionRuntimeOverride,
        });
        assertWorkspaceIsolatedHarness(selection);
        if (
          !selection.builtIn &&
          !selection.harness.routeSupport?.supportsPrivateWorkspace?.(admitted.config)
        ) {
          throw new Error(
            "Requester consults require a private, agent-managed local Codex app-server home.",
          );
        }
        const guest = createAdmittedRunOperatorAuthority({
          ...admitted.authority,
          scopes: [],
          grant: decideTurnGrant([]),
          localOwner: undefined,
          channelOwner: undefined,
          channelRecoverySource: undefined,
          recoverySnapshot: undefined,
        });
        const policyKey =
          entry.sandbox === "required" ? sessionKey : `agent:${agentId}:voice:guest:${sessionId}`;
        const tools = ["web_search", "web_fetch", "voice_call"];
        assertCurrent();
        const result = await voiceConsultScope.run(
          { agentId, sessionKey, sessionId, authority: guest, policyKey, tools },
          () => work(selected),
        );
        assertAdmittedRunOperatorAuthority(admitted.authority);
        return result;
      } finally {
        admitted.release();
      }
    }
    await admit(
      () => captured.assertInvocationCurrent?.(),
      async () => undefined,
      target.responseModel,
    );
    let isCallCurrent: (() => boolean) | undefined;
    const assertCallCurrent = () => {
      if (!isCallCurrent?.()) {
        throw unavailable();
      }
    };
    return {
      sessionId,
      sessionKey,
      lifecycleRevision: revision ?? null,
      bindCall(check: () => boolean) {
        if (isCallCurrent) {
          throw unavailable();
        }
        isCallCurrent = check;
      },
      run<T>(
        work: (selection: { provider: string; model: string }) => Promise<T>,
        model?: { provider: string; model: string },
      ) {
        return admit(assertCallCurrent, work, model);
      },
    };
  } finally {
    captured.release?.();
  }
}
