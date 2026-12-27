import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { SESSION_REPLY_PARTS } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { SessionReplyParts } from "../api/gateway-browser-socket.ts";

type ObservedFrame =
  | { complete: false; responseId: string }
  | { complete: true; responseId?: string; text: string; byteLength: number };

/** Reads application frames while preserving the bytes observed on the wire. */
export class ControlUiWebSocketFrames {
  readonly #parts = new SessionReplyParts();
  readonly #responseBytes = new Map<string, number>();

  constructor() {
    // This passive observer does not negotiate capabilities. The actual client
    // owns negotiation, including cached feature catalogs on reconnect.
    this.#parts.confirmed = true;
  }

  sent(payload: string | Buffer): void {
    const frame = asOptionalRecord(JSON.parse(payload.toString()));
    if (typeof frame?.id === "string") {
      this.#parts.track(frame.id);
      this.#responseBytes.set(frame.id, 0);
    }
  }

  received(payload: string | Buffer): ObservedFrame | undefined {
    const raw = payload.toString();
    const packet: unknown = JSON.parse(raw);
    const partId =
      Array.isArray(packet) && packet[0] === SESSION_REPLY_PARTS && typeof packet[1] === "string"
        ? packet[1]
        : undefined;
    if (partId && this.#responseBytes.has(partId)) {
      this.#responseBytes.set(partId, this.#responseBytes.get(partId)! + Buffer.byteLength(raw));
    }
    const text = this.#parts.receive(raw);
    if (text === false && partId) {
      return { complete: false, responseId: partId };
    }
    if (typeof text !== "string") {
      return undefined;
    }
    const frame = asOptionalRecord(text === raw ? packet : JSON.parse(text));
    const id = typeof frame?.id === "string" ? frame.id : undefined;
    const byteLength = (id && this.#responseBytes.get(id)) || Buffer.byteLength(raw);
    if (id) {
      this.#parts.retire(id);
      this.#responseBytes.delete(id);
    }
    return { complete: true, responseId: id, text, byteLength };
  }

  dispose(): void {
    this.#parts.dispose();
    this.#responseBytes.clear();
  }
}
