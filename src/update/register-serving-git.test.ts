import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { writeGitReleaseLauncher } from "../infra/git-release-launcher.js";
import { checkUpdateInstallationSlot } from "./installation-identity.js";
import { isManagedReleaseLauncher } from "./launcher.js";
import { registerServingGit } from "./register-serving-git.js";

const dirs = createTempDirTracker();
const host = vi.hoisted(() => ({
  target: vi.fn(),
  command: vi.fn(),
  runtime: vi.fn(),
  health: vi.fn(),
  lock: vi.fn(),
  check: vi.fn(),
  current: vi.fn(),
  active: vi.fn(),
  launchers: vi.fn(),
  preflight: vi.fn(),
  release: vi.fn(),
  npm: vi.fn(),
}));
// mock-isolation: no service manager, live Gateway, system process table or database in this fixture.
vi.mock("../daemon/systemd-scope.js", () => ({
  findSystemdGatewayScope: host.target,
}));
vi.mock("../daemon/service.js", () => ({
  resolveGatewayService: () => ({ readCommand: host.command, readRuntime: host.runtime }),
}));
vi.mock("../infra/ports-inspect.js", () => ({
  inspectPortUsage: async () => ({ listeners: [{ pid: 42 }] }),
}));
vi.mock("../cli/daemon-cli/restart-health-probe.js", () => ({
  confirmGatewayReachable: host.health,
}));
vi.mock("../infra/gateway-lock.js", () => ({
  readActiveGatewayLockIdentity: host.lock,
  acquireGatewayLock: async ({ env }: { env: NodeJS.ProcessEnv }) => ({
    stateDir: env.OPENCLAW_STATE_DIR,
    run: (fn: () => unknown) => fn(),
    assertCurrent: host.current,
    release: host.release,
  }),
}));
vi.mock("../infra/update-run-reader.js", () => ({ findActiveUpdateRun: host.active }));
vi.mock("../infra/update-managed-service-handoff-lease.js", () => ({
  resolveManagedUpdateLeaseDatabasePath: () => "fixture",
  prepareManagedHandoffLeaseStore: async () => ({ read: () => ({ kind: "absent" }) }),
}));
vi.mock("../infra/update-managed-service-handoff-legacy-store.js", () => ({
  resolveLegacyGatewayManagedUpdateLeaseDatabasePath: () => undefined,
}));
vi.mock("./legacy-serving-git.js", async (original) => ({
  ...(await original<typeof import("./legacy-serving-git.js")>()),
  assertNoLauncher: host.launchers,
}));
// mock-isolation: no system package manager, executable release or plugin loader.
vi.mock("../infra/update-global.js", () => ({ detectGlobalInstallManagerForRoot: host.npm }));
vi.mock("./run.js", () => ({ runCheckRelease: host.check }));
vi.mock("./preflight.js", () => ({ preflight: host.preflight }));

beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(() => dirs.cleanup());

