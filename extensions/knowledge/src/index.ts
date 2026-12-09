import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import {
  definePluginEntry,
  buildJsonPluginConfigSchema,
  type AnyAgentTool,
  type OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { getToolPluginMetadata, toolPluginMetadataSymbol } from "openclaw/plugin-sdk/tool-plugin";
import { Check } from "typebox/value";
import { contract } from "./contract.js";
import { SelectedMemoryImportProgressInput } from "./memory-import-progress-contract.js";
import {
  hasMemorySourceSelection,
  memoryImportReader,
  rejectMemoryImportInput,
} from "./memory-import-sources.js";
import { schemaErrors } from "./model.js";
import { createKnowledgeService } from "./service.js";
import { PluginConfig, STORES_CONFIG_PATH } from "./stores-config.js";
import { leanToolResults } from "./tool-results.js";

const isMemoryScribe = (scope: unknown) => scope === "memory" || hasMemorySourceSelection(scope);

function prepareMemoryImportInput(input: unknown) {
  return isRecord(input) && input.operation === "check" && !Object.hasOwn(input, "file")
    ? { ...input, file: { path: "workspace" } }
    : input;
}

function bindSelectedMemoryImport(tool: AnyAgentTool, context: OpenClawPluginToolContext) {
  const execute = tool.execute;
  const reader = memoryImportReader(context);
  tool.parameters = SelectedMemoryImportProgressInput;
  const prepare = tool.prepareArguments;
  tool.prepareArguments = prepare
    ? (args) => prepareMemoryImportInput(prepare(args))
    : prepareMemoryImportInput;
  tool.execute = async (id, raw, signal, onUpdate) => {
    const input = prepareMemoryImportInput(raw);
    if (!Check(SelectedMemoryImportProgressInput, input)) {
      const issue = schemaErrors(SelectedMemoryImportProgressInput, input)[0];
      return rejectMemoryImportInput(
        context,
        `${issue}. Check the workspace with {"operation":"check","file":{"path":"workspace"}} and follow nextAction. Keep the supported claims.`,
      );
    }
    const { operation, file, result: batch, cursor, files } = input;
    const db = file.path === "lancedb" || file.path.startsWith("lancedb:");
    const inventory = file.path === "workspace" || file.path === "lancedb";
    if (
      operation === "check" ? batch : !batch || inventory || files?.length || cursor !== undefined
    ) {
      return rejectMemoryImportInput(
        context,
        "A check reads an inventory or file. To write, send save or complete with one displayed file, result.excerpt and result.items.",
      );
    }
    const request = batch
      ? {
          operation,
          file: { ...file, passage: batch.excerpt },
          items: batch.items,
        }
      : db
        ? {
            operation: "lancedb",
            ...(cursor !== undefined && { cursor }),
            ...(!inventory && { idFilter: file.path.slice("lancedb:".length) }),
          }
        : {
            operation: "check",
            ...(inventory ? files && { files } : { files: [file] }),
            ...(cursor !== undefined && { cursor }),
          };
    const result = await execute(id, request, signal, onUpdate);
    if (reader && isRecord(result.details)) {
      const { files: listed, completed, nextCursor, source } = result.details;
      const rowRequest = db;
      const hasIds =
        (Array.isArray(listed) && listed.length > 0) ||
        (Array.isArray(completed) && completed.length > 0) ||
        nextCursor !== undefined;
      if (source || (rowRequest && hasIds)) {
        reader.markSourceResult(result);
      }
    }
    return result;
  };
}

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
      // Since has a required lower bound and always runs oldest first. Never
      // let that narrower grant call timeline with arbitrary fields or order.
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
// This host's feature helper has no config option. Compose its shared adapters
// with the public entry/config and build-metadata SDK, without duplicating them.
const configSchema = PluginConfig;
// Membership edits must not reload the plugin: a hot plugin reload admits no
// new model runs Gateway-wide while it drains. Knowledge applies membership
// in-process; the host still publishes the new runtime config for no-op plans.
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
        api.registerTool((context) => {
          const registered = factory(context);
          const scribe = context.toolBindings?.knowledge_scribe;
          if (registered && (isMemoryScribe(scribe) || scribe === "conversations")) {
            // Grouped-operation policy metadata belongs to the original tool object.
            for (const tool of Array.isArray(registered) ? registered : [registered]) {
              tool.catalogMode = "direct-only";
              if (
                tool.name === "knowledge_memory_import_progress" &&
                hasMemorySourceSelection(scribe)
              ) {
                bindSelectedMemoryImport(tool, context);
              }
            }
          }
          return registered;
        }, options);
      },
    });
  },
});
Object.defineProperty(entry, toolPluginMetadataSymbol, {
  value: { ...getToolPluginMetadata(feature), configSchema },
  enumerable: false,
});
export default entry;
