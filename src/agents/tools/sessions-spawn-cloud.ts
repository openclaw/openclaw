import type { SessionsDispatchResult } from "../../../packages/gateway-protocol/src/schema/session-placement.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { readGatewayRunId } from "../subagents/spawn/subagent-spawn-gateway.js";
import type { InProcessGatewayCaller } from "./in-process-gateway.js";
import { runWithScopedSessionAccess } from "./scoped-session-access.js";

export type InheritedChildPlacement = NonNullable<
  ReturnType<typeof getPluginRuntimeGatewayRequestScope>
>["inheritedChildPlacement"];

/** The placed parent's child placement, when this spawn runs inside that parent's turn. */
export function readInheritedChildPlacement(
  parentSessionKey: string | undefined,
): InheritedChildPlacement {
  const inherited = getPluginRuntimeGatewayRequestScope()?.inheritedChildPlacement;
  return inherited && parentSessionKey && inherited.parentSessionKey === parentSessionKey
    ? inherited
    : undefined;
}

export async function startVisibleCloudSession(params: {
  cfg: OpenClawConfig;
  key: string;
  sessionId: string;
  target:
    | { profileId: string; os?: string; machineClass?: string }
    | { deviceId: string }
    | { inherit: NonNullable<InheritedChildPlacement>; agentId: string };
  task: string;
  runTimeoutSeconds: number;
  callGateway: InProcessGatewayCaller;
  launchAgent: (
    request: Record<string, unknown> & { idempotencyKey: string },
    assertAdmissionCurrent: () => void,
  ) => Promise<unknown>;
  terminateRun: (runId: string) => Promise<void>;
  wasDispatched?: () => boolean;
  assertActive: () => void;
  signal?: AbortSignal;
}) {
  let acceptedRunId: string | undefined;
  const taskRunId = "visible-cloud-spawn:" + params.sessionId;
  let placement: SessionsDispatchResult["placement"] | undefined;
  try {
    return await runWithScopedSessionAccess({
      cfg: params.cfg,
      targetSessionKey: params.key,
      expectedSessionId: params.sessionId,
      signal: params.signal,
      run: async () => {
        params.assertActive();
        const dispatched =
          "inherit" in params.target
            ? await params.target.inherit.place(
                {
                  sessionId: params.sessionId,
                  sessionKey: params.key,
                  agentId: params.target.agentId,
                },
                params.assertActive,
                params.signal,
              )
            : await params.callGateway<SessionsDispatchResult>(
                "sessions.dispatch",
                { key: params.key, ...params.target },
                {
                  signal: params.signal,
                  timeoutMs: null,
                  sessionMutationCommitGuard: params.assertActive,
                },
              );
        params.assertActive();
        if (
          dispatched.key !== params.key ||
          dispatched.sessionId !== params.sessionId ||
          dispatched.placement.state !== "active"
        ) {
          throw new Error("Cloud dispatch did not confirm the created session as active");
        }
        placement = dispatched.placement;
        let admissionOpen = true;
        try {
          const response = await params.launchAgent(
            {
              sessionKey: params.key,
              sessionId: params.sessionId,
              expectedExistingSessionId: params.sessionId,
              message: params.task,
              deliver: false,
              sessionEffects: "visible",
              timeout: params.runTimeoutSeconds,
              idempotencyKey: taskRunId,
            },
            () => {
              if (!admissionOpen) {
                throw new Error("Cloud task admission has closed");
              }
              params.assertActive();
            },
          );
          acceptedRunId = readGatewayRunId(response);
        } finally {
          admissionOpen = false;
        }
        params.assertActive();
        if (!acceptedRunId) {
          throw new Error("Cloud initial task did not return a run id");
        }
        return { runStarted: true as const, runId: acceptedRunId, placement };
      },
    });
  } catch (error) {
    const mayHaveStarted = placement && (acceptedRunId || params.wasDispatched?.() !== false);
    if (mayHaveStarted) {
      await params.terminateRun(acceptedRunId ?? taskRunId);
    }
    return {
      runStarted: false as const,
      ...(acceptedRunId ? { runId: acceptedRunId } : {}),
      runError: error instanceof Error ? error.message : String(error),
      ...(placement ? { placement } : {}),
      initialTaskStatus: mayHaveStarted ? ("unknown" as const) : ("not-sent" as const),
    };
  }
}
