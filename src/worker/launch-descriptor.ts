import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Value } from "typebox/value";
import { z } from "zod";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../packages/gateway-protocol/src/client-info.js";
import {
  type SessionPermissionMode,
  SessionPermissionModeSchema,
} from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import {
  SkillResourceDeliverySchema,
  type SkillResourceDelivery,
} from "../../packages/gateway-protocol/src/schema/skill-resources.js";
import {
  WorkerRuntimeContextFragmentsSchema,
  type WorkerConnectParams,
  type WorkerConnectRequestFrame,
  WorkerConnectRequestFrameSchema,
  type WorkerTranscriptMessage,
  WorkerTranscriptMessageSchema,
  WorkerTranscriptUserMessageSchema,
  WORKER_PROTOCOL_MAX_IDENTIFIER_LENGTH,
  WORKER_LOCAL_INFERENCE_PROTOCOL_FEATURE,
  WORKER_LOCAL_MCP_PROTOCOL_FEATURE,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import type {
  WorkerInferenceModelRef,
  WorkerInferenceOptions,
} from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import {
  WORKER_INFERENCE_MAX_CONTEXT_MESSAGES,
  WorkerInferenceModelRefSchema,
  WorkerInferenceOptionsSchema,
} from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import {
  checkWorkerProtocolJson,
  WORKER_CONTEXT_MAX_TEXT_BYTES,
} from "../../packages/gateway-protocol/src/schema/worker-protocol-primitives.js";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/version.js";
import { isWorkerTextFrameWithinBudget } from "../../packages/gateway-protocol/src/worker-transcript-budget.js";
import type { RuntimeContextFragment } from "../agents/internal-runtime-context.js";
import {
  ComputerUseCapabilityDescriptorSchema,
  type ComputerUseCapabilityDescriptor,
} from "../plugins/computer-use-contract.js";
import { isWorkerDesktopArgs, isWorkerDesktopString } from "../shared/worker-desktop-descriptor.js";
import { hasExactOwnKeys, workerProtocolObject } from "./protocol-record.js";
import {
  parseWorkerConnectionEndpoint,
  type WorkerConnectionEndpoint,
} from "./worker-connection-endpoint.js";
import { WorkerProcessRequesterSchema } from "./worker-process-observation.js";

const LAUNCH_VERSION = 4;

type WorkerLaunchPermissionContext =
  | { permissionMode: SessionPermissionMode; workerContainmentRoot: string }
  | { permissionMode?: never; workerContainmentRoot?: never };

export type WorkerToolAuthority = z.infer<typeof ToolAuthoritySchema>;
export type WorkerBrowserLaunchDescriptor = z.infer<typeof BrowserLaunchSchema>;
export type WorkerComputerLaunchDescriptor = z.infer<typeof ComputerLaunchSchema>;
export type WorkerGitHubLaunchBinding = z.infer<typeof GitHubLaunchSchema>;
type WorkerLaunchAssignment = Omit<
  z.infer<typeof AssignmentSchema>,
  "permissionMode" | "workerContainmentRoot"
> &
  WorkerLaunchPermissionContext;

type WorkerLaunchAdmission = Omit<WorkerConnectParams["admission"], "runId"> & {
  sessionId: string;
};

export type WorkerLaunchPlan = {
  version: 4;
  admission: WorkerLaunchAdmission;
  assignment: WorkerLaunchAssignment;
};

export type WorkerLaunchDescriptor = WorkerLaunchPlan & {
  connectionEndpoint: WorkerConnectionEndpoint;
};

const Identifier = z
  .string()
  .min(1)
  .max(WORKER_PROTOCOL_MAX_IDENTIFIER_LENGTH)
  .refine((value) => value.trim() === value);
const Sequence = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const AbsoluteHostPath = z
  .string()
  .refine((value) => path.posix.isAbsolute(value) || path.win32.isAbsolute(value));
// Project preparation admits paths longer than the worker identifier limit.
const WorkspacePath = AbsoluteHostPath.refine(
  (value) => value.trim() === value && value.length <= 4_096 && !value.includes("\0"),
);
const ExecAuthorityFields = {
  memoryBoundary: z.literal("sandbox").optional(),
  mode: z.enum(["deny", "allowlist", "ask", "auto", "full"]).optional(),
  strictInlineEval: z.boolean().optional(),
  security: z.enum(["deny", "allowlist", "full"]),
  ask: z.enum(["off", "on-miss", "always"]),
  // Host-specific approvals and default safe bins are not portable.
  safeBins: z.tuple([]).optional(),
};
const ExecAuthoritySchema = z
  .union([
    z
      .unknown()
      .refine((value) => isRecord(value) && value.node === undefined)
      .pipe(workerProtocolObject({ host: z.enum(["sandbox", "gateway"]), ...ExecAuthorityFields })),
    workerProtocolObject({
      host: z.literal("node"),
      ...ExecAuthorityFields,
      node: z
        .string()
        .min(1)
        .refine((value) => value.trim() === value)
        .optional(),
    }).transform(({ node, ...authority }) => ({
      ...authority,
      ...(node === undefined ? {} : { node }),
    })),
  ])
  .refine((value) => !Object.hasOwn(value, "safeBins") || value.safeBins !== undefined);
const ToolAuthoritySchema = workerProtocolObject({
  allowedToolNames: z
    .array(Identifier)
    .max(256)
    .refine((names) => new Set(names).size === names.length),
  // The supervisor resolves these opaque handles within this launch only.
  mcpTools: z
    .array(
      workerProtocolObject({
        id: Identifier,
        server: z.string().min(1),
        tool: z.string().min(1),
        allowElicitation: z.literal(true).optional(),
      }),
    )
    .min(1)
    .max(256)
    .refine((tools) => new Set(tools.map((entry) => entry.id)).size === tools.length)
    .optional(),
  // Legacy absence denies execution; workers never reconstruct permissive policy.
  exec: ExecAuthoritySchema.optional(),
}).transform(({ exec, mcpTools, ...authority }) => ({
  ...authority,
  ...(mcpTools === undefined ? {} : { mcpTools }),
  ...(exec === undefined ? {} : { exec }),
}));
const BrowserLaunchSchema = workerProtocolObject({
  cdpUrl: z.string().refine((value) => {
    const url = URL.parse(value);
    return (
      url !== null &&
      url.protocol === "http:" &&
      url.hostname === "127.0.0.1" &&
      url.username === "" &&
      url.password === "" &&
      url.port !== "" &&
      Number(url.port) >= 1 &&
      Number(url.port) <= 65_535 &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === ""
    );
  }),
  launcherPath: AbsoluteHostPath.refine(isWorkerDesktopString),
  launcherArgs: z.custom<string[]>(isWorkerDesktopArgs).optional(),
});
const ComputerLaunchSchema = workerProtocolObject({
  nodeId: Identifier,
  computerUse: z.custom<ComputerUseCapabilityDescriptor>((value) =>
    Value.Check(ComputerUseCapabilityDescriptorSchema, value),
  ),
});
const GitAuthorField = z
  .string()
  .max(256)
  .refine((value) => Boolean(value.trim()) && !/[\0\r\n]/u.test(value));
const GitAuthorSchema = workerProtocolObject({
  name: GitAuthorField.optional(),
  email: GitAuthorField.optional(),
}).refine((value) => Object.values(value).every((entry) => entry !== undefined));
const GitHubLaunchSchema = workerProtocolObject({
  token: z
    .string()
    .min(1)
    .max(2048)
    .refine((value) => !/[\s\p{Cc}]/u.test(value)),
  login: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,39}$/u)
    .refine((value) => value.trim() === value),
  branch: z
    .string()
    .min(1)
    .max(256)
    .refine(
      (value) =>
        !/[\s~^:?*[\\]/u.test(value) &&
        !value.includes("\0") &&
        !value.startsWith("-") &&
        !value.includes("..") &&
        !value.includes("@{"),
    ),
  remoteUrl: z
    .string()
    .regex(/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/u)
    .refine((value) => value.trim() === value)
    .optional(),
  gitAuthor: GitAuthorSchema.optional(),
}).refine((value) => Object.values(value).every((entry) => entry !== undefined));

