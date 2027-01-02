import { createSignal } from "solid-js";
import { fetchControlUiResource, subscribeBrowserAuthRestored } from "../../../app/browser-http.ts";
import { t } from "../../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatMediaEnglish } from "../../../i18n/locales/en-chat-media.ts";
import { formatUiExternalText } from "../../../lib/format-error.ts";
import { buildChatMediaFetchHeaders } from "./chat-media-playback.ts";
import {
  buildAssistantAttachmentUrl,
  isLocalAssistantAttachmentSource,
} from "./chat-message-local-media.ts";
import {
  clearChatMediaResourceRefresh,
  isChatMediaResourceCurrent,
  notifyChatMediaResourceSubscribers,
  observeChatMediaResource,
  readChatMediaResource,
  releaseChatMediaResourceOwner,
  scheduleChatMediaResourceRefresh,
  type ChatMediaResource,
  type ImageRenderOptions,
} from "./chat-message-media.ts";

registerChatComposerEnglish();

registerChatMediaEnglish();

type AssistantAttachmentAvailability =
  | { status: "checking" }
  | {
      status: "available";
      mediaTicket?: string;
      mediaTicketExpiresAt?: number;
      refreshAfter?: number;
      refreshAttempts?: number;
      playback?: "native" | "transcode";
      sizeBytes?: number;
      durationMs?: number;
      width?: number;
      height?: number;
    }
  | {
      status: "unavailable";
      reason: string;
      checkedAt: number;
      recoverable: boolean;
      retryAttempted?: true;
      requiresExplicitRetry?: true;
      unconfirmed?: true;
      canAllow?: boolean;
    };

export const ASSISTANT_ATTACHMENT_UNAVAILABLE_RETRY_MS = 5_000;
const ASSISTANT_ATTACHMENT_METADATA_FETCH_TIMEOUT_MS = 30_000;
export const ASSISTANT_ATTACHMENT_MEDIA_TICKET_REFRESH_SKEW_MS = 30_000;
export const ASSISTANT_ATTACHMENT_MEDIA_TICKET_MAX_REFRESH_RETRIES = 2;

export type LocalAttachmentSettlementSnapshot = {
  readonly version: number;
  readonly events: readonly { readonly version: number; readonly messageId?: string }[];
};

const localAttachmentAvailabilitySignals = new Map<
  string,
  readonly [
    () => LocalAttachmentSettlementSnapshot,
    (
      update: (value: LocalAttachmentSettlementSnapshot) => LocalAttachmentSettlementSnapshot,
    ) => void,
  ]
>();
const resourceSessionScopes = new WeakMap<object, { scopeKey: string; messageId?: string }>();
const MAX_TRACKED_AVAILABILITY_SCOPES = 64;
const MAX_TRACKED_SETTLEMENT_EVENTS = 64;

function assistantAttachmentSessionScope(options: ImageRenderOptions): string {
  return JSON.stringify([
    options.connectionEpoch ?? 0,
    options.resourceBasePath ?? "",
    options.authToken?.trim() ?? "",
    options.sessionKey,
    options.agentId,
  ]);
}

function getLocalAttachmentAvailabilitySignal(scopeKey: string) {
  let entry = localAttachmentAvailabilitySignals.get(scopeKey);
  if (entry) {
    localAttachmentAvailabilitySignals.delete(scopeKey);
    localAttachmentAvailabilitySignals.set(scopeKey, entry);
    return entry;
  }
  entry = createSignal<LocalAttachmentSettlementSnapshot>({ version: 0, events: [] });
  localAttachmentAvailabilitySignals.set(scopeKey, entry);
  if (localAttachmentAvailabilitySignals.size > MAX_TRACKED_AVAILABILITY_SCOPES) {
    const oldest = localAttachmentAvailabilitySignals.keys().next().value;
    if (oldest !== undefined) {
      localAttachmentAvailabilitySignals.delete(oldest);
    }
  }
  return entry;
}

export function readLocalAttachmentAvailabilitySettlement(
  options: ImageRenderOptions = {},
): LocalAttachmentSettlementSnapshot {
  return getLocalAttachmentAvailabilitySignal(assistantAttachmentSessionScope(options))[0]();
}

