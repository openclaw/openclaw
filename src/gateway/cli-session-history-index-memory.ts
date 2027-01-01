import { ChatTurnVisibility } from "./chat-turn-visibility.js";
import {
  orderCliHistoryRows,
  createCliHistoryRow,
  DEDUPE_TIMESTAMP_WINDOW_MS,
  RESERVED_FOR_MEDIA_MATCH,
  mergeCliHistoryRow,
  type CliHistoryIndex,
  type CliHistoryMergeStore,
  type HistoryMatch,
  type HistoryRow,
  type HistoryTextMatch,
  type HistoryTextMatchTime,
} from "./cli-session-history-index-policy.js";
import {
  decodeIndexedHistoryText,
  noteImportedCliCoverage,
  selectCliAggregateCoverage,
  toCliCoverageUserTurn,
  toLocalCoverageUsers,
} from "./cli-session-history-index.coverage.js";
import {
  cliAssistantAggregateOwnsCanonicalAttachments,
  createCliAssistantCoverage,
  isNativeToolResultMessage,
  readStoppedPartialText,
  readStoppedRunId,
} from "./cli-session-history.merge-aggregates.js";

function addToGroup(groups: Map<string, HistoryRow[]>, key: string, row: HistoryRow): void {
  const group = groups.get(key);
  if (group) {
    group.push(row);
  } else {
    groups.set(key, [row]);
  }
}

export class MemoryCliSessionHistoryIndex implements CliHistoryIndex {
  private readonly messages = new Map<number, HistoryRow>();
  private readonly imports: HistoryRow[] = [];
  private order: HistoryRow[] = [];
  private readonly messageOrdinals = new Map<string, number>();
  private readonly nativeTurns = new ChatTurnVisibility();
  private readonly localRuns = new ChatTurnVisibility();
  private readonly coverage = createCliAssistantCoverage();
  private readonly coverageSegments: Array<{ import_id: number; turn: number }> = [];
  private readonly nativeToolResultImports = new Set<number>();
  private readonly stoppedTexts = new Map<number, string>();
  private readonly stoppedRunIds = new Map<number, string>();
  private uncoveredTexts: ReadonlyMap<number, string> = new Map();
  private nextLocal = 0;
  count = 0;
  readonly fileBytes = 0;

  appendLocal(messages: readonly { message: unknown; seq: number }[]): void {
    for (const { message, seq } of messages) {
      this.localRuns.observeRun(message);
      const id = seq - 1;
      this.nextLocal = Math.max(this.nextLocal, id + 1);
      if (!this.messages.has(id)) {
        this.messages.set(id, createCliHistoryRow(message, id, seq));
        const stoppedText = readStoppedPartialText(message);
        if (stoppedText !== undefined && !cliAssistantAggregateOwnsCanonicalAttachments(message)) {
          this.stoppedTexts.set(id, stoppedText);
          const runId = readStoppedRunId(message);
          if (runId) {
            this.stoppedRunIds.set(id, runId);
          }
        }
      }
    }
  }

  appendImported(message: unknown): void {
    this.nativeTurns.observeNative(message);
    if (isNativeToolResultMessage(message)) {
      this.nativeToolResultImports.add(this.imports.length);
    }
    this.imports.push(createCliHistoryRow(message, this.imports.length));
  }

