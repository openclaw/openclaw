import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import type { WorkerToolSurface } from "../../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { checkWorkerProtocolJson } from "../../../packages/gateway-protocol/src/schema/worker-protocol-primitives.js";
import {
  WORKER_PROTOCOL_MAX_TOOL_ADMISSION_PAYLOAD_BYTES,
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
import type { WorkerToolAdmissionOwner } from "./worker-tool-admission-contract.js";
import type { WorkerTurnRpcOptions } from "./worker-turn-rpc.types.js";

const MAX_WORKER_TOOL_ADMISSIONS_PER_TURN = 4_096;

export type WorkerPlacementToolAdmissionScope = Readonly<{
  matchAll: boolean;
  toolNames: readonly string[];
  allowedTools: ReadonlySet<string>;
  toolOwnerPluginIds: ReadonlyMap<string, string>;
}>;

/** Resolve which placement tools on this surface match active before_tool_call policy. */
export function resolveWorkerPlacementToolAdmissionScope(
  surface: WorkerToolSurface,
): WorkerPlacementToolAdmissionScope | undefined {
  if (!hasBeforeToolCallPolicy()) {
    return undefined;
  }
  const placementTools: string[] = [];
  const seen = new Set<string>();
  const toolOwnerPluginIds = new Map<string, string>();
  for (const entry of surface.tools) {
    if (entry.execution !== "placement") {
      continue;
    }
    const normalized = normalizeToolPolicyName(entry.definition.name);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      placementTools.push(normalized);
    }
    if (entry.plugin?.pluginId && !toolOwnerPluginIds.has(normalized)) {
      toolOwnerPluginIds.set(normalized, entry.plugin.pluginId);
    }
  }
  if (placementTools.length === 0) {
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
  const matched = matchAll
    ? placementTools
    : placementTools.filter((name) => scope.toolNames.includes(name));
  if (matched.length === 0) {
    return undefined;
  }
  return Object.freeze({
    matchAll,
    toolNames: Object.freeze(matched),
    allowedTools: new Set(matched),
    toolOwnerPluginIds,
  });
}

export function prepareWorkerToolAdmission(params: {
  scope: WorkerPlacementToolAdmissionScope;
  runtime: PreparedModelRuntimeSnapshot;
  turn: SessionPlacementTurnParams;
  placement: {
    agentId: string;
    sessionId: string;
    sessionKey: string;
    remoteWorkspaceDir: string;
  };
  assertActive: () => void;
  signal: AbortSignal;
}): WorkerToolAdmissionOwner {
  // Retain the launching turn's async context and pinned plugin generation across RPC calls.
  const runInTurnContext = AsyncLocalStorage.snapshot();
  const requester = buildHarnessHostRequester(params.turn);
  const channelFields = buildAgentHookContextChannelFields(params.turn);
  const trace = getActiveDiagnosticTraceContext();
  const baseHookContext = Object.freeze({
    agentId: params.placement.agentId,
    config: params.runtime.config,
    cwd: params.placement.remoteWorkspaceDir,
    remoteCwd: true,
    workspaceDir: params.placement.remoteWorkspaceDir,
    sessionKey: params.placement.sessionKey,
    sessionId: params.placement.sessionId,
    runId: params.turn.runId,
    ...channelFields,
    ...(Object.keys(requester).length > 0 ? { requester: Object.freeze(requester) } : {}),
    ...(trace ? { trace } : {}),
    trigger: params.turn.trigger,
    approvalReviewerDeviceId: params.turn.approvalReviewerDeviceId,
    turnSourceChannel: params.turn.messageChannel ?? params.turn.messageProvider,
    turnSourceTo: params.turn.currentMessagingTarget ?? params.turn.currentChannelId,
    turnSourceAccountId: params.turn.agentAccountId,
    turnSourceThreadId: params.turn.currentThreadTs,
  });
  let admissionCount = 0;
  const seenAttemptIds = new Set<string>();

  return Object.freeze({
    matchAll: params.scope.matchAll,
    toolNames: params.scope.toolNames,
    admit(request, authority): Promise<WorkerToolAdmissionResult> {
      return runInTurnContext(async (): Promise<WorkerToolAdmissionResult> => {
        const signal = authority.signal
          ? AbortSignal.any([params.signal, authority.signal])
          : params.signal;
        const assertCurrent = () => {
          signal.throwIfAborted();
          params.assertActive();
          authority.assertCurrent();
        };
        assertCurrent();
        if (request.runId !== params.turn.runId) {
          throw new Error("Worker tool admission runId does not match the active turn");
        }
        const toolName = normalizeToolPolicyName(request.toolName);
        if (!params.scope.allowedTools.has(toolName)) {
          return {
            outcome: "failure",
            deniedReason: "plugin-before-tool-call",
            disposition: "blocked",
            reason: `Tool "${toolName}" is not eligible for worker placement admission`,
          };
        }
        if (admissionCount >= MAX_WORKER_TOOL_ADMISSIONS_PER_TURN) {
          return {
            outcome: "failure",
            deniedReason: "plugin-before-tool-call",
            disposition: "blocked",
            reason: "Worker turn exceeded tool admission request limit",
          };
        }
        if (request.attemptId) {
          if (seenAttemptIds.has(request.attemptId)) {
            return {
              outcome: "failure",
              deniedReason: "plugin-before-tool-call",
              disposition: "blocked",
              reason: "Duplicate worker tool attempt admission rejected",
            };
          }
          seenAttemptIds.add(request.attemptId);
        }
        admissionCount += 1;
        const inputParams: Record<string, unknown> = isPlainObject(request.params)
          ? request.params
          : {};
        const toolOwnerPluginId = params.scope.toolOwnerPluginIds.get(toolName);
        const outcome = await withPluginRuntimeGenerationScope(params.runtime, () =>
          runBeforeToolCallHookForRun(
            {
              toolName,
              params: inputParams,
              toolCallId: request.toolCallId,
              ...(request.attemptId ? { attemptId: request.attemptId } : {}),
              ctx: toolOwnerPluginId ? { ...baseHookContext, toolOwnerPluginId } : baseHookContext,
              signal,
              approvalMode: "request",
            },
            authority.owner.operationalRunInstance,
          ),
        );
        assertCurrent();
        if (outcome.blocked) {
          if (outcome.kind === "veto") {
            return {
              outcome: "veto",
              reason: outcome.reason,
              ...(outcome.deniedReason ? { deniedReason: outcome.deniedReason } : {}),
            };
          }
          return {
            outcome: "failure",
            reason: outcome.reason,
            ...(outcome.deniedReason ? { deniedReason: outcome.deniedReason } : {}),
            disposition: outcome.disposition,
          };
        }
        if (isDeepStrictEqual(inputParams, outcome.params)) {
          return { outcome: "allow" };
        }
        if (!isPlainObject(outcome.params) || checkWorkerProtocolJson(outcome.params)) {
          return {
            outcome: "failure",
            deniedReason: "plugin-before-tool-call",
            disposition: "blocked",
            reason: "Rewritten tool parameters are not representable over the worker protocol",
          };
        }
        const rewritten: WorkerToolAdmissionResult = { outcome: "allow", params: outcome.params };
        if (
          Buffer.byteLength(JSON.stringify(rewritten), "utf8") >
          WORKER_PROTOCOL_MAX_TOOL_ADMISSION_PAYLOAD_BYTES
        ) {
          return {
            outcome: "failure",
            deniedReason: "plugin-before-tool-call",
            disposition: "blocked",
            reason: "Rewritten tool parameters exceed worker protocol limits",
          };
        }
        return rewritten;
      });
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
  validate: (
    identity: WorkerConnectionIdentity,
    epoch: number,
    request: { kind: "session-tool" },
  ) => { ok: boolean },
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
      const current = validate(identity, identity.ownerEpoch, { kind: "session-tool" });
      if (
        !current.ok ||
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
    const result = await source.run((owner) =>
      withGatewayToolCallerIdentity(
        {
          ...owner,
          gatewayContextResolver: options.resolveGatewayContext,
          approvalAuthority: owner.delegatedAuthority,
          receiptAuthority: assertCurrent,
          workerTurnClaim: owner.turnClaim,
          workerTurnExecutionIdentityCapability: source,
          ...(signal ? { approvalSignals: [signal] } : {}),
        },
        () => toolAdmission.admit(request, { owner, assertCurrent, signal }),
      ),
    );
    assertCurrent();
    return { ok: true as const, result };
  };
}
