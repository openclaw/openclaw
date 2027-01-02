import type { Node as TreeSitterNode } from "web-tree-sitter";
import { isInterpreterLikeAllowlistPattern } from "../command-analysis/inline-eval.js";
import {
  detectCarriedShellBuiltinArgv,
  detectCarrierInlineEvalArgv as detectSharedCarrierInlineEvalArgv,
  detectCommandCarrierArgv,
  detectInlineEvalArgv,
  detectShellWrapperThroughCarrierArgv,
} from "../command-analysis/risks.js";
import {
  resolveCommandBuiltinTargetIndex,
  resolveOptionCarrier,
  SOURCE_EXECUTABLES,
} from "../command-carriers.js";
import { inspectDispatchChain } from "../dispatch-wrapper-resolution.js";
import { normalizeExecutableToken } from "../exec-wrapper-resolution.js";
import {
  isDangerousHostInheritedEnvVarName,
  isHostExecutionEnvVarName,
  isNoPagerOverride,
} from "../host-env-security.js";
import {
  advancePosixInlineOptionScan,
  isDirectShellPositionalCarrierCommand,
  POSIX_INLINE_COMMAND_FLAGS,
  resolveInlineCommandMatch,
  resolvePosixShellOptions,
  trimShellBoundaryWhitespace,
} from "../shell-inline-command.js";
import {
  extractShellWrapperInlineCommand,
  isShellWrapperExecutable,
  POSIX_PARSEABLE_SHELL_WRAPPERS,
  resolveShellWrapperTransportArgv,
} from "../shell-wrapper-resolution.js";
import { commandSpanHasSeparator, type CommandSpanSourceRange } from "./command-span-scan.js";
import {
  decodeShellText,
  hasEscapedLineContinuation,
  hasUnescapedDynamicPattern,
  shellWordValue,
} from "./shell-text.js";
import {
  resolveCommandOperators,
  type LocatedCommand,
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
  commands: LocatedCommand[];
  risks: CommandRisk[];
  spanSeparatorDetected: boolean;
  recoveredSyntax?: boolean;
  unclaimedRedirect?: boolean;
  hasParseError: boolean;
  remainingNodes: number;
  assignmentScopes: Set<string | undefined>;
};

type ArgumentNode = TreeSitterNode | (SourceSpan & { type: "word"; text: "-" });

type CommandArgument = {
  text: string;
  value: string;
  span: SourceSpan;
  node: ArgumentNode;
  fragments?: ArgumentNode[];
  nativeOffsets?: number[];
};

type CommandArgv = {
  argv: string[];
  arguments: CommandArgument[];
  dynamicArguments: CommandArgument[];
};

type VariableAttribute = {
  array?: boolean;
  exported?: boolean;
  written?: boolean;
  readOnly?: boolean;
  type?: "integer" | "reference";
};
type ShellVariables = Map<string, VariableAttribute | undefined>;
type ShellOptions = ReturnType<typeof resolvePosixShellOptions>;
type ChildShellOptions = ShellOptions & { importsFunctions: boolean };
type FunctionLocals = {
  variables: ShellVariables;
  conditional?: Set<string>;
  options?: ShellOptions;
};
type FunctionDefinition = {
  body: FunctionAction[];
  prior?: FunctionDefinition;
  exported?: boolean;
};
type ShellAttributes = ShellOptions & {
  definitions: Map<string, FunctionDefinition>;
  variables: ShellVariables;
  shadowed: Map<string, FunctionLocals>;
};

type FunctionAction =
  | { expansionFailure: "required" | "nounset" }
  | {
      update: (
        shell: ShellAttributes,
        conditional: boolean,
        locals?: FunctionLocals,
      ) => void | boolean;
      builtin?: string;
      conditional: boolean;
    }
  | {
      step: RecordedCommandStep | null;
      declaration?: boolean;
      conditional: boolean;
      returns?: boolean;
      exits?: boolean;
      handler?: string;
      trapBody?: FunctionAction[];
      traps?: string[];
    }
  | {
      body: FunctionAction[];
      name?: string;
      exitTrap?: boolean;
      conditional?: boolean;
      options?: ChildShellOptions;
      loop?: boolean;
      subshell?: boolean;
    };

type RedirectedCommand = {
  command: number;
  gapBefore?: number;
  headerEnd: TreeSitterNode;
  owners: Set<number>;
  arguments: ArgumentNode[];
  expandingBody?: number;
  separatorSource?: string;
};

type WalkState = {
  gitBash?: boolean;
  inspectRedirects?: boolean;
  redirected?: RedirectedCommand;
  posixSource: boolean;
  parse: BashCommandParser;
  wrapperPayloadDepth: number;
  spanBase: SpanBase;
  shellArgv: readonly string[];
  env?: NodeJS.ProcessEnv;
  outerWrapper?: RecordedCommandStep;
  handlerOwner?: RecordedCommandStep;
  actions: FunctionAction[];
  inFunction?: boolean;
  assignmentContext?: RecordedCommandStep["assignmentContext"];
  unknownInheritedEnv?: boolean;
  parentCommandId?: string;
};

type WalkFrame = {
  loop?: FunctionAction[];
  conditional: boolean;
  node: TreeSitterNode;
  context: CommandContext;
  state: WalkState;
};

const MAX_WRAPPER_PAYLOAD_DEPTH = 2;
const MAX_COMMAND_EXPLANATION_NODES = 50_000;

export class CommandExplanationWorkLimitError extends Error {}

type SpanBase = {
  mapOffset?: (
    offset: number,
    edge: "start" | "end",
  ) => { index: number; position: SourceSpan["startPosition"] };
  joined?: boolean;
};

const ROOT_SPAN_BASE: SpanBase = {};

function hasDirectChildType(node: TreeSitterNode, type: string): boolean {
  return node.children.some((child) => child.type === type);
}

function translateSpan(span: SourceSpan, base: SpanBase): SourceSpan {
  if (!base.mapOffset) {
    return span;
  }
  const start = base.mapOffset(span.startIndex, "start");
  const end = span.startIndex === span.endIndex ? start : base.mapOffset(span.endIndex, "end");
  return {
    startIndex: start.index,
    endIndex: end.index,
    startPosition: start.position,
    endPosition: end.position,
  };
}

function spanFromNode(node: SourceSpan, base: SpanBase = ROOT_SPAN_BASE): SourceSpan {
  const { startIndex, endIndex, startPosition, endPosition } = node;
  return translateSpan({ startIndex, endIndex, startPosition, endPosition }, base);
}

function advancePosition(
  position: SourceSpan["startPosition"],
  text: string,
): SourceSpan["startPosition"] {
  let row = position.row;
  let column = position.column;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[index + 1] === "\n") {
        index += 1;
      }
      row += 1;
      column = 0;
      continue;
    }
    column += 1;
  }
  return { row, column };
}

function decodedSourceOffsets(argument: CommandArgument) {
  const offsets: number[] = [];
  const fragmentEnds = new Map<number, number>();
  if (argument.nativeOffsets) {
    return { offsets: argument.nativeOffsets, fragmentEnds };
  }
  const parts = (argument.fragments ?? [argument.node]).flatMap((node) =>
    node.type === "concatenation" ? node.children : [node],
  );
  for (const part of parts) {
    const start = part.startIndex - argument.node.startIndex;
    const text = part.text;
    const relative: number[] = [];
    if (part.type === "raw_string") {
      for (let index = 1; index < text.length; index++) {
        relative.push(index);
      }
    } else {
      const quoting =
        part.type === "string" ? "double" : part.type === "ansi_c_string" ? "ansi-c" : "unquoted";
      decodeShellText(text, quoting, relative);
    }
    if (relative.length <= 1) {
      continue;
    }
    const previousEnd = offsets.pop();
    if (previousEnd !== undefined) {
      fragmentEnds.set(offsets.length, previousEnd);
    }
    for (const offset of relative) {
      offsets.push(start + offset);
    }
  }
  return { offsets, fragmentEnds };
}

