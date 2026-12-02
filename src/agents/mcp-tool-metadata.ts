import { isDeepStrictEqual } from "node:util";
import {
  ProtocolErrorCode,
  ProtocolError,
  type CallToolResult,
  type Tool,
  type JsonSchemaValidator,
  type jsonSchemaValidator,
} from "@modelcontextprotocol/client";
import {
  getPublishedRuntimeToolInputSchema,
  publishRuntimeToolInputSchema,
  wasToolSchemaTruncated,
} from "@openclaw/ai/internal/tool-schema";

type McpToolResultValidator = (result: CallToolResult) => void;

type McpToolCatalogDisposition = "include" | "denied" | "exclude";

export type McpToolCatalogMetadata = {
  validatorForCall(toolName: string): McpToolResultValidator | undefined;
  inputSchemaForCall(toolName: string): Tool["inputSchema"] | undefined;
  rejectInputSchema(definition: Pick<Tool, "name" | "inputSchema">): void;
};

function createResultValidator(
  toolName: string,
  validator: JsonSchemaValidator<unknown>,
): McpToolResultValidator {
  return (result) => {
    if (result.isError === true) {
      return;
    }
    if (result.structuredContent === undefined) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        `Tool ${toolName} has an output schema but did not return structured content`,
      );
    }
    const validation = validator(result.structuredContent);
    if (!validation.valid) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Structured content does not match the tool's output schema: ${validation.errorMessage}`,
      );
    }
  };
}

/** Canonicalizes one server catalog before policy, publication, and call metadata diverge. */
export function normalizeMcpToolCatalog(
  tools: readonly Tool[],
  schemaValidator: jsonSchemaValidator,
  classify: (toolName: string) => McpToolCatalogDisposition = () => "include",
  previousInputSchemas?: ReadonlyMap<string, unknown>,
): {
  tools: Tool[];
  deniedTools: Tool[];
  excludedTools: Tool[];
  metadata: McpToolCatalogMetadata;
} {
  const canonicalNames = tools.map((tool) => tool.name.trim());
  const nameCounts = new Map<string, number>();
  for (const toolName of canonicalNames) {
    if (toolName) {
      nameCounts.set(toolName, (nameCounts.get(toolName) ?? 0) + 1);
    }
  }

  const included: Tool[] = [];
  const deniedTools: Tool[] = [];
  const excludedTools: Tool[] = [];
  const outputSchemas = new Map<string, NonNullable<Tool["outputSchema"]>>();
  const inputSchemas = new Map<string, Tool["inputSchema"] | null>();
  // Compiled on first call: most listed tools are never called, and every
  // session runtime normalizes its own catalog (#199327).
  const resultValidators = new Map<string, McpToolResultValidator>();
  const validatorForCall = (toolName: string): McpToolResultValidator | undefined => {
    const cached = resultValidators.get(toolName);
    const outputSchema = outputSchemas.get(toolName);
    if (cached || !outputSchema) {
      return cached;
    }
    const validator = createResultValidator(toolName, schemaValidator.getValidator(outputSchema));
    resultValidators.set(toolName, validator);
    return validator;
  };
  for (const [index, sourceTool] of tools.entries()) {
    const toolName = canonicalNames[index] ?? "";
    // One wire name is one operation. Ambiguous aliases are safer omitted than
    // published under multiple model names with conflicting metadata.
    if (!toolName) {
      continue;
    }
    const tool = { ...sourceTool, name: toolName };
    if (nameCounts.get(toolName) !== 1 || sourceTool.execution?.taskSupport === "required") {
      excludedTools.push(tool);
      continue;
    }
    const disposition = classify(toolName);
    if (disposition === "exclude") {
      excludedTools.push(tool);
      continue;
    }
    const previous = getPublishedRuntimeToolInputSchema(previousInputSchemas?.get(toolName));
    let input;
    if (previous) {
      // The fresh wire schema must match declaration order and values. JSON can
      // parse an overflowing number that stringify would silently encode as null.
      try {
        let finite = true;
        const json = JSON.stringify(tool.inputSchema, (_key, value: unknown) => {
          finite &&= typeof value !== "number" || Number.isFinite(value);
          return value;
        });
        if (finite && json === previous.json) {
          input = previous.projection;
        }
      } catch {
        // The publisher handles serialization failures and schema depth limits.
      }
    }
    input ??= publishRuntimeToolInputSchema(tool.inputSchema, "inputSchema");
    if (input.violations.length === 0 && !wasToolSchemaTruncated(input.schema)) {
      // SAFETY: the publisher preserves the admitted MCP object-schema contract.
      tool.inputSchema = input.schema as Tool["inputSchema"];
    }
    if (tool.outputSchema) {
      const output = publishRuntimeToolInputSchema(tool.outputSchema, "outputSchema");
      if (output.violations.length === 0 && !wasToolSchemaTruncated(output.schema)) {
        // SAFETY: the publisher preserves the admitted MCP object-schema contract.
        tool.outputSchema = output.schema as Tool["outputSchema"];
      }
    }
    if (disposition === "include") {
      included.push(tool);
      inputSchemas.set(toolName, sourceTool.inputSchema);
      if (tool.outputSchema) {
        outputSchemas.set(toolName, tool.outputSchema);
        // Acquiring a schema also registers its `$id` resources for other
        // tools' `$ref`s, so a schema that declares one still compiles here,
        // in catalog order. The key scan may over-match; that only costs laziness.
        if (JSON.stringify(tool.outputSchema).includes('"$id"')) {
          validatorForCall(toolName);
        }
      }
    } else {
      deniedTools.push(tool);
    }
  }

  return {
    tools: included,
    excludedTools,
    metadata: {
      validatorForCall,
      inputSchemaForCall(name) {
        const schema = inputSchemas.get(name);
        if (schema === null) {
          throw new Error(`MCP tool "${name}" is waiting for its updated input schema`);
        }
        return schema;
      },
      rejectInputSchema({ name, inputSchema }) {
        const current = inputSchemas.get(name);
        if (!current) {
          return;
        }
        try {
          if (isDeepStrictEqual(current, inputSchema)) {
            inputSchemas.set(name, null);
          }
        } catch {
          // An excessively deep relist is still refreshed; preserve the original server error.
        }
      },
    },
    deniedTools,
  };
}