function isExpiredAvailableAttachmentTicket(
  availability: AssistantAttachmentAvailability | undefined,
  now = Date.now(),
): boolean {
  return Boolean(
    availability?.status === "available" &&
    availability.mediaTicket &&
    availability.mediaTicketExpiresAt !== undefined &&
    availability.mediaTicketExpiresAt <= now,
  );
}

function isTerminalUnavailableAttachment(
  availability: AssistantAttachmentAvailability | undefined,
): boolean {
  if (availability?.status !== "unavailable") {
    return false;
  }
  return (
    (!availability.recoverable || Boolean(availability.retryAttempted)) && !availability.canAllow
  );
}

export type LocalAttachmentAnnouncementState = "available" | "pending" | "terminal-unavailable";

export function readResolvedLocalAttachmentAnnouncementState(
  source: string,
  options: ImageRenderOptions = {},
): LocalAttachmentAnnouncementState {
  const cacheScope = assistantAttachmentCacheScope(source, options);
  const resource = readChatMediaResource<AssistantAttachmentAvailability>(
    "assistant-attachment",
    JSON.stringify([cacheScope, options.policyKey]),
  );
  const value = resource?.value;
  if (value?.status === "available" && !isExpiredAvailableAttachmentTicket(value)) {
    return "available";
  }
  if (isTerminalUnavailableAttachment(value)) {
    return "terminal-unavailable";
  }
  return "pending";
}

export function isResolvedLocalAttachmentAvailable(
  source: string,
  options: ImageRenderOptions = {},
): boolean {
  return readResolvedLocalAttachmentAnnouncementState(source, options) === "available";
}

