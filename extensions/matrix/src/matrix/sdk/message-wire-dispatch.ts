import type { MatrixSendCurrentnessCheck } from "./send-currentness.js";

export type MatrixMessageWireDispatch = {
  roomId: string;
  eventType: "m.room.message" | "m.room.encrypted";
  transactionId: string;
  requestPath: string;
};

type MatrixMessageWireDispatchGuard = (dispatch: MatrixMessageWireDispatch) => Promise<void>;

function resolveMessageWireDispatch(
  resource: RequestInfo | URL,
  init?: RequestInit,
): MatrixMessageWireDispatch | null {
  const method = (
    init?.method ?? (resource instanceof Request ? resource.method : "GET")
  ).toUpperCase();
  if (method !== "PUT") {
    return null;
  }
  const rawUrl =
    typeof resource === "string"
      ? resource
      : resource instanceof URL
        ? resource.href
        : resource.url;
  const segments = new URL(rawUrl).pathname.split("/").filter(Boolean);
  const roomsIndex = segments.lastIndexOf("rooms");
  if (roomsIndex < 0 || segments[roomsIndex + 2] !== "send" || segments.length !== roomsIndex + 5) {
    return null;
  }
  const eventType = decodeURIComponent(segments[roomsIndex + 3] ?? "");
  if (eventType !== "m.room.message" && eventType !== "m.room.encrypted") {
    return null;
  }
  return {
    roomId: decodeURIComponent(segments[roomsIndex + 1] ?? ""),
    eventType,
    transactionId: decodeURIComponent(segments[roomsIndex + 4] ?? ""),
    requestPath: new URL(rawUrl).pathname,
  };
}

export class MatrixMessageWireDispatchGuards {
  private readonly guards = new Map<
    string,
    {
      guard?: MatrixMessageWireDispatchGuard;
      assertCurrent?: () => void;
      currentnessRejected?: true;
      wireAttempts: number;
      wireStatus?: number;
    }
  >();

  captureCurrentness(
    resource: RequestInfo | URL,
    init: RequestInit | undefined,
    fallback: MatrixSendCurrentnessCheck | undefined,
  ): MatrixSendCurrentnessCheck | undefined {
    const dispatch = resolveMessageWireDispatch(resource, init);
    const entry = dispatch ? this.guards.get(dispatch.transactionId) : undefined;
    // The scheduler restores the event's own scope, which can include a live
    // room check acquired after this transaction was registered.
    const assertCurrent = fallback ?? entry?.assertCurrent;
    return assertCurrent
      ? (phase) => {
          try {
            assertCurrent(dispatch?.eventType === "m.room.message" ? phase : undefined);
          } catch (error) {
            if (entry) {
              entry.currentnessRejected = true;
            }
            throw error;
          }
        }
      : undefined;
  }

  wasCurrentnessRejected(transactionId: string | undefined): boolean {
    return (
      transactionId !== undefined && this.guards.get(transactionId)?.currentnessRejected === true
    );
  }

  beforeRequest(resource: RequestInfo | URL, init?: RequestInit): Promise<void> | undefined {
    const dispatch = resolveMessageWireDispatch(resource, init);
    const entry = dispatch ? this.guards.get(dispatch.transactionId) : undefined;
    if (entry) {
      entry.wireAttempts += 1;
      entry.wireStatus = undefined;
    }
    return dispatch ? Promise.resolve(entry?.guard?.(dispatch)) : undefined;
  }

  recordResponse(resource: RequestInfo | URL, init: RequestInit | undefined, status: number): void {
    const dispatch = resolveMessageWireDispatch(resource, init);
    const entry = dispatch ? this.guards.get(dispatch.transactionId) : undefined;
    if (entry) {
      entry.wireStatus = status;
    }
  }

  hasSingleWireRefusal(transactionId: string): boolean {
    const entry = this.guards.get(transactionId);
    return entry?.wireAttempts === 1 && entry.wireStatus === 403;
  }

  async run<T>(params: {
    transactionId?: string;
    guard?: MatrixMessageWireDispatchGuard;
    assertCurrent?: () => void;
    run: () => Promise<T>;
  }): Promise<T> {
    if (!params.transactionId) {
      return await params.run();
    }
    if (this.guards.has(params.transactionId)) {
      throw new Error(`Matrix transaction ${params.transactionId} already has a dispatch guard`);
    }
    this.guards.set(params.transactionId, {
      wireAttempts: 0,
      guard: params.guard,
      assertCurrent: params.assertCurrent,
    });
    try {
      return await params.run();
    } finally {
      this.guards.delete(params.transactionId);
    }
  }
}
