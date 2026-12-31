import {
  prepareCompactionEntries,
  type CompactionMessageProjection,
} from "../../../packages/agent-core/src/harness/compaction/compaction-preparation.js";
import type {
  CompactionPreparation,
  CompactionSettings,
} from "../../../packages/agent-core/src/harness/compaction/compaction.js";
import type { CompactionError, Result } from "../../../packages/agent-core/src/harness/types.js";
import { createBackgroundResultReporter } from "../../config/sessions/session-background-result-dependencies.js";
import type { SessionEntry } from "./session-manager.js";

type ManualCompactionPreflight<P = CompactionPreparation> =
  | { compactable: true; preparation: P }
  | { compactable: false; reason: "Already compacted" | "Nothing to compact (session too small)" };

export function preflightManualSessionCompaction(
  pathEntries: SessionEntry[],
  settings: CompactionSettings,
  onMessageProjection?: CompactionMessageProjection,
): ManualCompactionPreflight {
  const onUnavailableResult = createBackgroundResultReporter();
  return preflightManualCompactionPreparation(
    settings,
    pathEntries.at(-1)?.type,
    (selectedSettings) =>
      prepareCompactionEntries(
        pathEntries,
        selectedSettings,
        undefined,
        undefined,
        onMessageProjection,
        onUnavailableResult,
      ),
  );
}

export function preflightManualCompactionPreparation<P>(
  settings: CompactionSettings,
  lastEntryType: string | undefined,
  prepare: (settings: CompactionSettings) => Result<P | undefined, CompactionError>,
): ManualCompactionPreflight<P> {
  let result = prepare(settings);
  if (result.ok && !result.value) {
    result = prepare({ ...settings, keepRecentTokens: 0 });
  }
  if (!result.ok) {
    throw result.error;
  }
  const preparation = result.value;
  if (preparation) {
    return { compactable: true, preparation };
  }
  return {
    compactable: false,
    reason:
      lastEntryType === "compaction"
        ? "Already compacted"
        : "Nothing to compact (session too small)",
  };
}