export function resolveAssistantAttachmentAvailability(
  source: string,
  options: ImageRenderOptions = {},
  allowImage = false,
): AssistantAttachmentAvailability {
  if (
    options.mediaReadAllowed === false &&
    !source.startsWith("data:") &&
    !source.startsWith("blob:")
  ) {
    if (options.onMediaChange) {
      releaseChatMediaResourceOwner(options.onMediaChange);
    }
    return { status: "checking" };
  }
  if (!isLocalAssistantAttachmentSource(source)) {
    return { status: "available" };
  }
  const resource = observeAssistantAttachment(source, options);
  const cached = resource.value;
  let refreshingAvailability: Extract<
    AssistantAttachmentAvailability,
    { status: "available" }
  > | null = null;
  if (cached) {
    const now = Date.now();
    if (
      cached.status === "unavailable" &&
      cached.recoverable &&
      !cached.retryAttempted &&
      now - cached.checkedAt >= ASSISTANT_ATTACHMENT_UNAVAILABLE_RETRY_MS
    ) {
      resource.retryAttempted = true;
      resource.value = undefined;
    } else if (isExpiredAvailableAttachmentTicket(cached, now)) {
      const unavailable = createUnavailableAssistantAttachment(
        t("chat.attachments.unavailable"),
        resource.retryAttempted,
        { unconfirmed: true },
      );
      setAssistantAttachmentAvailability(resource, unavailable);
      return unavailable;
    } else if (
      cached.status === "available" &&
      cached.mediaTicket &&
      (cached.refreshAfter !== undefined
        ? cached.refreshAfter <= now
        : !cached.mediaTicketExpiresAt ||
          cached.mediaTicketExpiresAt - now <= ASSISTANT_ATTACHMENT_MEDIA_TICKET_REFRESH_SKEW_MS)
    ) {
      if (resource.pending) {
        return cached;
      }
      refreshingAvailability = cached;
    } else {
      scheduleAssistantAttachmentRefresh(resource, cached);
      return cached;
    }
  }
  if (!refreshingAvailability) {
    setAssistantAttachmentAvailability(resource, { status: "checking" });
  }
  const keepPlayableTicketForRetry = () => {
    if (!refreshingAvailability) {
      return null;
    }
    const now = Date.now();
    const expiresAt = refreshingAvailability.mediaTicketExpiresAt;
    const refreshAttempts = refreshingAvailability.refreshAttempts ?? 0;
    if (
      expiresAt === undefined ||
      expiresAt <= now ||
      refreshAttempts >= ASSISTANT_ATTACHMENT_MEDIA_TICKET_MAX_REFRESH_RETRIES
    ) {
      return null;
    }
    return {
      ...refreshingAvailability,
      refreshAfter: Math.min(now + ASSISTANT_ATTACHMENT_UNAVAILABLE_RETRY_MS, expiresAt),
      refreshAttempts: refreshAttempts + 1,
    };
  };
  const headers = buildChatMediaFetchHeaders(options.authToken);
  headers.set("Accept", "application/json");
  const controller = new AbortController();
  resource.abortController = controller;
  const timeout = setTimeout(
    () =>
      controller.abort(
        new DOMException("assistant attachment metadata fetch timed out", "TimeoutError"),
      ),
    ASSISTANT_ATTACHMENT_METADATA_FETCH_TIMEOUT_MS,
  );
  const attachmentUrl = buildAssistantAttachmentUrl(
    source,
    options.resourceBasePath,
    refreshingAvailability?.mediaTicket,
    options,
  );
  const pending = fetchControlUiResource(`${attachmentUrl}&meta=1${allowImage ? "&allow=1" : ""}`, {
    method: allowImage ? "POST" : "GET",
    headers,
    credentials: "same-origin",
    signal: controller.signal,
  })
    .then(async (res): Promise<AssistantAttachmentAvailability> => {
      if (res.status === 408 || res.status === 429 || res.status >= 500) {
        throw new Error("Attachment metadata temporarily unavailable");
      }
      if (!res.ok) {
        return createUnavailableAssistantAttachment(
          t("chat.attachments.unavailable"),
          resource.retryAttempted || res.status === 403 || res.status === 404,
        );
      }
      const payload = (await res.json()) as {
        available?: boolean;
        mediaTicket?: string;
        mediaTicketExpiresAt?: string;
        playback?: "native" | "transcode";
        sizeBytes?: number;
        durationMs?: number;
        width?: number;
        height?: number;
        code?: string;
        reason?: string;
        retryable?: boolean;
        canAllow?: boolean;
      } | null;
      if (payload?.available === false) {
        return createUnavailableAssistantAttachment(
          payload.code === "outside-allowed-folders"
            ? t("chat.attachments.outsideAllowedFolders")
            : formatUiExternalText(payload.reason, t("chat.attachments.unavailable")),
          resource.retryAttempted,
          { recoverable: payload.retryable !== false, canAllow: payload.canAllow === true },
        );
      }
      if (payload?.available === true) {
        const mediaTicket = payload.mediaTicket?.trim();
        const mediaTicketExpiresAt = Date.parse(payload.mediaTicketExpiresAt ?? "");
        if (mediaTicket && !Number.isFinite(mediaTicketExpiresAt)) {
          throw new Error("Attachment metadata has an invalid ticket expiry");
        }
        return {
          status: "available",
          ...(mediaTicket ? { mediaTicket, mediaTicketExpiresAt } : {}),
          ...(payload.playback === "native" || payload.playback === "transcode"
            ? { playback: payload.playback }
            : {}),
          ...(typeof payload.sizeBytes === "number" ? { sizeBytes: payload.sizeBytes } : {}),
          ...(typeof payload.durationMs === "number" ? { durationMs: payload.durationMs } : {}),
          ...(typeof payload.width === "number" ? { width: payload.width } : {}),
          ...(typeof payload.height === "number" ? { height: payload.height } : {}),
        };
      }
      throw new Error("Attachment metadata has no availability result");
    })
    .catch(
      () =>
        keepPlayableTicketForRetry() ??
        createUnavailableAssistantAttachment(
          t("chat.attachments.unavailable"),
          resource.retryAttempted,
          { unconfirmed: true },
        ),
    )
    .then((availability) => {
      if (resource.pending === pending && isChatMediaResourceCurrent(resource)) {
        if (availability.status === "available") {
          resource.retryAttempted = false;
        }
        setAssistantAttachmentAvailability(resource, availability);
      }
      return availability;
    })
    .finally(() => {
      clearTimeout(timeout);
      if (resource.pending === pending) {
        resource.abortController = undefined;
        resource.pending = undefined;
        notifyChatMediaResourceSubscribers(resource);
      }
    });
  resource.pending = pending;
  return refreshingAvailability ?? { status: "checking" };
}

export async function loadAssistantAttachmentAvailability(
  source: string,
  options: ImageRenderOptions = {},
  retryFailed = false,
): Promise<AssistantAttachmentAvailability | null> {
  let availability = resolveAssistantAttachmentAvailability(source, options);
  if (retryFailed && availability.status === "unavailable" && availability.recoverable) {
    retryAssistantAttachmentAvailability(source, options);
    availability = resolveAssistantAttachmentAvailability(source, options);
  }
  if (availability.status !== "checking") {
    return availability;
  }
  const resource = observeAssistantAttachment(source, options);
  await resource.pending;
  return isChatMediaResourceCurrent(resource) ? (resource.value ?? null) : null;
}

