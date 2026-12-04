import { splitShellArgs } from "../../utils/shell-argv.js";
// Shared payload-argv walks for command analysis: the policy walk (`buildCommandPayloadArgvCandidates`)
// and the guard's own walk (`buildGuardedPayloadCandidates` in `risks.ts`) are the same
// traversal with different levels — same carrier/shell-wrapper chain, same cycle guard, same
// depth rule, same fail-closed `incomplete` — so both run on one iterative engine here
// instead of two recursive copies.
//
// The walk is iterative and carries its own depth: a chain deeper than the caller's limit
// reports `incomplete` instead of descending further, and no level costs a JS stack frame, so
// the same command is judged the same on every host and whatever stack size the process runs
// with. `incomplete` is never read as a complete candidate set.
import { isEnvAssignmentToken, resolveCarrierCommandArgv } from "../command-carriers.js";
import { extractShellWrapperInlineCommand } from "../shell-wrapper-resolution.js";

export type CommandPayloadArgvCandidates = {
  candidates: string[][];
  incomplete: boolean;
};

const MAX_PAYLOAD_ARGV_DEPTH = 512;

/** Cycle key: the walk visits each distinct argv once. */
export function commandArgvKey(argv: readonly string[]): string {
  return argv.join("\0");
}

/** Drop leading `env`-style assignments so the walk sees the command that actually runs. */
export function stripLeadingEnvAssignments(argv: string[]): string[] {
  let index = 0;
  while (index < argv.length && isEnvAssignmentToken(argv[index] ?? "")) {
    index += 1;
  }
  return index > 0 ? argv.slice(index) : argv;
}

/**
 * What one level contributes beyond its own candidates: nested argvs to walk, candidates that
 * need no walk, and shell lines a later analysis reads on their own.
 */
export type PayloadWalkStep =
  | { readonly walkArgv: string[] }
  | { readonly literalCandidates: string[][] }
  | { readonly shellLine: string };

/** One level's own candidates, the steps it still has to take, and its own verdict. */
export type PayloadWalkLevel = {
  readonly candidates: readonly string[][];
  readonly steps: readonly PayloadWalkStep[];
  readonly incomplete?: boolean;
};

export type PayloadWalkResult = {
  candidates: string[][];
  shellLines: string[];
  incomplete: boolean;
};

/** One level of the walk: its own outcome plus the steps it may still take. */
type PayloadWalkFrame = {
  readonly depth: number;
  readonly candidates: string[][];
  readonly steps: readonly PayloadWalkStep[];
  nextStep: number;
  readonly shellLines: string[];
  readonly incomplete: boolean;
};

function dedupePayloadCandidates(candidates: readonly string[][]): string[][] {
  const seenCandidates = new Set<string>();
  return candidates.filter((candidate) => {
    if (candidate.length === 0) {
      return false;
    }
    const candidateKey = commandArgvKey(candidate);
    if (seenCandidates.has(candidateKey)) {
      return false;
    }
    seenCandidates.add(candidateKey);
    return true;
  });
}

/**
 * Walk payload argvs level by level with an explicit frame list: one frame per level, never
 * one JS stack frame per level. Levels past `maxDepth` are opened but not descended into — a
 * refused descent reports the walk as `incomplete`, while a level's own candidates, literal
 * candidates and shell lines still count.
 */
