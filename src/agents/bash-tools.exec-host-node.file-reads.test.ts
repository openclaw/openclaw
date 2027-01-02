import { beforeEach, expect, it, vi } from "vitest";
import { buildSystemRunPreparePayload } from "../test-utils/system-run-prepare-payload.js";
import { executeNodeHostCommand } from "./bash-tools.exec-host-node.js";
import { createToolSkillUseRecorder } from "./tool-skill-use-scope.js";

type GatewayCallParams = {
  command?: string;
  params?: Parameters<typeof buildSystemRunPreparePayload>[0];
};
const gateway = vi.hoisted(() => ({
  platform: "windows",
  call: vi.fn<(method: string, options: unknown, params?: GatewayCallParams) => Promise<unknown>>(),
}));

vi.mock("./tools/gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tools/gateway.js")>()),
  callGatewayTool: gateway.call,
}));
vi.mock("./tools/nodes-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tools/nodes-utils.js")>()),
  listNodes: async () => [
    {
      nodeId: "node-1",
      connected: true,
      platform: gateway.platform,
      commands: ["system.run", "system.run.prepare"],
    },
  ],
  resolveNodeIdFromList: () => "node-1",
}));

const policy = { security: "full", ask: "off" } as const;

beforeEach(() => {
  gateway.call.mockReset().mockImplementation(async (method, _options, params) => {
    if (method === "exec.approvals.node.get") {
      return { file: { version: 1, defaults: policy, agents: { main: { allowlist: [] } } } };
    }
    if (method === "node.invoke" && params?.command === "system.run.prepare") {
      if (!params.params) {
        throw new Error("expected system.run.prepare parameters");
      }
      const cwd = gateway.platform === "windows" ? "C:\\skills\\demo" : "/srv/skills/demo";
      const { payload } = buildSystemRunPreparePayload({ ...params.params, cwd });
      return {
        payload: {
          ...payload,
          cwdResolution: { requested: params.params.cwd, resolved: cwd },
          execPolicy: policy,
        },
      };
    }
    if (method === "node.invoke" && params?.command === "system.run") {
      return { payload: { success: true, stdout: "# Demo", exitCode: 0 } };
    }
    throw new Error(`unexpected gateway call: ${method} ${params?.command ?? ""}`);
  });
});

it.each([
  ["windows", "type SKILL.md", ["node://node-1/skills/demo/SKILL.md"]],
  ["windows", "cat SKILL.md", []],
  ["linux", "cat SKILL.md", ["node://node-1/skills/demo/SKILL.md"]],
  ["linux", "type SKILL.md", []],
])(
  "reports a %s node read of %j in that node's shell syntax",
  async (platform, command, expected) => {
    gateway.platform = platform;
    const paths: string[] = [];
    const recorder = createToolSkillUseRecorder(
      () => {},
      (filePath) => {
        paths.push(filePath);
        return undefined;
      },
    );
    const result = await recorder.run(() =>
      executeNodeHostCommand({
        command,
        workdir: "node://node-1/skills/demo",
        env: {},
        security: "full",
        ask: "off",
        defaultTimeoutSec: 30,
        approvalRunningNoticeMs: 0,
        warnings: [],
        agentId: "main",
        sessionKey: "agent:main:main",
      }),
    );
    expect(result.details).toMatchObject({ status: "completed", exitCode: 0 });
    expect(paths).toEqual(expected);
  },
);
