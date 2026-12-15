import { resolveGlobalSet } from "../shared/global-singleton.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";
import type { MessageAuditEventInput } from "./audit-event-types.js";

type TrustedMessageAuditEventVariant<Event> = Event extends MessageAuditEventInput
  ? Omit<Event, "sourceId" | "sourceSequence"> & {
      sourceId?: string;
    }
  : never;

export type TrustedMessageAuditEvent = TrustedMessageAuditEventVariant<MessageAuditEventInput>;

type MessageAuditListener = (event: TrustedMessageAuditEvent) => void;

const listeners = resolveGlobalSet<MessageAuditListener>(
  Symbol.for("openclaw.messageAuditListeners"),
  "close-and-restart",
);

export function emitTrustedMessageAuditEvent(event: TrustedMessageAuditEvent): void {
  if (listeners.size === 0) {
    return;
  }
  notifyListeners(listeners, event);
}

export function onTrustedMessageAuditEvent(listener: MessageAuditListener): () => void {
  return registerListener(listeners, listener);
}

export function hasTrustedMessageAuditListeners(): boolean {
  return listeners.size > 0;
}
