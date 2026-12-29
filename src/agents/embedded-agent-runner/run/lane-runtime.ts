import {
  addTimerTimeoutGraceMs,
  MAX_TIMER_TIMEOUT_MS,
} from "@openclaw/normalization-core/number-coercion";
import { resolveTimeoutMs } from "../../../config/timeout-defaults.js";
import type { CommandQueueEnqueueOptions } from "../../../process/command-queue.types.js";
import { DEFAULT_AGENT_TIMEOUT_MS } from "../../timeout.js";
import type { RunEmbeddedAgentParams } from "./params.js";

export const EMBEDDED_RUN_LANE_TIMEOUT_GRACE_MS = 30_000;

export function resolveEmbeddedRunLaneTimeoutGraceMs(): number {
  return resolveTimeoutMs(
    "agents.embedded-run-lane-timeout-grace",
    EMBEDDED_RUN_LANE_TIMEOUT_GRACE_MS,
  );
}

export function resolveEmbeddedRunLaneTimeoutMs(
  timeoutMs: number,
  graceMs = resolveEmbeddedRunLaneTimeoutGraceMs(),
): number {
  const defaultLaneTimeoutMs = DEFAULT_AGENT_TIMEOUT_MS + graceMs;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs >= MAX_TIMER_TIMEOUT_MS) {
    return defaultLaneTimeoutMs;
  }
  return addTimerTimeoutGraceMs(Math.floor(timeoutMs), graceMs) ?? defaultLaneTimeoutMs;
}

export function resolveEmbeddedRunSessionLanePolicy(
  trigger: RunEmbeddedAgentParams["trigger"],
  inputProvenance?: RunEmbeddedAgentParams["inputProvenance"],
): {
  priority: CommandQueueEnqueueOptions["priority"];
  canResumeAcrossRotation: boolean;
} {
  const triggerPriority =
    trigger === "user" || trigger === "manual"
      ? "foreground"
      : ["cron", "memory", "overflow"].includes(trigger ?? "")
        ? "background"
        : "normal";
  return {
    priority: inputProvenance?.kind === "inter_session" ? "background" : triggerPriority,
    canResumeAcrossRotation: triggerPriority === "foreground",
  };
}
