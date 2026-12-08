import type { GatewayBrowserClient } from "../../api/gateway.ts";

type ReadyDictation = { recordingId: string; status: "ready"; text: string };
type RecoveryResult = {
  recordings: ({ recordingId: string; status: "pending" } | ReadyDictation)[];
};

export type ComposerDictationRecoveryTarget = {
  sessionId: string;
  save: (recordingIds: readonly string[], update: () => void) => Promise<boolean>;
  restore: (
    recordings: readonly ReadyDictation[],
    canRestore: () => boolean,
    insert: boolean,
  ) => Promise<
    | { status: "needs-insert" }
    | { status: "handled"; acknowledge: readonly string[]; restored: boolean }
    | undefined
  >;
};

const RECOVERY_INTERVAL_MS = 2_000;
const RECOVERY_POLL_LIMIT = 64;

export class ComposerDictationRecovery {
  private remaining = RECOVERY_POLL_LIMIT;
  private timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  private ready: ReadyDictation[] = [];
  private pending = false;
  private applying = false;
  private awaitingInsert = false;
  private disposed = false;

  constructor(
    readonly client: GatewayBrowserClient,
    readonly sessionKey: string,
    readonly sessionId: string,
    private readonly target: ComposerDictationRecoveryTarget,
    private readonly canApply: () => boolean,
    private readonly onChange: (restored: boolean) => void,
    readonly generation = client.connectionGeneration,
  ) {
    void this.fetch();
  }

  private readonly isCurrent = () =>
    !this.disposed && this.client.connected && this.client.connectionGeneration === this.generation;

  private readonly canRestore = () => this.isCurrent() && this.canApply();

  get insertOffered(): boolean {
    return this.awaitingInsert && this.isCurrent();
  }

  get canInsert(): boolean {
    return this.insertOffered && !this.applying && this.canApply();
  }

  insert(): void {
    if (this.canInsert) {
      void this.apply(true);
    }
  }

  dispose() {
    this.disposed = true;
    globalThis.clearTimeout(this.timer);
    this.ready = [];
  }

  private async fetch() {
    if (!this.isCurrent()) {
      return;
    }
    const result = await this.client
      .request<RecoveryResult>("talk.dictation.recovery", { sessionKey: this.sessionKey })
      .catch(() => undefined);
    if (!this.isCurrent() || !result) {
      return;
    }
    this.pending = false;
    for (const recording of result.recordings) {
      if (recording.status === "pending") {
        this.pending = true;
        break;
      }
      this.ready.push(recording);
    }
    this.resume();
  }

  resume(): void {
    if (!this.isCurrent() || this.applying || this.awaitingInsert) {
      return;
    }
    if (this.ready.length > 0) {
      if (this.canApply()) {
        void this.apply(false);
      }
      return;
    }
    if (this.pending && this.timer === undefined && this.remaining > 0) {
      this.remaining -= 1;
      this.timer = globalThis.setTimeout(() => {
        this.timer = undefined;
        this.pending = false;
        void this.fetch();
      }, RECOVERY_INTERVAL_MS);
    }
  }

  private async apply(insert: boolean) {
    this.applying = true;
    if (insert) {
      this.onChange(false);
    }
    try {
      const result = await this.target.restore(this.ready, this.canRestore, insert);
      if (!this.isCurrent() || result === undefined) {
        return;
      }
      this.awaitingInsert = result.status === "needs-insert";
      if (result.status === "needs-insert") {
        return;
      }
      this.ready = [];
      const { acknowledge } = result;
      this.onChange(result.restored || acknowledge.length > 0);
      if (acknowledge.length > 0) {
        await this.client
          .request("talk.dictation.recovery", { sessionKey: this.sessionKey, acknowledge })
          .catch(() => undefined);
      }
    } finally {
      this.applying = false;
      if (this.isCurrent() && this.awaitingInsert) {
        this.onChange(false);
      }
      if (this.ready.length === 0) {
        this.resume();
      }
    }
  }
}
