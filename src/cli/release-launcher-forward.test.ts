import { spawnSync } from "node:child_process";
import type * as NodeFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { forwardToReleaseLauncher } from "../../release-launcher-forward.mjs";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { restoreMocksAndEnvs } from "../test-utils/mock-cleanup.js";
import { markForwarding } from "../update/attach-launcher.js";

const metadata = vi.hoisted(() => ({ unsafePath: "", foreignOwner: false, writable: false }));
vi.mock("node:fs", async (original) => {
  const native = await original<typeof NodeFs>();
  return {
    ...native,
    lstatSync: (entry: NodeFs.PathLike) => {
      const stat = native.lstatSync(entry);
      stat.uid = metadata.foreignOwner && entry === metadata.unsafePath ? 2001 : 0;
      stat.mode &= ~0o022;
      if (metadata.writable && entry === metadata.unsafePath) {
        stat.mode |= 0o022;
      }
      return stat;
    },
  };
});

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(restoreMocksAndEnvs);

it.skipIf(process.platform === "win32").each([
  { unsafe: "launcher", foreignOwner: true, writable: false, forwards: false },
  { unsafe: "parent", foreignOwner: true, writable: false, forwards: false },
  { unsafe: "parent", foreignOwner: false, writable: true, forwards: false },
  { unsafe: "none", foreignOwner: false, writable: false, forwards: true },
])("root forwards only a root-controlled launcher tree: $unsafe", async (scenario) => {
  const root = dirs.make("root-launcher-authority-");
  const packageRoot = path.join(root, "package");
  const launcher = path.join(root, "launcher.mjs");
  const witness = path.join(root, "executed");
  await fs.mkdir(packageRoot);
  await fs.writeFile(
    launcher,
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(witness)}, "executed");`,
  );
  await fs.writeFile(path.join(packageRoot, ".openclaw-launcher"), `${launcher}\n`);
  metadata.unsafePath = scenario.unsafe === "launcher" ? launcher : root;
  metadata.foreignOwner = scenario.foreignOwner;
  metadata.writable = scenario.writable;
  vi.spyOn(process, "geteuid").mockReturnValue(0);
  vi.stubEnv("OPENCLAW_RELEASE_LAUNCHER_FORWARDED", undefined);
  const warning = vi.spyOn(console, "error").mockImplementation(() => {});
  const argv = [...process.argv];
  try {
    expect(await forwardToReleaseLauncher(pathToFileURL(packageRoot + path.sep))).toBe(
      scenario.forwards,
    );
    if (scenario.forwards) {
      expect(await fs.readFile(witness, "utf8")).toBe("executed");
      expect(warning).not.toHaveBeenCalled();
    } else {
      await expect(fs.stat(witness)).rejects.toMatchObject({ code: "ENOENT" });
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(`Not forwarding to release launcher ${launcher}`),
      );
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining("Continuing with this installed package"),
      );
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("Run as the service account"));
    }
  } finally {
    process.argv.splice(0, process.argv.length, ...argv);
  }
});

async function sharedInstallation(kind: "npm" | "git") {
  const home = dirs.make("shared-installation-");
  const tree = path.join(home, "package");
  const entry = path.join(tree, "openclaw.mjs");
  const reinstall = async () => {
    await fs.rm(tree, { recursive: true, force: true });
    await fs.mkdir(kind === "git" ? path.join(tree, ".git") : tree, { recursive: true });
    for (const file of ["release-launcher-forward.mjs", "release-launcher-profile.generated.mjs"]) {
      await fs.copyFile(new URL(`../../${file}`, import.meta.url), path.join(tree, file));
    }
    await fs.writeFile(
      entry,
      `import { forwardToReleaseLauncher } from "./release-launcher-forward.mjs";
if (!(await forwardToReleaseLauncher(new URL("./", import.meta.url)))) console.log("package");`,
    );
  };
  await reinstall();
  return {
    home,
    reinstall,
    update: async (stateDir: string, env: NodeJS.ProcessEnv = {}) => {
      const launcher = path.join(home, stateDir, "git-install", "openclaw-launcher.mjs");
      await fs.mkdir(path.dirname(launcher), { recursive: true });
      await fs.writeFile(launcher, `console.log(${JSON.stringify(stateDir)});`);
      await markForwarding(tree, launcher, { HOME: home, USERPROFILE: home, ...env });
    },
    start: (args: string[] = [], env: NodeJS.ProcessEnv = {}) => {
      const result = spawnSync(process.execPath, [entry, ...args, "status"], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: home,
          USERPROFILE: home,
          ...env,
        },
      });
      expect(result.stderr).toBe("");
      return result.stdout.trim();
    },
  };
}

const ops = { OPENCLAW_PROFILE: "ops" };

it.each(["npm", "git"] as const)(
  "starts each profile's own release from one shared %s installation",
  async (kind) => {
    const { home, reinstall, start, update } = await sharedInstallation(kind);

    await update(".openclaw-ops", ops);
    expect(start()).toBe("package");
    expect(start(["--profile", "ops"])).toBe(".openclaw-ops");
    expect(start(["gateway", "--profile", "ops"])).toBe(".openclaw-ops");
    expect(start([], ops)).toBe(".openclaw-ops");
    expect(start(["--profile", "default"], ops)).toBe("package");

    await update(".openclaw");
    expect(start()).toBe(".openclaw");
    expect(start(["--profile", "ops"])).toBe(".openclaw-ops");
    expect(start(["--profile", "work"])).toBe("package");

    // An older release would write the shared marker for a package folder, so the package applies itself.
    const folder = `file:${path.join(home, "package", "/")}`;
    const applier = kind === "npm" ? "package" : ".openclaw-ops";
    for (const args of [
      ["update", "--tag", folder],
      ["update", `--tag=${folder}`],
      ["update", "--tag", `openclaw@${folder}`],
      ["update", "--tag", ` ${folder}`],
      ["update", "--tag", `file:${home}`, "--tag", folder],
      ["--update", "--tag", folder],
    ]) {
      expect(start(["--profile", "ops", ...args]), args.join(" ")).toBe(applier);
      expect(start(args, ops), args.join(" ")).toBe(applier);
      expect(start(args), args.join(" ")).toBe(".openclaw");
    }
    expect(start(["update", "--tag", folder, "--tag", `file:${home}`], ops)).toBe(".openclaw-ops");
    expect(start(["agent", "--tag", folder], ops)).toBe(".openclaw-ops");
    expect(start(["update", "--tag", folder, "--dry-run"], ops)).toBe(".openclaw-ops");

    await reinstall();
    await update(".openclaw");
    expect(start()).toBe(".openclaw");
    expect(start(["--profile", "ops"])).toBe("package");

    await update(".openclaw-ops", ops);
    await fs.rm(path.join(home, ".openclaw-ops"), { recursive: true });
    expect(start()).toBe(".openclaw");
    expect(start(["--profile", "ops"])).toBe("package");
  },
);

it("follows the shared marker of an older release only from the profile's own state directory", async () => {
  const { home, start, update } = await sharedInstallation("npm");
  const custom = { OPENCLAW_STATE_DIR: path.join(home, "custom") };
  // Older releases write the shared marker whatever the profile is.
  await update(".openclaw-ops");
  expect(start(["--profile", "ops"])).toBe(".openclaw-ops");
  expect(start([], ops)).toBe(".openclaw-ops");
  expect(start(["--profile", "ops-2"])).toBe("package");
  expect(start(["--profile", "ops"], custom)).toBe("package");
  await update("custom");
  expect(start(["--profile", "ops"], custom)).toBe("custom");
  const olderNode =
    "--import=data:text/javascript,delete%20process.getBuiltinModule;delete%20Array.prototype.toSorted";
  const tilde = { OPENCLAW_STATE_DIR: "~/custom" };
  expect(start(["--profile", "ops"], tilde)).toBe("custom");
  expect(start(["--profile", "ops"], { ...tilde, NODE_OPTIONS: olderNode })).toBe("custom");
  expect(start(["--profile", "ops"])).toBe("package");
  await fs.rm(path.join(home, "package", "release-launcher-profile.generated.mjs"));
  expect(start(["--profile", "ops"])).toBe("custom");
});

it("keeps a state directory that only its service knows on the shared marker", async () => {
  const { home, start, update } = await sharedInstallation("npm");
  await update(".openclaw-bot", { OPENCLAW_STATE_DIR: path.join(home, ".openclaw-bot") });
  await update(".openclaw-ops", ops);
  expect(start()).toBe(".openclaw-bot");
});

it.each([".openclaw/.env", ".config/openclaw/gateway.env"])(
  "keeps a profile that only %s selects apart from --profile default",
  async (file) => {
    const { home, reinstall, start, update } = await sharedInstallation("npm");
    const updateDefault = () => update(".openclaw", { OPENCLAW_PROFILE: "default" });
    const updateOps = () => update(".openclaw-ops", ops);
    await fs.mkdir(path.dirname(path.join(home, file)), { recursive: true });
    await fs.writeFile(path.join(home, file), "OPENCLAW_PROFILE=ops\n");

    await updateOps();
    expect(start()).toBe(".openclaw-ops");
    expect(start(["--profile", "ops"])).toBe(".openclaw-ops");
    expect(start(["--profile", "default"])).toBe("package");
    expect(start(["database"])).toBe("package");
    await updateDefault();
    expect(start()).toBe(".openclaw-ops");
    expect(start(["--no-color", "database"])).toBe(".openclaw");
    expect(start(["--profile", "default"])).toBe(".openclaw");

    await reinstall();
    await updateDefault();
    expect(start()).toBe("package");
    await updateOps();
    expect(start()).toBe(".openclaw-ops");
    expect(start(["--profile", "default"])).toBe(".openclaw");
  },
);

it("finds a profile on Windows whatever the letter case of its variables", async () => {
  const { home, start, update } = await sharedInstallation("npm");
  const windows = {
    NODE_OPTIONS:
      "--import=data:text/javascript,Object.defineProperty(process,%22platform%22,{value:%22win32%22})",
  };
  const custom = path.join(home, "custom");
  await update(".openclaw-ops", ops);
  await update("custom", { ...ops, OPENCLAW_STATE_DIR: custom });
  expect(start([], { ...windows, OpenClaw_Profile: "ops", OpenClaw_State_Dir: custom })).toBe(
    "custom",
  );
  await update(".openclaw-ops", ops);
  expect(start([], { ...windows, OpenClaw_Profile: "ops" })).toBe(".openclaw-ops");
  await fs.mkdir(path.join(home, ".openclaw"));
  await fs.writeFile(path.join(home, ".openclaw", ".env"), "OpenClaw_Profile=ops\n");
  await fs.mkdir(path.join(home, ".config", "openclaw"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".config", "openclaw", "gateway.env"),
    "OPENCLAW_PROFILE=rescue\n",
  );
  expect(start([], windows)).toBe(".openclaw-ops");
  expect(start(["--profile", "default"], windows)).toBe("package");
});
