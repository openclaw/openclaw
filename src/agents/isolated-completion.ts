import { randomUUID } from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { isAnthropicOAuthApiKey } from "@openclaw/ai/internal/anthropic";
import { withTempWorkspace } from "@openclaw/fs-safe/temp";
/**
 * Fresh, prompt-only inference through the selected runtime.
 *
 * This operation deliberately bypasses the ordinary agent attempt, retry,
 * transcript, hook, and delivery lifecycle. Execution owners either prove a
 * literal empty native tool surface or fail before inference starts, except
 * Agents API: its restricted sessions may retain service-owned helpers.
 */
import { requiredWorkerHelperError } from "../config/required-worker-profile.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import type { Model } from "../llm/types.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { runWithAsyncWorkResources } from "../shared/async-work-resources.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { scheduleAbsoluteDeadline } from "../utils/absolute-deadline.js";
import {
  assertOperatorModelAllowed,
  prepareSystemAgentRunAdmission,
} from "./admitted-run-context.js";
import { resolveAgentDir, resolveAgentWorkspaceDir, resolveDefaultAgentId } from "./agent-scope.js";
import { resolveCliBackendConfig } from "./cli-backends.js";
import { normalizeCliModel } from "./cli-runner/helpers.js";
import { resolveModelAsync } from "./embedded-agent-runner/model.js";
import { fingerprintResolvedProviderAuth } from "./execution-auth-binding.js";
import { ensureSelectedAgentHarnessPlugin } from "./harness/runtime-plugin.js";
import type {
  AgentHarnessIsolatedCompletionAuthorization,
  AgentHarnessIsolatedCompletionResult,
} from "./harness/types.js";
import {
  createIsolatedCompletionDiagnostics,
  observeIsolatedCompletionUsage,
  type IsolatedCompletionDiagnostics,
} from "./isolated-completion-diagnostics.js";
import { IsolatedCompletionError } from "./isolated-completion-error.js";
import { prepareIsolatedHarnessAuth } from "./isolated-completion-harness-auth.js";
import {
  createIsolatedCompletionModelAuthority,
  prepareIsolatedHostAuthorization,
  resolveIsolatedStreamParams,
  type AgentHarnessIsolatedCompletionParams,
} from "./isolated-completion-model-authority.js";
import {
  isRetryableIsolatedQuotaFailure,
  requireIsolatedAssistantText,
  type IsolatedCompletionResult,
} from "./isolated-completion-output.js";
import {
  resolveIsolatedCompletionAuthorizationOwner,
  selectIsolatedHarnessAuthAttempt,
  resolveIsolatedCompletionProvider,
  resolveIsolatedCompletionRoute,
} from "./isolated-completion-route.js";
import type { RunIsolatedCompletionParams } from "./isolated-completion-types.js";
import type { ModelRef } from "./model-ref-shared.js";
import {
  acquireAgentRunPreparedModelRuntime,
  acquireReadOnlyPreparedModelRuntime,
} from "./prepared-model-runtime.js";
import { getModelProviderRequestTransport } from "./provider-request-config.js";
import { materializePreparedRuntimeModel } from "./runtime-plan/materialize-model.js";
import {
  canRunPreparedAgentRuntimeAuthAttempt,
  createAuthProfileCooldownError,
  preparedAgentRuntimeProfileAttemptHasCandidate,
} from "./runtime-plan/prepare-auth.js";
import { scopeAuthProfileStoreToPreparedPlan } from "./runtime-plan/resolve-auth.js";
import type { PreparedAgentRuntimeAuthAttempt } from "./runtime-plan/types.js";
import { prepareSimpleCompletionModel } from "./simple-completion-runtime.js";
export type { IsolatedCompletionResult } from "./isolated-completion-output.js";

