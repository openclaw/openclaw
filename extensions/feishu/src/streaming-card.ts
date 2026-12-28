import type { Client } from "@larksuiteoapi/node-sdk";
import { resolveExpiresAtMsFromDurationSeconds } from "openclaw/plugin-sdk/number-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { sliceUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { FEISHU_HTTP_TIMEOUT_MS } from "./client-timeout.js";
import { getFeishuUserAgent } from "./client.js";
import { sendFeishuMessage } from "./message-send.js";
import { resolveFeishuCardTemplate } from "./native-card.js";
import {
  createFeishuPartialReplyDeliveryError,
  createFeishuReplyDeliveryResult,
  type FeishuReplyDeliveryResult,
} from "./reply-delivery-result.js";
import type { CardHeaderConfig } from "./send.js";
import {
  captureTenantReplayAuthority,
  createManagedMessageAttempt,
  getFeishuCredentialOwner,
  INVALID_TENANT_TOKEN,
} from "./tenant-token.js";
import type { FeishuDomain } from "./types.js";

type Credentials = {
  appId: string;
  appSecret: string;
  domain?: FeishuDomain;
  httpTimeoutMs?: number;
};
type CardState = {
  cardId: string;
  messageId?: string;
  sequence: number;
  currentText: string;
  sentText: string;
  hasNote: boolean;
};

type CardKitResponse = { code?: number; msg?: string; data?: { card_id?: string } };
type TenantToken = { token: string; expiresAt: number };

type StreamingStartOptions = {
  replyToMessageId?: string;
  replyInThread?: boolean;
  rootId?: string;
  header?: CardHeaderConfig;
  note?: string;
};

const STREAMING_UPDATE_THROTTLE_MS = 160;
const STREAMING_SIGNIFICANT_DELTA_CHARS = 18;
const FEISHU_STREAMING_TOKEN_DEFAULT_LIFETIME_SECONDS = 7200;
// CardKit closes streaming_mode ten minutes after it was last enabled, then rejects
// element writes with 200850 (timed out) or 300309 (closed).
const STREAMING_CLOSED_ERROR = /\(code=(200850|300309)\)$/;

function createCardTokens() {
  let cached: TenantToken | undefined;
  let pending: Promise<TenantToken> | undefined;
  return (creds: Credentials, rejected?: TenantToken) => {
    if (rejected && cached === rejected) {
      cached = undefined;
    }
    if (cached && cached.expiresAt > Date.now() + 60_000) {
      return Promise.resolve(cached);
    }
    return (pending ??= fetchToken(creds)
      .then((next) => (cached = next))
      .finally(() => {
        pending = undefined;
      }));
  };
}

const cardTokens = new WeakMap<
  object,
  { creds: Credentials; get: ReturnType<typeof createCardTokens> }
>();
function getCardTokens(client: Client, creds: Credentials) {
  const owner = getFeishuCredentialOwner(client);
  const existing = cardTokens.get(owner);
  if (
    existing &&
    existing.creds.appId === creds.appId &&
    existing.creds.appSecret === creds.appSecret &&
    existing.creds.domain === creds.domain
  ) {
    return existing.get;
  }
  const get = createCardTokens();
  cardTokens.set(owner, { creds, get });
  return get;
}

function resolveStreamingTokenExpiresAt(value: unknown, nowMs = Date.now()): number {
  if (typeof value === "number" && Number.isFinite(value) && value <= 0) {
    return nowMs;
  }
  return (
    resolveExpiresAtMsFromDurationSeconds(value, { nowMs }) ??
    nowMs + FEISHU_STREAMING_TOKEN_DEFAULT_LIFETIME_SECONDS * 1000
  );
}

function resolveApiBase(domain?: FeishuDomain): string {
  if (domain === "lark") {
    return "https://open.larksuite.com/open-apis";
  }
  if (domain && domain !== "feishu" && domain.startsWith("http")) {
    return `${domain.replace(/\/+$/, "")}/open-apis`;
  }
  return "https://open.feishu.cn/open-apis";
}

