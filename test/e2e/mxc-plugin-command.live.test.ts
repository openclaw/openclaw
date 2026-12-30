import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { tempWorkspace } from "openclaw/plugin-sdk/temp-path";
import { createSandboxTestContext } from "openclaw/plugin-sdk/test-fixtures";
import { expect, it, onTestFinished } from "vitest";
import mxc from "../../extensions/mxc/index.js";
import { parsePermissiveBooleanToken } from "../../scripts/lib/arg-utils.mts";
import { preparePluginToolExecutionCapabilities } from "../../src/agents/plugin-tool-execution.js";
import { requireSandboxBackendFactory } from "../../src/agents/sandbox/backend.js";
import { resolveSandboxConfigForAgent } from "../../src/agents/sandbox/config.js";

it.runIf(parsePermissiveBooleanToken(process.env.OPENCLAW_E2E_MXC) === true)(
  "delivers literal arguments and stdin through the Windows MXC plugin command",
  async () => {
    expect(process.platform).toBe("win32");
    await using workspace = await tempWorkspace({
      rootDir: tmpdir(),
      prefix: "mxc-plugin-command-",
    });
    const helper = path.join(workspace.dir, "review helper.exe");
    const source = fileURLToPath(new URL("../fixtures/mxc-plugin-command.rs", import.meta.url));
    const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
    // Exercise a headless console program. Node failed DLL initialization under
    // the default MXC policy before it could receive the command or input.
    await promisify(execFile)("rustc", [
      source,
      "--target",
      `${arch}-pc-windows-msvc`,
      "-o",
      helper,
    ]);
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
    const result = await command.run({ argv: [helper, ...args], input });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.split("\n")).toEqual([
      ...args.map((arg) => Buffer.from(arg).toString("hex")),
      Buffer.from(input).toString("hex"),
      "",
    ]);
  },
  60_000,
);
