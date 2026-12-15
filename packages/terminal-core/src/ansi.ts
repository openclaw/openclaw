import stringWidth from "string-width";
import { iterateAnsiSegments } from "./ansi-sequences.js";
import { stripAnsi } from "./ansi-strip.js";

export {
  sanitizeForLog,
  stripAnsi,
  stripAnsiForStreamChunk,
  stripAnsiSequences,
} from "./ansi-strip.js";

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function* iterateGraphemes(input: string): Generator<string, void> {
  for (const { segment } of graphemeSegmenter.segment(input)) {
    yield segment;
  }
}

export function splitGraphemes(input: string): string[] {
  return Array.from(graphemeSegmenter.segment(input), (segment) => segment.segment);
}

function textWidth(text: string): number {
  const printable = /[\u115F\u3164\uFFA0\uD800-\uDFFF]/u.test(text)
    ? text
        .replace(/[\uD800-\uDFFF]/gu, "\uFFFD")
        .replaceAll("\u115F", "\u1100")
        .replaceAll("\u3164", "\u3131")
        .replaceAll("\uFFA0", "\uFF8A")
    : text;
  let width = stringWidth(printable, { countAnsiEscapeCodes: true });
  for (let index = text.indexOf("\t"); index !== -1; index = text.indexOf("\t", index + 1)) {
    width += 1;
  }
  return width;
}

export function visibleWidth(input: string): number {
  return textWidth(stripAnsi(input));
}

export function truncateToVisibleWidth(input: string, maxWidth: number): string {
  if (maxWidth <= 0) {
    return "";
  }
  const plainInput = stripAnsi(input);
  const inputWidth = textWidth(plainInput);
  if (inputWidth <= maxWidth) {
    return input;
  }
  let out = "";
  let used = 0;
  let budgetSpent = false;
  const appendVisible = (segment: string): void => {
    if (budgetSpent) {
      return;
    }
    const remaining = maxWidth - used;
    const width = segment === plainInput ? inputWidth : textWidth(segment);
    if (width <= remaining) {
      out += segment;
      used += width;
      return;
    }

    const segments = graphemeSegmenter.segment(segment);
    const measurePrefix = remaining <= width / 2;
    let current: Intl.SegmentData | undefined;
    let candidateWidth = 0;
    let low = 0;
    let high = segment.length;
    let end = 0;
    let fittedWidth = 0;
    const fits = (position: number): boolean => {
      if (position === segment.length) {
        return false;
      }
      if (
        !current ||
        position < current.index ||
        position >= current.index + current.segment.length
      ) {
        // SAFETY: the end sentinel returns above; other probes resolve inside this segment.
        current = segments.containing(position) as Intl.SegmentData;
        candidateWidth =
          current.index === 0
            ? 0
            : measurePrefix
              ? textWidth(segment.slice(0, current.index))
              : width - textWidth(segment.slice(current.index));
      }
      if (candidateWidth > remaining) {
        return false;
      }
      end = current.index;
      fittedWidth = candidateWidth;
      return true;
    };
    let probe = Math.min(segment.length - 1, Math.floor((remaining * segment.length) / width));
    let fitting = fits(probe);
    const initiallyFits = fitting;
    let stride = 1;
    while (low < high) {
      if (fitting) {
        low = probe;
      } else {
        high = probe;
      }
      if (fitting !== initiallyFits || probe === 0 || probe === segment.length) {
        break;
      }
      probe = initiallyFits
        ? Math.min(segment.length, probe + stride)
        : Math.max(0, probe - stride);
      stride *= 2;
      fitting = fits(probe);
    }
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (fits(middle)) {
        low = middle;
      } else {
        high = middle;
      }
    }
    out += segment.slice(0, end);
    used += fittedWidth;
    budgetSpent = true;
  };
  for (const segment of iterateAnsiSegments(input)) {
    if (segment.kind === "ansi") {
      const widthControls = segment.controls.filter((control) => control === "\t");
      const controlWidth = widthControls.length;
      if (!budgetSpent && used + controlWidth <= maxWidth) {
        out += segment.value;
        used += controlWidth;
      } else if (controlWidth > 0) {
        out += segment.value.replaceAll("\t", "");
        budgetSpent = true;
      } else {
        out += segment.value;
      }
    } else {
      appendVisible(segment.value);
    }
  }
  return out;
}
