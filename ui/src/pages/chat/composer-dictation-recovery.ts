import type { TalkDictationRecoveryResult } from "@openclaw/gateway-protocol";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { PageRetryWindow } from "../page-retry-window.ts";

type ReadyDictation = { recordingId: string; text: string };
export type DictationDraftResult = "saved" | "handled" | undefined;

export type ComposerDictationRecoveryTarget = {
  sessionId: string;
  scopeIdentity: string;
  list: () => Promise<readonly string[]>;
  track: (recordingId: string, isCurrent: () => boolean) => Promise<boolean>;
  discard: (recordingId: string) => Promise<boolean>;
  commit: (
    recordingId: string,
    prepare: (draft: string) => string | undefined,
    isCurrent: () => boolean,
  ) => Promise<DictationDraftResult>;
};

export class ComposerDictationRecovery {
  private readonly retryWindow = new PageRetryWindow("ui.dictation.recovery-retry", [2_000], 64);
  private timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  private ready?: ReadyDictation;
  private busy = false;
  private awaitingInsert = false;
  private disposed = false;

  constructor(
    readonly client: GatewayBrowserClient,
    readonly sessionKey: string,
    readonly target: ComposerDictationRecoveryTarget,
    private readonly canApply: () => boolean,
    private readonly onChange: (settled: boolean) => void,
    readonly generation: number,
    pending: readonly string[],
  ) {
    void this.fetch(pending);
  }

  private readonly isCurrent = () =>
    !this.disposed && this.client.connected && this.client.connectionGeneration === this.generation;
  private readonly canRestore = () => this.isCurrent() && this.canApply();

  get insertOffered(): boolean {
    return this.awaitingInsert && this.isCurrent();
  }

  get canInsert(): boolean {
    return this.insertOffered && !this.busy && this.canApply();
  }

  act(action: "insert" | "dismiss"): void {
    if (this.canInsert) {
      void this.apply(action);
    }
  }

  dispose(): void {
    this.disposed = true;
    globalThis.clearTimeout(this.timer);
  }

  async fetch(pending?: readonly string[]): Promise<void> {
    if (!this.isCurrent() || this.busy || this.ready) {
      return;
    }
    globalThis.clearTimeout(this.timer);
    this.busy = true;
    try {
      for (const recordingId of pending ?? (await this.target.list())) {
        if (!this.isCurrent()) {
          return;
        }
        const result = await this.client
          .request<TalkDictationRecoveryResult>("talk.dictation.recovery", {
            sessionKey: this.sessionKey,
            recordingId,
          })
          .catch(() => undefined);
        if (!this.isCurrent()) {
          return;
        }
        if (!result || result.status === "pending") {
          const delayMs = this.retryWindow.nextDelay();
          if (delayMs !== undefined) {
            this.timer = globalThis.setTimeout(() => void this.fetch(), delayMs);
          }
          return;
        }
        if (result.status === "ready" && result.text) {
          this.ready = { recordingId, text: result.text };
          return;
        }
        await this.target.discard(recordingId);
      }
    } finally {
      this.busy = false;
      this.resume();
    }
  }

  resume(): void {
    if (this.ready && !this.busy && !this.awaitingInsert && this.canRestore()) {
      void this.apply("auto");
    }
  }

  private async apply(action: "auto" | "insert" | "dismiss"): Promise<void> {
    const recording = this.ready!;
    this.busy = true;
    if (action !== "auto") {
      this.onChange(false);
    }
    let settled = false;
    try {
      settled =
        action === "dismiss"
          ? await this.target.discard(recording.recordingId)
          : Boolean(
              await this.target.commit(
                recording.recordingId,
                (draft) =>
                  draft
                    ? action === "insert"
                      ? draft + "\n\n" + recording.text
                      : undefined
                    : recording.text,
                this.canRestore,
              ),
            );
    } finally {
      this.busy = false;
      if (this.isCurrent()) {
        this.awaitingInsert = !settled;
        if (settled) {
          this.ready = undefined;
          this.retryWindow.reset();
          void this.fetch();
        }
        this.onChange(settled);
      }
    }
  }
}
