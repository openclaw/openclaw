import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CustomMessageEntry } from "../../agents/sessions/session-manager-types.js";
import {
  readSessionTranscriptFailureRunId,
  readSessionTranscriptRunId,
  resolveTerminalAssistantTranscriptRunId,
} from "../../sessions/transcript-events.js";
import { projectAssistantDisplayContent } from "../../shared/assistant-display-content.js";
import { extractAssistantPhaseText } from "../../shared/chat-message-content.js";
import {
  readSavedTaskResults,
  resolveSavedTaskRecovery,
} from "../../shared/subagent-saved-results.js";
import {
  isOpenClawMessageToolMirrorAssistantMessage,
  isTranscriptOnlyOpenClawAssistantMessage,
} from "../../shared/transcript-only-openclaw-assistant.js";
import type { TranscriptMessageAppendResult } from "./session-accessor.sqlite-contract.js";
import type {
  CustomMessageReport,
  PreparedTranscriptReport,
  TranscriptReportSelection,
} from "./session-accessor.sqlite-transcript-reports.types.js";
import { SessionEntryNavigation, type SessionNavigationEntry } from "./session-entry-navigation.js";
import type { SessionTranscriptReportFacts } from "./session-transcript-report-facts.js";

export function isContextExcludedForeignFailureReceipt(
  entry: CustomMessageEntry,
  runId: string,
): boolean {
  const failedRunId =
    entry.excludeFromContext === true
      ? readSessionTranscriptFailureRunId(entry, { exact: true })
      : undefined;
  return failedRunId !== undefined && failedRunId !== runId;
}

export function assistantReportUpdate(
  append: TranscriptMessageAppendResult<unknown> | undefined,
  lifecycleRevision: string | undefined,
) {
  return append?.appended
    ? {
        messageId: append.messageId,
        messageSeq: append.anchor ? append.anchor.activeMessagePosition + 1 : undefined,
        lifecycleRevision,
      }
    : undefined;
}

type ReportNavigationEntry = SessionNavigationEntry & {
  seq: number;
  customType?: string;
  customRunId?: string;
  assistantResponseId?: string;
  assistantRunId?: string;
};

export class TranscriptReportNavigation extends SessionEntryNavigation<ReportNavigationEntry> {
  constructor(
    rows: Iterable<{ seq: number; facts: SessionTranscriptReportFacts; event?: unknown }>,
    purpose: "report" | "custom-branch" = "report",
  ) {
    super();
    for (const { seq, facts, event } of rows) {
      switch (facts.kind) {
        case "canonical": {
          // Custom branch replay uses only the ancestry, entry type and sequence.
          // Labels still need their target to resolve orphaned entries.
          if (purpose === "custom-branch" && facts.entry.type !== "label") {
            const { id, parentId, type, appendMode } = facts.entry;
            this.appendCanonicalNavigationEntry(
              { id, parentId: parentId ?? null, type, appendMode, seq },
              facts.hasParentId,
            );
            break;
          }
          const customRunId =
            facts.entry.type === "custom_message"
              ? asOptionalRecord(asOptionalRecord(event)?.details)?.runId
              : undefined;
          this.appendCanonicalNavigationEntry(
            {
              ...facts.entry,
              parentId: facts.entry.parentId ?? null,
              seq,
              ...(typeof customRunId === "string" ? { customRunId } : {}),
            },
            facts.hasParentId,
          );
          break;
        }
        case "leaf":
          this.appendOpaqueNavigationRecord({ ...facts.entry, type: "leaf" });
          break;
        case "link":
          this.appendOpaqueNavigationRecord(facts);
          break;
        case "ignored":
          break;
      }
    }
    this.finishNavigation();
  }

  facts() {
    return { appendParentId: this.appendParentId, path: this.getBranch() };
  }

  customBranchSequences(
    leafEntryId: string | null,
    candidates?: ReadonlySet<number>,
  ): Iterable<number> | undefined {
    if (leafEntryId === null) {
      return [];
    }
    if (!this.byId.has(leafEntryId)) {
      return undefined;
    }
    return this.projectBranch(leafEntryId, (entry) =>
      entry.type === "custom" && (!candidates || candidates.has(entry.seq)) ? entry.seq : undefined,
    );
  }

