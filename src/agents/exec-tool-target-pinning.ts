import { asNonArrayRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { requireValidExecTarget } from "../infra/exec-approvals-core.js";
import { isBoundToolExecutor } from "../plugins/plugin-tool-execution.js";
import {
  EXEC_MANUAL_COLLECTION_FOLLOW_UP,
  renderProcessFollowUp,
} from "./bash-tools.exec-output.js";
import { markToolExecutionNotStarted } from "./tool-effect-receipt.js";
import type { AnyAgentTool } from "./tools/common.js";

export type CronScheduledToolProjectionInfo = Readonly<{
  targetTool: "exec" | "process";
  execTarget?: Readonly<{ host: "gateway"; ask?: "always" }>;
}>;

type CronScheduledToolProjection = Readonly<{
  assertActive: () => void;
  sourceToolName: string;
  info: CronScheduledToolProjectionInfo;
  execute: AnyAgentTool["execute"];
}>;

const scheduledToolProjections = new WeakMap<object, CronScheduledToolProjection>();
const pinnedTargetArguments = Symbol("openclaw.pinnedExecTargetArguments");

const EXEC_POLICY_PARAMETER_NAMES = new Set(["host", "security", "ask"]);
const NODE_EXEC_PARAMETER_NAMES = new Set(["command", "workdir", "env", "timeoutSeconds", "node"]);

type PinnedExecToolTarget = { host: "gateway"; ask?: "always" } | { host: "node"; node?: string };

export type CronScheduledToolProjectionRequest =
  | Readonly<{
      kind: "exec";
      name: string;
      description: string;
      processToolName?: string;
      ask?: "always";
    }>
  | Readonly<{ kind: "process"; name: string; description: string }>;

export function createCronScheduledToolProjection(
  sourceTool: AnyAgentTool,
  assertActive: () => void,
  targetTool: "exec" | "process",
  projection: CronScheduledToolProjectionRequest,
): AnyAgentTool {
  assertActive();
  if (projection.kind !== targetTool) {
    throw new Error("scheduled tool projection does not match its host-created source");
  }
  const projectedTool =
    projection.kind === "exec"
      ? createScheduledExecProjection(sourceTool, projection)
      : { ...sourceTool, name: projection.name, description: projection.description };
  const info: CronScheduledToolProjectionInfo =
    targetTool === "exec"
      ? Object.freeze({
          targetTool,
          execTarget: Object.freeze({
            host: "gateway" as const,
            ...(projection.kind === "exec" && projection.ask ? { ask: projection.ask } : {}),
          }),
        })
      : Object.freeze({ targetTool });
  scheduledToolProjections.set(projectedTool, {
    assertActive,
    sourceToolName: projectedTool.name,
    info,
    execute: projectedTool.execute,
  });
  return projectedTool;
}

type ToolResult = Awaited<ReturnType<AnyAgentTool["execute"]>>;

const UNAVAILABLE_PROCESS_FOLLOW_UP =
  "Process follow-up is unavailable here. The command is still running; do not start it again. Run later commands to completion instead.";

export function retargetProcessFollowUp(
  result: ToolResult,
  processToolName: string | undefined,
): ToolResult {
  const details = asNonArrayRecord(result.details);
  const original = details.followUp;
  if (details.status !== "running" || typeof original !== "string") {
    return result;
  }
  const endsWithTask = original.includes(renderProcessFollowUp(undefined, true));
  const processFollowUp = renderProcessFollowUp(undefined, endsWithTask);
  const followUp = processToolName
    ? original.replace(processFollowUp, renderProcessFollowUp(processToolName, endsWithTask))
    : original
        .replace(processFollowUp, UNAVAILABLE_PROCESS_FOLLOW_UP)
        .replace(` ${EXEC_MANUAL_COLLECTION_FOLLOW_UP}`, "");
  return {
    ...result,
    content: result.content.map((item) =>
      item.type === "text" ? { ...item, text: item.text.replace(original, () => followUp) } : item,
    ),
    details: { ...details, followUp },
  };
}

function createScheduledExecProjection(
  sourceTool: AnyAgentTool,
  projection: Readonly<{
    name: string;
    description: string;
    processToolName?: string;
    ask?: "always";
  }>,
): AnyAgentTool {
  const pinnedTool = pinExecToolTarget(sourceTool, {
    host: "gateway",
    ...(projection.ask ? { ask: projection.ask } : {}),
  });
  return {
    ...pinnedTool,
    name: projection.name,
    description: projection.description,
    execute: async (toolCallId, args, signal, onUpdate) => {
      const result = await pinnedTool.execute(toolCallId, args, signal, onUpdate);
      return retargetProcessFollowUp(result, projection.processToolName);
    },
  };
}

export function readCronScheduledToolProjection(tool: {
  name: string;
  execute?: unknown;
}): CronScheduledToolProjectionInfo | undefined {
  const projection = scheduledToolProjections.get(tool);
  if (!projection) {
    return undefined;
  }
  projection.assertActive();
  if (tool.name !== projection.sourceToolName || tool.execute !== projection.execute) {
    throw new Error("scheduled tool projection executable changed after host creation");
  }
  return projection.info;
}

export function copyCronScheduledToolProjection(source: AnyAgentTool, target: AnyAgentTool): void {
  const projection = scheduledToolProjections.get(source);
  if (
    !projection ||
    source.name !== projection.sourceToolName ||
    target.name !== projection.sourceToolName ||
    source.execute !== projection.execute
  ) {
    return;
  }
  const execute = target.execute;
  if (execute === projection.execute) {
    scheduledToolProjections.set(target, projection);
    return;
  }
  if (isBoundToolExecutor(execute, projection.execute)) {
    scheduledToolProjections.set(target, { ...projection, execute });
  }
}

export function pinExecToolTarget(tool: AnyAgentTool, target: PinnedExecToolTarget): AnyAgentTool {
  const pinnedNode = target.host === "node" ? target.node?.trim() : undefined;
  const pinArgs = (args: unknown) => pinExecToolArgs(args, target, pinnedNode);
  const finalizedArgs = new WeakSet<object>();
  const prepare = tool.prepareBeforeToolCallParams;
  const finalize = tool.finalizeBeforeToolCallParams;
  const getExecutionTimeoutMs = tool.getExecutionTimeoutMs;
  const pinned: AnyAgentTool = {
    ...tool,
    interruptible: target.host === "node" ? undefined : tool.interruptible,
    parameters: restrictExecToolParameters(tool.parameters, target.host, Boolean(pinnedNode)),
    ...(getExecutionTimeoutMs
      ? { getExecutionTimeoutMs: (args: unknown) => getExecutionTimeoutMs(pinArgs(args)) }
      : {}),
    ...(prepare
      ? {
          prepareBeforeToolCallParams: (args, context) => prepare(pinArgs(args), context),
        }
      : {}),
    ...(finalize
      ? {
          finalizeBeforeToolCallParams: (params, preparedParams) => {
            const finalized = asNonArrayRecord(finalize(pinArgs(params), preparedParams));
            finalizedArgs.add(finalized);
            return finalized;
          },
        }
      : {}),
    execute: (toolCallId, args, signal, onUpdate) => {
      const finalized = isRecord(args) && finalizedArgs.has(args);
      return tool.execute(toolCallId, finalized ? args : pinArgs(args), signal, onUpdate);
    },
  };
  Object.defineProperty(pinned, pinnedTargetArguments, {
    value: pinArgs,
    enumerable: true,
    configurable: true,
  });
  return pinned;
}

export function readPinnedExecTargetArguments(tool: {
  name: string;
  [pinnedTargetArguments]?: (args: unknown) => Record<string, unknown>;
}): ((args: unknown) => Record<string, unknown>) | undefined {
  return tool[pinnedTargetArguments];
}

function pinExecToolArgs(
  args: unknown,
  target: PinnedExecToolTarget,
  pinnedNode: string | undefined,
): Record<string, unknown> {
  const source = asNonArrayRecord(args);
  const { host: rawHost, security: _security, ask: _ask, node: requestedNode, ...rest } = source;
  if (target.host === "gateway") {
    const host = requireValidExecTarget(rawHost);
    if ((host && host !== "auto" && host !== "gateway") || normalizeOptionalString(requestedNode)) {
      throw markToolExecutionNotStarted(
        new Error(
          "exec is pinned to host=gateway; the requested host or node is not allowed for this job. Use the pinned target or ask the operator to change the job's tool policy.",
        ),
      );
    }
    return { ...rest, host: "gateway", ...(target.ask ? { ask: target.ask } : {}) };
  }
  const nodeArgs = Object.fromEntries(
    Object.entries(rest).filter(
      ([name]) => NODE_EXEC_PARAMETER_NAMES.has(name) || name === "cwd" || name === "timeout",
    ),
  );
  const node = pinnedNode ?? (typeof requestedNode === "string" ? requestedNode.trim() : "");
  return {
    ...nodeArgs,
    host: "node",
    ...(node ? { node } : {}),
  };
}

function restrictExecToolParameters<T>(
  parameters: T,
  host: PinnedExecToolTarget["host"],
  hasPinnedNode: boolean,
): T {
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) {
    return parameters;
  }
  // SAFETY: the guards above establish a non-array object schema before field inspection.
  const schema = parameters as Record<string, unknown>;
  const rawProperties = schema.properties;
  if (!rawProperties || typeof rawProperties !== "object" || Array.isArray(rawProperties)) {
    return parameters;
  }
  const includeParameter = (name: string) =>
    host === "node"
      ? NODE_EXEC_PARAMETER_NAMES.has(name) && !(hasPinnedNode && name === "node")
      : !EXEC_POLICY_PARAMETER_NAMES.has(name) && name !== "node";
  const properties = Object.fromEntries(
    Object.entries(rawProperties).filter(([name]) => includeParameter(name)),
  );
  const rawRequired = schema.required;
  const required = Array.isArray(rawRequired)
    ? rawRequired.filter((name) => typeof name !== "string" || includeParameter(name))
    : rawRequired;
  return {
    ...parameters,
    properties,
    ...(Array.isArray(rawRequired) ? { required } : {}),
  };
}
