import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { TSchema } from "typebox";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayToolPolicyConfig } from "../config/types.tools.js";
import { copyAgentToolMetadata, isGatewayToolPolicyControl } from "./agent-tool-metadata.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { isCodeModeControlTool } from "./code-mode-control-tools.js";
import { markToolExecutionRefused } from "./tool-effect-receipt.js";
import { ToolAuthorizationError } from "./tool-input-error.js";
import {
  boundToolOperations,
  hasToolActionSelector as hasAction,
  toolPolicyNames,
} from "./tool-operation-identity.js";
import { restrictToolOperations } from "./tool-operation-policy.js";
import { normalizeToolPolicyName } from "./tool-policy-shared.js";

type GatewayToolPolicyTarget = { name: string; parameters: unknown };

function isExecutableTool(tool: GatewayToolPolicyTarget): tool is AnyAgentTool {
  return (
    "execute" in tool &&
    typeof tool.execute === "function" &&
    "label" in tool &&
    "description" in tool
  );
}

function policyActions(policy: GatewayToolPolicyConfig, name: string): string[] | undefined {
  const lists = Object.entries(policy.actions ?? {})
    .filter(([key]) => normalizeToolPolicyName(key) === name)
    .map(([, actions]) => actions);
  // Alias spellings cannot grant more than the canonical entry.
  return lists.length
    ? lists.reduce((result, next) => result.filter((action) => next.includes(action)))
    : undefined;
}

function narrowActions(
  tool: GatewayToolPolicyTarget,
  actions: readonly string[],
): TSchema | undefined {
  const schema = tool.parameters;
  const properties = isRecord(schema) ? schema.properties : undefined;
  const action = isRecord(properties) ? properties.action : undefined;
  if (
    !isRecord(schema) ||
    !isRecord(properties) ||
    !isRecord(action) ||
    action.type !== "string" ||
    action.anyOf ||
    action.oneOf ||
    action.allOf
  ) {
    throw new Error(
      `Gateway tool policy requires ${tool.name} to declare a top-level string action field.`,
    );
  }
  const allowed = actions.filter(
    (value) =>
      (!Array.isArray(action.enum) || action.enum.includes(value)) &&
      (action.const === undefined || action.const === value),
  );
  if (!allowed.length) {
    return undefined;
  }
  const actionSchema: Record<string, unknown> = { ...action, enum: allowed };
  delete actionSchema.default;
  return {
    ...schema,
    properties: { ...properties, action: actionSchema },
    required: [...new Set([...(Array.isArray(schema.required) ? schema.required : []), "action"])],
  };
}

function toolAllowed(policy: GatewayToolPolicyConfig, name: string): boolean {
  return policy.allow.some((entry) => normalizeToolPolicyName(entry) === name);
}

/** Query the execution contract for tools such as exec that have no action argument. */
export function isGatewayToolAllowedWithoutAction(
  toolName: string,
  config: OpenClawConfig | undefined = getRuntimeConfigSnapshot() ?? undefined,
): boolean {
  const policy = config?.tools?.gatewayPolicy;
  const name = normalizeToolPolicyName(toolName);
  return !policy || (toolAllowed(policy, name) && policyActions(policy, name) === undefined);
}

function gatewayPolicyDenial(reason: string): ToolAuthorizationError {
  return markToolExecutionRefused(new ToolAuthorizationError(reason), { kind: "blocked", reason });
}

function assertGatewayPolicyAction(
  name: string,
  actions: readonly string[] | undefined,
  action: string | undefined,
): void {
  if (!action || !actions?.includes(action)) {
    throw gatewayPolicyDenial(
      `Gateway tool policy denies ${name} action "${action ?? "<missing>"}".`,
    );
  }
}

/** Admit a known action without loading its model-facing tool schema. */
export function assertGatewayToolActionAllowed(
  toolName: string,
  action: string,
  config: OpenClawConfig | undefined = getRuntimeConfigSnapshot() ?? undefined,
): void {
  const policy = config?.tools?.gatewayPolicy;
  if (!policy) {
    return;
  }
  const name = normalizeToolPolicyName(toolName);
  if (!toolAllowed(policy, name)) {
    throw gatewayPolicyDenial(`Gateway tool policy denies tool "${name}".`);
  }
  assertGatewayPolicyAction(name, policyActions(policy, name), action.trim());
}

/** Capture the deployment policy when constructing the tool executor. */
export function createGatewayToolPolicyAssertion(
  tool: GatewayToolPolicyTarget,
  config: OpenClawConfig | undefined = getRuntimeConfigSnapshot() ?? undefined,
) {
  const policy = config?.tools?.gatewayPolicy;
  return (args: unknown): void => {
    if (!policy || isGatewayToolPolicyControl(tool) || isCodeModeControlTool(tool)) {
      return;
    }
    if (
      boundToolOperations(tool) &&
      toolPolicyNames(tool).every(
        (id) => toolAllowed(policy, id) && policyActions(policy, id) === undefined,
      )
    ) {
      return;
    }
    const name = normalizeToolPolicyName(tool.name);
    if (!toolAllowed(policy, name) || boundToolOperations(tool)) {
      throw gatewayPolicyDenial(`Gateway tool policy denies tool "${name}".`);
    }
    const actions = policyActions(policy, name);
    if (!hasAction(tool.parameters) && actions === undefined) {
      return;
    }
    const action =
      isRecord(args) && typeof args.action === "string" ? args.action.trim() : undefined;
    assertGatewayPolicyAction(name, actions, action);
  };
}

/** Apply the deployment policy after ordinary tool and plugin grants. */
export function applyGatewayToolPolicy<T extends GatewayToolPolicyTarget>(
  tools: T[],
  config: OpenClawConfig | undefined = getRuntimeConfigSnapshot() ?? undefined,
  bind: (tool: T, schemaChanged: boolean) => T = (tool) => tool,
): T[] {
  const policy = config?.tools?.gatewayPolicy;
  if (!policy) {
    return tools;
  }
  return tools.flatMap((tool) => {
    if (isGatewayToolPolicyControl(tool) || isCodeModeControlTool(tool)) {
      return [bind(tool, false)];
    }
    if (boundToolOperations(tool)) {
      const admitted = restrictToolOperations(
        tool,
        (id) => toolAllowed(policy, id) && policyActions(policy, id) === undefined,
      );
      return admitted ? [bind(admitted, false)] : [];
    }
    const name = normalizeToolPolicyName(tool.name);
    if (!toolAllowed(policy, name)) {
      return [];
    }
    const actions = policyActions(policy, name);
    if (hasAction(tool.parameters) && actions === undefined) {
      throw new Error(`Gateway tool policy requires tools.gatewayPolicy.actions.${name}.`);
    }
    if (actions === undefined) {
      return [bind(tool, false)];
    }
    if (!actions.length) {
      return [];
    }
    const parameters = narrowActions(tool, actions);
    if (!parameters) {
      return [];
    }
    return [
      bind(
        isExecutableTool(tool)
          ? copyAgentToolMetadata(tool, { ...tool, parameters })
          : { ...tool, parameters },
        true,
      ),
    ];
  });
}
