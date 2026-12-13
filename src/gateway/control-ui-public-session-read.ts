import { MAX_IMAGE_BYTES } from "@openclaw/media-core/constants";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { listAgentIds } from "../agents/agent-scope-config.js";
import { resolveSessionAccess } from "../config/sessions/session-access.js";
import { resolveSessionPublicShare } from "../config/sessions/session-public-share.js";
import { resolvePersistedSessionStoreOwnerForKey } from "../config/sessions/session-store-owner.js";
import { findTranscriptEvent } from "../config/sessions/session-transcript-match.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { jsonUtf8Bytes } from "../infra/json-utf8-bytes.js";
import { assertExistingDatabaseIdentity } from "../infra/sqlite-worker-identity.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../shared/assistant-display-content.js";
import { sanitizeChatHistoryContentBlock } from "./chat-display-projection.sanitize.js";
import type { PublicSessionCardFacts } from "./control-ui-public-session-card-facts.js";
import {
  publicSessionMessageEntry,
  publicSessionMessageText,
  readPublicWidgetReceipt,
} from "./control-ui-public-session-message.js";
import { projectPublicSessionItems } from "./control-ui-public-session-project.js";
import type { PublicSessionShareLocator } from "./control-ui-public-session-token.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { withReadySessionRows } from "./session-row-prepared-read.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import type { SessionTranscriptReadScope } from "./session-transcript-read.types.js";
import {
  readSessionMessageByIdAsync,
  readSessionMessagesPageWithStatsAsync,
} from "./session-transcript-readers.js";

const PUBLIC_SESSION_PAGE_ITEMS = 50;
const PUBLIC_SESSION_SCAN_ROWS = 2_000;
const PUBLIC_SESSION_READ_BYTES = 1024 * 1024;
const PUBLIC_SESSION_MEDIA_ENTRY_BYTES =
  Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + PUBLIC_SESSION_READ_BYTES;

type PublicSessionShareReadResult = {
  messages: unknown[];
  title: string;
  totalMessages: number;
  truncated: boolean;
  olderOffset?: number;
  cardFacts?: PublicSessionCardFacts;
};

const PUBLIC_SESSION_MAX_MESSAGES = 100;

function oversizedMessageSequence(message: unknown): number | undefined {
  const metadata = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
  return metadata?.truncated === true &&
    metadata.reason === "oversized" &&
    typeof metadata.seq === "number"
    ? metadata.seq
    : undefined;
}

async function readPublicSessionOpening(
  scope: Parameters<typeof readSessionMessagesPageWithStatsAsync>[0],
) {
  let remainingBytes = PUBLIC_SESSION_READ_BYTES;
  let history = await readSessionMessagesPageWithStatsAsync(scope, {
    offset: 0,
    beforeSeq: 2,
    maxMessages: 1,
    maxBytes: remainingBytes,
    allowResetArchiveFallback: false,
  });
  let omittedOversized = history.omittedOversized;
  for (let position = 0; position < PUBLIC_SESSION_MAX_MESSAGES; position++) {
    if (position > 0) {
      history = await readSessionMessagesPageWithStatsAsync(scope, {
        offset: 0,
        beforeSeq: position + 2,
        maxMessages: 1,
        maxBytes: remainingBytes,
        allowResetArchiveFallback: false,
      });
      omittedOversized ||= history.omittedOversized;
    }
    const message = history.messages[0];
    const oversized = oversizedMessageSequence(message) !== undefined;
    omittedOversized ||= oversized;
    const entry = oversized ? undefined : publicSessionMessageEntry(message);
    if (entry?.role === "user" && publicSessionMessageText(entry)) {
      return { ...history, messages: [message], olderOffset: undefined, omittedOversized };
    }
    if (message !== undefined) {
      remainingBytes -= Buffer.byteLength(JSON.stringify(message));
    }
    if (position + 1 >= history.totalMessages || remainingBytes < 1024) {
      break;
    }
  }
  return { ...history, messages: [], olderOffset: undefined, omittedOversized };
}

