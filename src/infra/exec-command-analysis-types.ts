import type { InterpreterInlineEvalHit } from "./command-analysis/inline-eval.js";
import type { CommandResolution } from "./exec-command-resolution.js";

export type ExecCommandSegment = {
  raw: string;
  argv: string[];
  sourceArgv?: string[];
  firstExpansion?: number;
  forwardedExecutable?: { argvIndex: number; path: string };
  inspection?: ExecCommandSegment[];
  nestedInlineEval?: InterpreterInlineEvalHit;
  shellBinding?: "parsed" | "changed-path" | "unverified" | "program-search" | "dispatch";
  shellWrapper?: Pick<ExecCommandSegment, "raw" | "argv">;
  resolution: CommandResolution | null;
};

export type ExecCommandAnalysis = {
  ok: boolean;
  reason?: string;
  segments: ExecCommandSegment[];
  chains?: ExecCommandSegment[][];
};

export type ShellChainOperator = "&&" | "||" | ";" | "&";
