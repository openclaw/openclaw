import { Type, type Static } from "typebox";
import { NODE_WORKER_CAPACITY_MAX } from "../worker-capacity.js";
import { closedObject } from "./closed-object.js";
import { NodeUpdateStatusSchema } from "./nodes.js";
import { NonEmptyString } from "./primitives.js";

export {
  EnvironmentsSessionCreateParamsSchema,
  EnvironmentsSessionStatusParamsSchema,
  EnvironmentsSessionDestroyParamsSchema,
  type EnvironmentsSessionCreateParams,
  type EnvironmentsSessionStatusParams,
  type EnvironmentsSessionDestroyParams,
} from "./environments-session.js";
export {
  EnvironmentsSessionExecParamsSchema,
  type EnvironmentsSessionExecParams,
} from "./environments-session-exec.js";

export const EnvironmentStatusSchema = Type.String({
  enum: ["available", "unavailable", "starting", "stopping", "error"],
});

const EnvironmentTrustSchema = Type.String({
  enum: ["persistent", "disposable"],
});

export const DesktopAvailabilitySchema = closedObject({
  state: Type.Union([Type.Literal("locked"), Type.Literal("unlocked"), Type.Literal("unknown")]),
});

export type DesktopAvailability = Static<typeof DesktopAvailabilitySchema>;

export const WorkerEnvironmentStateSchema = Type.Union([
  Type.Literal("requested"),
  Type.Literal("provisioning"),
  Type.Literal("bootstrapping"),
  Type.Literal("ready"),
  Type.Literal("attached"),
  Type.Literal("idle"),
  Type.Literal("draining"),
  Type.Literal("destroying"),
  Type.Literal("destroyed"),
  Type.Literal("failed"),
  Type.Literal("orphaned"),
]);

export const WorkerTunnelStatusSchema = Type.Union([
  Type.Literal("stopped"),
  Type.Literal("connecting"),
  Type.Literal("connected"),
  Type.Literal("reconnecting"),
]);

export const WorkerDesktopAppIdSchema = Type.Union([
  Type.Literal("browser"),
  Type.Literal("terminal"),
]);

export const RuntimeTargetIssueSchema = Type.Union([
  closedObject({
    code: Type.Literal("update-required"),
    action: Type.Literal("update-and-reconnect"),
    updateCommand: Type.Literal("openclaw update"),
    headlessReconnectCommand: Type.Literal("openclaw node restart"),
  }),
  closedObject({
    code: Type.Literal("worker-host-unavailable"),
    message: Type.String({ minLength: 1, maxLength: 1_024 }),
  }),
]);

const NodeWorkerBundleStatusSchema = Type.Union([
  closedObject({ status: Type.Literal("installed"), version: NonEmptyString }),
  closedObject({ status: Type.Literal("missing") }),
]);

export const WorkerSlotSummarySchema = Type.Refine(
  closedObject({
    total: Type.Integer({ minimum: 1, maximum: NODE_WORKER_CAPACITY_MAX }),
    available: Type.Integer({ minimum: 0, maximum: NODE_WORKER_CAPACITY_MAX }),
    reclaimableIdle: Type.Optional(Type.Integer({ minimum: 0, maximum: 2 })),
  }),
  (slots) => slots.available + (slots.reclaimableIdle ?? 0) <= slots.total,
  (slots) => `available worker slots ${slots.available} exceed total ${slots.total}`,
);

export const RequiredNodeCommandStateSchema = Type.Union([
  Type.Literal("invocable"),
  Type.Literal("pending-approval"),
  Type.Literal("undeclared"),
  Type.Literal("unauthorized"),
]);

export const RequiredNodeCommandSchema = closedObject({
  command: Type.String({ minLength: 1, maxLength: 128 }),
  state: RequiredNodeCommandStateSchema,
  message: Type.Optional(NonEmptyString),
});

const workerStartupPhase = Type.Optional(
  Type.Union([
    Type.Literal("allocating"),
    Type.Literal("booting"),
    Type.Literal("preparing-repository"),
    Type.Literal("enrolling"),
    Type.Literal("starting"),
    Type.Literal("saving"),
  ]),
);

