import { bindPluginToolExecutionSource } from "../plugins/plugin-tool-execution.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { HookContext } from "./agent-tools.before-tool-call.types.js";
import type { AnyAgentTool } from "./tools/common.js";

export type BeforeToolCallDiagnosticOptions = {
  emitDiagnostics: boolean;
  protectNetworkErrors?: boolean;
  approvalMode?: "request" | "report" | "deny";
};

const BEFORE_TOOL_CALL_WRAPPED = Symbol.for("openclaw.beforeToolCallWrapped");
const BEFORE_TOOL_CALL_SOURCE_TOOL = Symbol.for("openclaw.beforeToolCallSourceTool");

export type ToolExecutionWrapper = (tool: AnyAgentTool) => AnyAgentTool;

type BeforeToolCallMetadata = {
  options: BeforeToolCallDiagnosticOptions;
  hookContext?: HookContext;
  executionWrappers?: readonly ToolExecutionWrapper[];
};

export type BeforeToolCallMetadataScope = {
  entries:
    | {
        get: (marker: symbol) => BeforeToolCallMetadata | undefined;
        set: (marker: symbol, metadata: BeforeToolCallMetadata) => void;
      }
    | undefined;
};

// Symbols survive spreads and plugin views without projecting host context.
// Source-transformed SDK modules and compiled hosts must recognize the same marker.
const metadataByMarker = resolveGlobalSingleton(
  Symbol.for("openclaw.beforeToolCallMetadata"),
  () => new WeakMap<symbol, BeforeToolCallMetadata | BeforeToolCallMetadataScope>(),
);

type BeforeToolCallMetadataTool = AnyAgentTool & {
  [BEFORE_TOOL_CALL_WRAPPED]?: symbol;
  [BEFORE_TOOL_CALL_SOURCE_TOOL]?: AnyAgentTool;
};

function getBeforeToolCallMetadata(
  tool: BeforeToolCallMetadataTool,
): BeforeToolCallMetadata | undefined {
  const marker = tool[BEFORE_TOOL_CALL_WRAPPED];
  if (!marker) {
    return undefined;
  }
  const value = metadataByMarker.get(marker);
  return value && ("entries" in value ? value.entries?.get(marker) : value);
}

export function getBeforeToolCallMetadataScope(
  tool: BeforeToolCallMetadataTool,
): BeforeToolCallMetadataScope | undefined {
  const marker = tool[BEFORE_TOOL_CALL_WRAPPED];
  const value = marker ? metadataByMarker.get(marker) : undefined;
  return value && "entries" in value ? value : undefined;
}

function retainBeforeToolCallMetadata(
  marker: symbol,
  metadata: BeforeToolCallMetadata,
  scope: BeforeToolCallMetadataScope | undefined,
): void {
  scope?.entries?.set(marker, metadata);
  metadataByMarker.set(marker, scope ?? metadata);
}

export function bindBeforeToolCallMetadata(
  tool: AnyAgentTool,
  { sourceTool, ...metadata }: BeforeToolCallMetadata & { sourceTool: AnyAgentTool },
  scope?: BeforeToolCallMetadataScope,
): void {
  const marker = Symbol("beforeToolCallMetadata");
  retainBeforeToolCallMetadata(marker, metadata, scope);
  Object.defineProperties(tool, {
    [BEFORE_TOOL_CALL_WRAPPED]: { value: marker, enumerable: true },
    // Reading through a plugin view retains every outer source-execution guard.
    [BEFORE_TOOL_CALL_SOURCE_TOOL]: { value: sourceTool, enumerable: false },
  });
}

export function getBeforeToolCallSourceTool(
  tool: BeforeToolCallMetadataTool,
): AnyAgentTool | undefined {
  return tool[BEFORE_TOOL_CALL_SOURCE_TOOL];
}

export function getBeforeToolCallExecutionWrappers(
  tool: AnyAgentTool,
): readonly ToolExecutionWrapper[] {
  return getBeforeToolCallMetadata(tool)?.executionWrappers ?? [];
}

export function getBeforeToolCallHookContext(tool: AnyAgentTool): HookContext | undefined {
  return getBeforeToolCallMetadata(tool)?.hookContext;
}

export function clearBeforeToolCallWrappedMarker(tool: BeforeToolCallMetadataTool): void {
  delete tool[BEFORE_TOOL_CALL_WRAPPED];
}

export function isToolWrappedWithBeforeToolCallHook(tool: BeforeToolCallMetadataTool): boolean {
  const marker = tool[BEFORE_TOOL_CALL_WRAPPED];
  return marker !== undefined && metadataByMarker.has(marker);
}

/** Toggle diagnostic event emission on an existing before_tool_call wrapper. */
export function setBeforeToolCallDiagnosticsEnabled(tool: AnyAgentTool, enabled: boolean): void {
  const options = getBeforeToolCallMetadata(tool)?.options;
  if (options) {
    options.emitDiagnostics = enabled;
  }
}

export function getBeforeToolCallDiagnosticOptions(
  tool: AnyAgentTool,
): BeforeToolCallDiagnosticOptions | undefined {
  return getBeforeToolCallMetadata(tool)?.options;
}

/** Preserve exact hook state and the guarded source edge when another wrapper replaces a tool. */
export function copyBeforeToolCallMetadata(
  source: BeforeToolCallMetadataTool,
  target: AnyAgentTool,
  wrapExecution?: ToolExecutionWrapper,
): void {
  const sourceMarker = source[BEFORE_TOOL_CALL_WRAPPED];
  const value = sourceMarker && metadataByMarker.get(sourceMarker);
  if (!sourceMarker || !value) {
    return;
  }
  let marker = sourceMarker;
  const scope = "entries" in value ? value : undefined;
  const metadata = "entries" in value ? value.entries?.get(sourceMarker) : value;
  if (wrapExecution && metadata) {
    marker = Symbol("beforeToolCallMetadata");
    retainBeforeToolCallMetadata(
      marker,
      {
        ...metadata,
        executionWrappers: Object.freeze([...(metadata.executionWrappers ?? []), wrapExecution]),
      },
      scope,
    );
  }
  // Normalizers may already carry the marker. Reattaching it to a plugin view
  // invokes plugin admission even though no metadata changes.
  const attached = Object.getOwnPropertyDescriptor(target, BEFORE_TOOL_CALL_WRAPPED);
  if (attached?.value !== marker || !attached.enumerable) {
    Object.defineProperty(target, BEFORE_TOOL_CALL_WRAPPED, { value: marker, enumerable: true });
  }
  const sourceTool = getBeforeToolCallSourceTool(source);
  if (sourceTool) {
    const boundSource = bindPluginToolExecutionSource(target, sourceTool);
    if (getBeforeToolCallSourceTool(target) !== boundSource) {
      Object.defineProperty(target, BEFORE_TOOL_CALL_SOURCE_TOOL, {
        value: boundSource,
        enumerable: false,
      });
    }
  }
}
