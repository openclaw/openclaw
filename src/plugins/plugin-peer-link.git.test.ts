import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { refreshStartupPluginQuarantine } from "../commands/doctor-config-preflight-plugin-verification.js";
import { maybeRepairPluginOpenClawHostLinks } from "../commands/doctor-plugin-host-links.js";
import { repairInstalledOpenClawHostLinks } from "./plugin-peer-link.js";
import { usePluginTempDir } from "./test-helpers/fs-fixtures.js";
import { seedInstalledPluginIndex } from "./test-helpers/installed-plugin-index.js";

const makeTempDir = usePluginTempDir(afterEach, "openclaw-plugin-peer-link-git", () => {
  vi.unstubAllGlobals();
});

function writePackage(packageDir: string, manifest: Record<string, unknown>) {
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(packageDir, "package.json"), JSON.stringify(manifest));
}

const layouts = [
  "owned",
  "shared prefix named profile",
  "legacy release slot",
  "unselected host",
  "different record",
  "local package copy",
  "other host link",
  "replaced during preparation",
] as const;

function gitPeerFixture(layout: (typeof layouts)[number] = "owned") {
  const home = fs.realpathSync(makeTempDir());
  const namedProfile = layout === "shared prefix named profile";
  const stateDir = path.join(home, namedProfile ? ".openclaw-work" : ".openclaw");
  const prefix = path.join(home, ".openclaw", "git-install");
  const packagePath =
    layout === "legacy release slot" ? path.join("lib", "node_modules", "openclaw") : "openclaw";
  const hostA = path.join(prefix, "releases", "host-a", packagePath);
  const hostB = path.join(prefix, "releases", "host-b", packagePath);
  for (const host of [hostA, hostB]) {
    writePackage(host, { name: "openclaw" });
  }
  const slot = path.join(prefix, packagePath);
  fs.mkdirSync(path.dirname(slot), { recursive: true });
  fs.symlinkSync(layout === "unselected host" ? hostA : hostB, slot, "junction");
  const gitUrl = "https://github.com/acme/peer-plugin.git";
  const gitCommit = "a".repeat(40);
  const spec = `git:${gitUrl}@${gitCommit}`;
  const digest = createHash("sha256").update(spec).digest("hex").slice(0, 16);
  const packageDir = path.join(stateDir, "git", `git-${digest}`, "repo");
  writePackage(packageDir, { name: "peer-plugin", peerDependencies: { openclaw: "*" } });
  fs.mkdirSync(path.join(packageDir, ".git"));
  fs.writeFileSync(path.join(packageDir, ".git", "HEAD"), `${gitCommit}\n`);
  const link = path.join(packageDir, "node_modules", "openclaw");
  let previous = hostA;
  if (layout === "other host link") {
    const otherPrefix = path.join(home, ".openclaw-other", "git-install");
    previous = path.join(otherPrefix, "releases", "host-a", "openclaw");
    writePackage(previous, { name: "openclaw" });
    fs.symlinkSync(previous, path.join(otherPrefix, "openclaw"), "junction");
  }
  if (layout === "local package copy") {
    writePackage(link, { name: "openclaw", version: "1.0.0" });
  } else {
    fs.mkdirSync(path.dirname(link));
    fs.symlinkSync(previous, link, "junction");
  }

  vi.stubGlobal("__openclawStandaloneRootUrl", new URL(`file://${hostB}/`).href);
  const options = {
    extensionsDir: path.join(stateDir, "extensions"),
    managedNpmRoots: [],
    installRecords: {
      "peer-plugin": {
        source: "git",
        ...(layout === "different record"
          ? { gitUrl: `${gitUrl}-other`, spec: `git:${gitUrl}-other@${gitCommit}` }
          : { gitUrl, spec }),
        gitRef: gitCommit,
        gitCommit,
        installPath: packageDir,
      },
    },
    stateDir,
    env: {
      HOME: home,
      ...(namedProfile ? { OPENCLAW_PROFILE: "work" } : {}),
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
    },
    logger: {},
  } satisfies Parameters<typeof repairInstalledOpenClawHostLinks>[0];
  return { options, link, hostB, previous };
}

