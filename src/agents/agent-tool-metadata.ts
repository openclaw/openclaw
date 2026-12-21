import {
  attachInternalToolExecutionPreparer,
  copyInternalToolExecutionPreparer,
  getInternalToolExecutionPreparer,
} from "../../packages/agent-core/src/internal-hooks.js";
import type { WorkerToolSurface } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import type { PluginHookBeforeToolCallEvent } from "../plugins/hook-tool-context.types.js";
import { PluginHostObject } from "../plugins/plugin-instance-owned-values.js";
import { copyPluginToolMeta, getPluginToolMeta } from "../plugins/tool-metadata.js";
import {
  copyAgentToolAvailability,
  isAgentToolExecutionAvailable,
} from "./agent-tool-availability.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import {
  copyBeforeToolCallMetadata,
  type ToolExecutionWrapper,
} from "./before-tool-call-metadata.js";
import { copyChannelAgentToolMeta } from "./channel-tool-metadata.js";
import { copyCodeModeControlToolIdentity } from "./code-mode-control-tools.js";
import { copyCronScheduledToolProjection } from "./exec-tool-target-pinning.js";
import { resolveCoreToolExecutionLocation } from "./tool-catalog.js";
import { markToolExecutionRefused, readToolExecutionRefusal } from "./tool-effect-receipt.js";
import { copyAgentToolReplaySafety } from "./tool-replay-safety.js";
import { copyToolTerminalPresentation } from "./tool-terminal-presentation.js";

export type AgentToolActionDescriptor = Readonly<{
  family: "data" | "tool";
  operation: "filesystem" | "memory" | "openclaw" | "process";
}>;

export type AgentToolExecutionLocation =
  | { kind: "placement" }
  | {
      kind: "gateway";
      unavailableReason?: string;
      replay?: boolean;
      connectionScoped?: true;
      timeout?: WorkerToolSurface["tools"][number]["timeout"];
    };

type ToolActionState = Readonly<{
  descriptor?: AgentToolActionDescriptor;
  executionLocation?: AgentToolExecutionLocation;
  nodeInvocation?: { nodeId: string; command: string };
  gatewayPolicyControl?: true;
  lookupToolDescription?: (id: string) => PluginHookBeforeToolCallEvent["toolDescriptionLookup"];
  lookupToolInputContract?: (id: string) => PluginHookBeforeToolCallEvent["toolInputContract"];
  listingScope?: string;
}>;

class ToolActionMetadata extends PluginHostObject {
  #state: ToolActionState;

  constructor(tool: AnyAgentTool, state: ToolActionState) {
    super(tool);
    this.#state = state;
  }

  static get(tool: object): ToolActionState | undefined {
    return #state in tool ? tool.#state : undefined;
  }

  static set(tool: AnyAgentTool, state: ToolActionState): void {
    if (#state in tool) {
      tool.#state = { ...tool.#state, ...state };
    } else {
      void new ToolActionMetadata(tool, state);
    }
  }
}

export function bindAgentToolListingScope(tool: AnyAgentTool, scope: string): void {
  ToolActionMetadata.set(tool, { listingScope: scope });
}

export function getAgentToolListingScope(tool: AnyAgentTool): string | undefined {
  return ToolActionMetadata.get(tool)?.listingScope;
}

export function getToolDescriptionLookup(tool: object, id: string) {
  return ToolActionMetadata.get(tool)?.lookupToolDescription?.(id);
}

export function getToolInputContract(tool: object, id: string) {
  return ToolActionMetadata.get(tool)?.lookupToolInputContract?.(id);
}

export function bindGatewayToolPolicyControl<T extends AnyAgentTool>(
  tool: T,
  lookupToolDescription?: ToolActionState["lookupToolDescription"],
  lookupToolInputContract?: ToolActionState["lookupToolInputContract"],
): T {
  ToolActionMetadata.set(tool, {
    gatewayPolicyControl: true,
    lookupToolDescription,
    lookupToolInputContract,
  });
  return tool;
}

export function isGatewayToolPolicyControl(tool: object): boolean {
  return ToolActionMetadata.get(tool)?.gatewayPolicyControl === true;
}

