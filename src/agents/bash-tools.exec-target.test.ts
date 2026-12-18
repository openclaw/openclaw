import { describe, expect, it } from "vitest";
import { requireValidExecTarget } from "../infra/exec-approvals.js";
import { resolveExecHost, resolveExecTarget } from "./bash-tools.exec-target.js";
import { createExecTool } from "./bash-tools.js";
import { pinExecToolTarget } from "./exec-tool-target-pinning.js";
import { createLazyExecTool } from "./lazy-exec-tool.js";
import { consumeToolExecutionNotStarted as consumeTrustedToolNoStartError } from "./tool-effect-receipt.js";

describe("resolveExecTarget", () => {
  it("authenticates the sandbox escape rejection once, not copies or invalid syntax", () => {
    let denied: unknown;
    try {
      resolveExecTarget({
        configuredTarget: "auto",
        requestedTarget: "gateway",
        elevatedRequested: false,
        sandboxAvailable: true,
      });
    } catch (error) {
      denied = error;
    }
    expect(denied).toBeInstanceOf(Error);
    if (!(denied instanceof Error)) {
      throw new Error("expected host-policy rejection");
    }
    expect(denied.message).toBe(
      "exec host not allowed (requested gateway; configured host is auto; set tools.exec.host=gateway to allow this override).",
    );
    const serialized = JSON.stringify(denied);
    for (const copy of [
      new Error(denied.message),
      Object.assign(new Error(denied.message), denied),
      structuredClone(denied),
      JSON.parse(serialized),
    ]) {
      expect(consumeTrustedToolNoStartError(copy)).toBe(false);
    }
    expect(Object.keys(denied)).toEqual([]);
    expect(consumeTrustedToolNoStartError(denied)).toBe(true);
    expect(consumeTrustedToolNoStartError(denied)).toBe(false);
    let invalid: unknown;
    try {
      requireValidExecTarget("invalid-host");
    } catch (error) {
      invalid = error;
    }
    expect(invalid).toBeInstanceOf(Error);
    expect(consumeTrustedToolNoStartError(invalid)).toBe(false);
  });

  it.each([
    ["auto", undefined, false, false, "auto", "gateway"],
    ["auto", "node", false, true, "node", "node"],
    ["node", "node", true, false, "node", "node"],
    ["auto", "sandbox", true, true, "gateway", "gateway"],
    ["node", "auto", false, true, "node", "node"],
  ] as const)(
    "resolves configured=%s requested=%s sandbox=%s elevated=%s to selected=%s host=%s",
    (
      configuredTarget,
      requestedTarget,
      sandboxAvailable,
      elevatedRequested,
      selectedTarget,
      effectiveHost,
    ) => {
      expect(
        resolveExecTarget({
          configuredTarget,
          requestedTarget,
          elevatedRequested,
          sandboxAvailable,
        }),
      ).toEqual({
        configuredTarget,
        requestedTarget: requestedTarget === "auto" ? null : (requestedTarget ?? null),
        selectedTarget,
        effectiveHost,
      });
    },
  );

  it("rejects a node override from auto when sandbox is available", () => {
    expect(() =>
      resolveExecTarget({
        configuredTarget: "auto",
        requestedTarget: "node",
        elevatedRequested: false,
        sandboxAvailable: true,
      }),
    ).toThrow(
      "exec host not allowed (requested node; configured host is auto; set tools.exec.host=node to allow this override).",
    );
  });

  it("rejects gateway override from configured node even with elevation", () => {
    expect(() =>
      resolveExecTarget({
        configuredTarget: "node",
        requestedTarget: "gateway",
        elevatedRequested: true,
        sandboxAvailable: false,
      }),
    ).toThrow(
      "exec host not allowed (requested gateway; configured host is node; set tools.exec.host=gateway or auto to allow this override).",
    );
  });

  describe("required session sandbox", () => {
    it.each(["node"] as const)(
      "rejects explicit host=%s even when configured host matches",
      (host) => {
        expect(() =>
          resolveExecTarget({
            configuredTarget: host,
            requestedTarget: host,
            elevatedRequested: false,
            sandboxAvailable: true,
            sandboxRequired: true,
          }),
        ).toThrow(/sandbox|required|not allowed/i);
      },
    );

    it("keeps per-call auto sandboxed despite configured node", () => {
      expect(
        resolveExecTarget({
          configuredTarget: "node",
          requestedTarget: "auto",
          elevatedRequested: false,
          sandboxAvailable: true,
          sandboxRequired: true,
        }),
      ).toMatchObject({ configuredTarget: "auto", effectiveHost: "sandbox" });
    });

    it("rejects elevated requests before they can select the gateway", () => {
      expect(() =>
        resolveExecTarget({
          configuredTarget: "auto",
          elevatedRequested: true,
          sandboxAvailable: true,
          sandboxRequired: true,
        }),
      ).toThrow(/sandbox|required|elevated/i);
    });

    it("fails closed when the required sandbox is unavailable", () => {
      expect(() =>
        resolveExecTarget({
          configuredTarget: "auto",
          elevatedRequested: false,
          sandboxAvailable: false,
          sandboxRequired: true,
        }),
      ).toThrow(/sandbox|required|unavailable/i);
    });
  });
});

