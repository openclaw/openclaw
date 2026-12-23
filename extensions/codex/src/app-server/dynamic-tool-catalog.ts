import { isDeepStrictEqual } from "node:util";
import {
  getPluginToolMeta,
  projectRuntimeToolInputSchema,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { applyGatewayToolPolicy } from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  type JsonSchemaObject,
  validateJsonSchemaValue,
} from "openclaw/plugin-sdk/json-schema-runtime";
import { normalizeOpenAIStrictCompatSchema } from "openclaw/plugin-sdk/provider-tools";
import { getRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexDynamicToolsLoading } from "./config.js";
import {
  CODEX_OPENCLAW_DIRECT_DYNAMIC_TOOL_NAMESPACE,
  isJsonObject,
  type CodexDynamicToolFunctionSpec,
  type CodexDynamicToolSpec,
  type JsonValue,
} from "./protocol.js";

export type CodexToolDescriptor = {
  name: string;
  description: string;
  parameters: unknown;
  catalogMode?: string;
};
export type ProjectedCodexDynamicTool<T extends CodexToolDescriptor> = {
  tool: T;
  name: string;
  description: string;
  inputSchema: JsonSchemaObject & JsonValue;
};
export type CodexDynamicToolSchemaQuarantine = { tool: string; violations: readonly string[] };

const CODEX_OPENCLAW_DYNAMIC_TOOL_NAMESPACE = "openclaw";
const CODEX_DYNAMIC_TOOL_NAME_MAX_CHARS = 128;
const CODEX_DYNAMIC_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/u;

const ALWAYS_DIRECT_DYNAMIC_TOOL_NAMES = new Set([
  "agents_list",
  "agents_wait",
  "ask_user",
  "progress_card",
  "get_goal",
  "create_goal",
  "update_goal",
  "sessions_spawn",
  "sessions_yield",
]);

export function replaceSearchDeclaration(
  tools: CodexDynamicToolSpec[],
  search: CodexDynamicToolFunctionSpec,
  declaration: Pick<CodexDynamicToolFunctionSpec, "description" | "inputSchema">,
) {
  const updated = {
    ...search,
    description: declaration.description,
    inputSchema: declaration.inputSchema,
  };
  return tools.map((spec) => {
    if (spec.type === "function") {
      return spec === search ? updated : spec;
    }
    return spec.tools.includes(search)
      ? { ...spec, tools: spec.tools.map((tool) => (tool === search ? updated : tool)) }
      : spec;
  });
}

export function previousSearchDeclaration<
  T extends Pick<CodexDynamicToolFunctionSpec, "name" | "description" | "inputSchema">,
>(current: T): T | undefined {
  if (current.name !== "sessions_search" || !isJsonObject(current.inputSchema)) {
    return undefined;
  }
  const search = { ...current, inputSchema: structuredClone(current.inputSchema) };
  const properties = search.inputSchema.properties;
  if (
    !isJsonObject(properties) ||
    !isDeepStrictEqual(properties.recoverCurrent, {
      type: "boolean",
      description:
        "Find verified user snippets in the current topic. Omit sessionKey. At most 5 hits; never falls back to other chats.",
    })
  ) {
    return undefined;
  }
  const introduction =
    'For an unresolved follow-up in a scoped chat, use recoverCurrent: true with a distinctive word, not a broad search. Never recover automatically in main/global sessions. Use sessionKey: "current" for explicit searches of a scoped chat. In shared sessions, require an explicit request to search the shared transcript. Honor the latest applicable user correction. If unclear, ask one focused question. Skip recovery when context suffices. ';
  if (!search.description.startsWith(introduction)) {
    return undefined;
  }
  delete properties.recoverCurrent;
  search.description = search.description
    .slice(introduction.length)
    .replace(
      "Follow up with sessions_history only for ordinary searches, not recovery. Use the returned sessionKey, sessionId, and messageId with a small limit.",
      "Follow up with sessions_history using a returned sessionKey, sessionId, and messageId for neighboring context.",
    );
  return search;
}