export const WorkerEnvironmentStartStatusSchema = Type.Union([
  closedObject({
    mode: Type.Literal("snapshot"),
    phase: Type.Optional(Type.Literal("saving")),
    startupPhase: workerStartupPhase,
  }),
  closedObject({
    mode: Type.Literal("cold"),
    reason: Type.Union([
      Type.Literal("no-snapshot-yet"),
      Type.Literal("setup-changed"),
      Type.Literal("snapshot-retiring"),
      Type.Literal("snapshot-unavailable"),
      Type.Literal("os-unsupported"),
      Type.Literal("warm-images-off"),
      Type.Literal("capture-paused"),
      Type.Literal("backend-cannot-snapshot"),
      Type.Literal("class-unknown"),
    ]),
    phase: Type.Union([
      Type.Literal("provisioning"),
      Type.Literal("preparing"),
      Type.Literal("saving"),
    ]),
    startupPhase: workerStartupPhase,
  }),
]);

export type WorkerEnvironmentStartStatus = Static<typeof WorkerEnvironmentStartStatusSchema>;

export const WorkerEnvironmentMetadataSchema = closedObject({
  profileId: Type.Optional(NonEmptyString),
  providerId: NonEmptyString,
  leaseId: Type.Optional(NonEmptyString),
  state: WorkerEnvironmentStateSchema,
  startStatus: Type.Optional(WorkerEnvironmentStartStatusSchema),
  ageMs: Type.Integer({ minimum: 0 }),
  idleMs: Type.Optional(Type.Integer({ minimum: 0 })),
  destroyRequestedAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
  attachedSessionIds: Type.Array(NonEmptyString),
  tunnelStatus: WorkerTunnelStatusSchema,
  error: Type.Optional(NonEmptyString),
  desktop: Type.Optional(Type.Boolean()),
  desktopApps: Type.Optional(
    Type.Array(WorkerDesktopAppIdSchema, { maxItems: 8, uniqueItems: true }),
  ),
});

function createEnvironmentSummaryProperties() {
  return {
    id: NonEmptyString,
    type: NonEmptyString,
    label: Type.Optional(NonEmptyString),
    status: EnvironmentStatusSchema,
    platform: Type.Optional(NonEmptyString),
    sessionHost: Type.Optional(Type.Boolean()),
    workerSlots: Type.Optional(WorkerSlotSummarySchema),
    workerHost: Type.Optional(
      closedObject({
        deviceFolders: Type.Optional(Type.Literal(true)),
        requesterProcessStop: Type.Optional(Type.Boolean()),
      }),
    ),
    workerBundle: Type.Optional(NodeWorkerBundleStatusSchema),
    lastConnectedAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
    lastDisconnectedAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
    lastSeenAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
    lastSeenReason: Type.Optional(NonEmptyString),
    trust: Type.Optional(EnvironmentTrustSchema),
    capabilities: Type.Optional(Type.Array(NonEmptyString)),
    invocableCommands: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
        maxItems: 128,
        uniqueItems: true,
      }),
    ),
    desktop: Type.Optional(Type.Boolean()),
    desktopAvailability: Type.Optional(DesktopAvailabilitySchema),
    issues: Type.Optional(Type.Array(RuntimeTargetIssueSchema, { minItems: 1, maxItems: 8 })),
    updateSupported: Type.Optional(Type.Literal(true)),
    updateStatus: Type.Optional(NodeUpdateStatusSchema),
    worker: Type.Optional(WorkerEnvironmentMetadataSchema),
    preparation: Type.Optional(
      closedObject({
        purpose: Type.Union([Type.Literal("reserve"), Type.Literal("build")]),
        key: NonEmptyString,
        details: Type.Optional(
          closedObject({
            demandAtMs: Type.Integer({ minimum: 0 }),
            expiresAtMs: Type.Integer({ minimum: 0 }),
            consumedAtMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
            project: Type.Optional(
              closedObject({ label: Type.Optional(NonEmptyString), baseCommit: NonEmptyString }),
            ),
          }),
        ),
      }),
    ),
  };
}

export const EnvironmentSummarySchema = closedObject({
  ...createEnvironmentSummaryProperties(),
  requiredNodeCommand: Type.Optional(RequiredNodeCommandSchema),
  desktopSetup: Type.Optional(
    closedObject({
      state: Type.Union([
        Type.Literal("ready"),
        Type.Literal("needs-server"),
        Type.Literal("unsupported"),
        Type.Literal("managed"),
      ]),
      transport: Type.Optional(Type.Literal("native")),
      detail: Type.Optional(NonEmptyString),
    }),
  ),
});

export const EnvironmentsListParamsSchema = closedObject({
  agentId: Type.Optional(NonEmptyString),
  runtimeId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  projection: Type.Optional(Type.Literal("profiles")),
  includeProfiles: Type.Optional(Type.Boolean()),
  includeDesktopSetup: Type.Optional(Type.Boolean()),
  includePreparedDetails: Type.Optional(Type.Boolean()),
});

