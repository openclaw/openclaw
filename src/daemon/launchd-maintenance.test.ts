import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as lifetime from "../../cli-parent-lifetime.mjs";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { gitReleaseForwardingEntry } from "../infra/git-release-paths.js";
import * as packageRoot from "../infra/openclaw-root.js";
import * as ancestry from "../infra/restart-stale-pids.js";
import { writeLauncher } from "../update/launcher.js";
import { writeTrial, type Trial } from "../update/store.js";
import { canParkCurrentLaunchAgent } from "./launchd-current-service.js";
import * as launchd from "./launchd-exec.js";
import { resolveLaunchAgentGuiDomain } from "./launchd-runtime.js";

const temp = useAutoCleanupTempDirTracker(afterEach);
const service = `${resolveLaunchAgentGuiDomain()}/ai.openclaw.gateway`;
const parent = process.pid + 1;
const launcherPid = parent + 1;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function loadedJob(
  pid: number,
  entry: string,
  options: { wrapper?: string; workingDirectory?: string; stateDir?: string; config?: string } = {},
) {
  const node = options.wrapper ?? path.resolve("node");
  const stdout = [
    `${service} = {`,
    `\tpath = ${path.resolve("ai.openclaw.gateway.plist")}`,
    "\tstate = running",
    `\tpid = ${pid}`,
    `\tprogram = ${node}`,
    ...(options.workingDirectory ? [`\tworking directory = ${options.workingDirectory}`] : []),
    ...(options.wrapper
      ? ["\tenvironment = {", `\t\tOPENCLAW_WRAPPER => ${options.wrapper}`, "\t}"]
      : []),
    ...(options.stateDir && options.config
      ? [
          "\tenvironment = {",
          `\t\tOPENCLAW_STATE_DIR => ${options.stateDir}`,
          `\t\tOPENCLAW_CONFIG_PATH => ${options.config}`,
          "\t}",
        ]
      : []),
    "\targuments = {",
    `\t\t${node}`,
    ...(options.wrapper ? [] : [`\t\t${entry}`]),
    "\t\tgateway",
    "\t}",
    "}",
  ].join("\n");
  vi.spyOn(launchd, "execLaunchctl").mockImplementation(async (args) => {
    expect(args).toEqual(["print", service]);
    return { stdout, stderr: "", code: 0, termination: "exit" };
  });
}

function child(env: NodeJS.ProcessEnv, connected: boolean) {
  vi.stubGlobal("process", {
    ...process,
    ppid: parent,
    env,
    argv: ["node", "index.js", "gateway"],
    connected,
    send: vi.fn(),
  });
}

it("accepts only a bound CLI respawn from the job PID", async () => {
  child({}, false);
  loadedJob(parent, "openclaw.mjs");
  const bound = vi.spyOn(lifetime, "getCliParentPid").mockReturnValue(undefined);
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(false);
  bound.mockReturnValue(parent);
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(true);
});

it("parks a wrapper child only for the configured wrapper loaded by launchd", async () => {
  const wrapper = path.resolve("gateway-wrapper");
  loadedJob(parent, wrapper, { wrapper });
  vi.spyOn(lifetime, "getCliParentPid").mockReturnValue(undefined);
  child({ HOME: path.resolve("."), OPENCLAW_WRAPPER: wrapper }, false);
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(true);
  child({ HOME: path.resolve("."), OPENCLAW_WRAPPER: path.resolve("different-wrapper") }, false);
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(false);
});

async function release() {
  const state = realpathSync(temp.make("launchd-maintenance-"));
  const prefix = path.join(state, "git-install");
  const target = "releases/new/openclaw";
  const root = path.join(prefix, target);
  await fs.mkdir(path.join(root, "dist"), { recursive: true });
  await fs.writeFile(path.join(root, "dist", "index.js"), "");
  await fs.symlink(root, path.join(prefix, "openclaw"), "junction");
  const launcher = await writeLauncher(prefix);
  vi.spyOn(packageRoot, "resolveOpenClawPackageRootSync").mockReturnValue(root);
  vi.spyOn(lifetime, "getCliParentPid").mockReturnValue(undefined);
  const env = {
    HOME: state,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
    OPENCLAW_LAUNCHER_IPC: "1",
  };
  child(env, true);
  return { state, prefix, target, launcher, env };
}

it("recognizes the converted package entry only with live launcher IPC", async () => {
  const { state, launcher, env } = await release();
  const entry = path.join(state, "openclaw.mjs");
  await fs.writeFile(entry, gitReleaseForwardingEntry(launcher));
  loadedJob(parent, entry);
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(true);
  child(env, false);
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(false);
  child(env, true);
  await fs.writeFile(entry, "// unrelated wrapper");
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(false);
});