const systemd = { scope: "user", unit: "openclaw.service" };
async function fixture(service: "main" | "linked" | "foreign" = "main") {
  const base = fs.realpathSync(dirs.make("registration-"));
  const state = path.join(base, "state");
  fs.mkdirSync(state, { mode: 0o700 });
  const env = {
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: path.join(state, "openclaw.json"),
  };
  const prefix = path.join(state, "git-install");
  const root = path.join(base, "source");
  const npm = path.join(base, "lib/node_modules/openclaw");
  const slot = path.join(prefix, "openclaw");
  const target = "releases/git-example-01234567/openclaw";
  const legacy = path.join(prefix, target);
  const release = path.join(prefix, "releases/recovered/openclaw");
  const trial = path.join(prefix, "releases/.trial");
  const version = "2026.12.1";
  const manifest = JSON.stringify({
    name: "openclaw",
    version,
    openclaw: { schemaVersions: { state: 1, agent: 1 } },
  });
  function runtime(dir: string, buildId: string, commit: string) {
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), manifest);
    fs.writeFileSync(
      path.join(dir, "dist/build-info.json"),
      JSON.stringify({ buildId, commit, version }),
    );
    for (const file of ["entry.js", "index.js"]) {
      fs.writeFileSync(path.join(dir, "dist", file), buildId);
    }
  }
  fs.mkdirSync(root);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.org",
        "-c",
        "commit.gpgSign=false",
        "-C",
        root,
        ...args,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  git("init", "-q");
  fs.writeFileSync(path.join(root, "package.json"), manifest);
  fs.writeFileSync(path.join(root, ".gitignore"), "dist/\n");
  git("add", ".");
  git("commit", "-qm", "trial");
  git("worktree", "add", "--detach", legacy);
  runtime(legacy, "trial", git("rev-parse", "HEAD"));
  git("commit", "--allow-empty", "-qm", "serving");
  const sha = git("rev-parse", "HEAD");
  git("worktree", "add", "--detach", release);
  const direct = service === "main" ? root : path.join(base, "direct");
  if (service === "foreign") {
    git("init", "-q", direct);
  } else if (service === "linked") {
    git("worktree", "add", "--detach", direct);
  }
  runtime(direct, "serving", sha);
  runtime(release, "serving", sha);
  runtime(npm, "package", "b".repeat(40));
  const previous = path.relative(prefix, npm);
  fs.symlinkSync(previous, slot);
  const launcher = await writeGitReleaseLauncher(prefix);
  const record = {
    target,
    previous,
    version,
    buildId: "trial",
    config: env.OPENCLAW_CONFIG_PATH,
    pending: true,
    createdAt: Date.now(),
    attempts: 0,
  };
  fs.writeFileSync(trial, JSON.stringify(record));
  let stopped = false;
  host.npm.mockResolvedValue("npm");
  host.target.mockResolvedValue({
    scope: "user",
    unitName: systemd.unit,
    unitPath: "/fixture/user/openclaw.service",
  });
  host.command.mockResolvedValue({
    programArguments: [process.execPath, path.join(direct, "dist/index.js"), "gateway"],
    environment: env,
  });
  host.runtime.mockImplementation(async () =>
    stopped
      ? { status: "stopped", state: "inactive", systemd }
      : { status: "running", pid: 42, systemd },
  );
  host.health.mockResolvedValue({
    reachable: true,
    healthRpcVerified: true,
    gatewayBuildId: "serving",
    gatewayVersion: version,
    gatewayBootId: "boot",
  });
  host.lock.mockResolvedValue({ ownerId: "owner", port: 23456, stateDir: state, pid: 42 });
  host.preflight.mockResolvedValue({ ok: true });
  host.check.mockResolvedValue({ ok: true });
  const notify = vi.fn(() => {
    stopped = true;
  });
  const repair = () =>
    registerServingGit({
      invokingRoot: root,
      releaseId: "recovered",
      env,
      timeoutMs: 2000,
      notify,
    });
  function retain() {
    const id = "git-older-1234abcd";
    const retained = path.join(prefix, "releases", id, "openclaw");
    git("worktree", "add", "--detach", retained, "HEAD^");
    runtime(retained, "older", git("rev-parse", "HEAD^"));
    const lease = path.join(prefix, "releases", ".leases", id, `${process.pid}-unknown-abcd`);
    fs.mkdirSync(path.dirname(lease), { recursive: true });
    fs.writeFileSync(lease, "");
    return { retained, lease };
  }
  return {
    root,
    direct,
    retain,
    env,
    sha,
    trial,
    launcher,
    slot,
    previous,
    record,
    repair,
    notify,
    release,
    legacy,
  };
}

it.skipIf(process.platform === "win32")("preserves a leased, retained Git release", async () => {
  const f = await fixture();
  const { retained, lease } = f.retain();
  await f.repair();
  expect(fs.realpathSync(f.slot)).toBe(f.release);
  expect(fs.readFileSync(path.join(retained, "dist/index.js"), "utf8")).toBe("older");
  expect(fs.readFileSync(lease, "utf8")).toBe("");
});

it.skipIf(process.platform === "win32")(
  "uses the linked service build, not the unbuilt primary checkout",
  async () => {
    const f = await fixture("linked");
    await f.repair();
    expect(fs.realpathSync(f.slot)).toBe(f.release);
    expect(fs.readFileSync(path.join(f.direct, "dist/index.js"), "utf8")).toBe("serving");
    await checkUpdateInstallationSlot(f.direct, f.env);
  },
);

