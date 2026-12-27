import { copyFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { tempWorkspace } from "openclaw/plugin-sdk/temp-path";
import { createSandboxTestContext } from "openclaw/plugin-sdk/test-fixtures";
import { expect, it, onTestFinished } from "vitest";
import mxc from "../../extensions/mxc/index.js";
import { preparePluginToolExecutionCapabilities } from "../../src/agents/plugin-tool-execution.js";
import { requireSandboxBackendFactory } from "../../src/agents/sandbox/backend.js";
import { resolveSandboxConfigForAgent } from "../../src/agents/sandbox/config.js";

it.runIf(process.env.OPENCLAW_E2E_MXC === "1")(
  "delivers literal arguments and stdin through the Windows MXC plugin command",
  async () => {
    expect(process.platform).toBe("win32");
    await using workspace = await tempWorkspace({
      rootDir: tmpdir(),
      prefix: "mxc-plugin-command-",
    });
    const helper = path.join(workspace.dir, "review helper.exe");
    const script = path.join(workspace.dir, "read input.cjs");
    await copyFile(process.execPath, helper);
    await writeFile(
      script,
      'const input = require("node:fs").readFileSync(0); process.stdout.write(JSON.stringify({ args: process.argv.slice(2), stdin: input.toString("base64") }));',
    );
    mxc.register(
      createTestPluginApi({
        id: "mxc",
        registerRuntimeLifecycle: (lifecycle) =>
          onTestFinished(() => lifecycle.cleanup?.({ reason: "disable" })),
      }),
    );
    const cfg = resolveSandboxConfigForAgent({
      agents: { defaults: { sandbox: { backend: "mxc", workspaceAccess: "none" } } },
    });
    const backend = await requireSandboxBackendFactory("mxc")({
      cfg,
      scopeKey: "mxc-plugin-command",
      sessionKey: "mxc-plugin-command",
      workspaceDir: workspace.dir,
      agentWorkspaceDir: workspace.dir,
    });
    const sandbox = createSandboxTestContext({
      overrides: {
        backend,
        backendId: "mxc",
        workspaceDir: workspace.dir,
        agentWorkspaceDir: workspace.dir,
        containerWorkdir: workspace.dir,
        workspaceAccess: "none",
      },
    });
    const command = preparePluginToolExecutionCapabilities({ sandbox })(() => {}).sandbox!;
    const args = ["two words", "冬", "", 'a"b', "c d\\"];
    const input = "first\r\nsecond λ\0final byte";
    const result = await command.run({ argv: [helper, script, ...args], input });
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      args,
      stdin: Buffer.from(input).toString("base64"),
    });
  },
  60_000,
);
