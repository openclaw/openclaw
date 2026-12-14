import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resolveGatewayProgramArguments,
  resolveNodeProgramArguments,
} from "../daemon/program-args.js";
import { createMacosAppCliFixture } from "../daemon/test-helpers/macos-app-cli.js";
import { ensureOpenClawCliOnPath } from "../infra/path-env.js";
import { resolveNpmGlobalPrefixLayoutFromPrefix } from "../infra/update-npm-prefix.js";
import { withEnv } from "../test-utils/env.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { writeLauncher } from "../update/launcher.js";
import { buildGatewayInstallPlan } from "./daemon-install-helpers.js";
import {
  resolveDaemonInstallPlanInputs,
  resolveDaemonInstallRuntimeInputs,
  resolveDaemonServicePathDirs,
} from "./daemon-install-plan.shared.js";
import { buildExpectedGatewayServicePlan } from "./doctor-gateway-runtime-plan.js";

let root: string;
let originalArgv: string[];
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "daemon-plan-")));
  originalArgv = process.argv;
});
afterEach(() => {
  process.argv = originalArgv;
  fs.rmSync(root, { recursive: true, force: true });
});

function entrypoint(folder: string, packaged = false) {
  const dir = path.join(root, folder);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "openclaw.mjs");
  fs.writeFileSync(file, "");
  if (packaged) {
    fs.writeFileSync(path.join(dir, "package.json"), '{"name":"openclaw"}');
  }
  return file;
}

describe("resolveDaemonInstallRuntimeInputs", () => {
  it.skipIf(process.platform === "win32")("keeps a persisted runtime pin", async () => {
    const pinned = path.join(root, "node");
    fs.symlinkSync(resolveTestNodeExecPath(), pinned);
    await expect(
      resolveDaemonInstallRuntimeInputs({
        env: {},
        pinnedRuntimePath: pinned,
        runtime: "node",
        devMode: false,
      }),
    ).resolves.toMatchObject({ devMode: false, runtime: "node", runtimePath: pinned });
  });

  it.each([
    ["/Users/me/openclaw/src/cli/index.ts", true],
    ["C:\\Users\\me\\openclaw\\src\\cli\\index.ts", true],
    ["/Users/me/openclaw/dist/cli/index.js", false],
  ] as const)("detects devMode from %s", async (entry, devMode) => {
    process.argv = ["node", entry];
    await expect(
      resolveDaemonInstallRuntimeInputs({
        env: {},
        runtime: "node",
        runtimePath: "/custom/node",
      }),
    ).resolves.toMatchObject({ devMode });
  });
});

describe("durable CLI for an npx copy", () => {
  const plan = () =>
    resolveDaemonInstallPlanInputs({
      service: "gateway",
      env: { OPENCLAW_STATE_DIR: path.join(root, "state") },
      runtime: "node",
      runtimePath: "/custom/node",
      devMode: false,
    });
  beforeEach(() => {
    const npx = entrypoint(path.join(".npm", "_npx", "abc", "node_modules", "openclaw"));
    fs.writeFileSync(path.join(npx, "..", "package.json"), '{"name":"openclaw","version":"1.2.3"}');
    fs.mkdirSync(path.join(npx, "..", "dist"));
    fs.writeFileSync(path.join(npx, "..", "dist", "index.js"), "");
    process.argv = ["node", npx];
  });

  it("names the explicit install instead of planning a missing durable copy", async () => {
    const retained = path.join(root, "global", "dist", "index.js");
    fs.mkdirSync(path.dirname(retained), { recursive: true });
    fs.writeFileSync(retained, "");
    const doctorPlan = await buildExpectedGatewayServicePlan({
      cfg: {},
      command: { programArguments: [process.execPath, retained, "gateway"] },
      serviceInstallEnv: { OPENCLAW_STATE_DIR: path.join(root, "state") },
      port: 18789,
      runtime: "node",
      runtimePath: process.execPath,
    });
    expect(doctorPlan.programArguments).toContain(retained);
    await expect(plan()).rejects.toThrow(/missing.*npx openclaw@1\.2\.3 gateway install --force/u);
    expect(fs.existsSync(path.join(root, "state", "npm"))).toBe(false);
  });

  it.each([
    ["gateway", ["dist", "index.js"]],
    ["node", ["openclaw.mjs"]],
  ] as const)(
    "plans a first %s install with the real argument builder before the copy exists",
    async (service, entry) => {
      const inputs = await resolveDaemonInstallPlanInputs({
        service,
        env: { OPENCLAW_STATE_DIR: path.join(root, "state") },
        runtime: "node",
        runtimePath: "/custom/node",
        devMode: false,
        installDurableCli: true,
      });
      const { programArguments } =
        service === "gateway"
          ? await resolveGatewayProgramArguments({ ...inputs, port: 18789 })
          : await resolveNodeProgramArguments({ ...inputs, host: "127.0.0.1", port: 18789 });

      const durableRoot = path.join(
        resolveNpmGlobalPrefixLayoutFromPrefix(path.join(root, "state", "npm")).globalRoot,
        "openclaw",
      );
      expect(programArguments).toContain(path.join(durableRoot, ...entry));
      expect(inputs.durableCliReplacement?.entrypoint).toBe(path.join(durableRoot, ...entry));
      expect(fs.existsSync(durableRoot)).toBe(false);
    },
  );
});

