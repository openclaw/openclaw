/** Mock checkpoint replies keyed by markers in the checkpoint request. */
import { CHECKPOINT_SECTIONS } from "openclaw/plugin-sdk/qa-runtime";

export const QA_COMPACTION_RETRY_DURABLE_MARKER = "QA-COMPACTION-DURABLE-MARKER";
export const QA_COMPACTION_RETRY_BULKY_MARKER = "QA-COMPACTION-BULKY-HISTORICAL-MARKER";
const QA_COMPACTION_RETRY_HISTORICAL_PHRASE = "post-marker historical user block";

export const QA_COMPACTION_EMPTY_OUTPUT_ONCE_MARKER_RE =
  /\bQA-COMPACTION-EMPTY-OUTPUT-ONCE-[A-Za-z0-9_-]+\b/u;
export const QA_COMPACTION_REASONING_ONLY_OUTPUT_ONCE_MARKER_RE =
  /\bQA-COMPACTION-REASONING-ONLY-OUTPUT-ONCE-[A-Za-z0-9_-]+\b/u;
const QA_COMPACTION_EMPTY_RECOVERY_SUMMARY_MARKER = "QA-COMPACTION-EMPTY-RECOVERED-SUMMARY";
const QA_COMPACTION_REASONING_RECOVERY_SUMMARY_MARKER = "QA-COMPACTION-REASONING-RECOVERED-SUMMARY";

type Section = (typeof CHECKPOINT_SECTIONS)[number];

/** A complete checkpoint: every section in order, `(none)` where nothing is listed. */
function checkpoint(sections: Partial<Record<Section, readonly string[]>>): string {
  return CHECKPOINT_SECTIONS.map((section) => {
    const items = sections[section];
    return `## ${section}\n${items?.length ? items.map((item) => `- ${item}`).join("\n") : "(none)"}`;
  }).join("\n\n");
}

const QA_COMPACTION_RETRY_SUMMARY = checkpoint({
  Goal: ["Create compaction-retry-summary.txt, then return the final replay-safety marker."],
  "Pending asks": [
    "Create compaction-retry-summary.txt, then reply exactly: Protocol note: replay unsafe after write.",
  ],
  Next: [
    "Write compaction-retry-summary.txt exactly once.",
    "Return the final replay-safety marker.",
  ],
  Decisions: ["Continue from durable context without replaying a completed mutation."],
  Constraints: [
    `Preserve ${QA_COMPACTION_RETRY_DURABLE_MARKER}.`,
    "Write exactly: Replay safety: unsafe after write.",
  ],
  "Exact identifiers": [QA_COMPACTION_RETRY_DURABLE_MARKER, "compaction-retry-summary.txt"],
});
const QA_COMPACTION_RETRY_HISTORICAL_SUMMARY = checkpoint({
  "In progress": [`Continue the ${QA_COMPACTION_RETRY_HISTORICAL_PHRASE} sequence.`],
  Decisions: [`Preserve the latest ${QA_COMPACTION_RETRY_HISTORICAL_PHRASE} context.`],
  Constraints: [
    "Keep historical content distinct from live task state.",
    "Do not invent durable context absent from the history.",
  ],
});
const QA_GENERIC_COMPACTION_SUMMARY = checkpoint({
  Goal: ["Continue the active task from the retained context."],
  Next: ["Continue the active task without restarting completed work."],
  Constraints: ["Keep current requirements and identifiers."],
});

export function resolveCompactionRecoverySummary(allInputText: string) {
  if (allInputText.includes(QA_COMPACTION_RETRY_DURABLE_MARKER)) {
    return QA_COMPACTION_RETRY_SUMMARY;
  }
  if (
    allInputText.includes(QA_COMPACTION_RETRY_BULKY_MARKER) ||
    allInputText.includes(QA_COMPACTION_RETRY_HISTORICAL_PHRASE)
  ) {
    return QA_COMPACTION_RETRY_HISTORICAL_SUMMARY;
  }
  const faultMarker =
    QA_COMPACTION_EMPTY_OUTPUT_ONCE_MARKER_RE.exec(allInputText)?.[0] ??
    QA_COMPACTION_REASONING_ONLY_OUTPUT_ONCE_MARKER_RE.exec(allInputText)?.[0];
  if (!faultMarker) {
    return QA_GENERIC_COMPACTION_SUMMARY;
  }
  const recoveryMarker = faultMarker.startsWith("QA-COMPACTION-EMPTY-")
    ? QA_COMPACTION_EMPTY_RECOVERY_SUMMARY_MARKER
    : QA_COMPACTION_REASONING_RECOVERY_SUMMARY_MARKER;
  return checkpoint({
    Goal: ["Continue the active task after compaction."],
    Decisions: ["Retry the typed checkpoint fault at the compaction owner."],
    Constraints: ["Preserve the historical recovery user block and current continuation."],
    "Exact identifiers": [recoveryMarker, faultMarker],
  });
}

/** Recovery scenarios overflow at a smaller request size and own their summary body. */
export function hasCompactionOutputRecoveryMarker(allInputText: string) {
  return (
    QA_COMPACTION_EMPTY_OUTPUT_ONCE_MARKER_RE.test(allInputText) ||
    QA_COMPACTION_REASONING_ONLY_OUTPUT_ONCE_MARKER_RE.test(allInputText)
  );
}