function resolveAllowedHostnames(domain?: FeishuDomain): string[] {
  if (domain === "lark") {
    return ["open.larksuite.com"];
  }
  if (domain && domain !== "feishu" && domain.startsWith("http")) {
    try {
      return [new URL(domain).hostname];
    } catch {
      return [];
    }
  }
  return ["open.feishu.cn"];
}

function cancelUnreadResponseBody(response: Response): void {
  // A rejected response leaves its body unread; start cancellation before the
  // guarded dispatcher is released so the connection is not leaked. Do not
  // await: debug capture can tee the stream and deadlock a waiter.
  if (!response.bodyUsed) {
    void response.body?.cancel().catch(() => undefined);
  }
}

async function fetchToken(creds: Credentials): Promise<TenantToken> {
  const now = Date.now();
  const { response, release } = await fetchWithSsrFGuard({
    url: `${resolveApiBase(creds.domain)}/auth/v3/tenant_access_token/internal`,
    init: {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": getFeishuUserAgent() },
      body: JSON.stringify({ app_id: creds.appId, app_secret: creds.appSecret }),
    },
    policy: { allowedHostnames: resolveAllowedHostnames(creds.domain) },
    auditContext: "feishu.streaming-card.token",
    timeoutMs: creds.httpTimeoutMs ?? FEISHU_HTTP_TIMEOUT_MS,
  });
  let data: {
    code: number;
    msg: string;
    tenant_access_token?: string;
    expire?: number;
  };
  try {
    if (!response.ok) {
      cancelUnreadResponseBody(response);
      throw new Error(`Token request failed with HTTP ${response.status}`);
    }
    data = await readProviderJsonResponse(response, "feishu.streaming-card.token");
  } finally {
    await release();
  }
  if (data.code !== 0 || !data.tenant_access_token) {
    throw new Error(`Token error: ${data.msg}`);
  }
  return {
    token: data.tenant_access_token,
    expiresAt: resolveStreamingTokenExpiresAt(data.expire, now),
  };
}

function truncateSummary(text: string, max = 50): string {
  const clean = text.replace(/\n/g, " ").trim();
  // Slice on a code-point boundary so CardKit never receives a lone surrogate at the limit.
  return clean.length <= max ? clean : sliceUtf16Safe(clean, 0, max - 3) + "...";
}

function shouldPushStreamingUpdate(previousText: string, nextText: string): boolean {
  return (
    !previousText ||
    /[\n。！？!?；;：:]$/.test(nextText) ||
    nextText.length - previousText.length >= STREAMING_SIGNIFICANT_DELTA_CHARS
  );
}

export class FeishuStreamingSession {
  private client: Client;
  private creds: Credentials;
  private readonly getToken: (rejected?: TenantToken) => Promise<TenantToken>;
  private state: CardState | null = null;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private log?: (msg: string) => void;
  private lastUpdateTime = 0;
  private pendingText: string | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private updateThrottleMs = STREAMING_UPDATE_THROTTLE_MS;

  constructor(client: Client, creds: Credentials, log?: (msg: string) => void) {
    this.client = client;
    this.creds = creds;
    this.getToken = getCardTokens(client, creds).bind(null, creds);
    this.log = log;
  }

