import { coerceErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { Type, type TSchema } from "typebox";
import { ToolArgumentValidationError } from "../../../packages/agent-core/src/errors.js";
import { validateToolArguments } from "../../../packages/agent-core/src/validation.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import { isAgentToolExecutionAvailable } from "../agent-tool-availability.js";
import { copyAgentToolMetadata } from "../agent-tool-metadata.js";
import { isCodeModeExecTool } from "../code-mode-control-tools.js";
import { participationAllowsTool, type ParticipationCeiling } from "../participation-ceiling.js";
import { TOOL_DESCRIBE_RAW_TOOL_NAME } from "../tool-search-protocol.js";
import type { ToolSearchCatalogRef } from "../tool-search-types.js";
import type { AnyAgentTool } from "./common.js";

const LISTED_FIELDS = new Set([
  "action",
  "channel",
  "target",
  "accountId",
  "guildId",
  "message",
  "media",
  "attachments",
  "buffer",
  "filename",
  "caption",
  "replyTo",
  "threadId",
  "messageId",
  "emoji",
  "remove",
  "limit",
  "before",
  "after",
  "pollQuestion",
  "pollOption",
  "pollDurationHours",
  "clawhub",
  "run",
  "final",
]);
const listedPresentationSchema = Type.Optional(
  Type.Object(
    {},
    {
      additionalProperties: true,
      description:
        'Buttons: {blocks:[{type:"buttons",buttons:[{label,value}]}]}. Look up the full schema first for selects, tables and charts.',
    },
  ),
);
const listedMessageTools = new WeakMap<TSchema, { fields: string; parameters: TSchema }>();

function listedDefinition(description: string, schema: TSchema) {
  let listed = listedMessageTools.get(schema);
  if (!listed) {
    const full = asOptionalRecord(schema);
    const required = Array.isArray(full?.required) ? full.required : [];
    const properties: Record<string, unknown> = {};
    const others: string[] = [];
    for (const [name, property] of Object.entries(asOptionalRecord(full?.properties) ?? {})) {
      if (LISTED_FIELDS.has(name) || required.includes(name)) {
        properties[name] = property;
      } else if (name === "presentation") {
        properties[name] = listedPresentationSchema;
      } else {
        others.push(name);
      }
    }
    listed = { fields: others.join(", "), parameters: { type: "object", properties, required } };
    listedMessageTools.set(schema, listed);
  }
  return {
    description: listed.fields
      ? `${description} More fields, described in this tool's full schema: ${listed.fields}.`
      : description,
    parameters: listed.parameters,
  };
}

/**
 * Shortens the core message tool when the model can look up its full schema in the catalog.
 * Calls are always checked against the full schema: a saved listing can be the short one.
 */
export function listMessageToolBriefly(
  tools: AnyAgentTool[],
  catalog: ToolSearchCatalogRef | undefined,
  participationCeiling?: ParticipationCeiling,
): AnyAgentTool[] {
  const canDescribe =
    catalog?.current?.entries.some(
      (entry) => entry.source === "openclaw" && entry.name === "message",
    ) &&
    (!participationCeiling ||
      participationAllowsTool(participationCeiling, TOOL_DESCRIBE_RAW_TOOL_NAME)) &&
    tools.some(
      (tool) =>
        (tool.name === TOOL_DESCRIBE_RAW_TOOL_NAME || isCodeModeExecTool(tool)) &&
        isAgentToolExecutionAvailable(tool),
    );
  return tools.map((tool) =>
    tool.name === "message" && !getPluginToolMeta(tool)
      ? copyAgentToolMetadata(tool, {
          ...tool,
          ...(canDescribe ? listedDefinition(tool.description, tool.parameters) : {}),
          prepareArguments: (args: unknown) => {
            const prepared = tool.prepareArguments?.(args) ?? args;
            try {
              return validateToolArguments(tool, {
                type: "toolCall",
                id: "",
                name: tool.name,
                // SAFETY: The validator checks this value against the full schema.
                arguments: prepared as Record<string, unknown>,
              });
            } catch (error) {
              throw new ToolArgumentValidationError(coerceErrorMessage(error), { cause: error });
            }
          },
        })
      : tool,
  );
}
