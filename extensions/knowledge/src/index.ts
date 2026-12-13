import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import {
  definePluginEntry,
  buildJsonPluginConfigSchema,
  type OpenClawPluginToolFactory,
} from "openclaw/plugin-sdk/plugin-entry";
import { getToolPluginMetadata, toolPluginMetadataSymbol } from "openclaw/plugin-sdk/tool-plugin";
import { AttachInput, isScribeAttachment, ReadAttachmentInput } from "./attachment-contract.js";
import { contract } from "./contract.js";
import { hasMemorySourceSelection } from "./memory-import-sources.js";
import { createKnowledgeService } from "./service.js";
import { PluginConfig, STORES_CONFIG_PATH } from "./stores-config.js";
import { leanToolResults } from "./tool-results.js";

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
          if (registered && !Array.isArray(registered) && registered.name === "knowledge_attach") {
            if (isScribeAttachment(context.toolBindings)) {
              registered.parameters = ReadAttachmentInput;
              registered.description =
                "Retain the original from a completed read in this run. Pass its readRef and attribution. Use the returned evidence in knowledge_create_claim.";
            } else {
              registered.parameters = AttachInput;
            }
          }
          const scribe = context.toolBindings?.knowledge_scribe;
          if (registered && (isMemoryScribe(scribe) || scribe === "conversations")) {
            // Grouped-operation policy metadata belongs to the original tool object.
            for (const tool of Array.isArray(registered) ? registered : [registered]) {
              tool.catalogMode = "direct-only";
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