  finish(covered?: ReadonlyMap<number, number>): void {
    const external = new Map<string, HistoryRow>();
    const media = new Map<string, HistoryRow[]>();
    const textGroups = new Map<string, HistoryRow[]>();
    const floors = new Map<string, number>();
    const key = (role: string | null, text: string) => JSON.stringify([role ?? "", text]);
    const registerExternal = (row: HistoryRow) => {
      if (row.external_key && (external.get(row.external_key)?.id ?? -1) < row.id) {
        external.set(row.external_key, row);
      }
    };
    this.order = [...this.messages.values()].toSorted((a, b) => a.id - b.id);
    for (const row of this.order) {
      registerExternal(row);
      if (row.media_key) {
        addToGroup(media, row.media_key, row);
      }
      if (row.text && row.role) {
        addToGroup(textGroups, key(row.role, row.text), row);
      }
    }
    for (const row of this.imports) {
      const match = row.external_key ? external.get(row.external_key) : undefined;
      if (match) {
        match.consumed = 1;
      }
      if (row.media_key) {
        for (const local of media.get(row.media_key) ?? []) {
          if (local.consumed === 0) {
            local.consumed = RESERVED_FOR_MEDIA_MATCH;
          }
        }
      }
    }
    const textMatchers = (withIdentity: boolean) => {
      const create = (time: HistoryTextMatchTime) => (params: HistoryTextMatch) => {
        const candidates = textGroups.get(key(params.role, params.text)) ?? [];
        let start = 0;
        let end = candidates.length;
        while (start < end) {
          const middle = (start + end) >>> 1;
          if (candidates[middle]!.id < params.floor) {
            start = middle + 1;
          } else {
            end = middle;
          }
        }
        for (let index = start; index < candidates.length; index++) {
          const row = candidates[index]!;
          if (row.consumed || (withIdentity && row.external_key !== null)) {
            continue;
          }
          if (time === "missing" && row.timestamp !== null) {
            continue;
          }
          const matchTime = time === "recorded" ? row.record_timestamp : row.timestamp;
          if (
            (time === "window" || time === "recorded") &&
            (matchTime === null ||
              Math.abs(matchTime - (params.timestamp ?? 0)) > DEDUPE_TIMESTAMP_WINDOW_MS)
          ) {
            continue;
          }
          return row;
        }
        return undefined;
      };
      return {
        any: create("any"),
        window: create("window"),
        recorded: create("recorded"),
        missing: create("missing"),
      };
    };
    const hasStopped = this.stoppedTexts.size > 0;
    const localUsers = this.order.filter((row) => row.role === "user");
    if (hasStopped) {
      this.coverage.setLocalUsers(
        toLocalCoverageUsers(localUsers.filter((row) => row.consumed !== 1)),
      );
    }
    const noteCoverage = (
      imported: Omit<HistoryRow, "payload">,
      match?: HistoryMatch,
      byIdentity = false,
      byRecordTime = false,
    ) => {
      const turn = noteImportedCliCoverage(this.coverage, imported, {
        match,
        byIdentity,
        byRecordTime,
        toolResult: this.nativeToolResultImports.has(imported.id),
      });
      if (turn !== undefined) {
        this.coverageSegments.push({ import_id: imported.id, turn });
      }
    };
    const store: CliHistoryMergeStore = {
      nativeTurns: this.nativeTurns,
      localRuns: this.localRuns,
      matchExternal: (identity) => external.get(identity),
      matchMedia: (identity) =>
        media.get(identity)?.find((row) => row.consumed === RESERVED_FOR_MEDIA_MATCH),
      matchers: { withIdentity: textMatchers(true), withoutIdentity: textMatchers(false) },
      minimumOrder: (role, text) => floors.get(key(role, text)) ?? 0,
      advanceOrderFloor: ({ role, text, minimumOrder }) => {
        const identity = key(role, text);
        floors.set(identity, Math.max(floors.get(identity) ?? 0, minimumOrder));
      },
      consume: (match) => {
        const row = this.messages.get(match.id)!;
        Object.assign(row, match, { consumed: 1 });
        registerExternal(row);
      },
      onMatch: hasStopped ? noteCoverage : undefined,
    };
    let expanded = false;
    for (const imported of this.imports) {
      if (!mergeCliHistoryRow(imported, store, covered?.get(imported.id))) {
        if (hasStopped) {
          noteCoverage(imported);
        }
        const row = {
          ...imported,
          id: this.nextLocal++,
          payload: null,
          import_ref: imported.id,
          consumed: 1,
        };
        this.messages.set(row.id, row);
        this.order.push(row);
        registerExternal(row);
        expanded = true;
      }
    }
    this.coverage.release();
    if (hasStopped) {
      const readTexts =
        (read: (id: number) => HistoryRow | undefined) => (ids: readonly number[]) =>
          new Map(
            ids.flatMap((id) => {
              const text = decodeIndexedHistoryText(read(id)?.text ?? null);
              return text ? [[id, text] as const] : [];
            }),
          );
      const coverageResult = selectCliAggregateCoverage({
        userTurns: localUsers.map(toCliCoverageUserTurn),
        aggregateIds: [...this.stoppedTexts.keys()],
        aggregateRunIds: this.stoppedRunIds,
        segments: this.coverageSegments,
        readStoppedTexts: (ids) =>
          new Map(
            ids.flatMap((id) => {
              const text = this.stoppedTexts.get(id);
              return text === undefined ? [] : [[id, text] as const];
            }),
          ),
        readAggregateTexts: readTexts((id) => this.messages.get(id)),
        readSegmentTexts: readTexts((id) => this.imports[id]),
      });
      this.uncoveredTexts = coverageResult.uncovered;
      if (coverageResult.omittedSegments.size > 0) {
        this.order = this.order.filter(
          (row) => row.import_ref === null || !coverageResult.omittedSegments.has(row.import_ref),
        );
      }
      for (const id of this.stoppedTexts.keys()) {
        const row = this.messages.get(id);
        if (row) {
          row.text = null;
          row.drift_text = null;
        }
      }
      this.stoppedTexts.clear();
      this.stoppedRunIds.clear();
    }
    if (expanded) {
      this.order = orderCliHistoryRows(this.order);
    }
    this.order.forEach((row, ordinal) => {
      row.ordinal = ordinal;
      if (row.message_id && !this.messageOrdinals.has(row.message_id)) {
        this.messageOrdinals.set(row.message_id, ordinal);
      }
    });
    this.count = this.order.length;
  }

  get importedCount(): number {
    return this.imports.length;
  }

  rows(start: number, end: number) {
    return this.order
      .slice(Math.max(0, start), Math.max(0, end))
      .map(({ id, local_seq, metadata, ordinal, bytes }) => ({
        id,
        local_seq,
        metadata,
        ordinal,
        bytes,
      }));
  }

  message(id: number): unknown {
    const reference = this.messages.get(id)?.import_ref;
    const payload = reference == null ? undefined : this.imports[reference]?.payload;
    return payload ? JSON.parse(payload) : undefined;
  }

  uncoveredText(id: number): string | undefined {
    return this.uncoveredTexts.get(id);
  }

  localOrdinal(seq: number): number | undefined {
    const row = this.messages.get(seq - 1);
    return row?.local_seq === seq ? (row.ordinal ?? undefined) : undefined;
  }

  ordinal(messageId: string): number | undefined {
    return this.messageOrdinals.get(JSON.stringify(messageId));
  }

  close(): void {
    this.coverage.release();
    this.stoppedTexts.clear();
    this.stoppedRunIds.clear();
    this.uncoveredTexts = new Map();
    this.messages.clear();
    this.imports.length = 0;
    this.order.length = 0;
    this.messageOrdinals.clear();
  }
}
