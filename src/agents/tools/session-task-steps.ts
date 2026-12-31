import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureOperatorToolGatewayRequestContinuationContext } from "../../gateway/server-plugin-in-process-dispatch.js";
import { ToolAuthorizationError, ToolInputError } from "./common.js";
import { callAgentToolGatewayRequest } from "./in-process-gateway.js";

type TaskStep =
  | { action: "check_node"; node: string; command: string }
  | { action: "reload_plugin"; pluginId: string };

export function parseSessionTask(args: Record<string, unknown>) {
  const { steps, delayMs, timeoutMs, sessionKey, expectedSessionId } = args;
  if (
    Object.keys(args).some(
      (key) =>
        !["action", "steps", "delayMs", "timeoutMs", "sessionKey", "expectedSessionId"].includes(
          key,
        ),
    ) ||
    !Array.isArray(steps) ||
    steps.length < 1 ||
    steps.length > 4 ||
    typeof timeoutMs !== "number" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 3600000
  ) {
    throw new ToolInputError(
      "Supply one to four fixed steps and a positive timeoutMs up to one hour.",
    );
  }
  const plan: TaskStep[] = Array.from(steps, (step: unknown, index) => {
    if (isRecord(step)) {
      const { action, node, command, pluginId } = step;
      if (
        action === "check_node" &&
        Object.keys(step).length === 3 &&
        typeof node === "string" &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(node) &&
        typeof command === "string" &&
        /^[a-zA-Z0-9_.-]{1,128}$/.test(command)
      ) {
        return { action, node, command };
      }
      if (
        action === "reload_plugin" &&
        index === steps.length - 1 &&
        Object.keys(step).length === 2 &&
        typeof pluginId === "string" &&
        /^[a-z0-9][a-z0-9._-]{0,127}$/.test(pluginId)
      ) {
        return { action, pluginId };
      }
    }
    throw new ToolInputError(
      "Use check_node with exact node and command, or a final reload_plugin with just pluginId.",
    );
  });
  if (
    delayMs === undefined &&
    typeof sessionKey === "string" &&
    /^agent:[a-z0-9_-]+:dashboard:[a-zA-Z0-9_-]{1,128}$/.test(sessionKey) &&
    typeof expectedSessionId === "string" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(expectedSessionId)
  ) {
    return { plan, timeoutMs, resumer: { sessionKey, sessionId: expectedSessionId } };
  }
  if (
    typeof delayMs === "number" &&
    Number.isSafeInteger(delayMs) &&
    delayMs > 0 &&
    delayMs < timeoutMs &&
    sessionKey === undefined &&
    expectedSessionId === undefined
  ) {
    return { plan, timeoutMs, delayMs };
  }
  throw new ToolInputError(
    "Choose a delayMs < timeoutMs or a dashboard sessionKey with expectedSessionId, not both.",
  );
}

function describeNode(
  step: Extract<TaskStep, { action: "check_node" }>,
  result?: Record<string, unknown>,
) {
  const { node, command } = step;
  if (result?.nodeId !== node || result.paired !== true || typeof result.connected !== "boolean") {
    return { ok: false, text: "Node check unavailable. Verify pairing before trying again." };
  }
  if (!result.connected) {
    return { ok: false, text: `Node ${node} is disconnected.` };
  }
  const ok = Array.isArray(result.commands) && result.commands.includes(command);
  return {
    ok,
    text: `Node ${node} is connected and ${ok ? "advertises" : "does not advertise"} ${command}.`,
  };
}

export type PreparedStep = Awaited<ReturnType<typeof prepareTaskStep>>;

export async function prepareTaskStep(
  step: TaskStep,
  params: {
    agentId: string;
    sessionKey: string;
    config: OpenClawConfig;
    signal: AbortSignal;
    timeoutMs: number;
    assertCurrent: () => void;
  },
) {
  const { agentId, sessionKey, signal, timeoutMs, assertCurrent } = params;
  let description: string;
  let fixed: { method: string; params: Record<string, unknown> };
  let digest: string | undefined;
  if (step.action === "check_node") {
    const inventory = await callAgentToolGatewayRequest<{
      nodes?: { nodeId: string; paired?: boolean }[];
    }>({
      method: "node.list",
      params: {},
      signal,
      timeoutMs,
      assertDispatchCurrent: assertCurrent,
    });
    if (!inventory.nodes?.some((entry) => entry.nodeId === step.node && entry.paired === true)) {
      throw new ToolInputError("Choose an exact paired device ID from nodes status.");
    }
    description = `Check node ${step.node} for ${step.command} (inventory read only)`;
    fixed = { method: "node.describe", params: { nodeId: step.node } };
  } else {
    const { pinReload } = await import("./session-task-plugin.js");
    digest = await pinReload(params.config, step.pluginId);
    description = `Reload plugin ${step.pluginId} (admin: runs plugin code, source ${digest})`;
    fixed = {
      method: "plugins.reload",
      params: {
        plugins: [{ pluginId: step.pluginId, sourceDigests: { [step.pluginId]: digest } }],
      },
    };
  }
  assertCurrent();
  const request = await captureOperatorToolGatewayRequestContinuationContext(
    { agentId, sessionKey },
    fixed,
  );
  if (!request?.operatorAuthority?.grant.owner) {
    request?.release();
    throw new ToolAuthorizationError("Task lost its requesting owner.");
  }
  return {
    description,
    request,
    async execute(options: { assertCurrent: () => void; signal: AbortSignal }) {
      try {
        if (step.action === "check_node") {
          return describeNode(step, await request.dispatch(options));
        }
        const result = await request.dispatch({ ...options, exactReload: step.pluginId });
        const runtime = result.runtime;
        if (
          result.ok === true &&
          result.restartRequired === false &&
          isRecord(runtime) &&
          isRecord(runtime.sourceDigests) &&
          runtime.sourceDigests[step.pluginId] === digest
        ) {
          return { ok: true, text: `Reloaded plugin ${step.pluginId}.` };
        }
        return {
          ok: false,
          text: "Reload not confirmed. Inspect the plugin and restart requirements before retrying.",
        };
      } catch (error) {
        options.assertCurrent();
        if (step.action === "reload_plugin") {
          return {
            ok: false,
            text: "Reload failed or unconfirmed. Inspect the plugin before retrying.",
          };
        }
        if (
          error instanceof GatewayClientRequestError &&
          error.gatewayCode === "INVALID_REQUEST" &&
          error.message === "unknown nodeId"
        ) {
          return describeNode(step);
        }
        return { ok: false, text: "Node check failed. Check nodes status and request a new task." };
      }
    },
  };
}