/** Run one fresh completion with the selected runtime's documented isolation boundary. */
export async function runIsolatedCompletion(
  params: RunIsolatedCompletionParams,
): Promise<IsolatedCompletionResult> {
  const deadline = performance.now() + params.timeoutMs;
  const diagnostics = createIsolatedCompletionDiagnostics(params);
  const abortSignal = params.abortSignal;
  const timeout = new AbortController();
  const signal = abortSignal ? AbortSignal.any([abortSignal, timeout.signal]) : timeout.signal;
  const expire = () =>
    timeout.abort(
      params.timeoutError ??
        new IsolatedCompletionError("runtime-unavailable", "Isolated completion timed out."),
    );
  const remainingTimeoutMs = () => {
    const remaining = deadline - performance.now();
    // Check the clock at ownership boundaries even when the timer is starved.
    if (remaining <= 0 && !signal.aborted) {
      expire();
    }
    signal.throwIfAborted();
    // Runtime timeout APIs require integers; the shared signal keeps the exact cutoff.
    return Math.ceil(remaining);
  };
  const cancelDeadline = scheduleAbsoluteDeadline(deadline, expire, () => performance.now());
  return await runWithAsyncWorkResources(async (onAcquired, captureWorkContext) => {
    let release: (() => Promise<void>) | undefined;
    // Register before acquisition: failed preparation can still own an async cleanup tail.
    onAcquired({
      release: async () => {
        let settlementOutcome: "completed" | "error" = "error";
        try {
          await release?.();
          settlementOutcome = "completed";
        } finally {
          diagnostics?.settle(settlementOutcome);
        }
      },
    });
    try {
      const result = await racePromiseWithAbortSignal(
        // Timeout ends observation, not ownership of preparation or runtime cleanup.
        () =>
          trackAsyncWork(() =>
            runIsolatedCompletionOwned(
              { ...params, abortSignal: signal },
              (resources) => {
                release = resources.release;
              },
              captureWorkContext,
              diagnostics,
              remainingTimeoutMs,
            ),
          ),
        signal,
        (aborted) => aborted.reason,
      );
      remainingTimeoutMs();
      diagnostics?.complete("completed");
      return result;
    } catch (error) {
      diagnostics?.complete(abortSignal?.aborted ? "aborted" : "error");
      throw error;
    }
  }).finally(cancelDeadline);
}

