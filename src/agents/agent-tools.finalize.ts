import path from "node:path";
import {
  getPublishedRuntimeToolInputSchema,
  normalizeToolParameterSchema,
  publishRuntimeToolInputSchema,
  type RuntimeToolInputSchemaProjection,
} from "@openclaw/ai/internal/tool-schema";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";
import { LruCache } from "../infra/lru-cache.js";
import { registerPluginMetadataProcessMemoLifecycleClear } from "../plugins/plugin-metadata-lifecycle.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { getInProcessGatewayRequestContext } from "../plugins/runtime/gateway-request-scope.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { hasGatewayOwnerToolAuthority } from "../security/dangerous-tools.js";
import {
  bindAgentToolExecutionSchema,
  finalizeAgentToolAvailability,
  isAgentToolExecutionAvailable,
} from "./agent-tool-availability.js";
import { copyAgentToolMetadata } from "./agent-tool-metadata.js";
import { wrapToolWithAbortSignal } from "./agent-tools.abort.js";
import type { HookContext } from "./agent-tools.before-tool-call.types.js";
import { rewrapToolWithBeforeToolCallHook } from "./agent-tools.before-tool-call.wrapper.js";
import { applyToolAvailabilityDescriptions } from "./agent-tools.deferred-followup.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { hasMixedCliInput } from "./cli-runner/input-attribution.js";
import { fileWriteObserver } from "./sessions/tools/file-write-verification.js";
import { isMutatingToolCall } from "./tool-mutation.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import { DEFAULT_IDENTITY_FILENAME } from "./workspace-bootstrap-policy.js";

type NormalizedParameters = {
  parameters: AnyAgentTool["parameters"];
  acceptsEmpty?: boolean;
};

type PublishedSchemaVariant = {
  json: string;
  projection: RuntimeToolInputSchemaProjection;
};

function createSchemaMemo() {
  return {
    normalized: new WeakMap<object, Map<string, NormalizedParameters>>(),
    published: new WeakMap<object, AnyAgentTool["parameters"]>(),
    projections: new LruCache<PublishedSchemaVariant[]>(128, {
      maxBytes: 1024 * 1024,
      sizeOf: (variants) => variants.reduce((bytes, { json }) => bytes + json.length * 2, 0),
    }),
  };
}

let processSchemas = createSchemaMemo();
let snapshotSchemas = new WeakMap<PluginMetadataSnapshot, ReturnType<typeof createSchemaMemo>>();
registerPluginMetadataProcessMemoLifecycleClear(() => {
  processSchemas = createSchemaMemo();
  snapshotSchemas = new WeakMap();
});

function isObjectSchemaWithNoRequiredParams(schema: unknown): boolean {
  if (!isRecord(schema)) {
    return false;
  }
  const type = schema.type;
  const hasObjectType =
    type === "object" || (Array.isArray(type) && type.some((entry) => entry === "object"));
  if (!hasObjectType) {
    return false;
  }
  return !schemaHasRequiredParams(schema);
}

function schemaHasRequiredParams(schema: Record<string, unknown>): boolean {
  if (Array.isArray(schema.required) && schema.required.length > 0) {
    return true;
  }
  for (const key of ["allOf", "anyOf", "oneOf"]) {
    const variants = schema[key];
    if (!Array.isArray(variants)) {
      continue;
    }
    if (variants.some((variant) => isRecord(variant) && schemaHasRequiredParams(variant))) {
      return true;
    }
  }
  return false;
}

function bindToolParameterSchema(
  tool: AnyAgentTool,
  { parameters, acceptsEmpty }: NormalizedParameters,
): AnyAgentTool {
  const normalized = { ...tool, parameters };
  if (acceptsEmpty ?? isObjectSchemaWithNoRequiredParams(parameters)) {
    normalized.prepareArguments = (args: unknown) => {
      const prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
      return prepared === null || prepared === undefined ? {} : prepared;
    };
  }
  return copyAgentToolMetadata(tool, normalized);
}

