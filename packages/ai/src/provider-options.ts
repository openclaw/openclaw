import type Anthropic from "@anthropic-ai/sdk";
import type { ProviderContext, ProviderModel, ProviderStreamOptions } from "./provider-types.js";
import type { OpenAIReasoningEffort } from "./providers/openai-reasoning-effort.js";
import type { OpenAICompletionsToolChoice } from "./providers/openai-tool-projection.js";
import type { StreamOptions, ToolCall } from "./types.js";

export type CodeModeToolSurfaceObservation = {
  beforeToolIdentities: readonly string[];
  afterToolIdentities: readonly string[];
};

type RequestModelIdentity = Pick<ProviderModel, "provider" | "id" | "api"> & { baseUrl?: string };
const measuredRequestPressures = new WeakMap<
  ProviderContext,
  Pick<ProviderContext, "messages" | "tools" | "systemPrompt"> & {
    model: RequestModelIdentity;
    tokens: number;
  }
>();

export const measuredRequestPressure = {
  set(model: RequestModelIdentity, context: ProviderContext, tokens: number | undefined): void {
    if (tokens === undefined) {
      measuredRequestPressures.delete(context);
      return;
    }
    measuredRequestPressures.set(context, {
      model: { provider: model.provider, id: model.id, api: model.api, baseUrl: model.baseUrl },
      messages: context.messages,
      tools: context.tools,
      systemPrompt: context.systemPrompt,
      tokens,
    });
  },
  get(model: RequestModelIdentity, context: ProviderContext): number | undefined {
    const pressure = measuredRequestPressures.get(context);
    return pressure &&
      pressure.model.provider === model.provider &&
      pressure.model.id === model.id &&
      pressure.model.api === model.api &&
      pressure.model.baseUrl === model.baseUrl &&
      pressure.messages === context.messages &&
      pressure.tools === context.tools &&
      pressure.systemPrompt === context.systemPrompt
      ? pressure.tokens
      : undefined;
  },
};

type ToolAdmission = (contentIndex: number, pendingId?: string) => boolean;

export type ProviderRequestObservation = {
  observeOutputTiming?: boolean;
  onCompletionChunk?: (chunk: unknown) => void;
  completionEndAt?: number;
  onEndpoint?: (endpoint: string) => void;
  onDispatch?: (origin: string) => void;
  allowsToolTiming?: ToolAdmission;
  admittedToolAt?: (index: number) => ToolCall | undefined;
  requireToolAdmission?: boolean;
  deferredToolIndices?: Set<number>;
  retainedTextEndAt?: number;
  toolSnapshots?: { contentIndex: number; ordinal: number; timestamp: number }[];
  confirmedSnapshot?: { kind: "initial" | "subsequent"; timestamp: number; ordinal: number };
  snapshotOrdinal?: number;
  snapshot?: {
    contentIndex?: number;
    kind: "buffered" | "initial" | "subsequent";
    timestamp: number;
    projected?: true;
  };
};

export function observesOutputTiming(observation: ProviderRequestObservation | undefined) {
  return observation !== undefined && observation.observeOutputTiming !== false;
}

const observationKey = Symbol.for("openclaw.providerRequestObservation");
const admissionsKey = Symbol.for("openclaw.toolAdmissions");
type ObservationCarrier = object & {
  [observationKey]?: ProviderRequestObservation;
  [admissionsKey]?: Pick<ProviderRequestObservation, "allowsToolTiming" | "admittedToolAt">;
};

export const providerRequestObservation = {
  timingInterest(options: ObservationCarrier | undefined): boolean | undefined {
    const observation = options?.[observationKey];
    return observation && observesOutputTiming(observation);
  },
  tracksTextAppends(options: (ObservationCarrier & SnapshotTextCarrier) | undefined): boolean {
    return observesOutputTiming(options?.[observationKey]) && Boolean(options?.[snapshotTextKey]);
  },
  trackToolAdmissions(
    options: ObservationCarrier,
    allowsToolTiming: ToolAdmission,
    admittedToolAt?: ProviderRequestObservation["admittedToolAt"],
  ): void {
    options[admissionsKey] = { allowsToolTiming, admittedToolAt };
  },
  get(options: ObservationCarrier | undefined): ProviderRequestObservation | undefined {
    return options?.[observationKey];
  },
  attach<T extends ObservationCarrier>(
    options: T,
    observation: ProviderRequestObservation | undefined,
  ): T {
    if (observation) {
      if (options[admissionsKey]) {
        observation.allowsToolTiming = options[admissionsKey].allowsToolTiming;
        observation.admittedToolAt = options[admissionsKey].admittedToolAt;
      }
      options[observationKey] = observation;
    }
    return options;
  },
};

