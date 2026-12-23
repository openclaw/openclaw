import { isDeepStrictEqual } from "node:util";

type ReplayMove = {
  actor: string;
  cursor: string;
  from: string;
  chosen: { op: string; alias: string; shape: string };
  makes?: string;
};

export function samePerformedOperand(left: ReplayMove, right: ReplayMove): boolean {
  return (
    left.actor === right.actor &&
    left.cursor === right.cursor &&
    left.makes === right.makes &&
    left.chosen.op === right.chosen.op &&
    left.chosen.alias === right.chosen.alias
  );
}

export function strictDeletion(
  full: readonly ReplayMove[],
  requested: readonly ReplayMove[],
): boolean {
  if (requested.length === 0 || requested.length >= full.length) {
    return false;
  }
  let i = 0;
  for (const move of full) {
    if (i < requested.length && isDeepStrictEqual(move, requested[i])) {
      i++;
    }
  }
  return i === requested.length;
}

export function completeReplayMiss(
  requested: readonly ReplayMove[] | undefined,
  performed: readonly ReplayMove[],
  witnessed: number,
  strict: boolean,
  first: unknown,
  cleanup: {
    entered: boolean;
    callbackDone: boolean;
    joined: boolean;
    rootAbsent: boolean;
    timely: boolean;
  },
): boolean {
  return (
    !!requested?.length &&
    requested.length === performed.length &&
    witnessed === performed.length &&
    first === null &&
    cleanup.entered &&
    cleanup.callbackDone &&
    cleanup.joined &&
    cleanup.rootAbsent &&
    cleanup.timely &&
    performed.every((move, i) => {
      const expected = requested[i];
      return (
        !!expected &&
        (strict ? isDeepStrictEqual(move, expected) : samePerformedOperand(move, expected))
      );
    })
  );
}
