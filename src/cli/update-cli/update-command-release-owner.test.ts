import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { git } from "../../agents/worktrees/git-fixture.test-support.js";
import { maybeOfferUpdateBeforeDoctor } from "../../commands/doctor-update.js";
import type * as ServiceModule from "../../daemon/service.js";
import type * as LockProcessModule from "../../infra/gateway-lock-process.js";
import type * as LockModule from "../../infra/gateway-lock.js";
import type * as RetainedRuntimeModule from "../../infra/update-retained-runtime.js";
import type * as RecoveryAdmissionModule from "../../infra/update-run-recovery-admission.js";
import type { UpdateRunResult } from "../../infra/update-run-result.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import { createTempHomeEnv, type TempHomeEnv } from "../../test-utils/temp-home.js";
import type * as ReleaseCliModule from "../../update/cli.js";
import {
  checkUpdateInstallationSlot,
  readGitPinInstallation,
} from "../../update/installation-identity.js";
import { readTrial, resolvePrefix } from "../../update/store.js";
import * as gatewayProbe from "../daemon-cli/restart-health-probe.js";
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

it.each([
  ["v2026.12.7", "v2026.12.7"],
  ["latest", undefined],
  ["openclaw@latest", undefined],
  ["_next", undefined],
  ["2026.12.7.tgz", undefined],
])("passes only exact release pins to the Git updater (%s)", async (tag, expected) => {
  facts.kind = "git";
  await updateCommand({ ...options(), tag });
  expect(release).toHaveBeenCalledWith(expect.objectContaining({ gitTag: expected }));
});

it.each([
  "v2026.13.7",
  "v2026x12.7",
  "v2026.12.7#",
  "v206.12.7",
  "vv2026.12.7",
  "^2026.12.7",
  "~2026.12.7",
  "refs/tags/v2026.12.7",
  "abcdef0123456789abcdef0123456789abcdef01",
  "b63f2a870855",
  "HEAD~1",
  "main..stable",
])("rejects malformed Git release %s before updating the channel", async (tag) => {
  facts.kind = "git";
  await expect(updateCommand({ ...options(), tag })).rejects.toThrow(tag);
  expect(release).not.toHaveBeenCalled();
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

it("reads the live Git worktree's version only for pins and preserves an unreadable result", async () => {
  await git(facts.root, "init", "--quiet");
  facts.gateway = false;
  facts.liveRoot = facts.root;
  await fs.writeFile(
    path.join(facts.root, "dist/build-info.json"),
    JSON.stringify({ version: "2026.12.10" }),
  );
  const probe = vi
    .spyOn(gatewayProbe, "confirmGatewayReachable")
    .mockRejectedValue(new Error("Gateway unavailable"));
  await checkUpdateInstallationSlot(facts.root);
  expect(probe).not.toHaveBeenCalled();
  await expect(readGitPinInstallation(facts.root)).resolves.toMatchObject({ version: null });
});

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

it("forwards onResult to the managed Git release owner and hands off Doctor on completion", async () => {
  facts.kind = "git";
  const onResult = vi.fn();
  await updateCommand({ ...options(), onResult });
  expect(release).toHaveBeenCalledWith(expect.objectContaining({ onResult }));
  expect(legacy).not.toHaveBeenCalled();

  await runCommandWithTimeout(["git", "init", facts.root], { timeoutMs: 10_000 });
  const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  try {
    const cases: Array<{
      name: string;
      result: UpdateRunResult;
      handled: boolean;
      outro?: string;
    }> = [
      {
        name: "succeeded",
        result: { status: "ok", mode: "git", root: facts.root, steps: [], durationMs: 10 },
        handled: true,
        outro:
          "OpenClaw updated, and Doctor hasn’t checked this install. Run `openclaw doctor` again.",
      },
      {
        name: "still-starting",
        result: {
          status: "skipped",
          mode: "git",
          root: facts.root,
          reason: "still-starting",
          steps: [],
          durationMs: 10,
        },
        handled: true,
        outro:
          "OpenClaw installed; Gateway readiness remains unverified. Keep recovery backups and check `openclaw gateway status --deep`.",
      },
      {
        name: "already-current",
        result: {
          status: "skipped",
          mode: "git",
          root: facts.root,
          reason: "already-current",
          steps: [],
          durationMs: 10,
        },
        handled: false,
      },
      {
        name: "failed",
        result: {
          status: "error",
          mode: "git",
          root: facts.root,
          reason: "build-failed",
          steps: [],
          durationMs: 10,
        },
        handled: false,
      },
    ];
    for (const tc of cases) {
      release.mockImplementationOnce(async (opts: unknown) => {
        (opts as { onResult?: (result: UpdateRunResult) => void }).onResult?.(tc.result);
      });
      const outro = vi.fn();
      const handled = await maybeOfferUpdateBeforeDoctor({
        options: {},
        root: facts.root,
        confirm: async () => true,
        outro,
      });
      expect(handled, tc.name).toBe(tc.handled);
      if (tc.outro) {
        expect(outro, tc.name).toHaveBeenCalledWith(tc.outro);
      } else {
        expect(outro, tc.name).not.toHaveBeenCalled();
      }
    }
  } finally {
    if (tty) {
      Object.defineProperty(process.stdin, "isTTY", tty);
    } else {
      delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  }
});