export const WorkerMachineOptionSchema = closedObject({
  id: Type.String({ minLength: 1, maxLength: 128 }),
  label: Type.String({ minLength: 1, maxLength: 128 }),
  cpu: Type.Optional(Type.Integer({ minimum: 1, maximum: 65_536 })),
  memoryGb: Type.Optional(Type.Integer({ minimum: 1, maximum: 65_536 })),
  default: Type.Optional(Type.Boolean()),
  os: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
});

export const WorkerMachineOptionsSchema = Type.Array(WorkerMachineOptionSchema, {
  minItems: 1,
  maxItems: 64,
});

export const WorkerOperatingSystemSchema = closedObject({
  id: Type.String({ minLength: 1, maxLength: 64 }),
  label: Type.String({ minLength: 1, maxLength: 64 }),
  default: Type.Optional(Type.Boolean()),
  disabledReason: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
});

export const WorkerExecutionModeSchema = Type.Union([
  Type.Literal("worker-turn"),
  Type.Literal("remote-exec"),
]);

const WorkerEnvironmentProfileSummarySchema = closedObject({
  id: NonEmptyString,
  providerId: NonEmptyString,
  inference: Type.Optional(Type.Literal("worker")),
  readyWorkers: Type.Optional(Type.Integer({ minimum: 0 })),
  providerDisplayId: Type.Optional(
    Type.String({ pattern: "^[a-z][a-z0-9-]{0,63}(?![\\s\\S])", maxLength: 64 }),
  ),
  trust: Type.Optional(EnvironmentTrustSchema),
  executionMode: Type.Optional(WorkerExecutionModeSchema),
  executionModes: Type.Optional(
    Type.Union([
      Type.Tuple([WorkerExecutionModeSchema]),
      Type.Tuple([Type.Literal("worker-turn"), Type.Literal("remote-exec")]),
    ]),
  ),
  machines: Type.Optional(WorkerMachineOptionsSchema),
  operatingSystems: Type.Optional(
    Type.Array(WorkerOperatingSystemSchema, { minItems: 1, maxItems: 8 }),
  ),
});

export const SuggestedWorkerProfileSummarySchema = closedObject({
  id: NonEmptyString,
  providerId: NonEmptyString,
  providerDisplayId: Type.Optional(
    Type.String({ pattern: "^[a-z][a-z0-9-]{0,63}(?![\\s\\S])", maxLength: 64 }),
  ),
  machines: Type.Optional(WorkerMachineOptionsSchema),
  operatingSystems: Type.Optional(
    Type.Array(WorkerOperatingSystemSchema, { minItems: 1, maxItems: 8 }),
  ),
  unavailableReason: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  checking: Type.Optional(Type.Boolean()),
});

export const EnvironmentsAdoptSuggestedProfileParamsSchema = closedObject({
  id: Type.Optional(NonEmptyString),
  os: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  machine: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
});
export const EnvironmentsAdoptSuggestedProfileResultSchema = closedObject({
  profile: WorkerEnvironmentProfileSummarySchema,
});
export type SuggestedWorkerProfileSummary = Static<typeof SuggestedWorkerProfileSummarySchema>;
export type WorkerEnvironmentProfileSummary = Static<typeof WorkerEnvironmentProfileSummarySchema>;
export type EnvironmentsAdoptSuggestedProfileParams = Static<
  typeof EnvironmentsAdoptSuggestedProfileParamsSchema
>;
export type EnvironmentsAdoptSuggestedProfileResult = Static<
  typeof EnvironmentsAdoptSuggestedProfileResultSchema
>;

export const EnvironmentsListResultSchema = closedObject({
  requiredProfile: Type.Optional(NonEmptyString),
  environments: Type.Array(EnvironmentSummarySchema),
  profiles: Type.Optional(Type.Array(WorkerEnvironmentProfileSummarySchema)),
  dispatchableProfileIds: Type.Optional(Type.Array(NonEmptyString, { uniqueItems: true })),
  suggestedProfile: Type.Optional(SuggestedWorkerProfileSummarySchema),
  suggestedProfiles: Type.Optional(
    Type.Array(SuggestedWorkerProfileSummarySchema, { maxItems: 64 }),
  ),
  suggestedProfilesChecking: Type.Optional(Type.Boolean()),
  preparedPool: Type.Optional(
    closedObject({
      maxTotal: Type.Integer({ minimum: 0 }),
      reservedEnvironmentIds: Type.Array(NonEmptyString, { uniqueItems: true }),
    }),
  ),
});