function compactInlineImagePayloads(message: unknown): unknown {
  const entry = asOptionalRecord(message);
  if (!entry) {
    return undefined;
  }
  const compacted = { ...entry };
  let hasInlineImage = false;
  for (const field of ["content", ASSISTANT_DISPLAY_CONTENT_FIELD]) {
    const content = entry[field];
    if (!Array.isArray(content)) {
      continue;
    }
    compacted[field] = content.map((value) => {
      const block = asOptionalRecord(value);
      const source = asOptionalRecord(block?.source);
      const imageUrl = asOptionalRecord(block?.image_url);
      if (
        !block ||
        !["image", "image_url", "input_image"].includes(String(block.type)) ||
        (![block.data, block.blob, source?.data, source?.blob].some(
          (data) => typeof data === "string" && data.length > 0,
        ) &&
          ![block.url, block.image_url, imageUrl?.url, source?.url].some(
            (url) => typeof url === "string" && url.startsWith("data:image/"),
          ))
      ) {
        return value;
      }
      hasInlineImage = true;
      const projected = asOptionalRecord(
        sanitizeChatHistoryContentBlock(Object.assign({}, block, { type: "image" }), {
          maxChars: Number.MAX_SAFE_INTEGER,
        }).block,
      );
      return Object.assign(projected ?? {}, { type: block.type });
    });
  }
  return hasInlineImage && jsonUtf8Bytes([compacted]) <= PUBLIC_SESSION_READ_BYTES
    ? compacted
    : undefined;
}

async function readVisiblePage(scope: SessionTranscriptReadScope, offset: number) {
  let messages: unknown[] = [];
  let bytes = 2;
  let nextOffset = offset;
  let totalMessages = 0;
  let truncated = false;
  let olderOffset: number | undefined;
  let readWindow: Awaited<ReturnType<typeof readSessionMessagesPageWithStatsAsync>>["readWindow"];
  while (messages.length < PUBLIC_SESSION_SCAN_ROWS && bytes <= PUBLIC_SESSION_READ_BYTES - 1024) {
    let page = await readSessionMessagesPageWithStatsAsync(scope, {
      offset: nextOffset,
      maxMessages: Math.min(100, PUBLIC_SESSION_SCAN_ROWS - messages.length),
      maxBytes: PUBLIC_SESSION_READ_BYTES - bytes,
      allowResetArchiveFallback: false,
      ...(readWindow
        ? { beforeSeq: totalMessages + 1, expectedReadWindow: readWindow }
        : { captureReadWindow: true }),
    });
    if (page.windowReset) {
      return null;
    }
    if (!readWindow) {
      totalMessages = page.totalMessages;
      readWindow = page.readWindow;
    }
    const placeholderIndex = page.messages.findLastIndex(
      (message) => oversizedMessageSequence(message) !== undefined,
    );
    if (placeholderIndex >= 0) {
      const sequence = oversizedMessageSequence(page.messages[placeholderIndex]);
      if (sequence !== undefined) {
        // Public media needs the bounded full row to recover its image descriptor.
        // Keep newer rows first, then reuse the single-row media read below.
        const newerMessages = page.messages.slice(placeholderIndex + 1);
        const boundaryOffset = totalMessages - sequence + (newerMessages.length ? 0 : 1);
        page = {
          ...page,
          messages: newerMessages,
          omittedOversized: newerMessages.length === 0,
          olderOffset: boundaryOffset < totalMessages ? boundaryOffset : undefined,
        };
      }
    }
    // Retry a row that did not fit the remaining budget with a fresh page budget.
    if (page.omittedOversized && messages.length > 0) {
      olderOffset = nextOffset;
      break;
    }
    if (page.omittedOversized) {
      // A bounded image envelope may exceed the text-page budget. Publish only
      // its compact descriptor; the separately authorized media read retains the bytes.
      const mediaPage = await readSessionMessagesPageWithStatsAsync(scope, {
        offset: nextOffset,
        beforeSeq: totalMessages + 1,
        expectedReadWindow: readWindow,
        maxMessages: 1,
        maxBytes: PUBLIC_SESSION_MEDIA_ENTRY_BYTES,
        allowResetArchiveFallback: false,
      });
      if (mediaPage.windowReset) {
        return null;
      }
      const compacted =
        mediaPage.messages.length === 1
          ? compactInlineImagePayloads(mediaPage.messages[0])
          : undefined;
      if (compacted) {
        messages = [compacted];
        olderOffset = page.olderOffset;
        break;
      }
    }
    messages = [...page.messages, ...messages];
    bytes += jsonUtf8Bytes(page.messages);
    olderOffset = page.olderOffset;
    truncated ||= page.omittedOversized === true;

    const items = projectPublicSessionItems(messages);
    if (items.length > PUBLIC_SESSION_PAGE_ITEMS) {
      // One older item establishes the beginning of the oldest selected tool run.
      const first = items[items.length - PUBLIC_SESSION_PAGE_ITEMS]!;
      const start = first.sourceIndex;
      messages = messages.slice(start);
      olderOffset = offset + messages.length;
      break;
    }
    if (olderOffset === undefined || page.messages.length < 100) {
      break;
    }
    nextOffset = olderOffset;
  }
  truncated ||=
    olderOffset !== undefined &&
    projectPublicSessionItems(messages).length < PUBLIC_SESSION_PAGE_ITEMS;
  return { messages, totalMessages, truncated, olderOffset };
}