describe("removed exec timeout field", () => {
  it("rejects a stale timeout argument before command execution", async () => {
    const tool = createExecTool({ host: "gateway", security: "full", ask: "off" });

    await expect(
      tool.execute("legacy-timeout", {
        command: "exit 99",
        timeout: 5,
      } as never),
    ).rejects.toThrow('exec parameter "timeout" is unsupported; use "timeoutSeconds" instead');
  });
});

describe("SSH machine selection", () => {
  const lookup = { action: "list_machines" } as const;

  it("lists only names at call time and rejects stale destinations without running a command", async () => {
    const lab = { host: "lab.example", user: "operator", port: 22 };
    const machines: Record<string, typeof lab> = {};
    const config = { tools: { exec: { machines } } };
    const tool = createLazyExecTool({ config });
    await expect(tool.execute("missing", {})).rejects.toThrow("command");
    const list = async () => (await tool.execute("lookup", lookup)).content;
    expect(await list()).toEqual([{ type: "text", text: "Saved SSH machines: []" }]);
    machines.Cedar = lab;
    const emptyTarget = { ...lookup, machine: "", node: "", host: "auto" };
    expect(tool.getExecutionTimeoutMs?.(emptyTarget)).toBeUndefined();
    expect((await tool.execute("empty-selector", emptyTarget)).content).toEqual(await list());
    for (const target of [{ host: "gateway" }, { node: "desk" }]) {
      await expect(
        tool.execute("conflict", { machine: "Cedar", command: "exit 99", ...target }),
      ).rejects.toThrow("Use machine without host or node.");
    }
    expect(await list()).toEqual([{ type: "text", text: 'Saved SSH machines: ["Cedar"]' }]);
    delete machines.Cedar;
    machines.Pine = lab;
    for (const machine of ["Cedar", "?", "", "operator@lab.example", "constructor"]) {
      await expect(tool.execute("unknown", { command: "exit 99", machine })).rejects.toThrow(
        'No command ran. Saved SSH machines: ["Pine"]',
      );
    }
    await expect(tool.execute("mixed", { ...lookup, command: "exit 99" })).rejects.toThrow(
      "without a command",
    );
    const guest = createLazyExecTool({ config, participationRoot: "/shared" });
    expect(guest.parameters).toBe(tool.parameters);
    await expect(guest.execute("guest", lookup)).rejects.toThrow(
      "SSH machine unavailable in this session.",
    );
    const bound = createLazyExecTool({ config, node: "desk" });
    expect(bound.parameters).not.toHaveProperty("properties.machine");
    await expect(bound.execute("bound", lookup)).rejects.toThrow(
      "SSH machine unavailable in this session.",
    );
    expect(tool.parameters).toHaveProperty("properties.machine");
  });

  it("uses the agent's allowed names for both discovery and refused commands", async () => {
    const host = { host: "lab.example", user: "operator", port: 22 };
    const config = {
      agents: {
        entries: {
          research: { tools: { exec: { allowMachines: ["Lab", "Retired"] } } },
          offline: { tools: { exec: { allowMachines: [] } } },
          owner: {},
        },
      },
      tools: { exec: { machines: { Lab: host, Office: host } } },
    };
    const tool = createLazyExecTool({ config, sessionKey: "agent:research:main" });
    const visible = 'Saved SSH machines: ["Lab"]';
    expect((await tool.execute("list", lookup)).content).toEqual([{ type: "text", text: visible }]);
    for (const machine of ["Office", "lab", "Retired"]) {
      await expect(tool.execute("denied", { command: "hostname", machine })).rejects.toMatchObject({
        name: "ToolInputError",
        message: `Unknown SSH machine. No command ran. ${visible}`,
      });
    }
    const offline = createExecTool({ config, agentId: "offline" });
    expect((await offline.execute("none", lookup)).content).toEqual([
      { type: "text", text: "Saved SSH machines: []" },
    ]);
    const owner = createExecTool({ config, agentId: "owner" });
    expect((await owner.execute("all", lookup)).content).toEqual([
      { type: "text", text: 'Saved SSH machines: ["Lab","Office"]' },
    ]);
  });

  it.each(["node", "gateway"] as const)("rejects an SSH machine on a pinned %s tool", (host) => {
    const tool = pinExecToolTarget(createLazyExecTool(), { host });
    expect(tool.parameters).not.toHaveProperty("properties.action");
    expect(tool.parameters).toMatchObject({ required: ["command"] });
    expect(() => tool.execute("pinned", { action: "list_machines" })).toThrow(/pinned to host=/);
    expect(() => tool.execute("pinned", { command: "exit 99", machine: "lab" })).toThrow(
      /pinned to host=/,
    );
  });
});

