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

function hasAction(schema: unknown): boolean {
  if (!isRecord(schema)) {
    return false;
  }
  return (
    Boolean(isRecord(schema.properties) && schema.properties.action) ||
    [schema.anyOf, schema.oneOf, schema.allOf].some(
      (variants) =>
        Array.isArray(variants) &&
        variants.some((variant) => isRecord(variant) && hasAction(variant)),
    )
  );
}

/** Literal action values a schema declares directly, if it declares any. */
/**
 * Keep only the action values the policy permits. A tool may declare `action` as a plain
 * string (optionally with `enum`/`const`, the common case) or as a union of literal variants
 * (`anyOf`/`oneOf`/`allOf`), as the built-in presence tool does; both narrow to the permitted
 * subset.
 */
function narrowActionSchema(
  schema: Record<string, unknown>,
  actions: readonly string[],
): Record<string, unknown> | undefined {
  if (schema.type === "string") {
    const allowed = actions.filter(
      (value) =>
        (!Array.isArray(schema.enum) || schema.enum.includes(value)) &&
        (schema.const === undefined || schema.const === value),
    );
    if (!allowed.length) {
      return undefined;
    }
    const narrowed: Record<string, unknown> = { ...schema, enum: allowed };
    delete narrowed.default;
    return narrowed;
  }
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const variants = schema[key];
    if (!Array.isArray(variants)) {
      continue;
    }
    const kept: unknown[] = [];
    for (const variant of variants) {
      const narrowed = isRecord(variant) ? narrowActionSchema(variant, actions) : undefined;
      if (narrowed) {
        kept.push(narrowed);
      }
    }
    return kept.length ? { ...schema, [key]: kept } : undefined;
  }
  return undefined;
}

function isNarrowableAction(schema: unknown): boolean {
  if (!isRecord(schema)) {
    return false;
  }
  return (
    schema.type === "string" ||
    [schema.anyOf, schema.oneOf, schema.allOf].some(
      (variants) =>
        Array.isArray(variants) && variants.some((variant) => isNarrowableAction(variant)),
    )
  );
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
    !isNarrowableAction(action)
  ) {
    throw new Error(
      `Gateway tool policy requires ${tool.name} to declare a top-level string action field.`,
    );
  }
  const narrowedAction = narrowActionSchema(action, actions);
  if (!narrowedAction) {
    return undefined;
  }
  return {
    ...schema,
    properties: { ...properties, action: narrowedAction },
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
    const name = normalizeToolPolicyName(tool.name);
    if (!toolAllowed(policy, name)) {
      throw gatewayPolicyDenial(`Gateway tool policy denies tool "${name}".`);
    }
    const actions = policyActions(policy, name);
    if (!hasAction(tool.parameters) && actions === undefined) {
      return;
    }
    const action =
      isRecord(args) && typeof args.action === "string" ? args.action.trim() : undefined;
    if (!action || !actions?.includes(action)) {
      throw gatewayPolicyDenial(
        `Gateway tool policy denies ${name} action "${action ?? "<missing>"}".`,
      );
    }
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
