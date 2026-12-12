import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { truncateCodePoints } from "@openclaw/normalization-core/code-points";
import type { WorkerToolSurface } from "../../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { checkWorkerProtocolJson } from "../../../packages/gateway-protocol/src/schema/worker-protocol-primitives.js";
import {
  WORKER_PROTOCOL_MAX_TOOL_ADMISSION_PAYLOAD_BYTES,
  WORKER_PROTOCOL_MAX_TOOL_ADMISSION_REASON_LENGTH,
  WORKER_TOOL_ADMISSION_INTERACTIVE_PROTOCOL_FEATURE,
  WORKER_TOOL_ADMISSION_PROTOCOL_FEATURE,
  type WorkerToolAdmissionParams,
  type WorkerToolAdmissionResult,
} from "../../../packages/gateway-protocol/src/schema/worker-tool-admission.js";
import {
  hasBeforeToolCallPolicy,
  runBeforeToolCallHookForRun,
} from "../../agents/agent-tools.before-tool-call.policy.js";
import { buildHarnessHostRequester } from "../../agents/harness/host-requester.js";
import type { PreparedModelRuntimeSnapshot } from "../../agents/prepared-model-runtime.js";
import type { SessionPlacementTurnParams } from "../../agents/session-placement-admission.js";
import { normalizeToolPolicyName } from "../../agents/tool-policy.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { getActiveDiagnosticTraceContext } from "../../infra/diagnostic-trace-context.js";
import { buildAgentHookContextChannelFields } from "../../plugins/hook-agent-context.js";
import { getGlobalHookRunnerRegistry } from "../../plugins/hook-runner-global-state.js";
import { getToolHookMatcherScope } from "../../plugins/hooks.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { mergePluginToolMatcherScopes } from "../../plugins/tool-hook-matcher.js";
import { getTrustedToolPolicyMatcherScope } from "../../plugins/trusted-tool-policy.js";
import { isPlainObject } from "../../utils.js";
import { StaleWorkerBuildError } from "./admission.js";
import type { WorkerConnectionIdentity } from "./connection-identity.js";
import type { WorkerSessionTurnClaim } from "./placement-record.js";
import {
  assertWorkerTurnInputAdmitted,
  bindWorkerTurnToolAdmission,
  getWorkerTurnToolAdmission,
  type WorkerTurnExecutionIdentityStore,
} from "./placement-turn-claim-events.js";
import { workerApprovalTurnSource } from "./worker-approval-turn-source.js";
import type { WorkerGatewayToolRuntime } from "./worker-gateway-tool-contract.js";
import type { WorkerToolAdmissionOwner } from "./worker-tool-admission-contract.js";
import type { WorkerTurnRpcOptions } from "./worker-turn-rpc.types.js";

type WorkerPlacementToolAdmissionScope = Readonly<{
  matchAll: boolean;
  toolNames: readonly string[];
  allowedTools: ReadonlyMap<string, string>;
  toolOwnerPluginIds: ReadonlyMap<string, string>;
}>;

const MAX_WORKER_TOOL_ADMISSIONS_PER_TURN = 10_000;

const blockedFailure = (reason: string): WorkerToolAdmissionResult => ({
  outcome: "failure",
  deniedReason: "plugin-before-tool-call",
  disposition: "blocked",
  reason,
});

/** Resolve which placement tools on this surface match active before_tool_call policy. */
function resolveWorkerPlacementToolAdmissionScope(
  surface: WorkerToolSurface,
): WorkerPlacementToolAdmissionScope | undefined {
  if (!hasBeforeToolCallPolicy()) {
    return undefined;
  }
  const placementTools = new Map<string, string>();
  const toolOwnerPluginIds = new Map<string, string>();
  for (const entry of surface.tools) {
    if (entry.execution !== "placement") {
      continue;
    }
    const name = normalizeToolPolicyName(entry.definition.name);
    if (!placementTools.has(name)) {
      placementTools.set(name, entry.id);
    }
    if (entry.plugin?.pluginId && !toolOwnerPluginIds.has(name)) {
      toolOwnerPluginIds.set(name, entry.plugin.pluginId);
    }
  }
  if (placementTools.size === 0) {
    return undefined;
  }
  const registry = getGlobalHookRunnerRegistry();
  const scope = registry
    ? mergePluginToolMatcherScopes([
        getToolHookMatcherScope(registry, "before_tool_call"),
        getTrustedToolPolicyMatcherScope(registry),
      ])
    : undefined;
  const matchAll = !scope || scope.matchAll;
  const allowedTools = matchAll
    ? placementTools
    : new Map([...placementTools].filter(([name]) => scope.toolNames.includes(name)));
  if (allowedTools.size === 0) {
    return undefined;
  }
  return Object.freeze({
    matchAll,
    toolNames: Object.freeze([...allowedTools.keys()]),
    allowedTools,
    toolOwnerPluginIds,
  });
}

