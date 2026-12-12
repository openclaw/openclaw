import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import {
  definePluginEntry,
  buildJsonPluginConfigSchema,
  type AnyAgentTool,
  type OpenClawPluginToolFactory,
  type OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { getToolPluginMetadata, toolPluginMetadataSymbol } from "openclaw/plugin-sdk/tool-plugin";
import { Check } from "typebox/value";
import { contract } from "./contract.js";
import {
  importClaimDates,
  MemoryImportProgressInput,
  SelectedMemoryImportProgressInput,
} from "./memory-import-progress-contract.js";
import {
  hasMemorySourceSelection,
  MemoryImportInputError,
  rejectMemoryImportInput,
} from "./memory-import-sources.js";
import { schemaErrors } from "./model.js";
import { createKnowledgeService } from "./service.js";
import { PluginConfig, STORES_CONFIG_PATH } from "./stores-config.js";
import { leanToolResults } from "./tool-results.js";

const isMemoryScribe = (scope: unknown) => scope === "memory" || hasMemorySourceSelection(scope);

function prepareMemoryImportInput(input: unknown, savedMemories: boolean) {
  if (!isRecord(input)) {
    return input;
  }
  if (savedMemories && input.operation === "check" && !Object.hasOwn(input, "file")) {
    return { ...input, file: { path: "workspace" } };
  }
  const result = input.result;
  if (isRecord(result) && Array.isArray(result.items)) {
    let items: unknown[] | undefined;
    for (const [index, item] of result.items.entries()) {
      if (isRecord(item)) {
        const { item: prepared } = importClaimDates(item);
        if (prepared !== item) {
          items ??= [...result.items];
          items[index] = prepared;
        }
      }
    }
    if (items) {
      return { ...input, result: { ...result, items } };
    }
  }
  return input;
}

function bindSelectedMemoryImport(tool: AnyAgentTool, context: OpenClawPluginToolContext) {
  const execute = tool.execute;
  const savedMemories = context.toolBindings?.knowledge_memory_import_expects_lancedb === true;
  if (savedMemories) {
    tool.parameters = SelectedMemoryImportProgressInput;
  }
  const prepare = tool.prepareArguments;
  tool.prepareArguments = (args) =>
    prepareMemoryImportInput(prepare ? prepare(args) : args, savedMemories);
  tool.execute = async (id, raw, signal, onUpdate) => {
    const input = prepareMemoryImportInput(raw, savedMemories);
    const schema = savedMemories ? SelectedMemoryImportProgressInput : MemoryImportProgressInput;
    if (!Check(schema, input)) {
      const issue = schemaErrors(schema, input)[0];
      return rejectMemoryImportInput(
        context,
        `${issue}. Check the workspace with {"operation":"check"} and follow nextAction. Keep the supported claims.`,
      );
    }
    try {
      return await execute(id, input, signal, onUpdate);
    } catch (error) {
      const observe = context.toolBindings?.knowledge_memory_import_progress;
      if (
        input.operation === "check" &&
        error instanceof Error &&
        !(error instanceof MemoryImportInputError) &&
        typeof observe === "function"
      ) {
        await observe({ checkFailed: error.message });
      }
      throw error;
    }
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
        const create: OpenClawPluginToolFactory = (context) => {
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
Object.defineProperty(entry, toolPluginMetadataSymbol, {
  value: { ...getToolPluginMetadata(feature), configSchema },
  enumerable: false,
});
export default entry;
