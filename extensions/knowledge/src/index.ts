import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import {
  definePluginEntry,
  buildJsonPluginConfigSchema,
  type OpenClawPluginToolFactory,
} from "openclaw/plugin-sdk/plugin-entry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  getToolPluginMetadata,
  ToolArgumentValidationError,
  toolPluginMetadataSymbol,
} from "openclaw/plugin-sdk/tool-plugin";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { contract } from "./contract.js";
import { SavedMemoryImportInput } from "./memory-import-progress-contract.js";
import { hasMemorySourceSelection } from "./memory-import-sources.js";
import { id as recordId } from "./model.js";
import { ClaimInput, CorrectAgentInput, CorrectionRef, requestId } from "./mutation-contract.js";
import { toolRequestId } from "./publication-request-id.js";
import { createKnowledgeService } from "./service.js";
import { PluginConfig, STORES_CONFIG_PATH } from "./stores-config.js";
import { leanToolResults, pluginCorrections, trackPluginCorrection } from "./tool-results.js";

const claimTool = contract.operations.create_claim.tool.name;
const claimToolInput = Type.Object(
  { ...ClaimInput.properties, requestId: Type.Optional(requestId) },
  { additionalProperties: false },
);
const scribeCorrectionInput = Type.Object(
  {
    correctionRef: CorrectionRef,
    ...Type.Pick(CorrectAgentInput, ["reason", "replacement", "requestId"]).properties,
  },
  { additionalProperties: false },
);
const isMemoryScribe = (scope: unknown) => scope === "memory" || hasMemorySourceSelection(scope);

const feature = defineFeaturePlugin({
  contract,
  name: "Knowledge",
  description: "Evidence-backed knowledge, inspectable in OpenClaw.",
  toolRoutes: {
    history: {
      history: (input) => (input.sequence === undefined ? input : undefined),
      revision: (input) => (input.sequence !== undefined ? input : undefined),
    },
    status: {
      status: ({ view }) => (!view ? {} : undefined),
      diagnostics: ({ view }) => (view === "diagnostics" ? {} : undefined),
    },
    merge: {
      merge: ({ undo, ...input }) => (!undo ? input : undefined),
      unmerge: ({ undo, absorbed, ...input }) =>
        undo ? { ...input, merged: absorbed } : undefined,
    },
    timeline: {
      timeline: ({ mode, ...input }) => (!mode ? input : undefined),
      chronicle_day: ({ mode, ...input }) => (mode === "day" ? input : undefined),
      chronicle_last_seen: ({ mode, ...input }) => (mode === "last_seen" ? input : undefined),
      chronicle_since: ({ mode, order, ...input }) =>
        !mode && order !== "desc" && input.since ? input : undefined,
    },
  },
  isToolAvailable(operation, { toolBindings, memoryFlush }) {
    switch (operation) {
      case "plan_conversations":
      case "finish_conversation":
        return toolBindings?.knowledge_scribe === "conversations";
      case "memory_import_progress":
        return isMemoryScribe(toolBindings?.knowledge_scribe);
      case "remember":
        return Boolean(memoryFlush) || !hasMemorySourceSelection(toolBindings?.knowledge_scribe);
      default:
        return true;
    }
  },
  setup: (api, events) => leanToolResults(createKnowledgeService(api, events)),
});
const configSchema = PluginConfig;
const reload = { noopPrefixes: [STORES_CONFIG_PATH.join(".")] };
const entry = definePluginEntry({
  ...feature,
  reload,
  configSchema: buildJsonPluginConfigSchema({ ...configSchema }),
  register(api) {
    feature.register({
      ...api,
      registerTool(factory, options) {
        if (typeof factory !== "function") {
          api.registerTool(factory, options);
          return;
        }
        const create: OpenClawPluginToolFactory = (context) => {
          const registered = factory(context);
          if (registered && !Array.isArray(registered) && registered.name === claimTool) {
            registered.parameters = claimToolInput;
            const execute = registered.execute;
            registered.execute = async (toolCallId, input, ...args) => {
              if (!isRecord(input) || input.requestId !== undefined) {
                return execute(toolCallId, input, ...args);
              }
              const id = toolRequestId("create-claim", context, toolCallId);
              const result = await execute(toolCallId, { ...input, requestId: id }, ...args);
              return isRecord(result.details)
                ? jsonResult({ ...result.details, requestId: id })
                : result;
            };
          }
          if (
            registered &&
            !Array.isArray(registered) &&
            registered.name === contract.operations.correct.tool.name
          ) {
            const run = pluginCorrections(context.toolBindings);
            if (run) {
              registered.parameters = scribeCorrectionInput;
              registered.description =
                "Copy correctionRef from one active knowledge_grep hit. Give a reason and a replacement with kind, body and evidence from the saved page. Include due_at only for commitments.";
              const execute = registered.execute;
              registered.execute = (callId, args, ...rest) => {
                trackPluginCorrection(run, args);
                return execute(callId, args, ...rest);
              };
            }
            registered.prepareArguments = (args) => {
              if (run) {
                trackPluginCorrection(run, args);
                if (!isRecord(args) || !args.correctionRef || args.id !== undefined) {
                  throw new ToolArgumentValidationError(
                    "Copy correctionRef from one current knowledge_grep hit. Omit id and expected fields. Keep the reason and replacement.",
                  );
                }
              }
              if (isRecord(args) && typeof args.id === "string" && !Check(recordId, args.id)) {
                throw new ToolArgumentValidationError(
                  "Nothing was corrected. Find one current claim or relationship for this subject and task. Copy its correctionRef alone, or supply id, expectedRevision and expectedHash from the hit plus expectedVaultId and expectedOntologyFingerprint from the same result’s writeFences. If you cannot verify one match, ask which record to change.",
                );
              }
              return args;
            };
          }
          const scribe = context.toolBindings?.knowledge_scribe;
          if (registered && (isMemoryScribe(scribe) || scribe === "conversations")) {
            for (const tool of Array.isArray(registered) ? registered : [registered]) {
              tool.catalogMode = "direct-only";
              if (
                tool.name === "knowledge_memory_import_progress" &&
                hasMemorySourceSelection(scribe) &&
                scribe.sources.includes("lancedb")
              ) {
                tool.parameters = SavedMemoryImportInput;
              }
            }
          }
          return registered;
        };
        api.registerTool(
          options?.name === "knowledge_memory_import_progress"
            ? { contextVersion: 2, create }
            : create,
          options,
        );
      },
    });
  },
});
const metadata = getToolPluginMetadata(feature);
const claimMetadata = metadata?.tools.find((tool) => tool.name === claimTool);
if (claimMetadata) {
  claimMetadata.parameters = { ...claimToolInput };
}
Object.defineProperty(entry, toolPluginMetadataSymbol, {
  value: { ...metadata, configSchema },
  enumerable: false,
});
export default entry;
