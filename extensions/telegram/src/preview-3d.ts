import { InputFile } from "grammy";
import type { Message } from "grammy/types";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";
import { createTelegramActionGate } from "./accounts.js";
import type { TelegramPreview3d } from "./action-params.js";
import type { RegisterTelegramHandlerParams } from "./bot-handlers.types.js";
import { TELEGRAM_GENERAL_TOPIC_ID } from "./bot/helpers.js";
import type { TelegramInlineButtons } from "./button-types.js";
import { resolveTelegramInlineButtonsScope } from "./inline-buttons.js";
import { resolveTelegramPortalLink } from "./miniapp/portal-link.js";
import { recordTelegramUploadBytes } from "./request-timeouts.js";
import { resolveTelegramTargetChatType } from "./targets.js";
import type { TelegramThreadSpec } from "./thread-spec.js";

const PREVIEW_CACHE = Symbol.for("openclaw.telegram.preview3d");
export const TELEGRAM_PREVIEW_CALLBACK_PREFIX = "oc3d~";
const VIEW_LABELS = { front: "Front", side: "Side", top: "Top" };
const VIEW_TTL_MS = 15 * 60_000;
const MAX_PREVIEWS = 8;
export const MAX_TELEGRAM_PREVIEW_VIEW_BYTES = 1024 * 1024;

type View = { buffer: Buffer; fileName: string };
type Preview = { expires: number; views: Map<string, View> };
type PreviewTarget = {
  accountId: string;
  chatId: string;
  thread?: TelegramThreadSpec;
};

function previewKey(target: PreviewTarget, messageId: number) {
  const thread = target.thread;
  const topic =
    thread?.id === undefined ||
    (thread.scope === "forum" && thread.id === TELEGRAM_GENERAL_TOPIC_ID)
      ? undefined
      : [thread.scope, thread.id];
  return JSON.stringify([target.accountId, target.chatId, topic, messageId]);
}

function previews() {
  const cache = resolveGlobalMap<string, Preview>(PREVIEW_CACHE, "close-and-restart");
  const now = Date.now();
  for (const [key, value] of cache) {
    if (value.expires <= now) {
      cache.delete(key);
    }
  }
  return cache;
}

function canEditPreview(cfg: OpenClawConfig, accountId: string) {
  const enabled = createTelegramActionGate({ cfg, accountId });
  return enabled("sendMessage") && enabled("editMessage");
}

export async function prepareTelegramPreview3d(
  params: PreviewTarget & {
    cfg: OpenClawConfig;
    preview: TelegramPreview3d;
    text: string;
    loadView: (index: number) => Promise<View | undefined>;
  },
) {
  const { cfg, accountId, chatId, preview } = params;
  const scope = resolveTelegramInlineButtonsScope({ cfg, accountId });
  const type = resolveTelegramTargetChatType(chatId);
  const buttonsAllowed =
    scope === "all" ||
    scope === "allowlist" ||
    (scope === "dm" && type === "direct") ||
    (scope === "group" && type === "group");
  const link = await resolveTelegramPortalLink({
    cfg,
    accountId,
    chatId,
    portalId: preview.portalId,
  }).catch(() => undefined);
  const views = new Map<string, View>();
  const switches = [];
  if (buttonsAllowed && canEditPreview(cfg, accountId)) {
    for (const [index, name] of preview.views.entries()) {
      const view = await params.loadView(index + 1);
      if (view) {
        const data = `${TELEGRAM_PREVIEW_CALLBACK_PREFIX}${name}`;
        views.set(data, view);
        switches.push({ text: VIEW_LABELS[name], callback_data: data });
      }
    }
  }
  const buttons: TelegramInlineButtons[number][] = switches.length ? [switches] : [];
  let hint: string | undefined;
  if (buttonsAllowed && link) {
    buttons.push([
      { text: "Open 3D", ...(link.webApp ? { web_app: { url: link.url } } : { url: link.url }) },
      ...(link.webApp ? [{ text: "Sign in to Control UI", url: link.signInUrl }] : []),
    ]);
  } else {
    hint =
      link && !link.webApp
        ? `[Open 3D](${link.url})`
        : "Open Control UI → Portals to inspect the 3D model.";
  }
  return {
    text: [params.text.trim(), preview.dimensions, hint].filter(Boolean).join("\n"),
    buttons,
    remember(messageId: number) {
      if (views.size === 0) {
        return;
      }
      const cache = previews();
      cache.set(previewKey(params, messageId), { expires: Date.now() + VIEW_TTL_MS, views });
      pruneMapToMaxSize(cache, MAX_PREVIEWS);
    },
  };
}

export async function editTelegramPreview3d(params: {
  cfg: OpenClawConfig;
  accountId: string;
  api: Pick<RegisterTelegramHandlerParams["bot"]["api"], "editMessageMedia">;
  message: Message;
  thread: TelegramThreadSpec;
  data: string;
}) {
  const { cfg, accountId, message, thread, data, api } = params;
  if (!canEditPreview(cfg, accountId)) {
    return;
  }
  const key = previewKey(
    { accountId, chatId: String(message.chat.id), thread },
    message.message_id,
  );
  const view = previews().get(key)?.views.get(data);
  if (!view) {
    return;
  }
  const file = recordTelegramUploadBytes(
    new InputFile(view.buffer, view.fileName),
    view.buffer.byteLength,
  );
  await api.editMessageMedia(
    message.chat.id,
    message.message_id,
    {
      type: "photo",
      media: file,
      caption: message.caption,
      caption_entities: message.caption_entities,
    },
    { reply_markup: message.reply_markup, business_connection_id: message.business_connection_id },
  );
}
