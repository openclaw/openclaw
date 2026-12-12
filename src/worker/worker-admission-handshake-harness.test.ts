import { describe, expect, it } from "vitest";
import {
  validateWorkerAdmissionResponseFrameTolerant,
  type WorkerAdmissionResponseValidation,
} from "../../packages/gateway-protocol/src/worker-hello-tolerance.js";
import { validateWorkerAdmissionResponseFrame } from "../../packages/gateway-protocol/src/worker-response-validators.js";
import { buildWorkerHello } from "../gateway/server/ws-connection/worker-connection-frames.js";
import {
  describeAdmissionMismatch,
  describeAdmissionRejection,
} from "./worker-connection-admission.js";

/**
 * Handshake pair harness — no Gateway round trip.
 *
 * The gateway half is built with the real producer (`buildWorkerHello` plus the optional fields the
 * connection sets) and the real values of the live worker environment that fails admission, read from
 * the live state store (`worker_environments.bootstrap_*` + `worker_session_placements`, copied out
 * of the state dir and queried read-only on 2026-12-12):
 *
 *   environment  worker:807882309188db8448e2ae0bc6c2dbff
 *   bundleHash   0a2beb8c0881f685f924710b09ada7c5bfc59fda73d5c91827428abba261c3f8
 *   version      2026.12.7   (== the deployed Gateway build 98c68ec3667)
 *   session      b532fcf7-a9ed-49d6-be14-38abb4b08b1f   ownerEpoch 440   rpcSetVersion 1
 *   features     23 entries, the exact bootstrap_protocol_features_json list below
 *
 * The worker half is the production validator (`validateWorkerAdmissionResponseFrameTolerant`, which
 * wraps the strict response-frame validator) and the Worker side's own delta checks.
 *
 * The deployed build rejects this pair: the Worker answers the hello with
 * `worker admission response rejected without a diagnosable field` /`invalid-handshake` (8x in
 * `logs/openclaw-2026-12-12.log`, all in the `mission_worker_web` lanes, which are the runs whose
 * model has path-scope rules).
 */

const LIVE_OWNER_EPOCH = 440;
const LIVE_ENVIRONMENT_ID = "worker:807882309188db8448e2ae0bc6c2dbff";
const LIVE_SESSION_ID = "b532fcf7-a9ed-49d6-be14-38abb4b08b1f";
const LIVE_BUNDLE_HASH = "0a2beb8c0881f685f924710b09ada7c5bfc59fda73d5c91827428abba261c3f8";
const LIVE_OPENCLAW_VERSION = "2026.12.7";
const LIVE_FEATURES = [
  "node-worker-idle-retention-v1",
  "node-worker-process-changes-v1",
  "skill-resources-v1",
  "worker-computer-v1",
  "worker-exec-approval-v1",
  "worker-exec-defaults-v1",
  "worker-execution-authority-v1",
  "worker-execution-context-v2",
  "worker-gateway-mcp-guest-result-v1",
  "worker-gateway-tools-v1",
  "worker-github-refresh",
  "worker-heartbeat-v1",
  "worker-inference-v1",
  "worker-lineage-start-v1",
  "worker-live-event-v1",
  "worker-local-inference-v1",
  "worker-local-mcp-v2",
  "worker-model-observation-v1",
  "worker-native-process-owner-v1",
  "worker-native-process-owner-v2",
  "worker-tool-attempts-v1",
  "worker-transcript-commit-v1",
  "worker-turn-admission-v1",
];
const ADMISSION_ID = "0f4b1d4e-6a4f-4a7e-9a8f-2f4b1d4e6a4f";

const identity = {
  environmentId: LIVE_ENVIRONMENT_ID,
  credentialHash: "00",
  bundleHash: LIVE_BUNDLE_HASH,
  sessionId: LIVE_SESSION_ID,
  runId: "live-run",
  turnClaim: null,
  ownerEpoch: LIVE_OWNER_EPOCH,
  rpcSetVersion: 1,
  protocolFeatures: LIVE_FEATURES,
  credentialExpiresAtMs: 1_766_000_000_000,
};