export function walkPayloadArgvs(
  argv: string[],
  options: {
    readonly visit: (argv: string[], depth: number) => PayloadWalkLevel;
    readonly maxDepth: number;
    readonly startDepth?: number;
    readonly seenArgv?: Set<string>;
  },
): PayloadWalkResult {
  const seenArgv = options.seenArgv ?? new Set<string>();
  const startDepth = options.startDepth ?? 0;
  const openLevel = (nodeArgv: string[], depth: number): PayloadWalkFrame | string[][] => {
    const key = commandArgvKey(nodeArgv);
    if (seenArgv.has(key)) {
      return nodeArgv.length > 0 ? [nodeArgv] : [];
    }
    seenArgv.add(key);
    const level = options.visit(nodeArgv, depth);
    const candidates = [...level.candidates];
    if (depth >= options.maxDepth) {
      const hasDescend = level.steps.some((step) => "walkArgv" in step);
      return {
        depth,
        candidates,
        steps: level.steps.filter((step) => !("walkArgv" in step)),
        nextStep: 0,
        shellLines: [],
        incomplete: hasDescend || level.incomplete === true,
      };
    }
    return {
      depth,
      candidates,
      steps: level.steps,
      nextStep: 0,
      shellLines: [],
      incomplete: level.incomplete === true,
    };
  };

  const rootEntry = openLevel(argv, startDepth);
  if (Array.isArray(rootEntry)) {
    return { candidates: dedupePayloadCandidates(rootEntry), shellLines: [], incomplete: false };
  }
  const frames: PayloadWalkFrame[] = [rootEntry];
  let incomplete = rootEntry.incomplete;
  let rootCandidates: string[][] = [];
  let rootShellLines: string[] = [];
  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!;
    if (frame.nextStep < frame.steps.length) {
      const step = frame.steps[frame.nextStep]!;
      frame.nextStep += 1;
      if ("literalCandidates" in step) {
        frame.candidates.push(...step.literalCandidates);
        continue;
      }
      if ("shellLine" in step) {
        frame.shellLines.push(step.shellLine);
        continue;
      }
      const childEntry = openLevel(step.walkArgv, frame.depth + 1);
      if (Array.isArray(childEntry)) {
        frame.candidates.push(...childEntry);
      } else {
        frames.push(childEntry);
      }
      continue;
    }
    frames.pop();
    const candidates = dedupePayloadCandidates(frame.candidates);
    if (frame.incomplete) {
      incomplete = true;
    }
    if (frames.length === 0) {
      rootCandidates = candidates;
      rootShellLines = frame.shellLines;
    } else {
      const parent = frames[frames.length - 1]!;
      parent.candidates.push(...candidates);
      parent.shellLines.push(...frame.shellLines);
    }
  }
  return { candidates: rootCandidates, shellLines: rootShellLines, incomplete };
}

/** One policy level: the executed argv plus the carried and shell-wrapper payloads. */
function visitPolicyLevel(argv: string[]): PayloadWalkLevel {
  const assignmentStrippedArgv = stripLeadingEnvAssignments(argv);
  const carriedArgv = resolveCarrierCommandArgv(assignmentStrippedArgv);
  const executableArgv = carriedArgv ?? assignmentStrippedArgv;
  const steps: PayloadWalkStep[] = [];
  if (carriedArgv) {
    steps.push({ walkArgv: carriedArgv });
  }
  const shellWrapperPayload = extractShellWrapperInlineCommand(executableArgv);
  if (shellWrapperPayload) {
    const innerArgv = splitShellArgs(shellWrapperPayload);
    steps.push(
      innerArgv ? { walkArgv: innerArgv } : { literalCandidates: [[shellWrapperPayload]] },
    );
  }
  return { candidates: executableArgv.length > 0 ? [executableArgv] : [], steps };
}

/**
 * Payload argvs behind carriers and shell wrappers. This is the shape approval policy binds
 * its opaque-interpreter fact to, so it keeps the wrapper-free semantics the policy has always
 * seen. The guard-scoped wrappers (`nice`, `eval`, `flock -c`, ...) belong to the guard's own
 * walk, so this set never drifts with them.
 */
export function buildCommandPayloadArgvCandidates(
  argv: string[],
  seenArgv = new Set<string>(),
): CommandPayloadArgvCandidates {
  const result = walkPayloadArgvs(argv, {
    seenArgv,
    maxDepth: MAX_PAYLOAD_ARGV_DEPTH,
    visit: visitPolicyLevel,
  });
  return { candidates: result.candidates, incomplete: result.incomplete };
}
