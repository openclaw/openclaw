import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { sendHttpRequestRejection } from "../infra/http-request-lifecycle.js";
import { deleteMediaBuffer, saveMediaStream, type SavedMedia } from "../media/store.js";
import { discardPreparedInboundMedia } from "./chat-attachments.js";
import { sendGatewayAuthFailure, sendJson } from "./http-common.js";
import { selectGatewayHttpAuthorization } from "./http-header-value.js";
import { rejectDisabledGatewayUpload } from "./http-upload-policy.js";
import type { GatewayClient } from "./server-methods/client-types.js";

type Binding = { sessionKey: string; agentId?: string; idempotencyKey: string };
type Slot = {
  id: string;
  ticket: string;
  index: number;
  connection: AbortSignal;
  binding: Binding;
  size: number;
  busy: boolean;
  rejectBody?: () => void;
  saved?: SavedMedia & { contentType: string };
  dispose: () => void;
};
const CHAT_VIDEO_RESERVATION_TTL_MS = 5 * 60_000;
const slots = new Map<string, Slot>();
const tickets = new Map<string, Slot>();

export function reserveChatVideo(
  client: GatewayClient | null,
  binding: Binding,
  size: number,
  limit: number,
  index: number,
) {
  const connection = client?.connectionSignal;
  if (
    !connection ||
    connection.aborted ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index >= 16 ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > limit
  ) {
    throw new Error("This video exceeds the available upload limit or the connection closed.");
  }
  let reserved = 0;
  for (const slot of slots.values()) {
    if (slot.connection !== connection) {
      continue;
    }
    if (
      slot.index === index &&
      slot.binding.sessionKey === binding.sessionKey &&
      slot.binding.agentId === binding.agentId &&
      slot.binding.idempotencyKey === binding.idempotencyKey
    ) {
      if (size !== slot.size || (slot.busy && !slot.saved)) {
        throw new Error("The previous video upload has not finished.");
      }
      return { id: slot.id, ...(slot.saved ? {} : { ticket: slot.ticket }) };
    }
    reserved += slot.size;
  }
  if (slots.size >= 64 || reserved + size > limit) {
    throw new Error("Finish or cancel the existing upload before trying again.");
  }
  const id = randomUUID();
  const ticket = randomBytes(32).toString("base64url");
  const dispose = () => {
    clearTimeout(expiry);
    connection.removeEventListener("abort", expire);
    slots.delete(id);
    tickets.delete(ticket);
    if (slot.saved) {
      void discardPreparedInboundMedia([slot.saved]);
    }
  };
  const slot: Slot = {
    id,
    ticket,
    index,
    connection,
    binding,
    size,
    busy: false,
    dispose,
  };
  const expire = () => (slot.rejectBody ?? dispose)();
  const expiry = setTimeout(expire, CHAT_VIDEO_RESERVATION_TTL_MS).unref();
  slots.set(id, slot);
  tickets.set(ticket, slot);
  connection.addEventListener("abort", expire, { once: true });
  return { id, ticket };
}

export async function receiveChatVideo(
  req: IncomingMessage,
  res: ServerResponse,
  clients: ReadonlySet<GatewayClient>,
) {
  res.setHeader("Cache-Control", "no-store");
  const selected = selectGatewayHttpAuthorization(req);
  if (!selected.ok) {
    sendGatewayAuthFailure(res, selected);
    return true;
  }
  const ticket =
    selected.token && /^[A-Za-z0-9_-]{43}$/.test(selected.token) ? selected.token : undefined;
  const slot = ticket && tickets.get(ticket);
  if (
    req.method !== "PUT" ||
    !slot ||
    slot.busy ||
    slot.saved ||
    !Array.from(clients).some(
      (client) => client.connectionSignal === slot.connection && !client.invalidated,
    )
  ) {
    sendJson(res, 404, { error: "Upload unavailable." });
    return true;
  }
  if (rejectDisabledGatewayUpload(res, true)) {
    slot.dispose();
    return true;
  }
  if (Number(req.headers["content-length"]) !== slot.size) {
    slot.dispose();
    sendJson(res, 400, { error: "Video size changed." });
    return true;
  }
  slot.busy = true;
  const rejectBody = () => {
    if (!tickets.has(ticket)) {
      return;
    }
    clearTimeout(bodyTimer);
    slot.dispose();
    void sendHttpRequestRejection(
      req,
      res,
      408,
      JSON.stringify({ error: "Video upload timed out." }),
      "application/json; charset=utf-8",
    );
  };
  slot.rejectBody = rejectBody;
  const bodyTimer = setTimeout(
    rejectBody,
    resolveTimeoutMs("gateway.chat-video-upload.reserve-chat-video", 5 * 60_000),
  ).unref();
  const finishBody = () => {
    clearTimeout(bodyTimer);
    slot.rejectBody = undefined;
  };
  req.once("end", finishBody);
  try {
    const saved = await saveMediaStream(
      req,
      undefined,
      "inbound",
      slot.size,
      undefined,
      undefined,
      {
        durable: true,
        assertCommitAllowed() {
          if (!tickets.has(ticket)) {
            throw new Error("Upload expired.");
          }
        },
      },
    );
    if (
      !tickets.has(ticket) ||
      saved.size !== slot.size ||
      !saved.contentType?.startsWith("video/")
    ) {
      await deleteMediaBuffer(saved.id, "inbound");
      throw new Error("Incomplete or unsupported video.");
    }
    slot.saved = { ...saved, contentType: saved.contentType };
    tickets.delete(ticket);
    res.writeHead(204);
    res.end();
  } catch {
    slot.dispose();
    if (!res.destroyed && !res.headersSent) {
      sendJson(res, 400, { error: "Video upload did not finish. Try again." });
    }
  } finally {
    finishBody();
    req.off("end", finishBody);
  }
  return true;
}

export function claimChatVideo(
  client: GatewayClient | null | undefined,
  binding: Binding,
  id: string,
): SavedMedia & { contentType: string } {
  const slot = slots.get(id);
  if (
    !slot?.saved ||
    slot.connection !== client?.connectionSignal ||
    slot.binding.sessionKey !== binding.sessionKey ||
    slot.binding.agentId !== binding.agentId ||
    slot.binding.idempotencyKey !== binding.idempotencyKey
  ) {
    throw new Error("This video is no longer available for this message. Try sending it again.");
  }
  const saved = slot.saved;
  slot.saved = undefined;
  slot.dispose();
  return saved;
}