describe("named node host policy", () => {
  const sandbox = {
    containerName: "test-sandbox",
    workspaceDir: "/workspace",
    containerWorkdir: "/workspace",
  };

  it.each([
    { host: "gateway" as const },
    { sandbox },
    { host: "node" as const, sandbox, sandboxRequired: true },
  ])("keeps node-only calls within configured policy %j", (defaults) => {
    expect(() => resolveExecHost({ node: "node-1" }, defaults)).toThrow(
      /exec host not allowed.*node/,
    );
  });
});

describe("foreground node exec wait budgets", () => {
  it.each([
    { timeoutSec: undefined, timeoutSeconds: undefined, expectedMs: 1_830_000 },
    { timeoutSec: 120, timeoutSeconds: 5, expectedMs: 35_000 },
    { timeoutSec: 120, timeoutSeconds: 0, expectedMs: 130_000 },
  ])(
    "keeps prepared and pinned budgets for $timeoutSec/$timeoutSeconds seconds",
    ({ timeoutSec, timeoutSeconds, expectedMs }) => {
      for (const createTool of [createExecTool, createLazyExecTool]) {
        const tool = createTool({ host: "node", timeoutSec });
        const args = { command: "echo ready", timeoutSeconds };
        expect(tool.getExecutionTimeoutMs?.(args)).toBe(expectedMs);
        const defaultTool = createTool({ timeoutSec });
        expect(defaultTool.getExecutionTimeoutMs?.({ ...args, node: "node-1" })).toBe(expectedMs);

        const nodeTool = pinExecToolTarget(tool, { host: "node" });
        expect(nodeTool.getExecutionTimeoutMs?.({ ...args, host: "gateway" })).toBe(expectedMs);

        const gatewayTool = pinExecToolTarget(tool, { host: "gateway" });
        expect(gatewayTool.getExecutionTimeoutMs?.(args)).toBeUndefined();
      }
    },
  );
});

it("offers interruption only for locally owned foreground execution", () => {
  for (const createTool of [createExecTool, createLazyExecTool]) {
    const tool = createTool();
    if (typeof tool.interruptible !== "function") {
      throw new Error("Expected exec interruption policy");
    }
    expect(tool.interruptible({ command: ":" })).toBe(true);
    for (const args of [{ host: "node" as const }, { node: "remote" }, { background: true }]) {
      expect(tool.interruptible({ command: ":", ...args })).toBe(false);
    }
    expect(pinExecToolTarget(tool, { host: "node" }).interruptible).toBeUndefined();
  }
});
