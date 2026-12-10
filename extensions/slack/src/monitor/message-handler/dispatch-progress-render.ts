import {
  buildChannelProgressDraftLine,
  type ChannelProgressDraftCompositorLine,
  type ChannelProgressDraftCompositorSnapshot,
  type ChannelProgressDraftLine,
} from "openclaw/plugin-sdk/channel-outbound";

export function resolveStructuredProgressLines(
  lines: readonly ChannelProgressDraftCompositorLine[],
): ChannelProgressDraftLine[] {
  return lines.map((line) => {
    if (typeof line !== "string") {
      return line;
    }
    const reasoning = line.startsWith("🧠 ");
    const text = line
      .replace(/^(?:🧠|💬)\s+/u, "")
      .replace(/^_(.*)_$/su, "$1")
      .trim();
    return {
      // Reasoning snapshots replace one rolling row; text-based ids would orphan it each delta.
      ...(reasoning ? { id: "reasoning" } : {}),
      kind: "item",
      text,
      label: reasoning ? "Reasoning" : "Update",
      prefix: false,
    };
  });
}

const isCommentaryLine = (line: ChannelProgressDraftLine) =>
  line.id?.startsWith("commentary:") === true;

// The compositor wraps each commentary line in the lane's italics.
function plainCommentaryText(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trim().replace(/^_(.*)_$/su, "$1"))
    .join("\n")
    .trim();
}

/**
 * Task-row lines of a native card. With `commentaryRows` (the quiet card),
 * each commentary snippet is a row with its plain text: the newest stays in
 * progress, earlier ones are complete. Otherwise commentary streams as
 * narration text and has no row.
 */
export function resolveNativeProgressLines(
  snapshot: ChannelProgressDraftCompositorSnapshot,
  options: { commentaryRows: boolean },
): ChannelProgressDraftLine[] {
  const structured = resolveStructuredProgressLines(snapshot.lines).filter(
    (line) => line.id !== "reasoning" && (options.commentaryRows || !isCommentaryLine(line)),
  );
  const newestCommentary = structured.findLast(isCommentaryLine);
  const lines = options.commentaryRows
    ? structured.flatMap((line): ChannelProgressDraftLine[] => {
        if (!isCommentaryLine(line)) {
          return [line];
        }
        const text = plainCommentaryText(line.text).replace(/\s+/gu, " ");
        return text
          ? [
              {
                id: line.id,
                kind: "item",
                label: "Commentary",
                text,
                prefix: false,
                ...(line === newestCommentary ? {} : { status: "completed" }),
              },
            ]
          : [];
      })
    : structured;
  if (snapshot.plan?.length || !snapshot.planExplanation) {
    return lines;
  }
  const explanationLine = buildChannelProgressDraftLine({
    event: "plan",
    phase: "update",
    explanation: snapshot.planExplanation,
  });
  return explanationLine ? [...lines, explanationLine] : lines;
}

// The card title already displays the status headline and plan explanation and
// keeps updating them in place, so narration carries only authored commentary;
// reasoning renders as task rows on the card. Including them here streamed
// every headline a second time as static text above the card. A card whose
// commentary is its rows streams no narration.
export function resolveNativeProgressNarration(
  snapshot: ChannelProgressDraftCompositorSnapshot,
  options: { commentaryRows: boolean },
): string | undefined {
  if (options.commentaryRows) {
    return undefined;
  }
  const paragraphs = resolveStructuredProgressLines(snapshot.lines)
    .filter(isCommentaryLine)
    // The lane's italics would make the same commentary delivered as a reply
    // payload look like new text to the append-only narration.
    .map((line) => plainCommentaryText(line.text))
    .filter((text, index, values) => Boolean(text) && values.indexOf(text) === index);
  return paragraphs.length > 0 ? paragraphs.join("\n\n") : undefined;
}

export function combineProgressHeadlineAndExplanation(
  headline: string | undefined,
  explanation: string | undefined,
): string | undefined {
  return headline && explanation && headline !== explanation
    ? `${headline} — ${explanation}`
    : (headline ?? explanation);
}

function normalizeProgressText(text: string | undefined): string {
  return text?.replace(/\s+/gu, " ").trim() ?? "";
}

export function isSlackProgressTitleText(
  text: string | undefined,
  snapshot: ChannelProgressDraftCompositorSnapshot,
  explicitTitle: string | undefined,
): boolean {
  const candidate = normalizeProgressText(text);
  if (!candidate) {
    return false;
  }
  const title = normalizeProgressText(
    combineProgressHeadlineAndExplanation(
      explicitTitle ??
        (snapshot.statusHeadlineFormat === "plain" ? undefined : snapshot.statusHeadline),
      snapshot.planExplanationFormat === "plain" ? undefined : snapshot.planExplanation,
    ),
  );
  return title.length > 0 && title.includes(candidate);
}
