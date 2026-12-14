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

function plainCommentaryText(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trim().replace(/^_(.*)_$/su, "$1"))
    .join("\n")
    .trim();
}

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

export function resolveNativeProgressNarration(
  snapshot: ChannelProgressDraftCompositorSnapshot,
  options: { commentaryRows: boolean },
): string | undefined {
  if (options.commentaryRows) {
    return undefined;
  }
  const paragraphs = resolveStructuredProgressLines(snapshot.lines)
    .filter(isCommentaryLine)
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
