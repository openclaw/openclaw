import type { SessionApprovalEvent } from "../../../packages/gateway-protocol/src/index.js";
import type { UpdateRunRecord } from "../../../src/infra/update-run-record.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { UpdateAvailable, UpdateScheduleState } from "../api/types.ts";
import type { DevicePairSetupAccess, DevicePairSetupLifecycle } from "../lib/device-pair-setup.ts";
import type { ExecApprovalDecision, ExecApprovalRequest } from "./exec-approval.ts";
import type { SubmittedUpdateReport } from "./update-failure-report.ts";
import type {
  ApplicationStatusBanner,
  RecordedUpdateAttempt,
  createUpdateStatusRefresher,
} from "./update-overlay-helpers.ts";

export type UpdateFailureReportNotice = {
  attemptId: string;
  result: SubmittedUpdateReport | { message: string; status: "error" };
};

export type ApplicationUpdateOverlaySnapshot = {
  updateAvailable: UpdateAvailable | null;
  updateSchedule: UpdateScheduleState | null;
  heldUpdateCampaignId: string | null;
  updateRunning: boolean;
  updateStatusRefreshing: boolean;
  updateCampaignStatusHydrated: boolean;
  updateReconciliationPending: boolean;
  updateStatusBanner: ApplicationStatusBanner | null;
  updateStatusCheckBanner: (ApplicationStatusBanner & { mode: "manual" | "completion" }) | null;
  recordedUpdateAttempt: RecordedUpdateAttempt | null;
  diagnosableUpdateFailureId: string | null;
  reportableUpdateFailureId: string | null;
  updateFailureReportBusy: boolean;
  updateFailureReportNotice: UpdateFailureReportNotice | null;
  updateRun: UpdateRunRecord | null;
  updateRunAcknowledged: boolean;
  /** The run is restarting and this connection has served it since before the restart phase. */
  updateRunRestartScheduled: boolean;
  /** The current connection has read this run; otherwise it is retained from an earlier one. */
  updateRunLive: boolean;
  controlUiRefreshRequired: boolean;
};

export type ApplicationOverlaySnapshot = ApplicationUpdateOverlaySnapshot & {
  approvalQueue: readonly ExecApprovalRequest[];
  approvalBusy: boolean;
  approvalCanGrant: boolean;
  approvalErrors: ReadonlyMap<string, string>;
  approvalNodeNames?: ReadonlyMap<string, string>;
  devicePairSetupOpen: boolean;
  devicePairSetupLifecycle: DevicePairSetupLifecycle;
  devicePairPendingCount: number;
};

export type ApplicationOverlays = {
  readonly snapshot: ApplicationOverlaySnapshot;
  subscribe: (listener: (snapshot: ApplicationOverlaySnapshot) => void) => () => void;
  refreshUpdateStatus: ReturnType<typeof createUpdateStatusRefresher>;
  acknowledgeUpdateRun: () => void;
  captureUpdateTarget: () => () => boolean;
  runUpdate: () => Promise<void>;
  holdUpdate: () => Promise<boolean>;
  diagnoseUpdateFailure: (attemptId: string) => void;
  reportUpdateFailure: (attemptId: string) => Promise<void>;
  reconcileApprovalTerminals: (
    client: GatewayBrowserClient,
    events: readonly Extract<SessionApprovalEvent, { phase: "terminal" }>[],
  ) => void;
  decideApproval: (
    decision: ExecApprovalDecision,
    approvalId?: string,
    projectedApproval?: ExecApprovalRequest,
  ) => Promise<void>;
  openDevicePairSetup: () => Promise<boolean>;
  refreshDevicePairSetup: () => Promise<void>;
  setDevicePairSetupAccess: (access: DevicePairSetupAccess) => Promise<void>;
  closeDevicePairSetup: () => void;
  dispose: () => void;
};
