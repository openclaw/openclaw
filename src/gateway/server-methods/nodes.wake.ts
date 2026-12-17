import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { NodePairingGeneration } from "../../infra/device-pairing-node-state.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  clearApnsRegistrationIfCurrent,
  loadApnsRegistration,
  sendApnsAlert,
  sendApnsBackgroundWake,
  shouldClearStoredApnsRegistration,
} from "../../infra/push-apns.js";
import { sleep } from "../../utils/sleep.js";
import type { NodeSession } from "../node-registry.js";
import type { NodeWakeAttempt } from "../node-wake-state-store.js";
import {
  captureNodeWakeLifecycle,
  isNodeWakeLifecycleCurrent,
  NODE_WAKE_RECONNECT_POLL_MS,
  NODE_WAKE_RECONNECT_WAIT_MS,
  releaseNodeWakeLifecycle,
  runNodeWakeAttempt,
  runNodeWakeNudgeAttempt,
  type NodeWakeLifecycle,
  type NodeWakeNudgeAttempt,
} from "../node-wake-state.js";
import { resolveNodePushTransport } from "./node-push-transport.js";
import { nodeInvokePolicy } from "./nodes-policy.js";
import { isNodePushAttemptCurrent, resolveDispatchableNodeSession } from "./nodes.shared.js";

type ApnsPushOutcome =
  | { kind: "invalidated"; sent?: boolean }
  | { kind: "no-registration" }
  | { kind: "no-auth"; apnsReason: string }
  | { kind: "result"; ok: boolean; status: number; reason?: string }
  | { kind: "error"; attempted: boolean; apnsReason: string };

async function withNodeWakeLifecycle<T>(
  nodeId: string,
  opts: { lifecycle?: NodeWakeLifecycle; generation?: NodePairingGeneration } | undefined,
  run: (
    lifecycle: NodeWakeLifecycle,
    pairingGeneration: string | undefined,
    isAttemptCurrent: () => Promise<boolean>,
  ) => Promise<T>,
): Promise<T> {
  const pairingGeneration = opts?.generation?.key;
  const lifecycle = opts?.lifecycle ?? captureNodeWakeLifecycle(nodeId, pairingGeneration);
  const isAttemptCurrent = () =>
    isNodePushAttemptCurrent({ nodeId, lifecycle, generation: opts?.generation });
  try {
    return await run(lifecycle, pairingGeneration, isAttemptCurrent);
  } finally {
    if (opts?.lifecycle === undefined) {
      releaseNodeWakeLifecycle(nodeId, lifecycle);
    }
  }
}

async function dispatchApnsPushAttempt(params: {
  nodeId: string;
  cfg?: OpenClawConfig;
  isAttemptCurrent: () => Promise<boolean>;
  beforeSend?: () => void;
  checkCurrentAfterCleanup?: boolean;
  send: (
    transport: Extract<
      Awaited<ReturnType<typeof resolveNodePushTransport>>,
      { ok: true }
    >["transport"],
  ) => Promise<{ ok: boolean; status: number; reason?: string }>;
}): Promise<ApnsPushOutcome> {
  let attempted = false;
  try {
    if (!(await params.isAttemptCurrent())) {
      return { kind: "invalidated" };
    }
    const registration = await loadApnsRegistration(params.nodeId);
    if (!(await params.isAttemptCurrent())) {
      return { kind: "invalidated" };
    }
    if (!registration) {
      return { kind: "no-registration" };
    }
    const transport = await resolveNodePushTransport(registration, params.cfg);
    if (!transport.ok) {
      return { kind: "no-auth", apnsReason: transport.error };
    }
    if (!(await params.isAttemptCurrent())) {
      return { kind: "invalidated" };
    }
    attempted = true;
    params.beforeSend?.();
    const result = await params.send(transport.transport);
    if (!(await params.isAttemptCurrent())) {
      return { kind: "invalidated", sent: result.ok };
    }
    if (shouldClearStoredApnsRegistration({ registration, result })) {
      await clearApnsRegistrationIfCurrent({ nodeId: params.nodeId, registration });
    }
    if (params.checkCurrentAfterCleanup && !(await params.isAttemptCurrent())) {
      return { kind: "invalidated", sent: result.ok };
    }
    return { kind: "result", ok: result.ok, status: result.status, reason: result.reason };
  } catch (err) {
    return (await params.isAttemptCurrent())
      ? { kind: "error", attempted, apnsReason: formatErrorMessage(err) }
      : { kind: "invalidated" };
  }
}