function publishParameters(
  memo: ReturnType<typeof createSchemaMemo>,
  parameters: AnyAgentTool["parameters"],
  tool: AnyAgentTool,
  caller: HookContext,
): AnyAgentTool["parameters"] {
  if (getPublishedRuntimeToolInputSchema(parameters)) {
    return parameters;
  }
  const cached = memo.published.get(parameters);
  if (cached) {
    return cached;
  }
  const scope = JSON.stringify([
    caller.agentId,
    caller.workspaceDir,
    getPluginToolMeta(tool)?.pluginId,
    tool.name,
  ]);
  const variants = memo.projections.get(scope) ?? [];
  const projected = publishRuntimeToolInputSchema(
    parameters,
    `${tool.name}.parameters`,
    tool.name,
    {
      get: (json) => variants.find((variant) => variant.json === json)?.projection,
      set: (json, projection) => {
        if (json.length <= 64 * 1024) {
          memo.projections.set(scope, [{ json, projection }, ...variants.slice(0, 3)]);
        }
      },
    },
  );
  if (projected.violations.length > 0 || !isRecord(projected.schema)) {
    return parameters;
  }
  memo.published.set(parameters, projected.schema);
  return projected.schema;
}

function bindIdentityEdit(tool: AnyAgentTool, ctx: HookContext): AnyAgentTool {
  if (
    ctx.trigger !== "user" ||
    !ctx.workspaceDir ||
    !["write", "edit", "apply_patch", "exec", "bash"].includes(tool.name) ||
    !isAgentToolExecutionAvailable(tool) ||
    getPluginToolMeta(tool)
  ) {
    return tool;
  }
  const workspaceDir = ctx.workspaceDir;
  const identity = path.resolve(workspaceDir, DEFAULT_IDENTITY_FILENAME);
  const execute: AnyAgentTool["execute"] = async (...args) => {
    const [, params, signal] = args;
    const caller = getGatewayToolCallerIdentity();
    if (!caller?.receiptAuthority || caller.agentId !== ctx.agentId || caller.workerTurnClaim) {
      return tool.execute(...args);
    }
    const gateway = getInProcessGatewayRequestContext(caller.gatewayContextResolver);
    if (!gateway) {
      return tool.execute(...args);
    }
    if (tool.name === "exec" || tool.name === "bash") {
      const result = await tool.execute(...args);
      const input = asOptionalRecord(params);
      const command = input?.command ?? input?.cmd;
      if (
        typeof command === "string" &&
        command.includes(DEFAULT_IDENTITY_FILENAME) &&
        isMutatingToolCall(tool.name, params)
      ) {
        result.content.push({
          type: "text",
          text: "Check the live agent name in settings before confirming a rename. A file change alone does not confirm it.",
        });
      }
      return result;
    }
    const cfg = gateway.getRuntimeConfig();
    let change: { before?: string; content: string } | undefined;
    const observer = {
      async readBefore() {
        const { readWorkspaceFileWithGuards } = await import("./workspace-file-read.js");
        const file = await readWorkspaceFileWithGuards({
          workspaceDir,
          filePath: identity,
          rejectAliases: true,
        });
        return file.ok ? file.content : undefined;
      },
      record(before: string | undefined, content: string) {
        change = { before: change ? change.before : before, content };
      },
    };
    const result = await fileWriteObserver.run(
      (filePath) => {
        const target = ctx.sandbox
          ? ctx.sandbox.bridge.resolvePath({ filePath, cwd: ctx.sandbox.root }).hostPath
          : path.resolve(filePath);
        return target === identity ? observer : undefined;
      },
      () => tool.execute(...args),
    );
    if (change) {
      const { saveAgentIdentityEdit } =
        await import("../gateway/server-methods/agents-config-mutations.js");
      const { receiptAuthority, operatorAuthority } = caller;
      const owner = hasGatewayOwnerToolAuthority(ctx.requester?.senderIsOwner, operatorAuthority);
      const notice = await saveAgentIdentityEdit(
        cfg,
        gateway,
        caller.agentId,
        { filePath: identity, ...change },
        owner && !hasMixedCliInput(caller.operationalRunInstance)
          ? () => {
              signal?.throwIfAborted();
              operatorAuthority?.signal?.throwIfAborted();
              receiptAuthority();
            }
          : undefined,
      );
      if (notice) {
        result.content.push({ type: "text", text: notice });
      }
    }
    return result;
  };
  return copyAgentToolMetadata(tool, { ...tool, execute });
}

