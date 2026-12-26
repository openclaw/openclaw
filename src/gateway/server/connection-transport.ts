import type { Result } from "@openclaw/normalization-core/result";
import type {
  GatewayWsPresenceMode,
  GatewayWsSessionEventAttribution,
} from "../../infra/diagnostic-rpc-types.js";
import type { GatewayRole } from "../role-policy.types.js";
import type { SerializedGatewayFrame } from "../serialized-json.js";
import type { createOperatorWriteQueue } from "./operator-write-queue.js";

export type GatewayConnectionFrame = Buffer | ArrayBuffer | Buffer[];

export type GatewayFrameWriteObserver = (frameBytes: number) => (error?: Error) => void;

export type GatewayConnectionTransport = {
  background?: ReturnType<typeof createOperatorWriteQueue>;
  readonly readyState: number;
  readonly bufferedAmount: number;
  readonly bytesWritten?: number;
  readonly acceptsDeflatedSegments?: boolean;
  recordEventSent?(
    event: string,
    frame: Buffer | SerializedGatewayFrame,
    sessionEvent?: GatewayWsSessionEventAttribution,
    presenceMode?: GatewayWsPresenceMode,
    wireBytes?: number | void,
  ): void;
  batchWrites?(): void;
  sendUncompressed?(frame: string, callback?: (error?: Error) => void): void;
  send(frame: string, callback?: (error?: Error) => void): number | void;
  send(
    frame: Buffer | SerializedGatewayFrame,
    options: { binary: false },
    callback?: (error?: Error) => void,
  ): number | void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: "message", listener: (data: GatewayConnectionFrame) => void): unknown;
  off(event: "message", listener: (data: GatewayConnectionFrame) => void): unknown;
  off(event: "close", listener: (code: number, reason: Buffer) => void): unknown;
  once(event: "message", listener: (data: GatewayConnectionFrame) => void): unknown;
  once(event: "close", listener: (code: number, reason: Buffer) => void): unknown;
};

export type PrepareGatewayAuthenticatedReceive = (
  role: GatewayRole,
) => Result<() => void, { cause: string; message: string }>;