export function parseWorkerGitHubLaunchBinding(
  value: unknown,
): WorkerGitHubLaunchBinding | undefined {
  return GitHubLaunchSchema.safeParse(value).data;
}

const AssignmentSchema = workerProtocolObject({
  requester: WorkerProcessRequesterSchema.optional(),
  // Relay published 2026.9.8 assignments unchanged until the next supervisor dialect.
  skillAuthoring: workerProtocolObject({ multipleProfiles: z.boolean() }).optional(),
  skillResources: z
    .custom<SkillResourceDelivery>((value) => Value.Check(SkillResourceDeliverySchema, value))
    .optional(),
  agentId: Identifier,
  operationalRunInstance: workerProtocolObject({
    instanceId: Identifier,
    runId: Identifier,
  }).readonly(),
  // The worker carries this opaque host-signed envelope without parsing private identity.
  agentRuntimeIdentityToken: z.string().min(1).max(16_384),
  runId: Identifier,
  turnId: Identifier,
  prompt: z.custom<string | Extract<WorkerTranscriptMessage, { role: "user" }>["content"]>(
    (value) =>
      typeof value === "string" ||
      (!checkWorkerProtocolJson(value) &&
        Value.Check(WorkerTranscriptUserMessageSchema, {
          role: "user",
          content: value,
          timestamp: 0,
        })),
  ),
  suppressPromptTranscript: z.boolean(),
  workspaceDir: WorkspacePath,
  modelRef: z.custom<WorkerInferenceModelRef>((value) =>
    Value.Check(WorkerInferenceModelRefSchema, value),
  ),
  inference: z.literal("runtime-local").optional(),
  inferenceOptions: z.custom<WorkerInferenceOptions>((value) =>
    Value.Check(WorkerInferenceOptionsSchema, value),
  ),
  systemPrompt: z.string().max(WORKER_CONTEXT_MAX_TEXT_BYTES).optional(),
  inHistorySystemUpdates: z.boolean().optional(),
  includeEmptySnapshots: z.boolean().optional(),
  runtimeContext: z
    .custom<RuntimeContextFragment[]>((value) =>
      Value.Check(WorkerRuntimeContextFragmentsSchema, value),
    )
    .optional(),
  initialMessages: z.custom<WorkerTranscriptMessage[]>(
    (value) =>
      Array.isArray(value) &&
      value.length <= WORKER_INFERENCE_MAX_CONTEXT_MESSAGES &&
      value.every(
        (message) =>
          !checkWorkerProtocolJson(message) && Value.Check(WorkerTranscriptMessageSchema, message),
      ),
  ),
  transcript: workerProtocolObject({ baseLeafId: Identifier.nullable(), nextSeq: Sequence.min(1) }),
  liveEvents: workerProtocolObject({ ackedSeq: Sequence, nextSeq: Sequence.min(1) }).refine(
    (value) => value.nextSeq === value.ackedSeq + 1,
  ),
  toolAuthority: ToolAuthoritySchema,
  browser: BrowserLaunchSchema.optional(),
  computer: ComputerLaunchSchema.optional(),
  github: GitHubLaunchSchema.optional(),
  permissionMode: z
    .custom<SessionPermissionMode>((value) => Value.Check(SessionPermissionModeSchema, value))
    .optional(),
  workerContainmentRoot: WorkspacePath.optional(),
}).refine(
  (value) =>
    value.operationalRunInstance.runId === value.runId &&
    value.toolAuthority.allowedToolNames.includes("computer") === (value.computer !== undefined) &&
    (!Object.hasOwn(value, "github") || value.github !== undefined) &&
    (Object.hasOwn(value, "permissionMode")
      ? value.permissionMode !== undefined && value.workerContainmentRoot !== undefined
      : !Object.hasOwn(value, "workerContainmentRoot")),
);

