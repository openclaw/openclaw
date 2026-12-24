import { createHmac } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { safeEqualSecret } from "openclaw/plugin-sdk/security-runtime";
import { readRequestBodyWithLimit } from "openclaw/plugin-sdk/webhook-ingress";
import { isSmsE164Number } from "./phone.js";
import { resolveSignalWireStatusCallbackUrl } from "./public-webhook-url.js";
import { isSameSignalWireProject, isSignalWireMessageId } from "./signalwire.js";
import type { ResolvedSmsAccount, SmsInboundMessage } from "./types.js";

const WEBHOOK_BODY_LIMIT_BYTES = 32 * 1024;
const WEBHOOK_BODY_TIMEOUT_MS = 5_000;
const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
const NUM_MEDIA_PATTERN = /^\d{1,3}$/;
const SIGNALWIRE_MAX_INBOUND_MEDIA_DOWNLOADS = 10;
export const SIGNALWIRE_SIGNATURE_HEADER = "x-signalwire-signature";
const SIGNALWIRE_CALLBACK_STATUSES = new Set([
  "queued",
  "sending",
  "sent",
  "delivered",
  "undelivered",
  "failed",
  "receiving",
  "received",
]);

export class SignalWireWebhookFormError extends Error {}

export async function readSignalWireWebhookForm(
  req: IncomingMessage,
): Promise<Record<string, string>> {
  const body = await readRequestBodyWithLimit(req, {
    maxBytes: WEBHOOK_BODY_LIMIT_BYTES,
    timeoutMs: WEBHOOK_BODY_TIMEOUT_MS,
    destroyOnLimit: false,
  });
  const contentType = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== FORM_CONTENT_TYPE) {
    throw new SignalWireWebhookFormError("SignalWire webhook body must be form encoded.");
  }
  const entries: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const [key, value] of new URLSearchParams(body)) {
    if (seen.has(key)) {
      throw new SignalWireWebhookFormError("SignalWire webhook body repeats a field.");
    }
    seen.add(key);
    entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

function signatureUrlCandidates(url: string): string[] {
  const match = /^https:\/\/([^/?#]+)(.*)$/iu.exec(url);
  if (!match) {
    return [url];
  }
  const [, authority = "", rest = ""] = match;
  // SignalWire's official validators accept the configured URL with or without the default port.
  if (authority.endsWith(":443")) {
    return [url, `https://${authority.slice(0, -4)}${rest}`];
  }
  return authority.includes(":") ? [url] : [url, `https://${authority}:443${rest}`];
}

export function verifySignalWireSignature(params: {
  signature: unknown;
  url: string;
  signingKey: string | undefined;
  form: Record<string, string>;
}): boolean {
  if (typeof params.signature !== "string" || !params.signature || !params.signingKey) {
    return false;
  }
  if (!params.url) {
    return false;
  }
  const signedFields = Object.keys(params.form)
    .toSorted()
    .map((key) => `${key}${params.form[key]}`)
    .join("");
  const { signature, signingKey } = params;
  return signatureUrlCandidates(params.url).some((candidate) =>
    safeEqualSecret(
      signature,
      createHmac("sha1", signingKey).update(`${candidate}${signedFields}`, "utf8").digest("base64"),
    ),
  );
}

function rawQuery(url: string): string {
  const queryIndex = url.indexOf("?");
  return queryIndex === -1 ? "" : url.slice(queryIndex + 1);
}

export type SignalWireWebhookRoute = { kind: "inbound" | "status"; url: string };

export function resolveSignalWireWebhookRoute(
  requestUrl: string | undefined,
  publicWebhookUrl: string,
): SignalWireWebhookRoute | undefined {
  const query = rawQuery(requestUrl ?? "");
  const statusUrl = resolveSignalWireStatusCallbackUrl(publicWebhookUrl);
  if (statusUrl && query === rawQuery(statusUrl)) {
    return { kind: "status", url: statusUrl };
  }
  const inboundUrl = publicWebhookUrl.trim();
  if (inboundUrl && query === rawQuery(inboundUrl)) {
    return { kind: "inbound", url: inboundUrl };
  }
  return undefined;
}

export function describeSignalWireCallbackStatus(form: Record<string, string>): string {
  const status = form.MessageStatus ?? "";
  return SIGNALWIRE_CALLBACK_STATUSES.has(status) ? status : "unknown";
}

export function isSignalWireInboundStatus(form: Record<string, string>): boolean {
  return form.MessageStatus === undefined || form.MessageStatus === "received";
}

export type SignalWireInboundParseResult =
  | { ok: true; message: SmsInboundMessage }
  | { ok: false; reason: string };

export function parseSignalWireInboundForm(
  form: Record<string, string>,
  account: ResolvedSmsAccount,
): SignalWireInboundParseResult {
  const messageSid = form.MessageSid;
  if (!isSignalWireMessageId(messageSid)) {
    return { ok: false, reason: "missing or invalid MessageSid" };
  }
  if (!isSameSignalWireProject(form.AccountSid, account.accountSid)) {
    return { ok: false, reason: "different SignalWire project" };
  }
  const from = form.From ?? "";
  if (!isSmsE164Number(from)) {
    return { ok: false, reason: "sender is not an E.164 phone number" };
  }
  if (form.To !== account.fromNumber) {
    return { ok: false, reason: "different recipient number" };
  }
  const rawMediaCount = form.NumMedia ?? "";
  if (rawMediaCount && !NUM_MEDIA_PATTERN.test(rawMediaCount)) {
    return { ok: false, reason: "invalid NumMedia" };
  }
  const mediaCount = rawMediaCount ? Number(rawMediaCount) : 0;
  const body = form.Body ?? "";
  if (!body && mediaCount === 0) {
    return { ok: false, reason: "empty message" };
  }
  let unavailableMediaCount = Math.max(0, mediaCount - SIGNALWIRE_MAX_INBOUND_MEDIA_DOWNLOADS);
  const media: SmsInboundMessage["media"] = [];
  for (
    let index = 0;
    index < Math.min(mediaCount, SIGNALWIRE_MAX_INBOUND_MEDIA_DOWNLOADS);
    index += 1
  ) {
    const url = form[`MediaUrl${index}`]?.trim();
    const contentType = form[`MediaContentType${index}`]?.trim();
    if (!url) {
      unavailableMediaCount += 1;
      continue;
    }
    media.push({ url, ...(contentType ? { contentType } : {}) });
  }
  return {
    ok: true,
    message: {
      messageSid,
      accountSid: account.accountSid,
      from,
      to: account.fromNumber,
      body,
      media,
      ...(unavailableMediaCount > 0 ? { unavailableMediaCount } : {}),
    },
  };
}

export function resolveSignalWireIngressIdentity(form: Record<string, string>) {
  const messageSid = form.MessageSid;
  const projectId = form.AccountSid?.toLowerCase();
  if (!isSignalWireMessageId(messageSid) || !projectId) {
    return undefined;
  }
  const eventId = `signalwire:${projectId}:${messageSid}`;
  const sender = form.From ?? "";
  return { eventId, laneKey: isSmsE164Number(sender) ? `sender:${sender}` : `event:${eventId}` };
}