const COMMAND_ARGUMENT_NODE_TYPES = new Set([
  "$",
  "==",
  "=~",
  "ansi_c_string",
  "arithmetic_expansion",
  "brace_expression",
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

function appendCommandArgument(
  node: ArgumentNode,
  parsed: CommandArgv,
  state: WalkState,
  adjacent?: CommandArgument,
): void {
  const value = "id" in node ? shellWordValue(node) : { kind: "literal", value: node.text };
  if (adjacent) {
    const span = spanFromNode(node, state.spanBase);
    const fragments = (adjacent.fragments ??= [adjacent.node]);
    const previous = fragments.at(-1);
    fragments.push(node);
    adjacent.span = { ...adjacent.span, endIndex: span.endIndex, endPosition: span.endPosition };
    adjacent.text += node.text;
    adjacent.value += value.value;
    parsed.argv[parsed.argv.length - 1] = adjacent.value;
    if (
      (value.kind === "dynamic" || previous?.text === "$" || previous?.text === "$$") &&
      parsed.dynamicArguments.at(-1) !== adjacent
    ) {
      parsed.dynamicArguments.push(adjacent);
    }
    return;
  }
  const argument: CommandArgument = {
    text: node.text,
    value: value.value,
    span: spanFromNode(node, state.spanBase),
    node,
  };
  parsed.arguments.push(argument);
  if (value.kind === "dynamic") {
    parsed.dynamicArguments.push(argument);
  }
  parsed.argv.push(value.value);
}

function isZeroDescriptor(word: ArgumentNode, source: string, redirected: boolean): boolean {
  if (word.type !== "number" || word.text !== "0") {
    return false;
  }
  const next = word.nextSibling;
  if (next ? next.type !== "herestring_redirect" : !redirected) {
    return false;
  }
  let offset = word.endIndex;
  while (source.startsWith("\\\n", offset)) {
    offset += 2;
  }
  return source[offset] === "<" || source[offset] === ">";
}

export function windowsShellInspectionSource(command: string): string {
  return trimShellBoundaryWhitespace(command.replaceAll("\r\n", "\n"));
}

export function windowsBashPatternOffset(source: string, direct: boolean): number | undefined {
  const start = direct ? 0 : /^bash(?:\.exe)?[ \t]+-c[ \t]+(?=')/iu.exec(source)?.[0].length;
  return start !== undefined && hasUnescapedDynamicPattern(source.slice(start), false)
    ? start
    : undefined;
}

function decodePowerShellBashLiteral(source: string, payload: CommandArgument, shell: string) {
  const owner = normalizeExecutableToken(shell);
  const { node, text } = payload;
  if (
    node.type !== "concatenation" ||
    node.endIndex !== source.length ||
    windowsBashPatternOffset(source, false) !== node.startIndex ||
    /[‘’‚‛]/u.test(text) ||
    node.children.some(
      (part) =>
        part.type !== "raw_string" ||
        (part.text.includes('"') && !isDirectShellPositionalCarrierCommand(part.text.slice(1, -1))),
    )
  ) {
    return undefined;
  }
  const offsets: number[] = [];
  let value = "";
  for (let index = 1; index < text.length - 1; index++) {
    const ch = text[index];
    if (owner !== "pwsh" && ch === '"') {
      continue;
    }
    offsets.push(index);
    value += ch;
    if (ch === "'") {
      index++;
    } else if (text.startsWith("\\\\", index)) {
      if (text[index - 1] !== "\n" || text[index + 2] !== "\n") {
        return undefined;
      }
      index++;
    }
  }
  offsets.push(text.length - 1);
  return { value, offsets };
}

function argvFromCommand(
  node: TreeSitterNode,
  source: string,
  nameNode: TreeSitterNode | null,
  state: WalkState,
  output: MutableExplanation,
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
  if (node.type === "command") {
    const children: ArgumentNode[] = node.childrenForFieldName("argument");
    const redirected = state.redirected?.command === node.id ? state.redirected : undefined;
    if (redirected) {
      children.push(...redirected.arguments);
    }
    let previous: ArgumentNode | null = nameNode;
    for (const child of children) {
      const gap = redirected && previous ? source.slice(previous.endIndex, child.startIndex) : "";
      const continued = gap.length > 0 && /^(?:\\\n)+$/u.test(gap);
      if (state.posixSource && !continued && isZeroDescriptor(child, source, Boolean(redirected))) {
        if (redirected || state.inspectRedirects) {
          continue;
        }
        output.unclaimedRedirect = true;
      }
      const touching =
        (continued || previous?.endIndex === child.startIndex) && !/^[ \t\r\n]/u.test(child.text);
      const adjacent = touching ? parsed.arguments.at(-1) : undefined;
      if (adjacent && continued) {
        adjacent.text += gap;
      }
      const simplePattern = child.type === "regex" && /^[\w.-]+$/u.test(child.text);
      if (
        (!COMMAND_ARGUMENT_NODE_TYPES.has(child.type) && !simplePattern) ||
        (touching && (!adjacent || child.type === "ansi_c_string"))
      ) {
        output.spanSeparatorDetected = true;
      }
      appendCommandArgument(child, parsed, state, adjacent);
      previous = child;
    }
    const [flag, payload] = parsed.arguments;
    if (
      !state.posixSource &&
      !state.wrapperPayloadDepth &&
      flag?.text === "-c" &&
      payload &&
      !node.hasError
    ) {
      const native = decodePowerShellBashLiteral(source, payload, state.shellArgv[0] ?? "");
      if (native) {
        parsed.argv[2] = native.value;
        payload.value = native.value;
        payload.nativeOffsets = native.offsets;
      }
    }
    return parsed;
  }
  for (const child of node.namedChildren) {
    if (node.type === "test_command") {
      appendTestCommandArguments(child, parsed, state);
    } else if (
      COMMAND_ARGUMENT_NODE_TYPES.has(child.type) ||
      (node.type === "declaration_command" &&
        (child.type === "variable_assignment" || child.type === "variable_name"))
    ) {
      appendCommandArgument(child, parsed, state);
    }
  }
  if (node.type === "test_command" && node.lastChild?.type === "]") {
    appendCommandArgument(node.lastChild, parsed, state);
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
    if (node.childCount === 0 || COMMAND_ARGUMENT_NODE_TYPES.has(node.type)) {
      appendCommandArgument(node, parsed, state);
      continue;
    }
    const children = node.children;
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (child) {
        pending.push(child);
      }
    }
  }
}

const COMMAND_TOKEN_SEPARATOR = /^(?:[ \t]|\\\r?\n)*$/;
const TOKEN_SEPARATOR = /^(?:[ \t\n]|\r\n|\\\r?\n)*$/;
const PARSER_OWNED_COMMAND_SPAN_NODE_TYPES = new Set([
  "command_substitution",
  "process_substitution",
  "test_command",
  "arithmetic_expansion",
  "expansion",
  "array",
  "subshell",
  "heredoc_body",
]);

function parserOwnedCommandSpanRanges(node: TreeSitterNode): CommandSpanSourceRange[] {
  if (node.type === "test_command" && node.text.startsWith("[[")) {
    return [{ startIndex: 0, endIndex: node.text.length }];
  }
  const base = node.startIndex;
  const ranges: CommandSpanSourceRange[] = [];
  const stack = node.namedChildren.toReversed();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (PARSER_OWNED_COMMAND_SPAN_NODE_TYPES.has(current.type)) {
      ranges.push({
        startIndex: current.startIndex - base,
        endIndex: current.endIndex - base,
      });
      continue;
    }
    for (let index = current.namedChildren.length - 1; index >= 0; index -= 1) {
      const child = current.namedChildren[index];
      if (child) {
        stack.push(child);
      }
    }
  }
  return ranges;
}

function restoreHeredocBoundary(
  source: string,
  start: TreeSitterNode,
  output: MutableExplanation,
): string {
  const newline = source.indexOf("\n", start.endIndex);
  if (newline < 0 || !source.startsWith("\\", newline + 1)) {
    return source;
  }
  let index = newline;
  while (source[index - 1] === "\\") {
    index--;
  }
  if ((newline - index) % 2 !== 0) {
    return source;
  }
  const word = start.parent?.descendantForIndex(newline);
  const end = start.parent?.lastNamedChild;
  const body = end?.previousNamedSibling;
  if (
    end?.type !== "heredoc_end" ||
    end.text.startsWith("\\") ||
    body?.type !== "heredoc_body" ||
    body.startIndex <= newline + 1
  ) {
    return source;
  }
  const escape = source.startsWith("\\\n", newline + 1)
    ? "\\"
    : word?.type === "word" && word.startIndex === newline
      ? /^\n(\\[^\n])/u.exec(word.text)?.[1]
      : undefined;
  if (!escape) {
    return source;
  }
  output.recoveredSyntax = true;
  const prefix = (end.text.startsWith("x") ? "o" : "x").repeat(escape.length);
  return source.slice(0, newline + 1) + prefix + source.slice(newline + 1 + escape.length);
}

function parseShellInput(
  source: string,
  state: WalkState,
  output: MutableExplanation,
  structure?: string,
) {
  const tree = state.parse(source, structure);
  const original = { tree, structure: structure ?? source };
  if (
    !state.posixSource ||
    structure !== undefined ||
    !source.includes("<<") ||
    tree.rootNode.descendantCount > MAX_COMMAND_EXPLANATION_NODES
  ) {
    return original;
  }
  const start = tree.rootNode.descendantsOfType("heredoc_start")[0];
  const opener = start?.previousSibling;
  if (
    !start ||
    !opener ||
    source.indexOf("<<") !== opener.startIndex + Number(opener.text.startsWith("-"))
  ) {
    return original;
  }
  const restored = start.parent?.hasError ? source : restoreHeredocBoundary(source, start, output);
  if (restored !== source) {
    tree.delete();
    return { tree: state.parse(source, restored), structure: restored };
  }
  if (
    source.indexOf("\n") !== start.endIndex ||
    !/[ \t]-[ \t]+<<[ \t]*$/u.test(source.slice(0, start.startIndex))
  ) {
    return original;
  }
  const quoted = /^(['"])([^'"\\\n]+)\1$/u.exec(start.text);
  const marker = quoted?.[2] ?? start.text;
  if (!quoted && !/^[\p{L}\p{N}_.-]+$/u.test(marker)) {
    return original;
  }
  const end = source.endsWith("\n") ? source.length - 1 : source.length;
  const close = end - marker.length;
  if (
    close <= start.endIndex ||
    source[close - 1] !== "\n" ||
    source.slice(close, end) !== marker
  ) {
    return original;
  }
  const body = source.slice(start.endIndex + 1, close);
  if (
    !tree.rootNode.hasError &&
    start.parent?.lastNamedChild?.startIndex === close &&
    !body.startsWith("\\")
  ) {
    return original;
  }
  if (body.split("\n").includes(marker) || (!quoted && /`|\$[({[]/u.test(body))) {
    return original;
  }
  const token = "H".repeat(marker.length);
  const adjusted =
    source.slice(0, start.startIndex) +
    (quoted ? `'${token}'` : token) +
    "\n" +
    body.replace(/[^\n]/g, "x") +
    token +
    source.slice(end);
  tree.delete();
  return { tree: state.parse(source, adjusted), structure: adjusted };
}

function redirectOperands(node: TreeSitterNode): TreeSitterNode[] {
  if (node.type === "heredoc_redirect") {
    return node.childrenForFieldName("argument");
  }
  const close = node.children.some((part) => part.type === "<&-" || part.type === ">&-");
  return node.childrenForFieldName("destination").slice(close ? 0 : 1);
}

function ambiguousHeredocContinuation(body: string, marker: string, plain: boolean): boolean {
  if (!hasEscapedLineContinuation(body)) {
    return false;
  }
  const joined = body.replace(/\\(?:\\|\n)/gu, (pair) => (pair === "\\\n" ? "" : pair));
  if (joined === body) {
    return false;
  }
  if (
    body.endsWith("\\\n") ||
    joined
      .split("\n")
      .some((line) => line === marker || (!plain && line.replaceAll("\t", "") === marker))
  ) {
    return true;
  }
  const expansion = body.search(/[$`]/u);
  return (
    expansion >= 0 &&
    joined !== body.replace(/^(?:\\\n)+/u, "") &&
    (!body.startsWith("$(", expansion) || !joined.endsWith(body.slice(expansion)))
  );
}

function heredocBody(redirect: TreeSitterNode, source: string) {
  const start = redirect.firstNamedChild;
  const end = redirect.lastNamedChild;
  const body = end?.previousNamedSibling;
  if (
    start?.type !== "heredoc_start" ||
    end?.type !== "heredoc_end" ||
    !end.text ||
    body?.type !== "heredoc_body"
  ) {
    return undefined;
  }
  const lineStart = source.lastIndexOf("\n", end.startIndex - 1) + 1;
  const indent = source.slice(lineStart, end.startIndex);
  const expanding = start.text === end.text;
  if (
    (!expanding && ![`'${end.text}'`, `"${end.text}"`, `\\${end.text}`].includes(start.text)) ||
    (indent && (redirect.firstChild?.type !== "<<-" || /[^\t]/u.test(indent))) ||
    (end.endIndex !== source.length && source[end.endIndex] !== "\n") ||
    (expanding &&
      ambiguousHeredocContinuation(body.text, end.text, redirect.firstChild?.type === "<<"))
  ) {
    return undefined;
  }
  return { expandingBody: expanding ? body.id : undefined };
}

function recoverRedirectArguments(
  statement: TreeSitterNode,
  source: string,
  output: MutableExplanation,
  state: WalkState,
): WalkState["redirected"] {
  const redirects = statement.childrenForFieldName("redirect");
  const last = redirects.at(-1);
  const heredoc = last?.type === "heredoc_redirect" ? last : undefined;
  if (statement.hasError) {
    return undefined;
  }
  let command = statement.childForFieldName("body");
  while (
    command?.type === "list" ||
    command?.type === "pipeline" ||
    command?.type === "negated_command"
  ) {
    command = command.lastChild;
  }
  if (command?.type !== "command") {
    return undefined;
  }
  if (!heredoc && !state.inspectRedirects) {
    output.unclaimedRedirect ||= last?.type === "file_redirect";
    return undefined;
  }
  const args: ArgumentNode[] = [];
  const owners = new Set<number>();
  let gapBefore: number | undefined;
  let previous = command;
  for (const part of redirects) {
    const attached = part.id === heredoc?.id && part.firstChild?.text.startsWith("-<<");
    const gap = source.slice(previous.endIndex, part.startIndex + (attached ? 1 : 0));
    if (heredoc && (attached ? /^[ \t]+-$/u : /^[ \t]+-[ \t]+$/u).test(gap)) {
      gapBefore = part.id;
      const offset = gap.indexOf("-");
      const startIndex = previous.endIndex + offset;
      const startPosition = advancePosition(previous.endPosition, gap.slice(0, offset));
      args.push({
        type: "word",
        text: "-",
        startIndex,
        endIndex: startIndex + 1,
        startPosition,
        endPosition: advancePosition(startPosition, "-"),
      });
    }
    previous = part;
  }
  if (
    gapBefore === undefined &&
    !state.inspectRedirects &&
    !command.childrenForFieldName("argument").some((arg) => arg.text === "-")
  ) {
    return undefined;
  }
  const body = heredoc && heredocBody(heredoc, source);
  if (heredoc && !body) {
    return undefined;
  }
  const files = heredoc ? [...redirects, ...heredoc.childrenForFieldName("redirect")] : redirects;
  let headerEnd = heredoc?.firstNamedChild ?? command;
  for (const file of files) {
    if (file.id !== heredoc?.id && file.type !== "file_redirect") {
      return undefined;
    }
    const operands = redirectOperands(file);
    if (
      operands.some(
        (word) => !/[ \t]/u.test(source.charAt(word.startIndex - 1)) || word.text.startsWith("\n"),
      )
    ) {
      return undefined;
    }
    if (file.type === "file_redirect" && file.endIndex > headerEnd.endIndex) {
      headerEnd = file;
    }
    owners.add(file.id);
    args.push(...operands);
  }
  args.sort((a, b) => a.startIndex - b.startIndex);
  return { command: command.id, gapBefore, owners, headerEnd, arguments: args, ...body };
}

function hasAmbiguousTokenSeparator(
  node: TreeSitterNode,
  source: string,
  redirected?: WalkState["redirected"],
): boolean {
  // Gaps inside double quotes are argument data. Nested substitutions are visited separately.
  if (node.type === "string") {
    return false;
  }
  if (node.childCount === 0 || node.type === "heredoc_body") {
    return false;
  }
  const separator = node.type === "command" ? COMMAND_TOKEN_SEPARATOR : TOKEN_SEPARATOR;
  let gapStart = node.type === "program" ? 0 : node.startIndex;
  for (const child of node.children) {
    if (node.type === "concatenation" && child.startIndex !== gapStart) {
      return true;
    }
    if (
      !(node.type === "redirected_statement" && child.id === redirected?.gapBefore) &&
      !separator.test(source.slice(gapStart, child.startIndex))
    ) {
      return true;
    }
    gapStart = child.endIndex;
  }
  return !separator.test(
    source.slice(gapStart, node.type === "program" ? source.length : node.endIndex),
  );
}

function isCommandLikeNode(node: TreeSitterNode): boolean {
  return (
    node.type === "command" || node.type === "declaration_command" || node.type === "test_command"
  );
}

const BASH_READONLY_TARGETS = new Set([
  "BASHOPTS",
  "BASH_VERSINFO",
  "EUID",
  "PPID",
  "SHELLOPTS",
  "UID",
]);
const BASH_INTEGER_TARGETS = new Set([
  "BASHPID",
  "HISTCMD",
  "LINENO",
  "OPTIND",
  "RANDOM",
  "SECONDS",
  "SRANDOM",
]);
const ZSH_SPECIAL_TARGETS = new Set([
  "COLUMNS",
  "EGID",
  "EUID",
  "FUNCNEST",
  "GID",
  "HISTSIZE",
  "KEYTIMEOUT",
  "LINES",
  "LISTMAX",
  "MAILCHECK",
  "OPTIND",
  "RANDOM",
  "SAVEHIST",
  "SECONDS",
  "SHLVL",
  "TRY_BLOCK_ERROR",
  "TRY_BLOCK_INTERRUPT",
  "UID",
]);

function inheritedExport(name: string, state: WalkState) {
  return (
    state.env?.[name] !== undefined ||
    (state.unknownInheritedEnv === true &&
      (!state.env || !isDangerousHostInheritedEnvVarName(name)))
  );
}

function possibleOptions(active: ShellOptions, saved?: ShellOptions): ShellOptions {
  return {
    autoExport: active.autoExport || Boolean(saved?.autoExport),
    errexit: active.errexit || Boolean(saved?.errexit),
    nounset: active.nounset || Boolean(saved?.nounset),
  };
}

function possibleVariable(
  current?: VariableAttribute,
  outer?: VariableAttribute,
): VariableAttribute | undefined {
  if (!current || !outer) {
    return current ?? outer;
  }
  return {
    array: current.array || outer.array,
    exported: current.exported || outer.exported,
    written: current.written || outer.written,
    readOnly: current.readOnly || outer.readOnly,
    type: outer.type === "reference" ? outer.type : (current.type ?? outer.type),
  };
}

function isReadOnlyTarget(shell: string, name: string, variable: VariableAttribute | undefined) {
  return (
    variable?.readOnly ||
    ((!shell || shell === "bash" || shell === "sh") && BASH_READONLY_TARGETS.has(name))
  );
}

function variableState(shell: ShellAttributes, name: string, global = false) {
  const local = shell.variables.get(name);
  const owner = shell.shadowed.get(name);
  if (!owner) {
    return local;
  }
  const outer = owner.variables.get(name);
  return owner.conditional?.has(name) ? possibleVariable(local, outer) : global ? outer : local;
}

function recordDeclaration(
  argv: string[],
  index: number,
  { expanded, unknown, dynamicOption }: ReturnType<typeof declarationRisks>,
  shell: ShellAttributes,
  conditional: boolean,
  locals: FunctionLocals | undefined,
  state: WalkState,
  output: MutableExplanation,
) {
  const wrapper = state.outerWrapper;
  if (wrapper && unknown) {
    wrapper.assignment = "opaque";
  }
  const owner = normalizeExecutableToken(state.shellArgv[0] ?? "");
  const declaration = argv[index] !== "export";
  let functions = false;
  let global = false;
  let array = false;
  let readOnly = argv[index] === "readonly";
  let attribute: "integer" | "reference" | undefined;
  let enabled: boolean | undefined = declaration ? undefined : true;
  let start = index + 1;
  for (; start < argv.length; start++) {
    const option = argv[start] ?? "";
    if (!/^[+-][a-zA-Z]+$/u.test(option)) {
      break;
    }
    functions ||= option.includes("f") || option.includes("F");
    if (declaration) {
      if (option.startsWith("-")) {
        global ||= option.includes("g");
        array ||= option.includes("a") || option.includes("A");
        readOnly ||= option.includes("r");
        if (option.includes("n")) {
          attribute = "reference";
        } else if (option.includes("i")) {
          attribute = "integer";
        }
      }
      if (option.includes("x")) {
        enabled = option.startsWith("-");
      }
    } else if (option.includes("n")) {
      enabled = false;
    }
  }
  if (functions || dynamicOption) {
    const exported = dynamicOption || enabled;
    if (exported === undefined || (!exported && (conditional || unknown))) {
      return;
    }
    if (unknown) {
      output.remainingNodes -= shell.definitions.size;
    }
    for (const name of unknown ? shell.definitions.keys() : argv.slice(start)) {
      const definition = shell.definitions.get(name);
      if (definition) {
        shell.definitions.set(name, { ...definition, exported });
      }
    }
    if (functions) {
      return;
    }
  }
  for (const token of argv.slice(start)) {
    if (token === "-" && argv[index] === "local" && locals) {
      locals.options = possibleOptions(shell, locals.options);
      continue;
    }
    const name = token.split(/\+?=/u, 1)[0];
    if (!name) {
      continue;
    }
    if (wrapper && name.includes("[")) {
      wrapper.assignment = "opaque";
      continue;
    }
    const variables = (global && shell.shadowed.get(name)?.variables) || shell.variables;
    const previous = variableState(shell, name, global);
    const isArray = array || previous?.array || /^\w+\+?=\(/u.test(token);
    if (wrapper && isArray && expanded.has(token)) {
      wrapper.assignment = "opaque";
    }
    const effect = assignmentEffect(name, owner);
    const type = previous?.type === "reference" ? previous.type : (attribute ?? previous?.type);
    if (!effect && !type && !isArray && !readOnly) {
      continue;
    }
    const wasExported = previous?.exported ?? inheritedExport(name, state);
    if (
      declaration &&
      argv[index] !== "readonly" &&
      !global &&
      locals &&
      !locals.variables.has(name)
    ) {
      locals.variables.set(name, conditional && !previous ? { exported: wasExported } : previous);
      if (conditional) {
        (locals.conditional ??= new Set()).add(name);
      }
      if (!shell.shadowed.has(name)) {
        shell.shadowed.set(name, locals);
      }
    }
    const written = token.includes("=");
    const immutable = readOnly || previous?.readOnly;
    if (type) {
      const evaluates =
        type === "integer"
          ? !/^[+-]?[0-9]+$/u.test(token.slice(token.indexOf("=") + 1))
          : previous?.type === "reference";
      if (wrapper && (effect || (written && evaluates) || (type === "reference" && enabled))) {
        wrapper.assignment = "opaque";
      }
      variables.set(name, { ...previous, type, array: isArray, readOnly: immutable });
      continue;
    }
    if (!effect) {
      variables.set(name, { array: isArray, readOnly: immutable });
      continue;
    }
    const exported = enabled ?? (wasExported || (written && shell.autoExport));
    const special = effect !== "external" && effect !== "search" && name !== "ZDOTDIR";
    if (wrapper && ((written && (special || exported)) || (enabled && previous?.written))) {
      wrapper.assignment = "opaque";
    }
    variables.set(name, {
      array: isArray,
      exported: exported || (conditional && wasExported),
      written: written || previous?.written,
      readOnly: immutable,
    });
  }
}

function assignmentEffect(name: string, shell: string) {
  if (
    name === "PATH" ||
    ((name === "BASH_CMDS" || name === "BASH_ALIASES") && shell !== "dash" && shell !== "zsh") ||
    ((name === "path" || name === "functions") && shell !== "bash" && shell !== "dash")
  ) {
    return "path";
  }
  if (name === "AWKPATH") {
    return "search";
  }
  if (name === "HOME") {
    return "home";
  }
  if (name === "PS4" || (name === "PROMPT4" && shell !== "bash" && shell !== "dash")) {
    return "trace";
  }
  if (
    shell !== "dash" &&
    ((shell !== "zsh" && BASH_INTEGER_TARGETS.has(name)) ||
      (shell !== "bash" && ZSH_SPECIAL_TARGETS.has(name)))
  ) {
    return "integer";
  }
  if (isHostExecutionEnvVarName(name)) {
    return name === "ZDOTDIR" ? "home" : "external";
  }
  return undefined;
}

function hasArrayKey(value: TreeSitterNode | null) {
  return (
    value?.type === "array" &&
    value.namedChildren.some((entry) => /^\s*\[[\s\S]*\]\+?=/u.test(entry.text))
  );
}

function shoptSetArguments(args: string[]) {
  let index = 0;
  let flags = "";
  while (/^-[opqsu]+$/u.test(args[index] ?? "")) {
    flags += args[index++];
  }
  if (!flags.includes("o") || flags.includes("s") === flags.includes("u")) {
    return [];
  }
  const mode = flags.includes("s") ? "-o" : "+o";
  return args
    .slice(index)
    .flatMap((name) =>
      name === "errexit" || name === "allexport" || name === "nounset" ? [mode, name] : [],
    );
}

function zshSetArguments(args: string[], set: boolean) {
  const patterns = args.some((arg) => /^[+-][^-]*m/u.test(arg));
  return args.flatMap((arg) => {
    if (/^[+-]/u.test(arg)) {
      return arg === "--" || arg === "-o"
        ? []
        : [(arg.startsWith("-") === set ? "-" : "+") + arg.slice(1)];
    }
    const option = arg.replaceAll("_", "").toLowerCase();
    if (patterns) {
      if (!/^[a-z]*\*?$/u.test(option)) {
        return ["-aeu"];
      }
      return ["allexport", "errexit", "unset"]
        .filter((name) =>
          option.endsWith("*") ? name.startsWith(option.slice(0, -1)) : name === option,
        )
        .map((name) => (set !== (name === "unset") ? "-" : "+") + name[0]);
    }
    if (option === "unset") {
      return [set ? "+o" : "-o", "nounset"];
    }
    const negative = option.startsWith("no") && option !== "nounset";
    return [set !== negative ? "-o" : "+o", negative ? option.slice(2) : option];
  });
}

function hasDynamicOption(parsed: CommandArgv, index: number, shell?: string) {
  const first = parsed.dynamicArguments[0];
  if (!first || first.node.type === "variable_assignment") {
    return false;
  }
  const dynamic = parsed.arguments.indexOf(first);
  const builtin = parsed.argv[index];
  if (builtin === "shopt" || builtin === "setopt" || builtin === "unsetopt") {
    return dynamic >= index;
  }
  for (let i = index; i < dynamic;) {
    const option = parsed.arguments[i]?.value ?? "";
    if (option === "--" || !/^[+-]/u.test(option)) {
      return false;
    }
    i += shell !== undefined ? advancePosixInlineOptionScan(option, shell) : 1;
  }
  return dynamic >= index;
}

function declarationRisks(parsed: CommandArgv, index: number) {
  let unknown = parsed.dynamicArguments.some((arg) => arg.node.type !== "variable_assignment");
  const expanded = new Set<string>();
  for (const { node, value } of parsed.arguments) {
    const initializer =
      node.type === "variable_assignment" ? node.childForFieldName("value") : null;
    if (initializer?.type === "array") {
      unknown ||= hasArrayKey(initializer);
      continue;
    }
    const word = initializer && shellWordValue(initializer);
    const text = word?.value ?? value.replace(/^\w+\+?=/u, "");
    const compound = text.startsWith("(");
    unknown ||= compound && /[(\s]\[/u.test(text) && /\]\+?=/u.test(text);
    if (word?.kind === "dynamic" || (compound && /[$<>]\(|\$\{|\$\[|`/u.test(text))) {
      expanded.add(value);
    }
  }
  return { unknown, expanded, dynamicOption: hasDynamicOption(parsed, index) };
}

function recordExpansionFailure(node: TreeSitterNode, calls: FunctionAction[]) {
  if (!node.text.includes("$")) {
    return;
  }
  let readsParameter = false;
  for (const part of node.descendantsOfType([
    "simple_expansion",
    "expansion",
    "arithmetic_expansion",
  ])) {
    if (part.type === "arithmetic_expansion") {
      if (/^\$\(\(\s*(?:0|[1-9]\d*)(?:\s*[-+*]\s*(?:0|[1-9]\d*))*\s*\)\)$/u.test(part.text)) {
        continue;
      }
      calls.push({ expansionFailure: "required" });
      return;
    }
    const operator = part.childForFieldName("operator")?.text;
    if (operator === ":?" || operator === "?") {
      calls.push({ expansionFailure: "required" });
      return;
    }
    readsParameter ||= !operator || !/^:?[+-]$/u.test(operator);
  }
  if (readsParameter) {
    calls.push({ expansionFailure: "nounset" });
  }
}

function recordStandaloneAssignment(
  node: TreeSitterNode,
  state: WalkState,
  span: SourceSpan,
  output: MutableExplanation,
  calls: FunctionAction[],
  conditional: boolean,
): void {
  const parentType = node.parent?.type;
  const wrapper = state.outerWrapper;
  if (parentType === "command" || parentType === "declaration_command") {
    if (parentType === "command" && wrapper) {
      calls.push({
        conditional,
        update() {
          if (state.assignmentContext || output.assignmentScopes.has(state.parentCommandId)) {
            wrapper.assignment = "opaque";
          }
        },
      });
    }
    return;
  }
  const loop = node.type === "for_statement";
  const name = node.childForFieldName(loop ? "variable" : "name");
  const value = loop ? null : node.childForFieldName("value");
  const expansions = ["arithmetic_expansion", "expansion"];
  if (state.outerWrapper) {
    expansions.push("command_substitution", "process_substitution");
  }
  const dynamic =
    name?.type !== "variable_name" ||
    hasArrayKey(value) ||
    (!loop && node.descendantsOfType(expansions).length > 0);
  const target = name?.type === "subscript" ? name.firstNamedChild?.text : name?.text;
  if (!loop || dynamic) {
    output.risks.push({ kind: "dynamic-assignment", span });
  }
  const shell = normalizeExecutableToken(state.shellArgv[0] ?? "");
  const effect = target && assignmentEffect(target, shell);
  if (!target) {
    state.assignmentContext ??= { kind: "inert" };
    return;
  }
  const word = value && shellWordValue(value);
  const direct = !dynamic && node.text.startsWith(target + "=");
  const literal = direct && word?.kind === "literal";
  const selfRead =
    direct &&
    (target === "HOME" || target === "PATH") &&
    state.env?.[target] &&
    (value?.text === "$" + target || value?.text === '"$' + target + '"');
  const label = literal && effect === "trace" && /^[A-Za-z0-9_ .:-]*$/u.test(word.value);
  const numeric = literal && shell === "bash" && /^[+-]?[0-9]+$/u.test(word.value);
  const inert =
    selfRead ||
    (numeric && effect === "integer") ||
    ((shell === "bash" || shell === "dash") && label) ||
    (direct && (!value || literal) && isNoPagerOverride(target, word?.value ?? ""));
  const bindable =
    literal &&
    parentType === "program" &&
    state.wrapperPayloadDepth <= 1 &&
    node.parent?.namedChildCount === 2 &&
    node.nextNamedSibling?.type === "command" &&
    (effect === "path" ||
      effect === "home" ||
      label ||
      (effect === "integer" && /^[0-9]+(?:[+*/%-][0-9]+)*$/u.test(word.value)));
  const prior = state.assignmentContext;
  const context: NonNullable<WalkState["assignmentContext"]> = { kind: "inert" };
  state.assignmentContext = context;
  const array = value?.type === "array";
  for (const input of loop ? node.childrenForFieldName("value") : [node]) {
    recordExpansionFailure(input, calls);
  }
  calls.push({
    conditional,
    update(attributes) {
      if (prior) {
        Object.assign(context, prior);
      }
      const previous = variableState(attributes, target);
      if (isReadOnlyTarget(shell, target, previous)) {
        return true;
      }
      if (array && !previous?.array) {
        attributes.variables.set(target, { ...previous, array: true });
      }
      const type = previous?.type;
      if (!effect && type !== "reference" && (type !== "integer" || numeric)) {
        return false;
      }
      const exported =
        attributes.autoExport || (previous?.exported ?? inheritedExport(target, state));
      if (
        target === "PATH" ||
        effect === "external" ||
        effect === "search" ||
        target === "ZDOTDIR"
      ) {
        attributes.variables.set(target, {
          ...previous,
          array: array || previous?.array,
          exported,
          written: true,
        });
        if (effect !== "path" && (!exported || effect === "search")) {
          return false;
        }
      }
      if (!wrapper) {
        output.shapes.add("top-level-special-assignment");
      }
      if (!inert) {
        context.kind = bindable ? "effect" : "opaque";
        context.path ||= effect === "path";
        context.home ||= effect === "home" && (!state.env || exported);
      }
      if (wrapper) {
        if (!wrapper.assignment || wrapper.assignment === "inert" || context.kind === "opaque") {
          wrapper.assignment = context.kind;
        }
      } else if (loop && context.kind === "opaque" && !dynamic) {
        output.risks.push({ kind: "dynamic-assignment", span });
      }
      return false;
    },
  });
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
  ["c_style_for_statement", "for"],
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

function payloadBaseFromArgument(
  argument: CommandArgument,
  payload: string,
  parent: SpanBase,
): SpanBase | null {
  const payloadOffset = argument.value.indexOf(payload);
  if (payloadOffset < 0) {
    return null;
  }
  const { offsets, fragmentEnds } = decodedSourceOffsets(argument);
  const rawPayloadOffset = offsets[payloadOffset];
  if (rawPayloadOffset === undefined) {
    return null;
  }
  return {
    joined: parent.joined || Boolean(argument.fragments),
    mapOffset(offset, edge) {
      const index = payloadOffset + offset;
      const fragmentEnd = edge === "end" ? fragmentEnds.get(index) : undefined;
      const mappedRawOffset = fragmentEnd ?? offsets[index] ?? rawPayloadOffset + offset;
      if (parent.mapOffset) {
        return parent.mapOffset(argument.node.startIndex + mappedRawOffset, edge);
      }
      return {
        index: argument.span.startIndex + mappedRawOffset,
        position: advancePosition(
          argument.span.startPosition,
          argument.text.slice(0, mappedRawOffset),
        ),
      };
    },
  };
}

type WrapperPayload = {
  command: string;
  shellArgv: readonly string[];
  spanBase: SpanBase;
  clearsEnvironment?: boolean;
};

function recordCommandRisks(
  parsed: CommandArgv,
  target: number,
  step: RecordedCommandStep,
  output: MutableExplanation,
  parent: SpanBase,
): WrapperPayload | null {
  const { span } = step;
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

  const invocation = target ? argv.slice(target) : argv;
  const exec = invocation[0] === "exec" ? resolveOptionCarrier(invocation) : null;
  const current = exec?.argv ?? invocation;
  let transportArgv = resolveShellWrapperTransportArgv(current);
  if (!transportArgv) {
    for (const { wrapper, command } of inspectDispatchChain(current)) {
      if (command && (wrapper === "flock" || wrapper === "time")) {
        transportArgv = resolveShellWrapperTransportArgv(command);
        if (transportArgv) {
          break;
        }
      }
    }
  }
  const shellWrapperPayload = transportArgv && extractShellWrapperInlineCommand(transportArgv);
  let wrapperPayload: WrapperPayload | null = null;
  if (transportArgv && shellWrapperPayload) {
    const shellExecutable = transportArgv[0] ?? executable;
    const commandFlag = shellCommandFlag(transportArgv, 1) ?? shellCommandFlag(argv, 1);
    const { valueTokenIndex } = resolveInlineCommandMatch(
      transportArgv,
      POSIX_INLINE_COMMAND_FLAGS,
      { allowCombinedC: true },
    );
    const payloadArgument =
      valueTokenIndex === null
        ? parsed.arguments.find((argument) => argument.value === shellWrapperPayload)
        : parsed.arguments[argv.length - transportArgv.length + valueTokenIndex - 1];
    if (payloadArgument && dynamicArguments.includes(payloadArgument)) {
      if (
        payloadArgument.fragments ||
        (payloadArgument.node.type === "concatenation" && /\$[$"]/u.test(payloadArgument.text))
      ) {
        output.spanSeparatorDetected = true;
      }
      step.dynamicShellPayload = true;
    } else if (
      payloadArgument &&
      canParseShellWrapperPayload(transportArgv, commandFlag?.flag ?? null)
    ) {
      const spanBase = payloadBaseFromArgument(payloadArgument, shellWrapperPayload, parent);
      if (spanBase) {
        wrapperPayload = {
          command: shellWrapperPayload,
          shellArgv: transportArgv,
          clearsEnvironment: exec?.clearsEnvironment,
          spanBase,
        };
      }
    }
    if (isShellWrapperExecutable(executable)) {
      output.risks.push({
        kind: "shell-wrapper",
        executable: shellExecutable,
        flag: commandFlag?.flag ?? "-c",
        payload: shellWrapperPayload,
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
  const carrierShellWrapper = !transportArgv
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
  source: string,
  node: TreeSitterNode,
  output: MutableExplanation,
  context: CommandContext,
  state: WalkState,
  conditional: boolean,
  calls: FunctionAction[],
): CommandContext {
  recordShape(node, output);

  const span = spanFromNode(node, state.spanBase);
  let childContext = context;
  if (node.type === "program" && hasEscapedLineContinuation(source)) {
    output.risks.push({ kind: "line-continuation", span });
  } else if (node.type === "word" && /(?:\r\n|[\r\n])\\/.test(node.text)) {
    output.risks.push({ kind: "line-continuation", span });
  }
  if (
    hasAmbiguousTokenSeparator(node, state.redirected?.separatorSource ?? source, state.redirected)
  ) {
    output.risks.push({ kind: "ambiguous-token-separator", span });
  }

  if (
    state.posixSource &&
    !state.redirected?.owners.has(node.id) &&
    (node.type === "heredoc_redirect" ||
      (node.type === "file_redirect" && redirectOperands(node).length))
  ) {
    output.unclaimedRedirect = true;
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
    if (node.id === state.redirected?.gapBefore && node.firstChild?.text.startsWith("-<<")) {
      const start = translateSpan(
        {
          ...spanFromNode(node),
          startIndex: node.startIndex + 1,
          startPosition: advancePosition(node.startPosition, "-"),
        },
        state.spanBase,
      );
      span.startIndex = start.startIndex;
      span.startPosition = start.startPosition;
    }
    output.risks.push({ kind: "heredoc", span });
  } else if (node.type === "herestring_redirect") {
    output.risks.push({ kind: "here-string", span });
  } else if (node.type === "file_redirect") {
    output.risks.push({ kind: "redirect", span });
  } else if (node.type === "ERROR") {
    output.risks.push({ kind: "syntax-error", span });
  } else if (node.type === "variable_assignment" || node.type === "for_statement") {
    recordStandaloneAssignment(node, state, span, output, calls, conditional);
  } else if (
    node.type === "unset_command" &&
    node.firstChild?.text === "unset" &&
    node.namedChildren.every((child) => child.type === "variable_name" || child.text === "-v")
  ) {
    const owner = normalizeExecutableToken(state.shellArgv[0] ?? "");
    for (const child of node.namedChildren) {
      if (child.type === "variable_name") {
        const name = child.text;
        calls.push({
          conditional,
          builtin: "unset",
          update(shell, uncertain) {
            if (isReadOnlyTarget(owner, name, variableState(shell, name))) {
              return true;
            }
            if (!uncertain && isHostExecutionEnvVarName(name)) {
              shell.variables.set(name, { exported: false });
            }
            return false;
          },
        });
      }
    }
  }

  if (isCommandLikeNode(node)) {
    const nameNode = node.type === "command" ? node.childForFieldName("name") : null;
    const parsed = argvFromCommand(node, source, nameNode, state, output);
    const redirected = state.redirected?.command === node.id ? state.redirected : undefined;
    const header = redirected?.headerEnd;
    const last =
      header?.type === "file_redirect" && header.parent?.type === "redirected_statement"
        ? header
        : redirected?.arguments.at(-1);
    const endIndex = last?.endIndex ?? node.endIndex;
    if (last) {
      const end = spanFromNode(last, state.spanBase);
      span.endIndex = end.endIndex;
      span.endPosition = end.endPosition;
    }
    if (
      (!parsed && last) ||
      (state.spanBase.joined && (!parsed || parsed.dynamicArguments.length))
    ) {
      output.spanSeparatorDetected = true;
    }
    if (node.type === "command" && nameNode && !parsed) {
      const handler = state.handlerOwner;
      const outer = state.outerWrapper;
      if (handler || outer) {
        calls.push({
          conditional,
          update() {
            if (handler) {
              handler.unresolvedHandler = true;
            }
            if (outer) {
              outer.dynamicShellPayload = true;
            }
          },
        });
      }
      calls.push({ step: null, conditional: true });
      output.risks.push({
        kind: "dynamic-executable",
        span: spanFromNode(nameNode, state.spanBase),
      });
    } else if (parsed) {
      const commandId = `command-${output.commands.length}`;
      const executableNode =
        node.type === "test_command" && node.firstChild?.type === "[" ? node.firstChild : nameNode;
      const step: RecordedCommandStep = {
        id: commandId,
        context,
        executable: parsed.argv[0] ?? "",
        argv: parsed.argv,
        text: source.slice(node.startIndex, endIndex),
        span,
        executableSpan: executableNode
          ? spanFromNode(executableNode, state.spanBase)
          : (parsed.arguments[0]?.span ?? span),
      };
      if (node.parent?.type === "pipeline" && node.previousNamedSibling) {
        step.pipeInput = true;
      }
      if (nameNode) {
        step.argvSource = [nameNode.text, ...parsed.arguments.map((argument) => argument.text)];
        step.argvSpans = [
          step.executableSpan,
          ...parsed.arguments.map((argument) => argument.span),
        ];
      }
      if (state.assignmentContext) {
        step.assignmentContext = state.assignmentContext;
      }
      if (/[=#^]/u.test(step.text)) {
        step.zshEquals =
          !state.shellArgv[0] || normalizeExecutableToken(state.shellArgv[0]) === "zsh";
      }
      if (state.parentCommandId) {
        step.parentCommandId = state.parentCommandId;
      }
      if (step.executable) {
        recordExpansionFailure(node, calls);
        let index = 0;
        while (step.argv[index] === "command" || step.argv[index] === "builtin") {
          const next = resolveCommandBuiltinTargetIndex(step.argv, index);
          if (next === null) {
            break;
          }
          index = next;
        }
        const builtin = step.argv[index];
        if (
          state.handlerOwner &&
          hasDynamicOption(parsed, index) &&
          isInterpreterLikeAllowlistPattern(builtin)
        ) {
          step.unresolvedHandler = true;
        }
        const shellName = normalizeExecutableToken(state.shellArgv[0] ?? "");
        const declaration =
          builtin === "export" ||
          builtin === "declare" ||
          builtin === "typeset" ||
          builtin === "local" ||
          builtin === "readonly";
        if (declaration) {
          const risks = declarationRisks(parsed, index);
          calls.push({
            conditional,
            builtin: step.executable,
            update(shell, uncertain, locals) {
              recordDeclaration(step.argv, index, risks, shell, uncertain, locals, state, output);
            },
          });
        } else if (
          builtin === "set" ||
          builtin === "shopt" ||
          (shellName === "zsh" && (builtin === "setopt" || builtin === "unsetopt"))
        ) {
          const dynamicOption = hasDynamicOption(parsed, index, shellName);
          const args = step.argv.slice(index + 1);
          const options = [
            state.shellArgv[0] ?? "",
            ...(builtin === "set"
              ? args
              : builtin === "shopt"
                ? shoptSetArguments(args)
                : zshSetArguments(args, builtin === "setopt")),
          ];
          calls.push({
            conditional,
            builtin: step.executable,
            update(shell, uncertain) {
              const next = dynamicOption
                ? { autoExport: true, errexit: true, nounset: true }
                : resolvePosixShellOptions(options, shell);
              Object.assign(shell, uncertain ? possibleOptions(next, shell) : next);
            },
          });
        }
        const returns =
          builtin === "return" ||
          (index > 0 && parsed.dynamicArguments.some((arg) => arg === parsed.arguments[index - 1]));
        let wrapperPayload = recordCommandRisks(parsed, index, step, output, state.spanBase);
        const outer = state.outerWrapper;
        if (builtin === "eval") {
          calls.push({ step: null, conditional: true });
        }
        if (outer && (step.dynamicShellPayload || parsed.dynamicArguments.length)) {
          calls.push({
            conditional,
            update() {
              outer.dynamicShellPayload = true;
            },
          });
        }
        let trapBody: FunctionAction[] | undefined;
        if (builtin === "trap" && step.argv.length > index + 2) {
          const first = index + (step.argv[index + 1] === "--" ? 2 : 1);
          const argument = parsed.arguments[first - 1];
          const handler = step.argv[first];
          if (
            argument &&
            handler &&
            handler !== "-" &&
            !/^[a-zA-Z_][a-zA-Z_0-9]*$/u.test(handler)
          ) {
            const spanBase = payloadBaseFromArgument(argument, handler, state.spanBase);
            if (spanBase) {
              wrapperPayload = { command: handler, shellArgv: state.shellArgv, spanBase };
              trapBody = [];
            }
          }
          calls.push({
            step,
            conditional,
            returns,
            handler,
            trapBody,
            traps: step.argv.slice(first + 1),
          });
        } else {
          calls.push({ step, conditional, declaration, returns, exits: builtin === "exit" });
        }
        if (state.inFunction) {
          step.functionInvoked = false;
        }
        if (
          (context === "top-level" ||
            context === "wrapper-payload" ||
            node.type === "test_command") &&
          commandSpanHasSeparator(
            node.text,
            parserOwnedCommandSpanRanges(node),
            node.type === "test_command",
          )
        ) {
          output.spanSeparatorDetected = true;
        }
        output.commands.push({
          step,
          source,
          startIndex: node.startIndex,
          endIndex: Math.max(header?.endIndex ?? 0, endIndex),
        });
        if (wrapperPayload && state.wrapperPayloadDepth >= MAX_WRAPPER_PAYLOAD_DEPTH) {
          throw new CommandExplanationWorkLimitError(
            "Shell wrapper nesting exceeds the command explanation work limit",
          );
        }
        if (wrapperPayload) {
          const actions: FunctionAction[] = trapBody ?? [];
          if (!trapBody) {
            const child = normalizeExecutableToken(wrapperPayload.shellArgv[0] ?? "");
            calls.push({
              body: actions,
              options: {
                ...resolvePosixShellOptions(wrapperPayload.shellArgv),
                importsFunctions:
                  !wrapperPayload.clearsEnvironment && (child === "bash" || child === "sh"),
              },
            });
          }
          const gitBash = Boolean(parsed.arguments[1]?.nativeOffsets);
          walkShellSource(wrapperPayload.command, output, "wrapper-payload", {
            ...state,
            gitBash,
            posixSource: state.posixSource || gitBash,
            redirected: undefined,
            actions,
            inFunction: Boolean(trapBody) || state.inFunction,
            handlerOwner: trapBody ? step : state.handlerOwner,
            wrapperPayloadDepth: state.wrapperPayloadDepth + 1,
            spanBase: wrapperPayload.spanBase,
            parentCommandId: commandId,
            shellArgv: wrapperPayload.shellArgv,
            outerWrapper: state.outerWrapper ?? step,
          });
        }
      }
    }
  }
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

function applyShellActions(
  actions: FunctionAction[],
  output: MutableExplanation,
  initial: ShellOptions,
) {
  type Handler = string | FunctionAction[] | undefined;
  type Scope = ShellAttributes & {
    traps: Map<string, Handler>;
    inspected: Set<FunctionAction[]>;
  };
  type Loop = { scope: Scope; calls: Set<string | undefined>; outer?: Loop };
  type Frame = {
    body: FunctionAction[];
    index: number;
    scope: Scope;
    conditional: boolean;
    loop?: Loop;
    enclosing?: Frame;
    endScope?: boolean;
    locals?: FunctionLocals;
  };
  const newScope = (parent?: Scope, options?: ChildShellOptions): Scope => ({
    definitions: new Map(
      options && parent
        ? [...parent.definitions].filter(([, def]) => options.importsFunctions && def.exported)
        : parent?.definitions,
    ),
    inspected: new Set(),
    autoExport: options?.autoExport ?? parent?.autoExport ?? initial.autoExport,
    errexit: options?.errexit ?? parent?.errexit ?? initial.errexit,
    nounset: options?.nounset ?? parent?.nounset ?? initial.nounset,
    variables: new Map(parent?.variables),
    shadowed: new Map(),
    traps: new Map(),
  });
  const pending: Frame[] = [
    { body: actions, index: 0, scope: newScope(), conditional: false, endScope: true },
  ];
  const inspectTrap = (scope: Scope, handler: Handler, loop?: Loop) => {
    const body = Array.isArray(handler) ? handler : [{ step: null, handler, conditional: true }];
    output.remainingNodes -= body.length;
    pending.push({
      body,
      index: 0,
      scope: Array.isArray(handler) ? { ...scope, traps: new Map() } : scope,
      loop,
      conditional: true,
    });
  };
  inspect: for (
    let frame = pending.at(-1);
    frame && output.remainingNodes >= 0;
    frame = pending.at(-1)
  ) {
    const action = frame.body[frame.index++];
    if (!action) {
      pending.pop();
      if (frame.locals) {
        const { variables, options } = frame.locals;
        if (options) {
          Object.assign(frame.scope, possibleOptions(frame.scope, options));
        }
        for (const [name, previous] of variables) {
          if (frame.scope.shadowed.get(name) === frame.locals) {
            frame.scope.shadowed.delete(name);
          }
          const restored = frame.locals.conditional?.has(name)
            ? possibleVariable(frame.scope.variables.get(name), previous)
            : previous;
          if (restored) {
            frame.scope.variables.set(name, restored);
          } else {
            frame.scope.variables.delete(name);
          }
        }
        if (variables.size || options) {
          frame.scope.inspected.clear();
        }
      }
      if (frame.endScope) {
        for (const handler of frame.scope.traps.values()) {
          inspectTrap(frame.scope, handler);
        }
      }
      continue;
    }
    const { scope, loop } = frame;
    const { definitions, inspected } = scope;
    if ("expansionFailure" in action) {
      if (scope.traps.has("EXIT") && (action.expansionFailure === "required" || scope.nounset)) {
        inspectTrap(scope, scope.traps.get("EXIT"), loop);
      }
      continue;
    }
    const conditional = frame.conditional || Boolean(action.conditional);
    if ("update" in action) {
      const shadowed = action.builtin !== undefined && definitions.has(action.builtin);
      const failed = action.update(
        scope,
        conditional || shadowed,
        (frame.enclosing ?? frame).locals,
      );
      inspected.clear();
      if (failed && scope.errexit && scope.traps.has("EXIT")) {
        inspectTrap(scope, scope.traps.get("EXIT"), loop);
      }
    } else if ("step" in action) {
      if (
        action.step &&
        !action.declaration &&
        !action.step.assignmentContext?.path &&
        variableState(scope, "PATH")?.written
      ) {
        action.step.assignmentContext = { kind: "opaque", path: true };
      }
      if (action.step && variableState(scope, "AWKPATH")?.exported) {
        action.step.changedAwkPath = true;
      }
      if (
        scope.traps.has("EXIT") &&
        (action.exits || (scope.errexit && action.step && !action.traps))
      ) {
        inspectTrap(scope, scope.traps.get("EXIT"), loop);
      }
      if (action.traps) {
        inspected.clear();
        const uncertain = conditional || (action.step && definitions.has(action.step.executable));
        const handler = action.handler ?? "";
        for (const token of action.traps) {
          const signal = token === "0" ? "EXIT" : token;
          if (!handler || handler === "-") {
            if (!uncertain) {
              scope.traps.delete(signal);
            }
          } else {
            const simple = /^[a-zA-Z_][a-zA-Z_0-9]*$/u.test(handler);
            const previous = scope.traps.get(signal);
            if (
              uncertain &&
              (Array.isArray(previous) || (action.trapBody && scope.traps.has(signal)))
            ) {
              inspectTrap(scope, previous, loop);
            }
            const target = action.trapBody ?? (simple && !uncertain ? handler : undefined);
            scope.traps.set(signal, target);
            if (signal !== "EXIT") {
              inspectTrap(scope, target, loop);
            }
          }
        }
      }
      if (action.step?.functionInvoked === false) {
        action.step.functionInvoked = true;
      }
      for (let active = loop; active; active = active.outer) {
        if (--output.remainingNodes < 0) {
          break inspect;
        }
        active.calls.add(action.step?.executable);
      }
      if (!action.step || action.returns) {
        (frame.enclosing ?? frame).conditional = true;
      }
      const name = action.step?.executable ?? action.handler;
      const targets = name ? [definitions.get(name)] : definitions.values();
      for (const target of targets) {
        for (let def = target; def; def = def.prior) {
          if (--output.remainingNodes < 0) {
            break inspect;
          }
          if (!inspected.has(def.body)) {
            inspected.add(def.body);
            output.remainingNodes -= def.body.length;
            pending.push({
              body: def.body,
              locals: { variables: new Map() },
              index: 0,
              scope,
              loop,
              conditional: conditional || Boolean(target?.prior),
            });
          }
        }
      }
    } else if (action.name) {
      const previous = definitions.get(action.name);
      definitions.set(action.name, {
        body: action.body,
        prior: conditional ? previous : undefined,
        exported: scope.autoExport || previous?.exported,
      });
      if (action.exitTrap) {
        scope.traps.set("EXIT", conditional ? undefined : action.name);
      }
      inspected.clear();
      for (const [signal, handler] of scope.traps) {
        if (--output.remainingNodes < 0) {
          break inspect;
        }
        if (signal !== "EXIT") {
          inspectTrap(scope, handler, loop);
        }
      }
      if (loop?.scope === scope && (loop.calls.has(action.name) || loop.calls.has(undefined))) {
        output.remainingNodes -= action.body.length;
        inspected.add(action.body);
        pending.push({
          body: action.body,
          index: 0,
          scope,
          conditional: true,
          loop,
          locals: { variables: new Map() },
        });
      }
    } else if (action.loop) {
      const nested = loop?.scope === scope;
      const iteration: Frame = {
        body: action.body,
        index: 0,
        scope,
        conditional: true,
        enclosing: frame.enclosing ?? frame,
        loop: nested ? loop : { scope, calls: new Set(), outer: loop },
      };
      inspected.clear();
      output.remainingNodes -= action.body.length;
      pending.push(iteration);
      if (!nested) {
        output.remainingNodes -= action.body.length;
        pending.push({ ...iteration });
      }
    } else {
      if (action.subshell && scope.errexit && scope.traps.has("EXIT")) {
        inspectTrap(scope, scope.traps.get("EXIT"), loop);
      }
      output.remainingNodes -= action.body.length + scope.variables.size + definitions.size;
      pending.push({
        body: action.body,
        index: 0,
        scope: newScope(scope, action.options),
        endScope: true,
        loop: action.options ? undefined : loop,
        conditional: false,
      });
    }
  }
  if (output.remainingNodes < 0) {
    if (output.assignmentScopes.has(undefined)) {
      output.shapes.add("top-level-special-assignment");
    }
    for (const { step } of output.commands) {
      if (
        step.context === "top-level" &&
        (output.assignmentScopes.has(step.id) || isShellWrapperExecutable(step.executable))
      ) {
        step.assignment = "opaque";
      }
      if (step.functionInvoked === false) {
        step.functionInvoked = true;
      }
    }
  }
}

function pipelineStatementBreaks(source: string, root: TreeSitterNode): Set<number> {
  const breaks = new Set<number>();
  if (!source.includes("\n") || !source.includes("|")) {
    return breaks;
  }
  for (const command of root.descendantsOfType("command")) {
    if (command.parent?.type !== "pipeline") {
      continue;
    }
    let end = command.startIndex;
    for (const child of command.children) {
      const gap = source.slice(end, child.startIndex);
      const boundary = /^(?:[ \t]|\\\n)*\n/u.exec(gap);
      if (boundary) {
        breaks.add(end + boundary[0].length - 1);
        break;
      }
      if (child.type === "comment") {
        const space = gap.search(/[ \t]/u);
        if (space >= 0 && COMMAND_TOKEN_SEPARATOR.test(gap)) {
          breaks.add(end + space);
        }
        break;
      }
      end = child.endIndex;
    }
  }
  return breaks;
}

function originalLinePositions(source: string): SpanBase {
  const starts = [0, ...Array.from(source.matchAll(/\n/gu), (match) => match.index + 1)];
  return {
    mapOffset(index) {
      let row = 0;
      let high = starts.length;
      while (row + 1 < high) {
        const mid = Math.floor((row + high) / 2);
        if (starts[mid]! <= index) {
          row = mid;
        } else {
          high = mid;
        }
      }
      return { index, position: { row, column: index - starts[row]! } };
    },
  };
}

function parseShellSource(
  source: string,
  output: MutableExplanation,
  state: WalkState,
  initialStructure?: string,
) {
  const { tree, structure } = parseShellInput(source, state, output, initialStructure);
  if (!state.posixSource || tree.rootNode.descendantCount > output.remainingNodes) {
    return { tree, state };
  }
  const breaks = pipelineStatementBreaks(source, tree.rootNode);
  if (!breaks.size) {
    return { tree, state };
  }
  const separated = structure.replace(/[ \t\n]/gu, (ch, index) => (breaks.has(index) ? ";" : ch));
  try {
    const recovered = state.parse(source, separated);
    if (recovered.rootNode.hasError) {
      recovered.delete();
      return { tree, state };
    }
    output.recoveredSyntax = true;
    const spanBase = state.spanBase.mapOffset ? state.spanBase : originalLinePositions(source);
    tree.delete();
    return { tree: recovered, state: { ...state, spanBase, inspectRedirects: true } };
  } catch (error) {
    tree.delete();
    throw error;
  }
}

function walkShellSource(
  source: string,
  output: MutableExplanation,
  context: CommandContext,
  state: WalkState,
): void {
  const structure =
    state.gitBash && /^\[[ \t]/u.test(source) && /&&|\|\|/u.test(source)
      ? "x" + source.slice(1)
      : undefined;
  const parsed = parseShellSource(source, output, state, structure);
  try {
    walk(source, parsed.tree.rootNode, output, context, parsed.state);
  } finally {
    parsed.tree.delete();
  }
}

function walkHeredocExpansions(
  body: TreeSitterNode,
  output: MutableExplanation,
  context: CommandContext,
  state: WalkState,
): boolean {
  const text = body.text;
  if (!/\$\(|`/u.test(text)) {
    return false;
  }
  const substitutions = new Set(
    body
      .descendantsOfType("command_substitution")
      .map((child) => child.startIndex - body.startIndex),
  );
  if (
    !text.includes("$((") &&
    !text.includes("`") &&
    Array.from(text.matchAll(/\$\(/gu)).every((match) => substitutions.has(match.index))
  ) {
    return false;
  }
  const source = `"${text}"`;
  const { tree } = parseShellInput(source, state, output);
  try {
    const quoted = tree.rootNode.firstNamedChild?.childForFieldName("name")?.firstNamedChild;
    if (tree.rootNode.hasError || quoted?.type !== "string" || quoted.text !== source) {
      output.spanSeparatorDetected = true;
      return false;
    }
    walk(source, quoted, output, context, {
      ...state,
      redirected: undefined,
      spanBase: {
        joined: state.spanBase.joined,
        mapOffset(offset, edge) {
          const index = body.startIndex + offset - 1;
          return (
            state.spanBase.mapOffset?.(index, edge) ?? {
              index,
              position: advancePosition(body.startPosition, text.slice(0, offset - 1)),
            }
          );
        },
      },
    });
    return true;
  } finally {
    tree.delete();
  }
}

function walkHeredocConditional(
  source: string,
  root: TreeSitterNode,
  output: MutableExplanation,
  context: CommandContext,
  state: WalkState,
): boolean {
  const marker = root.descendantsOfType("heredoc_start")[0];
  const redirect = marker?.parent;
  const error =
    redirect?.type === "ERROR"
      ? redirect
      : redirect?.namedChildren.find((child) => child.type === "ERROR");
  if (!marker || !redirect || !error) {
    return false;
  }
  const operator =
    error === redirect ? error.nextSibling : (redirect.childForFieldName("operator") ?? error);
  if (!operator || (operator.text !== "&&" && operator.text !== "||")) {
    return false;
  }
  const words = (
    operator === error ? redirect.childrenForFieldName("argument") : error.children
  ).filter((word) => word.startIndex >= marker.endIndex && word.endIndex <= operator.startIndex);
  let cursor = marker.endIndex;
  for (const word of words) {
    const parts = word.type === "concatenation" ? word.children : [word];
    if (
      !/^[ \t]+$/u.test(source.slice(cursor, word.startIndex)) ||
      parts.some((part) => !["word", "number", "raw_string", "string"].includes(part.type)) ||
      word.hasError ||
      word.text.includes("\n") ||
      hasAmbiguousTokenSeparator(word, source) ||
      shellWordValue(word).kind !== "literal"
    ) {
      return false;
    }
    cursor = word.endIndex;
  }
  if (!words.length || !/^[ \t]*$/u.test(source.slice(cursor, operator.startIndex))) {
    return false;
  }
  const adjusted =
    source.slice(0, marker.endIndex) + " ".repeat(cursor - marker.endIndex) + source.slice(cursor);
  const { tree, state: adjustedState } = parseShellSource(
    source,
    output,
    state,
    restoreHeredocBoundary(adjusted, marker, output),
  );
  try {
    if (tree.rootNode.descendantCount > output.remainingNodes) {
      throw new CommandExplanationWorkLimitError(
        "Shell command syntax is too complex to explain safely",
      );
    }
    const header = tree.rootNode.descendantsOfType("heredoc_start")[0]?.parent;
    if (
      tree.rootNode.hasError ||
      header?.startIndex !== redirect.startIndex ||
      header.firstNamedChild?.endIndex !== marker.endIndex ||
      header.childForFieldName("operator")?.startIndex !== operator.startIndex
    ) {
      return false;
    }
    const statement = header.parent;
    const recovered =
      statement && recoverRedirectArguments(statement, source, output, adjustedState);
    if (
      !statement ||
      !recovered ||
      (recovered.gapBefore === undefined && !adjustedState.inspectRedirects) ||
      !recovered.owners.has(header.id)
    ) {
      return false;
    }
    recovered.arguments.push(...words);
    recovered.separatorSource = adjusted;
    walk(source, tree.rootNode, output, context, adjustedState, {
      statement: statement.id,
      recovered,
    });
    return true;
  } finally {
    tree.delete();
  }
}

function walk(
  source: string,
  root: TreeSitterNode,
  output: MutableExplanation,
  rootContext: CommandContext,
  rootState: WalkState,
  header?: { statement: number; recovered: RedirectedCommand },
): void {
  if (root.descendantCount > output.remainingNodes) {
    throw new CommandExplanationWorkLimitError(
      "Shell command syntax is too complex to explain safely",
    );
  }
  output.remainingNodes -= root.descendantCount;
  if (root.hasError) {
    if (
      rootState.posixSource &&
      source.includes("<<") &&
      walkHeredocConditional(source, root, output, rootContext, rootState)
    ) {
      return;
    }
    output.hasParseError = true;
    if (rootContext === "wrapper-payload") {
      output.risks.push({ kind: "syntax-error", span: spanFromNode(root, rootState.spanBase) });
    }
  }

  const initialRiskCount = output.risks.length;
  const pending: (WalkFrame | { deferred: FunctionAction[]; target: FunctionAction[] })[] = [
    { node: root, context: rootContext, state: rootState, conditional: false },
  ];
  for (let frame = pending.pop(); frame; frame = pending.pop()) {
    if ("deferred" in frame) {
      frame.target.push(...frame.deferred);
      continue;
    }
    const { node, context } = frame;
    let state = frame.state;
    if (
      node.id === state.redirected?.expandingBody &&
      walkHeredocExpansions(node, output, context, state)
    ) {
      continue;
    }
    if (state.posixSource && node.type === "redirected_statement") {
      const redirected =
        header?.statement === node.id
          ? header.recovered
          : recoverRedirectArguments(node, source, output, state);
      if (redirected) {
        output.recoveredSyntax ||= redirected.gapBefore !== undefined;
        state = { ...state, redirected };
      }
    }
    let loop = frame.loop;
    if (node.nextSibling?.type === "&") {
      const actions: FunctionAction[] = [];
      (loop ?? state.actions).push({ body: actions });
      state = { ...state, actions };
      loop = undefined;
    }
    if (
      !loop &&
      (node.type === "while_statement" ||
        node.type === "for_statement" ||
        node.type === "c_style_for_statement")
    ) {
      loop = [];
      state.actions.push({ body: loop, loop: true });
    }
    let conditional =
      frame.conditional ||
      node.type === "list" ||
      node.type === "pipeline" ||
      node.type === "if_statement" ||
      node.type === "case_statement" ||
      Boolean(loop);
    if (
      node.type === "function_definition" ||
      node.type === "command_substitution" ||
      node.type === "process_substitution" ||
      node.type === "subshell"
    ) {
      const name =
        node.type === "function_definition" ? node.childForFieldName("name")?.text : undefined;
      const actions: FunctionAction[] = [];
      (loop ?? state.actions).push({
        name,
        exitTrap:
          name === "TRAPEXIT" && normalizeExecutableToken(state.shellArgv[0] ?? "") === "zsh",
        body: actions,
        conditional,
        subshell: node.type === "subshell" || node.type === "command_substitution",
      });
      loop = undefined;
      state = {
        ...state,
        actions,
        inFunction: state.inFunction || Boolean(name),
      };
      conditional = false;
    }
    const target = loop ?? state.actions;
    const deferred = node.type === "command" ? [] : undefined;
    const childContext = visitNode(
      source,
      node,
      output,
      context,
      state,
      conditional,
      deferred ?? target,
    );
    if (deferred?.length) {
      pending.push({ deferred, target });
    }
    for (let index = node.namedChildren.length - 1; index >= 0; index -= 1) {
      const child = node.namedChildren[index];
      if (child) {
        pending.push({ node: child, context: childContext, state, conditional, loop });
      }
    }
  }
  if (rootState.assignmentContext) {
    output.assignmentScopes.add(rootState.parentCommandId);
  }
  if (
    SHELL_CONTROL_CHARACTERS.test(source) &&
    (!rootState.posixSource ||
      output.risks.length !== initialRiskCount ||
      !hasOnlyLiteralControlArguments(source, root))
  ) {
    throw new CommandExplanationUnsupportedControlCharacterError();
  }
}

export async function explainShellCommand(
  source: string,
  {
    posixSource = true,
    shellArgv = [],
    env,
    unknownInheritedEnv,
  }: {
    posixSource?: boolean;
    shellArgv?: readonly string[];
    env?: NodeJS.ProcessEnv;
    unknownInheritedEnv?: boolean;
  } = {},
): Promise<CommandExplanation> {
  assertExplainableShellSource(source);
  const parse = await getBashParserForCommandExplanation();
  const inspect = (inspectRedirects: boolean) => {
    const output: MutableExplanation = {
      shapes: new Set(),
      commands: [],
      risks: [],
      spanSeparatorDetected: false,
      hasParseError: false,
      remainingNodes: MAX_COMMAND_EXPLANATION_NODES,
      assignmentScopes: new Set(),
    };
    const actions: FunctionAction[] = [];
    walkShellSource(source, output, "top-level", {
      actions,
      posixSource,
      parse,
      shellArgv,
      env,
      unknownInheritedEnv,
      wrapperPayloadDepth: 0,
      spanBase: ROOT_SPAN_BASE,
      inspectRedirects,
    });
    return { output, actions };
  };
  let { output, actions } = inspect(false);
  if (output.recoveredSyntax && output.unclaimedRedirect) {
    ({ output, actions } = inspect(true));
  }
  if (
    output.spanSeparatorDetected ||
    (output.recoveredSyntax && (output.unclaimedRedirect || output.hasParseError))
  ) {
    output.risks.push({
      kind: "ambiguous-token-separator",
      span: {
        startIndex: 0,
        endIndex: source.length,
        startPosition: { row: 0, column: 0 },
        endPosition: advancePosition({ row: 0, column: 0 }, source),
      },
    });
  }
  applyShellActions(actions, output, resolvePosixShellOptions(shellArgv));
  const topLevelCommands: RecordedCommandStep[] = [];
  const nestedCommands: RecordedCommandStep[] = [];
  for (const { step } of output.commands) {
    if (
      output.assignmentScopes.has(step.parentCommandId) &&
      (step.context === "top-level" || step.context === "wrapper-payload")
    ) {
      step.assignmentContext ??= { kind: "inert" };
      output.assignmentScopes.add(step.id);
    }
    (step.context === "top-level" ? topLevelCommands : nestedCommands).push(step);
  }
  const operators = resolveCommandOperators(output.commands);
  return {
    ok: !output.hasParseError,
    shapes: [...output.shapes],
    topLevelCommands,
    nestedCommands,
    operators,
    risks: output.risks,
  };
}