const snapshotTextKey = Symbol.for("openclaw.providerSnapshotText");
export type SnapshotTextProjection = (
  text: string,
  partEnds?: number[],
  phase?: "settled",
) => string | undefined;
type SnapshotTextCarrier = object & { [snapshotTextKey]?: SnapshotTextProjection };

export const providerSnapshotText = {
  get(owner: SnapshotTextCarrier | undefined): SnapshotTextProjection | undefined {
    return owner?.[snapshotTextKey];
  },
  withProjection<T extends SnapshotTextCarrier>(owner: T, project: SnapshotTextProjection) {
    const outer = owner[snapshotTextKey];
    return {
      ...owner,
      [snapshotTextKey]: outer
        ? (text: string, partEnds?: number[], phase?: "settled") => {
            const prefix = project(text, partEnds, phase);
            return prefix === undefined ? undefined : outer(prefix, partEnds, phase);
          }
        : project,
    };
  },
  copy(source: SnapshotTextCarrier | undefined, target: SnapshotTextCarrier): void {
    const project = source?.[snapshotTextKey];
    if (project) {
      target[snapshotTextKey] = project;
    }
  },
};

const providerToolResultKey = Symbol.for("openclaw.providerToolResultObserver");
export type ProviderToolResultObserver = (result: {
  toolName: string;
  resultContentSource: "network";
}) => void;
type ProviderToolResultCarrier = object & { [providerToolResultKey]?: ProviderToolResultObserver };

export const providerToolResultObserver = {
  get(owner: ProviderToolResultCarrier | undefined): ProviderToolResultObserver | undefined {
    return owner?.[providerToolResultKey];
  },
  set<T extends ProviderToolResultCarrier>(
    owner: T,
    observer: ProviderToolResultObserver | undefined,
  ): T {
    if (observer) {
      owner[providerToolResultKey] = observer;
    } else {
      delete owner[providerToolResultKey];
    }
    return owner;
  },
  copy(source: ProviderToolResultCarrier | undefined, target: ProviderToolResultCarrier): void {
    const observer = source?.[providerToolResultKey];
    if (observer) {
      target[providerToolResultKey] = observer;
    }
  },
};

const CODE_MODE_TOOL_SURFACE_OBSERVER = Symbol("openaiCodeModeToolSurfaceObserver");
const CODE_MODE_TOOL_SURFACE_COLLECTOR = Symbol("openaiCodeModeToolSurfaceCollector");
const STRICT_REASONING_TAG_TEXT = Symbol("openaiStrictReasoningTagText");
type CodeModeToolSurfaceObserver = (observation: CodeModeToolSurfaceObservation) => void;

function markStrictReasoningTagText(options: object): void {
  Reflect.set(options, STRICT_REASONING_TAG_TEXT, true);
}

function isStrictReasoningTagText(options: object | undefined): boolean {
  return options ? Reflect.get(options, STRICT_REASONING_TAG_TEXT) === true : false;
}

export const codeModeToolSurfaceObserver = {
  set(
    options: object,
    observer: CodeModeToolSurfaceObserver,
    collector?: CodeModeToolSurfaceObserver,
  ): void {
    Reflect.set(options, CODE_MODE_TOOL_SURFACE_OBSERVER, observer);
    if (collector) {
      Reflect.set(options, CODE_MODE_TOOL_SURFACE_COLLECTOR, collector);
    }
  },
  get(options: object | undefined): CodeModeToolSurfaceObserver | undefined {
    if (!options) {
      return undefined;
    }
    const observer: unknown = Reflect.get(options, CODE_MODE_TOOL_SURFACE_OBSERVER);
    return typeof observer === "function" ? (observation) => observer(observation) : undefined;
  },
  getCollector(options: object | undefined): CodeModeToolSurfaceObserver | undefined {
    if (!options) {
      return undefined;
    }
    const collector: unknown = Reflect.get(options, CODE_MODE_TOOL_SURFACE_COLLECTOR);
    return typeof collector === "function" ? (observation) => collector(observation) : undefined;
  },
};

