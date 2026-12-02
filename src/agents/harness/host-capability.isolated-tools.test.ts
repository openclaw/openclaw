import fs from "node:fs";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdmittedHostCapabilityTestFixture } from "./host-capability.test-support.js";

describe("Antigravity tool placement", () => {
  afterEach(() => vi.unstubAllEnvs());

  async function prepare(permissionMode: "guarded" | "full" = "guarded") {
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
        expectDefined(host.hostCapabilities.createToolSurfaceAsync)({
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

  it.skipIf(
    process.platform !== "linux" || process.getuid?.() === 0 || !fs.existsSync("/usr/bin/false"),
  )("exposes only isolated foreground exec even when Gateway tools are permitted", async () => {
    // Only inspect the actual host-built schema; never execute this placeholder.
    vi.stubEnv("OPENCLAW_ANTIGRAVITY_TOOL_RUNNER", fs.realpathSync("/usr/bin/false"));
    using host = await prepare();
    const tools = await host.getTools();
    expect(tools.map((tool) => tool.name)).toEqual(["exec"]);
    expect(tools[0]?.parameters).toMatchObject({ required: ["command"] });
    expect(Object.keys(tools[0]!.parameters.properties).toSorted()).toEqual([
      "command",
      "timeoutSeconds",
      "title",
    ]);
  });

  it("refuses an unavailable runner and rejects Full instead of substituting ordinary tools", async () => {
    vi.stubEnv("OPENCLAW_ANTIGRAVITY_TOOL_RUNNER", undefined);
    using guarded = await prepare();
    await expect(guarded.getTools()).rejects.toThrow("isolated local tool runner");
    using full = await prepare("full");
    await expect(full.getTools()).rejects.toThrow("require a local Gateway and a Guarded session");
  });
});
