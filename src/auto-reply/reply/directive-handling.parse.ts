import type { ModelAliasIndex } from "../../agents/model-selection-alias-scope.js";
import { extractModelDirective, maskQuotedModelCommands, scanModelDirective } from "../model.js";
import { isSessionDefaultDirectiveValue } from "../thinking.shared.js";
import type { DirectiveRemoval } from "./directive-parsing.js";
import {
  extractElevatedDirective,
  extractExecDirective,
  extractFastDirective,
  extractReasoningDirective,
  extractStatusDirective,
  extractTraceDirective,
  extractThinkDirective,
  extractVerboseDirective,
} from "./directives.js";
import { extractQueueDirective } from "./queue/directive.js";

const REPLY_DIRECTIVE_COMMANDS = {
  think: "hasThinkDirective",
  verbose: "hasVerboseDirective",
  trace: "hasTraceDirective",
  fast: "hasFastDirective",
  reasoning: "hasReasoningDirective",
  elevated: "hasElevatedDirective",
  exec: "hasExecDirective",
  model: "hasModelDirective",
  queue: "hasQueueDirective",
} as const;
const SESSION_DIRECTIVE_ENTRIES = Object.entries(REPLY_DIRECTIVE_COMMANDS);

type ReplyDirectiveCommand = keyof typeof REPLY_DIRECTIVE_COMMANDS;

export function resolveReplyDirectiveCommand(
  commandKey: string | undefined,
): ReplyDirectiveCommand | undefined {
  return commandKey && Object.hasOwn(REPLY_DIRECTIVE_COMMANDS, commandKey)
    ? (commandKey as ReplyDirectiveCommand)
    : undefined;
}

export function isModelIndependentDirectiveCommand(
  name: ReplyDirectiveCommand,
  args: string,
): boolean {
  const directives = scanSessionDirectives(
    `/${name} ${args}`,
    {
      command: { kind: "text", name },
    },
    (value) => scanModelDirective(value),
  );
  return directives.command !== undefined || directives.cleaned.trim() === "";
}

type SessionDirectiveOptions = {
  modelAliases?: string[];
  modelAliasIndex?: ModelAliasIndex;
  modelIds?: (provider?: string) => Iterable<string>;
  isKnownInlineModel?: (raw: string) => boolean;
  allowStatusDirective?: boolean;
  onRemove?: DirectiveRemoval;
  command?: { kind: "native" | "text"; name: ReplyDirectiveCommand };
};

type DirectiveMatch = {
  cleaned: string;
  hasDirective: boolean;
  deferred?: boolean;
};

function scanSessionDirectives<TModel extends DirectiveMatch>(
  body: string,
  options: SessionDirectiveOptions | undefined,
  parseModel: (value: string) => TModel,
) {
  const invocation = options?.command;
  const textExec =
    invocation?.kind === "text" && invocation.name === "exec"
      ? extractExecDirective(body)
      : undefined;
  const command =
    invocation?.kind === "native"
      ? invocation.name
      : textExec?.hasDirective && !textExec.hasExecOptions && textExec.cleaned
        ? "exec"
        : undefined;
  let cleaned = body;
  let siblingText: string | undefined;
  let hasAnyDirective = false;
  const parseScopedDirective = <T extends DirectiveMatch>(
    commandName: ReplyDirectiveCommand,
    extract: (value: string, options: { strict: boolean; onRemove?: DirectiveRemoval }) => T,
  ): T => {
    if (command && command !== commandName) {
      return { cleaned, hasDirective: false } as T;
    }
    const source = cleaned;
    const input =
      commandName === "model" ? source : (siblingText ??= maskQuotedModelCommands(source));
    const parsed = extract(input, {
      strict: command === commandName,
      onRemove:
        input === source
          ? options?.onRemove
          : (start, end, syntaxStart, syntaxEnd) => {
              cleaned = cleaned.slice(0, start) + cleaned.slice(end);
              options?.onRemove?.(start, end, syntaxStart, syntaxEnd);
            },
    });
    if (input === source) {
      cleaned = parsed.cleaned;
    }
    if (cleaned !== source) {
      siblingText = undefined;
    }
    hasAnyDirective ||= parsed.hasDirective;
    return parsed;
  };
  const initialModel = parseScopedDirective("model", parseModel);
  let exposesCompactDirective = false;
  const think = parseScopedDirective("think", (value, parseOptions) =>
    extractThinkDirective(value, {
      ...parseOptions,
      onRemove: (start, end, syntaxStart, syntaxEnd) => {
        exposesCompactDirective = value[syntaxEnd] === "/";
        parseOptions.onRemove?.(start, end, syntaxStart, syntaxEnd);
      },
    }),
  );
  let model =
    !initialModel.hasDirective &&
    !initialModel.deferred &&
    think.thinkLevel &&
    exposesCompactDirective
      ? parseScopedDirective("model", parseModel)
      : initialModel;
  const verbose = parseScopedDirective("verbose", extractVerboseDirective);
  const trace = parseScopedDirective("trace", extractTraceDirective);
  const fast = parseScopedDirective("fast", extractFastDirective);
  const reasoning = parseScopedDirective("reasoning", extractReasoningDirective);
  const elevated = parseScopedDirective("elevated", extractElevatedDirective);
  const exec = parseScopedDirective("exec", extractExecDirective);
  const allowStatusDirective = options?.allowStatusDirective !== false && !command;
  const { cleaned: statusCleaned, hasDirective: hasStatusDirective } = allowStatusDirective
    ? extractStatusDirective(cleaned, options?.onRemove)
    : { cleaned, hasDirective: false };
  if (hasStatusDirective) {
    siblingText = undefined;
  }
  cleaned = statusCleaned;
  hasAnyDirective ||= hasStatusDirective;
  const queue = parseScopedDirective("queue", extractQueueDirective);
  if (model.deferred && hasAnyDirective && cleaned.trimStart().startsWith("/")) {
    model = parseScopedDirective("model", parseModel);
  }
  return {
    cleaned,
    command: hasAnyDirective ? command : undefined,
    think,
    verbose,
    trace,
    fast,
    reasoning,
    elevated,
    exec,
    hasStatusDirective,
    model,
    queue,
  };
}

