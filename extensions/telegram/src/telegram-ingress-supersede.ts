import { projectChannelCommandText } from "openclaw/plugin-sdk/channel-inbound";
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
import { getTelegramTextParts } from "./bot/body-helpers.js";
import { renderTelegramCommandSource } from "./bot/inbound-text-entities.js";
import type { TelegramSpooledUpdatePayload } from "./telegram-ingress-spool.payload.js";
import {
  isTelegramAmbientSpooledUpdate,
  isTelegramSpooledUpdateSenderAuthorized,
  type TelegramSupersedeAuthContext,
} from "./telegram-ingress-supersede-auth.js";

function* telegramUpdateMessages(update: unknown) {
  const root = asOptionalObjectRecord(update);
  for (const key of ["message", "channel_post"] as const) {
    const message = asOptionalObjectRecord(root?.[key]);
    if (message) {
      yield message;
    }
  }
}

function isTelegramSessionResetCommand(rawText: string, botUsername?: string): boolean {
  const alias = maybeResolveTextAlias(
    normalizeCommandBody(rawText, botUsername ? { botUsername } : undefined),
  );
  return alias === "/new" || alias === "/reset";
}

function extractUpdateText(update: unknown): string {
  const root = asOptionalObjectRecord(update);
  for (const msg of telegramUpdateMessages(root)) {
    const { text, entities, commandSource } = getTelegramTextParts(msg);
    if (text) {
      return projectChannelCommandText(
        renderTelegramCommandSource(text, entities, commandSource?.ranges),
      );
    }
  }
  return readStringField(asOptionalObjectRecord(root?.callback_query), "data") ?? "";
}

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
    const text = extractUpdateText(newUpdate);
    if (!text) {
      return false;
    }
    const abortCommandOptions = auth.botUsername
      ? { botUsername: auth.botUsername }
      : { targetedCommandMode: "pre-identity" as const };
    if (
      !isAbortRequestText(text, abortCommandOptions) &&
      !isTelegramSessionResetCommand(text, auth.botUsername)
    ) {
      return false;
    }
    return await authorize(newUpdate);
  };
}