export const reasoningTagTextPolicy = {
  markStrict: markStrictReasoningTagText,
  isStrict: isStrictReasoningTagText,
  copy(source: object | undefined, target: object): void {
    if (isStrictReasoningTagText(source)) {
      markStrictReasoningTagText(target);
    }
  },
};

const PREPARED_REQUEST_SUFFIX = Symbol("preparedRequestSuffix");

export const preparedRequestSuffix = {
  mark(context: object, toolCallIds: ReadonlySet<string>): void {
    Reflect.set(context, PREPARED_REQUEST_SUFFIX, toolCallIds);
  },
  has(context: object): boolean {
    return Reflect.has(context, PREPARED_REQUEST_SUFFIX);
  },
  hasToolCall(context: object, id: string): boolean {
    // SAFETY: Only mark() writes this private carrier, with captured prefix wire IDs.
    const ids = Reflect.get(context, PREPARED_REQUEST_SUFFIX) as ReadonlySet<string> | undefined;
    return ids?.has(id) ?? false;
  },
  toolCallId(context: object, id: string, normalized: string): string {
    // SAFETY: Only mark() writes this private carrier, with the captured prefix's wire IDs.
    const ids = Reflect.get(context, PREPARED_REQUEST_SUFFIX) as ReadonlySet<string> | undefined;
    return ids && !ids.has(id) && ids.has(normalized) ? normalized : id;
  },
};

export type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";

export type AnthropicThinkingDisplay = "summarized" | "omitted";

export type AnthropicContextManagementOptions = {
  cacheTtlPruning?: { tools?: { allow?: string[]; deny?: string[] } };
};

export interface AnthropicOptions extends StreamOptions, AnthropicContextManagementOptions {
  onClaudeCodeVersionRequired?: (version: string) => void;
  onFastModeUnsupported?: (modelId: string) => void;
  thinkingEnabled?: boolean;
  thinkingBudgetTokens?: number;
  effort?: AnthropicEffort;
  thinkingDisplay?: AnthropicThinkingDisplay;
  interleavedThinking?: boolean;
  toolChoice?: "auto" | "any" | "none" | { type: "tool"; name: string };
  /**
   * Builds the SDK client for providers that need another Anthropic SDK class or auth
   * (for example Vertex or Bedrock Mantle). Core passes its guarded model fetch, so
   * requests keep proxy, SSRF and redirect policy plus model-fetch tracing.
   */
  createClient?: (options: AnthropicClientFactoryOptions) => Anthropic | Promise<Anthropic>;
  /**
   * @deprecated Use `createClient`. A prebuilt client bypasses the guarded model fetch
   * (proxy, SSRF and redirect policy). Kept only so already-published provider plugins
   * keep working; removed once @openclaw/anthropic-vertex-provider and
   * @openclaw/amazon-bedrock-mantle-provider ship with `createClient`.
   */
  client?: Anthropic;
}

type AnthropicClientFactoryOptions = {
  baseURL: string;
  fetch: typeof globalThis.fetch | undefined;
  maxRetries: 0;
};

export type BaseOpenAIStreamOptions = ProviderStreamOptions & {
  topP?: number;
  authProfileId?: string;
  firstEventTimeoutMs?: number;
  onFirstEventTimeout?: (reason: Error) => void;
  openclawCodeModeToolSurface?: boolean;
  openclawCodeModeAllowedHostedToolTypes?: Set<string>;
  frequencyPenalty?: number;
  presencePenalty?: number;
  seed?: number;
};

export type OpenAICompletionsOptions = BaseOpenAIStreamOptions & {
  streaming?: boolean;
  toolChoice?: OpenAICompletionsToolChoice;
  reasoning?: OpenAIReasoningEffort | "off";
  reasoningEffort?: OpenAIReasoningEffort | "off";
};