const memoryAction: AgentToolActionDescriptor = Object.freeze({
  family: "data",
  operation: "memory",
});
const openclawAction: AgentToolActionDescriptor = Object.freeze({
  family: "tool",
  operation: "openclaw",
});

export function bindAgentToolExecutionLocation(
  tool: AnyAgentTool,
  location: AgentToolExecutionLocation,
): void {
  ToolActionMetadata.set(tool, { executionLocation: location });
}

export function getAgentToolExecutionLocation(tool: AnyAgentTool): AgentToolExecutionLocation {
  return (
    ToolActionMetadata.get(tool)?.executionLocation ?? {
      kind: resolveCoreToolExecutionLocation(tool.name),
    }
  );
}

export function bindAgentToolNodeInvocation(
  tool: AnyAgentTool,
  invocation: NonNullable<ToolActionState["nodeInvocation"]>,
): void {
  ToolActionMetadata.set(tool, { nodeInvocation: invocation });
}

export function getAgentToolNodeInvocation(tool: object): ToolActionState["nodeInvocation"] {
  return ToolActionMetadata.get(tool)?.nodeInvocation;
}

export function bindAgentToolActionDescriptor(
  tool: AnyAgentTool,
  descriptor: AgentToolActionDescriptor,
): void {
  ToolActionMetadata.set(tool, { descriptor });
}

export function getAgentToolActionDescriptor(
  tool: AnyAgentTool,
): AgentToolActionDescriptor | undefined {
  return ToolActionMetadata.get(tool)?.descriptor;
}

export function copyBeforeToolCallWrapperMetadata(
  source: AnyAgentTool,
  target: AnyAgentTool,
): void {
  copyPluginToolMeta(source, target);
  // SAFETY: both metadata owners attach to the same runtime tool object shape.
  copyChannelAgentToolMeta(source as never, target as never);
  copyToolTerminalPresentation(source, target);
  copyCodeModeControlToolIdentity(source, target);
  const state = ToolActionMetadata.get(source);
  if (state) {
    ToolActionMetadata.set(target, state);
  }
  copyAgentToolAvailability(source, target);
  copyAgentToolReplaySafety(source, target);
}

export function bindAssembledAgentToolActionDescriptor(tool: AnyAgentTool): void {
  if (getAgentToolActionDescriptor(tool)) {
    return;
  }
  const kind = getPluginToolMeta(tool)?.kind;
  const memory = kind === "memory" || (Array.isArray(kind) && kind.includes("memory"));
  bindAgentToolActionDescriptor(tool, memory ? memoryAction : openclawAction);
}

export function copyAgentToolMetadata<T extends AnyAgentTool>(
  source: AnyAgentTool,
  target: T,
  wrapExecution?: ToolExecutionWrapper,
): T {
  if (source === target) {
    return target;
  }
  const retainsExecution =
    source.execute === target.execute ||
    wrapExecution !== undefined ||
    (isAgentToolExecutionAvailable(source) && isAgentToolExecutionAvailable(target));
  copyBeforeToolCallWrapperMetadata(source, target);
  copyBeforeToolCallMetadata(source, target, wrapExecution);
  copyCronScheduledToolProjection(source, target);
  if (retainsExecution) {
    copyInternalToolExecutionPreparer(source, target);
  }
  if (wrapExecution && source.execute !== target.execute) {
    const refusal = readToolExecutionRefusal(source.execute);
    if (refusal) {
      markToolExecutionRefused(target.execute, refusal);
    }
  }
  return target;
}

export function wrapAgentToolExecutionContext<T extends AnyAgentTool>(
  tool: T,
  execute: AnyAgentTool["execute"],
  run: <R>(operation: () => Promise<R>) => Promise<R>,
  rewrap: ToolExecutionWrapper,
): T {
  const wrapped = copyAgentToolMetadata(tool, { ...tool, execute }, rewrap);
  const sourcePreparer = getInternalToolExecutionPreparer(tool);
  if (sourcePreparer) {
    attachInternalToolExecutionPreparer(wrapped, async (params) => {
      const prepared = await run(() => sourcePreparer(params));
      return prepared.kind === "ready"
        ? {
            ...prepared,
            execute: (start) => run(() => prepared.execute(start)),
          }
        : prepared;
    });
  }
  return wrapped;
}
