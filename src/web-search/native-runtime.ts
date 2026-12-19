import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { tempWorkspace } from "@openclaw/fs-safe/temp";
import { clampPositiveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import { resolveAgentDir } from "../agents/agent-scope-config.js";
import type { HookContext } from "../agents/agent-tools.before-tool-call.js";
import { resolveSessionAuthProfilePreference } from "../agents/auth-profiles/selection-preference.js";
import { resolveCliBackendConfig } from "../agents/cli-backends.js";
import { readCliExecutionAuthSelection } from "../agents/cli-execution-auth.js";
import {
  CLI_STREAM_JSON_OUTPUT_LIMITS,
  streamJsonOutputLimitErrorText,
} from "../agents/cli-output-stream-limits.js";
import { resolveCliNativeWebSearchEnabled } from "../agents/cli-runner/bundle-mcp.js";
import { resolveBundledCliBackendAuthPolicy } from "../agents/cli-runner/cli-backend-auth-policy.js";
import { resolveRunEntryCliRuntime } from "../agents/embedded-agent-runner/run-entry-runtime.js";
import type { ModelRef } from "../agents/model-ref-shared.js";
import { resolveSessionModelRef } from "../agents/session-model-ref.js";
import { resolveSessionRuntimeOverrideForProvider } from "../agents/session-runtime-compat.js";
import { resolveEffectiveAgentRuntime } from "../agents/thinking-runtime.js";
import { isTrustedToolExecutionPreflightError } from "../agents/tool-execution-error.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { resolveSearchTimeoutSeconds } from "../agents/tools/web-search-provider-common.js";
import { resolveSessionAuthProfileOverrideSource } from "../config/sessions/auth-profile-override-provenance.js";
import { getCliSessionBinding } from "../config/sessions/cli-session-binding.js";
import { captureSessionEntrySourceAssertion } from "../config/sessions/session-entry-source-authority.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { admitOperatorAgent, admitOperatorSessionTarget } from "../gateway/operator-admission.js";
import { captureAmbientGatewayOperatorAuthority } from "../gateway/operator-invocation-authority.js";
import { readOperatorToolGatewayAuthority } from "../gateway/operator-tool-gateway-authority.js";
import { withGatewaySessionEntryReadOnly } from "../gateway/session-utils-read-lifetime.js";
import type { loadGatewaySessionEntryReadOnlyInWorker } from "../gateway/session-utils-store-worker.js";
import {
  createExecRequestOwner,
  retainExecRequestProcess,
  withExecRequestTurn,
} from "../infra/exec-request-context.js";
import { withGuardedFetchRequestAuthority } from "../infra/net/fetch-request-authority.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { resolvePluginContributionOwners } from "../plugins/plugin-registry-contributions.js";
import {
  getInProcessGatewayRequestContext,
  getPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { buildTimeoutAbortSignal } from "../utils/fetch-timeout.js";
import { WebSearchProviderError } from "./runtime-error.js";

export function resolveNativeWebSearchSelection(params: {
  config: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  sessionEntry?: SessionEntry;
  model?: ModelRef;
}) {
  const { config, agentId, sessionKey, sessionEntry } = params;
  if (config.tools?.web?.search?.provider?.trim()) {
    return undefined;
  }
  const model = params.model ?? resolveSessionModelRef(config, sessionEntry, agentId);
  if (!model) {
    return undefined;
  }
  const runtime = resolveEffectiveAgentRuntime({
    cfg: config,
    agentId,
    sessionKey,
    provider: model.provider,
    modelId: model.model,
    sessionEntry,
    mode: "execution",
  });
  const route = resolveRunEntryCliRuntime({
    config,
    agentId,
    ...model,
    authProfileId: sessionEntry?.authProfileOverride,
    sessionRuntimeOverride:
      resolveSessionRuntimeOverrideForProvider({
        cfg: config,
        provider: model.provider,
        entry: sessionEntry,
      }) ?? (runtime !== "openclaw" ? runtime : undefined),
    pinnedHarnessId: sessionEntry?.agentHarnessId,
  });
  if (!route.useCliExecution || route.cliExecutionProvider !== "claude-cli") {
    return undefined;
  }
  const backend = resolveCliBackendConfig(route.cliExecutionProvider, config, { agentId });
  if (!backend || backend.pluginId !== "anthropic") {
    throw new Error("The selected Claude CLI runtime is unavailable from its Anthropic owner.");
  }
  const enabled = resolveCliNativeWebSearchEnabled(
    { config, toolOverrides: sessionEntry?.toolOverrides },
    backend,
  );
  const nativeTools = (backend.resolveManagedNativeTools?.({ config, agentId }) ?? []).filter(
    (name) => backend.projectNativeToolAuthority?.([name]).includes("web_search"),
  );
  if (!enabled || !nativeTools.length) {
    return undefined;
  }
  if (!backend.parseNativeWebSearchResults) {
    throw new Error("The selected native search backend cannot decode its source receipts.");
  }
  const profile = resolveSessionAuthProfilePreference({
    cfg: config,
    agentId,
    provider: model.provider,
    modelId: model.model,
    sessionProfileId: sessionEntry?.authProfileOverride,
    sessionProfileSource: resolveSessionAuthProfileOverrideSource(sessionEntry),
  });
  return {
    config,
    agentId,
    sessionKey,
    entry: sessionEntry,
    model,
    backend,
    authProfileId: profile?.source === "user" ? profile.profileId : undefined,
  };
}

export type NativeWebSearchPreparation = {
  selection: NonNullable<ReturnType<typeof resolveNativeWebSearchSelection>>;
  preparedSession?: Awaited<ReturnType<typeof loadGatewaySessionEntryReadOnlyInWorker>>;
};

export async function runNativeWebSearch(params: {
  prompt: string;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  prepared: NativeWebSearchPreparation;
  hookContext?: HookContext;
}) {
  const caller = getGatewayToolCallerIdentity();
  const hookContext = params.hookContext;
  if (
    !caller?.agentId ||
    !caller.sessionKey ||
    !hookContext ||
    hookContext.agentId !== caller.agentId ||
    hookContext.sessionKey !== caller.sessionKey
  ) {
    throw new Error("Native web search requires its standard session tool execution context.");
  }
  const { agentId, sessionKey } = caller;
  const prepared = params.prepared;
  if (
    prepared.selection.agentId !== agentId ||
    prepared.selection.sessionKey !== sessionKey ||
    (prepared.preparedSession &&
      (prepared.preparedSession.agentId !== agentId ||
        prepared.preparedSession.canonicalKey !== sessionKey))
  ) {
    throw new Error("Native web search cannot borrow another session's prepared selection.");
  }
  const config = prepared.selection.config;
  const context = getInProcessGatewayRequestContext(caller.gatewayContextResolver);
  if (!context) {
    throw new Error("Native web search requires its current Gateway binding.");
  }
  const captured = await captureAmbientGatewayOperatorAuthority({
    missingBindingError: () =>
      new Error("Native web search requires its current operator binding."),
    retainInherited: true,
  });
  await using resources = new AsyncDisposableStack();
  if (captured.release) {
    resources.defer(captured.release);
  }
  admitOperatorAgent(captured.authority, agentId);
  const revoked = new AbortController();
  const signal = AbortSignal.any(
    [
      params.signal,
      captured.authority?.signal,
      getPluginRuntimeGatewayRequestScope()?.signal,
      readOperatorToolGatewayAuthority()?.signal,
      ...(caller.approvalSignals ?? []),
      revoked.signal,
    ].filter((value): value is AbortSignal => value !== undefined),
  );
  const assertCallerCurrent = () => {
    signal.throwIfAborted();
    captured.assertInvocationCurrent?.();
    params.assertCurrent?.();
    caller.assertToolAllowed?.("web_search");
  };
  return await withGatewaySessionEntryReadOnly(
    {
      cfg: config,
      key: sessionKey,
      agentId,
      assertActive: assertCallerCurrent,
      prepared: prepared.preparedSession,
    },
    async (loaded, assertReadCurrent) => {
      const entry = prepared.selection.entry ?? loaded.entry;
      const selected = prepared.selection;
      const decode = selected.backend.parseNativeWebSearchResults;
      if (!entry || caller.sessionEventSettings?.toolOverrides?.webSearch === false) {
        throw new Error("Native web search is not enabled for the current session selection.");
      }
      if (
        !decode ||
        !resolvePluginContributionOwners({
          config,
          contribution: "cliBackends",
          matches: selected.backend.id,
        }).includes(selected.backend.pluginId ?? "")
      ) {
        throw new Error("Native search requires its enabled CLI backend owner.");
      }
      if (hookContext.sessionId !== undefined && hookContext.sessionId !== entry.sessionId) {
        throw new Error("Native web search requires its original session tool caller.");
      }
      admitOperatorSessionTarget(captured.authority, { agentId, sessionKey, entry });
      const source = await captureSessionEntrySourceAssertion({
        scope: { agentId, sessionKey, storePath: loaded.storePath },
        readSource: loaded.capturedReadSource,
        expected: entry,
        fields: [
          "sessionId",
          "lifecycleRevision",
          "toolOverrides",
          "permissionMode",
          "sandbox",
          "sandboxMode",
          "nativeRuntimeConsent",
          "execHost",
          "execNode",
          "contextWindow",
          "providerOverride",
          "modelOverride",
          "modelOverrideSource",
          "agentRuntimeOverride",
          "agentHarnessId",
          "modelSelectionLocked",
          "authProfileOverride",
          "authProfileOverrideSource",
          "authProfileOverrideCompactionCount",
        ],
        assertCurrent: assertCallerCurrent,
        assertHostCurrent: assertCallerCurrent,
        refuse: () => {
          throw new Error("Session search policy changed; retry the request.");
        },
      }).prepareSessionSource();
      if (source.release) {
        resources.defer(source.release);
      }
      const placement = await context.workerSessionPlacementService?.prepareSessionPlacement?.(
        entry.sessionId,
      );
      if (context.workerSessionPlacementService && !placement) {
        throw new Error("Native web search cannot verify this session's execution placement.");
      }
      if (placement) {
        resources.defer(placement.release);
      }
      const assertCurrent = () => {
        assertCallerCurrent();
        assertReadCurrent();
        source.assertCurrent();
        const currentPlacement = placement?.current();
        if (currentPlacement && currentPlacement.state !== "local") {
          throw new Error(
            "Native web search is not verified for this session's remote placement; Gateway-local execution is refused.",
          );
        }
      };
      assertCurrent();
      const sessionBinding = getCliSessionBinding(entry, selected.backend.id);
      const expectedProfileId =
        selected.authProfileId ??
        (sessionBinding
          ? (sessionBinding.authProfileId ??
            resolveBundledCliBackendAuthPolicy(selected.backend.id)?.nativeAuthProfileIds?.[0])
          : selected.backend.defaultAuthProfileId);
      const auth = expectedProfileId
        ? await readCliExecutionAuthSelection({
            config,
            agentDir: resolveAgentDir(config, agentId),
            cliExecutionProvider: selected.backend.id,
            authProfileProvider: selected.model.provider,
            selected: { authProfileId: expectedProfileId, authProfileIdSource: "user" },
            sessionBinding,
          })
        : undefined;
      resources.defer(
        sessionChanges.subscribeProjection(
          AsyncLocalStorage.bind(() => {
            try {
              assertCurrent();
            } catch (error) {
              revoked.abort(error);
            }
          }),
        ),
      );
      assertCurrent();
      const execOwner = createExecRequestOwner({
        agentId,
        sessionKey,
        sessionId: entry.sessionId,
        storePath: loaded.storePath,
        sessionAction: true,
        initiatingPersonalOperator: captured.authority,
      });
      const executionSignal = AbortSignal.any([signal, execOwner.signal]);
      return withExecRequestTurn(
        { identity: execOwner.identity, owners: [execOwner], abortSignal: executionSignal },
        async () => {
          const execution = withGuardedFetchRequestAuthority(
            () => {
              executionSignal.throwIfAborted();
              assertCurrent();
            },
            async () => {
              executionSignal.throwIfAborted();
              assertCurrent();
              const timeoutMs = clampPositiveTimerTimeoutMs(
                resolveSearchTimeoutSeconds(config.tools?.web?.search) * 1000,
              );
              if (timeoutMs === undefined) {
                throw new Error("Native web search requires a positive execution timeout.");
              }
              const controller = new AbortController();
              const deadline = buildTimeoutAbortSignal({
                timeoutMs,
                signal: executionSignal,
                logTimeout: false,
              });
              const runSignal = AbortSignal.any([
                deadline.signal ?? executionSignal,
                controller.signal,
              ]);
              const assertRunCurrent = AsyncLocalStorage.bind(() => {
                try {
                  runSignal.throwIfAborted();
                  assertCurrent();
                  runSignal.throwIfAborted();
                } catch (error) {
                  controller.abort(error);
                  throw error;
                }
              });
              let workspace: Awaited<ReturnType<typeof tempWorkspace>> | undefined;
              let admission: ReturnType<typeof prepareSystemAgentRunAdmission> | undefined;
              const records: Record<string, unknown>[] = [];
              let rawChars = 0;
              const errors: unknown[] = [];
              try {
                assertRunCurrent();
                workspace = await tempWorkspace({
                  rootDir: resolvePreferredOpenClawTmpDir(),
                  prefix: "openclaw-native-web-search-",
                });
                assertRunCurrent();
                const runId = randomUUID();
                admission = prepareSystemAgentRunAdmission(
                  config,
                  runId,
                  agentId,
                  "native-web-search",
                  assertRunCurrent,
                  captured.authority,
                );
                const { runCliAgent } = await import("../agents/cli-runner.runtime.js");
                assertRunCurrent();
                await runCliAgent({
                  preparedRunAdmission: admission,
                  runId,
                  config,
                  agentId,
                  agentDir: resolveAgentDir(config, agentId),
                  sessionKey,
                  sessionId: entry.sessionId,
                  sessionEntry: entry,
                  storePath: loaded.storePath,
                  sessionFile: path.join(workspace.dir, "session.json"),
                  workspaceDir: workspace.dir,
                  cwd: workspace.dir,
                  provider: selected.backend.id,
                  modelProvider: selected.model.provider,
                  requesterModel: selected.model,
                  model: selected.model.model,
                  contextWindow: entry.contextWindow,
                  authProfileId: auth?.selection?.profileId,
                  requesterOrigin: caller.requesterOrigin,
                  runtimePolicySessionKey: caller.runtimePolicySessionKey,
                  toolOverrides: entry.toolOverrides,
                  prompt: params.prompt,
                  promptOrigin: "host",
                  executionMode: "agent",
                  controlOperation: "web-search",
                  nativeSearch: {
                    hookContext,
                    nativeRun: caller.operationalRunInstance,
                    observeRecord: (record, serializedChars) => {
                      assertRunCurrent();
                      rawChars += serializedChars;
                      if (rawChars > CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnRawChars) {
                        throw new Error(
                          streamJsonOutputLimitErrorText(
                            "raw",
                            CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnRawChars,
                          ),
                        );
                      }
                      if (records.length >= CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnLines) {
                        throw new Error(
                          streamJsonOutputLimitErrorText(
                            "lines",
                            CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnLines,
                          ),
                        );
                      }
                      records.push(record);
                    },
                  },
                  abortSignal: runSignal,
                  assertCurrent: assertRunCurrent,
                  timeoutMs,
                });
                assertRunCurrent();
              } catch (error) {
                errors.push(error);
              } finally {
                controller.abort(new Error("Native web search is no longer active."));
                try {
                  await workspace?.cleanup();
                } catch (error) {
                  errors.push(error);
                } finally {
                  admission?.close();
                  deadline.cleanup();
                }
              }
              if (errors.length === 1) {
                throw errors[0];
              }
              if (errors.length > 1) {
                throw new AggregateError(
                  errors,
                  "Native web search failed and cleanup also failed.",
                  {
                    cause: errors[0],
                  },
                );
              }
              (deadline.signal ?? executionSignal).throwIfAborted();
              executionSignal.throwIfAborted();
              assertCurrent();
              const results = decode.call(selected.backend, records);
              assertCurrent();
              return results;
            },
          ).catch((error: unknown) => {
            executionSignal.throwIfAborted();
            assertCurrent();
            if (isTrustedToolExecutionPreflightError(error)) {
              throw error;
            }
            throw new WebSearchProviderError(selected.backend.id, error);
          });
          retainExecRequestProcess(
            [execOwner],
            execution.then(() => undefined),
          );
          return execution;
        },
      );
    },
  );
}
