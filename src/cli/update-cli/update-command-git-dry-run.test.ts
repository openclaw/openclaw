import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createTestConfigSnapshot } from "../../commands/test-runtime-config-helpers.js";
import * as managedGatewayBindings from "../../daemon/managed-gateway-bindings.js";
import * as gatewayService from "../../daemon/service.js";
import { createMockGatewayService } from "../../daemon/service.test-helpers.js";
import { createUpdatePreflightFailure } from "../../infra/update-preflight-details.js";
import * as processExec from "../../process/exec.js";
import { defaultRuntime } from "../../runtime.js";
import { createCommandResult } from "../../test-utils/npm-spec-install-test-helpers.js";
import * as installationIdentity from "../../update/installation-identity.js";
import * as updateStore from "../../update/store.js";
import { resolveTarget } from "../../update/target.js";
import * as databaseContexts from "./update-command-database-context.js";
import { inspectGitDryRunTargetSchemaVersions } from "./update-command-git.js";
import { preflightUpdateCommandSchemas, previewUpdateCommand } from "./update-command-schema.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

function commitFile(root: string, file: string, content: string) {
  fs.writeFileSync(path.join(root, file), content);
  git(root, "add", file);
  git(root, "commit", "-m", file);
}

function createGitFixture(base: string, options: { partial?: boolean } = {}) {
  const remote = path.join(base, "remote.git");
  const source = path.join(base, "source");
  const checkout = path.join(base, "checkout");
  fs.mkdirSync(source);
  git(base, "init", "--bare", "--initial-branch=main", remote);
  git(remote, "config", "uploadpack.allowFilter", "true");
  git(source, "init", "--initial-branch=main");
  git(source, "config", "user.name", "OpenClaw Test");
  git(source, "config", "user.email", "openclaw@example.com");
  commitFile(source, "package.json", JSON.stringify({ name: "openclaw", version: "2026.9.1" }));
  git(source, "remote", "add", "origin", remote);
  git(source, "push", "--set-upstream", "origin", "main");
  git(
    base,
    "clone",
    ...(options.partial ? ["--filter=blob:none", "--no-checkout", `file://${remote}`] : [remote]),
    checkout,
  );
  return { checkout, source };
}

async function inspectFailure(root: string): Promise<{ code: string; message: string }> {
  const result = await inspectGitDryRunTargetSchemaVersions({
    root,
    timeoutMs: 5000,
    channel: "dev",
  });
  expect(result.metadataUnreadable).toBeDefined();
  const failureCode = "failureCode" in result ? result.failureCode : "target-git-metadata";
  const code = failureCode ?? "target-git-metadata";
  return {
    code,
    message: createUpdatePreflightFailure(code, result.metadataUnreadable).message,
  };
}

it("previews and selects the published Git tag, even when main has advanced", async () => {
  const { checkout, source } = createGitFixture(tempDirs.make("update-git-pin-"));
  const tag = "v2026.9.1";
  const sha = git(source, "rev-parse", "HEAD");
  git(source, "tag", "-a", tag, "-m", "release");
  commitFile(
    source,
    "package.json",
    JSON.stringify({ version: "2026.9.2", engines: { node: ">=26" } }),
  );
  git(source, "push", "origin", "main", `refs/tags/${tag}`);
  git(checkout, "fetch", "--no-tags", "origin");
  const linked = path.join(path.dirname(checkout), "invoking");
  const localTag = git(checkout, "rev-parse", "origin/main");
  git(checkout, "tag", tag, localTag);
  git(checkout, "remote", "add", "alternate", checkout);
  git(checkout, "config", "extensions.worktreeConfig", "true");
  git(checkout, "worktree", "add", "--detach", linked);
  git(linked, "config", "--worktree", "branch.main.remote", "alternate");
  const target = { kind: "git", checkout: linked, tag, channel: "dev" } as const;
  await expect(
    inspectGitDryRunTargetSchemaVersions({
      root: linked,
      channel: "dev",
      releaseTag: tag,
      timeoutMs: 5000,
    }),
  ).resolves.toMatchObject({ sha, nodeEngine: null });
  await expect(resolveTarget(target)).resolves.toMatchObject({ sha, version: "2026.9.1" });
  expect(git(checkout, "rev-parse", `refs/tags/${tag}`)).toBe(localTag);
  git(checkout, "tag", "-d", tag);
  await resolveTarget(target);
  expect(git(linked, "describe", "--tags", "--exact-match")).toBe(tag);
  git(source, "push", "origin", `:refs/tags/${tag}`);
  await expect(resolveTarget(target)).rejects.toThrow(tag);
});