export function buildWorkerConnectParams(
  descriptor: Pick<WorkerLaunchPlan, "admission" | "assignment">,
): WorkerConnectParams {
  return {
    minProtocol: PROTOCOL_VERSION,
    maxProtocol: PROTOCOL_VERSION,
    client: {
      id: GATEWAY_CLIENT_IDS.WORKER,
      version: descriptor.admission.handshake.openclawVersion,
      platform: process.platform,
      mode: GATEWAY_CLIENT_MODES.WORKER,
    },
    role: "worker",
    admission: {
      ...descriptor.admission,
      runId: descriptor.assignment.runId,
    },
  };
}

/**
 * Admission after schema parsing and fitting. Plans may be oversized while the
 * Gateway fits history; node launch and managed/standalone ingress must pass here.
 * The frame may include the managed-turn wrapper and privately supplied endpoint.
 * The closed endpoint has its own existing size bound; charge it to the data/
 * transport ceilings while residual control covers the plan and managed wrapper.
 */
export function isWorkerLaunchPlanWithinBudget(
  plan: WorkerLaunchPlan | WorkerLaunchDescriptor,
  frame: unknown = plan,
  reservedEndpointBytes = 0,
): boolean {
  const assignment = plan.assignment;
  const endpointBytes =
    "connectionEndpoint" in plan
      ? Buffer.byteLength(JSON.stringify(plan.connectionEndpoint), "utf8")
      : 0;
  return isWorkerTextFrameWithinBudget(
    frame,
    {
      messages: [
        ...assignment.initialMessages,
        {
          role: "user",
          content:
            typeof assignment.prompt === "string"
              ? [{ type: "text", text: assignment.prompt }]
              : assignment.prompt,
          timestamp: 0,
        },
      ],
      systemPrompt: assignment.systemPrompt,
      runtimeContext: assignment.runtimeContext,
      residual: "context",
    },
    {
      // Fitting supplies a null endpoint placeholder; admission has the exact typed endpoint.
      additionalBytes: reservedEndpointBytes ? reservedEndpointBytes - "null".length : 0,
      residualMetadataBytes: endpointBytes + reservedEndpointBytes,
    },
  );
}