it("leaves a matching trial running to roll back on exit 78", async () => {
  const { state, prefix, target, launcher, env } = await release();
  loadedJob(parent, launcher);
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(true);
  const trial = {
    v: 2,
    phase: "trial",
    runId: "test",
    target,
    previous: "releases/old/openclaw",
    version: "1.0.0",
    config: env.OPENCLAW_CONFIG_PATH,
    createdAt: Date.now(),
    attempts: 1,
  } satisfies Trial;
  await writeTrial(trial, prefix);
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(false);
  env.OPENCLAW_CONFIG_PATH = path.join(state, "other.json");
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(false);
  env.OPENCLAW_STATE_DIR = path.join(state, "other");
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(false);
  await writeTrial({ ...trial, phase: "committed" }, prefix);
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(true);
});

it("allows a verified runtime recovery relay but no deeper ancestor", async () => {
  const { launcher } = await release();
  loadedJob(launcherPid, launcher);
  const inspect = vi.spyOn(ancestry, "inspectSelfAndAncestorPidsSync");
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(false);
  expect(inspect).not.toHaveBeenCalled();
  vi.mocked(lifetime.getCliParentPid).mockReturnValue(parent);
  const pids = new Set([process.pid, parent, launcherPid]);
  inspect.mockReturnValue({ pids, complete: false });
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(false);
  inspect.mockReturnValue({ pids, complete: true });
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(true);
  inspect.mockReturnValue({
    pids: new Set([process.pid, parent, parent + 2, launcherPid]),
    complete: true,
  });
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(false);
});

it.each(["entry.js", "entry.mjs", "index.js", "index.mjs"])(
  "recognizes a retained checkout service forwarding dist/%s only with its marker",
  async (file) => {
    const { state, launcher } = await release();
    const tree = path.join(state, "checkout");
    const entry = path.join(tree, "dist", file);
    await fs.mkdir(path.dirname(entry), { recursive: true });
    await fs.writeFile(entry, "");
    await fs.writeFile(path.join(tree, "release-launcher-forward.mjs"), "");
    loadedJob(parent, entry);
    await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(false);
    await fs.writeFile(path.join(tree, ".openclaw-launcher"), launcher);
    await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(true);
  },
);

it("recognizes the original installation only while the managed launcher selects it after rollback", async () => {
  const { state, prefix, target, launcher, env } = await release();
  const original = path.join(state, "original");
  await fs.mkdir(path.join(original, "dist"), { recursive: true });
  await fs.writeFile(path.join(original, "dist", "index.js"), "");
  vi.mocked(packageRoot.resolveOpenClawPackageRootSync).mockReturnValue(original);
  loadedJob(parent, launcher);
  await writeTrial(
    {
      v: 2,
      phase: "rolled-back",
      runId: "initial",
      target,
      previous: original,
      version: "1.0.0",
      config: env.OPENCLAW_CONFIG_PATH,
      createdAt: Date.now(),
      attempts: 1,
    },
    prefix,
  );
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(false);
  await fs.unlink(path.join(prefix, "openclaw"));
  await fs.symlink(original, path.join(prefix, "openclaw"), "junction");
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(true);
  vi.mocked(packageRoot.resolveOpenClawPackageRootSync).mockReturnValue(
    path.join(state, "unrelated"),
  );
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(false);
});

it("verifies relative forwarding entries using the loaded working directory", async () => {
  const { state, launcher } = await release();
  const tree = path.join(state, "checkout");
  await fs.mkdir(path.join(tree, "dist"), { recursive: true });
  await fs.writeFile(path.join(tree, "dist", "index.js"), "");
  await fs.writeFile(path.join(tree, "release-launcher-forward.mjs"), "");
  await fs.writeFile(path.join(tree, ".openclaw-launcher"), launcher);
  loadedJob(parent, "./dist/index.js", { workingDirectory: state });
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(false);
  loadedJob(parent, "./dist/index.js", { workingDirectory: tree });
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(true);
});

it("parks a separate Gateway sharing a slot while the other Gateway owns a trial", async () => {
  const { state, prefix, target, launcher, env } = await release();
  const config = env.OPENCLAW_CONFIG_PATH;
  const stateDir = path.join(state, "separate");
  env.OPENCLAW_STATE_DIR = stateDir;
  env.OPENCLAW_CONFIG_PATH = path.join(stateDir, "openclaw.json");
  loadedJob(parent, launcher, { stateDir, config: env.OPENCLAW_CONFIG_PATH });
  await writeTrial(
    {
      v: 2,
      phase: "trial",
      runId: "other",
      target,
      previous: "releases/old/openclaw",
      version: "1.0.0",
      config,
      createdAt: Date.now(),
      attempts: 1,
    },
    prefix,
  );
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(true);
  await writeTrial(
    {
      v: 2,
      phase: "trial",
      runId: "own",
      target,
      previous: "releases/old/openclaw",
      version: "1.0.0",
      config: env.OPENCLAW_CONFIG_PATH,
      createdAt: Date.now(),
      attempts: 1,
    },
    prefix,
  );
  await expect(canParkCurrentLaunchAgent(service)).resolves.toBe(false);
});
