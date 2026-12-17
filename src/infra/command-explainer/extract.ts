import type { Node as TreeSitterNode } from "web-tree-sitter";
import {
  detectCarriedShellBuiltinArgv,
  detectCarrierInlineEvalArgv as detectSharedCarrierInlineEvalArgv,
  detectCommandCarrierArgv,
  detectInlineEvalArgv,
  detectShellWrapperThroughCarrierArgv,
} from "../command-analysis/risks.js";
import { parseEnvInvocationPrelude, SOURCE_EXECUTABLES } from "../command-carriers.js";
import { resolveDispatchWrapperTrustPlan } from "../dispatch-wrapper-resolution.js";
import { normalizeExecutableToken } from "../exec-wrapper-resolution.js";
import { POSIX_INLINE_COMMAND_FLAGS, resolveInlineCommandMatch } from "../shell-inline-command.js";
import {
  extractShellWrapperInlineCommand,
  isShellWrapperExecutable,
  POSIX_PARSEABLE_SHELL_WRAPPERS,
  resolveShellWrapperTransportArgv,
} from "../shell-wrapper-resolution.js";
import { decodeShellText, hasEscapedLineContinuation, shellWordValue } from "./shell-text.js";
import {
  findUnparsedSource,
  preserveEscapedTrailingBlank,
  recoverLiteralWords,
  type RecoveredWord,
} from "./token-gaps.js";
import {
  resolveCommandOperators,
  type CommandOperatorSource,
  type RecordedCommandStep,
} from "./topology.js";
import {
  assertExplainableShellSource,
  CommandExplanationUnsupportedControlCharacterError,
  SHELL_CONTROL_CHARACTERS,
  getBashParserForCommandExplanation,
  type BashCommandParser,
} from "./tree-sitter-runtime.js";
import type {
  CommandContext,
  CommandExplanation,
  CommandRisk,
  CommandShape,
  SourceSpan,
} from "./types.js";

type MutableExplanation = {
  shapes: Set<CommandShape>;
  commands: RecordedCommandStep[];
  operatorSources: CommandOperatorSource[];
  risks: CommandRisk[];
  hasParseError: boolean;
  remainingNodes: number;
};

type SourceCoverage = { source: string; gap?: ReturnType<typeof findUnparsedSource> };

type CommandArgument = {
  value: string;
  span: SourceSpan;
  node: TreeSitterNode | RecoveredWord;
};

type CommandArgv = {
  argv: string[];
  arguments: CommandArgument[];
  dynamicArguments: (CommandArgument & { text: string })[];
};

type WalkState = {
  allowLiteralControlArguments: boolean;
  parse: BashCommandParser;
  wrapperPayloadDepth: number;
  spanBase: SpanBase;
  parentCommandId?: string;
};

type WalkFrame = {
  node: TreeSitterNode;
  context: CommandContext;
  state: WalkState;
};

const MAX_WRAPPER_PAYLOAD_DEPTH = 2;
const MAX_COMMAND_EXPLANATION_NODES = 50_000;

export class CommandExplanationWorkLimitError extends Error {}

type SpanBase = {
  mapOffset?: (offset: number, edge: "start" | "end") => number;
  positionAt: (index: number) => SourceSpan["startPosition"];
};

function rootSpanBase(source: string): SpanBase {
  const lineStarts: number[] = [];
  return {
    positionAt(index) {
      if (lineStarts.length === 0) {
        lineStarts.push(0);
        for (let lf = source.indexOf("\n"); lf >= 0; lf = source.indexOf("\n", lf + 1)) {
          lineStarts.push(lf + 1);
        }
      }
      let row = 0;
      let lineStart = 0;
      let end = lineStarts.length;
      while (row + 1 < end) {
        const mid = Math.floor((row + end) / 2);
        const start = lineStarts[mid];
        if (start !== undefined && start <= index) {
          row = mid;
          lineStart = start;
        } else {
          end = mid;
        }
      }
      return { row, column: index - lineStart };
    },
  };
}

function hasDirectChildType(node: TreeSitterNode, type: string): boolean {
  return node.children.some((child) => child.type === type);
}

function translateSpan(
  span: Pick<SourceSpan, "startIndex" | "endIndex">,
  base: SpanBase,
): SourceSpan {
  const startIndex = base.mapOffset?.(span.startIndex, "start") ?? span.startIndex;
  const endIndex = base.mapOffset?.(span.endIndex, "end") ?? span.endIndex;
  return {
    startIndex,
    endIndex,
    startPosition: base.positionAt(startIndex),
    endPosition: base.positionAt(endIndex),
  };
}

