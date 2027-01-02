import crypto from "node:crypto";
import {
  resolveAdmittedRunActiveAssertion,
  type AdmittedRunContext,
} from "../agents/admitted-run-context.js";
import { resolveAgentEntry } from "../agents/agent-scope-config.js";
import {
  resolveAgentConfig,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
  tryResolveAmbientOwnerAgentId,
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
  applyEmbeddedToolGrant,
  resolveHostToolConstructionPlan,
} from "../agents/embedded-agent-runner/run/attempt-tool-grant.js";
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
import { isOwnerAccessMissing, operatorRefusalText } from "../gateway/operator-refusal.js";
import type { GatewayContextResolver } from "../gateway/server-methods/types.js";
import { getCronExecutionTrace } from "../infra/diagnostic-trace-propagation.js";
import { formatErrorMessageWithCode } from "../infra/errors.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";
import { logWarn } from "../logger.js";
import {
  capturePluginLifecycleAuthority,
  isPluginRegistryRecordSetAdmitting,
} from "../plugins/registry-lifecycle.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { isExactToolGrant, type ToolGrant, toolGrantNames } from "../shared/tool-grant.js";
import { readAgentDatabaseAdmissionRefusal } from "../state/agent-database-admission.js";
import { describeUnavailableCronAgent } from "./agent-availability.js";
import { tryResolveCronJobEffectiveAgentId } from "./agent-id.js";
import { CronDeliveryAuthorityError } from "./delivery-attempt-fence.js";
import { readScheduledScriptSenderBit } from "./execution-context-registry.js";
import { CronHostRefusalError } from "./host-refusal.js";
import { resolveCronAgentConfig } from "./isolated-agent/run-config.js";
import { resolveCronAgentSessionKey } from "./isolated-agent/session-key.js";
import { prepareCronRunAdmission } from "./run-admission.js";
import { SCHEDULED_PARENT_UNAVAILABLE_ERROR } from "./scheduled-occurrence.js";
import { resolveCronOwnerSender } from "./scheduled-owner-sender.js";
import {
  cronCreatorChannelRefusal,
  resolveCronScheduledToolPolicy,
  type CronScheduledToolCallerOrigin,
} from "./scheduled-tool-policy.js";
import {
  DEFAULT_CRON_SCRIPT_TIMEOUT_SECONDS,
  DEFAULT_CRON_SCRIPT_TOOL_BUDGET,
  MAX_CRON_SCRIPT_TIMEOUT_SECONDS,
  MAX_CRON_SCRIPT_TOOL_BUDGET,
} from "./script-payload.js";
import type { CronServiceDeps } from "./service/state.js";
import { observePrAutoFix, prAutoFixFailureCode } from "./session-pr-auto-fix.js";
import { resolveCronSessionTargetSessionKey } from "./session-target.js";
import { resolveCronAuthenticatedChannelRequester } from "./tools-allow-provenance.js";
import { cronScriptReferencesMcp, resolveCronRunToolsAllow } from "./tools-allow.js";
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
  CronScriptFailure,
  CronToolsAllowExecTarget,
  CronTriggerEvaluationResult,
  CronTriggerFailureCode,
} from "./types.js";

