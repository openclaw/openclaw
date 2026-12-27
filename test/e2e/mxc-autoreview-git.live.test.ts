import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { parsePermissiveBooleanToken } from "../../scripts/lib/arg-utils.mts";
import { preparePluginToolExecutionCapabilities } from "../../src/agents/plugin-tool-execution.js";
import { createConfig } from "../../src/agents/sandbox/context-custody.test-support.js";
import { resolveSandboxContext } from "../../src/agents/sandbox/context.js";
import { useSandboxRegistryState } from "../../src/agents/sandbox/registry.test-support.js";
import {
  sandboxConfig,
  seedGitWorkspace,
  setupMxcWorkspace,
} from "./mxc-autoreview.test-support.js";

const state = useSandboxRegistryState("mxc-autoreview-git-");

it.runIf(parsePermissiveBooleanToken(process.env.OPENCLAW_E2E_MXC_AUTOREVIEW_GIT) === true)(
  "qualifies the isolated Auto Review Git command inside Windows MXC",
  async () => {
    expect(process.platform).toBe("win32");
    await using resources = new AsyncDisposableStack();
    const workspace = await setupMxcWorkspace(resources, state.root);
    const config = createConfig(sandboxConfig(state.root), { skills: { load: { watch: false } } });
    const sandbox = await resolveSandboxContext({
      config,
      workspaceDir: workspace,
      sessionKey: "agent:main:mxc-autoreview",
    });
    if (!sandbox?.backend) {
      throw new Error("Expected the live MXC sandbox");
    }
    resources.defer(() => sandbox[Symbol.dispose]?.());
    const { git } = await seedGitWorkspace(sandbox.workspaceDir, state.root);
    const prefix = path.resolve((await git("--exec-path")).stdout.trim(), "..", "..");
    const native = path.join(prefix, "bin", "git.exe");
    const version = (await promisify(execFile)(native, ["--version"])).stdout.trim();
    expect(version).toMatch(/^git version [0-9][0-9a-z.-]*$/iu);
    const helper = path.join(sandbox.workspaceDir, "git-capture-probe.exe");
    const source = fileURLToPath(new URL("../fixtures/mxc-autoreview-git.rs", import.meta.url));
    const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
    await promisify(execFile)("rustc", [
      "--edition=2021",
      "--target",
      `${arch}-pc-windows-msvc`,
      source,
      "-o",
      helper,
    ]);
    const commands = preparePluginToolExecutionCapabilities({ sandbox })(() => {}).sandbox!;
    const result = await commands.run({
      argv: [helper, native],
      signal: AbortSignal.timeout(60_000),
      maxOutputBytes: 1_024,
    });
    expect(result.code, "The contained Git comparison must complete").toBe(0);
    const rows = result.stdout.trim().split(/\r?\n/u);
    for (const row of rows) {
      expect(row).toMatch(/^[a-z-]+ -?\d+ [a-z-]+$/u);
    }
    console.info(version, rows.join(", "));
    const cases = rows.map((row) => row.split(" ")[0]);
    expect(cases.filter((tag) => !tag?.endsWith("-plain-cwd"))).toEqual([
      "inherited",
      "nul-nul",
      "file-nul",
      "nul-file",
      "file-file",
    ]);
    expect(rows, rows.join(", ")).toContain("inherited 0 expected-head");
    expect(rows, rows.join(", ")).toContain("file-file 0 expected-head");
  },
  120_000,
);