function spanFromNode(node: TreeSitterNode, base: SpanBase): SourceSpan {
  if (base.mapOffset) {
    return translateSpan(node, base);
  }
  const { startIndex, endIndex, startPosition, endPosition } = node;
  return { startIndex, endIndex, startPosition, endPosition };
}

function decodedSourceOffsetsForNode(node: TreeSitterNode, value: string): number[] {
  const prefixLength =
    node.type === "string" || node.type === "raw_string"
      ? 1
      : node.type === "ansi_c_string"
        ? 2
        : 0;
  if (node.type !== "raw_string") {
    const sourceOffsets: number[] = [];
    const quoting =
      node.type === "string" ? "double" : node.type === "ansi_c_string" ? "ansi-c" : "unquoted";
    const decoded = decodeShellText(node.text, quoting, sourceOffsets);
    if (decoded === value && sourceOffsets.length === value.length + 1) {
      return sourceOffsets;
    }
  }
  return Array.from({ length: value.length + 1 }, (_, index) => prefixLength + index);
}

function argumentSourceOffsets({ node, value }: CommandArgument) {
  if (!("parts" in node) && node.type !== "concatenation") {
    const offsets = decodedSourceOffsetsForNode(node, value);
    return { start: offsets, end: offsets };
  }
  const start: number[] = [];
  const end: number[] = [];
  for (const part of "parts" in node ? node.parts : node.namedChildren) {
    const offsets =
      "type" in part ? decodedSourceOffsetsForNode(part, shellWordValue(part).value) : [0, 2];
    const base = part.startIndex - node.startIndex;
    const cursor = start.length;
    for (const [index, offset] of offsets.entries()) {
      if (index < offsets.length - 1) {
        start[cursor + index] = base + offset;
      }
      if (index > 0) {
        end[cursor + index] = base + offset;
      }
    }
  }
  return { start, end };
}

const COMMAND_ARGUMENT_NODE_TYPES = new Set([
  "ansi_c_string",
  "arithmetic_expansion",
  "command_substitution",
  "concatenation",
  "expansion",
  "number",
  "process_substitution",
  "raw_string",
  "simple_expansion",
  "string",
  "word",
]);

function appendCommandArgument(node: TreeSitterNode, parsed: CommandArgv, state: WalkState): void {
  const value = shellWordValue(node);
  const argument = {
    value: value.value,
    span: spanFromNode(node, state.spanBase),
    node,
  };
  parsed.arguments.push(argument);
  if (value.kind === "dynamic") {
    parsed.dynamicArguments.push({ ...argument, text: node.text });
  }
  parsed.argv.push(value.value);
}

function argvFromCommand(
  node: TreeSitterNode,
  nameNode: TreeSitterNode | null,
  state: WalkState,
  words: RecoveredWord[] | null,
): CommandArgv | null {
  let executable: string;
  if (node.type === "command") {
    if (
      !nameNode ||
      hasEscapedLineContinuation(nameNode.text) ||
      /^[^\s]*\\(?:\r\n|[\r\n])/.test(node.text)
    ) {
      return null;
    }
    const value = shellWordValue(nameNode);
    if (value.kind !== "literal") {
      return null;
    }
    executable = value.value;
  } else if (node.type === "declaration_command") {
    executable = node.text.trimStart().match(/^\S+/)?.[0] ?? "";
  } else {
    const trimmed = node.text.trimStart();
    executable = trimmed.startsWith("[[") ? "[[" : trimmed.startsWith("[") ? "[" : "";
  }
  if (node.type !== "command" && !executable) {
    return null;
  }
  const parsed: CommandArgv = { argv: [executable], arguments: [], dynamicArguments: [] };
  if (words) {
    for (const word of words) {
      parsed.arguments.push({
        node: word,
        value: word.value,
        span: translateSpan(word, state.spanBase),
      });
      parsed.argv.push(word.value);
    }
    return parsed;
  }
  const children =
    node.type === "command" ? node.childrenForFieldName("argument") : node.namedChildren;
  for (const child of children) {
    if (node.type === "test_command") {
      appendTestCommandArguments(child, parsed, state);
    } else if (
      COMMAND_ARGUMENT_NODE_TYPES.has(child.type) ||
      (node.type === "declaration_command" && child.type === "variable_assignment")
    ) {
      appendCommandArgument(child, parsed, state);
    }
  }
  return parsed;
}

