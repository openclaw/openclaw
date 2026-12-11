import type {
  ChannelIngressQueueClaim,
  ChannelIngressQueueRecord,
} from "openclaw/plugin-sdk/channel-outbound";
import {
  maybeResolveTextAlias,
  normalizeCommandBody,
} from "openclaw/plugin-sdk/command-auth-native";
import { isAbortRequestText } from "openclaw/plugin-sdk/command-primitives-runtime";
import { asOptionalObjectRecord, readStringField } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { TelegramSpooledUpdatePayload } from "./telegram-ingress-spool.payload.js";
import {
  isTelegramAmbientSpooledUpdate,
  isTelegramSpooledUpdateSenderAuthorized,
  type TelegramSupersedeAuthContext,
} from "./telegram-ingress-supersede-auth.js";

const TELEGRAM_OFFLINE_BACKLOG_SUPERSEDE_FENCE_MS = 60_000;

function* telegramUpdateMessages(update: unknown) {
  const root = asOptionalObjectRecord(update);
  for (const key of ["message", "edited_message", "channel_post", "edited_channel_post"] as const) {
    const message = asOptionalObjectRecord(root?.[key]);
    if (message) {
      yield message;
    }
  }
}

export function isTelegramSessionResetCommand(rawText: string, botUsername?: string): boolean {
  const alias = maybeResolveTextAlias(
    normalizeCommandBody(rawText, botUsername ? { botUsername } : undefined),
  );
  return alias === "/new" || alias === "/reset";
}

function extractUpdateDateMs(update: unknown): number | undefined {
  for (const msg of telegramUpdateMessages(update)) {
    const rawDate = msg["date"];
    if (typeof rawDate === "number" && Number.isFinite(rawDate) && rawDate > 0) {
      return rawDate * 1000;
    }
  }
  return undefined;
}

function isAgedOfflineBacklogEvent(
  event: Pick<ChannelIngressQueueRecord<TelegramSpooledUpdatePayload>, "receivedAt" | "payload">,
): boolean {
  const msgDateMs = extractUpdateDateMs(event.payload.update);
  if (msgDateMs === undefined) {
    return false;
  }
  const receivedAtMs =
    typeof event.payload.receivedAt === "number" && Number.isFinite(event.payload.receivedAt)
      ? event.payload.receivedAt
      : event.receivedAt;
  return receivedAtMs - msgDateMs > TELEGRAM_OFFLINE_BACKLOG_SUPERSEDE_FENCE_MS;
}

function extractUpdateText(update: unknown): string {
  const root = asOptionalObjectRecord(update);
  for (const msg of telegramUpdateMessages(root)) {
    const text = readStringField(msg, "text") ?? readStringField(msg, "caption");
    if (text !== undefined) {
      return text;
    }
  }
  return readStringField(asOptionalObjectRecord(root?.callback_query), "data") ?? "";
}

/**
 * Drain-level supersede predicate over raw spooled payloads.
 * Authorization is resolved from the new event's numeric sender via the same
 * ingress command gate as the old fence (CommandAuthorized).
 */
export function createShouldSupersedeTelegramSpooledPending(
  auth: Omit<TelegramSupersedeAuthContext, "cfg"> & {
    getConfig: () => TelegramSupersedeAuthContext["cfg"];
  },
) {
  const authorize = async (update: unknown) => {
    const cfg = auth.getConfig();
    const authorized = await isTelegramSpooledUpdateSenderAuthorized(update, {
      accountId: auth.accountId,
      cfg,
    });
    // The drain invokes this after all awaits and before aborting pending work.
    return authorized ? () => auth.getConfig() === cfg : false;
  };
  return async (
    newEvent: ChannelIngressQueueRecord<TelegramSpooledUpdatePayload>,
    pendingEvent: ChannelIngressQueueClaim<TelegramSpooledUpdatePayload>,
  ) => {
    const pendingUpdate = pendingEvent.payload.update;
    const newUpdate = newEvent.payload.update;
    // Ambient pending supersede still requires an authorized sender — same as the
    // old fence (post-auth). Unauthorized strangers cannot cancel pre-adoption work.
    if (
      isTelegramAmbientSpooledUpdate(pendingUpdate) &&
      !isTelegramAmbientSpooledUpdate(newUpdate)
    ) {
      return await authorize(newUpdate);
    }
    const text = extractUpdateText(newUpdate);
    if (!text) {
      return false;
    }
    const abortCommandOptions = auth.botUsername
      ? { botUsername: auth.botUsername }
      : { targetedCommandMode: "pre-identity" as const };
    const isAbort = isAbortRequestText(text, abortCommandOptions);
    const isReset = isTelegramSessionResetCommand(text, auth.botUsername);
    // Only cancellation and session reset commands discard accepted input.
    // Settings, skills, and other native commands must retain their place after it;
    // a bot_command entity identifies a command, not permission to cancel a turn.
    if (!isAbort && !isReset) {
      return false;
    }
    if (isReset) {
      const pendingText = extractUpdateText(pendingUpdate);
      if (pendingText && isTelegramSessionResetCommand(pendingText, auth.botUsername)) {
        return false;
      }
      if (isAgedOfflineBacklogEvent(newEvent) || isAgedOfflineBacklogEvent(pendingEvent)) {
        return false;
      }
    } else if (isAgedOfflineBacklogEvent(newEvent)) {
      return false;
    }
    return await authorize(newUpdate);
  };
}
