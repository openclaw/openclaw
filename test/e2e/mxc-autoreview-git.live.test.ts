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
  "checks Git ownership for host and guest-created worktrees inside Windows MXC",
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
    const host = await promisify(execFile)(helper, ["--host-owner"], {
      cwd: sandbox.workspaceDir,
      maxBuffer: 1_024,
      timeout: 10_000,
    });
    const commands = preparePluginToolExecutionCapabilities({ sandbox })(() => {}).sandbox!;
    const result = await commands.run({
      argv: [helper, native],
      signal: AbortSignal.timeout(60_000),
      maxOutputBytes: 2_048,
    });
    const rows = [host.stdout, result.stdout].flatMap((output) =>
      output.trim().split(/\r?\n/u).filter(Boolean),
    );
    for (const row of rows) {
      expect(row).toMatch(/^[a-z-]+ (?:-?\d+ )?[a-z-]+$/u);
    }
    console.info(version, rows.join(", "));
    expect(result.code, "The contained ownership probe must complete").toBe(0);
    for (const tag of ["host-source", "host-gitdir", "guest-source", "guest-gitdir"]) {
      const matching = rows.filter((row) => row.startsWith(tag + " "));
      expect(matching).toHaveLength(1);
      expect(matching[0]?.split(" ")[1]).toMatch(
        /^(?:current-user|administrators-(?:member|nonmember|membership-unavailable)|system|other|descriptor-(?:denied|unavailable)|token-unavailable)$/u,
      );
    }
    if (rows.includes("original-head 0 expected")) {
      for (const tag of ["guest-source", "guest-gitdir"]) {
        const owner = rows.find((row) => row.startsWith(tag + " "))?.split(" ")[1];
        expect(["current-user", "administrators-member"]).toContain(owner);
      }
    } else {
      expect(rows).toContain("original-head 128 repository-ownership");
    }
    for (const expected of [
      "guest-private-source current-user",
      "guest-private-gitdir current-user",
      "private-init 0 expected",
      "private-head 0 expected",
      "private-add 0 expected",
      "private-index 0 expected",
      "private-working-copy 0 expected",
    ]) {
      expect(rows).toContain(expected);
    }
  },
  120_000,
);
