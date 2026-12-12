import crypto from "node:crypto";
import {
  resolveAdmittedRunActiveAssertion,
  type AdmittedRunContext,
} from "../agents/admitted-run-context.js";
import {
  resolveAgentConfig,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../agents/agent-scope.js";
import { createOpenClawCodingToolsInternalAsync } from "../agents/agent-tools.async.js";
import type { HookContext } from "../agents/agent-tools.before-tool-call.js";
import { createHeadlessDeadlineScope } from "../agents/code-mode-headless.js";
import {
  CodeModeHeadlessAbortError,
  CodeModeHeadlessTimeoutError,
  runCodeModeScriptHeadless,
  type CodeModeFailureCode,
  type CodeModeHeadlessResult,
} from "../agents/code-mode.js";
import {
  prepareConversationCapabilityProfile,
  type ResolvedConversationCapabilityProfile,
} from "../agents/conversation-capability-profile.js";
import {
  applyEmbeddedAttemptToolsAllow,
  resolveEmbeddedAttemptToolConstructionPlan,
} from "../agents/embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { runAgentCleanupStep } from "../agents/run-cleanup-timeout.js";
import { loadAgentRuntimePluginRegistryHandle } from "../agents/runtime-plugins.js";
import { resolveSandboxContext } from "../agents/sandbox/context.js";
import {
  resolveScheduledToolPolicyContext,
  type ScheduledToolPolicyContext,
} from "../agents/scheduled-tool-policy.js";
import {
  clearToolSearchCatalog,
  createToolSearchCatalogRef,
  registerHeadlessToolSearchCatalog,
  type ToolSearchToolContext,
} from "../agents/tool-search.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { createAdmittedGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { ensureAgentWorkspace } from "../agents/workspace.js";
import { readRuntimeConfig, selectLiveRuntimeConfig } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { restoreCronScriptOperatorSource } from "../gateway/cron-operator-source.js";
import { operatorRefusalText } from "../gateway/operator-refusal.js";
import type { GatewayContextResolver } from "../gateway/server-methods/types.js";
import { formatErrorMessageWithCode } from "../infra/errors.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";
import { logWarn } from "../logger.js";
import {
  capturePluginLifecycleAuthority,
  isPluginRegistryRecordSetAdmitting,
} from "../plugins/registry-lifecycle.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { getActivePluginRegistryVersion } from "../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { readScheduledScriptSenderBit } from "./execution-context-registry.js";
import { resolveCronAgentConfig } from "./isolated-agent/run-config.js";
import { resolveCronAgentSessionKey } from "./isolated-agent/session-key.js";
import { CronOperatorSourceError } from "./operator-source-error.js";
import { prepareCronRunAdmission } from "./run-admission.js";
import {
  resolveCronScheduledToolPolicy,
  type CronScheduledToolCallerOrigin,
} from "./scheduled-tool-policy.js";
import { assertCronScriptToolScopes, authorizeCronScriptTools } from "./script-activation.js";
import {
  DEFAULT_CRON_SCRIPT_TIMEOUT_SECONDS,
  DEFAULT_CRON_SCRIPT_TOOL_BUDGET,
  MAX_CRON_SCRIPT_TIMEOUT_SECONDS,
  MAX_CRON_SCRIPT_TOOL_BUDGET,
} from "./script-payload.js";
import type { CronServiceDeps } from "./service/state.js";
import { observePrAutoFix, prAutoFixFailureCode } from "./session-pr-auto-fix.js";
import { resolveCronAuthenticatedChannelRequester } from "./tools-allow-provenance.js";
import { cronScriptReferencesMcp } from "./tools-allow.js";
import { createCronScriptToolExecutor, triggerStateNamespace } from "./trigger-script-headless.js";
import { acquireCronScriptMcpTools, type CronScriptMcpTools } from "./trigger-script-mcp.js";
import {
  parseScriptPayloadResult,
  parseTriggerResult,
  scriptFailure,
  type CronScriptPayloadExecutionResult,
} from "./trigger-script-result.js";
import {
  createCronTriggerRuntimeLifetime,
  retainCronTriggerRuntime,
  reuseCronTriggerRuntime,
} from "./trigger-script-runtime-lifetime.js";
import type {
  CronToolsAllowExecTarget,
  CronTriggerEvaluationResult,
  CronTriggerFailureCode,
} from "./types.js";

const MAX_CACHED_TRIGGER_RUNTIMES = 128;
const HEADLESS_TRIGGER_WALL_CLOCK_MS = 30_000;
const HEADLESS_TRIGGER_TOOL_BUDGET = 5;
// Preparation can outlive the evaluation that started it so a slow host warms the
// cache for the next tick. Script budgets above this floor bound their own preparation.
const MIN_TRIGGER_PREPARATION_TIMEOUT_MS = 120_000;
// Holds a finished evaluation for MCP teardown at most this long; a hung connect or shutdown
// keeps retiring as tracked work instead of holding the result and trigger slot.
const CRON_SCRIPT_MCP_CLEANUP_GRACE_MS = 1_000;

// Compile-time sync with the leaf contract in ./types.ts: a new code-mode
// failure code must be added to CronTriggerFailureCode or this line errors.
type AssertTriggerCodesCoverHeadless = [CodeModeFailureCode | "tool_budget_exceeded"] extends [
  CronTriggerFailureCode,
]
  ? true
  : never;
const assertTriggerCodesCoverHeadless: AssertTriggerCodesCoverHeadless = true;
void assertTriggerCodesCoverHeadless;

type ScriptToolAuthority = Pick<
  Parameters<typeof prepareConversationCapabilityProfile>[0],
  "pluginExecutionAuthority" | "operatorProfileId" | "senderIsOwner"
>;

type PreparedTriggerRuntime = {
  [Symbol.dispose]?: () => void;
  sandboxNeedsProvisioning?: (signal: AbortSignal) => Promise<boolean>;
  createTools: (
    admitted: AdmittedRunContext,
    signal: AbortSignal,
    messageActionTurnCapability: string | undefined,
    authority?: ScriptToolAuthority,
  ) => Promise<AnyAgentTool[]>;
  /** Starts this evaluation's own MCP runtime for servers its toolsAllow names by prefix. */
  acquireMcpTools?: (
    admitted: AdmittedRunContext,
    reservedToolNames: readonly string[],
    authority?: ScriptToolAuthority,
  ) => Promise<CronScriptMcpTools | undefined>;
  context: HookContext & { config: OpenClawConfig; agentId: string; sessionKey: string };
  pluginRegistry?: PluginRegistry;
  scheduledToolPolicy: ScheduledToolPolicyContext | undefined;
};

type CronScriptInvocation = Parameters<NonNullable<CronServiceDeps["evaluateCronTrigger"]>>[0];

type PrepareTriggerRuntime = (params: {
  runtimeConfig: OpenClawConfig;
  jobId: string;
  agentId?: string;
  toolsAllow?: string[];
  scheduledToolPolicy?: ScheduledToolPolicyContext;
  callerOrigin?: CronScheduledToolCallerOrigin;
  execTarget?: CronToolsAllowExecTarget;
  signal?: AbortSignal;
}) => Promise<PreparedTriggerRuntime>;

type LoadTriggerPluginRegistry = (input: {
  config: OpenClawConfig;
  workspaceDir: string;
  allowGatewaySubagentBinding: boolean;
}) => PluginRegistry;

type CronTriggerEvaluatorDeps = {
  config?: OpenClawConfig;
  runHeadless?: typeof runCodeModeScriptHeadless;
  prepareRuntime?: PrepareTriggerRuntime;
  loadPluginRegistry?: LoadTriggerPluginRegistry;
  resolveGatewayContext?: GatewayContextResolver;
};

type TriggerRuntimeCacheEntry = {
  promise: Promise<CachedTriggerRuntime>;
  configEpoch: OpenClawConfig;
  agentId: string;
  toolsAllowKey: string;
  lifetime: ReturnType<typeof createCronTriggerRuntimeLifetime>;
};

type CachedTriggerRuntime = PreparedTriggerRuntime & {
  isCurrent: () => boolean;
};

function resolveTriggerAgentId(config: OpenClawConfig, agentId?: string): string {
  return agentId?.trim() ? normalizeAgentId(agentId) : resolveDefaultAgentId(config);
}

async function prepareTriggerRuntime(
  params: Parameters<PrepareTriggerRuntime>[0],
  loadPluginRegistry: LoadTriggerPluginRegistry = loadAgentRuntimePluginRegistryHandle,
): Promise<PreparedTriggerRuntime> {
  const { signal: preparationSignal } = params;
  preparationSignal?.throwIfAborted();
  const agentId = resolveTriggerAgentId(params.runtimeConfig, params.agentId);
  const selectedAgentConfig = resolveAgentConfig(params.runtimeConfig, agentId);
  const agentConfigOverride = params.agentId?.trim() ? selectedAgentConfig : undefined;
  const { agentDefaults, cfgWithAgentDefaults: config } = resolveCronAgentConfig({
    config: params.runtimeConfig,
    agentConfigOverride,
  });
  const workspaceDirRaw = resolveAgentWorkspaceDir(config, agentId);
  const agentDir = resolveAgentDir(config, agentId);
  const { resolveAcpAgentWorkspaceProvisioningForTurn } =
    await import("../agents/acp-workspace-provisioning.js");
  const workspaceProvisioning = await resolveAcpAgentWorkspaceProvisioningForTurn({
    cfg: config,
    agentId,
    workspaceDir: workspaceDirRaw,
  });
  const workspace = await ensureAgentWorkspace({
    dir: workspaceDirRaw,
    ensureBootstrapFiles: !agentDefaults.skipBootstrap,
    skipOptionalBootstrapFiles: agentDefaults.skipOptionalBootstrapFiles,
    provisioning: workspaceProvisioning,
    guard: { assertHost: () => preparationSignal?.throwIfAborted() },
  });
  preparationSignal?.throwIfAborted();
  const workspaceDir = workspace.dir;
  const pluginRegistry = loadPluginRegistry({
    config,
    workspaceDir,
    allowGatewaySubagentBinding: true,
  });

  const prepare = async (): Promise<PreparedTriggerRuntime> => {
    const rawSessionKey = `cron:${params.jobId}:trigger`;
    const sessionKey = resolveCronAgentSessionKey({
      sessionKey: rawSessionKey,
      agentId,
      mainKey: config.session?.mainKey,
      cfg: config,
    });
    const sandbox = await resolveSandboxContext({
      config,
      sessionKey,
      workspaceDir,
      assertCurrent: () => preparationSignal?.throwIfAborted(),
    });
    try {
      const sandboxNeedsProvisioning =
        sandbox?.backend?.id === "docker"
          ? (await import("../agents/sandbox/docker-backend.js")).getDockerSandboxProvisioningCheck(
              sandbox.backend,
            )
          : undefined;
      preparationSignal?.throwIfAborted();
      const effectiveWorkspace =
        sandbox?.enabled && sandbox.workspaceAccess !== "rw" ? sandbox.workspaceDir : workspaceDir;
      const toolPlan = resolveEmbeddedAttemptToolConstructionPlan({
        toolsEnabled: true,
        toolsAllow: params.toolsAllow,
      });
      preparationSignal?.throwIfAborted();
      const scheduledToolPolicy = resolveScheduledToolPolicyContext({
        toolsAllow: params.toolsAllow,
        scheduledToolPolicy: params.scheduledToolPolicy,
        callerOrigin: params.callerOrigin,
        execTarget: params.execTarget,
      });
      // Core and MCP tools of one evaluation share one policy owner, like embedded runs.
      const capabilityProfiles = new WeakMap<
        AdmittedRunContext,
        Promise<ResolvedConversationCapabilityProfile>
      >();
      const resolveCapabilityProfile = (
        admitted: AdmittedRunContext,
        authority?: ScriptToolAuthority,
      ) => {
        let profile = capabilityProfiles.get(admitted);
        if (!profile) {
          profile = prepareConversationCapabilityProfile({
            ...authority,
            operatorAuthority: authority?.pluginExecutionAuthority,
            config,
            sessionKey,
            runId: admitted.operationalRunInstance.runId,
            agentId,
            workspaceDir: effectiveWorkspace,
            cwd: effectiveWorkspace,
            spawnWorkspaceDir: workspaceDir,
            sandboxToolPolicy: sandbox?.enabled ? sandbox.tools : undefined,
            runtimeToolAllowlist: toolPlan.runtimeToolAllowlist,
            inheritRuntimeToolAllowlist: Boolean(toolPlan.runtimeToolAllowlist),
            scheduledToolPolicy,
          });
          capabilityProfiles.set(admitted, profile);
        }
        return profile;
      };
      // LSP runtimes are session-scoped and intentionally outside trigger v1.
      const createTools: PreparedTriggerRuntime["createTools"] = async (
        admitted,
        signal,
        messageActionTurnCapability,
        authority,
      ) => {
        const assertSource = resolveAdmittedRunActiveAssertion(admitted, signal);
        const allTools = toolPlan.constructTools
          ? await createOpenClawCodingToolsInternalAsync({
              ...authority,
              agentId,
              runId: admitted.operationalRunInstance.runId,
              operationalRunInstance: admitted.operationalRunInstance,
              messageActionTurnCapability,
              requireExplicitMessageTarget: authority?.pluginExecutionAuthority ? true : undefined,
              abortSignal: signal,
              prepareHostFileMutation: assertSource?.prepareSessionSourceStorageEffect,
              // A short yieldMs still waits: no later turn collects that handle.
              // With the process tool, explicit background: true stays detached and survives
              // this script's abort.
              exec: { config, allowBackground: false },
              sandbox,
              sessionKey,
              trigger: "cron",
              jobId: params.jobId,
              agentDir,
              cwd: effectiveWorkspace,
              workspaceDir: effectiveWorkspace,
              spawnWorkspaceDir: workspaceDir,
              config,
              allowGatewaySubagentBinding: true,
              includeCoreTools: toolPlan.includeCoreTools,
              runtimeToolAllowlist: toolPlan.runtimeToolAllowlist,
              inheritRuntimeToolAllowlist: Boolean(toolPlan.runtimeToolAllowlist),
              scheduledToolPolicy,
              conversationCapabilityProfile: await resolveCapabilityProfile(admitted, authority),
              toolConstructionPlan: toolPlan.codingToolConstructionPlan,
            })
          : [];
        return applyEmbeddedAttemptToolsAllow(allTools, params.toolsAllow, {
          toolMeta: (tool) => getPluginToolMeta(tool),
        });
      };
      const context = {
        agentId,
        config,
        cwd: effectiveWorkspace,
        workspaceDir: effectiveWorkspace,
        sessionKey,
      };
      const acquireMcpTools: PreparedTriggerRuntime["acquireMcpTools"] = async (
        admitted,
        reservedToolNames,
        authority,
      ) => {
        const runId = admitted.operationalRunInstance.runId;
        return acquireCronScriptMcpTools({
          sessionId: runId,
          sessionKey,
          agentId,
          config,
          workspaceDir: effectiveWorkspace,
          agentDir,
          toolsAllow: params.toolsAllow,
          capabilityProfile: await resolveCapabilityProfile(admitted, authority),
          reservedToolNames,
          hookContext: { ...context, runId, trigger: "cron" },
        });
      };
      return {
        createTools,
        acquireMcpTools,
        context,
        sandboxNeedsProvisioning,
        ...(pluginRegistry ? { pluginRegistry } : {}),
        scheduledToolPolicy,
        [Symbol.dispose]: () => sandbox?.[Symbol.dispose]?.(),
      };
    } catch (error) {
      sandbox?.[Symbol.dispose]?.();
      throw error;
    }
  };
  return await withPluginRuntimeRegistryScope(pluginRegistry, prepare);
}

function createCronCodeModeRunner(deps: CronTriggerEvaluatorDeps) {
  const runHeadless = deps.runHeadless ?? runCodeModeScriptHeadless;
  const prepareRuntime =
    deps.prepareRuntime ?? ((params) => prepareTriggerRuntime(params, deps.loadPluginRegistry));
  // Config and plugin lifecycle identity bound preparation reuse. Cache only preparation:
  // tool instances capture run authority, abort signals, and secret egress state.
  const runtimeCache = new Map<string, TriggerRuntimeCacheEntry>();

  const retireRuntime = (jobId: string, entry: TriggerRuntimeCacheEntry) => {
    if (runtimeCache.get(jobId) === entry) {
      runtimeCache.delete(jobId);
    }
    entry.lifetime.retire();
  };

  const resolveCachedRuntime = async (
    request: Parameters<PrepareTriggerRuntime>[0],
    scope: ReturnType<typeof createHeadlessDeadlineScope>,
    preparationLimits: { cancelSignal?: AbortSignal; wallClockMs: number },
  ): Promise<{ runtime: CachedTriggerRuntime; release: () => void }> => {
    const agentId = resolveTriggerAgentId(request.runtimeConfig, request.agentId);
    const toolsAllowKey = JSON.stringify([
      request.toolsAllow ?? null,
      request.scheduledToolPolicy ?? null,
      request.callerOrigin ?? null,
      request.execTarget ?? null,
      // A publication can add tools without retiring the registry retained by this job.
      getActivePluginRegistryVersion(),
    ]);
    const cached = runtimeCache.get(request.jobId);
    if (
      cached &&
      cached.configEpoch === request.runtimeConfig &&
      cached.agentId === agentId &&
      cached.toolsAllowKey === toolsAllowKey
    ) {
      runtimeCache.delete(request.jobId);
      runtimeCache.set(request.jobId, cached);
      // A preparation can outlive this evaluation's deadline and serve the next tick.
      const retained = await reuseCronTriggerRuntime(cached, scope);
      if (retained) {
        return retained;
      }
    }
    if (cached) {
      retireRuntime(request.jobId, cached);
    }
    const { cancelSignal } = preparationLimits;
    const preparation = new AbortController();
    const cancelPreparation = () => preparation.abort(new CodeModeHeadlessAbortError());
    const settlePreparation = () => {
      clearTimeout(preparationTimer);
      cancelSignal?.removeEventListener("abort", cancelPreparation);
    };
    // Expiry evicts even a preparation that ignores its signal; a late result is disposed.
    const preparationTimer = setTimeout(
      () => {
        settlePreparation();
        preparation.abort(new CodeModeHeadlessTimeoutError("cron script preparation timed out"));
        retireRuntime(request.jobId, entry);
      },
      Math.max(MIN_TRIGGER_PREPARATION_TIMEOUT_MS, preparationLimits.wallClockMs),
    );
    cancelSignal?.addEventListener("abort", cancelPreparation, { once: true });
    if (cancelSignal?.aborted) {
      cancelPreparation();
    }
    const promise = prepareRuntime({ ...request, signal: preparation.signal }).then((runtime) => {
      entry.lifetime.publish(runtime);
      const registry = runtime.pluginRegistry;
      const registryCurrent =
        registry && capturePluginLifecycleAuthority(registry, undefined, { scopedRuntime: true });
      return {
        ...runtime,
        // Per-plugin replacement disposes one instance without retiring this
        // retained registry; its stale hooks would fail every later tool call.
        isCurrent: () =>
          !registry ||
          (registryCurrent?.() === true && isPluginRegistryRecordSetAdmitting(registry)),
      };
    });
    const entry: TriggerRuntimeCacheEntry = {
      promise,
      configEpoch: request.runtimeConfig,
      agentId,
      toolsAllowKey,
      lifetime: createCronTriggerRuntimeLifetime(),
    };
    runtimeCache.set(request.jobId, entry);
    const oldest = runtimeCache.entries().next().value;
    if (runtimeCache.size > MAX_CACHED_TRIGGER_RUNTIMES && oldest) {
      retireRuntime(...oldest);
    }
    // Failed preparations evict themselves so the next tick retries cold.
    void promise
      .catch(() => {
        retireRuntime(request.jobId, entry);
      })
      .finally(settlePreparation);
    try {
      return await retainCronTriggerRuntime(entry, scope);
    } catch (error) {
      // A missed deadline keeps preparation running for the next tick instead of
      // repeating the same cold load forever; cancellation still starts cold.
      if (!(error instanceof CodeModeHeadlessTimeoutError)) {
        retireRuntime(request.jobId, entry);
      }
      throw error;
    }
  };

  return async function runCronCodeModeScript(
    params: CronScriptInvocation & {
      wallClockMs: number;
      maxToolCalls: number;
      label: string;
    },
  ): Promise<
    | {
        kind: "completed";
        result: Extract<CodeModeHeadlessResult, { status: "completed" }>;
        sessionKey: string;
      }
    | { kind: "error"; code: CronTriggerFailureCode; error: string }
  > {
    const evaluationScope = createHeadlessDeadlineScope(
      params.abortSignal,
      params.wallClockMs,
      params.label,
    );
    const catalogRef = createToolSearchCatalogRef();
    const runId = `cron-trigger:${params.job.id}:${crypto.randomUUID()}`;
    let admission: ReturnType<typeof prepareCronRunAdmission> | undefined;
    let mcp: CronScriptMcpTools | undefined;
    let releaseRuntime = () => {};
    try {
      // Conditions can act without a model run; restore the original source before preparation.
      using operator = await restoreCronScriptOperatorSource(
        params.job,
        deps.resolveGatewayContext?.(),
        evaluationScope,
        params.deliveryAttemptFence,
      );
      const { job } = params;
      if (operator && !job.requiresOperatorSource) {
        assertCronScriptToolScopes(operator.authority, job.payload.toolsAllow);
      }
      const activation = job.requiresOperatorSource
        ? authorizeCronScriptTools(operator?.authority, job.payload.toolsAllow)
        : undefined;
      // Scripts have no sandbox placement; a child of a sandbox-required session never runs on the host.
      if (params.occurrence.childParent?.sandbox === "required") {
        throw new TypeError(
          operatorRefusalText("automation-script-source-unsupported", "authorize this script"),
        );
      }
      const request = {
        runtimeConfig: deps.config ? selectLiveRuntimeConfig(deps.config) : readRuntimeConfig(),
        jobId: job.id,
        agentId: job.agentId,
        // A missing cap means all tools. Make it explicit when building a fresh scheduled grant.
        toolsAllow: job.payload.toolsAllow ?? (activation ? ["*"] : undefined),
        scheduledToolPolicy: activation
          ? activation.scheduledToolPolicy
          : resolveCronScheduledToolPolicy({
              toolsAllow: job.payload.toolsAllow,
              scheduledToolPolicy: job.scheduledToolPolicy,
              owner: job.owner,
            }),
        execTarget: job.toolsAllowExecTarget,
        callerOrigin: activation ? undefined : job.toolsAllowProvenance?.callerOrigin,
      };
      const { runtime, release } = await resolveCachedRuntime(request, evaluationScope, {
        cancelSignal: params.abortSignal,
        wallClockMs: params.wallClockMs,
      });
      releaseRuntime = release;
      const scheduledExecution = await params.occurrence.mint({
        cfg: runtime.context.config,
        agentId: runtime.context.agentId,
        runId,
        runSessionKey: runtime.context.sessionKey,
        toolsAllow: request.toolsAllow,
        operatorAuthority: operator?.authority,
      });
      // The runtime can honor its agent's sandbox, but it has no per-requester placement.
      if (
        scheduledExecution.result.status === "ready" &&
        scheduledExecution.result.facts.resources.sandbox.basis.some(
          (basis) => basis !== "agent-config",
        )
      ) {
        scheduledExecution.release();
        throw new TypeError(
          operatorRefusalText("automation-script-source-unsupported", "authorize this script"),
        );
      }
      admission = prepareCronRunAdmission({
        scheduledExecution,
        operatorAuthority: operator?.authority,
        cfg: runtime.context.config,
        runId,
        agentId: runtime.context.agentId,
        sessionKey: runtime.context.sessionKey,
        jobId: params.job.id,
        deliveryAttemptFence: params.deliveryAttemptFence,
        toolsAllow: request.toolsAllow,
        scheduledToolPolicy: runtime.scheduledToolPolicy,
        channelRequester: activation ? undefined : resolveCronAuthenticatedChannelRequester(job),
        executionIdentity: params.executionIdentity,
        ingressBoundary: "cron.script",
        resolveGatewayContext: deps.resolveGatewayContext,
      });
      const admitted = await admission.preparedRunAdmission.admit("gateway");
      const assertAdmitted = resolveAdmittedRunActiveAssertion(admitted, evaluationScope.signal);
      function assertActive() {
        if (
          !assertAdmitted ||
          !caller ||
          (caller.gatewayContextResolver && !caller.gatewayContextResolver())
        ) {
          throw new Error("cron script invocation is no longer active");
        }
        assertAdmitted();
      }
      const caller = createAdmittedGatewayToolCallerIdentity({
        admittedRunContext: admitted,
        agentId: runtime.context.agentId,
        sessionKey: runtime.context.sessionKey,
        receiptAuthority: assertActive,
        approvalSignals: [evaluationScope.signal],
      });
      assertActive();
      const triggerState = await observePrAutoFix(params, caller, evaluationScope, assertActive);
      // Reload during setup is best effort; the next invocation refreshes its cache.
      const senderBit = readScheduledScriptSenderBit(admitted);
      const toolAuthority = activation
        ? {
            pluginExecutionAuthority: activation.authority,
            operatorProfileId: activation.authority.profileId,
            ...senderBit,
          }
        : senderBit;
      let tools = await withPluginRuntimeRegistryScope(runtime.pluginRegistry, () =>
        runtime.createTools(
          admitted,
          evaluationScope.signal,
          admission?.messageActionTurnCapability,
          toolAuthority,
        ),
      );
      assertActive();
      if (cronScriptReferencesMcp(params.script)) {
        const reservedToolNames = tools.map((tool) => tool.name);
        mcp = await withPluginRuntimeRegistryScope(runtime.pluginRegistry, () =>
          runtime.acquireMcpTools?.(admitted, reservedToolNames, toolAuthority),
        );
      }
      let mcpUnavailable: string | undefined;
      if (mcp) {
        // Server connection and tool listing spend the evaluation's own deadline.
        const surface = await evaluationScope.wait(mcp.surface);
        tools = [...tools, ...surface.tools];
        mcpUnavailable = surface.unavailable;
      }
      const ctx: ToolSearchToolContext = {
        ...runtime.context,
        runtimeConfig: runtime.context.config,
        runId,
        catalogRef,
        abortSignal: evaluationScope.signal,
        executeTool: createCronScriptToolExecutor(caller, assertActive, evaluationScope.signal),
      };

      return await withPluginRuntimeRegistryScope(runtime.pluginRegistry, async () => {
        assertActive();
        registerHeadlessToolSearchCatalog({
          catalogRef,
          tools,
          hookContext: { ...runtime.context, runId },
        });
        const remainingWallClockMs = Math.ceil(evaluationScope.deadline - performance.now());
        if (remainingWallClockMs <= 0) {
          throw new CodeModeHeadlessTimeoutError(`${params.label} timed out`);
        }
        const result = await runHeadless({
          ctx,
          code: params.script,
          wallClockMs: remainingWallClockMs,
          maxToolCalls: params.maxToolCalls,
          extraNamespaces: [triggerStateNamespace(triggerState, params.streamBatch)],
          signal: evaluationScope.signal,
        });
        if (result.status === "failed") {
          // A failed server is absent from `MCP`; name why when the script fails.
          return scriptFailure(
            mcpUnavailable ? `${result.error} (${mcpUnavailable})` : result.error,
            result.code,
          );
        }
        assertActive();
        return { kind: "completed" as const, result, sessionKey: runtime.context.sessionKey };
      });
    } catch (error) {
      // A refused or unavailable operator source is not a script failure; the caller owns it.
      if (isOperatorAuthorityUnavailable(error) || error instanceof CronOperatorSourceError) {
        throw error;
      }
      return scriptFailure(
        formatErrorMessageWithCode(error),
        error instanceof CodeModeHeadlessTimeoutError
          ? "timeout"
          : error instanceof CodeModeHeadlessAbortError
            ? "aborted"
            : prAutoFixFailureCode(params, error),
      );
    } finally {
      try {
        admission?.close();
        clearToolSearchCatalog({ catalogRef });
        evaluationScope.cleanup();
        if (mcp) {
          await runAgentCleanupStep({
            runId,
            sessionId: runId,
            step: "cron-script-mcp-retire",
            timeoutMs: CRON_SCRIPT_MCP_CLEANUP_GRACE_MS,
            log: { warn: logWarn },
            cleanup: mcp.dispose,
          });
        }
      } finally {
        releaseRuntime();
      }
    }
  };
}

export function createCronScriptRuntime(deps: CronTriggerEvaluatorDeps) {
  const run = createCronCodeModeRunner(deps);
  return {
    evaluateTrigger: async (params: CronScriptInvocation): Promise<CronTriggerEvaluationResult> => {
      const outcome = await run({
        ...params,
        wallClockMs: HEADLESS_TRIGGER_WALL_CLOCK_MS,
        maxToolCalls: HEADLESS_TRIGGER_TOOL_BUDGET,
        label: "cron trigger evaluation",
      });
      return outcome.kind === "completed" ? parseTriggerResult(outcome.result) : outcome;
    },
    executePayload: async (
      params: Parameters<NonNullable<CronServiceDeps["runScriptJob"]>>[0],
    ): Promise<CronScriptPayloadExecutionResult> => {
      const payload = params.job.payload;
      if (payload.kind !== "script") {
        return scriptFailure("cron script payload executor is unavailable", "runtime_unavailable");
      }
      const timeoutSeconds = Math.min(
        MAX_CRON_SCRIPT_TIMEOUT_SECONDS,
        Math.max(1, Math.floor(payload.timeoutSeconds ?? DEFAULT_CRON_SCRIPT_TIMEOUT_SECONDS)),
      );
      const toolBudget = Math.min(
        MAX_CRON_SCRIPT_TOOL_BUDGET,
        Math.max(1, Math.floor(payload.toolBudget ?? DEFAULT_CRON_SCRIPT_TOOL_BUDGET)),
      );
      const outcome = await run({
        ...params,
        script: payload.script,
        state: params.job.state.triggerState,
        wallClockMs: timeoutSeconds * 1000,
        maxToolCalls: toolBudget,
        label: "cron script payload",
      });
      return outcome.kind === "completed"
        ? parseScriptPayloadResult(outcome.result, outcome.sessionKey)
        : outcome;
    },
  };
}
