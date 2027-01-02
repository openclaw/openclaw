import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolvePreparedExecEnvironment } from "../agents/bash-tools.exec-request-preparation.js";
import { createExecTool } from "../agents/bash-tools.js";
import { resolveExecToolConfig } from "../agents/lazy-exec-tool.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import {
  drainGlobalSingletonLifecycleState,
  resetGlobalSingletonLifecycleState,
} from "../shared/global-singleton.js";
import { captureEnv, withEnvAsync } from "../test-utils/env.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { withMockedWindowsPlatform } from "../test-utils/vitest-spies.js";
import * as cliInvocation from "./openclaw-cli-invocation.js";
import {
  createSourceCliFixture,
  runSourceCliProbe,
  withSourceCliParent,
} from "./openclaw-cli-invocation.test-support.js";
import { clearGatewayAgentCliShim, prepareGatewayAgentCliShim } from "./openclaw-cli-shim.js";

const envSnapshot = captureEnv([
  "OPENCLAW_EXEC_SHELL_SNAPSHOT",
  "OPENCLAW_PROFILE",
  "PATH",
  "TSX_TSCONFIG_PATH",
  "TSX_DISABLE_CACHE",
]);

afterEach(() => {
  vi.restoreAllMocks();
  clearGatewayAgentCliShim();
  envSnapshot.restore();
});

function readExecText(result: Awaited<ReturnType<ReturnType<typeof createExecTool>["execute"]>>) {
  return result.content.find((entry) => entry.type === "text")?.text?.trim() ?? "";
}
function execConfig(pathPrepend?: string[]) {
  return resolveExecToolConfig({ cfg: { tools: { exec: { pathPrepend } } } });
}

async function preparedInstanceLauncher(stateDir: string, name: string) {
  const instancesDir = path.join(stateDir, "tmp", "agent-cli", "instances");
  const instances = await fs.readdir(instancesDir);
  expect(instances).toHaveLength(1);
  const instance = instances[0];
  if (!instance) {
    throw new Error("Gateway CLI instance directory is missing");
  }
  return path.join(instancesDir, instance, name);
}

