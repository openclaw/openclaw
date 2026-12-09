import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { describe, expect, it } from "vitest";
import { createAdmittedHostCapabilityTestFixture } from "./host-capability.test-support.js";

describe("Antigravity Gateway tools", () => {
  async function prepare(
    permissionMode: "guarded" | "read-only" | "full" = "guarded",
    deniedTools: string[] = [],
    workspaceDir = process.cwd(),
    antigravityFullAccess = false,
  ) {
    const config = { tools: { profile: "full" as const, deny: deniedTools } };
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
      { pluginId: "antigravity-native", gatewayContext: true, antigravityFullAccess },
    );
    return {
      getTools: (allowDelegation = false) =>
        expectDefined(
          host.hostCapabilities.createToolSurfaceAsync,
          "async tool surface",
        )({
          workspaceDir,
          config,
          forceMessageTool: !allowDelegation,
          ...(allowDelegation && {
            allowGatewaySubagentBinding: true,
            onYield: async () => {},
          }),
        }),
      [Symbol.dispose]() {
        host.closeHost();
        host.closeGateway();
        host.closeAdmission();
      },
    };
  }

  it("exposes the Gateway coding tools through the managed bridge", async () => {
    using host = await prepare();
    const tools = await host.getTools();
    expect(tools.map(({ name }) => name).toSorted()).toEqual([
      "apply_patch",
      "edit",
      "exec",
      "ls",
      "read",
      "write",
    ]);
  });

  it.each([{ deniedTools: [] }, { deniedTools: ["sessions_spawn"] }])(
    "filters the delegation surface through the Gateway tool policy $deniedTools",
    async ({ deniedTools }) => {
      using host = await prepare("guarded", deniedTools);
      const tools = await host.getTools(true);
      expect(tools.map(({ name }) => name).toSorted()).toEqual(
        [
          "agents_wait",
          "apply_patch",
          "edit",
          "exec",
          "ls",
          "read",
          "sessions_spawn",
          "sessions_yield",
          "subagents",
          "write",
        ].filter((name) => !deniedTools.includes(name)),
      );
    },
  );

  it("binds Read only to workspace reads without exposing shell or mutation tools", async () => {
    using host = await prepare("read-only");
    const tools = await host.getTools();
    expect(tools.map(({ name }) => name).toSorted()).toEqual(["ls", "read"]);
  });

  it("blocks Full without the new approval and grants host reads after approval", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openclaw-antigravity-tools-"));
    try {
      const workspace = join(directory, "workspace");
      await mkdir(workspace);
      const external = join(directory, "outside.txt");
      await writeFile(external, "host-read-canary");
      using unapproved = await prepare("full", [], workspace);
      await expect(unapproved.getTools()).rejects.toThrow("new administrator approval");

      using guarded = await prepare("guarded", [], workspace);
      const guardedRead = expectDefined(
        (await guarded.getTools()).find(({ name }) => name === "read"),
        "Guarded read",
      );
      await expect(guardedRead.execute("guarded", { path: external })).rejects.toThrow();

      using full = await prepare("full", [], workspace, true);
      const fullRead = expectDefined(
        (await full.getTools()).find(({ name }) => name === "read"),
        "Full read",
      );
      const output = await fullRead.execute("full", { path: external });
      expect(output.content).toContainEqual({ type: "text", text: "host-read-canary" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
