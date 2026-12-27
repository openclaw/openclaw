import type { SessionEventTarget } from "../auto-reply/reply/session-event-contract.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";

export type NodeSystemRunEventSource = {
  expectedTarget: SessionEventTarget;
  release: () => void;
};

export type OnDispatchContention = (revalidate: () => Promise<boolean>) => void;

export type NodeInvokeParams = {
  nodeId: string;
  expectedConnId?: string;
  expectedPairingGeneration?: string;
  command: string;
  params?: unknown;
  timeoutMs?: number;
  deadlineAtMs?: number;
  idleTimeoutMs?: number;
  onProgress?: (chunk: string) => void;
  signal?: AbortSignal;
  idempotencyKey?: string;
  sessionKey?: string;
  turnSource?: DeliveryContext;
  prepareSystemRunEventSource?: (
    sessionKey: string,
  ) => Promise<NodeSystemRunEventSource | undefined>;
  onDispatchReady?: (invokeId: string, deadlineAtMs?: number) => void;
  authorizeDispatch?: () => Promise<boolean>;
  isDispatchAuthorized?: (onContention?: OnDispatchContention) => boolean;
};

export type NodeInvokeResult = {
  ok: boolean;
  payload?: unknown;
  payloadJSON?: string | null;
  error?: { code?: string; message?: string; details?: unknown } | null;
};