it.each([
  { current: true, unknownServing: false },
  { current: false, unknownServing: false },
  { current: false, unknownServing: true },
  { current: true, phase: "pending" },
  { current: true, phase: "rolled-back" },
  { current: true, phase: "committed" },
  { current: false, phase: "trial" },
  { current: false, phase: "restoring" },
  { current: false, phase: "trial", json: false },
  { current: false, phase: "restoring", json: false },
  { current: false, phase: "rolled-back", rollback: true, retry: true },
  { current: false, phase: "rolled-back", rollback: true, retry: true, resolvedSibling: true },
  { current: false, phase: "rolled-back", rollback: true, retry: true, siblingLive: false },
  { current: true, phase: "rolled-back", rollback: true },
  { current: false, unselected: true },
  { current: false, phase: "pending", refusal: "release-selection-mismatch" },
  { current: false, refusal: "installation-mismatch" },
  { current: false, phase: "pending", selectionFault: "missing-both" },
  { current: false, phase: "pending", selectionFault: "missing-slot" },
  { current: false, selectionFault: "io-error" },
] as const)(
  "previews a managed Git tag or commit with shared consumers (%j)",
  async ({
    current,
    unknownServing = false,
    phase,
    json = true,
    rollback = false,
    retry = false,
    siblingLive = true,
    resolvedSibling = false,
    unselected = false,
    refusal,
    selectionFault,
  }: {
    current: boolean;
    unknownServing?: boolean;
    phase?: updateStore.Trial["phase"];
    json?: boolean;
    rollback?: boolean;
    retry?: boolean;
    siblingLive?: boolean;
    resolvedSibling?: boolean;
    unselected?: boolean;
    refusal?: "release-selection-mismatch" | "installation-mismatch";
    selectionFault?: "missing-both" | "missing-slot" | "io-error";
  }) => {
    const home = tempDirs.make("git-sibling-preview-");
    const { checkout, source } = createGitFixture(home);
    const servingSha = git(checkout, "rev-parse", "HEAD");
    git(source, "tag", "v2026.9.1");
    commitFile(source, "package.json", JSON.stringify({ name: "openclaw", version: "2026.9.2" }));
    git(source, "tag", "v2026.9.2");
    git(source, "push", "origin", "main", "--tags");
    git(checkout, "fetch", "origin", "--tags");
    vi.stubEnv("OPENCLAW_HOME", home);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, "state"));
    const prefix = updateStore.resolvePrefix();
    const serving = rollback
      ? path.join(home, "restored")
      : path.join(prefix, "releases", "serving", "openclaw");
    fs.mkdirSync(path.dirname(serving), { recursive: true });
    git(checkout, "worktree", "add", "--detach", serving, servingSha);
    fs.mkdirSync(path.join(serving, "dist"));
    fs.writeFileSync(
      path.join(serving, "dist", "build-info.json"),
      JSON.stringify({ commit: servingSha }),
    );
    fs.writeFileSync(path.join(serving, "openclaw.mjs"), "");
    fs.mkdirSync(path.join(prefix, "releases"), { recursive: true });
    const launcher = path.join(prefix, "openclaw-launcher.mjs");
    if (rollback) {
      fs.writeFileSync(launcher, "existing resident launcher\n");
      fs.writeFileSync(path.join(serving, ".openclaw-launcher"), `${launcher}\n`);
      git(checkout, "checkout", "--detach", "v2026.9.2");
    }
    const launcherBytes = rollback ? fs.readFileSync(launcher, "utf8") : undefined;
    if (!unselected) {
      await updateStore.switchLink(path.relative(prefix, serving), prefix);
    }
    const slot = path.join(prefix, "openclaw");
    if (refusal === "installation-mismatch") {
      const foreignHome = path.join(home, "foreign");
      fs.mkdirSync(foreignHome);
      const foreign = createGitFixture(foreignHome);
      const foreignRelease = path.join(prefix, "releases", "foreign", "openclaw");
      fs.mkdirSync(path.dirname(foreignRelease), { recursive: true });
      git(foreign.checkout, "worktree", "add", "--detach", foreignRelease);
      await updateStore.switchLink(path.relative(prefix, foreignRelease), prefix);
    }
    const active = phase === "trial" || phase === "restoring";
    if (phase) {
      const candidate = path.join(prefix, "releases", "candidate", "openclaw");
      fs.mkdirSync(path.dirname(candidate), { recursive: true });
      const candidateSha = git(checkout, "rev-parse", "v2026.9.2");
      git(checkout, "worktree", "add", "--detach", candidate, candidateSha);
      fs.mkdirSync(path.join(candidate, "dist"));
      fs.writeFileSync(
        path.join(candidate, "dist", "build-info.json"),
        JSON.stringify({ commit: candidateSha }),
      );
      fs.writeFileSync(path.join(candidate, "openclaw.mjs"), "");
      await updateStore.writeTrial(
        {
          v: 2,
          runId: "existing-trial",
          phase,
          previous: path.relative(
            prefix,
            selectionFault === "missing-both"
              ? path.join(prefix, "releases", "missing", "openclaw")
              : refusal === "release-selection-mismatch"
                ? candidate
                : serving,
          ),
          target: path.relative(prefix, candidate),
          version: "2026.9.2",
          createdAt: 1,
          attempts: selectionFault ? 0 : 1,
        },
        prefix,
      );
      if (active || phase === "committed") {
        await updateStore.switchLink(path.relative(prefix, candidate), prefix);
      }
    }
    const slotMissing =
      unselected || selectionFault === "missing-both" || selectionFault === "missing-slot";
    if (selectionFault === "missing-both" || selectionFault === "missing-slot") {
      fs.unlinkSync(slot);
    }
    if (refusal === "release-selection-mismatch") {
      const trial = (await updateStore.readTrial(prefix))!;
      expect(fs.realpathSync(path.resolve(prefix, trial.previous))).not.toBe(fs.realpathSync(slot));
    }
    const trialFile = path.join(prefix, "releases", ".trial");
    const trialBytes = phase ? fs.readFileSync(trialFile, "utf8") : undefined;
    const releases = fs.readdirSync(path.join(prefix, "releases"));
    const native = createMockGatewayService();
    vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue(native);
    const selection = slotMissing ? undefined : fs.readlinkSync(slot);
    const refs = git(checkout, "show-ref");
    vi.spyOn(databaseContexts, "inspectUpdateDatabaseContexts").mockResolvedValue({
      service: undefined,
      services: new Map(),
      managedEnv: undefined,
      contexts: [],
    });
    const sibling = {
      env: {
        HOME: home,
        OPENCLAW_PROFILE: "sibling",
        OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway-sibling",
      },
    };
    const discover = vi
      .spyOn(managedGatewayBindings, "discoverManagedGatewayBindings")
      .mockResolvedValue([sibling]);
    vi.spyOn(managedGatewayBindings, "readManagedGatewayBindingState").mockImplementation(
      async (binding) =>
        binding.env.OPENCLAW_PROFILE === "sibling"
          ? {
              env: sibling.env,
              installed: true,
              loadState: { status: "loaded" },
              running: siblingLive,
              command: {
                programArguments: [
                  process.execPath,
                  path.join(resolvedSibling ? serving : slot, "openclaw.mjs"),
                  "gateway",
                ],
                environment: sibling.env,
              },
              runtime: { status: siblingLive ? "running" : "stopped" },
            }
          : {
              env: binding.env,
              installed: false,
              loadState: { status: "not-loaded" },
              running: false,
              command: null,
            },
    );
    const staging = vi.spyOn(updateStore, "allocateStaging");
    const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    const selectedVersion = phase === "committed" ? "2026.9.2" : "2026.9.1";
    const tag =
      retry || refusal === "installation-mismatch"
        ? "dev"
        : current || unknownServing
          ? `v${selectedVersion}`
          : "v2026.9.2";
    const textOutput = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    if (unknownServing) {
      vi.spyOn(installationIdentity, "readGitPinInstallation").mockResolvedValue({
        root: fs.realpathSync(serving),
        version: null,
      });
    }
    const ioFailure =
      selectionFault === "io-error"
        ? Object.assign(new Error("fixture: unexpected read failure"), { code: "EACCES" })
        : undefined;
    if (ioFailure) {
      const lstat = fs.promises.lstat;
      vi.spyOn(fs.promises, "lstat").mockImplementation((...args) =>
        args[0] === slot ? Promise.reject(ioFailure) : lstat(...args),
      );
    }
    const previewRun = previewUpdateCommand({
      runId: "git-sibling-preview",
      opts: {
        dryRun: true,
        json,
        ...(retry
          ? { sha: servingSha, restart: false }
          : refusal === "installation-mismatch"
            ? {}
            : { tag }),
      },
      updateStepTimeoutMs: 10_000,
      target: {
        root:
          rollback || slotMissing || selectionFault || refusal === "installation-mismatch"
            ? checkout
            : slot,
        mode: "git",
        updateInstallKind: "git",
        switchToGit: false,
        switchToPackage: false,
        channel: "dev",
        storedChannel: "dev",
        tag,
        explicitTag: retry ? null : tag,
        currentVersion: "2026.9.1",
        targetVersion: null,
        packageAlreadyCurrent: false,
        downgradeRisk: false,
        refuseUpdate: async () => {
          throw new Error("Dry-run used execution refusal");
        },
        configSnapshot: createTestConfigSnapshot({}, {}, path.join(home, "openclaw.json")),
        configReadFailure: undefined,
        legacyConfigPlan: undefined,
        requestedChannel: null,
        fallbackToLatest: false,
        packageInstallSpec: null,
        packageInstallEnv: undefined,
        packageInstallTarget: undefined,
        packageTargetSchemaVersions: undefined,
        packageRuntimeTarget: undefined,
        managedServiceRootRedirect: null,
        managedServiceRoot: undefined,
        managedServiceNodeRunner: undefined,
        packageUpdateNodeRunner: undefined,
        devTarget: undefined,
      },
      prepared: {
        shouldRestart: !retry,
        installKind: "git",
        requestedChannel: null,
        controlPlaneUpdateSentinelMeta: null,
        packageActivationNotes: [],
        nodeSecurityWarning: undefined,
      },
    });
    if (ioFailure) {
      await expect(previewRun).rejects.toBe(ioFailure);
    } else {
      await previewRun;
    }
    const preview = output.mock.calls[0]?.[0] as {
      failures?: Array<{ reason: string }>;
      actions: string[];
      currentVersion: string | null;
    };
    if (retry) {
      expect(preview.actions).toContain(`Select Git commit ${servingSha}`);
    }
    const selectionRecovery =
      "See https://docs.openclaw.ai/install/updating/rollback-and-recovery#missing-or-inconsistent-release-selection for read-only checks and support steps.";
    if (selectionFault) {
      if (ioFailure) {
        expect(output).not.toHaveBeenCalled();
      } else {
        expect(output).toHaveBeenCalledOnce();
        expect(preview).toMatchObject({
          failures: [
            {
              reason: "release-selection-mismatch",
              message:
                selectionFault === "missing-both"
                  ? `The release trial has no valid selected release. ${selectionRecovery}`
                  : `The selected release changed while the update was starting. ${selectionRecovery}`,
            },
          ],
        });
      }
      expect(discover).not.toHaveBeenCalled();
    } else if (refusal) {
      expect(output).toHaveBeenCalledOnce();
      expect(preview).toMatchObject({
        failures: [
          {
            reason: refusal,
            message:
              refusal === "release-selection-mismatch"
                ? `The selected release disagrees with the trial. ${selectionRecovery}`
                : expect.stringContaining("not the invoking installation. Nothing changed."),
          },
        ],
      });
      expect(discover).not.toHaveBeenCalled();
    } else if (active) {
      if (json) {
        expect(preview).toMatchObject({
          failures: [
            {
              reason: "update-running",
              message:
                "Another update is switching releases. Wait for the Gateway to finish starting, then update again.",
            },
          ],
        });
      } else {
        const text = textOutput.mock.calls.flat().join("\n");
        expect(text).toContain("Update dry-run");
        expect(text).toContain("Another update is switching releases.");
        expect(text).not.toContain("Repair the release selection");
      }
      expect(discover).not.toHaveBeenCalled();
    } else if (current) {
      expect(preview.failures).toBeUndefined();
      expect(preview.currentVersion).toBe(selectedVersion);
      expect(preview.actions).toContain(
        `Core ${selectedVersion} is already current; check for plugin updates on the serving release`,
      );
      expect(preview.actions).toContain("Restart the running Gateway only if plugins change");
      expect(discover).not.toHaveBeenCalled();
    } else if (unselected || !siblingLive) {
      expect(preview.failures).toBeUndefined();
      expect(preview.actions.some((action) => action.includes("already current"))).toBe(false);
      if (unselected) {
        expect(discover).not.toHaveBeenCalled();
      }
    } else {
      expect(preview).toMatchObject({
        failures: [
          {
            reason: "runtime-artifact-publication",
            message: expect.stringContaining("openclaw-gateway-sibling"),
          },
        ],
      });
      if (unknownServing) {
        expect(preview.currentVersion).toBeNull();
      }
    }
    expect(staging).not.toHaveBeenCalled();
    if (slotMissing) {
      expect(fs.lstatSync(slot, { throwIfNoEntry: false })).toBeUndefined();
    } else {
      expect(fs.readlinkSync(slot)).toBe(selection);
    }
    if (rollback) {
      expect(fs.readFileSync(launcher, "utf8")).toBe(launcherBytes);
      expect(git(checkout, "rev-parse", "HEAD")).not.toBe(servingSha);
    }
    expect(git(checkout, "show-ref")).toBe(refs);
    expect(fs.readdirSync(path.join(prefix, "releases"))).toEqual(releases);
    if (phase) {
      expect(fs.readFileSync(trialFile, "utf8")).toBe(trialBytes);
    }
    for (const method of ["stage", "install", "uninstall", "start", "stop", "restart"] as const) {
      expect(native[method]).not.toHaveBeenCalled();
    }
  },
);

