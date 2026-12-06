import type { SessionPreviewItem } from "./session-history-read.types.js";

/** Explicit ceilings for one bounded preview scan; items beyond them are reported truncated. */
export const SESSION_PREVIEW_SCAN_MAX_EVENTS = 2_048;
export const SESSION_PREVIEW_SCAN_MAX_BYTES = 8 * 1024 * 1024;

export type SessionPreviewScanLimits = { maxEvents: number; maxBytes: number };

export type SessionPreviewPage = {
  items: SessionPreviewItem[];
  /** Visible transcript events remain outside the scanned page, so the preview is incomplete. */
  hasUnscannedEvents: boolean;
};

export type SessionPreviewReadResult = {
  items: SessionPreviewItem[];
  /** Visible items remain outside the explicit scan ceiling, including an event above its byte budget. */
  truncated?: true;
};

export function sessionPreviewScanLimits(maxItems: number): readonly SessionPreviewScanLimits[] {
  // Tool-only and suppressed rows need headroom; the recovery page is the explicit ceiling.
  const initialMaxEvents = Math.min(256, Math.max(64, Math.ceil(maxItems) * 4));
  return [
    { maxEvents: initialMaxEvents, maxBytes: 1024 * 1024 },
    { maxEvents: SESSION_PREVIEW_SCAN_MAX_EVENTS, maxBytes: SESSION_PREVIEW_SCAN_MAX_BYTES },
  ];
}

function previewScanResult(maxItems: number, page: SessionPreviewPage): SessionPreviewReadResult {
  return {
    items: page.items,
    ...(page.items.length < maxItems && page.hasUnscannedEvents
      ? { truncated: true as const }
      : {}),
  };
}

/** One backward scan policy for synchronous owners: widen once, then report the ceiling honestly. */
export function readBoundedSessionPreviewItemsSync(
  maxItems: number,
  readPage: (limits: SessionPreviewScanLimits) => SessionPreviewPage,
): SessionPreviewReadResult {
  let result: SessionPreviewReadResult = { items: [] };
  for (const limits of sessionPreviewScanLimits(maxItems)) {
    const page = readPage(limits);
    result = previewScanResult(maxItems, page);
    if (page.items.length >= maxItems || !page.hasUnscannedEvents) {
      return result;
    }
  }
  return result;
}

export async function readBoundedSessionPreviewItemsAsync(
  maxItems: number,
  readPage: (limits: SessionPreviewScanLimits) => Promise<SessionPreviewPage>,
): Promise<SessionPreviewReadResult> {
  let result: SessionPreviewReadResult = { items: [] };
  for (const limits of sessionPreviewScanLimits(maxItems)) {
    const page = await readPage(limits);
    result = previewScanResult(maxItems, page);
    if (page.items.length >= maxItems || !page.hasUnscannedEvents) {
      return result;
    }
  }
  return result;
}