export const EnvironmentsStatusParamsSchema = closedObject({
  environmentId: NonEmptyString,
  includePreparedDetails: Type.Optional(Type.Boolean()),
});

export const EnvironmentsStatusResultSchema = closedObject(createEnvironmentSummaryProperties());

export const EnvironmentsCreateParamsSchema = closedObject({
  profileId: NonEmptyString,
  idempotencyKey: NonEmptyString,
});

export const EnvironmentsCreateResultSchema = closedObject(createEnvironmentSummaryProperties());

export const EnvironmentsPrepareParamsSchema = closedObject({
  profileId: NonEmptyString,
  projectPath: NonEmptyString,
});

export const EnvironmentsPrepareResultSchema = closedObject({
  environmentId: NonEmptyString,
  preparationKey: NonEmptyString,
  reused: Type.Boolean(),
});

export const EnvironmentsDestroyParamsSchema = closedObject({
  environmentId: NonEmptyString,
  force: Type.Optional(Type.Boolean()),
});

export const EnvironmentsDestroyResultSchema = closedObject(createEnvironmentSummaryProperties());

export const WorkerDesktopObserveParamsSchema = closedObject({
  environmentId: NonEmptyString,
  control: Type.Optional(Type.Boolean()),
});

export const WorkerDesktopObserveResultSchema = closedObject({
  transport: Type.String({ enum: ["rfb"] }),
  wsPath: NonEmptyString,
  expiresAtMs: Type.Integer({ minimum: 0 }),
  control: Type.Boolean(),
  canResize: Type.Optional(Type.Boolean()),
  vncPassword: Type.Optional(NonEmptyString),
});

export const WorkerDesktopLaunchParamsSchema = closedObject({
  environmentId: NonEmptyString,
  app: WorkerDesktopAppIdSchema,
});

export const WorkerDesktopLaunchResultSchema = closedObject({
  app: WorkerDesktopAppIdSchema,
  status: Type.Literal("ready"),
});

export type EnvironmentStatus = Static<typeof EnvironmentStatusSchema>;
export type WorkerEnvironmentState = Static<typeof WorkerEnvironmentStateSchema>;
export type WorkerTunnelStatus = Static<typeof WorkerTunnelStatusSchema>;
export type WorkerDesktopAppId = Static<typeof WorkerDesktopAppIdSchema>;
export type RuntimeTargetIssue = Static<typeof RuntimeTargetIssueSchema>;
export type WorkerSlotSummary = Static<typeof WorkerSlotSummarySchema>;
export type RequiredNodeCommandState = Static<typeof RequiredNodeCommandStateSchema>;
export type RequiredNodeCommand = Static<typeof RequiredNodeCommandSchema>;
export type WorkerEnvironmentMetadata = Static<typeof WorkerEnvironmentMetadataSchema>;
export type WorkerMachineOption = Static<typeof WorkerMachineOptionSchema>;
export type WorkerOperatingSystem = Static<typeof WorkerOperatingSystemSchema>;
export type WorkerExecutionMode = Static<typeof WorkerExecutionModeSchema>;
export type EnvironmentSummary = Static<typeof EnvironmentSummarySchema>;
export type EnvironmentsCreateParams = Static<typeof EnvironmentsCreateParamsSchema>;
export type EnvironmentsCreateResult = Static<typeof EnvironmentsCreateResultSchema>;
export type EnvironmentsPrepareParams = Static<typeof EnvironmentsPrepareParamsSchema>;
export type EnvironmentsPrepareResult = Static<typeof EnvironmentsPrepareResultSchema>;
export type EnvironmentsDestroyParams = Static<typeof EnvironmentsDestroyParamsSchema>;
export type EnvironmentsDestroyResult = Static<typeof EnvironmentsDestroyResultSchema>;
export type EnvironmentsListParams = Static<typeof EnvironmentsListParamsSchema>;
export type EnvironmentsListResult = Static<typeof EnvironmentsListResultSchema>;
export type EnvironmentsStatusParams = Static<typeof EnvironmentsStatusParamsSchema>;
export type EnvironmentsStatusResult = Static<typeof EnvironmentsStatusResultSchema>;
export type WorkerDesktopObserveParams = Static<typeof WorkerDesktopObserveParamsSchema>;
export type WorkerDesktopObserveResult = Static<typeof WorkerDesktopObserveResultSchema>;
export type WorkerDesktopLaunchParams = Static<typeof WorkerDesktopLaunchParamsSchema>;
export type WorkerDesktopLaunchResult = Static<typeof WorkerDesktopLaunchResultSchema>;
