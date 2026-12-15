import type { SessionEventTarget } from "../auto-reply/reply/session-event-contract.js";
import type {
  CronEventRunOptions,
  CronEventRunResult,
  CronEventSourceSnapshot,
} from "./event-source.js";
import type { CronListPageOptions, CronListPageResult } from "./service/list-page-types.js";
import type {
  CronAddInput,
  CronAddOptions,
  CronAddResult,
  CronCommitGuardOptions,
  CronListResult,
  CronRemoveResult,
  CronRemoveOptions,
  CronRunMode,
  CronRunResult,
  CronStatusSummary,
  CronUpdateInput,
  CronUpdateOptions,
  CronUpdatePrecondition,
  CronUpdateResult,
  CronWakeMode,
} from "./service/state.js";
import type { CronDelivery, CronJob, CronPayload, CronStoredJob } from "./types.js";

type CronWakeResult = { ok: true } | { ok: false; reason?: string };

export type CronServiceRunResult = CronRunResult;
export type CronServiceRunOptions = {
  payload?: CronPayload;
  delivery?: Partial<
    Pick<CronDelivery, "mode" | "target" | "channel" | "to" | "threadId" | "accountId">
  >;
  streamBatch?: string;
  streamScheduleKey?: string;
  streamSourceIdentity?: string;
  onTriggerDisposition?: (disposition: "fired" | "dropped" | "busy" | "error") => void;
  commitGuard?: () => void;
};

export interface CronServiceContract {
  readEventSources(source: string): Promise<CronEventSourceSnapshot[]>;
  runEvent(id: string, opts: CronEventRunOptions): Promise<CronEventRunResult>;
  start(): Promise<void>;
  stop(): void;
  status(): Promise<CronStatusSummary>;
  list(opts?: { includeDisabled?: boolean }): Promise<CronListResult>;
  listPage(
    opts?: CronListPageOptions,
    matchesJob?: (job: CronJob) => boolean,
  ): Promise<CronListPageResult>;
  add(input: CronAddInput, opts?: CronAddOptions): Promise<CronAddResult>;
  update(id: string, patch: CronUpdateInput, opts?: CronUpdateOptions): Promise<CronUpdateResult>;
  updateWithPrecondition(
    id: string,
    patch: CronUpdateInput,
    precondition: CronUpdatePrecondition,
    opts?: CronUpdateOptions,
  ): Promise<CronUpdateResult>;
  remove(id: string, opts?: CronRemoveOptions): Promise<CronRemoveResult>;
  run(id: string, mode?: CronRunMode, opts?: CronServiceRunOptions): Promise<CronServiceRunResult>;
  enqueueRun(
    id: string,
    mode?: CronRunMode,
    opts?: CronCommitGuardOptions,
  ): Promise<CronServiceRunResult>;
  getJob(id: string): CronStoredJob | undefined;
  readJob(id: string): Promise<CronStoredJob | undefined>;
  getDefaultAgentId(): string | undefined;
  wake(opts: {
    expectedTarget?: SessionEventTarget;
    captureWakeTarget?: (agentId: string, sessionKey: string) => Promise<SessionEventTarget>;
    createIfMissing?: true;
    mode: CronWakeMode;
    text: string;
    sessionKey?: string;
    agentId?: string;
    commitGuard?: () => void;
  }): Promise<CronWakeResult>;
}
