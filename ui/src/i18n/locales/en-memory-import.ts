import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

// Memory views register their English fallback when loaded, keeping this copy off startup.
const enMemoryImport = {
  memoryImport: {
    unknownCollection: "Memory collection",
    claudeCode: "Claude Code",
    fileCountOne: "{count} file",
    fileCount: "{count} files",
    alreadyImported: "Conflicts: {count}",
    ready: "Ready",
    existing: "Conflict",
    destinationExists: "An item with this name already exists at the destination.",
    destinationNotFile: "Something else with this name is already there and can't be replaced.",
    importComplete: "Import complete",
    importIncomplete: "Import incomplete",
    importedCount: "{count} files imported",
    importedWithIssues: "{migrated} imported · {errors} failed · {conflicts} conflicts",
    reportSaved: "report saved",
    recoveryFile: "Recovery file",
    recoveryJournal: "Recovery journal",
    itemBackup: "Item backup",
    codexDescription: "Consolidated Codex memory files.",
    claudeDescription: "Claude Code per-project auto-memory files.",
    providerFallback: "Import agent memory into this agent workspace.",
    reviewFiles: "Review files",
    notFound: "Not found",
    noMemoryFound: "No memory to import yet on this computer.",
    source: "Source",
    destination: "Destination",
    selectedCount: "{count} selected",
    selectAtLeastOne: "Select at least one file",
    importSelected: "Import selected",
    confirmTitle: "Import from {provider}?",
    confirmDescription: "Copy {count} selected memory files into this agent workspace.",
    confirmReplace:
      "Existing destination files will be backed up in the migration report before replacement.",
    confirmBackup: "OpenClaw creates a verified pre-import backup before copying memory.",
    confirmImport: "Import memory",
    disconnected: "Reconnect to import memory.",
    adminRequired: "You need admin access to import memory.",
    loadFailed: "Couldn’t load memory imports. Try again.",
    importFailed: "Couldn’t import memory. Try again.",
    backfillFailed: "Couldn’t import session memory. Try again.",
    errorDetailsUnavailable: "No error details available.",
    backfillNotAdvancing: "The import stopped making progress. Try again.",
    backfillIncomplete: "Some sessions still need to be imported. Try again.",
    actionToast: {
      importForbidden: "You don’t have permission to import memory.",
      rollbackForbidden: "You don’t have permission to roll back session memory.",
      checkAccess: "Ask a Gateway admin to check your access.",
      importRejected: "The Gateway rejected the memory import request.",
      reviewImportPlan:
        "Cancel, choose Refresh, and review the destination agent and selected files.",
      importUnconfirmed: "Couldn’t confirm the memory import.",
      checkImportDestination:
        "Check the destination workspace or migration report before starting another import.",
      backfillRejected: "The Gateway rejected the session memory import request.",
      reviewBackfillRange: "Review the destination agent and session date range.",
      backfillStopped: "Session memory import stopped.",
      backfillPartialAccess:
        "Earlier batches were processed. Ask a Gateway admin to check your access.",
      backfillPartialReview:
        "Earlier batches were processed. Review the destination agent and session date range.",
      backfillStalled: "Session memory import stopped making progress.",
      backfillCompletionUnverified: "Couldn’t verify that the session memory import finished.",
      backfillUnconfirmed: "Couldn’t confirm the session memory import.",
      rollbackRejected: "The Gateway rejected the session memory rollback request.",
      reviewRollbackAgent: "Cancel, choose Refresh, and review the destination agent.",
      rollbackUnconfirmed: "Couldn’t confirm the session memory rollback.",
      checkShortTermMemory: "Check this agent’s short-term memory before making more changes.",
    },
    title: "Import agent memory",
    subtitle:
      "Review Codex consolidated memory and Claude Code auto-memory before copying it into OpenClaw.",
    agent: "Destination agent",
    chooseAgent: "Choose an agent",
    replaceExisting: "Replace existing files",
    replaceHint: "Existing destination files are backed up before replacement.",
    backfill: {
      title: "From past sessions",
      subtitle:
        "Import messages into short-term memory. Dreaming can keep useful details in long-term memory.",
      dateRange: "Session date range",
      dateRangeHint: "Leave both dates blank to scan the full available range.",
      from: "From",
      to: "To",
      actions: "Backfill",
      preview: "Preview",
      previewing: "Previewing…",
      apply: "Apply",
      applying: "Applying…",
      rollback: "Rollback",
      previewSummary: "Candidates: {candidates} · Days: {days}",
      previewTruncated:
        "This preview shows the first bounded batch. Apply continues through the remaining candidates.",
      candidateCount: "Candidates: {count}",
      legacyMatches:
        "OpenClaw left out some messages to avoid duplicates. It couldn’t tell whether they’d already been imported.",
      noCandidates: "No new trusted session candidates were found.",
      progress: "Processed {days} days · {staged} added to short-term memory",
      processedCandidates: "{count} session candidates processed",
      processedDayCountOne: "{count} day processed",
      processedDayCount: "{count} days processed",
      complete: "Added to short-term memory: {count}",
      rollbackConfirmTitle: "Rollback session backfill?",
      rollbackConfirmDescription:
        "Remove diary entries that session or REM backfill added to DREAMS.md in this workspace. Also remove memories staged only by these backfills.",
      rollbackWarning:
        "Session backfill cursors are rewound, so the same candidates can be staged again.",
      rollbackComplete: "Session backfill rolled back",
      rollbackCounts: "{diary} diary entries and {staged} staged entries removed",
      unavailable: "Importing from past sessions isn’t available on this Gateway.",
    },
  },
} satisfies TranslationMap;

export const registerMemoryImportEnglish = Object.assign(
  () => {
    en.memoryImport = enMemoryImport.memoryImport;
  },
  { catalog: enMemoryImport },
);