function appendTestCommandArguments(
  root: TreeSitterNode,
  parsed: CommandArgv,
  state: WalkState,
): void {
  const pending = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.type === "test_operator" || COMMAND_ARGUMENT_NODE_TYPES.has(node.type)) {
      appendCommandArgument(node, parsed, state);
      continue;
    }
    for (let index = node.namedChildren.length - 1; index >= 0; index -= 1) {
      const child = node.namedChildren[index];
      if (child) {
        pending.push(child);
      }
    }
  }
}

function isCommandLikeNode(node: TreeSitterNode): boolean {
  return (
    node.type === "command" || node.type === "declaration_command" || node.type === "test_command"
  );
}

function isDynamicStandaloneAssignment(node: TreeSitterNode): boolean {
  if (node.type !== "variable_assignment") {
    return false;
  }
  const parentType = node.parent?.type;
  if (parentType === "command" || parentType === "declaration_command") {
    return false;
  }
  const value = node.childForFieldName("value");
  return (
    node.childForFieldName("name")?.type === "subscript" ||
    (value?.type === "array" &&
      value.namedChildren.some((entry) => /^\s*\[[\s\S]*\]\+?=/u.test(entry.text))) ||
    node.descendantsOfType(["arithmetic_expansion", "expansion"]).length > 0
  );
}

function recordShape(node: TreeSitterNode, output: MutableExplanation): void {
  if (
    (node.type === "program" || node.type === "list") &&
    (hasDirectChildType(node, ";") || node.namedChildren.filter(isCommandLikeNode).length > 1)
  ) {
    output.shapes.add("sequence");
  }
  if (hasDirectChildType(node, "&")) {
    output.shapes.add("background");
  }
  if (node.type === "list") {
    if (hasDirectChildType(node, "&&")) {
      output.shapes.add("and");
    }
    if (hasDirectChildType(node, "||")) {
      output.shapes.add("or");
    }
  }
  const shape = STATEMENT_SHAPES.get(node.type);
  if (shape) {
    output.shapes.add(shape);
  }
}

const STATEMENT_SHAPES = new Map<string, CommandShape>([
  ["pipeline", "pipeline"],
  ["if_statement", "if"],
  ["for_statement", "for"],
  ["while_statement", "while"],
  ["case_statement", "case"],
  ["subshell", "subshell"],
  ["compound_statement", "group"],
]);

function shellCommandFlag(
  argv: string[],
  startIndex: number,
): { flag: string; index: number } | null {
  const shell = normalizeExecutableToken(argv[startIndex - 1] ?? argv[0] ?? "");
  const isPosix = shell !== "cmd" && shell !== "powershell" && shell !== "pwsh";
  const flags =
    shell === "cmd"
      ? ["/c", "/k"]
      : isPosix
        ? ["-c", "--command"]
        : ["-c", "-command", "--command", "-encodedcommand", "-enc", "-e", "-f", "-file"];
  for (let index = startIndex; index < argv.length; index += 1) {
    const token = argv[index]?.trim();
    if (!token) {
      continue;
    }
    if (token === "--") {
      break;
    }
    const lower = token.toLowerCase();
    if (
      flags.includes(lower) ||
      (isPosix && token.startsWith("-") && !token.startsWith("--") && lower.slice(1).includes("c"))
    ) {
      return { flag: token, index };
    }
  }
  return null;
}

function canParseShellWrapperPayload(transportArgv: string[], commandFlag: string | null): boolean {
  const shellExecutable = normalizeExecutableToken(transportArgv[0] ?? "");
  if (!POSIX_PARSEABLE_SHELL_WRAPPERS.has(shellExecutable)) {
    return false;
  }
  const lowerFlag = commandFlag?.toLowerCase() ?? "";
  return lowerFlag === "-c" || lowerFlag === "--command" || /^-[^-]*c[^-]*$/i.test(lowerFlag);
}