describe("Gateway agent CLI launcher cleanup", () => {
  it.skipIf(process.platform === "win32")(
    "removes its own credential-bearing launcher on normal singleton shutdown",
    () =>
      withTempDir("openclaw-agent-cli-cleanup-", async (root) => {
        const stateDir = path.join(root, "state");
        vi.spyOn(cliInvocation, "resolveCurrentOpenClawCliInvocation").mockReturnValue({
          command: "/bin/sh",
          args: ["-c", "true", "openclaw"],
          cwd: root,
        });
        await withEnvAsync(
          { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_GATEWAY_TOKEN: "synthetic-cleanup-token" },
          prepareGatewayAgentCliShim,
        );
        const launcher = await preparedInstanceLauncher(stateDir, "openclaw");
        const wrapper = path.join(stateDir, "tmp", "agent-cli", "openclaw");
        expect(await fs.readFile(launcher, "utf8")).toContain("synthetic-cleanup-token");
        expect(await fs.readFile(wrapper, "utf8")).not.toContain("synthetic-cleanup-token");
        await resetGlobalSingletonLifecycleState(Symbol.for("openclaw.gatewayAgentCliShim"));
        await expect(fs.stat(launcher)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await fs.readFile(wrapper, "utf8")).not.toContain("synthetic-cleanup-token");
      }),
  );

  it.skipIf(process.platform === "win32")(
    "does not delete a successor wrapper when the old Gateway clears",
    () =>
      withTempDir("openclaw-agent-cli-successor-", async (root) => {
        const stateDir = path.join(root, "state");
        vi.spyOn(cliInvocation, "resolveCurrentOpenClawCliInvocation").mockReturnValue({
          command: "/bin/sh",
          args: ["-c", "true", "openclaw"],
          cwd: root,
        });
        await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, prepareGatewayAgentCliShim);
        const launcher = await preparedInstanceLauncher(stateDir, "openclaw");
        const wrapper = path.join(stateDir, "tmp", "agent-cli", "openclaw");
        await fs.writeFile(wrapper, "#!/bin/sh\n# successor wrapper\n");
        clearGatewayAgentCliShim();
        await expect(fs.stat(launcher)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await fs.readFile(wrapper, "utf8")).toContain("successor wrapper");
      }),
  );

  it.skipIf(process.platform === "win32")(
    "removes the previous instance when preparation repeats",
    () =>
      withTempDir("openclaw-agent-cli-repeat-", async (root) => {
        const stateDir = path.join(root, "state");
        vi.spyOn(cliInvocation, "resolveCurrentOpenClawCliInvocation").mockReturnValue({
          command: "/bin/sh",
          args: ["-c", "true", "openclaw"],
          cwd: root,
        });
        await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, prepareGatewayAgentCliShim);
        const first = await preparedInstanceLauncher(stateDir, "openclaw");
        await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, prepareGatewayAgentCliShim);
        const second = await preparedInstanceLauncher(stateDir, "openclaw");
        expect(second).not.toBe(first);
        await expect(fs.stat(first)).rejects.toMatchObject({ code: "ENOENT" });
      }),
  );

  it.skipIf(process.platform === "win32")(
    "keeps restart available after an unlink failure and retires the old instance on next start",
    () =>
      withTempDir("openclaw-agent-cli-retry-", async (root) => {
        const stateDir = path.join(root, "state");
        vi.spyOn(cliInvocation, "resolveCurrentOpenClawCliInvocation").mockReturnValue({
          command: "/bin/sh",
          args: ["-c", "true", "openclaw"],
          cwd: root,
        });
        await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, prepareGatewayAgentCliShim);
        const launcher = await preparedInstanceLauncher(stateDir, "openclaw");
        const unlink = vi.spyOn(fsSync, "unlinkSync").mockImplementationOnce(() => {
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        });
        const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
        await expect(drainGlobalSingletonLifecycleState("close")).resolves.toBeUndefined();
        expect(warning).toHaveBeenCalledWith(expect.stringContaining("busy"));
        expect(await fs.stat(launcher)).toBeDefined();
        unlink.mockRestore();
        await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, prepareGatewayAgentCliShim);
        await expect(fs.stat(launcher)).rejects.toMatchObject({ code: "ENOENT" });
      }),
  );

  it.skipIf(process.platform === "win32")(
    "keeps the pinned CLI callable without Gateway identity after cleanup",
    () =>
      withTempDir("openclaw-agent-cli-offline-", async (root) => {
        const stateDir = path.join(root, "state");
        vi.spyOn(cliInvocation, "resolveCurrentOpenClawCliInvocation").mockReturnValue({
          command: "/bin/sh",
          args: ["-c", "printf pinned-cli", "openclaw"],
          cwd: root,
        });
        await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, prepareGatewayAgentCliShim);
        const wrapper = path.join(stateDir, "tmp", "agent-cli", "openclaw");
        clearGatewayAgentCliShim();
        const result = spawnSync(wrapper, [], { encoding: "utf8" });
        expect(result.status).toBe(0);
        expect(result.stdout).toBe("pinned-cli");
      }),
  );

  it.skipIf(process.platform === "win32")(
    "replaces a legacy stable launcher and retires a crashed instance on the next start",
    () =>
      withTempDir("openclaw-agent-cli-upgrade-", async (root) => {
        const stateDir = path.join(root, "state");
        const binDir = path.join(stateDir, "tmp", "agent-cli");
        const staleDir = path.join(binDir, "instances", randomUUID());
        await fs.mkdir(staleDir, { recursive: true });
        const stale = path.join(staleDir, "openclaw");
        await fs.writeFile(stale, "synthetic-old-token");
        await fs.writeFile(path.join(binDir, "openclaw"), "synthetic-legacy-token");
        vi.spyOn(cliInvocation, "resolveCurrentOpenClawCliInvocation").mockReturnValue({
          command: "/bin/sh",
          args: ["-c", "printf pinned-cli", "openclaw"],
          cwd: root,
        });
        await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, prepareGatewayAgentCliShim);
        await expect(fs.stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
        const wrapper = path.join(binDir, "openclaw");
        expect(await fs.readFile(wrapper, "utf8")).not.toContain("synthetic-legacy-token");
        clearGatewayAgentCliShim();
        expect(spawnSync(wrapper, [], { encoding: "utf8" }).stdout).toBe("pinned-cli");
      }),
  );

  it.skipIf(process.platform === "win32")(
    "does not follow a symlink in a stale instance directory",
    () =>
      withTempDir("openclaw-agent-cli-symlink-", async (root) => {
        const stateDir = path.join(root, "state");
        const staleDir = path.join(stateDir, "tmp", "agent-cli", "instances", randomUUID());
        await fs.mkdir(staleDir, { recursive: true });
        const target = path.join(root, "outside-launcher");
        await fs.writeFile(target, "untouched");
        await fs.symlink(target, path.join(staleDir, "openclaw"));
        vi.spyOn(cliInvocation, "resolveCurrentOpenClawCliInvocation").mockReturnValue({
          command: "/bin/sh",
          args: ["-c", "true", "openclaw"],
          cwd: root,
        });
        await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, prepareGatewayAgentCliShim);
        expect(await fs.readFile(target, "utf8")).toBe("untouched");
        expect((await fs.lstat(path.join(staleDir, "openclaw"))).isSymbolicLink()).toBe(true);
      }),
  );

  it.skipIf(process.platform === "win32")(
    "retires a credential-bearing atomic staging file after a crash",
    () =>
      withTempDir("openclaw-agent-cli-stage-", async (root) => {
        const stateDir = path.join(root, "state");
        const staleDir = path.join(stateDir, "tmp", "agent-cli", "instances", randomUUID());
        await fs.mkdir(staleDir, { recursive: true });
        const staged = path.join(staleDir, `openclaw-agent-cli.1234.${randomUUID()}.tmp`);
        await fs.writeFile(staged, "synthetic-stage-token");
        vi.spyOn(cliInvocation, "resolveCurrentOpenClawCliInvocation").mockReturnValue({
          command: "/bin/sh",
          args: ["-c", "true", "openclaw"],
          cwd: root,
        });
        await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, prepareGatewayAgentCliShim);
        await expect(fs.stat(staged)).rejects.toMatchObject({ code: "ENOENT" });
      }),
  );

  it.skipIf(process.platform === "win32")(
    "refuses a symlinked instance parent before writing a new credential launcher",
    () =>
      withTempDir("openclaw-agent-cli-parent-", async (root) => {
        const stateDir = path.join(root, "state");
        const binDir = path.join(stateDir, "tmp", "agent-cli");
        const outside = path.join(root, "outside");
        await fs.mkdir(binDir, { recursive: true });
        await fs.mkdir(outside);
        await fs.symlink(outside, path.join(binDir, "instances"));
        vi.spyOn(cliInvocation, "resolveCurrentOpenClawCliInvocation").mockReturnValue({
          command: "/bin/sh",
          args: ["-c", "true", "openclaw"],
          cwd: root,
        });
        await expect(
          withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, prepareGatewayAgentCliShim),
        ).rejects.toThrow("instance parent is not a directory");
        expect(await fs.readdir(outside)).toEqual([]);
      }),
  );

  it("removes the generated Windows instance without requiring POSIX permissions", () =>
    withTempDir("openclaw-agent-cli-cleanup-win-", async (root) => {
      vi.spyOn(cliInvocation, "resolveCurrentOpenClawCliInvocation").mockReturnValue({
        command: "C:\\Program Files\\nodejs\\node.exe",
        args: ["C:\\OpenClaw\\dist\\index.js"],
        cwd: "C:\\OpenClaw",
      });
      await withMockedWindowsPlatform(() =>
        withEnvAsync({ OPENCLAW_STATE_DIR: root }, prepareGatewayAgentCliShim),
      );
      const launcher = await preparedInstanceLauncher(root, "openclaw.cmd");
      clearGatewayAgentCliShim();
      await expect(fs.stat(launcher)).rejects.toMatchObject({ code: "ENOENT" });
      expect(
        await fs.readFile(path.join(root, "tmp", "agent-cli", "openclaw.cmd"), "utf8"),
      ).toContain("@echo off");
    }));
});