const MAX_CACHED_TRIGGER_RUNTIMES = 128;
const HEADLESS_TRIGGER_WALL_CLOCK_MS = 30_000;
const HEADLESS_TRIGGER_TOOL_BUDGET = 5;
const MIN_TRIGGER_PREPARATION_TIMEOUT_MS = 120_000;
const CRON_SCRIPT_MCP_CLEANUP_GRACE_MS = 1_000;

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
  acquireMcpTools?: (
    admitted: AdmittedRunContext,
    script: string,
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
  sessionKey?: string;
  sessionTarget?: CronScriptInvocation["job"]["sessionTarget"];
  occurrenceAgentId?: string;
  toolsAllow?: ToolGrant;
  scheduledToolPolicy?: ScheduledToolPolicyContext;
  ownerSender?: ScheduledToolPolicyContext["ownerSender"];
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

function resolveTriggerAgentId(
  config: OpenClawConfig,
  job: Pick<
    Parameters<PrepareTriggerRuntime>[0],
    "agentId" | "sessionKey" | "sessionTarget" | "occurrenceAgentId"
  >,
): string {
  if (job.agentId?.trim()) {
    return normalizeAgentId(job.agentId);
  }
  const systemAgentId = job.occurrenceAgentId
    ? normalizeAgentId(job.occurrenceAgentId)
    : tryResolveAmbientOwnerAgentId(config);
  const namesAnotherAgent = [
    job.sessionKey,
    resolveCronSessionTargetSessionKey(job.sessionTarget),
  ].some((key) => {
    const agentId = parseAgentSessionKey(key)?.agentId;
    return agentId !== undefined && normalizeAgentId(agentId) !== systemAgentId;
  });
  return systemAgentId && !namesAnotherAgent ? systemAgentId : resolveDefaultAgentId(config);
}

function resolveTriggerRun(params: Parameters<PrepareTriggerRuntime>[0]) {
  const agentId = resolveTriggerAgentId(params.runtimeConfig, params);
  const { agentDefaults, cfgWithAgentDefaults: config } = resolveCronAgentConfig({
    config: params.runtimeConfig,
    agentConfigOverride: params.agentId?.trim()
      ? resolveAgentConfig(params.runtimeConfig, agentId)
      : undefined,
  });
  const sessionKey = resolveCronAgentSessionKey({
    sessionKey: `cron:${params.jobId}:trigger`,
    agentId,
    mainKey: config.session?.mainKey,
    cfg: config,
  });
  return { agentId, agentDefaults, config, sessionKey };
}

async function prepareTriggerRuntime(
  params: Parameters<PrepareTriggerRuntime>[0],
  loadPluginRegistry: LoadTriggerPluginRegistry = loadAgentRuntimePluginRegistryHandle,
): Promise<PreparedTriggerRuntime> {
  const { signal: preparationSignal } = params;
  preparationSignal?.throwIfAborted();
  const { agentId, agentDefaults, config, sessionKey } = resolveTriggerRun(params);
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
      const toolPlan = resolveHostToolConstructionPlan({
        toolsEnabled: true,
        toolsAllow: params.toolsAllow,
      });
      preparationSignal?.throwIfAborted();
      const runtimeToolAllowlist = toolGrantNames(toolPlan.runtimeToolAllowlist);
      const scheduledToolPolicy = resolveScheduledToolPolicyContext({
        toolsAllow: params.toolsAllow,
        scheduledToolPolicy: params.scheduledToolPolicy,
        callerOrigin: params.callerOrigin,
        execTarget: params.execTarget,
      });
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
          const sender = readScheduledScriptSenderBit(admitted);
          const ownerSender =
            sender && sender.senderIsOwner !== false ? undefined : params.ownerSender;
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
            runtimeToolAllowlist,
            inheritRuntimeToolAllowlist: Boolean(runtimeToolAllowlist),
            scheduledToolPolicy:
              ownerSender && scheduledToolPolicy
                ? { ...scheduledToolPolicy, ownerSender }
                : scheduledToolPolicy,
            scheduledOwnerSender: ownerSender,
          });
          capabilityProfiles.set(admitted, profile);
        }
        return profile;
      };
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
              exactToolGrant: isExactToolGrant(params.toolsAllow) ? params.toolsAllow : undefined,
              runtimeToolAllowlist,
              inheritRuntimeToolAllowlist: Boolean(runtimeToolAllowlist),
              scheduledToolPolicy,
              conversationCapabilityProfile: await resolveCapabilityProfile(admitted, authority),
              toolConstructionPlan: toolPlan.codingToolConstructionPlan,
            })
          : [];
        return applyEmbeddedToolGrant(allTools, params.toolsAllow, {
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
        script,
        reservedToolNames,
        authority,
      ) => {
        const runId = admitted.operationalRunInstance.runId;
        return acquireCronScriptMcpTools({
          sessionId: runId,
          script,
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
    const agentId = resolveTriggerAgentId(request.runtimeConfig, request);
    const toolsAllowKey = JSON.stringify([
      Boolean(request.agentId?.trim()),
      request.toolsAllow ?? null,
      request.scheduledToolPolicy ?? null,
      request.ownerSender ?? null,
      request.callerOrigin ?? null,
      request.execTarget ?? null,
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
    void promise
      .catch(() => {
        retireRuntime(request.jobId, entry);
      })
      .finally(settlePreparation);
    try {
      return await retainCronTriggerRuntime(entry, scope);
    } catch (error) {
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
    | CronScriptFailure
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
      const { job } = params;
      const toolsAllow = resolveCronRunToolsAllow(job);
      if (params.occurrence.childParent?.sandbox === "required") {
        throw new TypeError(
          operatorRefusalText("automation-script-source-unsupported", "authorize this script"),
        );
      }
      const request = {
        runtimeConfig: deps.config ? selectLiveRuntimeConfig(deps.config) : readRuntimeConfig(),
        jobId: job.id,
        agentId: job.agentId,
        sessionKey: job.sessionKey,
        sessionTarget: job.sessionTarget,
        occurrenceAgentId: params.occurrence.agentId,
        toolsAllow,
        scheduledToolPolicy: resolveCronScheduledToolPolicy({
          toolsAllow,
          scheduledToolPolicy: job.scheduledToolPolicy,
          owner: job.owner,
        }),
        ownerSender: resolveCronOwnerSender(
          deps.config ? selectLiveRuntimeConfig(deps.config) : readRuntimeConfig(),
          job,
        ),
        execTarget: job.toolsAllowExecTarget,
        callerOrigin: job.toolsAllowProvenance?.callerOrigin,
      };
      const occurrenceAgentId =
        request.occurrenceAgentId && !job.agentId?.trim()
          ? normalizeAgentId(request.occurrenceAgentId)
          : undefined;
      if (occurrenceAgentId) {
        const fence = params.deliveryAttemptFence;
        const receipt = fence?.standingGrantAuthority?.handle;
        if (
          fence &&
          receipt &&
          receipt.agentId !== tryResolveCronJobEffectiveAgentId(job, occurrenceAgentId)
        ) {
          throw new CronDeliveryAuthorityError(
            receipt.receiptId,
            "cron delivery owner retired",
            job.id,
            fence,
          );
        }
        if (
          readAgentDatabaseAdmissionRefusal(occurrenceAgentId) ||
          (occurrenceAgentId !== tryResolveAmbientOwnerAgentId(request.runtimeConfig) &&
            !resolveAgentEntry(request.runtimeConfig, occurrenceAgentId))
        ) {
          throw new Error(describeUnavailableCronAgent(occurrenceAgentId));
        }
      }
      const admitScript = async (
        run: Pick<PreparedTriggerRuntime["context"], "agentId" | "config" | "sessionKey">,
        beforePreparation?: true,
      ) => {
        const scheduledExecution = await params.occurrence.mint({
          cfg: run.config,
          agentId: run.agentId,
          runId,
          runSessionKey: run.sessionKey,
          toolsAllow: request.toolsAllow,
          ...(beforePreparation ? { beforePreparation } : {}),
        });
        const { result: minted } = scheduledExecution;
        if (minted.status === "fail" && isOwnerAccessMissing(new Error(minted.error))) {
          throw new CronHostRefusalError(minted.error);
        }
        if (
          minted.status === "ready" &&
          minted.facts.resources.sandbox.basis.some((basis) => basis !== "agent-config")
        ) {
          scheduledExecution.release();
          throw new TypeError(
            operatorRefusalText("automation-script-source-unsupported", "authorize this script"),
          );
        }
        return scheduledExecution;
      };
      if (!request.agentId?.trim()) {
        await evaluationScope.wait(async () => {
          const checked = await admitScript(resolveTriggerRun(request), true);
          checked.release();
          if (checked.result.status !== "ready") {
            throw new Error(
              checked.result.status === "fail"
                ? checked.result.error
                : SCHEDULED_PARENT_UNAVAILABLE_ERROR,
            );
          }
        });
      }
      const { runtime, release } = await resolveCachedRuntime(request, evaluationScope, {
        cancelSignal: params.abortSignal,
        wallClockMs: params.wallClockMs,
      });
      releaseRuntime = release;
      const scheduledExecution = await admitScript(runtime.context);
      admission = prepareCronRunAdmission({
        scheduledExecution,
        cfg: runtime.context.config,
        runId,
        agentId: runtime.context.agentId,
        sessionKey: runtime.context.sessionKey,
        jobId: params.job.id,
        deliveryAttemptFence: params.deliveryAttemptFence,
        toolsAllow: request.toolsAllow,
        scheduledToolPolicy: runtime.scheduledToolPolicy,
        channelRequester: resolveCronAuthenticatedChannelRequester(job),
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
      const { script, state: triggerState } = await observePrAutoFix(
        params,
        caller,
        evaluationScope,
        assertActive,
      );
      const toolAuthority = readScheduledScriptSenderBit(admitted);
      let tools = await withPluginRuntimeRegistryScope(runtime.pluginRegistry, () =>
        runtime.createTools(
          admitted,
          evaluationScope.signal,
          admission?.messageActionTurnCapability,
          toolAuthority,
        ),
      );
      assertActive();
      if (cronScriptReferencesMcp(script)) {
        const reservedToolNames = tools.map((tool) => tool.name);
        mcp = await withPluginRuntimeRegistryScope(runtime.pluginRegistry, () =>
          runtime.acquireMcpTools?.(admitted, script, reservedToolNames, toolAuthority),
        );
      }
      let mcpUnavailable: string | undefined;
      if (mcp) {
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
          hookContext: { ...runtime.context, runId, trace: getCronExecutionTrace(job.id) },
        });
        const remainingWallClockMs = Math.ceil(evaluationScope.deadline - performance.now());
        if (remainingWallClockMs <= 0) {
          throw new CodeModeHeadlessTimeoutError(`${params.label} timed out`);
        }
        const result = await runHeadless({
          ctx,
          code: script,
          wallClockMs: remainingWallClockMs,
          maxToolCalls: params.maxToolCalls,
          extraNamespaces: [triggerStateNamespace(triggerState, params.streamBatch)],
          signal: evaluationScope.signal,
        });
        if (result.status === "failed") {
          return scriptFailure(
            mcpUnavailable ? `${result.error} (${mcpUnavailable})` : result.error,
            result.code,
          );
        }
        assertActive();
        return { kind: "completed" as const, result, sessionKey: runtime.context.sessionKey };
      });
    } catch (error) {
      if (isOperatorAuthorityUnavailable(error) || error instanceof CronHostRefusalError) {
        throw error;
      }
      const refusal = cronCreatorChannelRefusal(error);
      if (refusal) {
        return { kind: "error", code: "internal_error", ...refusal };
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
