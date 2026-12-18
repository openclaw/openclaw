import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { nodePairingHandlers } from "../gateway/server-methods/nodes.pairing.js";
import { createContext } from "../gateway/server-plugin-in-process-dispatch.test-support.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { listNodePairing, requestNodePairing } from "../infra/device-pairing-node.js";
import { requestDevicePairing } from "../infra/device-pairing.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";

const { createOpenClawCodingToolsInternalAsync } = await import("../agents/agent-tools.js");
const { createAdmittedGatewayToolCallerIdentity, withGatewayToolCallerIdentity } =
  await import("../agents/tools/gateway-caller-context.js");
const { resolveGatewayScopedTools } = await import("../gateway/tool-resolution.js");
const { PARENT_KEY, RUN_KEY, scheduledTestJob, seedScheduledSessions, prepareScheduledTestRun } =
  await import("./execution-context-run.test-support.js");

const CFG: OpenClawConfig = {
  gateway: {
    roles: {
      default: "member",
      definitions: {
        member: { agents: "*", sessions: { others: "view" }, scopes: ["operator.cron"] },
        admin: { agents: "*", sessions: { others: "write" }, scopes: ["operator.admin"] },
      },
    },
  },
};
let profileId: string;
let releaseProfiles: (() => void) | undefined;

const stored = scheduledTestJob({
  name: "Approve pairing",
  payload: { kind: "agentTurn", message: "approve" },
  state: {},
  sourceConversation: { sessionKey: PARENT_KEY, sessionId: "parent-session" },
  createdActor: { type: "human", source: "profile", id: "profile-requester" },
});

beforeEach(async () => {
  setRuntimeConfigSnapshot(CFG);
  profileId = ensureProfileForEmail("pairing-requester@example.test").id;
  setUserProfileRole(profileId, "admin");
  stored.createdActor = { type: "human", source: "profile", id: profileId };
  releaseProfiles = (await prepareUserProfileCatalog()).release;
  seedScheduledSessions();
});
afterEach(() => {
  releaseProfiles?.();
  releaseProfiles = undefined;
});

async function approveFromScheduledRun(runtime: "embedded" | "cli", revokeDuringList: boolean) {
  const nodeId = `node-${runtime}-${revokeDuringList ? "revoked" : "owner"}`;
  const device = await requestDevicePairing({
    deviceId: nodeId,
    publicKey: `pk-${nodeId}`,
    role: "node",
    roles: ["node"],
    scopes: [],
  });
  await approveDevicePairing(device.request.requestId, { callerScopes: [] });
  const { request } = await requestNodePairing({
    nodeId,
    platform: "macos",
    deviceFamily: "Mac",
  });
  const dispatched: string[] = [];
  const context = createContext([
    [
      "node.pair.list",
      "operator.pairing",
      "nodes",
      async (options) => {
        dispatched.push("node.pair.list");
        await nodePairingHandlers["node.pair.list"]!(options);
        if (revokeDuringList) {
          setUserProfileRole(profileId, "member");
        }
      },
    ],
    [
      "node.pair.approve",
      "operator.pairing",
      "nodes",
      async (options) => {
        dispatched.push("node.pair.approve");
        await nodePairingHandlers["node.pair.approve"]!(options);
      },
    ],
  ]);
  Object.assign(context, { nodeRegistry: { get: () => undefined }, broadcast: () => {} });
  const { occurrence, admission } = await prepareScheduledTestRun({
    cfg: CFG,
    job: stored,
    sessionKey: RUN_KEY,
    toolsAllow: ["*"],
    resolveGatewayContext: () => context,
  });
  try {
    const admitted = await admission.preparedRunAdmission.admit("embedded");
    const tools =
      runtime === "embedded"
        ? await createOpenClawCodingToolsInternalAsync({
            config: CFG,
            agentId: "main",
            sessionKey: RUN_KEY,
            sessionId: "run-session",
            runId: "run-1",
            trigger: "cron",
            jobId: stored.id,
            operationalRunInstance: admitted.operationalRunInstance,
            toolConstructionPlan: {
              includeBaseCodingTools: false,
              includeShellTools: false,
              includeChannelTools: false,
              includeOpenClawTools: true,
              includePluginTools: false,
            },
          })
        : (
            await resolveGatewayScopedTools({
              cfg: CFG,
              sessionKey: RUN_KEY,
              sessionId: "run-session",
              runId: "run-1",
              senderIsOwner: false,
              surface: "loopback",
              admittedRunContext: admitted,
              toolsAllow: ["*"],
            })
          ).tools;
    const nodes = tools.find((tool) => tool.name === "nodes");
    if (!nodes) {
      throw new Error("the owner run was not offered nodes");
    }
    const caller = createAdmittedGatewayToolCallerIdentity({
      admittedRunContext: admitted,
      agentId: "main",
      sessionKey: RUN_KEY,
    });
    const outcome = await withGatewayToolCallerIdentity(caller, () =>
      nodes.execute("call", { action: "approve", requestId: request.requestId }),
    ).then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error: String(error) }),
    );
    const pairing = await listNodePairing();
    return {
      outcome,
      dispatched,
      stillPending: pairing.pending.some((entry) => entry.requestId === request.requestId),
    };
  } finally {
    admission.close();
    occurrence.release();
  }
}

describe.each(["embedded", "cli"] as const)("%s scheduled run", (runtime) => {
  it("approves a pending node pairing for an owner requester through the Gateway", async () => {
    const run = await approveFromScheduledRun(runtime, false);
    expect(run.outcome.ok).toBe(true);
    expect(run.dispatched).toEqual(["node.pair.list", "node.pair.approve"]);
    expect(run.stillPending).toBe(false);
  });

  it("finishes node pairing when the requester is revoked during an admitted run", async () => {
    const run = await approveFromScheduledRun(runtime, true);
    expect(run.outcome.ok).toBe(true);
    expect(run.dispatched).toEqual(["node.pair.list", "node.pair.approve"]);
    expect(run.stillPending).toBe(false);
  });
});