it.skipIf(process.platform === "win32")(
  "repairs only the proven Git installation, preserving trial and direct fallback",
  async () => {
    const f = await fixture();
    const manifest = path.join(f.root, "package.json");
    fs.writeFileSync(
      manifest,
      fs.readFileSync(manifest, "utf8").replace(f.record.version, "2026.12.2"),
    );
    await expect(checkUpdateInstallationSlot(f.root, f.env)).rejects.toThrow(
      /not the invoking installation/,
    );
    const original = fs.readFileSync(f.launcher);
    f.notify.mockImplementation(() => {
      host.runtime
        .mockResolvedValueOnce({ status: "running", pid: 42, systemd })
        .mockResolvedValueOnce({ status: "unknown", state: "deactivating", pid: 42, systemd })
        .mockResolvedValue({ status: "stopped", state: "inactive", systemd });
    });
    const result = await f.repair();
    expect(result.sha).toBe(f.sha);
    expect(fs.realpathSync(f.slot)).toBe(f.release);
    expect(fs.existsSync(f.trial)).toBe(false);
    expect(fs.readFileSync(path.join(result.evidence, "trial.saved"), "utf8")).toBe(
      JSON.stringify(f.record),
    );
    expect(fs.readFileSync(path.join(result.evidence, "launcher.saved"))).toEqual(original);
    expect(fs.readFileSync(path.join(f.root, "dist/index.js"), "utf8")).toBe("serving");
    expect(await isManagedReleaseLauncher(f.launcher, f.env)).toBe(true);
    await checkUpdateInstallationSlot(f.root, f.env);
    expect(host.release).toHaveBeenCalledOnce();
    await expect(f.repair()).rejects.toThrow();
    expect(fs.realpathSync(f.slot)).toBe(f.release);
  },
);