export function parseInlineSessionDirectives(body: string, options?: SessionDirectiveOptions) {
  const {
    cleaned,
    command,
    think,
    verbose,
    trace,
    fast,
    reasoning,
    elevated,
    exec,
    hasStatusDirective,
    model,
    queue,
  } = scanSessionDirectives(body, options, (value) =>
    extractModelDirective(value, {
      aliases: options?.modelAliases,
      modelAliasIndex: options?.modelAliasIndex,
      modelIds: options?.modelIds,
      isKnownInlineModel: options?.isKnownInlineModel,
      onRemove: options?.onRemove,
    }),
  );
  return {
    cleaned,
    ...(command
      ? {
          command: {
            name: command,
            ...(cleaned ? { unconsumedArguments: cleaned } : {}),
          },
        }
      : {}),
    hasThinkDirective: think.hasDirective,
    thinkLevel: think.thinkLevel,
    rawThinkLevel: think.rawLevel,
    clearThinkLevel: think.hasDirective && isSessionDefaultDirectiveValue(think.rawLevel),
    hasVerboseDirective: verbose.hasDirective,
    verboseLevel: verbose.verboseLevel,
    rawVerboseLevel: verbose.rawLevel,
    hasTraceDirective: trace.hasDirective,
    traceLevel: trace.traceLevel,
    rawTraceLevel: trace.rawLevel,
    hasFastDirective: fast.hasDirective,
    fastMode: fast.fastMode,
    rawFastMode: fast.rawLevel,
    clearFastMode: fast.hasDirective && isSessionDefaultDirectiveValue(fast.rawLevel),
    hasReasoningDirective: reasoning.hasDirective,
    reasoningLevel: reasoning.reasoningLevel,
    rawReasoningLevel: reasoning.rawLevel,
    hasElevatedDirective: elevated.hasDirective,
    elevatedLevel: elevated.elevatedLevel,
    rawElevatedLevel: elevated.rawLevel,
    hasExecDirective: exec.hasDirective,
    execHost: exec.execHost,
    execSecurity: exec.execSecurity,
    execAsk: exec.execAsk,
    execNode: exec.execNode,
    rawExecHost: exec.rawExecHost,
    rawExecSecurity: exec.rawExecSecurity,
    rawExecAsk: exec.rawExecAsk,
    rawExecNode: exec.rawExecNode,
    hasExecOptions: exec.hasExecOptions,
    invalidExecHost: exec.invalidHost,
    invalidExecSecurity: exec.invalidSecurity,
    invalidExecAsk: exec.invalidAsk,
    invalidExecNode: exec.invalidNode,
    hasStatusDirective,
    ...(model.invalidQuotedModel ? { invalidQuotedModel: true } : {}),
    ...(model.invalidQuotedProfile ? { invalidModelProfile: true } : {}),
    ...(model.unexpectedOption ? { unexpectedModelOption: model.unexpectedOption } : {}),
    hasModelDirective: model.hasDirective,
    rawModelDirective: model.rawModel,
    rawModelProfile: model.rawProfile,
    ...(model.numericProfileConflict ? { numericProfileConflict: true } : {}),
    rawModelRuntime: model.rawRuntime,
    modelDirectiveSource: model.source,
    modelScope: model.scope,
    modelScopeConflict: model.scopeConflict,
    hasQueueDirective: queue.hasDirective,
    queueMode: queue.queueMode,
    queueReset: queue.queueReset,
    rawQueueMode: queue.rawMode,
    debounceMs: queue.debounceMs,
    cap: queue.cap,
    dropPolicy: queue.dropPolicy,
    rawDebounce: queue.rawDebounce,
    rawCap: queue.rawCap,
    rawDrop: queue.rawDrop,
    hasQueueOptions: queue.hasOptions,
  };
}

export type InlineDirectives = ReturnType<typeof parseInlineSessionDirectives>;

export function hasSessionDirectives(
  directives: InlineDirectives,
  except?: ReplyDirectiveCommand,
): boolean {
  return SESSION_DIRECTIVE_ENTRIES.some(([name, flag]) => name !== except && directives[flag]);
}