export function resolvePosixInlineSource(transportArgv: string[], payload: string) {
  const { valueTokenIndex } = resolveInlineCommandMatch(transportArgv, POSIX_INLINE_COMMAND_FLAGS, {
    allowCombinedC: true,
  });
  const token = valueTokenIndex === null ? undefined : transportArgv[valueTokenIndex];
  if (token === undefined) {
    return { valueTokenIndex: null, command: payload };
  }
  return { valueTokenIndex, command: preserveEscapedTrailingBlank(payload, token) };
}

function payloadBaseFromArguments(
  payload: string,
  valueTokenIndex: number | null,
  transportArgv: string[],
  parsed: CommandArgv,
  parentBase: SpanBase,
): SpanBase | null {
  if (valueTokenIndex === null) {
    return null;
  }
  let argument = parsed.arguments.at(valueTokenIndex - transportArgv.length);
  const split = argument?.value !== transportArgv[valueTokenIndex];
  if (split) {
    const dispatch = resolveDispatchWrapperTrustPlan(parsed.argv).wrapperInvocations.at(-1);
    const env = dispatch && parseEnvInvocationPrelude(dispatch.sourceArgv);
    if (!dispatch || !env?.splitArgv) {
      return null;
    }
    const trailing = dispatch.sourceArgv.length - env.commandIndex;
    argument = parsed.arguments.at(-1 - trailing);
  }
  if (!argument) {
    return null;
  }
  const payloadOffset = split
    ? argument.value.indexOf(payload)
    : argument.value.lastIndexOf(payload);
  const sourceOffsets = argumentSourceOffsets(argument);
  const rawPayloadOffset = sourceOffsets.start[payloadOffset];
  if (rawPayloadOffset === undefined) {
    return null;
  }
  return {
    positionAt: parentBase.positionAt,
    mapOffset(offset, edge) {
      const rawOffset = sourceOffsets[edge][payloadOffset + offset];
      const index = argument.node.startIndex + (rawOffset ?? rawPayloadOffset + offset);
      return parentBase.mapOffset?.(index, edge) ?? index;
    },
  };
}

function recordCommandRisks(
  parsed: CommandArgv,
  span: SourceSpan,
  output: MutableExplanation,
  parentBase: SpanBase,
): { command: string; spanBase: SpanBase } | null {
  const { argv, dynamicArguments } = parsed;
  const executable = argv[0];
  if (!executable) {
    return null;
  }
  const normalizedExecutable = normalizeExecutableToken(executable);
  for (const argument of dynamicArguments) {
    output.risks.push({
      kind: "dynamic-argument",
      command: normalizedExecutable,
      text: argument.text,
      span: argument.span,
    });
  }
  const inlineEval = detectInlineEvalArgv(argv) ?? detectSharedCarrierInlineEvalArgv(argv);
  if (inlineEval) {
    output.risks.push({
      kind: "inline-eval",
      command: inlineEval.normalizedExecutable,
      flag: inlineEval.flag,
      span,
    });
  }

  const shellWrapperPayload = extractShellWrapperInlineCommand(argv);
  let wrapperPayload: { command: string; spanBase: SpanBase } | null = null;
  if (shellWrapperPayload) {
    const transportArgv = resolveShellWrapperTransportArgv(argv) ?? argv;
    const shellExecutable = transportArgv[0] ?? executable;
    const commandFlag = shellCommandFlag(transportArgv, 1) ?? shellCommandFlag(argv, 1);
    if (
      !dynamicArguments.some((argument) => argument.value === shellWrapperPayload) &&
      canParseShellWrapperPayload(transportArgv, commandFlag?.flag ?? null)
    ) {
      const { command, valueTokenIndex } = resolvePosixInlineSource(
        transportArgv,
        shellWrapperPayload,
      );
      const spanBase = payloadBaseFromArguments(
        command,
        valueTokenIndex,
        transportArgv,
        parsed,
        parentBase,
      );
      if (spanBase) {
        wrapperPayload = { command, spanBase };
      }
    }
    if (isShellWrapperExecutable(executable)) {
      output.risks.push({
        kind: "shell-wrapper",
        executable: shellExecutable,
        flag: commandFlag?.flag ?? "-c",
        payload: wrapperPayload?.command ?? shellWrapperPayload,
        span,
      });
    } else {
      output.risks.push({
        kind: "shell-wrapper-through-carrier",
        span,
      });
    }
  }

  for (const carrier of detectCommandCarrierArgv(argv)) {
    output.risks.push({
      kind: "command-carrier",
      command: carrier.command,
      flag: carrier.flag,
      span,
    });
  }
  if (normalizedExecutable === "eval") {
    output.risks.push({ kind: "eval", span });
  }
  if (SOURCE_EXECUTABLES.has(normalizedExecutable)) {
    output.risks.push({ kind: "source", command: normalizedExecutable, span });
  }
  if (normalizedExecutable === "alias") {
    output.risks.push({ kind: "alias", span });
  }
  const carrierShellWrapper = !shellWrapperPayload
    ? detectShellWrapperThroughCarrierArgv(argv, shellCommandFlag)
    : null;
  if (carrierShellWrapper) {
    output.risks.push({
      kind: "shell-wrapper-through-carrier",
      span,
    });
  }

  const carriedShellBuiltin = detectCarriedShellBuiltinArgv(argv);
  if (carriedShellBuiltin?.kind === "eval") {
    output.risks.push({ kind: "eval", span });
  } else if (carriedShellBuiltin?.kind === "source") {
    output.risks.push({
      kind: "source",
      command: carriedShellBuiltin.command,
      span,
    });
  }
  return wrapperPayload;
}

