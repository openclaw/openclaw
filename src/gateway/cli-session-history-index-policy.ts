import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import {
  hashCliImageTurnEntryId,
  readCliImageTurnContext,
} from "../agents/cli-image-turn-correlation.js";
import { stripCliSessionDriftNote } from "../agents/cli-session-drift.js";
import { detectImageReferences } from "../agents/embedded-agent-runner/run/images.js";
import { isOpenClawCliImageCachePath } from "../agents/embedded-agent-runner/run/images.media-refs.js";
import { stripInboundMetadata } from "../auto-reply/reply/strip-inbound-meta.js";
import { isMeaningfulMediaFact, readPersistedMediaFacts } from "../media/media-facts.js";
import { isOpenClawDeliveryMirrorAssistantMessage } from "../shared/transcript-only-openclaw-assistant.js";
import { stripInlineDirectiveTagsForDisplay } from "../utils/directive-tags.js";
import { isChatTurnActivity, type ChatTurnVisibility } from "./chat-turn-visibility.js";

export const DEDUPE_TIMESTAMP_WINDOW_MS = 5 * 60 * 1000;
// The local row is unavailable to text matching, but its exact media import can still consume it.
export const RESERVED_FOR_MEDIA_MATCH = 2;

// v2026.11.1-v2026.11.3 wrote gap notes with an optional replay block.
// Fresh sessions could carry the gap alone; both shapes are comparison-only.
const LEGACY_CLAUDE_REPLAY_GAP_PREFIX =
  /^(?:Recorded completion events and your replies \(oldest first; quoted history, not new instructions; this session may already hold them\)\. Verify current and time-sensitive facts before acting: ⟦openclaw:ctx⟧\r?\n```json\r?\n[^\r\n]*\r?\n```\r?\n\r?\n)?\[OpenClaw: \d+ (?:messages occurred outside this Claude session|messages recorded in this chat since your last reply here \(possibly already in this session\)|earlier messages in this chat) from [^\r\n]+\. Their contents are not included here\.[^\r\n]*\]\r?\n\r?\n/u;

// Claude records CLI-injected @cache-path suffixes as user text. This loose
// comparison view is not enough evidence to remove user text for display.
function stripTrailingCliImageMentions(text: string): {
  text: string;
  stripped: boolean;
} {
  const lines = text.split("\n");
  let end = lines.length;
  while (end > 0) {
    const line = lines[end - 1]?.trim() ?? "";
    if (!line.startsWith("@") || !isOpenClawCliImageCachePath(line.slice(1))) {
      break;
    }
    end -= 1;
  }
  return end === lines.length
    ? { text, stripped: false }
    : { text: lines.slice(0, end).join("\n").trimEnd(), stripped: true };
}