function prepareWorkerToolAdmission(params: {
  scope: WorkerPlacementToolAdmissionScope;
  interactive: boolean;
  toolRuntime: Pick<WorkerGatewayToolRuntime, "recordPlacementToolPolicyDenial">;
  runtime: PreparedModelRuntimeSnapshot;
  turn: SessionPlacementTurnParams;
  placement: { agentId: string; sessionId: string; sessionKey: string; remoteWorkspaceDir: string };
  assertActive: () => void;
  signal: AbortSignal;
}): WorkerToolAdmissionOwner {
  const runInTurnContext = AsyncLocalStorage.snapshot();
  const requester = buildHarnessHostRequester(params.turn);
  const trace = getActiveDiagnosticTraceContext();
  const { approvalOrigin, ...turnSource } = workerApprovalTurnSource(params.turn);
  const callerSource = {
    ...turnSource,
    approvalOrigin,
    gatewayUiCommandTarget: params.turn.gatewayUiCommandTarget,
  };
  const baseHookContext = Object.freeze({
    agentId: params.placement.agentId,
    config: params.runtime.config,
    cwd: params.placement.remoteWorkspaceDir,
    remoteCwd: true,
    workspaceDir: params.placement.remoteWorkspaceDir,
    sessionKey: params.placement.sessionKey,
    sessionId: params.placement.sessionId,
    runId: params.turn.runId,
    ...buildAgentHookContextChannelFields(params.turn),
    ...(Object.keys(requester).length > 0 ? { requester: Object.freeze(requester) } : {}),
    ...(trace ? { trace } : {}),
    trigger: params.turn.trigger,
    approvalReviewerDeviceId: params.turn.approvalReviewerDeviceId,
    ...turnSource,
  });
  const seenAttemptIds = new Set<string>();

  return Object.freeze({
    matchAll: params.scope.matchAll,
    toolNames: params.scope.toolNames,
    admit(request, authority): Promise<WorkerToolAdmissionResult> {
      // Restore turn context first so the RPC caller identity stays innermost.
      return runInTurnContext(() =>
        authority.runWithCaller(callerSource, async (operationalRunInstance) => {
          const signal = authority.signal
            ? AbortSignal.any([params.signal, authority.signal])
            : params.signal;
          const assertCurrent = () => {
            signal.throwIfAborted();
            params.assertActive();
            authority.assertCurrent();
          };
          assertCurrent();
          const toolName = normalizeToolPolicyName(request.toolName);
          const toolId = params.scope.allowedTools.get(toolName);
          if (toolId === undefined) {
            return blockedFailure(
              `Tool "${toolName}" is not eligible for worker placement admission`,
            );
          }
          if (request.attemptId) {
            if (seenAttemptIds.has(request.attemptId)) {
              return blockedFailure("Duplicate worker tool attempt admission rejected");
            }
            if (seenAttemptIds.size >= MAX_WORKER_TOOL_ADMISSIONS_PER_TURN) {
              return blockedFailure("Worker tool admission limit exceeded for this turn");
            }
            seenAttemptIds.add(request.attemptId);
          }
          const inputParams = isPlainObject(request.params) ? request.params : {};
          const toolOwnerPluginId = params.scope.toolOwnerPluginIds.get(toolName);
          const outcome = await withPluginRuntimeGenerationScope(params.runtime, () =>
            runBeforeToolCallHookForRun(
              {
                toolName,
                // A trusted policy can edit even nested arguments in place. Keep the
                // original wire input intact to decide whether the worker needs a rewrite.
                params: structuredClone(inputParams),
                toolCallId: request.toolCallId,
                ...(request.attemptId ? { attemptId: request.attemptId } : {}),
                ctx: toolOwnerPluginId
                  ? { ...baseHookContext, toolOwnerPluginId }
                  : baseHookContext,
                signal,
                approvalMode: params.interactive ? "request" : "deny",
              },
              operationalRunInstance,
            ),
          );
          assertCurrent();
          if (outcome.blocked) {
            const reason =
              truncateCodePoints(
                outcome.reason,
                WORKER_PROTOCOL_MAX_TOOL_ADMISSION_REASON_LENGTH,
              ) || "Tool call blocked by Gateway policy";
            const deniedReason = outcome.deniedReason ? { deniedReason: outcome.deniedReason } : {};
            if (outcome.kind === "veto") {
              if (outcome.genericDecision) {
                params.toolRuntime.recordPlacementToolPolicyDenial(toolId, request.toolCallId);
              }
              return { outcome: "veto", reason, ...deniedReason };
            }
            return {
              outcome: "failure",
              reason,
              disposition: outcome.disposition,
              ...deniedReason,
            };
          }
          if (!isPlainObject(outcome.params) || checkWorkerProtocolJson(outcome.params)) {
            return blockedFailure(
              "Rewritten tool parameters are not representable over the worker protocol",
            );
          }
          let encoded: string;
          try {
            encoded = JSON.stringify({ outcome: "allow", params: outcome.params });
          } catch {
            return blockedFailure("Rewritten tool parameters are not JSON-serializable");
          }
          if (!params.interactive) {
            if (
              !isDeepStrictEqual(outcome.params, inputParams) ||
              encoded !== JSON.stringify({ outcome: "allow", params: inputParams })
            ) {
              return blockedFailure(
                "Worker placement tool admission does not support parameter rewrites",
              );
            }
            return { outcome: "allow" };
          }
          if (
            Buffer.byteLength(encoded, "utf8") > WORKER_PROTOCOL_MAX_TOOL_ADMISSION_PAYLOAD_BYTES
          ) {
            return blockedFailure("Rewritten tool parameters exceed worker protocol limits");
          }
          const rewritten: unknown = JSON.parse(encoded);
          if (
            !isPlainObject(rewritten) ||
            !isPlainObject(rewritten.params) ||
            !isDeepStrictEqual(outcome.params, rewritten.params)
          ) {
            return blockedFailure("Rewritten tool parameters change during JSON serialization");
          }
          // A bare allow tells the worker to reuse its original prepared object.
          if (encoded === JSON.stringify({ outcome: "allow", params: inputParams })) {
            return { outcome: "allow" };
          }
          return { outcome: "allow", params: rewritten.params };
        }),
      );
    },
  });
}