export function createCodexDynamicToolSpecs(params: {
  entries: readonly ProjectedCodexDynamicTool<CodexToolDescriptor>[];
  loading: CodexDynamicToolsLoading;
  directToolNames?: Iterable<string>;
  functionToolsOnly?: boolean;
}): CodexDynamicToolSpec[] {
  const directToolNames = new Set([
    ...ALWAYS_DIRECT_DYNAMIC_TOOL_NAMES,
    ...(params.directToolNames ?? []),
  ]);
  const specs: CodexDynamicToolSpec[] = [];
  const namespaceTools: CodexDynamicToolFunctionSpec[] = [];
  const directOnlyNamespaceTools: CodexDynamicToolFunctionSpec[] = [];
  const entries =
    params.loading === "direct"
      ? params.entries
      : params.entries.toSorted((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const functionSpec: CodexDynamicToolFunctionSpec = {
      type: "function",
      name: entry.name,
      description: entry.description,
      inputSchema: entry.inputSchema,
    };
    if (entry.name === "openclaw" && directToolNames.has(entry.name)) {
      specs.push(functionSpec);
      continue;
    }
    if (entry.tool.catalogMode === "direct-only" && !params.functionToolsOnly) {
      directOnlyNamespaceTools.push(functionSpec);
      continue;
    }
    if (params.loading === "direct" || directToolNames.has(entry.name)) {
      specs.push(functionSpec);
      continue;
    }
    namespaceTools.push({ ...functionSpec, deferLoading: true });
  }
  for (const [name, tools] of [
    [CODEX_OPENCLAW_DYNAMIC_TOOL_NAMESPACE, namespaceTools],
    [CODEX_OPENCLAW_DIRECT_DYNAMIC_TOOL_NAMESPACE, directOnlyNamespaceTools],
  ] as const) {
    if (tools.length > 0) {
      specs.push({ type: "namespace", name, description: "", tools });
    }
  }
  return specs;
}

export function projectCodexDynamicTools<T extends CodexToolDescriptor>(
  tools: readonly T[],
  gatewayPolicy?: { config?: OpenClawConfig },
): {
  tools: ProjectedCodexDynamicTool<T>[];
  quarantinedTools: CodexDynamicToolSchemaQuarantine[];
} {
  const projectedTools: ProjectedCodexDynamicTool<T>[] = [];
  const quarantinedTools: CodexDynamicToolSchemaQuarantine[] = [];
  const hasGatewayPolicy = Boolean(
    gatewayPolicy &&
    (gatewayPolicy.config?.tools?.gatewayPolicy ||
      getRuntimeConfigSnapshot()?.tools?.gatewayPolicy),
  );
  for (const [toolIndex, candidate] of tools.entries()) {
    const descriptor = readCodexDynamicToolDescriptor(candidate, toolIndex, hasGatewayPolicy);
    if ("diagnostic" in descriptor) {
      quarantinedTools.push(descriptor.diagnostic);
      continue;
    }
    const tool = gatewayPolicy
      ? applyGatewayToolPolicy([candidate], gatewayPolicy.config)[0]
      : candidate;
    if (!tool) {
      continue;
    }
    const parameters = tool === candidate ? descriptor.parameters : tool.parameters;
    const normalizedParameters = normalizeOpenAIStrictCompatSchema(parameters);
    const projection = projectRuntimeToolInputSchema(
      normalizedParameters ?? parameters,
      `${descriptor.name}.inputSchema`,
    );
    if (projection.violations.length > 0) {
      quarantinedTools.push({ tool: descriptor.name, violations: projection.violations });
      continue;
    }
    if (!isRecord(projection.schema)) {
      quarantinedTools.push({
        tool: descriptor.name,
        violations: [`${descriptor.name}.inputSchema must be a JSON object schema`],
      });
      continue;
    }
    projectedTools.push({
      tool,
      name: descriptor.name,
      description: descriptor.description,
      inputSchema: projection.schema,
    });
  }
  return { tools: projectedTools, quarantinedTools };
}

type CodexDynamicToolDescriptorRead =
  | Pick<CodexToolDescriptor, "name" | "description" | "parameters">
  | { diagnostic: CodexDynamicToolSchemaQuarantine };

function readCodexDynamicToolDescriptor(
  tool: CodexToolDescriptor,
  toolIndex: number,
  hasGatewayPolicy: boolean,
): CodexDynamicToolDescriptorRead {
  const fallbackName = `tool[${toolIndex}]`;
  const invalid = (name: string, violation: string): CodexDynamicToolDescriptorRead => ({
    diagnostic: { tool: name, violations: [`${name}.${violation}`] },
  });
  let name: string;
  try {
    const rawName = tool.name;
    if (typeof rawName !== "string" || !rawName) {
      return invalid(fallbackName, "name must be a non-empty string");
    }
    const trimmedName = rawName.trim();
    let nameViolation: string | undefined;
    if (!trimmedName) {
      nameViolation = "name must not be empty";
    } else if (trimmedName !== rawName) {
      nameViolation = "name must not have leading or trailing whitespace";
    } else if (!CODEX_DYNAMIC_TOOL_NAME_PATTERN.test(rawName)) {
      nameViolation = "name must match ^[a-zA-Z0-9_-]+$";
    } else if (rawName.length > CODEX_DYNAMIC_TOOL_NAME_MAX_CHARS) {
      nameViolation = `name must be at most ${CODEX_DYNAMIC_TOOL_NAME_MAX_CHARS} characters`;
    } else if (rawName === "mcp" || rawName.startsWith("mcp__")) {
      nameViolation = "name is reserved by Codex app-server";
    }
    if (nameViolation) {
      return invalid(rawName, nameViolation);
    }
    name = rawName;
  } catch {
    return invalid(fallbackName, "name is unreadable");
  }
  let description: string;
  try {
    description = typeof tool.description === "string" ? tool.description : "";
  } catch {
    return invalid(name, "description is unreadable");
  }
  let parameters: unknown;
  try {
    parameters = tool.parameters;
  } catch {
    return invalid(name, "inputSchema is unreadable");
  }
  if (hasGatewayPolicy) {
    try {
      Object.assign({}, tool);
      if ("execute" in tool) {
        void tool.execute;
      }
    } catch {
      return invalid(name, "metadata is unreadable");
    }
  }
  return { name, description, parameters };
}

const MAX_CODEX_DYNAMIC_TOOL_VALIDATION_ERRORS = 4;
const MAX_CODEX_DYNAMIC_TOOL_VALIDATION_ERROR_CHARS = 160;
const CODEX_DYNAMIC_TOOL_VALIDATION_TRUNCATED_SUFFIX = " [detail truncated]";

export function assertCodexDynamicToolInputMatchesSchema(params: {
  toolName: string;
  schema: JsonSchemaObject;
  value: unknown;
}): void {
  const validation = validateJsonSchemaValue({
    schema: params.schema,
    cacheKey: `codex-dynamic-tool-input:${params.toolName}:${JSON.stringify(params.schema)}`,
    value: params.value,
  });
  if (validation.ok) {
    return;
  }
  const visibleErrors = validation.errors.slice(0, MAX_CODEX_DYNAMIC_TOOL_VALIDATION_ERRORS);
  const details = visibleErrors
    .map((error) => {
      if (error.text.length <= MAX_CODEX_DYNAMIC_TOOL_VALIDATION_ERROR_CHARS) {
        return error.text;
      }
      return `${error.text.slice(
        0,
        MAX_CODEX_DYNAMIC_TOOL_VALIDATION_ERROR_CHARS -
          CODEX_DYNAMIC_TOOL_VALIDATION_TRUNCATED_SUFFIX.length,
      )}${CODEX_DYNAMIC_TOOL_VALIDATION_TRUNCATED_SUFFIX}`;
    })
    .join("; ");
  const omitted = validation.errors.length - visibleErrors.length;
  const omittedSuffix = omitted > 0 ? `; ${omitted} more violation(s) omitted` : "";
  throw new Error(`Invalid arguments for tool "${params.toolName}": ${details}${omittedSuffix}.`);
}

export function omitUndeclaredTimeoutArguments(
  entry: Pick<ProjectedCodexDynamicTool<CodexToolDescriptor>, "tool" | "inputSchema">,
  value: JsonValue | undefined,
): JsonValue | undefined {
  const { additionalProperties, properties } = entry.inputSchema;
  if (
    !isJsonObject(value) ||
    additionalProperties !== false ||
    getPluginToolMeta(entry.tool)?.mcp?.operation === "tool"
  ) {
    return value;
  }
  let kept = value;
  for (const key of ["timeoutMs", "timeoutSeconds"]) {
    if (Object.hasOwn(kept, key) && !(isRecord(properties) && Object.hasOwn(properties, key))) {
      const { [key]: _consumed, ...rest } = kept;
      kept = rest;
    }
  }
  return kept;
}

export function dedupeQuarantinedDynamicTools(
  tools: readonly CodexDynamicToolSchemaQuarantine[],
): CodexDynamicToolSchemaQuarantine[] {
  const byName = new Map<string, CodexDynamicToolSchemaQuarantine>();
  for (const { tool, violations } of tools) {
    byName.set(tool, { tool, violations });
  }
  return [...byName.values()];
}