export function retryAssistantAttachmentAvailability(
  source: string,
  options: ImageRenderOptions = {},
  allowImage = false,
): void {
  if (!isLocalAssistantAttachmentSource(source)) {
    options.onMediaChange?.();
    return;
  }
  const resource = observeAssistantAttachment(source, options);
  resetAssistantAttachmentAvailability(resource);
  if (allowImage) {
    resolveAssistantAttachmentAvailability(source, options, true);
  }
  notifyChatMediaResourceSubscribers(resource);
  options.onMediaChange?.();
}

export function reportAssistantImageFailure(
  source: string,
  options: ImageRenderOptions = {},
): void {
  if (!isLocalAssistantAttachmentSource(source)) {
    return;
  }
  const resource = observeAssistantAttachment(source, options);
  if (resource.value?.status !== "available") {
    return;
  }
  resetAssistantAttachmentAvailability(resource);
  resource.retryAttempted = true;
  setAssistantAttachmentAvailability(
    resource,
    createUnavailableAssistantAttachment(t("chat.imageLightbox.loadFailed"), true, {
      unconfirmed: true,
      requiresExplicitRetry: true,
    }),
  );
  notifyChatMediaResourceSubscribers(resource);
}

function resetAssistantAttachmentAvailability(
  resource: ChatMediaResource<AssistantAttachmentAvailability>,
): void {
  resource.abortController?.abort();
  resource.abortController = undefined;
  resource.pending = undefined;
  resource.value = undefined;
  resource.retainUntil = undefined;
  resource.retryAttempted = false;
  clearChatMediaResourceRefresh(resource);
}

function createUnavailableAssistantAttachment(
  reason: string,
  retryAttempted: boolean,
  options: {
    recoverable?: boolean;
    unconfirmed?: true;
    canAllow?: boolean;
    requiresExplicitRetry?: true;
  } = {},
): Extract<AssistantAttachmentAvailability, { status: "unavailable" }> {
  return {
    status: "unavailable",
    reason,
    checkedAt: Date.now(),
    recoverable: options.recoverable !== false,
    ...(options.unconfirmed ? { unconfirmed: true } : {}),
    ...(retryAttempted ? { retryAttempted: true } : {}),
    ...(options.requiresExplicitRetry ? { requiresExplicitRetry: true } : {}),
    ...(options.canAllow ? { canAllow: true } : {}),
  };
}

function assistantAttachmentCacheScope(source: string, options: ImageRenderOptions) {
  return JSON.stringify([
    options.connectionEpoch ?? 0,
    options.resourceBasePath ?? "",
    options.authToken?.trim() ?? "",
    options.sessionKey,
    options.agentId,
    options.messageId,
    source,
  ]);
}

function readRetainedAssistantAttachment(source: string, options: ImageRenderOptions) {
  const resource = readChatMediaResource<AssistantAttachmentAvailability>(
    "assistant-attachment",
    JSON.stringify([assistantAttachmentCacheScope(source, options), options.policyKey]),
  );
  return resource &&
    !resource.discardWhenIdle &&
    resource.value?.status === "available" &&
    resource.retainUntil !== undefined &&
    resource.retainUntil > Date.now()
    ? resource
    : undefined;
}

export function takeRetainedAssistantImage(source: string, options: ImageRenderOptions = {}) {
  const resource = readRetainedAssistantAttachment(source, options);
  const image = resource?.retainedImage;
  if (resource) {
    resource.retainedImage = undefined;
  }
  return image;
}

export function retainAssistantImage(
  source: string,
  image: HTMLImageElement,
  options: ImageRenderOptions = {},
  filename?: string,
  previewWidth: 480 | 960 | 1920 = 960,
) {
  const resource = readRetainedAssistantAttachment(source, options);
  const availability = resource?.value;
  if (
    resource &&
    availability?.status === "available" &&
    image.complete &&
    image.naturalWidth > 0 &&
    image.getAttribute("src") ===
      buildAssistantAttachmentUrl(
        source,
        options.resourceBasePath,
        availability.mediaTicket,
        options,
        filename,
        "thumbnail",
        previewWidth,
      )
  ) {
    resource.retainedImage = image;
  }
}