describe.skipIf(process.platform === "win32")("Gateway agent CLI shim", () => {
  it("runs the source CLI version command outside the checkout", () =>
    withTempDir("openclaw-agent-cli-version-", async (root) => {
      const checkout = fileURLToPath(new URL("../../", import.meta.url));
      const entryPath = path.join(checkout, "src", "entry.ts");
      const callerCwd = path.join(root, "workspace");
      const stateDir = path.join(root, "state");
      await fs.mkdir(callerCwd);
      const env = {
        HOME: root,
        USERPROFILE: root,
        OPENCLAW_PROFILE: "",
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
      };
      const parent = { entryPath, execArgv: ["--import", "tsx"] };
      await withEnvAsync(env, () => withSourceCliParent(parent, prepareGatewayAgentCliShim));
      const bin = path.join(stateDir, "tmp", "agent-cli");
      const result = runSourceCliProbe(path.join(bin, "openclaw"), ["--version"], callerCwd, {
        env,
      });
      expect(result).toMatchObject({ status: 0, stdout: expect.stringMatching(/^OpenClaw \d+\./) });
    }));

  it.each([
    { profile: "work", expectedArgs: ["--profile", "work", "probe"] },
    { profile: undefined, expectedArgs: ["probe"] },
  ])("pins the running CLI before configured PATH entries (profile=$profile)", (testCase) =>
    withTempDir("openclaw-agent-cli-shim-", async (root) => {
      const fixture = await createSourceCliFixture(root);
      const staleBinDir = path.join(root, "stale-bin");
      const staleCliPath = path.join(staleBinDir, "openclaw");
      const stateDir = path.join(root, "state");
      await fs.mkdir(staleBinDir, { recursive: true });
      await fs.writeFile(staleCliPath, "#!/bin/sh\nprintf '%s\\n' '{\"source\":\"stale\"}'\n", {
        mode: 0o700,
      });

      await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir, OPENCLAW_PROFILE: testCase.profile }, () =>
        withSourceCliParent(fixture, prepareGatewayAgentCliShim),
      );
      const shimBinDir = path.join(stateDir, "tmp", "agent-cli");
      const config = execConfig([staleBinDir]);

      process.env.OPENCLAW_EXEC_SHELL_SNAPSHOT = "0";
      process.env.PATH = `${staleBinDir}${path.delimiter}${process.env.PATH ?? ""}`;
      delete process.env.OPENCLAW_PROFILE;
      delete process.env.TSX_TSCONFIG_PATH;
      process.env.TSX_DISABLE_CACHE = "1";
      const tool = createExecTool({
        ...config,
        host: "gateway",
        security: "full",
        ask: "off",
        cwd: fixture.callerCwd,
        notifyOnExit: false,
      });
      const result = await tool.execute("gateway-cli-version-probe", {
        command: "openclaw probe",
        yieldMs: 120_000,
      });
      expect(JSON.parse(readExecText(result))).toMatchObject({
        source: "gateway",
        args: testCase.expectedArgs,
        cwd: fixture.callerCwd,
        pathHead: shimBinDir,
      });
    }),
  );

  it("grants Gateway identity only to its own CLI on its own state", () =>
    withTempDir("openclaw-agent-cli-identity-", async (root) => {
      const stateDir = path.join(root, "state");
      const gatewayEnv = {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: undefined,
        OPENCLAW_PROFILE: undefined,
        OPENCLAW_GATEWAY_TOKEN: "synthetic-gateway-token",
        OPENCLAW_GATEWAY_PORT: "18809",
        OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.custom",
        OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
      };
      const probe =
        'printf "%s,%s,%s;" "${OPENCLAW_GATEWAY_TOKEN-}" "${OPENCLAW_GATEWAY_PORT-}" "${OPENCLAW_LAUNCHD_LABEL-}"';
      vi.spyOn(cliInvocation, "resolveCurrentOpenClawCliInvocation").mockReturnValue({
        command: "/bin/sh",
        args: ["-c", probe, "openclaw"],
        cwd: root,
      });
      const output = await withEnvAsync(gatewayEnv, async () => {
        await prepareGatewayAgentCliShim();
        const tool = createExecTool({
          ...execConfig(),
          host: "gateway",
          security: "full",
          ask: "off",
          cwd: root,
          notifyOnExit: false,
        });
        const result = await tool.execute("gateway-identity-probe", {
          command: `${probe}; openclaw; OPENCLAW_STATE_DIR=${quoteCliArg(path.join(root, "scratch"))} openclaw; OPENCLAW_GATEWAY_PORT=18810 openclaw`,
          yieldMs: 120_000,
        });
        clearGatewayAgentCliShim();
        const local = resolvePreparedExecEnvironment({
          execParams: { command: "openclaw status" },
          host: "gateway",
          defaultPathPrepend: [],
          warnings: [],
        });
        return `${readExecText(result)}${local.env.OPENCLAW_GATEWAY_PORT}`;
      });
      expect(output).toBe(
        ",,;synthetic-gateway-token,18809,ai.openclaw.custom;,,;synthetic-gateway-token,18810,ai.openclaw.custom;18809",
      );
    }));

  it("renders an upgrade-stable Homebrew interpreter into the launcher", () =>
    withTempDir("openclaw-agent-cli-shim-brew-", async (root) => {
      const cellarNode = path.join(root, "Cellar", "node", "26.8.2", "bin", "node");
      const stableNode = path.join(root, "opt", "node", "bin", "node");
      for (const interpreter of [cellarNode, stableNode]) {
        await fs.mkdir(path.dirname(interpreter), { recursive: true });
        await fs.writeFile(interpreter, "", "utf8");
      }
      vi.spyOn(cliInvocation, "resolveCurrentOpenClawCliInvocation").mockReturnValue({
        command: cellarNode,
        args: [path.join(root, "dist", "index.js")],
        cwd: root,
      });

      const stateDir = path.join(root, "state");
      await withEnvAsync(
        { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_PROFILE: "" },
        prepareGatewayAgentCliShim,
      );

      const shim = await fs.readFile(await preparedInstanceLauncher(stateDir, "openclaw"), "utf8");
      expect(shim).toContain(`exec ${quoteCliArg(stableNode)} `);
      expect(shim).not.toContain("Cellar");
    }));

  it("keeps the resolved interpreter when no stable Homebrew path exists", () =>
    withTempDir("openclaw-agent-cli-shim-brew-keg-", async (root) => {
      const cellarNode = path.join(root, "Cellar", "node", "26.8.2", "bin", "node");
      await fs.mkdir(path.dirname(cellarNode), { recursive: true });
      await fs.writeFile(cellarNode, "", "utf8");
      vi.spyOn(cliInvocation, "resolveCurrentOpenClawCliInvocation").mockReturnValue({
        command: cellarNode,
        args: [path.join(root, "dist", "index.js")],
        cwd: root,
      });

      const stateDir = path.join(root, "state");
      await withEnvAsync(
        { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_PROFILE: "" },
        prepareGatewayAgentCliShim,
      );

      const shim = await fs.readFile(await preparedInstanceLauncher(stateDir, "openclaw"), "utf8");
      expect(shim).toContain(`exec ${quoteCliArg(cellarNode)} `);
    }));
});

