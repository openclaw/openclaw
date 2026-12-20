import { findCodeOwnership } from "./code-regions.js";
import {
  projectModelSpecialTokens as projectTokens,
  stripModelSpecialTokens,
} from "./model-special-token-transform.js";
import type { TextFilter, TextProjection } from "./text-projection.js";

const TOKEN_START_RE = /<[|｜]|<(?:thought|channel|turn)\|>/i;
const HALF_MARKERS = ["<thought|>", "<channel|>", "<turn|>"];

function activationSuffix(text: string): string {
  // Only the last 10 chars can be a partial half marker; case-fold just
  // that bounded suffix instead of the whole accumulated reply.
  const tail = text.slice(-10);
  const lower = tail.toLowerCase();
  for (let length = tail.length; length > 0; length--) {
    const suffix = lower.slice(-length);
    if (
      suffix === "<" ||
      HALF_MARKERS.some((marker) => marker.length > suffix.length && marker.startsWith(suffix))
    ) {
      return tail.slice(-length);
    }
  }
  return "";
}

function findLastPipe(text: string, fromIndex: number): number {
  return Math.max(text.lastIndexOf("|", fromIndex), text.lastIndexOf("｜", fromIndex));
}

function endsWithIncompleteTokenPrefix(text: string): boolean {
  if (text.endsWith("<") || activationSuffix(text).length > 1) {
    return true;
  }
  const closePipe = findLastPipe(text, text.length - 1);
  if (closePipe < 1) {
    return false;
  }
  if (closePipe === text.length - 1) {
    const openPipe = findLastPipe(text, closePipe - 1);
    if (openPipe > 0 && text[openPipe - 1] === "<") {
      return true;
    }
    return text[closePipe - 1] === "<";
  }
  if (text[closePipe - 1] !== "<") {
    return false;
  }
  return !/[\s|｜]/.test(text.slice(closePipe + 1));
}

function endsWithCompleteToken(text: string): boolean {
  if (!text.endsWith(">")) {
    return false;
  }
  const closePipe = findLastPipe(text, text.length - 2);
  if (closePipe < 1) {
    return false;
  }
  const openPipe = findLastPipe(text, closePipe - 1);
  return (
    (openPipe > 0 &&
      text[openPipe - 1] === "<" &&
      !/[\s|｜]/.test(text.slice(openPipe + 1, closePipe))) ||
    /<(?:thought|channel|turn)\|>$/i.test(text) ||
    /<\|(?:thought|channel|turn)>$/i.test(text)
  );
}

function endsWithTokenBeforeIncompleteSurrogate(text: string): boolean {
  return /[\uD800-\uDBFF]$/u.test(text) && endsWithCompleteToken(text.slice(0, -1));
}

function projectModelSpecialTokens(text: string) {
  return projectTokens(text, (source) => findCodeOwnership(source, { includeText: true }));
}

function createModelSpecialTokenProjector(): (input: TextProjection) => TextProjection {
  let inputLength = 0;
  let output = "";
  let active = false;
  let activationTail = "";
  let pendingPrefix = false;
  let separatorPending = false;
  let tildeCarry = "";
  let codeOwnershipPending = false;
  let hasRetainedInlineCode = false;

  const projectFull = (text: string, delta: string | null): TextProjection => {
    inputLength = text.length;
    const projected = projectModelSpecialTokens(text);
    const next = projected.text;
    codeOwnershipPending = projected.codeOwnershipPending;
    hasRetainedInlineCode = projected.hasRetainedInlineCode;
    const nextDelta =
      delta === null ? null : next.startsWith(output) ? next.slice(output.length) : null;
    output = next;
    active ||= TOKEN_START_RE.test(text);
    activationTail = activationSuffix(text);
    pendingPrefix = endsWithIncompleteTokenPrefix(text);
    separatorPending =
      endsWithCompleteToken(text) ||
      endsWithTokenBeforeIncompleteSurrogate(text) ||
      (separatorPending && /[\uD800-\uDBFF]$/u.test(text));
    tildeCarry = text.slice(-2);
    return { text: next, delta: nextDelta };
  };

  return (input) => {
    if (input.delta === null) {
      return projectFull(input.text, null);
    }
    const appended = input.delta;
    if (input.text.length !== inputLength + appended.length) {
      return projectFull(input.text, appended);
    }
    if (!active) {
      const windowText = activationTail + appended;
      active = TOKEN_START_RE.test(windowText);
      activationTail = activationSuffix(windowText);
      if (!active) {
        inputLength = input.text.length;
        output = input.text;
        return input;
      }
      return projectFull(input.text, appended);
    }
    const changesCodeOwnership =
      appended.includes("`") || appended.includes("~~~") || (tildeCarry + appended).includes("~~~");
    if (
      codeOwnershipPending ||
      pendingPrefix ||
      separatorPending ||
      TOKEN_START_RE.test(appended) ||
      changesCodeOwnership ||
      (hasRetainedInlineCode && /[\r\n]/.test(appended))
    ) {
      return projectFull(input.text, appended);
    }
    inputLength = input.text.length;
    output += appended;
    // The previous text did not end in an incomplete token (that state
    // takes the full-projection path above), so any incomplete suffix now
    // lies inside the appended delta. Scanning the whole reply here made
    // ordinary appends quadratic after a leaked token.
    pendingPrefix = endsWithIncompleteTokenPrefix(appended);
    tildeCarry = input.text.slice(-2);
    return { text: output, delta: appended };
  };
}

export const modelSpecialTokensTextFilter: TextFilter = {
  transform: stripModelSpecialTokens,
  create: createModelSpecialTokenProjector,
};