  private async requestCardKit(
    path: string,
    operation: string,
    action: string,
    method: "POST" | "PUT" | "PATCH",
    payload: Record<string, unknown>,
  ): Promise<CardKitResponse> {
    const auditContext = `feishu.streaming-card.${operation}`;
    const body = JSON.stringify(payload);
    const assertCurrent = captureTenantReplayAuthority();
    const request = async ({ token }: TenantToken) => {
      assertCurrent();
      const { response, release } = await fetchWithSsrFGuard({
        url: `${resolveApiBase(this.creds.domain)}/cardkit/v1/cards${path}`,
        init: {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type":
              method === "PATCH" ? "application/json; charset=utf-8" : "application/json",
            "User-Agent": getFeishuUserAgent(),
          },
          body,
        },
        policy: { allowedHostnames: resolveAllowedHostnames(this.creds.domain) },
        auditContext,
        timeoutMs: this.creds.httpTimeoutMs ?? FEISHU_HTTP_TIMEOUT_MS,
      });
      try {
        const httpFailure = !response.ok && (method === "POST" || response.status !== 400);
        const httpError = () =>
          new Error(
            `${action}${method === "POST" ? " request" : ""} failed with HTTP ${response.status}`,
          );
        if (httpFailure && response.status !== 400 && response.status !== 401) {
          cancelUnreadResponseBody(response);
          throw httpError();
        }
        const data = await readProviderJsonResponse<CardKitResponse>(response, auditContext).catch(
          (error: unknown) => {
            throw httpFailure ? httpError() : error;
          },
        );
        if (httpFailure && data.code !== INVALID_TENANT_TOKEN) {
          throw httpError();
        }
        return data;
      } finally {
        await release();
      }
    };
    assertCurrent();
    const token = await this.getToken();
    let data = await request(token);
    if (data.code === INVALID_TENANT_TOKEN) {
      assertCurrent();
      data = await request(await this.getToken(token));
    }
    if (data.code !== 0 && method !== "POST") {
      throw new Error(
        `${action} failed: ${data.msg ?? "unknown error"} (code=${String(data.code)})`,
      );
    }
    return data;
  }

  async start(
    receiveId: string,
    receiveIdType: "open_id" | "user_id" | "union_id" | "email" | "chat_id" = "chat_id",
    options?: StreamingStartOptions,
  ): Promise<void> {
    if (this.state) {
      return;
    }

    const elements: Record<string, unknown>[] = [
      { tag: "markdown", content: "", element_id: "content" },
    ];
    if (options?.note) {
      elements.push({ tag: "hr" });
      elements.push({
        tag: "markdown",
        content: `<font color='grey'>${options.note}</font>`,
        element_id: "note",
      });
    }
    const cardJson: Record<string, unknown> = {
      schema: "2.0",
      config: {
        streaming_mode: true,
        summary: { content: "[Generating...]" },
        streaming_config: { print_frequency_ms: { default: 50 }, print_step: { default: 1 } },
      },
      body: { elements },
    };
    if (options?.header) {
      cardJson.header = {
        title: { tag: "plain_text", content: options.header.title },
        template: resolveFeishuCardTemplate(options.header.template) ?? "blue",
      };
    }

    const createData = await this.requestCardKit("", "create", "Create card", "POST", {
      type: "card_json",
      data: JSON.stringify(cardJson),
    });
    if (createData.code !== 0 || !createData.data?.card_id) {
      throw new Error(`Create card failed: ${createData.msg}`);
    }
    const cardId = createData.data.card_id;
    const cardContent = JSON.stringify({ type: "card", data: { card_id: cardId } });

    // Prefer message.reply when we have a reply target — reply_in_thread
    // reliably routes streaming cards into Feishu topics, whereas
    // message.create with root_id may silently ignore root_id for card
    // references (card_id format).
    const sendRes = await sendFeishuMessage(
      { client: this.client, receiveId, receiveIdType },
      { ...options, content: cardContent, msgType: "interactive" },
      "Send card failed",
    );
    if (sendRes.code !== 0) {
      throw new Error(`Send card failed: ${sendRes.msg}`);
    }

    const messageId = sendRes.data?.message_id?.trim();
    this.state = {
      cardId,
      ...(messageId ? { messageId } : {}),
      sequence: 1,
      currentText: "",
      sentText: "",
      hasNote: Boolean(options?.note),
    };
    this.log?.(`Started streaming: cardId=${cardId}${messageId ? `, messageId=${messageId}` : ""}`);
  }

  // Re-enabling streaming_mode in card settings reopens a closed window on the same card.
  // Setting it while already on does not restart the window, so turn it off first.
  private async putElement(
    element: string,
    operation: string,
    action: string,
    body: (sequence: number) => Record<string, unknown>,
  ): Promise<void> {
    const state = this.state!;
    const put = () => {
      state.sequence += 1;
      return this.requestCardKit(
        `/${state.cardId}/elements/${element}`,
        operation,
        action,
        "PUT",
        body(state.sequence),
      );
    };
    try {
      await put();
    } catch (error) {
      if (!STREAMING_CLOSED_ERROR.test(String(error))) {
        throw error;
      }
      for (const streaming_mode of [false, true]) {
        await this.updateSettings({ streaming_mode }, "reopen", "Reopen streaming card");
      }
      await put();
    }
  }

  private async updateSettings(
    config: Record<string, unknown>,
    operation: string,
    action: string,
  ): Promise<void> {
    const state = this.state!;
    state.sequence += 1;
    await this.requestCardKit(`/${state.cardId}/settings`, operation, action, "PATCH", {
      settings: JSON.stringify({ config }),
      sequence: state.sequence,
      uuid: `c_${state.cardId}_${state.sequence}`,
    });
  }

  private async writeCardContent(
    text: string,
    replace: boolean,
    onError?: (error: unknown) => void,
  ): Promise<boolean> {
    if (!this.state) {
      return false;
    }
    try {
      await this.putElement(
        replace ? "content" : "content/content",
        replace ? "replace" : "update",
        replace ? "Replace card content" : "Update card content",
        (sequence) => ({
          ...(replace
            ? { element: JSON.stringify({ tag: "markdown", content: text, element_id: "content" }) }
            : { content: text }),
          sequence,
          uuid: `${replace ? "r" : "s"}_${this.state!.cardId}_${sequence}`,
        }),
      );
      return true;
    } catch (error) {
      onError?.(error);
      return false;
    }
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private schedulePendingFlush(): void {
    if (this.flushTimer || !this.pendingText || this.closed) {
      return;
    }
    const delayMs = Math.max(0, this.updateThrottleMs - (Date.now() - this.lastUpdateTime));
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (!this.pendingText || this.closed) {
        return;
      }
      this.lastUpdateTime = Date.now();
      void this.flushPendingUpdate().catch((error: unknown) =>
        this.log?.(`Scheduled flush update failed: ${String(error)}`),
      );
    }, delayMs);
  }

  private async flushPendingUpdate(): Promise<void> {
    this.queue = this.queue.then(async () => {
      if (!this.state || this.closed) {
        return;
      }
      const nextText = this.pendingText;
      if (!nextText) {
        return;
      }
      this.pendingText = null;
      if (nextText === this.state.sentText) {
        return;
      }
      const sent = await this.writeCardContent(nextText, false, (e) =>
        this.log?.(`Update failed: ${String(e)}`),
      );
      if (sent && this.state) {
        this.state.sentText = nextText;
      }
    });
    await this.queue;
  }

  async update(text: string): Promise<void> {
    if (!this.state || this.closed || !text) {
      return;
    }
    // The caller supplies the complete current card text. CardKit derives its own
    // display delta, so merging snapshots here can duplicate divergent reasoning.
    this.state.currentText = text;
    this.pendingText = text;
    this.clearFlushTimer();

    const shouldForceUpdate = shouldPushStreamingUpdate(this.state.sentText, text);
    const now = Date.now();
    if (!shouldForceUpdate && now - this.lastUpdateTime < this.updateThrottleMs) {
      this.schedulePendingFlush();
      return;
    }
    this.lastUpdateTime = now;
    await this.flushPendingUpdate();
  }

  private async updateNoteContent(note: string): Promise<void> {
    if (!this.state || !this.state.hasNote) {
      return;
    }
    await this.putElement("note/content", "note-update", "Update card note", (sequence) => ({
      content: `<font color='grey'>${note}</font>`,
      sequence,
      uuid: `n_${this.state!.cardId}_${sequence}`,
    })).catch((e: unknown) => this.log?.(`Note update failed: ${String(e)}`));
  }

  async closeWithResult(
    finalText?: string,
    options?: { note?: string },
  ): Promise<FeishuReplyDeliveryResult> {
    if (!this.state || this.closed) {
      return { visibleReplySent: false };
    }
    this.closed = true;
    this.clearFlushTimer();
    await this.queue;

    const text = finalText ?? this.pendingText ?? this.state.currentText;
    // A failed final rewrite does not erase previously accepted visible content.
    // sentText advances only for an accepted write; the return value reports any visible content.
    let visibleContentSent = Boolean(this.state.sentText.trim());
    let finalWriteError: unknown;

    // Only send final update if content differs from what's already displayed.
    // An explicit empty final text clears a transient preview before closeout.
    if ((text || finalText !== undefined) && text !== this.state.sentText) {
      const replace = !text.startsWith(this.state.sentText);
      const sent = await this.writeCardContent(text, replace, (e) => {
        finalWriteError = e;
        this.log?.(`Final ${replace ? "replace" : "update"} failed: ${String(e)}`);
      });
      this.state.currentText = text;
      if (sent) {
        this.state.sentText = text;
        visibleContentSent = Boolean(text.trim());
      }
    }

    if (options?.note) {
      await this.updateNoteContent(options.note);
    }

    // A rejected final write must not advertise content that CardKit never accepted.
    const acceptedText = this.state.sentText;
    let closeError: unknown;
    try {
      await this.updateSettings(
        { streaming_mode: false, summary: { content: truncateSummary(acceptedText) } },
        "close",
        "Close streaming card",
      );
    } catch (error: unknown) {
      closeError = error;
      this.log?.(`Close failed: ${String(error)}`);
    }
    const finalState = this.state;
    this.state = null;
    this.pendingText = null;

    this.log?.(`Closed streaming: cardId=${finalState.cardId}`);
    const result: FeishuReplyDeliveryResult = {
      ...createFeishuReplyDeliveryResult({
        results: [finalState],
        visibleReplySent: visibleContentSent,
        ...(visibleContentSent ? { content: finalState.sentText } : {}),
        kind: "card",
      }),
      ...(finalWriteError === undefined ? {} : { finalTextAccepted: false }),
    };
    if (finalWriteError !== undefined || closeError !== undefined) {
      const cause =
        finalWriteError !== undefined && closeError !== undefined
          ? new AggregateError(
              [finalWriteError, closeError],
              "Feishu streaming card finalization failed",
            )
          : (finalWriteError ?? closeError);
      throw createFeishuPartialReplyDeliveryError(cause, result);
    }
    return result;
  }

  async discard(): Promise<FeishuReplyDeliveryResult> {
    if (!this.state || this.closed) {
      return { visibleReplySent: false };
    }
    const { cardId, messageId } = this.state;
    if (!messageId) {
      // Accepted cards without a message receipt can still be cleared by card id.
      return this.closeWithResult("");
    }
    this.closed = true;
    this.clearFlushTimer();
    await this.queue;

    try {
      const remove = createManagedMessageAttempt(this.client, (...options) =>
        this.client.im.message.delete({ path: { message_id: messageId } }, ...options),
      );
      const response = await remove();
      if (response.code !== undefined && response.code !== 0) {
        throw new Error(`Delete streaming card message failed: ${response.msg ?? response.code}`);
      }
      this.state = null;
      this.pendingText = null;
      this.log?.(`Discarded streaming card: cardId=${cardId}`);
      return { visibleReplySent: false };
    } catch (error) {
      this.log?.(`Discard failed: ${String(error)}`);
      this.closed = false;
      // A rejected clear leaves accepted text visible; preserve its receipt and failure.
      return this.closeWithResult("");
    }
  }

  isActive(): boolean {
    return this.state !== null && !this.closed;
  }
}