it.each([
  { configured: undefined, expectedWarnings: [] },
  {
    configured: ["/opt/operator/bin"],
    expectedWarnings: [
      "Warning: tools.exec.pathPrepend is ignored for host=node. Configure PATH on the node host/service instead.",
    ],
  },
])(
  "warns about node-host pathPrepend only for operator entries (configured=$configured)",
  ({ configured, expectedWarnings }) =>
    withTempDir("openclaw-agent-cli-shim-node-", async (stateDir) => {
      await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, prepareGatewayAgentCliShim);
      const config = execConfig(configured);
      expect(config.pathPrepend?.[0]).toBe(path.join(stateDir, "tmp", "agent-cli"));

      const warnings: string[] = [];
      resolvePreparedExecEnvironment({
        execParams: { command: "openclaw --version" },
        host: "node",
        defaultPathPrepend: config.pathPrepend ?? [],
        warnings,
      });
      expect(warnings).toEqual(expectedWarnings);
    }),
);

it("renders a Windows PATH launcher for the running CLI", () =>
  withTempDir("openclaw-agent-cli-shim-win-", async (root) => {
    vi.spyOn(cliInvocation, "resolveCurrentOpenClawCliInvocation").mockReturnValue({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\OpenClaw\\dist\\index.js"],
      cwd: "C:\\OpenClaw %USERPROFILE%!",
    });
    await withMockedWindowsPlatform(() =>
      withEnvAsync(
        { OPENCLAW_STATE_DIR: root, OPENCLAW_PROFILE: "work" },
        prepareGatewayAgentCliShim,
      ),
    );
    expect(await fs.readFile(await preparedInstanceLauncher(root, "openclaw.cmd"), "utf8")).toBe(
      '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"C:\\Program Files\\nodejs\\node.exe" C:\\OpenClaw\\dist\\index.js --profile work %*\r\n',
    );
    const wrapper = await fs.readFile(path.join(root, "tmp", "agent-cli", "openclaw.cmd"), "utf8");
    expect(wrapper).toContain(":launch\r\n");
    expect(wrapper).toContain("--profile work %*");
    expect(wrapper.toLowerCase()).not.toContain("call ");
  }));

