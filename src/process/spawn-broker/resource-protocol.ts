import { readProcessClockNs } from "../../infra/process-clock.js";
import type { NativeWorkerFailure } from "../../infra/worker-native-error.js";
import type { NativeResourceAuthority } from "./resource-authority.js";

export const SPAWN_BROKER_STARTUP_TIMEOUT_MS = 15_000;

export function spawnBrokerStartupNowMs(): number {
  return Number(readProcessClockNs() / 1_000_000n);
}

export type BrokerBootstrap = {
  type: "bootstrap";
  nativeResource?: NativeResourceAuthority & { generation: number };
};

export function createBrokerBootstrap(
  authority: NativeResourceAuthority | undefined,
  generation: number,
): BrokerBootstrap {
  return {
    type: "bootstrap",
    ...(authority ? { nativeResource: { ...authority, generation } } : {}),
  };
}

export class BrokerNativeResourceCloseError extends Error {
  constructor(readonly payload: unknown) {
    super("Native resource cleanup failed");
    this.name = "BrokerNativeResourceCloseError";
  }
}

export type BrokerResourceAttachment = {
  endpoint: string;
  secret: string;
  generation: number;
  startupDeadline?: number;
  id: number;
  moduleUrl: string;
  sourceLoaderUrl?: string;
  input?: unknown;
  ownerPort: boolean;
};

export type BrokerResourceRequest =
  | { type: "resource-attach"; attachment: BrokerResourceAttachment }
  | { type: "resource-seal" }
  | { type: "resource-target"; id: number; value: unknown }
  | { type: "resource-owner"; id: number; sequence: number; value: unknown }
  | { type: "resource-close"; id: number; requestId: number }
  | { type: "resource-release"; id: number };

export type BrokerResourceResponse =
  | { type: "resource-ready"; id: number; pid: number; generation: number }
  | { type: "resource-created"; id: number }
  | { type: "resource-target"; id: number; value: unknown }
  | { type: "resource-owner"; id: number; sequence: number; value: unknown }
  | { type: "resource-owner-received"; id: number; sequence: number }
  | { type: "resource-owner-rejected"; id: number; sequence: number; error: NativeWorkerFailure }
  | { type: "resource-closed"; id: number; requestId: number }
  | {
      type: "resource-close-error";
      id: number;
      requestId: number;
      error: unknown;
      resourceError: true;
    }
  | {
      type: "resource-close-error";
      id: number;
      requestId: number;
      error: NativeWorkerFailure;
      resourceError: false;
    }
  | { type: "resource-failed"; id: number; error: NativeWorkerFailure };