it
  .skipIf(process.platform === "win32")
  .each([
    "started",
    "restoring",
    "modern",
    "duplicate",
    "foreign config",
    "custom launcher",
    "other package",
    "wrong selection",
    "active run",
    "preparation",
    "unknown owner",
    "system fallback",
    "system runtime",
    "wrong unit at stop",
    "system during custody",
    "wrong built version",
    "wrong hello",
    "different bytes",
    "dirty",
    "loader",
    "lost custody",
    "restore evidence",
    "retained restore",
    "leased trial",
    "service inside releases",
    "foreign service",
    "modified fallback",
    "restarting",
    "replacement PID",
    "missing schema",
    "pending recovery",
    "launcher",
    "start during admission",
    "start after fence",
  ])("refuses %s without selecting the trial", async (kind) => {
  const f = await fixture(kind === "foreign service" ? "foreign" : "main");
  const change = (fields: Record<string, unknown>) =>
    fs.writeFileSync(f.trial, JSON.stringify({ ...f.record, ...fields }));
  switch (kind) {
    case "started":
      change({ attempts: 1 });
      break;
    case "restoring":
      change({ restoring: [] });
      break;
    case "modern":
      change({ phase: "pending" });
      break;
    case "duplicate":
      fs.writeFileSync(
        f.trial,
        JSON.stringify(f.record).replace('"attempts":0', '"attempts":1,"attempts":0'),
      );
      break;
    case "foreign config":
      change({ config: "other" });
      break;
    case "custom launcher":
      fs.appendFileSync(f.launcher, "// custom");
      break;
    case "other package":
      host.npm.mockResolvedValue(null);
      break;
    case "wrong selection":
      change({ previous: f.record.target });
      break;
    case "active run":
      host.active.mockReturnValue({ status: "running" });
      break;
    case "preparation":
      fs.writeFileSync(path.join(path.dirname(f.trial), ".update.lock"), "{}");
      break;
    case "unknown owner":
      host.lock.mockResolvedValue(undefined);
      break;
    case "system fallback":
      host.target.mockResolvedValue(null);
      break;
    case "system runtime":
      host.runtime.mockResolvedValueOnce({
        status: "running",
        pid: 42,
        systemd: { ...systemd, scope: "system" },
      });
      break;
    case "wrong unit at stop":
    case "system during custody":
      f.notify.mockImplementation(() => {
        const stopped = { status: "stopped", state: "inactive", systemd };
        if (kind === "system during custody") {
          host.runtime.mockResolvedValueOnce(stopped);
        }
        host.runtime.mockResolvedValue({
          ...stopped,
          systemd:
            kind === "wrong unit at stop"
              ? { ...systemd, unit: "other.service" }
              : { ...systemd, scope: "system" },
        });
      });
      break;
    case "wrong built version":
      for (const dir of [f.root, f.release]) {
        const file = path.join(dir, "dist/build-info.json");
        fs.writeFileSync(
          file,
          fs.readFileSync(file, "utf8").replace(f.record.version, "2026.12.2"),
        );
      }
      break;
    case "wrong hello":
      host.health.mockResolvedValue({
        reachable: true,
        healthRpcVerified: true,
        gatewayBuildId: "trial",
      });
      break;
    case "different bytes":
      fs.appendFileSync(path.join(f.release, "dist/index.js"), "!");
      break;
    case "dirty":
      host.preflight.mockResolvedValue({ ok: false, message: "dirty" });
      break;
    case "loader":
      host.check.mockResolvedValue({ ok: false });
      break;
    case "retained restore":
      fs.writeFileSync(path.join(path.dirname(f.retain().retained), ".restore"), "{}");
      break;
    case "leased trial": {
      const leases = path.join(
        path.dirname(f.trial),
        ".leases",
        path.basename(path.dirname(f.legacy)),
      );
      fs.mkdirSync(leases, { recursive: true });
      fs.writeFileSync(path.join(leases, `${process.pid}-unknown-abcd`), "");
      break;
    }
    case "service inside releases": {
      host.command.mockResolvedValue({
        programArguments: [process.execPath, path.join(f.release, "dist/index.js"), "gateway"],
        environment: f.env,
      });
      break;
    }
    case "restore evidence":
      fs.writeFileSync(path.join(path.dirname(f.legacy), ".restore"), "{}");
      break;
    case "pending recovery":
      fs.mkdirSync(path.join(f.env.OPENCLAW_STATE_DIR, "state", ".openclaw-restore-pending"), {
        recursive: true,
      });
      break;
    case "modified fallback":
      f.notify.mockImplementation(() => {
        host.runtime.mockResolvedValue({ status: "stopped", state: "inactive", systemd });
        fs.appendFileSync(path.join(f.root, "dist/index.js"), "!");
      });
      break;
    case "replacement PID":
      f.notify.mockImplementation(() => {
        host.runtime.mockResolvedValue({ status: "running", pid: 43, systemd });
      });
      break;
    case "restarting":
      f.notify.mockImplementation(() => {
        host.runtime.mockResolvedValue({ status: "unknown", state: "activating", systemd });
      });
      break;
    case "missing schema":
      fs.writeFileSync(
        path.join(f.release, "package.json"),
        JSON.stringify({ name: "openclaw", version: f.record.version }),
      );
      break;
    case "lost custody":
      host.current.mockImplementation(() => {
        throw new Error("lost custody");
      });
      break;
    case "launcher":
      host.launchers.mockImplementation(() => {
        throw new Error("launcher");
      });
      break;
    case "start during admission":
      host.check.mockImplementation(() => {
        change({ attempts: 1 });
        return { ok: true };
      });
      break;
    case "start after fence":
      host.current.mockImplementation(() => {
        if (!fs.existsSync(f.launcher)) {
          change({ attempts: 1 });
        }
      });
      break;
  }
  const bytes = fs.readFileSync(f.trial, "utf8");
  await expect(f.repair()).rejects.toThrow();
  if (
    ["service inside releases", "foreign service", "retained restore", "leased trial"].includes(
      kind,
    )
  ) {
    expect(f.notify).not.toHaveBeenCalled();
  }
  expect(fs.readlinkSync(f.slot)).toBe(f.previous);
  if (kind.startsWith("start ")) {
    expect(JSON.parse(fs.readFileSync(f.trial, "utf8")).attempts).toBe(1);
  } else {
    expect(fs.readFileSync(f.trial, "utf8")).toBe(bytes);
  }
  expect(fs.existsSync(f.launcher)).toBe(kind !== "start after fence");
});
