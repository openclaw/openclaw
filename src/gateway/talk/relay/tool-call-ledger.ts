import { Buffer } from "node:buffer";

export const MAX_RELAY_TOOL_CALL_IDENTITIES = 2_048;
export const MAX_RELAY_TOOL_CALL_IDENTITY_BYTES = 1024 * 1024;

type RelayToolCallEntry = {
  agentCompleted?: true;
  providerCompleted?: true;
  cancelledTurnId?: string;
  stopped?: true;
  updated?: true;
};

export class RelayToolCallLedger {
  private readonly entries = new Map<string, RelayToolCallEntry>();
  private retainedBytes = 0;
  private overflowReported = false;

  constructor(
    private readonly options: {
      onOverflow: () => void;
    },
  ) {}

  get size(): number {
    return this.entries.size;
  }

  has(callId: string): boolean {
    return this.entries.has(callId);
  }

  tryAdmit(callIds: Iterable<string>): boolean {
    const additions = [...new Set(callIds)].filter((callId) => callId && !this.entries.has(callId));
    const additionBytes = additions.reduce(
      (total, callId) => total + Buffer.byteLength(callId, "utf8"),
      0,
    );
    if (
      this.entries.size + additions.length > MAX_RELAY_TOOL_CALL_IDENTITIES ||
      this.retainedBytes + additionBytes > MAX_RELAY_TOOL_CALL_IDENTITY_BYTES
    ) {
      if (!this.overflowReported) {
        this.overflowReported = true;
        this.options.onOverflow();
      }
      return false;
    }
    for (const callId of additions) {
      this.entries.set(callId, {});
    }
    this.retainedBytes += additionBytes;
    return true;
  }

  private mark(callIds: Iterable<string>, mutate: (entry: RelayToolCallEntry) => void): boolean {
    const retainedCallIds = [...callIds];
    if (!this.tryAdmit(retainedCallIds)) {
      return false;
    }
    for (const callId of retainedCallIds) {
      const entry = this.entries.get(callId);
      if (entry) {
        mutate(entry);
      }
    }
    return true;
  }

  isAgentCompleted(callId: string): boolean {
    return this.entries.get(callId)?.agentCompleted === true;
  }

  markAgentCompleted(callIds: Iterable<string>): boolean {
    return this.mark(callIds, (entry) => {
      entry.agentCompleted = true;
      delete entry.cancelledTurnId;
    });
  }

  deleteAgentCompleted(callId: string): void {
    delete this.entries.get(callId)?.agentCompleted;
  }

  isProviderCompleted(callId: string): boolean {
    return this.entries.get(callId)?.providerCompleted === true;
  }

  markProviderCompleted(callIds: Iterable<string>): boolean {
    return this.mark(callIds, (entry) => {
      entry.providerCompleted = true;
    });
  }

  clearProviderCompleted(): void {
    for (const entry of this.entries.values()) {
      delete entry.providerCompleted;
    }
  }

  isStopped(callId: string): boolean {
    return this.entries.get(callId)?.stopped === true;
  }

  clearStopped(callId: string): void {
    delete this.entries.get(callId)?.stopped;
  }

  markStopped(callIds: Iterable<string>): boolean {
    return this.mark(callIds, (entry) => {
      entry.stopped = true;
    });
  }

  isUpdated(callId: string): boolean {
    return this.entries.get(callId)?.updated === true;
  }

  markUpdated(callIds: Iterable<string>): boolean {
    return this.mark(callIds, (entry) => {
      entry.updated = true;
    });
  }

  hasCancelled(callId: string): boolean {
    return this.entries.get(callId)?.cancelledTurnId !== undefined;
  }

  cancelledTurnId(callId: string): string | undefined {
    return this.entries.get(callId)?.cancelledTurnId;
  }

  markCancelled(callIds: Iterable<string>, turnId: string): boolean {
    return this.mark(callIds, (entry) => {
      if (!entry.agentCompleted && entry.cancelledTurnId === undefined) {
        entry.cancelledTurnId = turnId;
      }
    });
  }

  deleteCancelled(callId: string): void {
    delete this.entries.get(callId)?.cancelledTurnId;
  }

  cancelledCallIds(): string[] {
    return [...this.entries]
      .filter(([, entry]) => entry.cancelledTurnId !== undefined)
      .map(([callId]) => callId);
  }

  clearCancelled(): void {
    for (const entry of this.entries.values()) {
      delete entry.cancelledTurnId;
    }
  }
}