it("distinguishes a stale cached ref from an unreachable remote during a dry-run", async () => {
  const { checkout, source } = createGitFixture(tempDirs.make("update-git-dry-run-"));
  const cachedBefore = git(checkout, "rev-parse", "origin/main");
  commitFile(source, "next.txt", "next\n");
  git(source, "push", "origin", "main");

  const stale = await inspectFailure(checkout);
  expect(stale.message).toContain("cached origin/main differs from current remote origin/main");
  expect(stale.message).toContain("dry-run leaves local refs and objects unchanged");
  expect(stale.message).toContain("openclaw update will fetch and validate the selected target");
  expect(stale.message).not.toContain("Check Git remote access");
  expect(git(checkout, "rev-parse", "origin/main")).toBe(cachedBefore);

  git(checkout, "remote", "set-url", "origin", path.join(checkout, "missing.git"));
  const unreachable = await inspectFailure(checkout);
  expect(unreachable.message).toContain("Check Git remote access");
  expect(unreachable.message).toContain("could not inspect current remote target origin/main");
  expect(unreachable.message).not.toContain("cached origin/main");
});

it("recovers an incomplete remote advertisement without changing cached refs", async () => {
  const { checkout } = createGitFixture(tempDirs.make("update-git-dry-run-retry-"));
  const refsBefore = git(checkout, "show-ref");
  const actualRun = processExec.runCommandWithTimeout;
  let attempts = 0;
  const failed = Promise.withResolvers<void>();
  vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation((argv, options) => {
    if (argv.includes("ls-remote")) {
      attempts += 1;
      if (attempts === 1) {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        failed.resolve();
        return Promise.resolve(
          createCommandResult({
            code: 128,
            stderr: "fatal: transfer closed with 187 bytes remaining to read",
          }),
        );
      }
      vi.useRealTimers();
    }
    return actualRun(argv, options);
  });
  const pending = inspectGitDryRunTargetSchemaVersions({
    root: checkout,
    timeoutMs: 5_000,
    channel: "dev",
  });
  await failed.promise;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await pending).not.toHaveProperty("metadataUnreadable");
  expect(attempts).toBe(2);
  expect(git(checkout, "show-ref")).toBe(refsBefore);
});

