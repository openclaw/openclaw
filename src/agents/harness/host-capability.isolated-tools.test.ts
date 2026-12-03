import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectAgentToolsExecPolicy } from "../agent-tools.execution-policy.js";
import * as localRunner from "../isolated-local-tool-runner.js";
import { resolveExecToolConfig } from "../lazy-exec-tool.js";
import { createAdmittedHostCapabilityTestFixture } from "./host-capability.test-support.js";

describe("Antigravity tool placement", () => {
  afterEach(() => vi.restoreAllMocks());

  async function prepare(permissionMode: "guarded" | "read-only" | "full" = "guarded") {
    const workspaceDir = process.cwd();
    const config = { tools: { profile: "full" as const } };
    const host = await createAdmittedHostCapabilityTestFixture(
      {
        runId: "local-antigravity-tools-" + permissionMode,
        agentId: "main",
        sessionId: "local-antigravity-session",
        sessionKey: "agent:main:local-antigravity-session",
        permissionMode,
        workspaceDir,
        config,
      },
      { pluginId: "antigravity-native", gatewayContext: true },
    );
    return {
      getTools: () =>
        expectDefined(
          host.hostCapabilities.createToolSurfaceAsync,
          "async tool surface",
        )({
          workspaceDir,
          config,
          forceMessageTool: true,
        }),
      [Symbol.dispose]() {
        host.closeHost();
        host.closeGateway();
        host.closeAdmission();
      },
    };
  }

  it("exposes workspace tools and only foreground exec when Gateway tools are permitted", async () => {
    // Inspect the host-built schema without requiring a tool socket or executable on the test host.
    const installed = vi.spyOn(localRunner, "prepareIsolatedLocalToolRunner").mockResolvedValue({
      executable: "/usr/bin/false",
    });
    using host = await prepare();
    const tools = await host.getTools();
    expect(installed).toHaveBeenCalledExactlyOnceWith(
      "/usr/local/libexec/openclaw-antigravity-tools/tool-runner.py",
    );
    expect(tools.map((tool) => tool.name).toSorted()).toEqual([
      "apply_patch",
      "edit",
      "exec",
      "ls",
      "read",
      "write",
    ]);
    const schema = expectDefined(
      tools.find((tool) => tool.name === "exec")?.parameters,
      "isolated exec schema",
    );
    expect(schema).toMatchObject({ required: ["command"] });
    if (!("properties" in schema) || !schema.properties || typeof schema.properties !== "object") {
      throw new Error("Expected an object schema for isolated exec");
    }
    expect(Object.keys(schema.properties).toSorted()).toEqual([
      "command",
      "timeoutSeconds",
      "title",
    ]);
  });

  it("binds Read only to workspace reads without exposing shell or mutation tools", async () => {
    vi.spyOn(localRunner, "prepareIsolatedLocalToolRunner").mockResolvedValue({
      executable: "/usr/bin/false",
    });
    using host = await prepare("read-only");
    const tools = await host.getTools();
    expect(tools.map((tool) => tool.name).toSorted()).toEqual(["ls", "read"]);
  });

  it("refuses an unavailable runner and rejects Full instead of substituting ordinary tools", async () => {
    vi.spyOn(localRunner, "prepareIsolatedLocalToolRunner").mockResolvedValue(undefined);
    using guarded = await prepare();
    await expect(guarded.getTools()).rejects.toThrow("isolated local tool runner");
    using full = await prepare("full");
    await expect(full.getTools()).rejects.toThrow("explicit Antigravity Full Access session");
  });

  it.each([
    [{ mode: "deny" }, "deny", "off"],
    [{ mode: "allowlist" }, "allowlist", "off"],
    [{ security: "full", ask: "always" }, "full", "always"],
    [{ mode: "full" }, "full", "off"],
  ] as const)("keeps the deployment floor %j in isolated Full", (exec, security, ask) => {
    const config = { tools: { exec } };
    expect(
      projectAgentToolsExecPolicy({
        execConfig: resolveExecToolConfig({ cfg: config }),
        model: { provider: "antigravity-native", id: "fixture-model" },
        options: {
          config,
          sessionPermissionPolicy: { mode: "full", root: process.cwd() },
          isolatedLocalRunner: { executable: "/fixture/full-tool-runner.py", profile: "full" },
        },
      }),
    ).toMatchObject({ security, ask, bypassHostApprovalFloors: false });
  });

  it.each(["deny", "allowlist"] as const)("preserves configured %s under Guarded", (mode) => {
    const config = { tools: { exec: { mode } } };
    expect(
      projectAgentToolsExecPolicy({
        execConfig: resolveExecToolConfig({ cfg: config }),
        model: { provider: "antigravity-native", id: "fixture-model" },
        options: {
          config,
          sessionPermissionPolicy: { mode: "guarded", root: process.cwd() },
          isolatedLocalRunner: { executable: "/fixture/tool-runner.py" },
        },
      }),
    ).toMatchObject({
      security: mode,
      ask: "always",
      participationDenyMisses: mode === "allowlist",
    });
  });
});