function visitNode(
  node: TreeSitterNode,
  output: MutableExplanation,
  context: CommandContext,
  state: WalkState,
  coverage: SourceCoverage,
): CommandContext {
  recordShape(node, output);
  let missing = findUnparsedSource(coverage.source, node);

  const span = spanFromNode(node, state.spanBase);
  let childContext = context;
  if (node.type === "program" && hasEscapedLineContinuation(node.text)) {
    output.risks.push({ kind: "line-continuation", span });
  } else if (node.type === "word" && /(?:\r\n|[\r\n])\\/.test(node.text)) {
    output.risks.push({ kind: "line-continuation", span });
  }

  if (node.type === "function_definition") {
    const nameNode = node.childForFieldName("name");
    output.risks.push({
      kind: "function-definition",
      name: nameNode?.text ?? "",
      span,
    });
    childContext = "function-definition";
  } else if (node.type === "command_substitution") {
    output.risks.push({ kind: "command-substitution", span });
    childContext = "command-substitution";
  } else if (node.type === "process_substitution") {
    output.risks.push({ kind: "process-substitution", span });
    childContext = "process-substitution";
  } else if (node.type === "heredoc_redirect") {
    output.risks.push({ kind: "heredoc", span });
  } else if (node.type === "herestring_redirect") {
    output.risks.push({ kind: "here-string", span });
  } else if (node.type === "file_redirect") {
    output.risks.push({ kind: "redirect", span });
  } else if (node.type === "ERROR") {
    output.risks.push({ kind: "syntax-error", span });
  } else if (isDynamicStandaloneAssignment(node)) {
    output.risks.push({ kind: "dynamic-assignment", span });
  }

  if (isCommandLikeNode(node)) {
    const nameNode = node.type === "command" ? node.childForFieldName("name") : null;
    const words =
      missing && nameNode && !node.hasError && missing.startIndex >= nameNode.endIndex
        ? recoverLiteralWords(coverage.source, nameNode.endIndex, node)
        : null;
    const parsed = argvFromCommand(node, nameNode, state, words);
    if (parsed && words) {
      missing = undefined;
    }
    if (node.type === "command" && nameNode && !parsed) {
      output.risks.push({
        kind: "dynamic-executable",
        span: spanFromNode(nameNode, state.spanBase),
      });
    } else if (parsed) {
      const commandId = `command-${output.commands.length}`;
      const step: RecordedCommandStep = {
        id: commandId,
        context,
        executable: parsed.argv[0] ?? "",
        argv: parsed.argv,
        text: node.text,
        span,
        executableSpan:
          nameNode !== null
            ? spanFromNode(nameNode, state.spanBase)
            : (parsed.arguments[0]?.span ?? span),
      };
      if (nameNode) {
        step.argvSpans = [
          step.executableSpan,
          ...parsed.arguments.map((argument) => argument.span),
        ];
      }
      if (state.parentCommandId) {
        step.parentCommandId = state.parentCommandId;
      }
      if (step.executable) {
        output.commands.push(step);
        const wrapperPayload = recordCommandRisks(parsed, span, output, state.spanBase);
        if (wrapperPayload && state.wrapperPayloadDepth >= MAX_WRAPPER_PAYLOAD_DEPTH) {
          throw new CommandExplanationWorkLimitError(
            "Shell wrapper nesting exceeds the command explanation work limit",
          );
        }
        if (wrapperPayload) {
          const wrapperTree = state.parse(wrapperPayload.command);
          const wrapperSpanBase = wrapperPayload.spanBase;
          try {
            output.operatorSources.push({
              context: "wrapper-payload",
              parentCommandId: commandId,
              source: wrapperPayload.command,
            });
            if (wrapperTree.rootNode.hasError) {
              output.hasParseError = true;
              output.risks.push({
                kind: "syntax-error",
                span: spanFromNode(wrapperTree.rootNode, wrapperSpanBase),
              });
            }
            walk(wrapperPayload.command, wrapperTree.rootNode, output, "wrapper-payload", {
              ...state,
              wrapperPayloadDepth: state.wrapperPayloadDepth + 1,
              spanBase: wrapperSpanBase,
              parentCommandId: commandId,
            });
          } finally {
            wrapperTree.delete();
          }
        }
      }
    }
  }
  coverage.gap ??= missing;
  return childContext;
}