it.skipIf(process.platform === "win32")(
  "binds native Git past forwarding shims without rediscovering them",
  () =>
    withTempDir("agent-git-recursion-", async (root) => {
      const fixture = await createSourceCliFixture(root);
      const stateDir = path.join(root, "state");
      const userBin = path.join(root, "user-bin");
      const aliasBin = path.join(root, "alias-bin");
      const trace = path.join(root, "shim-trace");
      await fs.mkdir(userBin);
      await fs.mkdir(aliasBin);
      await fs.writeFile(
        path.join(userBin, "git"),
        `#!/bin/sh
printf x >> ${quoteCliArg(trace)}
if [ -n "$FIXTURE_GIT_ACTIVE" ]; then exec /usr/bin/git "$@"; fi
export FIXTURE_GIT_ACTIVE=1
git "$@"
`,
        { mode: 0o755 },
      );
      await fs.symlink(path.join(userBin, "git"), path.join(aliasBin, "git"));
      await withEnvAsync(
        { OPENCLAW_STATE_DIR: stateDir, PATH: `${aliasBin}:${userBin}:/usr/bin:/bin` },
        () => withSourceCliParent(fixture, prepareGatewayAgentCliShim),
      );
      const shim = path.join(stateDir, "tmp", "agent-git", "git");
      const env = { ...process.env, PATH: `${path.dirname(shim)}:${userBin}:/usr/bin:/bin` };
      const version = spawnSync(shim, ["--version"], { env, encoding: "utf8" });
      expect(version.status, version.stderr).toBe(0);
      expect(version.stdout).toMatch(/^git version /);
      await expect(fs.stat(trace)).rejects.toMatchObject({ code: "ENOENT" });
      const nested = spawnSync(
        shim,
        ["-c", `alias.reenter=!${quoteCliArg(shim)} --version`, "reenter"],
        { env, encoding: "utf8" },
      );
      expect(nested.status, nested.stderr).toBe(0);
      expect(nested.stdout).toMatch(/^git version /);
      const forwarded = spawnSync(path.join(userBin, "git"), ["--version"], {
        env,
        encoding: "utf8",
      });
      expect(forwarded.status, forwarded.stderr).toBe(0);
      expect(forwarded.stdout).toMatch(/^git version /);
      expect(await fs.readFile(trace, "utf8")).toBe("x");
    }),
);

