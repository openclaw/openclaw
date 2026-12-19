import type { ExecutionIdentityAdmissionToken } from "../audit/execution-identity-admission.js";
import type { ExecApprovalDecision, ExecApprovalRequestPayload } from "../infra/exec-approvals.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import type { OpenClawStateDatabaseOptions } from "../state/openclaw-state-db.js";
import type { AgentRuntimeDelegatedAuthority } from "./agent-runtime-identity-token.js";
import type {
  PlacementStandingGrantMintSpec,
  PlacementStandingGrantRuntime,
} from "./operator-approval-placement-grants.js";
import type { CronStandingGrantMintSpec } from "./operator-approval-standing-grants.types.js";
import type {
  ForceDenyOperatorApprovalResult,
  OperatorApprovalKind,
  OperatorApprovalRecord,
  OperatorApprovalResolver,
  OperatorApprovalStatus,
  OperatorApprovalTerminalReason,
  ResolveOperatorApprovalResult,
} from "./operator-approval-store.js";
import type { OperatorApprovalStoreGuard } from "./operator-approval-store.types.js";

export type ExecApprovalReadAuthority = {
  assertCurrent: () => void;
  guard: OperatorApprovalStoreGuard;
};

export type ExecApprovalResolveOptions = {
  operatorReview?: { reviewerId?: string; note?: string };
  grantExpiresAtMs?: number | null;
  assertCurrent?: () => void;
  guard?: OperatorApprovalStoreGuard;
};

export type ExecApprovalResolutionSource = "operator" | "auto-review";

export type ExecApprovalRecord<TPayload = ExecApprovalRequestPayload> = {
  id: string;
  request: TPayload;
  createdAtMs: number;
  expiresAtMs: number;
  requestedByProfileId?: string | null;
  requestedByConnId?: string | null;
  requestedByDeviceId?: string | null;
  requestedByClientId?: string | null;
  requestedByDeviceTokenAuth?: boolean;
  approvalReviewerDeviceIds?: string[];
  suppressDelivery?: boolean;
  participation?: Readonly<{
    creatorProfileId?: string;
    creatorOnly?: true;
    participantProfileId: string;
    participantLabel?: string;
    sessionKey: string;
  }>;
  participantSessionGrant?: Readonly<{ participant: string; tool: string }>;
  resolvedAtMs?: number;
  decision?: ExecApprovalDecision;
  decisionNote?: string;
  consumedDecision?: ExecApprovalDecision;
  resolutionSource?: ExecApprovalResolutionSource;
  askFallbackConsumed?: boolean;
  resolvedBy?: string | null;
  status?: OperatorApprovalStatus;
  terminalReason?: OperatorApprovalTerminalReason | null;
  runtimeEpoch?: string;
  resolverKind?: OperatorApprovalResolver["kind"] | null;
  consumedAtMs?: number | null;
  consumedBy?: string | null;
  executionIdentityToken?: ExecutionIdentityAdmissionToken;
  agentRuntimeDelegatedAuthority?: AgentRuntimeDelegatedAuthority;
  approvalAuthority?: () => boolean | void;
  approvalSignals?: readonly AbortSignal[];
  mcpToolApprovalActive?: () => boolean;
  persistAllowAlways?: (guard: { assertCurrent(): void }) => Promise<void>;
  pluginReviewEvidence?: string;
};

export type OperatorApprovalLifecycleEvent = {
  phase: "pending" | "terminal";
  record: OperatorApprovalRecord;
};

export type OperatorStandingGrantMintSpec =
  | ({ kind: "cron" } & CronStandingGrantMintSpec)
  | { kind: "mcp-tool"; agentId: string; server: string; tool: string }
  | ({ kind: "placement" } & PlacementStandingGrantMintSpec);

export type ExecApprovalManagerOptions<TPayload> = {
  scheduler: GatewayScheduler;
  approvalKind?: OperatorApprovalKind;
  persistence: {
    runtimeEpoch: string;
    databaseOptions?: OpenClawStateDatabaseOptions;
  };
  resolveAllowedDecisions?: (request: TPayload) => readonly ExecApprovalDecision[];
  resolveAudienceSessionKeys?: (
    sourceSessionKey: string,
    sourceAgentId?: string | null,
  ) => string[] | Promise<string[]>;
  onError?: (
    error: Error,
    context: { approvalId: string; approvalKind: OperatorApprovalKind; operation: "expire" },
  ) => void;
  onLifecycle?: (event: OperatorApprovalLifecycleEvent) => void;
  resolveStandingGrantMint?: (request: TPayload) => OperatorStandingGrantMintSpec | null;
  retainPlacementStandingGrant?: PlacementStandingGrantRuntime["retain"];
  retainPlacementStandingGrantAsync?: PlacementStandingGrantRuntime["retainAsync"];
  resolveStandingGrantExpiresAtMs?: (nowMs: number) => number | null;
  onExpired?: (record: OperatorApprovalRecord, liveRecord: ExecApprovalRecord<TPayload>) => void;
  validateAgentRuntimeDelegatedAuthority?: (authority: AgentRuntimeDelegatedAuthority) => boolean;
};

type WithLiveRecord<TResult, TPayload> = TResult extends { record: OperatorApprovalRecord }
  ? TResult & { liveRecord?: ExecApprovalRecord<TPayload> }
  : TResult;

export type ExecApprovalResolveResult<TPayload = ExecApprovalRequestPayload> = WithLiveRecord<
  ResolveOperatorApprovalResult,
  TPayload
>;

export type ExecApprovalForceDenyResult<TPayload = ExecApprovalRequestPayload> = WithLiveRecord<
  ForceDenyOperatorApprovalResult,
  TPayload
>;

export type ExecApprovalDurableLookup =
  | { outcome: "found"; record: OperatorApprovalRecord }
  | { outcome: "missing" | "corrupt"; id: string };

export type ExecApprovalIdLookupResult =
  | { kind: "exact" | "prefix"; id: string }
  | { kind: "ambiguous"; ids: string[] }
  | { kind: "none" };
