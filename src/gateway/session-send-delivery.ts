import { AsyncLocalStorage } from "node:async_hooks";
import type { SubagentLaunchOrigin } from "../config/sessions/types.js";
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
};

type Admission = { delivery: SessionSendDelivery; restrictedOrigin?: SubagentLaunchOrigin | null };
export type SessionSendLaunchRestriction = Pick<SessionSendDelivery, "runId" | "target"> & {
  origin: SubagentLaunchOrigin | null;
};
const admission = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionSendDeliveryAdmission"),
  () => new AsyncLocalStorage<Admission | SessionSendLaunchRestriction | undefined>(),
);

export function withSessionSendLaunchRestriction<T>(
  value: SessionSendLaunchRestriction,
  run: () => T,
): T {
  return admission.run(value, run);
}

export function withSessionSendDelivery<T>(value: Pick<Admission, "delivery">, run: () => T): T {
  const pending = admission.getStore();
  const { runId, target } = value.delivery;
  if (
    pending &&
    "origin" in pending &&
    pending.runId === runId &&
    pending.target.sessionKey === target.sessionKey &&
    pending.target.sessionId === target.sessionId &&
    pending.target.agentId === target.agentId
  ) {
    return admission.run({ ...value, restrictedOrigin: pending.origin }, run);
  }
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
  return value &&
    "delivery" in value &&
    value.delivery.runId === params.runId &&
    value.delivery.target.sessionKey === params.sessionKey &&
    value.delivery.target.sessionId === params.sessionId &&
    value.delivery.target.agentId === params.agentId
    ? value
    : undefined;
}
