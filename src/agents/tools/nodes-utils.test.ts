import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CallGatewayOptions } from "../../gateway/call.js";

const gatewayMocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
}));
vi.mock("./gateway.js", () => ({
  callGatewayTool: (...args: unknown[]) => gatewayMocks.callGatewayTool(...args),
}));

import { sshNodeId } from "../../shared/ssh-nodes.js";
import { loadNodeExecAvailability } from "../node-exec-availability.js";
import type { NodeListNode } from "./nodes-utils.js";
import {
  listNodes,
  resolveAgentNodeId,
  resolveNodeIdFromList,
  selectDefaultNodeFromList,
} from "./nodes-utils.js";

function node({ nodeId, ...overrides }: Partial<NodeListNode> & { nodeId: string }): NodeListNode {
  return {
    nodeId,
    caps: ["canvas"],
    connected: true,
    ...overrides,
  };
}

beforeEach(() => {
  gatewayMocks.callGatewayTool.mockReset();
});

describe("resolveNodeIdFromList defaults", () => {
  it("selects a default in one comparison per remaining candidate", () => {
    const nodes = Array.from({ length: 512 }, (_, index) =>
      node({ nodeId: `node-${String((index * 197) % 512).padStart(4, "0")}`, connectedAtMs: 1 }),
    );
    const original = nodes.slice();
    const compare = vi.spyOn(String.prototype, "localeCompare");
    let selected: NodeListNode | null;
    let comparisons: number;
    try {
      selected = selectDefaultNodeFromList(nodes, { fallback: "first" });
      comparisons = compare.mock.calls.length;
    } finally {
      compare.mockRestore();
    }
    expect(selected).toBe(nodes[0]);
    expect(nodes).toEqual(original);
    expect(comparisons).toBeLessThanOrEqual(nodes.length - 1);
  });

  it("ignores offline recency when any eligible node is connected", () => {
    const nodes: NodeListNode[] = [
      node({
        nodeId: "offline-phone",
        platform: "ios",
        connected: false,
        lastSeenAtMs: 5000,
      }),
      node({
        nodeId: "connected-desktop",
        platform: "android",
        connected: true,
        connectedAtMs: 1000,
        lastSeenAtMs: 1000,
      }),
    ];

    expect(resolveNodeIdFromList(nodes, undefined, true)).toBe("connected-desktop");
  });

  it("preserves local Mac preference when exactly one local Mac candidate exists", () => {
    const nodes: NodeListNode[] = [
      node({ nodeId: "ios-1", platform: "ios", lastSeenAtMs: 5000 }),
      node({ nodeId: "mac-1", platform: "macos", lastSeenAtMs: 1000 }),
    ];

    expect(resolveNodeIdFromList(nodes, undefined, true)).toBe("mac-1");
  });

  it("prefers most recently seen node when all candidates are disconnected", () => {
    const nodes: NodeListNode[] = [
      node({
        nodeId: "abc123-desktop",
        platform: "macos",
        connected: false,
        connectedAtMs: 9000,
        lastSeenAtMs: 1000,
      }),
      node({
        nodeId: "def456-phone",
        platform: "ios",
        connected: false,
        connectedAtMs: 1000,
        lastSeenAtMs: 5000,
      }),
    ];

    expect(resolveNodeIdFromList(nodes, undefined, true)).toBe("def456-phone");
  });

  it("uses stable nodeId ordering when disconnected nodes have no lastSeenAtMs", () => {
    const nodes: NodeListNode[] = [
      node({
        nodeId: "z-node",
        platform: "ios",
        connected: false,
        connectedAtMs: 9000,
        lastSeenAtMs: undefined,
      }),
      node({
        nodeId: "a-node",
        platform: "android",
        connected: false,
        connectedAtMs: 1000,
        lastSeenAtMs: undefined,
      }),
    ];

    expect(resolveNodeIdFromList(nodes, undefined, true)).toBe("a-node");
  });
});