it.skipIf(process.platform === "win32")(
  "survives native Git replacement and recovers a missing prepared path without re-preparation",
  () =>
    withTempDir("agent-git-upgrade-", async (root) => {
      const fixture = await createSourceCliFixture(root);
      const stateDir = path.join(root, "state");
      const stableBin = path.join(root, "stable '$` bin");
      const replacementBin = path.join(root, "replacement");
      const versions = [path.join(root, "git-v1"), path.join(root, "git-v2")];
      await fs.mkdir(stableBin);
      await fs.mkdir(replacementBin);
      const nativeGit = path.join(
        spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim(),
        "git",
      );
      for (const version of versions) {
        await fs.copyFile(nativeGit, version);
        await fs.chmod(version, 0o755);
      }
      const target = path.join(stableBin, "git");
      await fs.symlink(versions[0]!, target);
      await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir, PATH: `${stableBin}:/usr/bin:/bin` }, () =>
        withSourceCliParent(fixture, prepareGatewayAgentCliShim),
      );
      const shim = path.join(stateDir, "tmp", "agent-git", "git");
      const env = { ...process.env, PATH: `${path.dirname(shim)}:${stableBin}:${replacementBin}` };
      const version = () => {
        const result = spawnSync(shim, ["--version"], { env, encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toMatch(/^git version /);
      };
      version();
      await fs.unlink(target);
      await fs.symlink(versions[1]!, target);
      await fs.unlink(versions[0]!);
      version();
      await fs.unlink(target);
      await fs.writeFile(target, "#!/bin/sh\nexit 87\n", { mode: 0o755 });
      await fs.symlink(versions[1]!, path.join(replacementBin, "git"));
      await fs.rename(stableBin, `${stableBin}-retired`);
      env.PATH = `${path.dirname(shim)}:${stableBin}-retired:${replacementBin}`;
      version();
    }),
);
