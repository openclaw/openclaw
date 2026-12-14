import { createMessageReceiptFromOutboundResults } from "openclaw/plugin-sdk/channel-outbound";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { resolveMarkdownTableMode } from "openclaw/plugin-sdk/markdown-table-runtime";
import { requireRuntimeConfig } from "openclaw/plugin-sdk/plugin-config-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import { ssrfPolicyFromPrivateNetworkOptIn } from "openclaw/plugin-sdk/ssrf-runtime";
import { convertMarkdownTables } from "openclaw/plugin-sdk/text-chunking";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { fetchWithSsrFGuard } from "../runtime-api.js";
import { resolveNextcloudTalkAccount } from "./accounts.js";
import { readNextcloudTalkErrorBody } from "./guarded-response.js";
import { stripNextcloudTalkTargetPrefix } from "./normalize.js";
import { getOptionalNextcloudTalkRuntime } from "./runtime.js";
import { generateNextcloudTalkSignature } from "./signature.js";
import type { CoreConfig, NextcloudTalkSendResult } from "./types.js";

const NEXTCLOUD_TALK_ERROR_SNIPPET_MAX_CHARS = 200;
const NEXTCLOUD_TALK_SEND_TIMEOUT_MS = 30_000;

function collapseErrorSnippet(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length > NEXTCLOUD_TALK_ERROR_SNIPPET_MAX_CHARS) {
    return `${truncateUtf16Safe(collapsed, NEXTCLOUD_TALK_ERROR_SNIPPET_MAX_CHARS)}…`;
  }
  return collapsed;
}

type NextcloudTalkSendOpts = {
  cfg: CoreConfig;
  accountId?: string;
  replyTo?: string;
};

function resolveNextcloudTalkSendContext(opts: NextcloudTalkSendOpts) {
  const cfg = requireRuntimeConfig(opts.cfg, "Nextcloud Talk send") as CoreConfig;
  const account = resolveNextcloudTalkAccount({ cfg, accountId: opts.accountId });
  const baseUrl = account.baseUrl;
  const secret = account.secret;

  if (!baseUrl) {
    throw new Error(
      `Nextcloud Talk baseUrl missing for account "${account.accountId}" (set channels.nextcloud-talk.baseUrl).`,
    );
  }
  if (!secret) {
    throw new Error(
      account.tokenStatus === "configured_unavailable"
        ? `Nextcloud Talk bot secret is configured but unavailable for account "${account.accountId}" (check the configured channels.nextcloud-talk.botSecret/botSecretFile).`
        : `Nextcloud Talk bot secret missing for account "${account.accountId}" (set channels.nextcloud-talk.botSecret/botSecretFile or NEXTCLOUD_TALK_BOT_SECRET for default).`,
    );
  }

  return { cfg, account, baseUrl, secret };
}

function normalizeRoomToken(to: string): string {
  const normalized = stripNextcloudTalkTargetPrefix(to);
  if (!normalized) {
    throw new Error("Room token is required for Nextcloud Talk sends");
  }
  return normalized;
}

async function postNextcloudTalkBot(params: {
  context: ReturnType<typeof resolveNextcloudTalkSendContext>;
  path: string;
  payload: object;
  signedValue: string;
  requireExactTarget?: boolean;
  auditContext: string;
  beforeRequest?: () => void;
}) {
  const { account, baseUrl, secret } = params.context;
  const { random, signature } = generateNextcloudTalkSignature({
    body: params.signedValue,
    secret,
  });
  const url = `${baseUrl}/ocs/v2.php/apps/spreed/api/v1/bot/${params.path}`;
  const guarded = await fetchWithSsrFGuard({
    url,
    beforeRequest: params.beforeRequest,
    ...(params.requireExactTarget ? { maxRedirects: 0 } : {}),
    init: {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(params.requireExactTarget ? { Accept: "application/json" } : {}),
        "OCS-APIRequest": "true",
        "X-Nextcloud-Talk-Bot-Random": random,
        "X-Nextcloud-Talk-Bot-Signature": signature,
      },
      body: JSON.stringify(params.payload),
    },
    auditContext: params.auditContext,
    policy: ssrfPolicyFromPrivateNetworkOptIn(
      account.config.network?.dangerouslyAllowPrivateNetwork,
    ),
    timeoutMs: NEXTCLOUD_TALK_SEND_TIMEOUT_MS,
  });
  return {
    ...guarded,
    signature,
    confirmedEndpoint:
      params.requireExactTarget === true &&
      guarded.finalUrl === url &&
      !guarded.response.redirected &&
      (!guarded.response.url || guarded.response.url === new URL(url).href),
  };
}