describe("resolveDaemonServicePathDirs", () => {
  it.each([
    ["npx", [".npm", "_npx", "abc", "node_modules", ".bin"]],
    ["pnpm dlx", [".cache", "pnpm", "dlx", "abc", "node_modules", ".bin"]],
    ["yarn dlx", ["tmp", "xfs-1a2b3c4d", "dlx-4242", "node_modules", ".bin"]],
    ["bunx", ["tmp", ".bunx-501", "openclaw@latest", "node_modules", ".bin"]],
    ["bunx on Windows", ["tmp", "bunx-501-openclaw", "bin"]],
  ])("leaves %s off the service PATH", (_name, segments) => {
    const shim = entrypoint(path.join(...segments));
    const binDir = path.dirname(shim);
    fs.renameSync(shim, path.join(binDir, "openclaw"));
    expect(
      resolveDaemonServicePathDirs({
        runtimePath: path.resolve("/opt/node/bin/node"),
        argv: ["node", path.join(binDir, "openclaw"), "gateway", "install"],
        env: { PATH: binDir },
        platform: "linux",
      }),
    ).toEqual([path.resolve("/opt/node/bin")]);
  });

  it.skipIf(process.platform === "win32").each([true, false])(
    "accepts only the active installation's PATH shim (same=%s)",
    (same) => {
      const active = entrypoint(same ? "lib/node_modules/openclaw" : "active", !same);
      const target = same ? active : entrypoint("other", true);
      const binDir = path.join(root, "bin");
      fs.mkdirSync(binDir);
      fs.symlinkSync(target, path.join(binDir, "openclaw"));
      expect(
        resolveDaemonServicePathDirs({
          argv: ["node", active, "gateway", "install"],
          env: { PATH: binDir },
          platform: "darwin",
        }),
      ).toEqual(same ? [binDir] : undefined);
    },
  );

  it.skipIf(process.platform === "win32")(
    "puts the durable copy's launcher folder on the PATH of a service planned from npx",
    () => {
      const npxCli = entrypoint(path.join(".npm", "_npx", "abc", "node_modules", "openclaw"));
      const { binDir } = resolveNpmGlobalPrefixLayoutFromPrefix(path.join(root, "state", "npm"));
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, "openclaw"), "");
      expect(
        resolveDaemonServicePathDirs({
          runtimePath: path.resolve("/opt/node/bin/node"),
          argv: ["node", npxCli, "gateway", "install"],
          env: { OPENCLAW_STATE_DIR: path.join(root, "state"), PATH: "" },
          platform: "linux",
        }),
      ).toEqual([path.resolve("/opt/node/bin"), binDir]);
    },
  );

  it("combines runtime and active openclaw command directories", () => {
    expect(
      resolveDaemonServicePathDirs({
        runtimePath: "/opt/homebrew/opt/node/bin/node",
        argv: ["node", "/Users/testuser/.npm-global/bin/openclaw", "gateway", "install"],
        env: { PATH: "" },
        platform: "darwin",
      }),
    ).toEqual(["/opt/homebrew/opt/node/bin", "/Users/testuser/.npm-global/bin"]);
  });

  it.skipIf(process.platform === "win32").each(["default", "work"])(
    "lets an app-managed %s Gateway child run its own CLI",
    async (profile) => {
      const state = path.join(root, `.openclaw${profile === "default" ? "" : `-${profile}`}`);
      const { packageRoot, active, bin, launcher, shim } = createMacosAppCliFixture(state, profile);
      const runtimeBin = path.join(root, profile === "work" ? "global-bin " : "global-bin");
      fs.mkdirSync(runtimeBin);
      const pinned = path.join(runtimeBin, "node");
      fs.symlinkSync(resolveTestNodeExecPath(), pinned);
      const plan = (selectedProfile = profile, selectedEntry = active, wrapperPath?: string) =>
        buildGatewayInstallPlan({
          env: { HOME: root, PATH: "/usr/bin:/bin", OPENCLAW_PROFILE: selectedProfile },
          port: 18789,
          runtime: "node",
          runtimePath: pinned,
          wrapperPath,
          devMode: false,
          platform: "darwin",
          serviceCli: { executable: pinned, entrypoint: selectedEntry },
        });
      const { environment } = await plan();
      expect(environment.PATH?.split(":").slice(0, 2)).toEqual([bin, runtimeBin]);
      fs.writeFileSync(path.join(runtimeBin, "openclaw"), "#!/bin/sh\necho runtime-sibling\n", {
        mode: 0o755,
      });
      const saved = (await plan()).environment;
      fs.symlinkSync(pinned, path.join(bin, "node"));
      withEnv(
        {
          ...saved,
          OPENCLAW_PATH_BOOTSTRAPPED: undefined,
          OPENCLAW_STATE_DIR: state,
          TMPDIR: os.tmpdir(),
        },
        () => {
          using platform = vi.spyOn(process, "platform", "get");
          using execPath = vi.spyOn(process, "execPath", "get");
          platform.mockReturnValue("darwin");
          execPath.mockReturnValue(pinned);
          if (profile === "default") {
            process.argv = [pinned, entrypoint("independent", true), "gateway"];
            withEnv({ PATH: saved.PATH, OPENCLAW_PATH_BOOTSTRAPPED: undefined }, () => {
              ensureOpenClawCliOnPath();
              const child = spawnSync("openclaw", [], { encoding: "utf8" });
              expect(child.stdout).toBe("runtime-sibling\n");
            });
          }
          process.argv = [pinned, active, "gateway"];
          ensureOpenClawCliOnPath();
          expect(spawnSync("openclaw", [], { encoding: "utf8" }).stdout).toBe(profile);
          expect(spawnSync("which", ["node"], { encoding: "utf8" }).stdout.trim()).toBe(pinned);
          const script = '#!/bin/sh\ncat "$(dirname "$0")/$1"\n';
          const dir = path.join(root, "operator ");
          fs.mkdirSync(dir);
          const preferred = path.join(dir, "openclaw");
          fs.writeFileSync(preferred, script, { mode: 0o755 });
          fs.writeFileSync(path.join(dir, "cli label"), "custom");
          const PATH = `${dir}:${runtimeBin}:${bin}:/usr/bin:/bin`;
          withEnv({ PATH, OPENCLAW_PATH_BOOTSTRAPPED: undefined }, () => {
            ensureOpenClawCliOnPath();
            const run = () => spawnSync("openclaw", ["cli label"], { encoding: "utf8" }).stdout;
            expect(run()).toBe("custom");
            fs.unlinkSync(preferred);
            expect(run()).toBe("runtime-sibling\n");
            fs.unlinkSync(path.join(runtimeBin, "openclaw"));
            expect(run()).toBe(profile);
          });
        },
      );
      const wrapper = path.join(runtimeBin, "wrapper");
      fs.writeFileSync(wrapper, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      expect((await plan(profile, active, wrapper)).environment.PATH?.split(":")).not.toContain(
        bin,
      );
      const release = path.join(state, "git-install/releases/build/openclaw");
      fs.cpSync(packageRoot, release, { recursive: true });
      fs.symlinkSync("releases/build/openclaw", path.join(state, "git-install/openclaw"));
      await writeLauncher(path.join(state, "git-install"));
      expect(
        (await plan(profile, path.join(release, "openclaw.mjs"))).environment.PATH?.split(":"),
      ).toContain(bin);
      process.argv = [pinned, entrypoint("global/lib/node_modules/openclaw", true)];
      const reinstalled = await buildGatewayInstallPlan({
        env: { HOME: root, PATH: runtimeBin, OPENCLAW_PROFILE: profile },
        existingEnvironment: { PATH: `${bin}:${runtimeBin}:/usr/bin:/bin` },
        port: 18789,
        runtime: "node",
        runtimePath: pinned,
        devMode: false,
        platform: "darwin",
      });
      expect(reinstalled.programArguments).toContain(
        path.join(state, "git-install/openclaw-launcher.mjs"),
      );
      expect(reinstalled.environment.PATH?.split(":")[0]).toBe(bin);
      expect((await plan("other")).environment.PATH?.split(":")).not.toContain(bin);
      for (const edited of [
        shim.replace("if [", "if false && ["),
        shim.replace("OPENCLAW_SERVICE_MARKER", "OTHER"),
        shim.replace("OPENCLAW_RELEASE_LAUNCHER_FORWARDED=1 ", ""),
        shim.replace("git-install/openclaw/", "runtime/current/lib/node_modules/openclaw/"),
        shim.replace("# OpenClaw.app managed CLI (bundled runtime)", "# operator CLI"),
      ]) {
        fs.writeFileSync(launcher, edited);
        expect.soft((await plan()).environment.PATH?.split(":")).not.toContain(bin);
      }
    },
  );
});