export function bindWorkerTurnPlacementToolAdmission(
  params: {
    placements: WorkerTurnExecutionIdentityStore;
    turnClaim: WorkerSessionTurnClaim;
    placement: {
      agentId: string;
      sessionId: string;
      sessionKey: string;
      remoteWorkspaceDir: string;
    };
  },
  prepared: {
    surface: WorkerToolSurface;
    toolRuntime: WorkerGatewayToolRuntime;
    identity: Pick<WorkerConnectionIdentity, "protocolFeatures">;
    preparedModelRuntime: PreparedModelRuntimeSnapshot;
    turn: SessionPlacementTurnParams;
    assertCurrent: () => void;
  },
  runPrepared: <T>(run: () => T) => T,
  signal: AbortSignal,
): void {
  const scope = runPrepared(() => resolveWorkerPlacementToolAdmissionScope(prepared.surface));
  if (!scope) {
    return;
  }
  if (!prepared.identity.protocolFeatures.includes(WORKER_TOOL_ADMISSION_PROTOCOL_FEATURE)) {
    throw new StaleWorkerBuildError();
  }
  bindWorkerTurnToolAdmission(
    params.placements,
    params.turnClaim,
    prepareWorkerToolAdmission({
      scope,
      interactive: prepared.identity.protocolFeatures.includes(
        WORKER_TOOL_ADMISSION_INTERACTIVE_PROTOCOL_FEATURE,
      ),
      toolRuntime: prepared.toolRuntime,
      runtime: prepared.preparedModelRuntime,
      turn: prepared.turn,
      placement: params.placement,
      assertActive: prepared.assertCurrent,
      signal,
    }),
  );
}

export function createWorkerToolAdmissionRpc(
  options: Pick<WorkerTurnRpcOptions, "placementStore" | "resolveGatewayContext">,
  validate: (identity: WorkerConnectionIdentity, request: WorkerToolAdmissionParams) => boolean,
) {
  return async (
    identity: WorkerConnectionIdentity,
    request: WorkerToolAdmissionParams,
    signal?: AbortSignal,
  ) => {
    const source = identity.turnClaim
      ? options.placementStore?.getExecutionIdentityCapability?.(identity.turnClaim)
      : undefined;
    const toolAdmission = getWorkerTurnToolAdmission(identity);
    const normalizedToolName = normalizeToolPolicyName(request.toolName);
    const assertCurrent = () => {
      signal?.throwIfAborted();
      if (
        !validate(identity, request) ||
        !source ||
        !toolAdmission ||
        getWorkerTurnToolAdmission(identity) !== toolAdmission ||
        !identity.turnClaim ||
        !options.placementStore?.isWorkerTurnToolAuthorized(identity.turnClaim, normalizedToolName)
      ) {
        throw new Error("Worker tool admission ended with its turn. Start a new turn.");
      }
      source.receiptAuthority();
      assertWorkerTurnInputAdmitted(identity);
    };
    assertCurrent();
    if (!source || !toolAdmission) {
      throw new Error("Worker tool admission owner is unavailable");
    }
    const result = await toolAdmission.admit(request, {
      runWithCaller: (turnSource, run) =>
        source.run((owner) =>
          withGatewayToolCallerIdentity(
            {
              ...owner,
              ...turnSource,
              gatewayContextResolver: options.resolveGatewayContext,
              approvalAuthority: owner.delegatedAuthority,
              receiptAuthority: assertCurrent,
              workerTurnClaim: owner.turnClaim,
              workerTurnExecutionIdentityCapability: source,
              ...(signal ? { approvalSignals: [signal] } : {}),
            },
            () => run(owner.operationalRunInstance),
          ),
        ),
      assertCurrent,
      signal,
    });
    assertCurrent();
    return { ok: true as const, result };
  };
}