describe("listNodes", () => {
  it("offers saved SSH machines only to agents that allow them", async () => {
    const lab = node({
      nodeId: "ssh:Lab",
      displayName: "Lab",
      connected: false,
      commands: ["system.run"],
    });
    gatewayMocks.callGatewayTool.mockResolvedValueOnce({ nodes: [lab] });
    const config = {
      gateway: { nodes: { ssh: { Lab: { host: "lab.example", user: "dev", port: 22 } } } },
      agents: {
        entries: {
          main: { tools: { exec: { allowMachines: ["*"] } } },
          listed: { tools: { exec: { allowMachines: ["Lab"] } } },
          other: { tools: { exec: { allowMachines: ["Office"] } } },
          empty: { tools: { exec: { allowMachines: [] } } },
          unset: {},
        },
      },
    };
    const availability = await loadNodeExecAvailability();
    for (const agentId of ["main", "listed"]) {
      expect(availability.isAvailable(undefined, { config, agentId })).toBe(true);
      expect(availability.isAvailable("Lab", { config, agentId })).toBe(true);
    }
    for (const agentId of ["other", "empty", "unset", "unknown"]) {
      expect(availability.isAvailable("ssh:Lab", { config, agentId })).toBe(false);
      expect(availability.isAvailable(undefined, { config, agentId })).toBe(false);
    }
    const inherited = (allowMachines: string[]) => ({
      ...config,
      tools: { exec: { allowMachines } },
    });
    const allows = (agentId: string, allowMachines: string[]) =>
      availability.isAvailable("Lab", { config: inherited(allowMachines), agentId });
    expect(allows("unset", ["*"])).toBe(true);
    expect(allows("unset", ["Lab"])).toBe(true);
    expect(allows("unset", ["Office"])).toBe(false);
    expect(allows("listed", [])).toBe(true);
    expect(allows("other", ["*"])).toBe(false);
    expect(allows("empty", ["*"])).toBe(false);

    const { agents: _agents, ...withoutRoster } = config;
    const main = { config: withoutRoster, agentId: "main" };
    expect(availability.isAvailable("Lab", main)).toBe(false);
    const { agents: _inheritedAgents, ...globalOnly } = inherited(["*"]);
    expect(availability.isAvailable("Lab", { config: globalOnly, agentId: "main" })).toBe(true);
  });

  it("does not replace a denied SSH machine with a similarly named device", async () => {
    const desk = node({ nodeId: "Office-desk", displayName: "Desk", connected: true });
    const office = node({ nodeId: "ssh:Office", displayName: "Office", connected: false });
    const paired = node({ nodeId: "paired", displayName: "Lab", connected: true });
    const lab = node({ nodeId: "ssh:Lab", displayName: "Lab", connected: false });
    const saved = { host: "office.example", user: "dev", port: 22 };
    gatewayMocks.callGatewayTool.mockResolvedValue({ nodes: [desk, office, paired, lab] });
    await expect(resolveAgentNodeId({}, "Office", {})).rejects.toThrow("unknown node");
    await expect(resolveAgentNodeId({}, "Office")).resolves.toBe("Office-desk");
    await expect(resolveAgentNodeId({}, "Office", { Office: saved })).resolves.toBe("ssh:Office");
    await expect(resolveAgentNodeId({}, "Office-desk", {})).resolves.toBe("Office-desk");
    await expect(resolveAgentNodeId({}, "Lab", {})).resolves.toBe("paired");
  });

  it("does not replace a denied SSH machine with an allowed one of the same normalized name", async () => {
    const nodes = ["Lab East", "Lab-East"].map((name) =>
      node({ nodeId: sshNodeId(name), displayName: name, connected: false }),
    );
    const allowed = { "Lab-East": { host: "lab.example", user: "dev", port: 22 } };
    gatewayMocks.callGatewayTool.mockResolvedValue({ nodes });
    await expect(resolveAgentNodeId({}, "Lab East", allowed)).rejects.toThrow("unknown node");
    await expect(resolveAgentNodeId({}, "ssh:Lab-East", allowed)).resolves.toBe("ssh:Lab-East");
  });

  it("requires an ID when a connected device and SSH machine share a name", () => {
    const paired = node({ nodeId: "paired", displayName: "Lab", connected: true });
    const ssh = node({ nodeId: "ssh:Lab", displayName: "Lab", connected: false });
    const nodes = [paired, ssh];
    expect(() => resolveNodeIdFromList(nodes, "Lab")).toThrow(/ambiguous node.*paired.*ssh:Lab/);
    expect(resolveNodeIdFromList(nodes, "ssh:Lab")).toBe("ssh:Lab");
    expect(resolveNodeIdFromList([paired, { ...ssh, nodeId: "retired" }], "Lab")).toBe("paired");
  });

  it("strips node context support when the active Gateway does not advertise it", async () => {
    gatewayMocks.callGatewayTool.mockImplementation(
      async (_method, _opts, _params, extra: Pick<CallGatewayOptions, "onHelloOk">) => {
        extra.onHelloOk?.({
          type: "hello-ok",
          protocol: 1,
          server: { version: "test", connId: "test" },
          features: { methods: ["node.list"], events: [], capabilities: [] },
          snapshot: {
            presence: [],
            health: {},
            stateVersion: { presence: 0, health: 0 },
            uptimeMs: 0,
          },
          auth: { role: "operator", scopes: [] },
          policy: { maxPayload: 1, maxBufferedBytes: 1, tickIntervalMs: 1 },
        });
        return {
          nodes: [
            node({ nodeId: "updated-node", caps: ["system", "system.run.execution-context.v1"] }),
          ],
        };
      },
    );
    expect((await listNodes({}))[0]?.caps).toEqual(["system"]);
  });

  it("rethrows a closed Gateway transport without consulting paired nodes", async () => {
    const error = new Error("gateway closed (1008): unauthorized");
    gatewayMocks.callGatewayTool.mockRejectedValueOnce(error).mockResolvedValueOnce({
      pending: [],
      paired: [{ nodeId: "stale-node", displayName: "Stale Node" }],
    });

    const signal = new AbortController().signal;
    await expect(listNodes({}, signal)).rejects.toBe(error);
    expect(gatewayMocks.callGatewayTool).toHaveBeenCalledTimes(1);
    expect(gatewayMocks.callGatewayTool).toHaveBeenCalledWith(
      "node.list",
      {},
      {},
      expect.objectContaining({ signal }),
    );
  });
});