function observeAssistantAttachment(source: string, options: ImageRenderOptions) {
  const cacheScope = assistantAttachmentCacheScope(source, options);
  const resource = observeChatMediaResource<AssistantAttachmentAvailability>(
    "assistant-attachment",
    JSON.stringify([cacheScope, options.policyKey]),
    options.onMediaChange,
    source,
    cacheScope,
  );
  resourceSessionScopes.set(resource, {
    scopeKey: assistantAttachmentSessionScope(options),
    messageId: options.messageId,
  });
  if (resource.subscribers.size > 0 && !resource.releaseAuthRecovery) {
    resource.releaseAuthRecovery = subscribeBrowserAuthRestored(() => {
      if (
        isChatMediaResourceCurrent(resource) &&
        resource.value?.status === "unavailable" &&
        !resource.value.requiresExplicitRetry
      ) {
        resetAssistantAttachmentAvailability(resource);
        notifyChatMediaResourceSubscribers(resource);
      }
    });
  }
  return resource;
}

function setAssistantAttachmentAvailability(
  resource: ChatMediaResource<AssistantAttachmentAvailability>,
  availability: AssistantAttachmentAvailability,
): void {
  if (!isChatMediaResourceCurrent(resource)) {
    return;
  }
  const sessionMeta = resourceSessionScopes.get(resource);
  const becameAvailable =
    availability.status === "available" && resource.value?.status !== "available";
  const becameTerminalUnavailable =
    isTerminalUnavailableAttachment(availability) &&
    !isTerminalUnavailableAttachment(resource.value);
  resource.value = availability;
  resource.retainedImage = undefined;
  resource.retainUntil =
    availability.status === "available"
      ? (availability.mediaTicketExpiresAt ?? Number.POSITIVE_INFINITY)
      : undefined;
  scheduleAssistantAttachmentRefresh(resource, availability);
  if (sessionMeta && (becameAvailable || becameTerminalUnavailable)) {
    const signal = localAttachmentAvailabilitySignals.get(sessionMeta.scopeKey);
    if (signal) {
      signal[1]((prev) => {
        const nextVersion = prev.version + 1;
        const nextEvents = [
          ...prev.events,
          {
            version: nextVersion,
            ...(sessionMeta.messageId ? { messageId: sessionMeta.messageId } : {}),
          },
        ].slice(-MAX_TRACKED_SETTLEMENT_EVENTS);
        return { version: nextVersion, events: nextEvents };
      });
    }
  }
}

function scheduleAssistantAttachmentRefresh(
  resource: ChatMediaResource<AssistantAttachmentAvailability>,
  availability: AssistantAttachmentAvailability,
): void {
  const refreshAt =
    availability.status === "unavailable" &&
    availability.recoverable &&
    !availability.retryAttempted
      ? availability.checkedAt + ASSISTANT_ATTACHMENT_UNAVAILABLE_RETRY_MS
      : availability.status === "available" &&
          availability.mediaTicket &&
          availability.mediaTicketExpiresAt
        ? (availability.refreshAfter ??
          availability.mediaTicketExpiresAt - ASSISTANT_ATTACHMENT_MEDIA_TICKET_REFRESH_SKEW_MS)
        : undefined;
  scheduleChatMediaResourceRefresh(resource, refreshAt, () => {
    if (resource.value !== availability) {
      return;
    }
    notifyChatMediaResourceSubscribers(resource);
  });
}

export function isManagedOutgoingMediaSource(source: string): boolean {
  try {
    const parsed = new URL(source, window.location.origin);
    return (
      parsed.origin === window.location.origin &&
      parsed.pathname.startsWith("/api/chat/media/outgoing/")
    );
  } catch {
    return false;
  }
}

export function resolveManagedMediaReaderSessionKey(
  source: string,
  options?: { sessionKey?: string },
): string | null {
  return options?.sessionKey?.trim() || resolveManagedOutgoingMediaSessionKey(source);
}

export function resolveManagedOutgoingMediaSessionKey(source: string): string | null {
  try {
    const encodedSessionKey = new URL(source, window.location.origin).pathname.split("/")[5];
    return encodedSessionKey ? decodeURIComponent(encodedSessionKey) : null;
  } catch {
    return null;
  }
}
