import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { maybeOfferUpdateBeforeDoctor } from "../../commands/doctor-update.js";
import type * as ServiceModule from "../../daemon/service.js";
import type * as LockProcessModule from "../../infra/gateway-lock-process.js";
import type * as LockModule from "../../infra/gateway-lock.js";
import type * as RetainedRuntimeModule from "../../infra/update-retained-runtime.js";
import { createUpdateRunRecordFixture } from "../../infra/update-run-record.test-support.js";
import type * as RecoveryAdmissionModule from "../../infra/update-run-recovery-admission.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import { createTempHomeEnv, type TempHomeEnv } from "../../test-utils/temp-home.js";
import type * as ReleaseCliModule from "../../update/cli.js";
import { checkUpdateInstallationSlot } from "../../update/installation-identity.js";
import { readTrial, resolvePrefix } from "../../update/store.js";
import { createCliTtyMock } from "../test-runtime-capture.js";
import type * as SharedModule from "./shared.js";
import type * as AdmissionModule from "./update-command-admission-report.js";
import type * as AdmittedModule from "./update-command-admitted.js";
import type * as ConfigModule from "./update-command-config.js";
import type * as EngineModule from "./update-command-database-engine.js";
import type * as ImmutableModule from "./update-command-immutable.js";
import type * as InitializationModule from "./update-command-initialization.js";
import type * as ActivationModule from "./update-command-package-activation.js";
import type * as RunModule from "./update-command-run.js";
import { updateCommand } from "./update-command.js";

const facts = vi.hoisted(() => ({
  root: "",
  serviceRoot: "",
  serviceStateDir: "",
  liveRoot: "",
  opaque: false,
  pid: 123,
  gateway: true,
  node: false,
  unreadable: false,
  kind: "package" as "git" | "package",
  storedChannel: "stable",
}));
const release = vi.hoisted(() =>
  vi.fn<typeof ReleaseCliModule.runReleaseUpdateCli>(async () => undefined),
);
const legacy = vi.hoisted(() => vi.fn(async () => {}));

// Routing owns these decisions; external preparation and activation do no work in this fixture.
vi.mock("../../update/cli.js", async (original) => ({
  ...(await original<typeof ReleaseCliModule>()),
  runReleaseUpdateCli: release,
}));
vi.mock("../../daemon/service.js", async (original) => ({
  ...(await original<typeof ServiceModule>()),
  resolveGatewayService: (kind?: string) => ({
    hasInstalledDefinition: async () => (kind === "node" ? facts.node : facts.gateway),
    readCommand: async () => {
      if (facts.unreadable) {
        throw new Error("service inspection unavailable");
      }
      return facts.gateway || kind === "node"
        ? {
            programArguments: [
              process.execPath,
              path.join(facts.serviceRoot || facts.root, "dist/index.js"),
              kind === "node" ? "node" : "gateway",
            ],
            ...(facts.serviceStateDir
              ? { environment: { OPENCLAW_STATE_DIR: facts.serviceStateDir } }
              : {}),
          }
        : null;
    },
  }),
}));
vi.mock("../../infra/gateway-lock.js", async (original) => ({
  ...(await original<typeof LockModule>()),
  readActiveGatewayLockIdentity: async () =>
    facts.liveRoot ? { pid: facts.pid, port: 18789 } : undefined,
}));
vi.mock("../../infra/gateway-lock-process.js", async (original) => ({
  ...(await original<typeof LockProcessModule>()),
  readGatewayLockProcessCmdline: () =>
    facts.opaque
      ? ["openclaw-gateway"]
      : [process.execPath, path.join(facts.liveRoot, "dist/index.js"), "gateway"],
}));
vi.mock("../../infra/update-retained-runtime.js", async (original) => ({
  ...(await original<typeof RetainedRuntimeModule>()),
  withRetainedUpdateRuntime: async (_url: string, run: () => Promise<unknown>) => run(),
}));
vi.mock("./update-command-immutable.js", async (original) => ({
  ...(await original<typeof ImmutableModule>()),
  tryRunImmutableUpdateCommand: async () => false,
}));
vi.mock("../../infra/update-run-recovery-admission.js", async (original) => ({
  ...(await original<typeof RecoveryAdmissionModule>()),
  assertUpdateRecoveryAdmission: async () => {},
}));
vi.mock("./update-command-run.js", async (original) => ({
  ...(await original<typeof RunModule>()),
  prepareUpdateCommand: async (opts: { channel?: string; restart?: boolean }) => ({
    discoveredRoot: facts.root,
    installKind: facts.kind,
    requestedChannel: opts.channel ?? null,
    shouldRestart: opts.restart !== false,
    timeoutMs: 5_000,
  }),
  resolveUpdateCommandAdmissionRoot: () => facts.root,
  resolveUpdateCommandAdmissionEnv: async () => process.env,
}));
vi.mock("./update-command-config.js", async (original) => ({
  ...(await original<typeof ConfigModule>()),
  readUpdateChannelConfig: async () => ({ storedChannel: facts.storedChannel }),
}));
vi.mock("./update-command-admission-report.js", async (original) => ({
  ...(await original<typeof AdmissionModule>()),
  withUpdateAdmissionReporting: async (_opts: unknown, run: () => Promise<unknown>) => run(),
}));
vi.mock("./shared.js", async (original) => ({
  ...(await original<typeof SharedModule>()),
  assertGlobalUpdateOwner: async () => {},
  assertMacosGitForUnownedCheckout: async () => {},
}));
vi.mock("./update-command-database-engine.js", async (original) => ({
  ...(await original<typeof EngineModule>()),
  withUpdateDatabaseEngine: async (
    _env: unknown,
    run: (readable: boolean, malformed: boolean) => Promise<unknown>,
  ) => run(true, false),
}));
vi.mock("./update-command-package-activation.js", async (original) => ({
  ...(await original<typeof ActivationModule>()),
  assertUpdatePackageActivationAdmission: () => {},
}));
vi.mock("./update-command-initialization.js", async (original) => ({
  ...(await original<typeof InitializationModule>()),
  updateStateNeedsInitialization: async () => false,
}));
vi.mock("./update-command-admitted.js", async (original) => ({
  ...(await original<typeof AdmittedModule>()),
  runAdmittedUpdate: legacy,
}));

