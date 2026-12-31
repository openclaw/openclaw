import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  GatewaySuspendPrepareResult,
  GatewaySuspendResumeResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { colorize, isRich, theme } from "../../../packages/terminal-core/src/theme.js";
import type { OutputRuntimeEnv } from "../../runtime.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { monotonicNow } from "../../shared/monotonic-time.js";
import { formatCliCommand } from "../command-format.js";
import { throwExpectedCliError } from "../expected-cli-error.js";
import type { callGatewayFromCliWithTransport } from "../gateway-rpc.js";

type SuspendRpcOpts = Parameters<typeof callGatewayFromCliWithTransport>[1];

type SuspendRpcCall = (method: string, opts: SuspendRpcOpts, params?: unknown) => Promise<unknown>;

type SuspendCliDeps = {
  callGateway: SuspendRpcCall;
  runtime: OutputRuntimeEnv;
};

const MIN_SUSPEND_POLL_DELAY_MS = 50;
const isText = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isSuspensionId = (v: unknown) => isText(v) && Array.from(v).length <= 128;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isExpiresAtMs = (v: unknown) => isNum(v) && Number.isSafeInteger(v) && v <= 8.64e15;
const isSuspendPrepareReply = (v: unknown) =>
  isRecord(v) &&
  (v.status === "draining" ||
    (v.status === "ready" && isSuspensionId(v.suspensionId) && isExpiresAtMs(v.expiresAtMs)) ||
    (v.status === "busy" &&
      isText(v.reason) &&
      isNum(v.retryAfterMs) &&
      isNum(v.activeCount) &&
      Number.isInteger(v.activeCount) &&
      Array.isArray(v.blockers) &&
      v.blockers.every((b) => isRecord(b) && typeof b.message === "string")));

export async function runGatewaySuspend(
  options: {
    rpcOpts: SuspendRpcOpts;
    requestId?: string;
    waitSeconds?: string | number;
    json?: boolean;
  },
  deps: SuspendCliDeps,
): Promise<void> {
  const requestedId = options.requestId;
  const requestId =
    requestedId === undefined ? `cli-${randomBytes(4).toString("hex")}` : requestedId.trim();
  if (requestedId !== undefined && (!requestId || requestId.length > 128)) {
    throw new Error("--request-id must contain 1 to 128 characters");
  }
  let waitMs: number | undefined;
  const waitSeconds = options.waitSeconds;
  if (waitSeconds !== undefined) {
    const seconds =
      typeof waitSeconds === "number" ? waitSeconds : Number(waitSeconds.trim() || Number.NaN);
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new Error("--wait must be a non-negative number of seconds");
    }
    waitMs = Math.floor(seconds * 1_000);
    if (!Number.isSafeInteger(waitMs)) {
      throw new Error("--wait is too large");
    }
  }
  const deadlineMs = waitMs === undefined ? undefined : monotonicNow() + waitMs;
  const maxAttempts = waitMs === undefined ? 1 : Math.ceil(waitMs / MIN_SUSPEND_POLL_DELAY_MS) + 1;
  let latest: GatewaySuspendPrepareResult | undefined;
  const signal = getAsyncWorkSignal();

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (signal?.aborted) {
      return;
    }
    if (attempt > 0 && deadlineMs !== undefined && monotonicNow() >= deadlineMs) {
      break;
    }
    latest = (await deps.callGateway("gateway.suspend.prepare", options.rpcOpts, {
      requestId,
    })) as GatewaySuspendPrepareResult;
    if (!isSuspendPrepareReply(latest)) {
      throwExpectedCliError(
        "The Gateway reply didn’t confirm whether it suspended. If you set --request-id, retry with the same ID. Otherwise, contact the Gateway admin.",
      );
    }
    if (latest.status === "ready") {
      if (options.json) {
        deps.runtime.writeJson({ ...latest, requestId });
        return;
      }
      const rich = isRich();
      deps.runtime.log(colorize(rich, theme.success, "Gateway suspension prepared."));
      deps.runtime.log(`${colorize(rich, theme.muted, "Suspension ID:")} ${latest.suspensionId}`);
      deps.runtime.log(
        `${colorize(rich, theme.muted, "Expires:")} ${new Date(latest.expiresAtMs).toISOString()} (${latest.expiresAtMs} ms)`,
      );
      const port = options.rpcOpts.localPortOverride;
      const command = `openclaw gateway resume ${latest.suspensionId}`;
      if (options.rpcOpts.url?.trim()) {
        deps.runtime.log(
          `To resume this remote Gateway, run ${formatCliCommand(command)} with the same --url and authentication options used for suspend.`,
        );
      } else {
        deps.runtime.log(
          `Resume with: ${formatCliCommand(port === undefined ? command : `${command} --port ${port}`)}`,
        );
      }
      return;
    }
    if (signal?.aborted) {
      return;
    }
    if (latest.status === "draining") {
      throw new Error("Gateway suspension unexpectedly entered drain mode");
    }

    if (deadlineMs === undefined) {
      break;
    }

    const remainingMs = deadlineMs - monotonicNow();
    if (remainingMs <= 0) {
      break;
    }
    const delayMs = Math.min(remainingMs, Math.max(MIN_SUSPEND_POLL_DELAY_MS, latest.retryAfterMs));
    try {
      await sleep(delayMs, undefined, { signal });
    } catch (error) {
      if (!signal?.aborted) {
        throw error;
      }
      return;
    }
  }

  if (!latest || latest.status !== "busy") {
    throw new Error("Gateway suspension polling ended without a result");
  }
  if (options.json) {
    deps.runtime.writeJson({ ...latest, requestId });
    deps.runtime.exit(1);
    return;
  }
  const hint =
    deadlineMs === undefined
      ? "Retry later or use --wait <seconds>."
      : "Timed out waiting for the Gateway to become idle.";
  const blockers = latest.blockers.map((blocker) => `- ${blocker.message}`);
  const message = [
    `Gateway suspension is busy (${latest.reason}; ${latest.activeCount} active).`,
    ...(blockers.length > 0 ? ["Blockers:", ...blockers] : []),
  ].join("\n");
  throw new Error(`${message}\n${hint}`);
}

export async function runGatewayResume(
  options: { rpcOpts: SuspendRpcOpts; suspensionId: string; json?: boolean },
  deps: SuspendCliDeps,
): Promise<void> {
  const result = (await deps.callGateway("gateway.suspend.resume", options.rpcOpts, {
    suspensionId: options.suspensionId,
  })) as GatewaySuspendResumeResult;
  if (typeof result?.resumed !== "boolean") {
    throwExpectedCliError(
      "The Gateway reply didn’t confirm whether it resumed. Try again, or contact the Gateway admin if the problem persists.",
    );
  }
  if (options.json) {
    deps.runtime.writeJson(result);
    return;
  }
  deps.runtime.log(
    result.resumed
      ? "Gateway resumed."
      : "No matching suspension was held (lease already expired or resumed); gateway is running.",
  );
}
