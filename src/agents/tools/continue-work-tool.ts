import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import {
  clampDelayMs,
  resolveContinuationRuntimeConfig,
} from "../../auto-reply/continuation/config.js";
import type { ContinueWorkRequest } from "../../auto-reply/continuation/types.js";
import { captureOperatorToolGatewayContinuationContext } from "../../gateway/server-plugin-in-process-authority.js";
import { formatCurrentSpanContinuationTraceparent } from "../../infra/continuation-tracer.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readNumberParam, readToolStringParam, ToolInputError } from "./common.js";

const log = createSubsystemLogger("continuation/continue-work");

export type { ContinueWorkRequest } from "../../auto-reply/continuation/types.js";

const ContinueWorkToolSchema = Type.Object({
  reason: Type.String({
    description:
      "The step you might take next, in one sentence. Give your future turn enough context to choose it again.",
    maxLength: 1024,
  }),
  delaySeconds: Type.Optional(
    Type.Number({
      minimum: 0,
      description:
        "Seconds after this reply ends. Use 0 or omit for no delay. " +
        "The receipt shows the delay after configured limits.",
    }),
  ),
});

type ContinueWorkToolOpts = {
  agentSessionKey?: string;
  requestContinuation: (request: ContinueWorkRequest) => void | Promise<void>;
};

export function createContinueWorkTool(opts: ContinueWorkToolOpts): AnyAgentTool {
  return {
    label: "Continuation",
    name: "continue_work",
    // Turn-lifecycle choice, like sessions_yield: the model must know it can arm
    // its own next turn without discovering the tool first, so Tool Search and
    // Code Mode never catalog it. Availability stays with the continuation gates.
    catalogMode: "direct-only",
    description: [
      "Ask for another turn in this session if you might have more to do. You can ask during this turn and keep working. No new message needed.",
      'While finishing the first comparison, ask for the next: continue_work({reason: "Try the empty-input counterexample on the second approach"}).',
      'Each call requests a separate future turn for a distinct check. For a build with no completion wake already arranged, another call could be continue_work({reason: "Check the build result", delaySeconds: 900}). No extra wake is needed just to wait for a worker that will report back.',
      "A request is provisional. Chain-length and token-cost limits can prevent another turn. If it comes due while you're working, it can join that turn as a note instead. Decide whether the check still matters when it arrives.",
    ].join(" "),
    parameters: ContinueWorkToolSchema,
    execute: async (_toolCallId, args) => {
      if (!isRecord(args)) {
        throw new ToolInputError("continue_work arguments must be an object.");
      }
      const params = args;
      const sessionKey = opts.agentSessionKey;

      if (!sessionKey) {
        throw new ToolInputError(
          "continue_work requires an active session. Not available in sessionless contexts.",
        );
      }

      const reason = readToolStringParam(params, "reason", { required: true }).slice(0, 1024);
      const parsedDelaySeconds = readNumberParam(params, "delaySeconds", { strict: true });
      if (parsedDelaySeconds !== undefined && parsedDelaySeconds < 0) {
        throw new ToolInputError("delaySeconds must be a non-negative number.");
      }
      const delaySeconds = parsedDelaySeconds ?? 0;
      const traceparent = formatCurrentSpanContinuationTraceparent();
      const traceContextFields = traceparent ? { traceparent } : {};

      log.debug(
        `[continue_work:request] session=${sessionKey} delaySeconds=${delaySeconds} reason=${reason.slice(0, 80)}`,
      );
      const preparation = captureOperatorToolGatewayContinuationContext({ sessionKey });
      const captured = preparation ? await preparation : undefined;
      // No operator source means the existing system-event wake, not a borrowed
      // request-client lifetime. Only operator-owned work needs retained policy.
      const operatorContinuation = captured?.operatorAuthority ? captured : undefined;
      if (!operatorContinuation) {
        captured?.release();
      }
      try {
        await opts.requestContinuation({
          reason,
          delaySeconds,
          ...traceContextFields,
          ...(operatorContinuation ? { operatorContinuation } : {}),
        });
      } catch (error) {
        operatorContinuation?.release();
        throw error;
      }

      // Report the resolved delay (post-clamp) so the model knows when its
      // next turn will actually fire, not just the raw input value.
      const continuationConfig = resolveContinuationRuntimeConfig();
      const resolvedDelayMs = clampDelayMs(delaySeconds * 1000, continuationConfig);
      const resolvedDelaySeconds = Math.round(resolvedDelayMs / 1000);

      return jsonResult({
        status: "scheduled",
        delaySeconds: resolvedDelaySeconds,
        note:
          resolvedDelaySeconds !== delaySeconds
            ? `Requested ${delaySeconds}s, clamped to ${resolvedDelaySeconds}s. The request is recorded, not a guaranteed wake.`
            : "Request recorded, not a guaranteed wake. Scheduling is checked when this reply ends.",
      });
    },
  };
}
