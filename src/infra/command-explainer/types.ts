import type { InterpreterInlineEvalHit } from "../command-analysis/inline-eval.js";

export type CommandContext =
  | "top-level"
  | "command-substitution"
  | "process-substitution"
  | "function-definition"
  | "wrapper-payload";

export type CommandShape =
  | "top-level-special-assignment"
  | "pipeline"
  | "and"
  | "or"
  | "sequence"
  | "if"
  | "for"
  | "while"
  | "case"
  | "subshell"
  | "group"
  | "background";

export type SourceSpan = {
  startIndex: number;
  endIndex: number;
  startPosition: { row: number; column: number };
  endPosition: { row: number; column: number };
};

type AssignmentKind = "inert" | "effect" | "opaque";

export type CommandStep = {
  id?: string;
  parentCommandId?: string;
  context: CommandContext;
  executable: string;
  argv: string[];
  text: string;
  span: SourceSpan;
  executableSpan: SourceSpan;
  argvSpans?: SourceSpan[];
  argvSource?: string[];
  assignment?: AssignmentKind;
  functionInvoked?: boolean;
  pipeInput?: boolean;
  zshEquals?: boolean;
  zshExpansion?: { magicEqualSubst: boolean; extendedGlob: boolean };
  changedAwkPath?: boolean;
  dynamicShellPayload?: boolean;
  unresolvedHandler?: boolean;
  assignmentContext?: { kind: AssignmentKind; path?: boolean; home?: boolean };
  expansionIndices?: number[];
};

export type CommandOperatorKind =
  | "and"
  | "or"
  | "sequence"
  | "newline-sequence"
  | "pipe"
  | "stderr-pipe"
  | "background";

export type CommandOperator = {
  kind: CommandOperatorKind;
  fromCommandId: string;
  parentCommandId?: string;
};

export type CommandRisk = { span: SourceSpan; inWrapperPayload?: boolean } & (
  | { kind: "inline-eval"; command: string; flag: string; hit: InterpreterInlineEvalHit }
  | {
      kind: "shell-wrapper";
      executable: string;
      flag: string;
      payload: string;
    }
  | { kind: "shell-wrapper-through-carrier" }
  | { kind: "command-carrier"; command: string; flag?: string }
  | { kind: "command-substitution" }
  | { kind: "process-substitution" }
  | { kind: "dynamic-executable" }
  | { kind: "dynamic-assignment" }
  | {
      kind: "dynamic-argument";
      command: string;
      text: string;
    }
  | { kind: "eval" }
  | { kind: "source"; command: string }
  | { kind: "alias" }
  | { kind: "function-definition"; name: string }
  | { kind: "line-continuation" }
  | { kind: "ambiguous-token-separator" }
  | { kind: "heredoc" }
  | { kind: "here-string" }
  | { kind: "redirect" }
  | { kind: "syntax-error" }
);

export type CommandExplanation = {
  ok: boolean;
  shapes: CommandShape[];
  outerShapes?: CommandShape[];
  topLevelCommands: CommandStep[];
  nestedCommands: CommandStep[];
  operators?: CommandOperator[];
  risks: CommandRisk[];
};