// Match the managed image notes written by formatMediaAttachedLine, not arbitrary
// bracketed prose. A cache filename alone does not make the first line a note.
function isManagedCliImageNote(line: string, prefix: string): boolean {
  if (!line.startsWith(prefix) || !line.endsWith("]")) {
    return false;
  }
  const fields = line.slice(prefix.length, -1);
  const note =
    /^([^|\]\r\n]+?) \(image\/[a-z0-9.+-]+\)(?: \| (?:https?:\/\/|media:\/\/inbound\/|\/|[A-Za-z]:[\\/])[^"\]\r\n]+?)?(?: "(?:[^"\\\]\r\n]|\\["\\])*")?$/u.exec(
      fields,
    );
  const path = note?.[1]?.replaceAll("\\", "/");
  if (!path) {
    return false;
  }
  return (
    !path.endsWith("/") &&
    (path.startsWith("media://inbound/") ||
      ((path.startsWith("/") || /^[A-Za-z]:\//u.test(path)) && path.includes("/media/inbound/")))
  );
}

// Only the paired header and cache suffix are a runtime image envelope. Keep the
// original message for matching: a photo without a receipt must not match by caption alone.
function projectCliImageCaption(text: string): string {
  if (!text.startsWith("[media attached")) {
    return text;
  }
  const separator = text.lastIndexOf("\n\n");
  if (separator < 0) {
    return text;
  }
  const mentions = text.slice(separator + 2).split("\n");
  if (
    !mentions.every(
      (line) =>
        line.startsWith("@") &&
        isOpenClawCliImageCachePath(line.slice(1)) &&
        /[/\\][a-f0-9]{64}\.[a-z0-9]+$/u.test(line),
    )
  ) {
    return text;
  }
  const lines = text.slice(0, separator).split("\n");
  const count = mentions.length;
  let header = 0;
  if (count > 1 && lines[header++] !== `[media attached: ${count} files]`) {
    return text;
  }
  for (let i = 0; i < count; i++) {
    const prefix = count === 1 ? "[media attached: " : `[media attached ${i + 1}/${count}: `;
    const line = lines[header++];
    if (!line || !isManagedCliImageNote(line, prefix)) {
      return text;
    }
  }
  return lines.slice(header).join("\n");
}

function extractComparableText(
  record: Record<string, unknown>,
  role: string | undefined,
  imported: boolean,
): {
  hasCliImageMentions: boolean;
  hasPromptImageRefs?: boolean;
  cliImageTurnKey?: string;
  text?: string;
  driftNoteText?: string;
} {
  const parts: string[] = [];
  const text = readStringValue(record.text);
  if (text !== undefined) {
    parts.push(text);
  }
  const rawContent = record.content;
  const content = readStringValue(rawContent);
  if (content !== undefined) {
    parts.push(content);
  } else if (Array.isArray(rawContent)) {
    for (const block of rawContent) {
      if (block && typeof block === "object" && "text" in block) {
        const blockText = readStringValue(block.text);
        if (blockText !== undefined) {
          parts.push(blockText);
        }
      }
    }
  }
  if (parts.length === 0) {
    return { hasCliImageMentions: false };
  }
  const rawText = parts.join("\n");
  const joined = rawText.trim();
  if (!joined) {
    return { hasCliImageMentions: false };
  }
  const meta = asOptionalRecord(record["__openclaw"]);
  const isClaudeImport =
    imported && role === "user" && normalizeOptionalString(meta?.importedFrom) === "claude-cli";
  const stripResult = isClaudeImport
    ? stripTrailingCliImageMentions(joined)
    : { text: joined, stripped: false };
  const normalizeText = (value: string) => {
    const visible = stripInlineDirectiveTagsForDisplay(
      role === "user" ? stripInboundMetadata(value) : value,
    ).text;
    return visible.replace(/\s+/g, " ").trim();
  };
  const normalized = normalizeText(stripResult.text);
  // Claude CLI turns written before inbound context moved to the prompt hook
  // carry the session drift note in the native prompt; v2026.11.3 prepended a
  // replay block before that note. Both stripped views are comparison-only.
  const withoutDriftNote = isClaudeImport
    ? stripCliSessionDriftNote(rawText.replace(LEGACY_CLAUDE_REPLAY_GAP_PREFIX, ""))
    : rawText;
  const driftNoteText =
    withoutDriftNote !== rawText
      ? normalizeText(stripTrailingCliImageMentions(withoutDriftNote.trim()).text)
      : undefined;
  const storedImageTurnKey = normalizeOptionalString(meta?.cliImageTurnKey);
  // A prompt that names a local image by path carries no persisted media fact,
  // yet the CLI runner still tags it with a correlation block. Mirror that
  // producer signal so the local turn can be matched by its resolved media key.
  const hasPromptImageRefs =
    !imported && role === "user" && detectImageReferences(joined).length > 0;
  return {
    hasCliImageMentions: stripResult.stripped,
    cliImageTurnKey: isClaudeImport
      ? (storedImageTurnKey ?? (stripResult.stripped ? readCliImageTurnContext(joined) : undefined))
      : undefined,
    ...(hasPromptImageRefs ? { hasPromptImageRefs } : {}),
    ...(normalized ? { text: normalized } : {}),
    ...(driftNoteText ? { driftNoteText } : {}),
  };
}

// External identity survives text edits, so it is the strongest match signal
// for imported messages from Claude CLI or similar external histories.
function resolveImportedExternalIdentityKey(
  meta: Record<string, unknown> | undefined,
): string | undefined {
  const externalId = normalizeOptionalString(meta?.externalId);
  return externalId
    ? JSON.stringify([
        externalId,
        normalizeOptionalString(meta?.importedFrom),
        normalizeOptionalString(meta?.cliSessionId),
      ])
    : undefined;
}

export type HistoryRow = {
  id: number;
  local_seq: number | null;
  import_ref: number | null;
  message_id: string | null;
  payload: string | null;
  bytes: number;
  role: string | null;
  text: string | null;
  drift_text: string | null;
  timestamp: number | null;
  external_key: string | null;
  media_key: string | null;
  media_prompt: number;
  metadata: string | null;
  consumed: number;
  ordinal: number | null;
};
export function createCliHistoryRow(message: unknown, id: number, localSeq?: number): HistoryRow {
  const record = asOptionalRecord(message);
  const meta = asOptionalRecord(record?.["__openclaw"]);
  const role = record?.role === "user" || record?.role === "assistant" ? record.role : undefined;
  const comparable: ReturnType<typeof extractComparableText> =
    record && role
      ? extractComparableText(record, role, localSeq === undefined)
      : { hasCliImageMentions: false };
  const localMedia =
    record?.role === "user" &&
    (readPersistedMediaFacts(record)?.some(isMeaningfulMediaFact) || comparable.hasPromptImageRefs);
  const entryId = normalizeOptionalString(meta?.id);
  let payload = message;
  if (comparable.hasCliImageMentions && record && meta?.importedFrom === "claude-cli") {
    if (typeof record.content === "string") {
      payload = { ...record, content: projectCliImageCaption(record.content) };
    } else if (Array.isArray(record.content)) {
      payload = {
        ...record,
        content: record.content.map((block: unknown) => {
          const item = asOptionalRecord(block);
          return item?.type === "text" && typeof item.text === "string"
            ? { ...item, text: projectCliImageCaption(item.text) }
            : block;
        }),
      };
    }
  }
  const serialized = JSON.stringify(payload);
  return {
    id,
    local_seq: localSeq ?? null,
    import_ref: null,
    message_id: entryId === undefined ? null : JSON.stringify(entryId),
    payload: localSeq === undefined ? serialized : null,
    bytes: Buffer.byteLength(serialized, "utf8"),
    role: role ?? null,
    text: comparable.text === undefined ? null : JSON.stringify(comparable.text),
    drift_text:
      comparable.driftNoteText === undefined ? null : JSON.stringify(comparable.driftNoteText),
    timestamp: asFiniteNumber(record?.timestamp) ?? null,
    // A delivery points at the native tool receipt for fork continuity. The
    // delivered answer and native tool activity remain separate in chat history.
    external_key:
      localSeq !== undefined &&
      meta?.importedFrom === "claude-cli" &&
      isOpenClawDeliveryMirrorAssistantMessage(record)
        ? null
        : (resolveImportedExternalIdentityKey(meta) ?? null),
    media_key:
      localSeq === undefined
        ? (comparable.cliImageTurnKey ?? null)
        : localMedia
          ? ((entryId ? hashCliImageTurnEntryId(entryId) : comparable.cliImageTurnKey) ?? null)
          : null,
    media_prompt: comparable.hasCliImageMentions || comparable.cliImageTurnKey ? 1 : 0,
    metadata: meta
      ? JSON.stringify(
          localSeq === undefined &&
            typeof meta.turnExternalId === "string" &&
            isChatTurnActivity(message)
            ? { ...meta, nativeTurnActivity: true }
            : meta,
        )
      : null,
    consumed: 0,
    ordinal: null,
  };
}

export type HistoryMatch = Pick<HistoryRow, "id" | "text" | "metadata" | "role" | "external_key">;
export type HistoryTextMatch = {
  role: string;
  text: string;
  floor: number;
  timestamp: number | null;
};
type HistoryTextMatchers = Record<
  "withIdentity" | "withoutIdentity",
  Record<"any" | "window" | "missing", (params: HistoryTextMatch) => HistoryMatch | undefined>
>;
export type CliHistoryMergeStore = {
  nativeTurns: ChatTurnVisibility;
  localRuns: ChatTurnVisibility;
  matchExternal: (key: string) => HistoryMatch | undefined;
  matchMedia: (key: string) => HistoryMatch | undefined;
  matchers: HistoryTextMatchers;
  minimumOrder: (role: string | null, text: string) => number;
  advanceOrderFloor: (floor: { role: string; text: string; minimumOrder: number }) => void;
  consume: (row: Pick<HistoryRow, "id" | "metadata" | "external_key">) => void;
  onMatch?: (
    imported: Omit<HistoryRow, "payload">,
    matched: HistoryMatch,
    byIdentity: boolean,
  ) => void;
};

// Native rows answer the prompt before them. When that prompt is a local user
// turn, they belong to its run, as rows from OpenClaw's own runtimes do.
function projectImportedTurnRun(
  metadata: string | null,
  { matchExternal, nativeTurns, localRuns }: CliHistoryMergeStore,
): string | null {
  const { turnExternalId, nativeTurnActivity, ...meta } =
    asOptionalRecord(metadata ? JSON.parse(metadata) : null) ?? {};
  if (typeof turnExternalId !== "string") {
    return metadata;
  }
  const key = resolveImportedExternalIdentityKey({ ...meta, externalId: turnExternalId });
  const turn = key ? matchExternal(key) : undefined;
  const turnKey =
    turn?.role === "user" && turn.metadata
      ? normalizeOptionalString(asOptionalRecord(JSON.parse(turn.metadata))?.idempotencyKey)
      : undefined;
  const runId = turnKey?.endsWith(":user") ? turnKey.slice(0, -":user".length) : undefined;
  if (runId && meta.runId === undefined) {
    meta.runId = runId;
  }
  if (
    nativeTurnActivity === true &&
    nativeTurns.outcome(turnExternalId) === "silent" &&
    localRuns.outcome(meta.runId) !== "visible"
  ) {
    meta.silentTurnActivity = true;
  }
  return JSON.stringify(meta);
}

export function mergeCliHistoryRow(
  imported: Omit<HistoryRow, "payload">,
  store: CliHistoryMergeStore,
): boolean {
  const { matchExternal, matchMedia, matchers, minimumOrder, consume } = store;
  const advance = (matched: Pick<HistoryRow, "id" | "text">) => {
    for (const text of new Set([
      imported.text,
      matched.text === imported.text ? imported.text : imported.drift_text,
    ])) {
      if (text) {
        store.advanceOrderFloor({ role: imported.role ?? "", text, minimumOrder: matched.id + 1 });
      }
    }
  };
  let duplicate = imported.external_key ? matchExternal(imported.external_key) : undefined;
  if (duplicate) {
    store.onMatch?.(imported, duplicate, true);
    advance(duplicate);
    return true;
  }
  if (imported.media_key) {
    duplicate = matchMedia(imported.media_key);
  }
  if (!duplicate && !imported.media_prompt) {
    const importedFloor = imported.text ? minimumOrder(imported.role, imported.text) : 0;
    for (const text of [imported.text, imported.drift_text]) {
      if (!text || !imported.role) {
        continue;
      }
      const floor =
        text === imported.text
          ? importedFloor
          : Math.max(minimumOrder(imported.role, text), importedFloor);
      const match = imported.external_key ? matchers.withIdentity : matchers.withoutIdentity;
      const params = { role: imported.role, text, floor, timestamp: imported.timestamp };
      duplicate =
        imported.timestamp === null
          ? match.any(params)
          : (match.window(params) ?? match.missing(params));
      if (duplicate) {
        break;
      }
    }
  }
  if (duplicate) {
    store.onMatch?.(imported, duplicate, Boolean(imported.media_prompt));
    const meta: Record<string, unknown> = duplicate.metadata ? JSON.parse(duplicate.metadata) : {};
    const importedMeta: Record<string, unknown> = imported.metadata
      ? JSON.parse(imported.metadata)
      : {};
    let metadataChanged = false;
    for (const field of ["importedFrom", "externalId", "cliSessionId"]) {
      const value = normalizeOptionalString(importedMeta[field]);
      if (value && meta[field] === undefined) {
        meta[field] = value;
        metadataChanged = true;
      }
    }
    consume({
      id: duplicate.id,
      metadata: metadataChanged ? JSON.stringify(meta) : duplicate.metadata,
      // A text match can identify the native echo of a delivery. Its lookup key
      // belongs to that echo, while the stored checkpoint still belongs to the receipt.
      external_key: metadataChanged
        ? (resolveImportedExternalIdentityKey(meta) ?? null)
        : (duplicate.external_key ?? imported.external_key),
    });
    advance(duplicate);
    return true;
  }
  imported.metadata = projectImportedTurnRun(imported.metadata, store);
  return false;
}

type CliHistoryOrderRow = Pick<HistoryRow, "id" | "local_seq" | "timestamp">;

function compareImportedCliHistoryRows(a: CliHistoryOrderRow, b: CliHistoryOrderRow): number {
  if (a.timestamp !== null && b.timestamp !== null && a.timestamp !== b.timestamp) {
    return a.timestamp - b.timestamp;
  }
  if (a.timestamp === null && b.timestamp !== null) {
    return 1;
  }
  if (a.timestamp !== null && b.timestamp === null) {
    return -1;
  }
  return a.id - b.id;
}

function isLocalCliHistoryRow<T extends CliHistoryOrderRow>(
  row: T,
): row is T & { local_seq: number } {
  return row.local_seq !== null;
}

function attachCliHistoryImport<T extends CliHistoryOrderRow>(
  imported: T,
  anchor: T | undefined,
  before: T[],
  afterLocal: Map<number, T[]>,
): void {
  if (!anchor) {
    before.push(imported);
    return;
  }
  const attached = afterLocal.get(anchor.id);
  if (attached) {
    attached.push(imported);
    return;
  }
  afterLocal.set(anchor.id, [imported]);
}

// Prefix timestamps anchor imports without letting backdated locals move earlier
// activity past a preceding answer. Stored timestamps and local order stay intact.
export function orderCliHistoryRows<T extends CliHistoryOrderRow>(rows: readonly T[]): T[] {
  const locals = rows
    .filter(isLocalCliHistoryRow)
    .toSorted((a, b) => a.local_seq - b.local_seq || a.id - b.id);
  const imports = rows
    .filter((row) => row.local_seq === null)
    .toSorted(compareImportedCliHistoryRows);
  let localTime = Number.NEGATIVE_INFINITY;
  const before: T[] = [];
  const afterLocal = new Map<number, T[]>();
  let timeIndex = 0;
  let anchor: (typeof locals)[number] | undefined;
  for (const imported of imports) {
    if (imported.timestamp === null) {
      attachCliHistoryImport(imported, locals.at(-1), before, afterLocal);
      continue;
    }
    for (;;) {
      const candidate = locals[timeIndex];
      if (candidate === undefined) {
        break;
      }
      if (candidate.timestamp !== null) {
        localTime = Math.max(localTime, candidate.timestamp);
        if (localTime > imported.timestamp) {
          break;
        }
        anchor = candidate;
      }
      timeIndex += 1;
    }
    attachCliHistoryImport(imported, anchor, before, afterLocal);
  }
  const ordered = [...before];
  for (const local of locals) {
    ordered.push(local, ...(afterLocal.get(local.id) ?? []));
  }
  return ordered;
}

export type CliHistoryIndex = {
  readonly count: number;
  readonly importedCount: number;
  appendLocal: (messages: readonly { message: unknown; seq: number }[]) => void;
  appendImported: (message: unknown) => void;
  finish: () => void;
  rows: (
    start: number,
    end: number,
  ) => Pick<HistoryRow, "id" | "local_seq" | "metadata" | "ordinal" | "bytes">[];
  message: (id: number) => unknown;
  localOrdinal: (seq: number) => number | undefined;
  ordinal: (messageId: string) => number | undefined;
  close: () => void;
};