export async function maybeWakeNodeWithApns(
  nodeId: string,
  opts?: {
    force?: boolean;
    wakeReason?: string;
    cfg?: OpenClawConfig;
    lifecycle?: NodeWakeLifecycle;
    generation?: NodePairingGeneration;
  },
): Promise<NodeWakeAttempt> {
  const invalidated: NodeWakeAttempt = {
    available: false,
    throttled: false,
    path: "invalidated",
    durationMs: 0,
  };
  return await withNodeWakeLifecycle(
    nodeId,
    opts,
    async (lifecycle, pairingGeneration, isAttemptCurrent) => {
      if (!(await isAttemptCurrent())) {
        return invalidated;
      }
      const result = await runNodeWakeAttempt({
        nodeId,
        pairingGeneration,
        force: opts?.force === true,
        throttleMs: nodeInvokePolicy.wakeThrottleMs,
        attempt: async (markAttempted) => {
          const startedAtMs = performance.now();
          const outcome = await dispatchApnsPushAttempt({
            nodeId,
            cfg: opts?.cfg,
            isAttemptCurrent,
            beforeSend: markAttempted,
            send: (transport) =>
              sendApnsBackgroundWake({
                ...transport,
                nodeId,
                wakeReason: opts?.wakeReason ?? "node.invoke",
                signal: lifecycle,
                isCurrent: isAttemptCurrent,
              }),
          });
          const durationMs = Math.round(performance.now() - startedAtMs);
          return outcome.kind === "result"
            ? {
                available: true,
                throttled: false,
                path: outcome.ok ? "sent" : "send-error",
                apnsStatus: outcome.status,
                apnsReason: outcome.reason,
                durationMs,
              }
            : {
                available: outcome.kind === "error" ? outcome.attempted : false,
                throttled: false,
                path: outcome.kind === "error" ? "send-error" : outcome.kind,
                ...("apnsReason" in outcome ? { apnsReason: outcome.apnsReason } : {}),
                durationMs,
              };
        },
      });
      return (await isAttemptCurrent()) ? result : invalidated;
    },
  );
}

export async function maybeSendNodeWakeNudge(
  nodeId: string,
  opts?: {
    cfg?: OpenClawConfig;
    lifecycle?: NodeWakeLifecycle;
    generation?: NodePairingGeneration;
  },
): Promise<NodeWakeNudgeAttempt> {
  const startedAtMs = performance.now();
  const withDuration = (
    attempt: Omit<NodeWakeNudgeAttempt, "durationMs">,
  ): NodeWakeNudgeAttempt => ({
    ...attempt,
    durationMs: Math.round(performance.now() - startedAtMs),
  });
  return await withNodeWakeLifecycle(
    nodeId,
    opts,
    async (lifecycle, pairingGeneration, isAttemptCurrent) => {
      if (!(await isAttemptCurrent())) {
        return withDuration({ sent: false, throttled: false, reason: "invalidated" });
      }
      return await runNodeWakeNudgeAttempt({
        nodeId,
        pairingGeneration,
        throttleMs: nodeInvokePolicy.wakeNudgeThrottleMs,
        throttled: () => withDuration({ sent: false, throttled: true, reason: "throttled" }),
        attempt: async () => {
          const outcome = await dispatchApnsPushAttempt({
            nodeId,
            cfg: opts?.cfg,
            isAttemptCurrent,
            checkCurrentAfterCleanup: true,
            send: (transport) =>
              sendApnsAlert({
                ...transport,
                nodeId,
                title: "OpenClaw needs a quick reopen",
                body: "Tap to reopen OpenClaw and restore the node connection.",
                signal: lifecycle,
                isCurrent: isAttemptCurrent,
              }),
          });
          return withDuration(
            outcome.kind === "result"
              ? {
                  sent: outcome.ok,
                  throttled: false,
                  reason: outcome.ok ? "sent" : "apns-not-ok",
                  apnsStatus: outcome.status,
                  apnsReason: outcome.reason,
                }
              : {
                  sent: outcome.kind === "invalidated" ? (outcome.sent ?? false) : false,
                  throttled: false,
                  reason: outcome.kind === "error" ? "send-error" : outcome.kind,
                  ...("apnsReason" in outcome ? { apnsReason: outcome.apnsReason } : {}),
                },
          );
        },
      });
    },
  );
}

export async function waitForNodeReconnect(params: {
  nodeId: string;
  context: {
    nodeRegistry: {
      get: (nodeId: string) => NodeSession | undefined;
      getForPairingGeneration: (
        nodeId: string,
        pairingGeneration: string,
      ) => NodeSession | undefined;
    };
  };
  timeoutMs?: number;
  lifecycle?: NodeWakeLifecycle;
  pairingGeneration?: string;
}): Promise<boolean> {
  const timeoutMs = resolveTimerTimeoutMs(params.timeoutMs, NODE_WAKE_RECONNECT_WAIT_MS, 1);
  const deadline = performance.now() + timeoutMs;

  for (;;) {
    const beforeDeadline = performance.now() < deadline;
    if (
      params.lifecycle &&
      !isNodeWakeLifecycleCurrent(params.nodeId, params.lifecycle, params.pairingGeneration)
    ) {
      return false;
    }
    const session = params.pairingGeneration
      ? params.context.nodeRegistry.getForPairingGeneration(params.nodeId, params.pairingGeneration)
      : params.context.nodeRegistry.get(params.nodeId);
    if (resolveDispatchableNodeSession(session)) {
      return true;
    }
    if (!beforeDeadline) {
      return false;
    }
    await sleep(Math.min(NODE_WAKE_RECONNECT_POLL_MS, Math.max(0, deadline - performance.now())));
  }
}