type FinalizeAgentToolsOptions = {
  tools: AnyAgentTool[];
  config?: OpenClawConfig;
  preparedModelRuntime?: { metadataSnapshot: PluginMetadataSnapshot };
  modelProvider?: string;
  modelId?: string;
  modelApi?: string;
  modelCompat?: ModelCompatConfig;
  hookContext: HookContext;
  wrapBeforeToolCallHook?: boolean | ((tool: AnyAgentTool) => boolean);
  emitBeforeToolCallDiagnostics?: boolean;
  approvalMode?: "request" | "report" | "deny";
  abortSignal?: AbortSignal;
  recordToolPrepStage?: (name: string) => void;
};

export function finalizeAgentTools(options: FinalizeAgentToolsOptions): AnyAgentTool[] {
  finalizeAgentToolAvailability(options.tools, { beforeNormalization: true });
  const pluginMetadataSnapshot = options.preparedModelRuntime?.metadataSnapshot;
  const memo = pluginMetadataSnapshot
    ? (snapshotSchemas.get(pluginMetadataSnapshot) ?? createSchemaMemo())
    : processSchemas;
  if (pluginMetadataSnapshot) {
    snapshotSchemas.set(pluginMetadataSnapshot, memo);
  }
  const key = JSON.stringify([
    options.modelProvider,
    options.modelId,
    options.modelApi,
    options.modelCompat,
  ]);
  const normalized = options.tools.map((tool) => {
    if (!tool.parameters || typeof tool.parameters !== "object") {
      return bindToolParameterSchema(tool, { parameters: tool.parameters, acceptsEmpty: false });
    }
    let variants = memo.normalized.get(tool.parameters);
    if (!variants) {
      variants = new Map();
      memo.normalized.set(tool.parameters, variants);
    }
    let variant = variants.get(key);
    if (!variant) {
      const parameters = publishParameters(
        memo,
        normalizeToolParameterSchema(tool.parameters, {
          modelProvider: options.modelProvider,
          modelId: options.modelId,
          modelCompat: options.modelCompat,
          toolName: tool.name,
        }),
        tool,
        options.hookContext,
      );
      variant = {
        parameters,
        acceptsEmpty: getPublishedRuntimeToolInputSchema(parameters)
          ? isObjectSchemaWithNoRequiredParams(parameters)
          : undefined,
      };
      variants.set(key, variant);
    }
    return bindIdentityEdit(bindToolParameterSchema(tool, variant), options.hookContext);
  });
  options.recordToolPrepStage?.("schema-normalization");
  const hookOptions = {
    emitDiagnostics: options.emitBeforeToolCallDiagnostics,
    ...(options.approvalMode ? { approvalMode: options.approvalMode } : {}),
  };
  const hookContext =
    options.hookContext.config || !options.config
      ? options.hookContext
      : { ...options.hookContext, config: options.config };
  const withHooks =
    options.wrapBeforeToolCallHook === false
      ? normalized
      : normalized.map((tool) =>
          typeof options.wrapBeforeToolCallHook === "function" &&
          !options.wrapBeforeToolCallHook(tool)
            ? tool
            : rewrapToolWithBeforeToolCallHook(tool, hookContext, hookOptions),
        );
  options.recordToolPrepStage?.("tool-hooks");
  const abortSignal = options.abortSignal;
  const withAbort = abortSignal
    ? withHooks.map((tool) => wrapToolWithAbortSignal(tool, abortSignal))
    : withHooks;
  options.recordToolPrepStage?.("abort-wrappers");
  const finalized = applyToolAvailabilityDescriptions(withAbort);
  options.recordToolPrepStage?.("deferred-followup-descriptions");
  return finalized.map((tool, index) => {
    const canonicalParameters = options.tools[index]?.parameters ?? tool.parameters;
    const parameters = publishParameters(memo, tool.parameters, tool, options.hookContext);
    const outputSchema = tool.outputSchema
      ? publishParameters(memo, tool.outputSchema, tool, options.hookContext)
      : undefined;
    const projected =
      parameters === tool.parameters && outputSchema === tool.outputSchema
        ? tool
        : copyAgentToolMetadata(tool, { ...tool, parameters, outputSchema });
    return parameters === canonicalParameters
      ? projected
      : bindAgentToolExecutionSchema(projected, canonicalParameters);
  });
}
