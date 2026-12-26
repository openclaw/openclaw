import type {
  WorkerTurnSteerFrame,
  WorkerTurnSteerReceiptParams,
  WorkerTurnSteerWithdrawFrame,
} from "../../../packages/gateway-protocol/src/schema/worker-turn-steer.js";
import type { captureSessionPendingInputWorkerCustody } from "../../config/sessions/session-accessor.sqlite-pending-inputs.js";
import type { TranscriptEntryAnchor } from "../../config/sessions/transcript-entry-anchor.js";
import type { CommittedAgentMessage } from "./transcript-commit.types.js";

/** The admitted pending input a committed steer row consumes in the same transcript write. */
export type WorkerSteerCustody = NonNullable<
  ReturnType<typeof captureSessionPendingInputWorkerCustody>
> & {
  /** The recorder's own current-authority scope, as a local write of this input uses. */
  withCurrent: <T>(run: () => T) => Promise<Awaited<T>>;
};

export type WorkerTurnSteering = {
  attach(
    sink: (frame: WorkerTurnSteerFrame | WorkerTurnSteerWithdrawFrame) => boolean,
    receipts: boolean,
    timing?: boolean,
  ): () => void;
  receive(receipt: Pick<WorkerTurnSteerReceiptParams, "steerIdentity" | "state">): void;
  prepareCommittedMessage(
    steerIdentity: string,
    message: CommittedAgentMessage,
  ): { message: CommittedAgentMessage; custody?: WorkerSteerCustody };
  settleCommitted(
    steerIdentity: string,
    message: CommittedAgentMessage,
    readAnchor: () => Promise<TranscriptEntryAnchor | undefined>,
  ): Promise<void>;
};
