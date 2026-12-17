import type { SourceReplyDeliveryMode } from "../get-reply-options.types.js";

type SourceReplyDeliveryModeOrigin = "stable_policy" | "runtime_default";

export type SourceReplyDeliveryRuntimeOptions = {
  sourceReplyDeliveryModeOrigin?: SourceReplyDeliveryModeOrigin;
  onSourceReplyDeliveryModeResolved?: (mode: SourceReplyDeliveryMode) => void;
};

type SourceReplyDeliveryProjection = {
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  extraSystemPrompt?: string;
  extraSystemPromptTurnContext?: { start: number; text: string };
};

type SourceReplyDeliveryRuntime = {
  readonly origin: SourceReplyDeliveryModeOrigin;
  readonly currentMode: SourceReplyDeliveryMode;
  withFixedMode: (
    owner: SourceReplyDeliveryProjection,
    mode: SourceReplyDeliveryMode,
  ) => SourceReplyDeliveryRuntime;
  trackTurn: (
    run: SourceReplyDeliveryProjection,
    options?: SourceReplyDeliveryProjection,
  ) => Disposable;
  applyMode: (owner: SourceReplyDeliveryProjection, mode: SourceReplyDeliveryMode) => void;
  applyPreparedMode: (owner: SourceReplyDeliveryProjection, mode: SourceReplyDeliveryMode) => void;
  projectSessionPrompt: (
    owner: SourceReplyDeliveryProjection,
    mode?: SourceReplyDeliveryMode,
  ) => SourceReplyDeliveryProjection;
  selectPromptComponents: (
    owner: SourceReplyDeliveryProjection,
    components: Record<SourceReplyDeliveryMode, string>,
  ) => void;
};

const sourceReplyDeliveryRuntimeKey = "__openclawSourceReplyDeliveryRuntime" as const;
type SourceReplyDeliveryRuntimeOwner = {
  [sourceReplyDeliveryRuntimeKey]?: SourceReplyDeliveryRuntime;
};

export function bindSourceReplyDeliveryRuntime(
  owner: object,
  runtime: SourceReplyDeliveryRuntime,
): void {
  (owner as SourceReplyDeliveryRuntimeOwner)[sourceReplyDeliveryRuntimeKey] = runtime;
}

export function readSourceReplyDeliveryRuntime(
  owner: object,
): SourceReplyDeliveryRuntime | undefined {
  return (owner as SourceReplyDeliveryRuntimeOwner)[sourceReplyDeliveryRuntimeKey];
}

export function createSourceReplyDeliveryRuntime(params: {
  origin: SourceReplyDeliveryModeOrigin;
  initialMode: SourceReplyDeliveryMode;
  projections: SourceReplyDeliveryProjection[];
  promptComponentByMode: Record<SourceReplyDeliveryMode, string>;
  promptComponentOffset: number | undefined;
  onModeResolved?: (mode: SourceReplyDeliveryMode) => void;
}): SourceReplyDeliveryRuntime {
  const turns = new Set([params.projections.slice()]);
  const projectionsFor = (owner: SourceReplyDeliveryProjection) => {
    const projections = new Set<SourceReplyDeliveryProjection>();
    for (const turn of turns) {
      for (const projection of turn) {
        projections.add(projection);
      }
    }
    projections.add(owner);
    return projections;
  };
  let currentMode = params.initialMode;
  let promptComponentByMode = params.promptComponentByMode;
  const projectPrompt = (projection: SourceReplyDeliveryProjection, nextComponent: string) => {
    const prompt = projection.extraSystemPrompt;
    if (!nextComponent || !prompt) {
      return;
    }
    const offset = params.promptComponentOffset ?? -1;
    const currentComponent = Object.values(promptComponentByMode).find(
      (component) => component && prompt.slice(offset, offset + component.length) === component,
    );
    if (currentComponent && currentComponent !== nextComponent && offset >= 0) {
      const context = projection.extraSystemPromptTurnContext;
      const end = context ? context.start + context.text.length : -1;
      const valid =
        context &&
        context.text &&
        Number.isInteger(context.start) &&
        context.start >= 0 &&
        prompt.slice(context.start, end) === context.text &&
        (context.start === 0 || prompt.slice(context.start - 2, context.start) === "\n\n") &&
        (end === prompt.length || prompt.slice(end, end + 2) === "\n\n");
      if (valid && context.start <= offset && end >= offset + currentComponent.length) {
        const relative = offset - context.start;
        projection.extraSystemPromptTurnContext = {
          start: context.start,
          text:
            context.text.slice(0, relative) +
            nextComponent +
            context.text.slice(relative + currentComponent.length),
        };
      } else if (valid && context.start >= offset + currentComponent.length) {
        projection.extraSystemPromptTurnContext = {
          ...context,
          start: context.start + nextComponent.length - currentComponent.length,
        };
      } else if (!valid || end > offset) {
        projection.extraSystemPromptTurnContext = undefined;
      }
      projection.extraSystemPrompt =
        prompt.slice(0, offset) + nextComponent + prompt.slice(offset + currentComponent.length);
    }
  };
  const selectPromptComponents = (
    owner: SourceReplyDeliveryProjection,
    components: Record<SourceReplyDeliveryMode, string>,
  ) => {
    for (const projection of projectionsFor(owner)) {
      projectPrompt(projection, components[currentMode]);
    }
    promptComponentByMode = components;
  };
  const applyMode = (
    owner: SourceReplyDeliveryProjection,
    mode: SourceReplyDeliveryMode,
    updatePrompt: boolean,
  ) => {
    currentMode = mode;
    for (const projection of projectionsFor(owner)) {
      projection.sourceReplyDeliveryMode = mode;
    }
    if (updatePrompt) {
      selectPromptComponents(owner, promptComponentByMode);
    }
    params.onModeResolved?.(mode);
  };
  return {
    origin: params.origin,
    get currentMode() {
      return currentMode;
    },
    withFixedMode: (owner, mode) => {
      const fixed = createSourceReplyDeliveryRuntime({
        ...params,
        origin: "stable_policy",
        initialMode: mode,
        projections: [owner],
        onModeResolved: undefined,
      });
      fixed.selectPromptComponents(owner, promptComponentByMode);
      return fixed;
    },
    trackTurn(run, options) {
      const turn = options ? [run, options] : [run];
      turns.add(turn);
      return {
        [Symbol.dispose]() {
          turns.delete(turn);
        },
      };
    },
    applyMode: (owner, mode) => applyMode(owner, mode, false),
    applyPreparedMode: (owner, mode) => applyMode(owner, mode, true),
    selectPromptComponents,
    projectSessionPrompt: (owner, mode = params.initialMode) => {
      if (promptComponentByMode === params.promptComponentByMode) {
        return owner;
      }
      const projection = { ...owner };
      projectPrompt(projection, params.promptComponentByMode[mode]);
      return projection;
    },
  };
}