let home: TempHomeEnv;
async function packageAt(root: string) {
  await fs.mkdir(path.join(root, "dist"), { recursive: true });
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: "openclaw", version: "1.0.0" }),
  );
  await fs.writeFile(path.join(root, "dist/index.js"), "");
}
beforeEach(async () => {
  home = await createTempHomeEnv("update-release-owner-");
  facts.root = path.join(home.home, "package");
  facts.serviceRoot = facts.serviceStateDir = facts.liveRoot = "";
  facts.opaque = false;
  facts.pid = 123;
  facts.gateway = true;
  facts.node = facts.unreadable = false;
  facts.kind = "package";
  facts.storedChannel = "stable";
  await packageAt(facts.root);
  release.mockClear();
  legacy.mockClear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await home.restore();
});
it("resumes an accepted managed Git update in the selected CLI, preserving profile, arguments and exit status", async () => {
  facts.kind = "git";
  await runCommandWithTimeout(["git", "init", facts.root], { timeoutMs: 10_000 });
  vi.stubEnv("OPENCLAW_PROFILE", "doctor-repro");
  vi.stubEnv("OPENCLAW_NO_AUTO_UPDATE", undefined);
  vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", undefined);
  const receipt = path.join(home.home, "child.json");
  const launcher = path.join(resolvePrefix(), "openclaw-launcher.mjs");
  await fs.mkdir(path.dirname(launcher), { recursive: true });
  await fs.writeFile(
    launcher,
    [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(` +
        JSON.stringify(receipt) +
        `, JSON.stringify({ args: process.argv.slice(2), profile: process.env.OPENCLAW_PROFILE, state: process.env.OPENCLAW_STATE_DIR, noAutoUpdate: process.env.OPENCLAW_NO_AUTO_UPDATE, updateInProgress: process.env.OPENCLAW_UPDATE_IN_PROGRESS }));`,
      "process.exitCode = 17;",
    ].join("\n"),
  );
  const args = ["--profile", "doctor-repro", "doctor", "--deep"];
  const tty = createCliTtyMock([process.stdin]);
  const argv = process.argv;
  const exitCode = process.exitCode;
  try {
    tty.set(true);
    process.argv = [process.execPath, path.join(facts.root, "openclaw.mjs"), ...args];
    release.mockResolvedValueOnce(
      createUpdateRunRecordFixture("doctor-release", { status: "succeeded" }),
    );
    const confirm = vi.fn(async () => true);
    await expect(
      maybeOfferUpdateBeforeDoctor({
        options: { deep: true },
        root: facts.root,
        confirm,
        outro: vi.fn(),
      }),
    ).resolves.toBe(true);
    expect(confirm).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(17);
    expect(JSON.parse(await fs.readFile(receipt, "utf8"))).toEqual({
      args,
      profile: "doctor-repro",
      state: process.env.OPENCLAW_STATE_DIR,
      noAutoUpdate: "1",
    });
    expect(process.env.OPENCLAW_NO_AUTO_UPDATE).toBeUndefined();
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    tty.restore();
    vi.unstubAllEnvs();
  }
});

const options = () => ({ run: { runId: "routing-test", env: process.env } });
async function converted(relativeSlot = "openclaw") {
  const prefix = resolvePrefix();
  const selected = path.join(prefix, "releases", "selected", relativeSlot);
  await packageAt(selected);
  const slot = path.join(prefix, relativeSlot);
  await fs.mkdir(path.dirname(slot), { recursive: true });
  await fs.symlink(selected, slot, "junction");
}

it.each([[{ tag: "main" }, "package", "openclaw"]] as const)(
  "refuses a converted installation's mutating route %j (%s, %s)",
  async (opts, kind, slot) => {
    facts.kind = kind;
    await converted(slot);
    expect(await readTrial()).toBeNull();
    await expect(updateCommand({ ...options(), ...opts })).rejects.toThrow("resident launcher");
    expect(legacy).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  },
);

it.each(["stable", "beta"] as const)(
  "switches Git to the %s package release without the in-place installer",
  async (channel) => {
    facts.kind = "git";
    for (const resident of [false, true]) {
      if (resident) {
        await converted("lib/node_modules/openclaw");
      }
      await updateCommand({ ...options(), channel, tag: "./openclaw.tgz", restart: false });
      expect(release).toHaveBeenLastCalledWith(
        expect.objectContaining({ channel, tag: expect.any(String), restart: false }),
      );
      expect(legacy).not.toHaveBeenCalled();
    }
  },
);

it("uses the first-switch preparer for requested or saved dev, but not for a one-run package tag", async () => {
  facts.storedChannel = "dev";
  const ref = "a".repeat(40);
  vi.stubEnv("OPENCLAW_UPDATE_DEV_TARGET_REF", ref);
  try {
    const intent = expect.objectContaining({ devTarget: { mode: "detached", ref } });
    await updateCommand({ ...options(), restart: false });
    expect(release).toHaveBeenLastCalledWith(
      expect.objectContaining({
        channel: undefined,
        storedChannel: "dev",
        restart: false,
        runningRoot: facts.root,
        firstDevSwitch: intent,
      }),
    );
    await updateCommand({ ...options(), tag: "1.2.3" });
    expect(release).toHaveBeenLastCalledWith(
      expect.objectContaining({ tag: "1.2.3", firstDevSwitch: undefined }),
    );
    await updateCommand({ ...options(), tag: "1.2.3", channel: "dev" });
    expect(release).toHaveBeenLastCalledWith(
      expect.objectContaining({ tag: undefined, channel: "dev", firstDevSwitch: intent }),
    );
    expect(legacy).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["package", "git"] as const)(
  "routes an unconverted node-only %s installation through its owner",
  async (kind) => {
    facts.kind = kind;
    facts.gateway = false;
    facts.node = true;
    const sha = "a".repeat(40);
    await updateCommand({ ...options(), ...(kind === "git" ? { sha } : {}) });
    if (kind === "git") {
      expect(release).toHaveBeenCalledWith(expect.objectContaining({ sha }));
      expect(legacy).not.toHaveBeenCalled();
    } else {
      expect(legacy).toHaveBeenCalledOnce();
      expect(release).not.toHaveBeenCalled();
    }
    await expect(fs.stat(resolvePrefix())).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each(["1.2.3", "beta", "./openclaw.tgz", "npm:openclaw@1.2.3"])(
  "keeps documented package target %s on its release owner",
  async (tag) => {
    await updateCommand({ ...options(), tag, restart: false });
    expect(release).toHaveBeenCalledWith(
      expect.objectContaining({ restart: false, tag: expect.any(String) }),
    );
    expect(legacy).not.toHaveBeenCalled();
  },
);

it("does not redirect an implicit Git update because a package channel was saved", async () => {
  facts.kind = "git";
  await updateCommand(options());
  expect(release).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});

it.each(["service", "foreground"])(
  "refuses a second root before first conversion (%s)",
  async (owner) => {
    const other = path.join(home.home, "owner");
    await packageAt(other);
    facts.gateway = owner === "service";
    if (owner === "service") {
      facts.serviceRoot = other;
    } else {
      facts.liveRoot = other;
    }
    await expect(checkUpdateInstallationSlot(facts.root)).rejects.toThrow(
      "not the invoking installation",
    );
    await expect(fs.stat(resolvePrefix())).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each(["missing", "existing"])(
  "ignores a service unit that serves another state directory (%s)",
  async (state) => {
    const other = path.join(home.home, "owner");
    await packageAt(other);
    facts.serviceRoot = other;
    facts.serviceStateDir = path.join(home.home, "owner-state");
    facts.liveRoot = facts.root;
    const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(home.home, "custom-state") };
    if (state === "existing") {
      await fs.mkdir(facts.serviceStateDir);
      await fs.mkdir(env.OPENCLAW_STATE_DIR);
    }
    await expect(checkUpdateInstallationSlot(facts.root, env)).resolves.toBeUndefined();
  },
);

it.each(["shared", "other device", "unknown inode"] as const)(
  "checks the stopped service's directory identity before first conversion (%s)",
  async (identity) => {
    const homeReal = await fs.realpath(home.home);
    const other = path.join(homeReal, "owner");
    await packageAt(other);
    const stateDir = path.join(homeReal, "caller-state");
    facts.serviceRoot = other;
    facts.serviceStateDir = path.join(homeReal, "service-state");
    await fs.mkdir(stateDir);
    await fs.mkdir(facts.serviceStateDir);

    // Keep distinct real paths; only their directory metadata models a shared mount.
    const stat = fs.stat;
    vi.spyOn(fs, "stat").mockImplementation(async (pathname, statOptions) => {
      const result = await stat(pathname, statOptions);
      if (
        result !== undefined &&
        statOptions?.bigint &&
        (pathname === stateDir || pathname === facts.serviceStateDir)
      ) {
        Object.assign(result, {
          dev: identity === "other device" && pathname === stateDir ? 18n : 17n,
          ino: identity === "unknown inode" ? 0n : 23n,
        });
      }
      return result;
    });
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const check = checkUpdateInstallationSlot(facts.root, env);
    if (identity === "shared") {
      await expect(check).rejects.toThrow(
        `installation at ${other}, not the invoking installation`,
      );
    } else {
      await expect(check).resolves.toBeUndefined();
    }
  },
);

it("still refuses a foreign root when the unit serves the same state directory", async () => {
  const other = path.join(home.home, "owner");
  await packageAt(other);
  const stateDir = path.join(home.home, "custom-state");
  facts.serviceRoot = other;
  facts.serviceStateDir = stateDir;
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  await expect(checkUpdateInstallationSlot(facts.root, env)).rejects.toThrow(
    "not the invoking installation",
  );
});

it("does not turn unreadable service inspection into a new installation refusal", async () => {
  facts.unreadable = true;
  await expect(checkUpdateInstallationSlot(facts.root)).resolves.toBeUndefined();
});

it("refuses an opaque live foreground owner without inventing an installation root", async () => {
  facts.gateway = false;
  facts.liveRoot = facts.root;
  facts.opaque = true;
  await expect(checkUpdateInstallationSlot(facts.root)).rejects.toMatchObject({
    name: "UnverifiedForegroundUpdateOwnerError",
    message: expect.stringMatching(/Control UI.*operator access.*stop the Gateway/u),
  });
  await expect(fs.stat(resolvePrefix())).rejects.toMatchObject({ code: "ENOENT" });
});

it("lets the Gateway identify its own argv even when its OS title has no root", async () => {
  facts.gateway = false;
  facts.liveRoot = facts.root;
  facts.opaque = true;
  facts.pid = process.pid;
  const argv = process.argv;
  process.argv = [process.execPath, path.join(facts.root, "dist/index.js"), "gateway"];
  try {
    await expect(checkUpdateInstallationSlot(facts.root)).resolves.toBeUndefined();
  } finally {
    process.argv = argv;
  }
});
