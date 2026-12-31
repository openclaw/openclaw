import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { selectResetKeptEntries } from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { isTranscriptArtifactProvider } from "../../../packages/agent-core/src/harness/session/transcript-model.js";
import type { SessionActorHotState } from "./session-actor-state.types.js";
import {
  fitBackgroundResultDependencies,
  reportUnavailableBackgroundResult,
} from "./session-background-result-dependencies.js";
import {
  normalizeBoundedContextLimits,
  selectBoundedContextNavigation,
  selectBoundedContextRows,
} from "./session-bounded-context-selection.js";
import { collectCacheTtlProjectionPrefix } from "./session-cache-ttl-prefix-values.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import type {
  PreparedSessionTranscriptHydration,
  SessionTranscriptContextSelection,
} from "./session-history-read.types.js";
import { projectSessionModelContextNavigation } from "./session-model-context-navigation.js";
import {
  shouldProjectActiveEvent,
  transcriptEventContextEligibility,
} from "./session-transcript-projection-append.js";
import {
  scanSessionTranscriptTree,
  selectSessionTranscriptTreePathNodes,
} from "./transcript-tree.js";

export type SessionActorTranscriptRow = { rawSeq: number; event: unknown; serializedBytes: number };

export function readSessionActorBoundedHistory(
  state: { hot: SessionActorHotState; events: SessionActorTranscriptRow[] },
  limits: SessionTranscriptContextSelection,
): Extract<PreparedSessionTranscriptHydration, { kind: "bounded" }> {
  const version = { ...state.hot.transcript.version };
  const boundedLimits = normalizeBoundedContextLimits(limits);
  const navigation = scanSessionTranscriptTree(state.events.map((row) => row.event));
  const active = selectSessionTranscriptTreePathNodes(navigation, navigation.leafId)
    .filter((node) => shouldProjectActiveEvent(node.entry))
    .map((node, activePosition) => {
      const row = state.events[node.index]!;
      const event = row.event;
      return {
        seq: row.rawSeq,
        event,
        node,
        activePosition,
        serialized_bytes: row.serializedBytes,
        prompt_checkpoint:
          isRecord(event) &&
          event.type === "custom" &&
          event.customType === "openclaw.system-prompt" &&
          !(isRecord(event.data) && event.data.restart === true),
      };
    });
  const header = state.events.find((row) => isRecord(row.event) && row.event.type === "session");
  const headerBytes = header ? header.serializedBytes : 0;
  const boundaries = active.filter(
    ({ event }) => isRecord(event) && (event.type === "reset" || event.type === "compaction"),
  );
  const boundary = boundaries.at(-1);
  const boundaryEvent = !boundedLimits && boundary?.event;
  const firstKept = isRecord(boundaryEvent)
    ? active.find((row) => row.node.id === boundaryEvent.firstKeptEntryId)
    : undefined;
  const contextStart =
    firstKept && boundary && firstKept.activePosition < boundary.activePosition
      ? firstKept.activePosition
      : (boundary?.activePosition ?? 0);
  const resetKept =
    boundary && isRecord(boundaryEvent) && boundaryEvent.type === "reset"
      ? new Set<unknown>(
          selectResetKeptEntries(
            active
              .slice(contextStart, boundary.activePosition)
              .flatMap(({ event }) => (isIndexedSessionEntry(event) ? [event] : [])),
          ),
        )
      : undefined;
  const retained = new Set(
    boundedLimits && state.hot.transcript.modelContext.kind === "resident"
      ? state.hot.transcript.modelContext.entries.map((entry) => entry.rawSeq)
      : [],
  );
  const eligible = active.filter((row) => {
    if (!boundedLimits && boundary && row.activePosition < boundary.activePosition) {
      return resetKept
        ? resetKept.has(row.event)
        : row.activePosition >= contextStart && transcriptEventContextEligibility(row.event) === 1;
    }
    return transcriptEventContextEligibility(row.event) === 1 || retained.has(row.seq);
  });
  const selection = selectBoundedContextRows(
    eligible.toReversed(),
    headerBytes,
    boundedLimits,
    boundary && { serialized_bytes: boundary.serialized_bytes, matches: (row) => row === boundary },
  );
  const { selectedRows, skippedRows, boundaryReserved } = selection;
  let { truncated } = selection;
  const selectedNewestFirst = selectedRows.slice();
  let injected: typeof boundary;
  if (boundary && !selectedRows.includes(boundary)) {
    if (!boundedLimits || boundaryReserved) {
      injected = boundary;
      selectedNewestFirst.push(boundary);
    } else {
      truncated = true;
    }
  }
  const settings = boundedLimits
    ? [
        active.findLast(({ event }) => isRecord(event) && event.type === "thinking_level_change"),
        active.findLast(
          ({ event }) =>
            isRecord(event) &&
            event.type === "model_change" &&
            !isTranscriptArtifactProvider(event.provider),
        ),
      ].flatMap((row) => (row ? [row] : []))
    : [];
  const detachedSettings = new Set(settings.filter((row) => !selectedRows.includes(row)));
  const fitted = fitBackgroundResultDependencies(
    selectedNewestFirst,
    active,
    headerBytes,
    boundedLimits?.maxBytes,
    boundaryReserved ? boundary?.seq : undefined,
    settings,
  );
  reportUnavailableBackgroundResult(fitted.unavailableResultId);
  const { rows, serializedBytes } = fitted;
  const retainedRows = new Set(rows);
  const omittedPosition = selectedRows.reduce(
    (newest, row) => (retainedRows.has(row) ? newest : Math.max(newest, row.activePosition)),
    selection.omittedRow === undefined
      ? -1
      : selection.omittedRow.activePosition - Number(retainedRows.has(selection.omittedRow)),
  );
  const omittedAfterBoundary = boundary && omittedPosition > boundary.activePosition;
  truncated ||= fitted.truncated;
  if (injected && !rows.includes(injected)) {
    injected = undefined;
  }
  const parents = new Map(
    rows.map((row) => [row.node.id, active[row.activePosition - 1]?.node.id ?? null]),
  );
  const retention = selectBoundedContextNavigation(rows, {
    parents,
    leafId: navigation.leafId,
    injected: injected?.event,
    firstBackgroundId: fitted.firstBackgroundId,
    headerOffset: header ? 1 : 0,
    omittedPosition,
    detached: (row) => detachedSettings.has(row),
    firstPositions: (ids) => {
      const positions = new Map<string, number>();
      for (const { node, activePosition } of active) {
        if (ids.has(node.id) && !positions.has(node.id)) {
          positions.set(node.id, activePosition);
          if (positions.size === ids.size) {
            break;
          }
        }
      }
      return positions;
    },
  });
  const firstSelected = selectedRows.findLast((row) => rows.includes(row));
  const anchors = [
    ...(injected && isRecord(injected.event) && injected.event.type === "compaction"
      ? [injected]
      : []),
    ...(firstSelected ? [firstSelected] : []),
  ];
  const cacheTtlProjectionPrefixes = anchors.flatMap((anchor) => {
    const prefix = collectCacheTtlProjectionPrefix(
      { id: anchor.node.id, entry: anchor.event },
      active
        .slice(0, anchor.activePosition)
        .toReversed()
        .map((row) => row.event),
    );
    return prefix ? [prefix] : [];
  });
  return {
    kind: "bounded",
    snapshot: {
      version,
      activeLeafEntryId: navigation.leafId,
      ...retention,
      parents,
      persistedSuffixStartSeq: rows[0]?.seq ?? (header ? header.rawSeq + 1 : 0),
      boundaryCount: boundaries.length,
      events: [...(header ? [header.event] : []), ...rows.map((row) => row.event)],
      cacheTtlProjectionPrefixes,
      serializedBytes,
      totalEvents: active.length,
      transcriptMutationAt: version.updatedAt,
      truncated,
      ...(omittedAfterBoundary ? { omittedAfterBoundary: true as const } : {}),
      ...(!truncated && selectedRows.length + skippedRows.length === active.length
        ? { completeActivePath: true }
        : {}),
      ...(skippedRows.length > 0
        ? {
            skippedPromptCheckpoints: skippedRows.flatMap(({ seq: rawSeq, event }) =>
              isIndexedSessionEntry(event)
                ? [{ rawSeq, event: projectSessionModelContextNavigation(event) }]
                : [],
            ),
          }
        : {}),
    },
  };
}