describe("registered Git plugin host links", () => {
  it.each(layouts)("rebinds only the recorded checkout's old release link (%s)", async (layout) => {
    const { options, link, hostB, previous } = gitPeerFixture(layout);
    const shouldRepair =
      layout === "owned" ||
      layout === "shared prefix named profile" ||
      layout === "legacy release slot";
    const result = await repairInstalledOpenClawHostLinks({
      ...options,
      beforePersistentEffect:
        layout === "replaced during preparation"
          ? () => {
              fs.unlinkSync(link);
              writePackage(link, { name: "openclaw", version: "1.0.0" });
            }
          : undefined,
    });

    expect(result).toEqual({
      managedRepaired: 0,
      registeredRepaired: shouldRepair ? 1 : 0,
    });
    if (layout === "local package copy" || layout === "replaced during preparation") {
      expect(fs.lstatSync(link).isDirectory()).toBe(true);
      expect(fs.readFileSync(path.join(link, "package.json"), "utf8")).toContain(
        '"version":"1.0.0"',
      );
    } else {
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(link)).toBe(shouldRepair ? hostB : previous);
    }
  });

  const oldApp = "runtime/host-a/lib/node_modules/openclaw";
  const newApp = "runtime/host-b/lib/node_modules/openclaw";
  const oldRelease = "git-install/releases/host-a/openclaw";
  const newRelease = "git-install/releases/host-b/openclaw";
  const slot = "git-install/openclaw";
  it.each([
    { name: "app build from its old build", host: newApp, from: oldApp, repaired: true },
    {
      name: "app build from a removed build",
      host: newApp,
      from: oldApp,
      gone: true,
      repaired: true,
    },
    { name: "app build from an old release", host: newApp, from: oldRelease, repaired: true },
    { name: "app build from a removed slot", host: newApp, from: slot, gone: true, repaired: true },
    {
      name: "app build from a removed older slot",
      host: newApp,
      from: "git-install/lib/node_modules/openclaw",
      gone: true,
      repaired: true,
    },
    { name: "app build, checkout at the slot", host: newApp, from: slot, repaired: false },
    { name: "release from an old app build", host: newRelease, from: oldApp, repaired: true },
    { name: "app build, user's folder", host: newApp, from: "../src/openclaw", repaired: false },
    { name: "release, user's folder", host: newRelease, from: "../src/openclaw", repaired: false },
    { name: "app build, other state", host: newApp, from: `../.other/${oldApp}`, repaired: false },
    {
      name: "release, other state",
      host: newRelease,
      from: `../.other/${oldApp}`,
      repaired: false,
    },
  ])("follows the Mac app's host copies ($name)", async ({ host, from, gone, repaired }) => {
    const { options, link } = gitPeerFixture();
    const hostRoot = path.join(options.stateDir, host);
    const previous = path.join(options.stateDir, from);
    writePackage(hostRoot, { name: "openclaw" });
    fs.rmSync(previous, { recursive: true, force: true });
    if (!gone) {
      writePackage(previous, { name: "openclaw" });
    }
    fs.unlinkSync(link);
    fs.symlinkSync(previous, link, "junction");
    vi.stubGlobal("__openclawStandaloneRootUrl", new URL(`file://${hostRoot}/`).href);

    const result = await repairInstalledOpenClawHostLinks({
      ...options,
      gatewayStart: host === newApp,
    });

    expect(result.registeredRepaired).toBe(repaired ? 1 : 0);
    expect(path.resolve(path.dirname(link), fs.readlinkSync(link))).toBe(
      repaired ? (host === newRelease ? path.join(options.stateDir, slot) : hostRoot) : previous,
    );
    if (repaired && host === newRelease) {
      fs.unlinkSync(path.join(options.stateDir, slot));
      fs.symlinkSync(previous, path.join(options.stateDir, slot), "junction");
      expect(fs.realpathSync(link)).toBe(previous);
    }
  });

  it("moves a release link to the app's build at Gateway start but not from Doctor", async () => {
    const { options, link, previous } = gitPeerFixture();
    const hostRoot = path.join(options.stateDir, newApp);
    writePackage(hostRoot, { name: "openclaw" });
    vi.stubGlobal("__openclawStandaloneRootUrl", new URL(`file://${hostRoot}/`).href);
    const { env, installRecords } = options;
    const cfg = { plugins: { allow: ["peer-plugin"] } };
    await seedInstalledPluginIndex(installRecords, { config: cfg, env });

    await maybeRepairPluginOpenClawHostLinks({ env, prompter: { shouldRepair: true } });
    expect(fs.realpathSync(link)).toBe(previous);

    await refreshStartupPluginQuarantine({ cfg, env });
    expect(fs.realpathSync(link)).toBe(hostRoot);
  });

  it.each([false, true])(
    "recovers after interrupted publication while preserving an intervening package (intervening=%s)",
    async (intervening) => {
      const { options, link, hostB } = gitPeerFixture();
      const refusal = new Error("host link publication authority revoked");
      const logger = { info: vi.fn(), warn: vi.fn() };

      let effects = 0;
      await expect(
        repairInstalledOpenClawHostLinks({
          ...options,
          logger,
          beforePersistentEffect: async () => {
            if (++effects === 2) {
              await expect(fs.promises.lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
              throw refusal;
            }
          },
        }),
      ).rejects.toBe(refusal);
      expect(effects).toBe(2);
      expect(logger.info).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();

      const result = await repairInstalledOpenClawHostLinks({
        ...options,
        logger,
        beforePersistentEffect: intervening
          ? () => writePackage(link, { name: "openclaw", version: "2.0.0" })
          : undefined,
      });

      expect(result.registeredRepaired).toBe(intervening ? 0 : 1);
      if (intervening) {
        expect(fs.lstatSync(link).isDirectory()).toBe(true);
        expect(JSON.parse(fs.readFileSync(path.join(link, "package.json"), "utf8"))).toEqual({
          name: "openclaw",
          version: "2.0.0",
        });
        expect(logger.info).not.toHaveBeenCalled();
      } else {
        expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
        expect(fs.realpathSync(link)).toBe(hostB);
        expect(logger.info).toHaveBeenCalledOnce();
      }
    },
  );
});
