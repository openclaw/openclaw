import { splitShellArgs } from "../../utils/shell-argv.js";
// Payload argvs behind carriers and shell wrappers — the shape approval policy binds its
// opaque-interpreter fact to, so it keeps the wrapper-free semantics the policy has always
// seen. The guard-scoped wrappers (`nice`, `eval`, `flock -c`, ...) live in the guard's own
// walk (`risks.ts`), so this set never drifts with them.
//
// The walk is iterative and carries its own depth: a chain deeper than
// `MAX_PAYLOAD_ARGV_DEPTH` reports `incomplete` instead of descending further, and no level
// costs a JS stack frame, so the same command is judged the same on every host and whatever
// stack size the process runs with. `incomplete` is never read as a complete candidate set.
import { isEnvAssignmentToken, resolveCarrierCommandArgv } from "../command-carriers.js";
import { extractShellWrapperInlineCommand } from "../shell-wrapper-resolution.js";

export type CommandPayloadArgvCandidates = {
  candidates: string[][];
  incomplete: boolean;
};

const MAX_PAYLOAD_ARGV_DEPTH = 512;

// Recurse through env, carriers, and shell wrappers while guarding argv cycles.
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

/** One level of the walk: its own candidate plus the children it may still expand. */
type PayloadWalkFrame = {
  readonly depth: number;
  readonly candidates: string[][];
  readonly children: readonly PayloadWalkChild[];
  nextChild: number;
  readonly incomplete: boolean;
};

type PayloadWalkChild =
  | { readonly walkArgv: string[] }
  | { readonly literalCandidates: string[][] };

type PayloadWalkEntry = { readonly frame: PayloadWalkFrame } | { readonly candidates: string[][] };

/** Open one walk level, or its terminal candidate when this argv was already visited. */
function openPayloadWalkEntry(
  argv: string[],
  depth: number,
  seenArgv: Set<string>,
): PayloadWalkEntry {
  const key = commandArgvKey(argv);
  if (seenArgv.has(key)) {
    return { candidates: argv.length > 0 ? [argv] : [] };
  }
  seenArgv.add(key);
  const assignmentStrippedArgv = stripLeadingEnvAssignments(argv);
  const carriedArgv = resolveCarrierCommandArgv(assignmentStrippedArgv);
  const executableArgv = carriedArgv ?? assignmentStrippedArgv;
  const ownCandidates = executableArgv.length > 0 ? [executableArgv] : [];
  const children: PayloadWalkChild[] = [];
  if (carriedArgv) {
    children.push({ walkArgv: carriedArgv });
  }
  const shellWrapperPayload = extractShellWrapperInlineCommand(executableArgv);
  if (shellWrapperPayload) {
    const innerArgv = splitShellArgs(shellWrapperPayload);
    children.push(
      innerArgv ? { walkArgv: innerArgv } : { literalCandidates: [[shellWrapperPayload]] },
    );
  }
  if (depth >= MAX_PAYLOAD_ARGV_DEPTH) {
    // Refuse only the descents this level would need: a nested argv is not resolved, so the
    // walk reports itself incomplete while an unparsed payload literal still counts.
    const hasDescend = children.some((child) => "walkArgv" in child);
    return {
      frame: {
        depth,
        candidates: ownCandidates,
        children: children.filter((child) => !("walkArgv" in child)),
        nextChild: 0,
        incomplete: hasDescend,
      },
    };
  }
  return { frame: { depth, candidates: ownCandidates, children, nextChild: 0, incomplete: false } };
}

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

export function buildCommandPayloadArgvCandidates(
  argv: string[],
  seenArgv = new Set<string>(),
): CommandPayloadArgvCandidates {
  // An explicit frame list keeps one level of the chain per frame instead of one JS stack
  // frame per level: a chain far deeper than the limit cannot exhaust the process stack, so
  // the walk returns the same bounded verdict on every host and stack size.
  const rootEntry = openPayloadWalkEntry(argv, 0, seenArgv);
  if (!("frame" in rootEntry)) {
    return { candidates: dedupePayloadCandidates(rootEntry.candidates), incomplete: false };
  }
  const frames: PayloadWalkFrame[] = [rootEntry.frame];
  let incomplete = rootEntry.frame.incomplete;
  let rootCandidates: string[][] = [];
  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!;
    if (frame.nextChild < frame.children.length) {
      const child = frame.children[frame.nextChild]!;
      frame.nextChild += 1;
      if ("literalCandidates" in child) {
        frame.candidates.push(...child.literalCandidates);
        continue;
      }
      const childEntry = openPayloadWalkEntry(child.walkArgv, frame.depth + 1, seenArgv);
      if ("frame" in childEntry) {
        frames.push(childEntry.frame);
      } else {
        frame.candidates.push(...childEntry.candidates);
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
    } else {
      frames[frames.length - 1]!.candidates.push(...candidates);
    }
  }
  return { candidates: rootCandidates, incomplete };
}