function hasOnlyLiteralControlArguments(source: string, root: TreeSitterNode): boolean {
  const command = root.firstNamedChild;
  if (root.hasError || root.childCount !== 1 || command?.type !== "command") {
    return false;
  }
  let checkedThrough = 0;
  for (const argument of command.childrenForFieldName("argument")) {
    if (argument.type !== "raw_string" && argument.type !== "string") {
      continue;
    }
    const word = shellWordValue(argument);
    if (word.kind !== "literal" || word.value !== argument.text.slice(1, -1)) {
      continue;
    }
    if (SHELL_CONTROL_CHARACTERS.test(source.slice(checkedThrough, argument.startIndex))) {
      return false;
    }
    checkedThrough = argument.endIndex;
  }
  return !SHELL_CONTROL_CHARACTERS.test(source.slice(checkedThrough));
}

function walk(
  source: string,
  root: TreeSitterNode,
  output: MutableExplanation,
  rootContext: CommandContext,
  rootState: WalkState,
): void {
  if (root.descendantCount > output.remainingNodes) {
    throw new CommandExplanationWorkLimitError(
      "Shell command syntax is too complex to explain safely",
    );
  }
  output.remainingNodes -= root.descendantCount;

  const initialRiskCount = output.risks.length;
  const coverage: SourceCoverage = { source };
  const pending: WalkFrame[] = [{ node: root, context: rootContext, state: rootState }];
  for (let frame = pending.pop(); frame; frame = pending.pop()) {
    const { node, context, state } = frame;
    const childContext = visitNode(node, output, context, state, coverage);
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      const child = node.children[index];
      if (child?.isNamed) {
        pending.push({ node: child, context: childContext, state });
      }
    }
  }
  if (
    SHELL_CONTROL_CHARACTERS.test(source) &&
    (!rootState.allowLiteralControlArguments ||
      output.risks.length !== initialRiskCount ||
      !hasOnlyLiteralControlArguments(source, root))
  ) {
    throw new CommandExplanationUnsupportedControlCharacterError();
  }
  if (coverage.gap) {
    output.risks.push({
      kind: "unparsed-source",
      span: translateSpan(coverage.gap, rootState.spanBase),
    });
  }
}

export async function explainShellCommand(
  source: string,
  { allowLiteralControlArguments = true } = {},
): Promise<CommandExplanation> {
  assertExplainableShellSource(source);
  const parse = await getBashParserForCommandExplanation();
  const tree = parse(source);
  try {
    const output: MutableExplanation = {
      shapes: new Set(),
      commands: [],
      operatorSources: [],
      risks: [],
      hasParseError: tree.rootNode.hasError,
      remainingNodes: MAX_COMMAND_EXPLANATION_NODES,
    };
    walk(source, tree.rootNode, output, "top-level", {
      allowLiteralControlArguments,
      parse,
      wrapperPayloadDepth: 0,
      spanBase: rootSpanBase(source),
    });
    const topLevelCommands = output.commands.filter((command) => command.context === "top-level");
    const operators = resolveCommandOperators(source, output.commands, output.operatorSources);
    return {
      ok: !output.hasParseError,
      shapes: [...output.shapes],
      topLevelCommands,
      nestedCommands: output.commands.filter((command) => command.context !== "top-level"),
      operators,
      risks: output.risks,
    };
  } finally {
    tree.delete();
  }
}
