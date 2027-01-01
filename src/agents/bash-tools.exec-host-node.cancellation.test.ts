import fs from "node:fs/promises";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { resolveExecApprovalsFromFile } from "../infra/exec-approvals.js";
import type { ExecAsk, ExecSecurity } from "../infra/exec-approvals.js";
import type { ExecAutoReviewer } from "../infra/exec-auto-review.js";
import type { PreparedRunExecPolicy } from "../infra/system-run-approval-context.js";
import { formatExecCommand } from "../infra/system-run-command.js";
import { buildSystemRunPreparePayload } from "../test-utils/system-run-prepare-payload.js";
import { executeNodeHostCommand } from "./bash-tools.exec-host-node.js";
import type { ExecuteNodeHostCommandParams } from "./bash-tools.exec-host-node.types.js";
import * as execHostShared from "./bash-tools.exec-host-shared.js";

type NodeApprovalPolicy = Awaited<ReturnType<typeof execHostShared.resolveExecHostApprovalContext>>;
type GatewayCallParams = {
  command?: string;
  params?: Parameters<typeof buildSystemRunPreparePayload>[0];
  id?: string;
};
const callGatewayToolMock = vi.hoisted(() =>
  vi.fn<(method: string, options: unknown, params?: GatewayCallParams) => Promise<unknown>>(),
);

vi.mock("./tools/gateway.js", () => ({ callGatewayTool: callGatewayToolMock }));
vi.mock("./tools/nodes-utils.js", () => ({
  listNodes: async () => [
    {
      nodeId: "node-1",
      connected: true,
      platform: nodePlatform,
      commands: ["system.run", "system.run.prepare"],
    },
  ],
  resolveNodeIdFromList: () => "node-1",
}));

function createPolicy(security: ExecSecurity, ask: ExecAsk): NodeApprovalPolicy {
  nodePolicy = { security, ask };
  const defaults = { ...nodePolicy, askFallback: "deny" as const, autoAllowSkills: false };
  return {
    approvals: resolveExecApprovalsFromFile({
      file: { version: 1, defaults, agents: {} },
      agentId: "main",
    }),
    hostSecurity: security,
    hostAsk: ask,
    askFallback: "deny",
  };
}

const autoReviewPlatform = process.platform === "win32" ? "win32" : "darwin";
let nodePlatform: string;
let executable: string;
let workdir: string;
let nodePolicy: PreparedRunExecPolicy;
let policySpy: MockInstance<typeof execHostShared.resolveExecHostApprovalContext>;
let controller: AbortController;
let reviewer: ReturnType<typeof vi.fn<ExecAutoReviewer>>;

function createRequest(overrides: Partial<ExecuteNodeHostCommandParams>) {
  return {
    command: formatExecCommand([executable, "--version"]),
    workdir,
    env: {},
    security: "full",
    ask: "off",
    defaultTimeoutSec: 30,
    approvalRunningNoticeMs: 0,
    warnings: [],
    agentId: "main",
    sessionKey: "agent:main:main",
    autoReviewer: reviewer,
    signal: controller.signal,
    ...overrides,
  } satisfies ExecuteNodeHostCommandParams;
}

describe("node-host dispatch cancellation", () => {
  beforeAll(async () => {
    executable = await fs.realpath(process.execPath);
    workdir = await fs.realpath(process.cwd());
  });

  beforeEach(() => {
    nodePlatform = autoReviewPlatform;
    controller = new AbortController();
    reviewer = vi.fn<ExecAutoReviewer>(async () => ({
      decision: "allow-once",
      risk: "low",
      rationale: "safe command",
    }));
    nodePolicy = { security: "full", ask: "off" };
    policySpy = vi.spyOn(execHostShared, "resolveExecHostApprovalContext");
    callGatewayToolMock.mockReset().mockImplementation(async (method, _options, params) => {
      if (method === "exec.approvals.node.get") {
        return {
          file: {
            version: 1,
            defaults: nodePolicy,
            agents: { main: { allowlist: [] } },
          },
        };
      }
      if (method === "exec.approval.request") {
        return { status: "accepted", id: params?.id };
      }
      if (method === "exec.approval.resolve") {
        return { ok: true };
      }
      if (method === "node.invoke" && params?.command === "system.run.prepare") {
        if (!params.params) {
          throw new Error("expected system.run.prepare parameters");
        }
        const prepared = buildSystemRunPreparePayload(params.params);
        return { payload: { ...prepared.payload, execPolicy: nodePolicy } };
      }
      if (method === "node.invoke" && params?.command === "system.run") {
        return { payload: { success: true, stdout: "ok", exitCode: 0 } };
      }
      throw new Error(`unexpected gateway call: ${method} ${params?.command ?? ""}`);
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["full", "off", false],
    ["allowlist", "on-miss", true],
  ] as const)(
    "never dispatches %s/%s after cancellation during final policy",
    async (security, ask, autoReview) => {
      nodePlatform = autoReview ? autoReviewPlatform : process.platform;
      const reason = new Error("cancelled during final node dispatch policy");
      const policy = createPolicy(security, ask);
      const checkpoint = createDeferred<NodeApprovalPolicy>();
      const policyEntered = createDeferred();
      policySpy.mockResolvedValueOnce(policy).mockImplementationOnce(() => {
        policyEntered.resolve();
        return checkpoint.promise;
      });
      const result = executeNodeHostCommand(createRequest({ security, ask, autoReview }));
      const drained = result.catch(() => undefined);
      try {
        await Promise.race([policyEntered.promise, result]);
        controller.abort(reason);
        checkpoint.resolve(policy);

        await expect(result).rejects.toBe(reason);
        expect(
          callGatewayToolMock.mock.calls.some(
            ([method, , params]) => method === "node.invoke" && params?.command === "system.run",
          ),
        ).toBe(false);
        expect(
          callGatewayToolMock.mock.calls.filter(([method]) => method === "exec.approval.request"),
        ).toHaveLength(autoReview ? 1 : 0);
        expect(reviewer).toHaveBeenCalledTimes(autoReview ? 1 : 0);
      } finally {
        controller.abort(reason);
        checkpoint.resolve(policy);
        await drained;
      }
    },
  );

  it("refuses unreviewed Linux login startup before auto-review or dispatch", async () => {
    nodePlatform = "linux";
    policySpy.mockResolvedValue(createPolicy("allowlist", "on-miss"));
    await expect(
      executeNodeHostCommand(
        createRequest({ security: "allowlist", ask: "on-miss", autoReview: true }),
      ),
    ).rejects.toThrow("Update the node and reconnect");
    expect(reviewer).not.toHaveBeenCalled();
    expect(
      callGatewayToolMock.mock.calls.some(([, , params]) => params?.command === "system.run"),
    ).toBe(false);
  });

  it("forwards cancellation without removing auto-reviewed execution scopes", async () => {
    policySpy.mockResolvedValue(createPolicy("allowlist", "on-miss"));

    const result = await executeNodeHostCommand(
      createRequest({ security: "allowlist", ask: "on-miss", autoReview: true }),
    );

    expect(result.details).toMatchObject({ status: "completed", exitCode: 0, aggregated: "ok" });
    expect(result.content).toEqual([{ type: "text", text: "Node: node-1\nok" }]);
    expect(callGatewayToolMock).toHaveBeenCalledWith(
      "node.invoke",
      { timeoutMs: 40_000 },
      expect.objectContaining({ command: "system.run" }),
      {
        scopes: ["operator.write", "operator.approvals"],
        signal: controller.signal,
      },
    );
  });
});
