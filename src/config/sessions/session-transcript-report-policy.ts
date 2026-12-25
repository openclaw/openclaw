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
  private readonly linearCustomBranch: boolean;

  constructor(
    rows: Iterable<{ seq: number; facts: SessionTranscriptReportFacts; event?: unknown }>,
    purpose: "report" | "custom-branch" = "report",
  ) {
    super();
    let linear = purpose === "custom-branch";
    let entries = 0;
    for (const { seq, facts, event } of rows) {
      switch (facts.kind) {
        case "canonical": {
          // Custom branch replay uses only the ancestry, entry type and sequence.
          // Labels still need their target to resolve orphaned entries.
          if (purpose === "custom-branch" && facts.entry.type !== "label") {
            const { id, parentId, type, appendMode } = facts.entry;
            if (linear) {
              linear =
                facts.hasParentId &&
                parentId === this.leafId &&
                appendMode !== "side" &&
                type !== "reset";
              entries++;
            }
            this.appendCanonicalNavigationEntry(
              { id, parentId: parentId ?? null, type, appendMode, seq },
              facts.hasParentId,
            );
            break;
          }
          linear = false;
          const customRunId =
            facts.entry.type === "custom_message" ? readCustomReportRunId(event) : undefined;
          this.appendCanonicalNavigationEntry(
            {
              ...facts.entry,
              parentId: facts.entry.parentId ?? null,
              seq,
              ...(customRunId === undefined ? {} : { customRunId }),
            },
            facts.hasParentId,
          );
          break;
        }
        case "leaf":
          linear = false;
          this.appendOpaqueNavigationRecord({ ...facts.entry, type: "leaf" });
          break;
        case "link":
          linear = false;
          this.appendOpaqueNavigationRecord(facts);
          break;
        case "ignored":
          break;
      }
    }
    this.finishNavigation();
    // A later entry with the same ID replaces its predecessor, even on a linked path.
    this.linearCustomBranch = linear && entries === this.byId.size;
  }

  isLinearCustomBranchTip(leafEntryId: string | null): boolean {
    return this.linearCustomBranch && leafEntryId !== null && leafEntryId === this.leafId;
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

export function readCustomReportRunId(event: unknown): string | undefined {
  const runId = asOptionalRecord(asOptionalRecord(event)?.details)?.runId;
  return typeof runId === "string" ? runId : undefined;
}

export function findLatestCustomReport(
  newestFirst: Iterable<Pick<ReportNavigationEntry, "seq" | "customType" | "customRunId">>,
  readEvent: (seq: number) => Record<string, unknown> | undefined,
  selection: Extract<TranscriptReportSelection, { kind: "custom" }>,
): { seq: number; report: CustomMessageReport } | undefined {
  for (const { seq, customType, customRunId } of newestFirst) {
    if (
      customType === undefined ||
      !selection.customTypes.includes(customType) ||
      (selection.customRunId !== undefined &&
        customRunId !== undefined &&
        customRunId !== selection.customRunId)
    ) {
      continue;
    }
    const record = readEvent(seq);
    if (
      record &&
      (selection.customRunId === undefined ||
        readCustomReportRunId(record) === selection.customRunId)
    ) {
      return { seq, report: { customType, content: record.content, details: record.details } };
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
        ? findLatestCustomReport(
            branch.path.filter((entry) => entry.type === "custom_message").toReversed(),
            readEvent,
            selection,
          )?.report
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
