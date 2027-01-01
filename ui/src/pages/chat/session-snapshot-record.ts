import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  MAX_CHAT_THUMBNAILS,
  MAX_CHAT_THUMBNAIL_BYTES,
  avatarSourcesSchema,
  chatThumbnailWeight,
  rowDisplaySchema,
} from "../../lib/chat/row-display-facts.ts";
import {
  isChatTranscriptMetadata,
  isProgressCard,
  isMessageReactionSummary,
} from "../../lib/protocol-validators.generated/transcript.js";
import * as json from "../../lib/snapshot-json.ts";
import {
  chatHeaderSharingSnapshotSchema,
  chatHeaderViewersSnapshotSchema,
} from "./chat-header-viewers-snapshot.ts";
import { chatSessionStateSnapshotSchema } from "./chat-session-state-snapshot.ts";
import {
  loadChatHistoryStateValidator,
  prewarmedHistoryStateValidator,
} from "./chat-snapshot-prewarm.ts";
import { detailsSnapshotSchema } from "./session-details-snapshot-schema.ts";
import type { ChatSessionSnapshot } from "./session-message-cache.ts";
import { rememberLiveTerminalRun } from "./terminal-message-identity.ts";

function restoreLiveTerminalDispositions(messages: unknown[]): unknown[] {
  let restored: unknown[] | undefined;
  messages.forEach((message, index) => {
    const record = asOptionalRecord(message);
    const terminal = asOptionalRecord(record?.openclawLiveTerminal);
    const disposition = terminal?.disposition;
    if (
      !record ||
      typeof terminal?.runId !== "string" ||
      !terminal.runId ||
      (disposition !== "aborted" && disposition !== "error" && disposition !== "timeout")
    ) {
      return;
    }
    restored ??= [...messages];
    const { openclawLiveTerminal: _terminal, ...rest } = record;
    restored[index] = rememberLiveTerminalRun(rest, terminal.runId, disposition);
  });
  return restored ?? messages;
}

const completePaginationSchema = json.object(
  {
    completeSnapshot: json.optionalTrue,
    hasMore: json.literal(false),
    totalMessages: json.optionalNonnegative,
  },
  true,
);
const morePaginationSchema = json.object(
  {
    hasMore: json.literal(true),
    boundedTail: json.optionalTrue,
    nextOffset: json.optionalNonnegative,
    olderCursor: json.optional(json.nonemptyText),
    needsBoundary: json.optionalTrue,
    totalMessages: json.optionalNonnegative,
  },
  true,
);
const paginationSchema = {
  parse(value: unknown) {
    return asOptionalRecord(value)?.hasMore === true
      ? morePaginationSchema.parse(value)
      : completePaginationSchema.parse(value);
  },
};
const permissionModeSchema = json.enumeration(["read-only", "guarded", "workspace", "full"]);
const snapshotSchema = json.object(
  {
    sessionState: json.optional(chatSessionStateSnapshotSchema),
    details: detailsSnapshotSchema,
    headerViewers: json.optional(chatHeaderViewersSnapshotSchema),
    headerSharing: json.optional(json.nullable(chatHeaderSharingSnapshotSchema)),
    rowDisplay: json.optional(rowDisplaySchema),
    avatarSources: json.optional(avatarSourcesSchema),
    composer: json.optional(
      json.nullable(
        json.object({
          id: json.text,
          provider: json.text,
          name: json.text,
          reasoning: json.optionalBoolean,
          speed: json.optional(
            json.object({
              active: json.boolean,
              currentOverride: json.enumeration(["", "on", "off", "auto", "ultrafast"]),
              label: json.text,
              supported: json.boolean,
            }),
          ),
          thinkingLevel: json.optionalText,
          effectiveThinkingLevel: json.optionalText,
          thinkingDefault: json.optionalText,
          thinkingLevels: json.optional(
            json.array(
              json.object({ id: json.text, label: json.text, fallback: json.optionalBoolean }),
              30,
            ),
          ),
          permissionMode: json.optional(permissionModeSchema),
          defaultPermissionMode: json.optional(permissionModeSchema),
          contextWindowDisplay: json.optional(
            json.object({
              contextWindow: json.optionalText,
              contextWindowDefault: json.optionalText,
              contextWindows: json.optional(
                json.array(
                  json.object({ id: json.text, label: json.text, contextWindow: json.nonnegative }),
                  30,
                ),
              ),
            }),
          ),
        }),
      ),
    ),
    board: json.optional(
      json.nullable(json.object({ snapshot: json.unknown, receivedAtMs: json.nonnegative }, true)),
    ),
    widgetHeights: json.optional(
      json.refine(
        json.record(json.refine(json.number, (height) => height >= 1 && height <= 8000)),
        (heights) => Object.keys(heights).length <= 100,
      ),
    ),
    transcriptMetadata: json.optional(json.checked(isChatTranscriptMetadata)),
    messageReactions: json.optional(
      json.record(json.array(json.checked(isMessageReactionSummary))),
    ),
    progressCard: json.optional(json.nullable(json.checked(isProgressCard))),
    deltaCursor: json.optionalText,
    historyState: json.optional(json.unknown),
    displayedLeafEntryId: json.optional(json.nullable(json.text)),
    messages: json.checked<unknown[]>(Array.isArray),
    pagination: paginationSchema,
    sessionId: json.nullable(json.text),
  },
  true,
);
export const recordSchema = json.refine(
  json.object(
    {
      projectionVersion: json.refine(
        json.number,
        (value) => Number.isSafeInteger(value) && value > 0,
      ),
      savedAt: json.nonnegative,
      sessionId: json.nullable(json.text),
      sessionKey: json.nonemptyText,
      snapshot: snapshotSchema,
    },
    true,
  ),
  (record) => {
    const thumbnails = chatThumbnailWeight(record.snapshot);
    return (
      record.sessionId === record.snapshot.sessionId &&
      thumbnails.count <= MAX_CHAT_THUMBNAILS &&
      thumbnails.bytes <= MAX_CHAT_THUMBNAIL_BYTES
    );
  },
);

export type SessionSnapshotRecord = Omit<json.SnapshotValue<typeof recordSchema>, "snapshot"> & {
  snapshot: ChatSessionSnapshot;
};
const metadataSchema = json.object(
  {
    savedAt: json.nonnegative,
    sessionKey: json.nonemptyText,
    weight: json.nonnegative,
    thumbnailCount: json.defaulted(json.nonnegative, () => 0),
    thumbnailBytes: json.defaulted(json.nonnegative, () => 0),
  },
  true,
);
export const metadataRecordsSchema = json.array(metadataSchema);
export type SessionSnapshotMetadata = json.SnapshotValue<typeof metadataSchema>;
export type PreparedSnapshotRecord = {
  record: SessionSnapshotRecord;
  metadata: SessionSnapshotMetadata;
};

export async function parseSnapshotRecord(
  value: unknown,
  sessionKey?: string,
): Promise<SessionSnapshotRecord | null> {
  const parsed = json.parseSnapshot(recordSchema, value);
  if (!parsed || (sessionKey && parsed.sessionKey !== sessionKey)) {
    return null;
  }
  const historyState = parsed.snapshot.historyState;
  if (historyState !== undefined) {
    const isChatHistoryState =
      prewarmedHistoryStateValidator ?? (await loadChatHistoryStateValidator());
    if (!isChatHistoryState(historyState)) {
      return null;
    }
  }
  return {
    ...parsed,
    snapshot: {
      ...parsed.snapshot,
      historyState,
      messages: restoreLiveTerminalDispositions(parsed.snapshot.messages),
    },
  };
}
