import type { SessionApprovalEvent } from "../../../packages/gateway-protocol/src/index.js";
import type { InstallOwner } from "../../../src/infra/install-owner.js";
import type { UpdateRunRecord } from "../../../src/infra/update-run-record.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { UpdateAvailable, UpdateScheduleState } from "../api/types.ts";
import type { DevicePairSetupAccess, DevicePairSetupLifecycle } from "../lib/device-pair-setup.ts";
import type { ExecApprovalDecision, ExecApprovalRequest } from "./exec-approval.ts";
import type { SubmittedUpdateReport } from "./update-failure-report.ts";
import type { ApplicationStatusBanner, RecordedUpdateAttempt } from "./update-overlay-helpers.ts";

export type UpdateFailureReportNotice = {
  attemptId: string;
  result: SubmittedUpdateReport | { message: string; status: "error" };
};

export type ApplicationUpdateOverlaySnapshot = {
  updateRequestToken?: symbol | null;
  /** A manual check permits a new confirmation, never an automatic retry. */
  updateRequestOutcome?:
    | {
        runId: string;
        run?: UpdateRunRecord;
        readError?: string;
        deliveryUnknown?: "unchecked" | "checked";
      }
    | { banner: ApplicationStatusBanner; deliveryUnknown?: "unchecked" | "checked" }
    | null;
  updateInstallOwner?: Pick<InstallOwner, "displayName" | "updateHint"> | null;
  updateAdmissionFailure?: ApplicationStatusBanner | null;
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
  refreshUpdateStatus: (
    intent?: "manual" | "background" | "completion" | "recovery",
  ) => Promise<boolean>;
  acknowledgeUpdateRun: (expectedRunId?: string) => void;
  captureUpdateTarget: () => () => boolean;
  runUpdate: (requestToken?: symbol) => Promise<void>;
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