/** The launch descriptor the Worker holds: it is the Worker side of the pair. */
const connectParams = {
  minProtocol: 4,
  maxProtocol: 4,
  client: { id: "worker", version: LIVE_OPENCLAW_VERSION, platform: "linux", mode: "worker" },
  role: "worker",
  admission: {
    environmentId: LIVE_ENVIRONMENT_ID,
    sessionId: LIVE_SESSION_ID,
    runId: "live-run",
    ownerEpoch: LIVE_OWNER_EPOCH,
    rpcSetVersion: 1,
    credential: "live-credential-placeholder",
    handshake: {
      bundleHash: LIVE_BUNDLE_HASH,
      openclawVersion: LIVE_OPENCLAW_VERSION,
      protocolFeatures: LIVE_FEATURES,
    },
  },
};

/** The tool surface the Gateway resolves for a session-bound worker; `policy.pathScopePolicy` is the
 *  field the model's path-visibility rules add, and the one the generated predicate does not know. */
const toolSurface = {
  generation: "1",
  presentation: {
    codeMode: {
      enabled: true,
      executor: "node",
      mode: "only",
      timeoutMs: 60_000,
      memoryLimitBytes: 67_108_864,
      maxOutputBytes: 262_144,
      maxSnapshotBytes: 262_144,
      maxPendingToolCalls: 4,
      snapshotTtlSeconds: 300,
      searchDefaultLimit: 5,
      maxSearchLimit: 20,
    },
    toolSearch: { enabled: false, mode: "tools", searchDefaultLimit: 5, maxSearchLimit: 20 },
    forceDirectMessageTool: false,
  },
  tools: [
    {
      id: "read",
      execution: "placement",
      definition: { name: "read", label: "Read", description: "d", parameters: {} },
    },
  ],
  policy: {
    workspaceOnly: true,
    readOnly: false,
    applyPatchEnabled: true,
    applyPatchWorkspaceOnly: true,
    imageSanitization: {},
    pathScopePolicy: {
      entries: [{ path: "/home/glados/dev", mode: "deny+conceal" }],
      allowExecWithEntries: true,
      unresolvedModel: false,
    },
  },
};

function gatewayHelloFrame(): Record<string, unknown> {
  const hello = buildWorkerHello(identity as never);
  // Exactly what `worker-connection.ts` adds before sending: model observation, exec attempt
  // observation and the resolved tool surface.
  return {
    type: "res",
    id: ADMISSION_ID,
    ok: true,
    payload: { ...hello, reportModelCalls: true, observeToolAttempts: true, toolSurface },
  };
}

describe("worker admission handshake pair (live values, no Gateway round trip)", () => {
  it("reproduces the live rejection and names the field instead of dying without one", () => {
    const frame = gatewayHelloFrame();

    // Pre-fix behaviour: the strict validator rejects the frame and TypeBox reports no error at all,
    // which is exactly what produced "without a diagnosable field" on the Worker's stderr.
    expect(validateWorkerAdmissionResponseFrame(frame)).toBe(false);
    expect(validateWorkerAdmissionResponseFrame.errors).toEqual([]);

    // The Worker's own delta checks find nothing wrong with the values: they match the descriptor.
    expect(describeAdmissionMismatch(connectParams as never, (frame.payload ?? {}) as never)).toBe(
      "no field delta found",
    );

    // Post-fix behaviour: the frame is admitted (it satisfies the schema) and the lagging key is
    // reported, so the drift is visible instead of being a terminal, silent handshake failure.
    const validated: WorkerAdmissionResponseValidation =
      validateWorkerAdmissionResponseFrameTolerant(frame);
    expect(validated.ok).toBe(true);
    expect(validated.ignoredKeys).toContain("payload.toolSurface.policy.pathScopePolicy");
    expect(describeAdmissionRejection(validated, ADMISSION_ID)).toBeUndefined();
  });

  it("keeps rejecting a frame whose values really disagree with the descriptor", () => {
    const frame = gatewayHelloFrame();
    const payload = frame.payload as Record<string, unknown>;
    payload.ownerEpoch = LIVE_OWNER_EPOCH + 1;

    const validated = validateWorkerAdmissionResponseFrameTolerant(frame);
    expect(validated.ok).toBe(true);
    expect(describeAdmissionMismatch(connectParams as never, payload as never)).toContain(
      "ownerEpoch expected 440 got 441",
    );
  });

  it("still rejects an invalid nested hello value with a named field", () => {
    const frame = gatewayHelloFrame();
    const payload = frame.payload as Record<string, unknown>;
    (payload.toolSurface as { policy: Record<string, unknown> }).policy.workspaceOnly = "yes";

    const validated = validateWorkerAdmissionResponseFrameTolerant(frame);
    expect(validated.ok).toBe(false);
    expect(validated.ok === false ? validated.error : "").toContain("workspaceOnly");
  });
});
