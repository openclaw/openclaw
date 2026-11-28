import { findExternalContentFrames } from "../../security/external-content.js";
import {
  estimateToolResultTextChars,
  sliceToolResultTextTailToBudget,
  sliceToolResultTextToBudget,
} from "./tool-result-text-budget.js";

// Reserve the complete bounds of a frame, then split only the body. Both slices
// honor the same raw-weight floor as the caller's final result budget.
function keepTextEnds(text: string, budget: number, minimumRawWeight?: number) {
  const options = { minimumRawWeight };
  const marker = "\n…\n";
  const room = budget - estimateToolResultTextChars(marker, options);
  if (room < 2) {
    return { text: "", kept: 0 };
  }
  const half = Math.floor(room / 2);
  const head = sliceToolResultTextToBudget(text, half, options);
  const tail = sliceToolResultTextTailToBudget(text, room - half, options);
  return { text: head + marker + tail, kept: head.length + tail.length };
}

/** Project oversized text without letting a result cap split open an external-content frame. */
export function boundFramedToolResultText(
  blocks: readonly string[],
  maxChars: number,
  suffix: (omitted: number) => string,
  minimumRawWeight?: number,
  keepPlainTail = false,
): string[] | undefined {
  const options = { minimumRawWeight };
  const measure = (text: string) => estimateToolResultTextChars(text, options);
  const frames = blocks.map(findExternalContentFrames);
  if (!keepPlainTail && !frames.some((found) => found.length > 0)) {
    return undefined;
  }
  const total = blocks.reduce((sum, text) => sum + text.length, 0);
  let room = maxChars - measure("\n\n" + suffix(total));
  let kept = 0;
  let stopped = false;
  const texts = blocks.map((text, index) => {
    let output = "";
    if (stopped) {
      return output;
    }
    const take = (prefix: string, body: string, close: string) => {
      const endsCost = measure(prefix) + measure(close);
      const cost = endsCost + measure(body);
      if (cost <= room) {
        output += prefix + body + close;
        room -= cost;
        kept += prefix.length + body.length + close.length;
        return true;
      }
      stopped = true;
      if (endsCost <= room) {
        const partial = keepTextEnds(body, room - endsCost, minimumRawWeight);
        output += prefix + partial.text + close;
        kept += prefix.length + partial.kept + close.length;
      }
      return false;
    };
    let at = 0;
    for (const frame of frames[index] ?? []) {
      if (
        !take("", text.slice(at, frame.start), "") ||
        !take(
          text.slice(frame.start, frame.bodyStart),
          text.slice(frame.bodyStart, frame.bodyEnd),
          text.slice(frame.bodyEnd, frame.end),
        )
      ) {
        return output;
      }
      at = frame.end;
    }
    take("", text.slice(at), "");
    return output;
  });
  const last = texts.findLastIndex((text) => text.length > 0);
  const notice = sliceToolResultTextToBudget(suffix(Math.max(1, total - kept)), maxChars, options);
  if (last === -1) {
    texts[0] = notice;
  } else {
    texts[last] += "\n\n" + notice;
  }
  return texts;
}

/** @internal Model-facing text in bundled host adapters. Does not create or grant access to spill files. */
export function boundAgentHarnessToolResultText(text: string, maxChars: number): string {
  if (estimateToolResultTextChars(text) <= maxChars) {
    return text;
  }
  return (
    boundFramedToolResultText(
      [text],
      maxChars,
      (omitted) => `[... ${omitted} chars omitted]`,
      undefined,
      true,
    )?.[0] ?? ""
  );
}
