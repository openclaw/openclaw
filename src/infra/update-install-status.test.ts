import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveGatewayStartupTiming } from "../commands/gateway-startup-timing.js";
import { CommandProcessCleanupError, recordCommandProcessFailure } from "../process/exec-result.js";
import { createDeferredCore } from "../shared/deferred.js";
import { ownImmutableFixture } from "./package-update-activation-fixtures.test-support.js";
import {
  prepareStartupUpdateInstall,
  resolveStartupInstallStatus,
} from "./update-install-status.js";

const mocks = vi.hoisted(() => ({
  root: vi.fn(),
  git: vi.fn<typeof import("./git-exec.js").executeGitCommand>(),
}));
vi.mock("./openclaw-root.js", () => ({ resolveOpenClawPackageRoot: mocks.root }));
vi.mock("./restart-sentinel.js", () => ({ readVerifiedGitUpdateReceipt: async () => null }));
vi.mock("./git-exec.js", async (original) => ({
  ...(await original<typeof import("./git-exec.js")>()),
  executeGitCommand: mocks.git,
}));

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it.each(["root", "current", "release"] as const)(
  "initializes an externally managed immutable %s without taking update ownership",
  async (spelling) => {
    const root = await fs.realpath(dirs.make("openclaw-update-external-immutable-"));
    const sha = "a".repeat(40);
    const release = path.join(root, "releases", sha);
    await fs.mkdir(release, { recursive: true, mode: 0o755 });
    await fs.mkdir(path.join(release, ".git"));
    await fs.symlink(`releases/${sha}`, path.join(root, "current"));
    ownImmutableFixture(root, true);
    mocks.root.mockResolvedValue(
      spelling === "root" ? root : spelling === "current" ? path.join(root, "current") : release,
    );
    const signal = new AbortController().signal;

    const prepared = await prepareStartupUpdateInstall(
      () => resolveStartupInstallStatus(false, signal),
      "dev",
      signal,
    );

    expect(prepared.installStatus.status).toMatchObject({
      installKind: "host",
      installOwner: { owner: "immutable-deployer" },
      packageManager: "unknown",
    });
    expect(prepared.installStatus.status.error).toBeUndefined();
    expect(prepared.readOnlySchedule).toEqual({ channel: "dev", autoEnabled: false });
    expect(mocks.git).not.toHaveBeenCalled();
    expect((await fs.readdir(root)).toSorted()).toEqual(["current", "releases"]);
    expect(await fs.readlink(path.join(root, "current"))).toBe(`releases/${sha}`);
  },
);

it.each(["recover", "exhaust", "abort"] as const)(
  "settles a startup Git probe after a timeout (%s)",
  async (outcome) => {
    const root = dirs.make("openclaw-update-init-");
    await fs.mkdir(path.join(root, ".git"));
    await fs.writeFile(
      path.join(root, "package.json"),
      '{"name":"openclaw","packageManager":"pnpm@10.0.0"}',
    );
    mocks.root.mockResolvedValue(root);
    const firstProbe = createDeferredCore();
    let attempts = 0;
    mocks.git.mockImplementation(async (_root, args, options) => {
      const ownership = args.includes("--show-toplevel");
      if (ownership) {
        attempts++;
      }
      const timeout = ownership && (attempts === 1 || outcome === "exhaust");
      if (timeout) {
        firstProbe.resolve();
      }
      return {
        code: timeout ? null : 0,
        stdout: ownership ? root : "",
        stderr: "",
        signal: timeout ? "SIGTERM" : null,
        killed: timeout,
        termination: timeout ? "timeout" : "exit",
        timeoutMs: options?.timeoutMs ?? 0,
      };
    });
    vi.useFakeTimers();
    const controller = new AbortController();
    const pending = resolveStartupInstallStatus(false, controller.signal);
    const settled = pending.catch((error: unknown) => error);
    await firstProbe.promise;
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);
    if (outcome === "abort") {
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(attempts).toBe(1);
    } else {
      await vi.advanceTimersByTimeAsync(1_000);
      const { status } = await pending;
      expect(attempts).toBe(2);
      if (outcome === "recover") {
        expect(status.installKind).toBe("git");
        expect(status.error).toBeUndefined();
      } else {
        expect(status).toMatchObject({
          installKind: "unknown",
          error: { status: "failed", timeoutMs: resolveGatewayStartupTiming().deadlineMs },
        });
      }
    }
    await settled;
  },
);

it.each(["cleanup", "signal"] as const)(
  "propagates late %s failure instead of retrying an earlier timed-out observation",
  async (kind) => {
    const root = dirs.make("openclaw-update-control-");
    await fs.mkdir(path.join(root, ".git"));
    await fs.writeFile(
      path.join(root, "package.json"),
      '{"name":"openclaw","packageManager":"pnpm@10.0.0"}',
    );
    mocks.root.mockResolvedValue(root);
    const timedOut = createDeferredCore<void>();
    const failure =
      kind === "cleanup"
        ? new CommandProcessCleanupError()
        : recordCommandProcessFailure(new Error("native signal"), {
            code: 143,
            termination: "signal",
            cleanup: "normal",
          });
    let ownershipReads = 0;
    mocks.git.mockImplementation(async (_root, args, options) => {
      if (args.includes("--show-toplevel")) {
        ownershipReads++;
      }
      if (args.includes("describe")) {
        timedOut.resolve();
        return {
          code: 124,
          stdout: "",
          stderr: "",
          signal: "SIGTERM",
          killed: true,
          termination: "timeout",
          timeoutMs: options?.timeoutMs ?? 0,
        };
      }
      if (args.includes("--abbrev-ref")) {
        await timedOut.promise;
        throw failure;
      }
      return {
        code: 0,
        stdout: args.includes("--show-toplevel") ? root : "",
        stderr: "",
        signal: null,
        killed: false,
        termination: "exit",
        timeoutMs: options?.timeoutMs ?? 0,
      };
    });
    await expect(resolveStartupInstallStatus(false, new AbortController().signal)).rejects.toBe(
      failure,
    );
    expect(ownershipReads).toBe(1);
  },
);

it("keeps available Git identity when an ordinary tag observation is unavailable", async () => {
  const root = dirs.make("openclaw-update-partial-");
  await fs.mkdir(path.join(root, ".git"));
  await fs.writeFile(
    path.join(root, "package.json"),
    '{"name":"openclaw","packageManager":"pnpm@10.0.0"}',
  );
  mocks.root.mockResolvedValue(root);
  mocks.git.mockImplementation(async (_root, args, options) => {
    if (args.includes("describe")) {
      throw new Error("no tag");
    }
    return {
      code: 0,
      stdout: args.includes("--show-toplevel") ? root : args.includes("--abbrev-ref") ? "main" : "",
      stderr: "",
      signal: null,
      killed: false,
      termination: "exit",
      timeoutMs: options?.timeoutMs ?? 0,
    };
  });
  const observed = await resolveStartupInstallStatus(false, new AbortController().signal);
  expect(observed.status.git).toMatchObject({ branch: "main", tag: null });
  expect(observed.status.error).toBeUndefined();
});
