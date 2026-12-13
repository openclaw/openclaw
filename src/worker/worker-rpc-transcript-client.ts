import {
  WORKER_TRANSCRIPT_MAX_BATCH_MESSAGES,
  type WorkerTranscriptCommitResult,
  type WorkerTranscriptMessage,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import { takeFittingWorkerTranscriptBatch } from "../../packages/gateway-protocol/src/worker-transcript-budget.js";
import { materializeErrorStack } from "../infra/error-graph-internal.js";
import { type WorkerConnection, WorkerConnectionInterruptedError } from "./worker-connection.js";
import type { TranscriptResponseError } from "./worker-rpc-client-shared.js";
import { fenceForOwnershipError } from "./worker-rpc-client-shared.js";

const TRANSCRIPT_SIZE_FRAME_ID = "00000000-0000-4000-8000-000000000000";

class WorkerTranscriptCommitError extends Error {
  constructor(
    readonly response: TranscriptResponseError,
    message = response.message,
  ) {
    super(message);
    this.name = "WorkerTranscriptCommitError";
  }

  get reason(): TranscriptResponseError["details"]["reason"] {
    return this.response.details.reason;
  }
}

type WorkerTranscriptCommitClientOptions = {
  runEpoch: number;
  baseLeafId: string | null;
  initialSeq?: number;
};

export class WorkerTranscriptCommitClient {
  private baseLeafIdValue: string | null;
  private nextSeqValue: number;
  private terminalFailure: WorkerTranscriptCommitError | undefined;

  constructor(
    private readonly connection: WorkerConnection,
    private readonly options: WorkerTranscriptCommitClientOptions,
  ) {
    this.baseLeafIdValue = options.baseLeafId;
    this.nextSeqValue = options.initialSeq ?? 1;
  }

  get baseLeafId(): string | null {
    return this.baseLeafIdValue;
  }

  get nextSeq(): number {
    return this.nextSeqValue;
  }

  admitInput(baseLeafId: string | null): void {
    this.baseLeafIdValue = baseLeafId;
  }

  async commit(
    messages: readonly WorkerTranscriptMessage[],
    onSubmitted?: () => void,
  ): Promise<WorkerTranscriptCommitResult> {
    if (messages.length === 0) {
      throw new Error("worker transcript commit requires at least one message");
    }
    const entryIds: string[] = [];
    let offset = 0;
    while (offset < messages.length) {
      const batch = this.takeFittingBatch(
        messages.slice(offset, offset + WORKER_TRANSCRIPT_MAX_BATCH_MESSAGES),
      );
      const result = await this.commitBatch(
        batch,
        offset + batch.length === messages.length ? onSubmitted : undefined,
      );
      entryIds.push(...result.entryIds);
      offset += batch.length;
    }
    const newLeafId = this.baseLeafIdValue;
    if (newLeafId === null) {
      throw new Error("worker transcript commit did not advance the base leaf");
    }
    return { entryIds, newLeafId };
  }

  private takeFittingBatch(messages: WorkerTranscriptMessage[]): WorkerTranscriptMessage[] {
    const batch = takeFittingWorkerTranscriptBatch({
      type: "req",
      id: TRANSCRIPT_SIZE_FRAME_ID,
      method: "worker.transcript.commit",
      params: {
        runEpoch: this.options.runEpoch,
        seq: this.nextSeqValue,
        baseLeafId: this.baseLeafIdValue,
        messages,
      },
    });
    if (batch.length === 0) {
      throw new Error("worker transcript message exceeds the protocol payload limit");
    }
    return batch;
  }

  private async commitBatch(
    messages: WorkerTranscriptMessage[],
    onSubmitted?: () => void,
  ): Promise<WorkerTranscriptCommitResult> {
    if (this.terminalFailure) {
      throw this.terminalFailure;
    }
    const request = {
      runEpoch: this.options.runEpoch,
      seq: this.nextSeqValue,
      baseLeafId: this.baseLeafIdValue,
      messages,
    };
    let notifySubmitted = onSubmitted;
    while (true) {
      await this.connection.waitForReady();
      try {
        const responsePromise = this.connection.rpc.request("transcript", request);
        notifySubmitted?.();
        notifySubmitted = undefined;
        const response = await responsePromise;
        if (response.ok) {
          this.baseLeafIdValue = response.payload.newLeafId;
          this.nextSeqValue = request.seq + 1;
          return response.payload;
        }
        if (response.error.details.reason === "stale-base-leaf") {
          // A stale base consumes this ledger seq. Retrying against a new leaf
          // would append output built from stale context; the turn must relaunch.
          this.nextSeqValue = request.seq + 1;
          this.terminalFailure = new WorkerTranscriptCommitError(
            response.error,
            "Worker transcript base changed; uncommitted messages were not committed; relaunch required.",
          );
          materializeErrorStack(this.terminalFailure);
          throw this.terminalFailure;
        }
        fenceForOwnershipError(this.connection, response.error);
        const failure = new WorkerTranscriptCommitError(response.error);
        if (response.error.code === "UNAVAILABLE" && response.error.retryable === false) {
          // Turn cleanup must retain the rejection instead of submitting the failed batch again.
          materializeErrorStack(failure);
          this.terminalFailure = failure;
        }
        throw failure;
      } catch (error) {
        if (error instanceof WorkerConnectionInterruptedError && !this.connection.isTerminal()) {
          continue;
        }
        throw error;
      }
    }
  }
}