function validateWorkerLaunchPlan(candidate: WorkerLaunchPlan): WorkerLaunchPlan {
  const frame: WorkerConnectRequestFrame = {
    type: "req",
    id: "launch-validation",
    method: "connect",
    params: buildWorkerConnectParams(candidate),
  };
  if (
    !Value.Check(WorkerConnectRequestFrameSchema, frame) ||
    candidate.admission.sessionId === null ||
    candidate.admission.ownerEpoch < 1 ||
    (candidate.assignment.toolAuthority.mcpTools &&
      !candidate.admission.handshake.protocolFeatures.includes(
        WORKER_LOCAL_MCP_PROTOCOL_FEATURE,
      )) ||
    (candidate.assignment.inference === "runtime-local" &&
      !candidate.admission.handshake.protocolFeatures.includes(
        WORKER_LOCAL_INFERENCE_PROTOCOL_FEATURE,
      )) ||
    !isWorkerTextFrameWithinBudget(
      { prompt: candidate.assignment.prompt },
      {
        messages: [
          {
            role: "user",
            content:
              typeof candidate.assignment.prompt === "string"
                ? [{ type: "text", text: candidate.assignment.prompt }]
                : candidate.assignment.prompt,
            timestamp: 0,
          },
        ],
      },
    )
  ) {
    throw new Error("invalid worker launch descriptor");
  }
  return candidate;
}

export function parseWorkerLaunchPlan(value: unknown): WorkerLaunchPlan {
  if (
    !isRecord(value) ||
    !hasExactOwnKeys(value, ["version", "admission", "assignment"]) ||
    value.version !== LAUNCH_VERSION
  ) {
    throw new Error("invalid worker launch descriptor");
  }
  const parsed = AssignmentSchema.safeParse(value.assignment).data;
  if (!parsed || !isRecord(value.admission)) {
    throw new Error("invalid worker launch descriptor");
  }
  const { permissionMode, workerContainmentRoot, ...assignment } = parsed;
  return validateWorkerLaunchPlan({
    version: LAUNCH_VERSION,
    admission: value.admission as WorkerLaunchAdmission,
    assignment:
      permissionMode !== undefined && workerContainmentRoot !== undefined
        ? { ...assignment, permissionMode, workerContainmentRoot }
        : assignment,
  });
}

export function parseWorkerLaunchDescriptor(value: unknown): WorkerLaunchDescriptor {
  if (
    !isRecord(value) ||
    !hasExactOwnKeys(value, ["version", "connectionEndpoint", "admission", "assignment"])
  ) {
    throw new Error("invalid worker launch descriptor");
  }
  const plan = parseWorkerLaunchPlan({
    version: value.version,
    admission: value.admission,
    assignment: value.assignment,
  });
  const connectionEndpoint = parseWorkerConnectionEndpoint(value.connectionEndpoint);
  if (!connectionEndpoint) {
    throw new Error("invalid worker launch descriptor");
  }
  const descriptor = { ...plan, connectionEndpoint };
  if (!isWorkerLaunchPlanWithinBudget(descriptor)) {
    throw new Error("invalid worker launch descriptor");
  }
  return descriptor;
}