function readAuthorizedTarget(
  cfg: OpenClawConfig,
  locator: PublicSessionShareLocator,
  projection: SessionRowProjection,
) {
  const parsed = parseAgentSessionKey(locator.sessionKey);
  const fixedOwner = resolvePersistedSessionStoreOwnerForKey(cfg, locator.sessionKey);
  if (
    (locator.sessionKey !== "global" &&
      (!parsed ||
        parsed.agentId !== locator.agentId ||
        locator.sessionKey !== `agent:${parsed.agentId}:${parsed.rest}`)) ||
    fixedOwner.kind === "retired" ||
    (fixedOwner.kind === "configured" && fixedOwner.agentId !== locator.agentId) ||
    !listAgentIds(cfg).includes(locator.agentId) ||
    isIncognitoSessionKey(locator.sessionKey) ||
    projection.sharingRevision === undefined ||
    projection.state.cfg !== cfg
  ) {
    return undefined;
  }
  const query = { key: locator.sessionKey, agentId: locator.agentId };
  const state = projection.sharingTargetState(query);
  if (state.status !== "ready") {
    return undefined;
  }
  const target = state.target;
  const access = resolveSessionAccess(cfg, target.canonicalKey, target.entry);
  if (access && access.mode !== "unrestricted") {
    return undefined;
  }
  const share = resolveSessionPublicShare(target.entry);
  if (
    target.canonicalKey !== locator.sessionKey ||
    target.agentId !== locator.agentId ||
    share?.id !== locator.shareId ||
    share.sessionId !== locator.sessionId
  ) {
    return undefined;
  }
  const source = projection.readSource({ ...query, storePath: target.storePath });
  if (!source || typeof source.databaseIdentity !== "string") {
    return undefined;
  }
  assertExistingDatabaseIdentity(
    source.path,
    `file:${source.databaseIdentity}`,
    source.databaseBirthtime,
  );
  return { target, source };
}

/** The resident owner installs committed sharing facts before a response can consume them. */
export function isPublicSessionShareActive(
  cfg: OpenClawConfig,
  locator: PublicSessionShareLocator,
  projection: SessionRowProjection,
): boolean {
  return Boolean(readAuthorizedTarget(cfg, locator, projection));
}