it("explains when a dry-run cannot hydrate a promised target manifest", async () => {
  const { checkout } = createGitFixture(tempDirs.make("update-git-dry-run-partial-"), {
    partial: true,
  });
  const targetBefore = git(checkout, "rev-parse", "origin/main");

  const missingManifest = await inspectFailure(checkout);
  expect(missingManifest.code).toBe("target-git-cache-stale");
  expect(missingManifest.message).toContain("not fully available in the local checkout");
  expect(git(checkout, "rev-parse", "origin/main")).toBe(targetBefore);
});

it.each(["incompatible", "compatible", "uncached"] as const)(
  "reports the %s Git target Node requirement without updating the checkout",
  async (scenario) => {
    const { checkout, source } = createGitFixture(tempDirs.make("git-node-preview-"));
    const engine = scenario === "compatible" ? ">=24.0.0" : ">=999.0.0";
    commitFile(
      source,
      "package.json",
      JSON.stringify({ name: "openclaw", engines: { node: engine } }),
    );
    git(source, "push", "origin", "main");
    if (scenario !== "uncached") {
      git(checkout, "fetch", "origin");
    }
    const refs = git(checkout, "show-ref");
    const manifest = fs.readFileSync(path.join(checkout, "package.json"), "utf8");
    vi.spyOn(databaseContexts, "inspectUpdateDatabaseContexts").mockResolvedValue({
      service: undefined,
      services: new Map(),
      managedEnv: undefined,
      contexts: [],
    });
    const preview = await preflightUpdateCommandSchemas({
      root: checkout,
      updateInstallKind: "git",
      switchToGit: false,
      shouldRestart: false,
      updateStepTimeoutMs: 5000,
      managedServiceRootRedirect: null,
      channel: "dev",
      opts: { dryRun: true, json: true },
      refuseUpdate: async () => {
        throw new Error("preview attempted mutation");
      },
    });
    expect(preview?.preflightNotes.join("\n")).toContain(
      scenario === "uncached" ? "Node compatibility was not checked" : engine,
    );
    if (scenario === "incompatible") {
      expect(preview?.preflightFailures).toContainEqual(
        expect.objectContaining({ reason: "preflight-node-runtime-incompatible" }),
      );
    }
    expect(git(checkout, "show-ref")).toBe(refs);
    expect(fs.readFileSync(path.join(checkout, "package.json"), "utf8")).toBe(manifest);
  },
);
