import { Buffer } from "node:buffer";

// Providers commonly cap native calls at 1,024, while the relay can retain both
// a provider id and a synthetic owner-facing alias for one lifecycle.
export const MAX_RELAY_TOOL_CALL_IDENTITIES = 2_048;
export const MAX_RELAY_TOOL_CALL_IDENTITY_BYTES = 1024 * 1024;

type RelayToolCallEntry = {
  agentCompleted?: true;
  providerCompleted?: true;
  cancellation?: { turnId: string; userStopped: boolean };
};

export class RelayToolCallLedger {
  // Identities remain for the session lifetime even when individual terminal
  // facts clear, so late events cannot regain admission after capacity pressure.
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
      // Completion is terminal for the owner-facing call. Do not let stale
      // cancellation metadata route a later result through cancellation again.
      entry.agentCompleted = true;
      delete entry.cancellation;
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

  hasCancelled(callId: string): boolean {
    return this.entries.get(callId)?.cancellation !== undefined;
  }

  cancelledTurnId(callId: string): string | undefined {
    return this.entries.get(callId)?.cancellation?.turnId;
  }

  wasStoppedByUser(callId: string): boolean {
    return this.entries.get(callId)?.cancellation?.userStopped === true;
  }

  markCancelled(callIds: Iterable<string>, turnId: string, userStopped = false): boolean {
    return this.mark(callIds, (entry) => {
      // The first cancel owns the original turn until completion. Retries and
      // late cancellation events must not replace or revive that lifecycle fact.
      if (!entry.agentCompleted && entry.cancellation === undefined) {
        entry.cancellation = { turnId, userStopped };
      }
    });
  }

  deleteCancelled(callId: string): void {
    delete this.entries.get(callId)?.cancellation;
  }

  cancelledCallIds(): string[] {
    return [...this.entries]
      .filter(([, entry]) => entry.cancellation !== undefined)
      .map(([callId]) => callId);
  }

  clearCancelled(): void {
    for (const entry of this.entries.values()) {
      delete entry.cancellation;
    }
  }
}