/** Only the exact published generation is readable; this grants no Gateway session authority. */
export async function readPublicSessionShare(
  cfg: OpenClawConfig,
  locator: PublicSessionShareLocator,
  options: {
    offset?: number;
    projection: SessionRowProjection;
    card?: boolean;
    pullRequests?: GatewayRequestContext["controlUiSessionPullRequests"];
  },
): Promise<PublicSessionShareReadResult | null> {
  const { projection } = options;
  if (isIncognitoSessionKey(locator.sessionKey) || !listAgentIds(cfg).includes(locator.agentId)) {
    return null;
  }
  const queries = () => [{ key: locator.sessionKey, agentId: locator.agentId }];
  const initial = await withReadySessionRows(projection, queries, () =>
    readAuthorizedTarget(cfg, locator, projection),
  );
  if (!initial) {
    return null;
  }
  const scope = {
    agentId: initial.source.agentId,
    sessionKey: locator.sessionKey,
    sessionId: locator.sessionId,
    storePath: initial.source.path,
    sessionEntry: initial.target.entry,
  };
  // Read forward source positions for cards: a newest-first byte bound within
  // the oldest page can otherwise hide the opening behind a later oversized row.
  const history = options.card
    ? await readPublicSessionOpening(scope)
    : await readVisiblePage(scope, options.offset ?? 0);
  if (!history) {
    return null;
  }
  const resolveCardFacts = options.card
    ? (await import("./control-ui-public-session-card-facts.js")).resolvePublicSessionCardFacts
    : undefined;
  return withReadySessionRows(projection, queries, (read) => {
    const current = readAuthorizedTarget(cfg, locator, projection);
    if (
      !current ||
      current.source.path !== initial.source.path ||
      current.source.databaseIdentity !== initial.source.databaseIdentity ||
      current.source.databaseBirthtime !== initial.source.databaseBirthtime
    ) {
      return null;
    }
    const title = (
      current.target.entry.label ||
      current.target.entry.displayName ||
      "Shared session"
    ).trim();
    const record = options.card ? read.describe(queries()[0]!) : undefined;
    return {
      title: title || "Shared session",
      messages: history.messages,
      totalMessages: history.totalMessages,
      truncated: "truncated" in history ? history.truncated : history.omittedOversized === true,
      ...(record && resolveCardFacts
        ? {
            cardFacts: resolveCardFacts({
              cfg,
              record,
              rowContext: read.state.rowContext,
              pullRequests: options.pullRequests,
            }),
          }
        : {}),
      ...(history.olderOffset !== undefined ? { olderOffset: history.olderOffset } : {}),
    };
  });
}
/** Media reads share the page's exact publication and physical-store authority. */
export async function readPublicSessionMessage(
  cfg: OpenClawConfig,
  locator: PublicSessionShareLocator,
  options: { entryId: string; projection: SessionRowProjection },
): Promise<Record<string, unknown> | null> {
  const { projection } = options;
  if (isIncognitoSessionKey(locator.sessionKey) || !listAgentIds(cfg).includes(locator.agentId)) {
    return null;
  }
  const queries = () => [{ key: locator.sessionKey, agentId: locator.agentId }];
  const initial = await withReadySessionRows(projection, queries, () =>
    readAuthorizedTarget(cfg, locator, projection),
  );
  if (!initial) {
    return null;
  }
  const selected = await readSessionMessageByIdAsync(
    {
      agentId: initial.source.agentId,
      sessionKey: locator.sessionKey,
      sessionId: locator.sessionId,
      storePath: initial.source.path,
      sessionEntry: initial.target.entry,
    },
    options.entryId,
    {
      currentOnly: true,
      // A permitted image may be inline base64, plus bounded message metadata.
      maxBytes: PUBLIC_SESSION_MEDIA_ENTRY_BYTES,
      allowResetArchiveFallback: false,
    },
  );
  return withReadySessionRows(projection, queries, () => {
    const current = readAuthorizedTarget(cfg, locator, projection);
    return current &&
      current.source.path === initial.source.path &&
      current.source.databaseIdentity === initial.source.databaseIdentity &&
      current.source.databaseBirthtime === initial.source.databaseBirthtime &&
      selected.found &&
      !selected.oversized
      ? (asOptionalRecord(selected.message) ?? null)
      : null;
  });
}

/** A saved inline receipt grants document disclosure only for its published generation. */
export async function readPublicSessionWidget(
  cfg: OpenClawConfig,
  locator: PublicSessionShareLocator,
  options: { docId: string; projection: SessionRowProjection },
): Promise<boolean> {
  const { projection } = options;
  if (isIncognitoSessionKey(locator.sessionKey) || !listAgentIds(cfg).includes(locator.agentId)) {
    return false;
  }
  const queries = () => [{ key: locator.sessionKey, agentId: locator.agentId }];
  const initial = await withReadySessionRows(projection, queries, () =>
    readAuthorizedTarget(cfg, locator, projection),
  );
  if (!initial) {
    return false;
  }
  const selected = await findTranscriptEvent(
    {
      agentId: initial.source.agentId,
      sessionKey: locator.sessionKey,
      sessionId: locator.sessionId,
      storePath: initial.source.path,
      sessionEntry: initial.target.entry,
    },
    { kind: "canvas-widget", docId: options.docId },
    undefined,
    "public-session-widget",
  );
  return withReadySessionRows(projection, queries, () => {
    const current = readAuthorizedTarget(cfg, locator, projection);
    return Boolean(
      selected &&
      readPublicWidgetReceipt(asOptionalRecord(selected.event)?.message) &&
      current &&
      current.source.path === initial.source.path &&
      current.source.databaseIdentity === initial.source.databaseIdentity &&
      current.source.databaseBirthtime === initial.source.databaseBirthtime,
    );
  });
}
