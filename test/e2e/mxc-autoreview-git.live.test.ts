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
  base,
  registerGitProbeBackend,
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
    registerGitProbeBackend(resources);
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
    const gitValue = async (...args: string[]) => (await git(...args)).stdout.trim();
    const [headRef, headCommit, staged, working] = await Promise.all([
      gitValue("symbolic-ref", "-q", "HEAD"),
      gitValue("rev-parse", "--verify", "HEAD"),
      git("cat-file", "blob", ":discount.js").then(({ stdout }) => stdout),
      gitValue("hash-object", "--no-filters", "--", "discount.js"),
    ]);
    expect(staged).toBe(base.replace(">= 100", "> 100"));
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
      argv: [helper, native, headRef, headCommit, staged, working],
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
    const originalOwned = ["guest-source", "guest-gitdir"].every((tag) =>
      ["current-user", "administrators-member"].some((owner) => rows.includes(`${tag} ${owner}`)),
    );
    if (originalOwned) {
      for (const tag of [
        "original-head",
        "original-commit",
        "original-index",
        "original-working",
      ]) {
        expect(rows).toContain(`${tag} 0 expected`);
      }
    } else {
      expect(rows).toContain("original-head 128 repository-ownership");
      expect(rows.some((row) => /^original-(commit|index|working) /u.test(row))).toBe(false);
    }
    if (!rows.includes("empty-init 0 expected")) {
      expect(rows).toContain("empty-init 1 other");
      expect(rows).toContain("empty-init-head-lock leading-directory");
      expect(rows).toContain("empty-init-reason not-reported");
    }
    for (const expected of [
      "guest-git-home current-user",
      "guest-private-bare-source current-user",
      "guest-private-bare-gitdir current-user",
      "private-bare-before 0 empty",
      "private-bare-init 0 expected",
      "private-bare-kind 0 expected",
      "private-bare-format 0 expected",
      "private-bare-head 0 expected",
      "private-bare-ref-write 0 expected",
      "private-bare-ref-read 0 expected",
      "guest-private-source current-user",
      "guest-private-gitdir current-user",
      "private-before 0 empty",
      "private-init 0 expected",
      "private-kind 0 expected",
      "private-format 0 expected",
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