export async function sendMessageNextcloudTalk(
  to: string,
  text: string,
  opts: NextcloudTalkSendOpts & {
    silent?: boolean;
    onPlatformSendDispatch?: () => Promise<void>;
    assertDirectAdapterHandoff?: () => void;
    requireExactTarget?: boolean;
  },
): Promise<NextcloudTalkSendResult> {
  const context = resolveNextcloudTalkSendContext(opts);
  const { cfg, account } = context;
  const roomToken = normalizeRoomToken(to);

  if (!text?.trim()) {
    throw new Error("Message must be non-empty for Nextcloud Talk sends");
  }

  const tableMode = resolveMarkdownTableMode({
    cfg,
    channel: "nextcloud-talk",
    accountId: account.accountId,
  });
  const message = convertMarkdownTables(text.trim(), tableMode);

  await opts.onPlatformSendDispatch?.();
  let attempted = false;
  const { response, release, signature, confirmedEndpoint } = await postNextcloudTalkBot({
    context,
    path: `${roomToken}/message`,
    payload: {
      message,
      replyTo: opts.replyTo || undefined,
      ...(opts.silent ? { silent: true } : {}),
    },
    signedValue: message,
    requireExactTarget: opts.requireExactTarget,
    beforeRequest: opts.requireExactTarget
      ? () => {
          opts.assertDirectAdapterHandoff?.();
          attempted = true;
        }
      : opts.assertDirectAdapterHandoff,
    auditContext: "nextcloud-talk-send",
  }).catch((error: unknown) => {
    if (
      !opts.requireExactTarget ||
      attempted ||
      error instanceof PlatformMessageNotDispatchedError
    ) {
      throw error;
    }
    throw new PlatformMessageNotDispatchedError(
      error instanceof Error ? error.message : "Talk could not start the request.",
      { cause: error },
    );
  });

  try {
    if (!response.ok) {
      const errorBody = collapseErrorSnippet(await readNextcloudTalkErrorBody(response, signature));
      const status = response.status;
      let errorMsg = `Nextcloud Talk send failed (${status})`;

      if (status === 400) {
        errorMsg = `Nextcloud Talk: bad request - ${errorBody || "invalid message format"}`;
      } else if (status === 401) {
        errorMsg =
          "Nextcloud Talk: bot send was rejected - check the bot secret and check that the bot was installed with --feature response";
      } else if (status === 403) {
        errorMsg = "Nextcloud Talk: forbidden - bot may not have permission in this room";
      } else if (status === 404) {
        errorMsg = `Nextcloud Talk: room not found (token=${roomToken})`;
      } else if (errorBody) {
        errorMsg = `Nextcloud Talk send failed: ${errorBody}`;
      }

      const failure = new Error(errorMsg);
      if (opts.requireExactTarget) {
        Object.defineProperty(failure, "status", { value: status });
        if (status === 400 || status === 401 || status === 403 || status === 404) {
          Object.defineProperty(failure, "deliveryStatus", { value: "rejected" });
        }
      }
      throw failure;
    }

    let messageId = "unknown";
    let acceptedInRoom = false;
    let acknowledgedWithoutId = false;
    let timestamp: number | undefined;
    try {
      const data = await readProviderJsonResponse<{
        ocs?: {
          meta?: { status?: string; statuscode?: number };
          data?: null | {
            token?: string;
            roomToken?: string;
            conversationId?: string;
            id?: number | string;
            timestamp?: number;
          };
        };
      }>(response, "Nextcloud Talk send");
      const posted = data.ocs?.data;
      const meta = data.ocs?.meta;
      const directRoom = confirmedEndpoint && /^[a-zA-Z0-9_-]+$/u.test(roomToken);
      if (!opts.requireExactTarget) {
        if (posted?.id != null) {
          messageId = String(posted.id);
          acceptedInRoom = true;
        }
      } else if (
        directRoom &&
        response.status === 201 &&
        meta?.status === "ok" &&
        meta.statuscode === 201 &&
        posted === null
      ) {
        messageId = "";
        acknowledgedWithoutId = true;
      } else if (typeof posted?.id === "string" || typeof posted?.id === "number") {
        messageId = String(posted.id);
        acceptedInRoom =
          directRoom &&
          (meta?.status === undefined || meta.status === "ok") &&
          (meta?.statuscode === undefined || meta.statuscode === response.status) &&
          [posted.token, posted.roomToken, posted.conversationId].every(
            (value) => value === undefined || value === roomToken,
          );
      }
      if (typeof data.ocs?.data?.timestamp === "number") {
        timestamp = data.ocs.data.timestamp;
      }
    } catch {}

    getOptionalNextcloudTalkRuntime()?.channel.activity.record({
      channel: "nextcloud-talk",
      accountId: account.accountId,
      direction: "outbound",
    });

    const receiptMessageId = messageId.trim();
    return {
      messageId,
      roomToken,
      ...(acknowledgedWithoutId
        ? { target: { kind: "room", id: roomToken, acknowledgedWithoutId: true } }
        : {}),
      receipt: createMessageReceiptFromOutboundResults({
        results:
          receiptMessageId && receiptMessageId !== "unknown"
            ? [
                {
                  channel: "nextcloud-talk",
                  messageId: receiptMessageId,
                  ...(acceptedInRoom ? { conversationId: roomToken } : {}),
                },
              ]
            : [],
        kind: "text",
        ...(opts.replyTo ? { replyToId: opts.replyTo } : {}),
      }),
      timestamp,
    };
  } finally {
    await release();
  }
}

export async function sendReactionNextcloudTalk(
  roomToken: string,
  messageId: string,
  reaction: string,
  opts: Omit<NextcloudTalkSendOpts, "replyTo">,
): Promise<void> {
  const context = resolveNextcloudTalkSendContext(opts);
  const normalizedToken = normalizeRoomToken(roomToken);

  const { response, release, signature } = await postNextcloudTalkBot({
    context,
    path: `${normalizedToken}/reaction/${messageId}`,
    payload: { reaction },
    signedValue: reaction,
    auditContext: "nextcloud-talk-reaction",
  });

  try {
    if (!response.ok) {
      const errorBody = collapseErrorSnippet(await readNextcloudTalkErrorBody(response, signature));
      throw new Error(`Nextcloud Talk reaction failed: ${response.status} ${errorBody}`.trim());
    }
  } finally {
    await release();
  }
}
