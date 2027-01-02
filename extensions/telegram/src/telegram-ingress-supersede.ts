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
import { TELEGRAM_STOP_CALLBACK_DATA } from "./native-command-callback-data.js";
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

export function isTelegramStopUpdate(
  update: unknown,
  options: { botUsername?: string; nativeCommandNames?: ReadonlyMap<string, string> },
): update is object {
  const callback = asOptionalObjectRecord(asOptionalObjectRecord(update)?.callback_query);
  if (callback) {
    return callback.data === TELEGRAM_STOP_CALLBACK_DATA;
  }
  return isAbortRequestText(
    extractUpdateText(update, options),
    options.botUsername
      ? { botUsername: options.botUsername }
      : { targetedCommandMode: "pre-identity" },
  );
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
    if (
      !isAbortRequestText(text, abortCommandOptions) &&
      !isTelegramSessionResetCommand(text, auth.botUsername)
    ) {
      return false;
    }
    return await authorize(newUpdate);
  };
}
