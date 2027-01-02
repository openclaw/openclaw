import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type SessionSendDeliveryEndpoint = {
  agentId: string;
  sessionKey: string;
  sessionId: string;
  lifecycleRevision?: string;
};

type SessionSendDelivery = {
  version: 1;
  runId: string;
  source: SessionSendDeliveryEndpoint;
  target: SessionSendDeliveryEndpoint;
  sandboxed: boolean;
  message: string;
  oneWay?: boolean;
};

type Admission = { delivery: SessionSendDelivery };
const admission = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionSendDeliveryAdmission"),
  () => new AsyncLocalStorage<Admission | undefined>(),
);

export function withSessionSendDelivery<T>(value: Admission, run: () => T): T {
  return admission.run(value, run);
}

export function bindSessionSendDeliveryContext<T>(run: () => T): () => T {
  const value = admission.getStore();
  return () => admission.run(value, run);
}

export function sessionSendReplyBelongsToPeer({ source, target }: Admission["delivery"]): boolean {
  return source.sessionKey !== target.sessionKey || source.agentId !== target.agentId;
}

export function readSessionSendDeliveryAdmission(params: {
  runId: string;
  sessionKey?: string;
  sessionId: string;
  agentId: string;
}): Admission | undefined {
  const value = admission.getStore();
  return value?.delivery.runId === params.runId &&
    value.delivery.target.sessionKey === params.sessionKey &&
    value.delivery.target.sessionId === params.sessionId &&
    value.delivery.target.agentId === params.agentId
    ? value
    : undefined;
}