async function runIsolatedCompletionOwned(
  params: RunIsolatedCompletionParams,
  onAcquired: (resources: { release: () => Promise<void> }) => void,
  captureWorkContext: () => void,
  diagnostics: IsolatedCompletionDiagnostics,
  remainingTimeoutMs: () => number,
): Promise<IsolatedCompletionResult> {
  // Snapshot caller choices and validators before admission yields; callbacks expire on close.
  const input = {
    ...params,
    streamParams: params.streamParams && { ...params.streamParams },
  };
  const completionId = randomUUID();
  const requestConfig = input.config ?? {};
  const agentId = input.agentId ?? resolveDefaultAgentId(requestConfig);
  const requestAgentDir = input.agentDir ?? resolveAgentDir(requestConfig, agentId);
  const requestedWorkspaceDir =
    input.workspaceDir ?? resolveAgentWorkspaceDir(requestConfig, agentId);
  const { provider, runtimeOverride } = resolveIsolatedCompletionProvider({
    provider: input.provider,
    config: requestConfig,
    agentHarnessRuntimeOverride: input.agentHarnessRuntimeOverride,
  });
  let closed = false;
  let modelForAuthorization: ModelRef | undefined = { provider, model: input.model };
  const assertCurrent = () => {
    if (closed) {
      throw new IsolatedCompletionError("runtime-unavailable", "Isolated completion has ended.");
    }
    input.assertCurrent?.();
    try {
      assertOperatorModelAllowed(input.operatorAuthority, modelForAuthorization);
    } catch (error) {
      throw input.mapOperatorAuthorizationError?.(error) ?? error;
    }
    remainingTimeoutMs();
  };
  const resolveAuthorizedModel: typeof resolveModelAsync = async (...args) => {
    const resolved = await resolveModelAsync(...args);
    if (resolved.model) {
      modelForAuthorization = resolved.logicalRef;
      assertCurrent();
    }
    return resolved;
  };
  assertCurrent();
  const isolatedReadOnly = input.preparedModelRuntimeMode === "isolated-read-only";
  const acquireRuntime = isolatedReadOnly
    ? acquireReadOnlyPreparedModelRuntime
    : acquireAgentRunPreparedModelRuntime;
  const lease = await acquireRuntime(
    {
      config: requestConfig,
      agentId,
      agentDir: requestAgentDir,
      workspaceDir: requestedWorkspaceDir,
      preserveWorkspaceDirOnRefresh: input.workspaceDir !== undefined,
      runtimePluginPurpose: "isolated-completion",
      ...(isolatedReadOnly ? { loadRuntimePlugins: true } : {}),
    },
    {
      catalogMode: "static",
      abortSignal: input.abortSignal,
      deriveRuntimePluginSelections: () => [
        {
          provider,
          modelId: input.model,
          ...(runtimeOverride ? { runtime: runtimeOverride } : {}),
          agentId,
        },
      ],
    },
  );
  const modelAuthority = createIsolatedCompletionModelAuthority({
    operatorAuthority: input.operatorAuthority,
    mapOperatorAuthorizationError: input.mapOperatorAuthorizationError,
    abortSignal: input.abortSignal,
    assertCurrent,
    runtime: lease,
  });
  onAcquired({ release: () => modelAuthority.release() });
  diagnostics?.setConfig(lease.snapshot.config);
  try {
    assertCurrent();
    const run = async (): Promise<IsolatedCompletionResult> => {
      captureWorkContext();
      // A new admission owns config and directories; the caller keeps its explicit route and profile.
      const context = {
        config: lease.snapshot.config,
        agentId,
        agentDir: lease.snapshot.agentDir,
        workspaceDir: lease.snapshot.workspaceDir ?? requestedWorkspaceDir,
      };
      const { config, agentDir, workspaceDir } = context;
      const usageOwner = {
        config,
        agentId,
        agentDir,
        provider,
        model: input.model,
        purpose: input.purpose,
        completionId,
        sessionId: input.sessionId,
        sessionKey: input.sessionKey,
      };
      const blocked = requiredWorkerHelperError(config);
      if (blocked) {
        throw new IsolatedCompletionError("unsupported", blocked.error);
      }
      const request = { ...input, ...context, assertCurrent };
      await ensureSelectedAgentHarnessPlugin({
        provider,
        modelId: request.model,
        ...context,
        agentHarnessRuntimeOverride: runtimeOverride,
        pluginRegistry: lease.snapshot.pluginRegistry,
      });
      assertCurrent();
      const { selection, cliOwner } = await resolveIsolatedCompletionRoute({
        provider,
        model: request.model,
        authProfileId: request.authProfileId,
        runtimeOverride,
        explicitRuntimeOverride: request.agentHarnessRuntimeOverride,
        ...context,
      });
      if (
        request.probeAuthStore &&
        (cliOwner || !selection.builtIn || !request.authProfileId || provider !== input.provider)
      ) {
        throw new IsolatedCompletionError(
          "unsupported",
          "The check requires the selected host credential and model.",
        );
      }
      if (cliOwner) {
        return await withTempWorkspace(
          { rootDir: resolvePreferredOpenClawTmpDir(), prefix: "openclaw-isolated-completion-" },
          async ({ dir }) => {
            const { runCliAgent } = await import("./cli-runner.runtime.js");
            request.assertCurrent?.();
            const { cliBackendAcceptsAuthProfileForwarding, resolveCliExecutionAuthProfileId } =
              await import("./cli-execution-auth.js");
            request.assertCurrent?.();
            // Fresh completions use the same account order as new CLI sessions.
            const authProfileId = cliBackendAcceptsAuthProfileForwarding({
              provider: cliOwner,
              config: request.config,
              agentId: request.agentId,
            })
              ? await resolveCliExecutionAuthProfileId({
                  cliExecutionProvider: cliOwner,
                  authProfileProvider: provider,
                  config: request.config,
                  agentDir: request.agentDir,
                  selected: { authProfileId: request.authProfileId },
                })
              : request.authProfileId;
            request.assertCurrent?.();
            const sessionId = `isolated-completion-${randomUUID()}`;
            const preparedRunAdmission = prepareSystemAgentRunAdmission(
              config,
              sessionId,
              request.agentId,
              "isolated-completion",
              request.assertCurrent,
              request.operatorAuthority,
            );
            try {
              request.assertCurrent?.();
              const execute = () =>
                runCliAgent({
                  preparedRunAdmission,
                  sessionId,
                  sessionFile: path.join(dir, "session.json"),
                  workspaceDir: request.workspaceDir,
                  cwd: dir,
                  agentDir: request.agentDir,
                  agentId: request.agentId,
                  config,
                  prompt: request.prompt,
                  extraSystemPrompt: request.systemPrompt,
                  timeoutMs: remainingTimeoutMs(),
                  runId: sessionId,
                  provider: cliOwner,
                  modelProvider: provider,
                  requesterModel: { provider, model: request.model },
                  model: request.model,
                  authProfileId,
                  thinkLevel: request.thinkLevel,
                  streamParams: resolveIsolatedStreamParams(request),
                  abortSignal: request.abortSignal,
                  assertCurrent: request.assertCurrent,
                  mapOperatorAuthorizationError: request.mapOperatorAuthorizationError,
                  executionMode: "side-question",
                  cliToolAvailability: { native: [], openClaw: [] },
                  disableTools: true,
                  disableCliLiveSession: true,
                  cleanupCliLiveSessionOnRunEnd: true,
                  cleanupBundleMcpOnRunEnd: true,
                  requireExplicitMessageTarget: true,
                  isolatedCompletion: true,
                  isolatedCompletionPurpose: request.purpose ?? "isolated-completion",
                  outputTextPolicy: request.outputTextPolicy,
                });
              const dispatch = () =>
                observeIsolatedCompletionUsage(
                  { ...usageOwner, runtimeKind: "cli", assertCurrent },
                  execute,
                  (result) => {
                    const backend = resolveCliBackendConfig(cliOwner, config, { agentId });
                    return {
                      provider,
                      model: backend
                        ? normalizeCliModel(request.model, backend.config)
                        : request.model,
                      usage: result.meta?.agentMeta?.usage,
                      diagnosticUsage: result.meta?.agentMeta?.diagnosticUsage,
                    };
                  },
                );
              const result = await (diagnostics
                ? diagnostics.dispatch("cli", dispatch)
                : dispatch());
              if (
                result.didSendViaMessagingTool ||
                result.didDeliverSourceReplyViaMessageTool ||
                result.messagingToolSentTexts?.length ||
                result.messagingToolSentMediaUrls?.length ||
                result.messagingToolSentTargets?.length ||
                result.messagingToolSourceReplyPayloads?.length ||
                result.acceptedSessionSpawns?.length ||
                result.successfulCronAdds
              ) {
                throw new IsolatedCompletionError(
                  "output-rejected",
                  "Isolated CLI completion returned side-effect evidence; result rejected.",
                );
              }
              const payloads = result.payloads ?? [];
              if (
                payloads.some(
                  (payload) =>
                    payload.isError ||
                    payload.mediaUrl ||
                    payload.mediaUrls?.length ||
                    payload.audioAsVoice ||
                    payload.channelData,
                )
              ) {
                throw new IsolatedCompletionError(
                  "output-rejected",
                  "Isolated CLI completion returned non-text output; result rejected.",
                );
              }
              const text = payloads
                .filter((payload) => !payload.isReasoning && payload.text !== undefined)
                .map((payload) => payload.text ?? "")
                .join("\n")
                .trim();
              const backend = resolveCliBackendConfig(cliOwner, request.config, {
                agentId: request.agentId,
              });
              if (!backend) {
                throw new IsolatedCompletionError(
                  "runtime-unavailable",
                  `CLI backend ${cliOwner} became unavailable after execution.`,
                );
              }
              const { usage, diagnosticUsage } = result.meta?.agentMeta ?? {};
              return {
                text,
                provider,
                model: normalizeCliModel(request.model, backend.config),
                owner: { kind: "cli", id: cliOwner },
                ...(usage ? { usage } : {}),
                ...(diagnosticUsage ? { diagnosticUsage } : {}),
              };
            } finally {
              preparedRunAdmission.close();
            }
          },
        );
      }

      // Retain the validated plugin instance; load the built-in runner only when selected.
      const harness = selection.builtIn
        ? (await import("./harness/builtin-openclaw.js")).createOpenClawAgentHarness()
        : selection.harness;
      assertCurrent();
      if (!harness.runIsolatedCompletionV2 && !harness.runIsolatedCompletion) {
        throw new IsolatedCompletionError(
          "unsupported",
          `Agent harness ${harness.id} does not support isolated completion.`,
        );
      }
      const commonParams = {
        provider,
        modelId: request.model,
        ...context,
        systemPrompt: request.systemPrompt,
        prompt: request.prompt,
        abortSignal: request.abortSignal,
        assertCurrent,
        thinkLevel: request.thinkLevel,
        outputTextPolicy: request.outputTextPolicy,
        onRequestComplete: request.onRequestComplete,
      };
      const prepareHostAuthorization = async (
        authProfileId: string | undefined,
      ): Promise<Extract<AgentHarnessIsolatedCompletionAuthorization, { owner: "host" }>> => {
        const prepared = await prepareSimpleCompletionModel(
          {
            cfg: config,
            agentId,
            provider,
            modelId: request.model,
            agentDir,
            profileId: authProfileId,
            ...(request.probeAuthStore
              ? { authStore: request.probeAuthStore, modelIdSource: "selected" }
              : {}),
            allowMissingApiKeyModes: ["aws-sdk"],
            allowBundledStaticCatalogFallback: true,
            skipAgentDiscovery: true,
            bindAuthOwner: true,
            workspaceDir,
            preparedModelRuntime: lease.snapshot,
            signal: request.abortSignal,
            modelResolver: resolveAuthorizedModel,
            selectedModelStores: true,
          },
          assertCurrent,
        );
        assertCurrent();
        if ("error" in prepared) {
          throw new Error(`Isolated completion preparation failed: ${prepared.error}`, {
            cause: prepared.cause,
          });
        }
        if (request.probeAuthStore) {
          const { auth, model } = prepared;
          const profile = authProfileId
            ? request.probeAuthStore.profiles[authProfileId]
            : undefined;
          const savedBearer =
            profile?.type === "oauth"
              ? profile.access
              : profile?.type === "token"
                ? profile.token
                : undefined;
          const transport = getModelProviderRequestTransport(model);
          if (
            auth.profileId !== request.authProfileId ||
            !savedBearer ||
            (auth.mode !== "oauth" && auth.mode !== "token") ||
            !isAnthropicOAuthApiKey(auth.apiKey) ||
            fingerprintResolvedProviderAuth(auth) !==
              fingerprintResolvedProviderAuth({ ...auth, apiKey: savedBearer }) ||
            model.provider !== "anthropic" ||
            model.id !== request.model ||
            model.api !== "anthropic-messages" ||
            (transport?.auth && transport.auth.mode !== "provider-default") ||
            Object.keys({ ...model.headers, ...transport?.headers }).some((name) =>
              /^(?:authorization|x-api-key|api-key)$/iu.test(name),
            )
          ) {
            throw new IsolatedCompletionError(
              "unsupported",
              "The check cannot verify this credential and model without substitution.",
            );
          }
        }
        return { owner: "host", ...prepared };
      };
      let result: AgentHarnessIsolatedCompletionResult | undefined;
      if (harness.runIsolatedCompletionV2) {
        const harnessAuth =
          harness.authBootstrap === "harness"
            ? await prepareIsolatedHarnessAuth({
                harness,
                provider,
                request,
                context,
                snapshot: lease.snapshot,
                resolveAuthorizedModel,
                assertCurrent,
              })
            : undefined;
        const hasAuthCandidate = (attempt: PreparedAgentRuntimeAuthAttempt | undefined) =>
          attempt?.kind !== "profile" ||
          !harnessAuth ||
          preparedAgentRuntimeProfileAttemptHasCandidate({
            attempt,
            store: harnessAuth.store,
            modelId: harnessAuth.model.id,
          });
        const cooldownError = () =>
          createAuthProfileCooldownError({
            store: harnessAuth?.store,
            provider,
            modelId: request.model,
            profileIds: (harnessAuth?.attempts ?? []).flatMap((candidate) =>
              candidate.kind === "profile" ? [candidate.profileId] : [],
            ),
          });
        let firstError: unknown;
        let priorProfileAttempted = false;
        for (const preparedAttempt of harnessAuth?.attempts ?? [undefined]) {
          assertCurrent();
          const attempt = preparedAttempt && selectIsolatedHarnessAuthAttempt(preparedAttempt);
          if (
            attempt &&
            !canRunPreparedAgentRuntimeAuthAttempt({ attempt, priorProfileAttempted })
          ) {
            firstError ??= cooldownError();
            continue;
          }
          if (!hasAuthCandidate(attempt)) {
            firstError ??= cooldownError();
            continue;
          }
          try {
            let authorization: AgentHarnessIsolatedCompletionAuthorization;
            let completionModel: Model | undefined;
            if (
              attempt &&
              harnessAuth &&
              resolveIsolatedCompletionAuthorizationOwner(attempt.plan) === "harness"
            ) {
              const plan = attempt.plan;
              // Auth owns the resolved model tuple; a manifest alias remains only
              // on the caller's dispatch envelope, not on the materialization target.
              const { model: runtimeModel, store: authProfileStore } = harnessAuth;
              completionModel = await materializePreparedRuntimeModel({
                plan,
                provider: runtimeModel.provider,
                modelId: runtimeModel.id,
                model: runtimeModel,
                config,
                workspaceDir,
                metadataSnapshot: lease.snapshot.metadataSnapshot,
                resolveModel: ({ config: modelConfig, authProfileId, authProfileMode }) =>
                  resolveAuthorizedModel(
                    runtimeModel.provider,
                    runtimeModel.id,
                    agentDir,
                    modelConfig,
                    {
                      abortSignal: request.abortSignal,
                      assertCurrent,
                      modelIdSource: "selected",
                      selectedModelStores: true,
                      preparedModelRuntime: lease.snapshot,
                      workspaceDir,
                      authProfileId,
                      authProfileMode,
                      skipAgentDiscovery: true,
                      allowBundledStaticCatalogFallback: true,
                    },
                  ),
              });
              assertCurrent();
              authorization = {
                owner: "harness",
                plan,
                authProfileStore: scopeAuthProfileStoreToPreparedPlan(authProfileStore, plan),
              };
            } else {
              authorization = await prepareHostAuthorization(
                attempt?.kind === "profile" ? attempt.profileId : request.authProfileId,
              );
              completionModel = authorization.model;
            }
            if (!hasAuthCandidate(attempt)) {
              throw cooldownError();
            }
            assertCurrent();
            const execution = modelAuthority.bind(modelForAuthorization, authorization);
            execution.assertCurrent();
            const dispatch = () =>
              observeIsolatedCompletionUsage<AgentHarnessIsolatedCompletionResult>(
                { ...usageOwner, runtimeKind: "harness", assertCurrent: execution.assertCurrent },
                (onResult) =>
                  harness.runIsolatedCompletionV2!({
                    ...commonParams,
                    ...execution,
                    onResult,
                    assertCurrent: execution.assertCurrent,
                    timeoutMs: remainingTimeoutMs(),
                    authorization:
                      authorization.owner === "host"
                        ? prepareIsolatedHostAuthorization(harness, authorization)
                        : authorization,
                    ...(request.outputSchema ? { outputSchema: request.outputSchema } : {}),
                    streamParams: resolveIsolatedStreamParams(request, completionModel),
                  }),
                (completion) => completion.assistant,
              );
            const pending = diagnostics ? diagnostics.dispatch("harness", dispatch) : dispatch();
            priorProfileAttempted ||= attempt?.kind === "profile";
            const candidate = await pending;
            execution.assertCurrent();
            assertCurrent();
            if (isRetryableIsolatedQuotaFailure(candidate.assistant)) {
              // Returned quota failures must enter the same core-owned profile loop as throws.
              // Terminal errors and tool-bearing output never authorize another attempt.
              requireIsolatedAssistantText(candidate.assistant);
            }
            result = candidate;
            break;
          } catch (error) {
            // A retired caller cannot authorize another credential attempt.
            assertCurrent();
            firstError ??= error;
          }
        }
        if (!result) {
          throw firstError instanceof Error
            ? firstError
            : new Error("No prepared auth attempt succeeded.", { cause: firstError });
        }
      } else {
        const authorization = await prepareHostAuthorization(request.authProfileId);
        const harnessParams: Omit<AgentHarnessIsolatedCompletionParams, "timeoutMs"> = {
          ...commonParams,
          streamParams: resolveIsolatedStreamParams(request, authorization.model),
          model: authorization.model,
          auth: authorization.auth,
          sourceAuthFingerprint: authorization.sourceAuthFingerprint,
        };
        assertCurrent();
        const execution = modelAuthority.bind(modelForAuthorization);
        const dispatch = () =>
          observeIsolatedCompletionUsage<AgentHarnessIsolatedCompletionResult>(
            { ...usageOwner, runtimeKind: "harness", assertCurrent: execution.assertCurrent },
            (onResult) =>
              harness.runIsolatedCompletion!(
                prepareIsolatedHostAuthorization(harness, {
                  ...harnessParams,
                  ...execution,
                  onResult,
                  timeoutMs: remainingTimeoutMs(),
                }),
              ),
            (completion) => completion.assistant,
          );
        result = await (diagnostics ? diagnostics.dispatch("harness", dispatch) : dispatch());
        execution.assertCurrent?.();
      }
      const text = requireIsolatedAssistantText(result.assistant);
      if (
        request.probeAuthStore &&
        ((result.assistant.responseModel !== request.model &&
          result.assistant.responseModel?.replace(/-\d{8}$/u, "") !== request.model) ||
          result.assistant.diagnostics?.some((event) => event.type === "provider_fallback"))
      ) {
        throw new IsolatedCompletionError(
          "output-rejected",
          "The provider did not confirm the checked model.",
        );
      }
      return {
        text,
        provider: result.assistant.provider,
        model: result.assistant.model,
        owner: { kind: "harness", id: harness.id },
        usage: result.assistant.usage,
      };
    };
    return await lease.run(() =>
      withPluginRuntimeGenerationScope(lease.snapshot, async () => {
        const result = await run();
        assertCurrent();
        if (!result.text && input.outputTextPolicy !== "strict-visible") {
          throw new IsolatedCompletionError(
            "output-rejected",
            "Isolated completion returned empty output.",
          );
        }
        return result;
      }),
    );
  } finally {
    closed = true;
  }
}