  readCustomBranch(
    leafEntryId: string | null,
    customType: string,
    readEvent: (seq: number) => Record<string, unknown> | undefined,
  ): Iterable<Record<string, unknown>> | undefined {
    if (leafEntryId === null) {
      return [];
    }
    const sequences = this.customBranchSequences(leafEntryId);
    if (!sequences) {
      return undefined;
    }
    return (function* () {
      for (const seq of sequences) {
        const event = readEvent(seq);
        if (event?.customType === customType) {
          yield event;
        }
      }
    })();
  }
}

function latestCustomReport(
  branch: ReturnType<TranscriptReportNavigation["facts"]>,
  readEvent: (seq: number) => Record<string, unknown> | undefined,
  selection: Extract<TranscriptReportSelection, { kind: "custom" }>,
): CustomMessageReport | undefined {
  for (const entry of branch.path.toReversed()) {
    if (
      entry.type !== "custom_message" ||
      entry.customType === undefined ||
      !selection.customTypes.includes(entry.customType) ||
      (selection.customRunId !== undefined &&
        entry.customRunId !== undefined &&
        entry.customRunId !== selection.customRunId)
    ) {
      continue;
    }
    const record = readEvent(entry.seq);
    if (
      record &&
      (selection.customRunId === undefined ||
        asOptionalRecord(record.details)?.runId === selection.customRunId)
    ) {
      const report =
        selection.customRunId !== undefined && entry.customType === "subagent-completion-notice"
          ? readSavedTaskResults(asOptionalRecord(record.details)?.savedResults)
          : undefined;
      function* laterMessages() {
        for (const later of branch.path) {
          if (later.seq <= entry.seq) {
            continue;
          }
          if (later.type === "message") {
            yield readEvent(later.seq)?.message;
          } else if (later.customType === "subagent-completion-notice") {
            yield readEvent(later.seq);
          }
        }
      }
      return {
        ...(report
          ? { recovery: resolveSavedTaskRecovery(report, entry.id, laterMessages()) }
          : {}),
        customType: entry.customType,
        content: record.content,
        details: record.details,
        ...(selection.customRunId !== undefined ? { entryId: entry.id } : {}),
      };
    }
  }
  return undefined;
}

export function selectTranscriptReport(
  branch: ReturnType<TranscriptReportNavigation["facts"]>,
  readEvent: (seq: number) => Record<string, unknown> | undefined,
  selection: TranscriptReportSelection,
): PreparedTranscriptReport {
  const suppressed =
    selection.kind === "assistant" &&
    branch.path.some((entry) => entry.assistantResponseId === selection.responseId);
  return {
    appendParentId: branch.appendParentId,
    suppressed,
    latest:
      selection.kind === "custom" && !suppressed
        ? latestCustomReport(branch, readEvent, selection)
        : undefined,
  };
}

export function hasSettledTranscriptAssistant(
  branch: ReturnType<TranscriptReportNavigation["facts"]>,
  readEvent: (seq: number) => Record<string, unknown> | undefined,
  runId: string,
): boolean {
  return branch.path.toReversed().some((candidate) => {
    if (candidate.assistantRunId !== runId) {
      return false;
    }
    const message = readEvent(candidate.seq)?.message;
    if (
      !isRecord(message) ||
      readSessionTranscriptRunId(message) !== runId ||
      resolveTerminalAssistantTranscriptRunId(message, runId) === undefined ||
      isOpenClawMessageToolMirrorAssistantMessage(message) ||
      isTranscriptOnlyOpenClawAssistantMessage(message)
    ) {
      return false;
    }
    const metadata = asOptionalRecord(message["__openclaw"]);
    return (
      !(metadata?.mirrorOrigin !== undefined && metadata.runTerminal !== true) &&
      Boolean(extractAssistantPhaseText(projectAssistantDisplayContent(message))?.trim())
    );
  });
}
