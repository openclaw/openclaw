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
import { resolveTelegramCommandText } from "./ingress.js";
import type { TelegramSpooledUpdatePayload } from "./telegram-ingress-spool.payload.js";
import {
  isTelegramAmbientSpooledUpdate,
  isTelegramSpooledUpdateSenderAuthorized,
  type TelegramSupersedeAuthContext,
} from "./telegram-ingress-supersede-auth.js";

const TELEGRAM_OFFLINE_BACKLOG_SUPERSEDE_FENCE_MS = 60_000;

function* telegramUpdateMessages(update: unknown) {
  const root = asOptionalObjectRecord(update);
  for (const key of ["message", "channel_post"] as const) {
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

function extractUpdateText(
  update: unknown,
  commandOptions: Omit<Parameters<typeof resolveTelegramCommandText>[0], "msg">,
): string {
  const root = asOptionalObjectRecord(update);
  for (const msg of telegramUpdateMessages(root)) {
    if (msg.forward_origin != null) {
      return "";
    }
    const text = resolveTelegramCommandText({ msg, ...commandOptions });
    if (text) {
      return text;
    }
  }
  return readStringField(asOptionalObjectRecord(root?.callback_query), "data") ?? "";
}

export function createShouldSupersedeTelegramSpooledPending(
  auth: Omit<TelegramSupersedeAuthContext, "cfg"> & {
    getConfig: () => TelegramSupersedeAuthContext["cfg"];
    nativeCommandNames?: ReadonlyMap<string, string>;
  },
) {
  const authorize = async (update: unknown) => {
    const cfg = auth.getConfig();
    const authorized = await isTelegramSpooledUpdateSenderAuthorized(update, {
      accountId: auth.accountId,
      cfg,
    });
    return authorized ? () => auth.getConfig() === cfg : false;
  };
  return async (
    newEvent: ChannelIngressQueueRecord<TelegramSpooledUpdatePayload>,
    pendingEvent: ChannelIngressQueueClaim<TelegramSpooledUpdatePayload>,
  ) => {
    const pendingUpdate = pendingEvent.payload.update;
    const newUpdate = newEvent.payload.update;
    if (
      isTelegramAmbientSpooledUpdate(pendingUpdate) &&
      !isTelegramAmbientSpooledUpdate(newUpdate)
    ) {
      return await authorize(newUpdate);
    }
    const text = extractUpdateText(newUpdate, auth);
    if (!text) {
      return false;
    }
    const abortCommandOptions = auth.botUsername
      ? { botUsername: auth.botUsername }
      : { targetedCommandMode: "pre-identity" as const };
    const isAbort = isAbortRequestText(text, abortCommandOptions);
    const isReset = isTelegramSessionResetCommand(text, auth.botUsername);
    if (!isAbort && !isReset) {
      return false;
    }
    if (isReset) {
      const pendingText = extractUpdateText(pendingUpdate, auth);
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
