import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXEC_APPROVAL_TIMEOUT_MS,
  requireValidExecTarget,
} from "../infra/exec-approvals.js";
import { withEnv } from "../test-utils/env.js";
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

it("uses the exec default for foreground calls that cannot return a process handle", () => {
  const processToolAvailabilityRef = { value: true };
  const tool = createLazyExecTool({ host: "sandbox", timeoutSec: 300, processToolAvailabilityRef });
  const args = { command: "echo ready" };
  expect(tool.getExecutionTimeoutMs?.(args)).toBeUndefined();
  expect(tool.getExecutionTimeoutMs?.({ ...args, awaitResults: true })).toBe(300_000);
  expect(tool.getExecutionTimeoutMs?.({ ...args, yieldMs: 120_000 })).toBe(120_000);
  expect(tool.getExecutionTimeoutMs?.({ ...args, awaitResults: "true" })).toBe(300_000);
  expect(tool.getExecutionTimeoutMs?.({ ...args, yieldMs: "120000" })).toBe(120_000);
  expect(tool.getExecutionTimeoutMs?.({ ...args, background: true })).toBeUndefined();
  processToolAvailabilityRef.value = false;
  expect(tool.getExecutionTimeoutMs?.(args)).toBe(300_000);
  expect(tool.getExecutionTimeoutMs?.({ ...args, background: true })).toBe(300_000);
  expect(tool.getExecutionTimeoutMs?.({ ...args, timeoutSeconds: 25 })).toBeUndefined();
});

it("reserves Gateway approval time before the command or process handoff", () => {
  const tool = createLazyExecTool({ host: "gateway", mode: "ask", timeoutSec: 300 });
  const args = { command: "echo ready" };
  expect(tool.getExecutionTimeoutMs?.({ ...args, awaitResults: true })).toBe(
    DEFAULT_EXEC_APPROVAL_TIMEOUT_MS + 300_000,
  );
  expect(tool.getExecutionTimeoutMs?.({ ...args, yieldMs: 120_000 })).toBe(
    DEFAULT_EXEC_APPROVAL_TIMEOUT_MS + 120_000,
  );
});

it("allows paired-device preparation and approval before a sandbox command runs", () => {
  const tool = createLazyExecTool({
    host: "sandbox",
    mode: "ask",
    timeoutSec: 300,
    sandbox: {
      containerName: "paired",
      workspaceDir: "/w",
      containerWorkdir: "/w",
      placement: true,
      placementNodeId: "device-a",
    },
  });
  const wait = withEnv({ OPENCLAW_TIMEOUTS: JSON.stringify({ "exec.node-prepare": 45_000 }) }, () =>
    tool.getExecutionTimeoutMs?.({ command: "echo ready", awaitResults: true }),
  );
  expect(wait).toBe(45_000 + DEFAULT_EXEC_APPROVAL_TIMEOUT_MS + 300_000);
});

it("allows model preparation and review before human approval and a short yield", () => {
  const tool = createLazyExecTool({
    host: "gateway",
    mode: "auto",
    timeoutSec: 300,
    reviewer: { timeoutMs: 60_000 },
  });
  const args = { command: "echo ready" };
  const beforeLaunch = 60_000 + 60_000 + DEFAULT_EXEC_APPROVAL_TIMEOUT_MS;
  expect(tool.getExecutionTimeoutMs?.({ ...args, awaitResults: true })).toBe(
    beforeLaunch + 300_000,
  );
  expect(tool.getExecutionTimeoutMs?.({ ...args, yieldMs: 5_000 })).toBe(beforeLaunch + 5_000);
});

describe("foreground node exec wait budgets", () => {
  it("reserves preparation and the final companion check before the command runs", () => {
    const tool = pinExecToolTarget(createLazyExecTool({ timeoutSec: 60 }), { host: "node" });
    const wait = (prepareMs: number) =>
      withEnv({ OPENCLAW_TIMEOUTS: JSON.stringify({ "exec.node-prepare": prepareMs }) }, () =>
        tool.getExecutionTimeoutMs?.({ command: "echo ready", timeoutSeconds: 0 }),
      );
    expect(wait(65_000)).toBe(200_000);
    expect(wait(1_200_000_000)).toBe(2_147_483_647);
  });

  it.each([
    { timeoutSec: undefined, timeoutSeconds: undefined, expectedMs: 1_860_000 },
    { timeoutSec: 120, timeoutSeconds: 5, expectedMs: 65_000 },
    { timeoutSec: 120, timeoutSeconds: 0, expectedMs: 160_000 },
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

it("lets a remote placement reach another node but not the Gateway host", () => {
  const sandbox = { containerName: "c", workspaceDir: "/w", containerWorkdir: "/w" };
  const placed = { sandbox: { ...sandbox, placement: true as const } };
  expect(resolveExecHost({ node: "device-b" }, placed)).toBe("node");
  expect(resolveExecHost({ host: "node", node: "device-b" }, placed)).toBe("node");
  expect(resolveExecHost({}, placed)).toBe("sandbox");
  expect(() => resolveExecHost({ host: "gateway" }, placed)).toThrow("exec host not allowed");
  const gatewayHosted = { ...placed, host: "gateway" as const };
  expect(resolveExecHost({}, gatewayHosted)).toBe("sandbox");
  expect(resolveExecHost({ host: "gateway" }, gatewayHosted)).toBe("sandbox");
  expect(() => resolveExecHost({ node: "device-b" }, gatewayHosted)).toThrow(
    "exec host not allowed",
  );
  const elevated = { enabled: true, allowed: true, defaultLevel: "on" as const };
  expect(resolveExecHost({ elevated: true }, { ...placed, elevated })).toBe("sandbox");
  expect(resolveExecHost({ elevated: true }, { sandbox, elevated })).toBe("gateway");
  expect(() => resolveExecHost({ node: "device-b" }, { sandbox })).toThrow("exec host not allowed");
  expect(() => resolveExecHost({ node: "device-b" }, { ...placed, sandboxRequired: true })).toThrow(
    "this session requires a sandbox",
  );
  const hostSchema = (tool: ReturnType<typeof createExecTool>) =>
    (tool.parameters as { properties: { host: { enum?: string[] } } }).properties.host;
  expect(hostSchema(createExecTool(placed)).enum).toEqual(["auto", "sandbox", "node"]);
  expect(hostSchema(createExecTool({ sandbox })).enum).toEqual(["auto", "sandbox"]);
});
