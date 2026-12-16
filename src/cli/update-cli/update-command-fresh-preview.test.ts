import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { mockSiblingSystemdGateway } from "../../daemon/managed-gateway-sibling.test-support.js";
import * as serviceFiles from "../../daemon/systemd-service-files.js";
import { fetchNpmPackageTargetStatus } from "../../infra/update-check-package-target.js";
import { checkUpdateStatus } from "../../infra/update-check.js";
import * as devUpdateTarget from "../../infra/update-dev-target.js";
import * as updateGlobal from "../../infra/update-global.js";
import { createManagedHandoffLeaseStore } from "../../infra/update-managed-service-handoff-lease.js";
import { resolveNpmGlobalPrefixLayoutFromPrefix } from "../../infra/update-npm-prefix.js";
import { defaultRuntime, ExitError } from "../../runtime.js";
import { markForwarding } from "../../update/attach-launcher.js";
import * as installationIdentity from "../../update/installation-identity.js";
import { resolvePrefix } from "../../update/store.js";
import { waitForCliSignalExit } from "../signal-exit-barrier.js";
import { invokeUpdateCli } from "../update-cli-invocation.test-support.js";
import { registerUpdateCli } from "../update-cli.js";
import * as shared from "./shared.js";
import {
  expectFreshStatePreserved,
  installFreshUpdateFixture,
  writeFreshJson,
} from "./update-command-fresh.test-support.js";
import * as commandRun from "./update-command-run.js";
import { updateCommand } from "./update-command.js";

const { fixture } = installFreshUpdateFixture();
const inheritedRunIds = ["  1c5a25f3-f46a-408b-a87f-a0f0d1f80ee7  ", " \t "] as const;

function writeConfig(config: unknown) {
  const configPath = process.env.OPENCLAW_CONFIG_PATH!;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  return writeFreshJson(configPath, config);
}

function writeStoredChannel(channel: "stable" | "beta" | "dev") {
  return writeConfig({ update: { channel } });
}

function expectJson(result: unknown) {
  expect(defaultRuntime.writeJson).toHaveBeenCalledWith(expect.objectContaining(result));
}

describe("update command admission with fresh state", () => {
  it("reports an invalid dev preview without creating runtime state", async () => {
    const config = writeStoredChannel("dev");
    const configBytes = fs.readFileSync(config, "utf8");
    const packagePath = path.join(fixture.root, "package.json");
    const packageBytes = fs.readFileSync(packagePath, "utf8");
    vi.spyOn(devUpdateTarget, "readDevUpdateTarget").mockImplementation(() => {
      throw new Error("fixture invalid dev target");
    });
    const exit = vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
      throw new ExitError(code);
    });

    await expect(
      invokeUpdateCli({
        tag: "2026.9.2",
        yes: true,
        json: true,
        restart: false,
        dryRun: true,
      }),
    ).rejects.toMatchObject({ code: 1 });

    expect(defaultRuntime.error).toHaveBeenCalledExactlyOnceWith("fixture invalid dev target");
    expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
    expectFreshStatePreserved(fixture);
    expect(exit).not.toHaveBeenCalled();
    expect(createManagedHandoffLeaseStore().read(fixture.root).kind).toBe("absent");
    expect(fs.readFileSync(config, "utf8")).toBe(configBytes);
    expect(fs.readFileSync(packagePath, "utf8")).toBe(packageBytes);
  });

  it("registered update CLI reports the installed version for fresh saved-dev previews", async () => {
    writeStoredChannel("dev");
    vi.stubEnv("OPENCLAW_GIT_DIR", path.join(fixture.root, "missing-checkout"));
    const program = new Command();
    registerUpdateCli(program);

    await program.parseAsync(["update", "--dry-run", "--json", "--no-restart"], { from: "user" });

    expectJson({
      currentVersion: "2026.9.3",
      targetVersion: null,
      targetVersionReason: expect.stringContaining("Git"),
      switchToGit: true,
    });
    expect(vi.mocked(defaultRuntime.writeJson).mock.calls[0]?.[0]).toHaveProperty("run", undefined);
    expectFreshStatePreserved(fixture);
  });

  const externalPreview = {
    dryRun: true,
    storedChannel: null,
    effectiveChannel: null,
    tag: null,
    targetVersion: null,
    downgradeRisk: null,
    actions: [],
  };
  const runExternalDryRun = async (opts: { channel?: string; sha?: string; tag?: string } = {}) => {
    vi.mocked(commandRun.prepareUpdateCommand).mockRestore();
    vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(fixture.root);
    vi.stubEnv("OPENCLAW_SUPERVISOR_MODE", "external");
    await updateCommand({ ...opts, dryRun: true, json: true, restart: false });
  };
  it("reports installed version and external-supervisor handoff without switching to Git", async () => {
    writeStoredChannel("dev");
    await runExternalDryRun();
    expectJson({
      ...externalPreview,
      switchToGit: false,
      currentVersion: "2026.9.3",
      targetVersionReason: expect.stringContaining("OPENCLAW_SUPERVISOR_MODE=external"),
      notes: expect.arrayContaining([expect.stringContaining("external supervisor's update")]),
    });
    expectFreshStatePreserved(fixture);
  });

  it("skips npm probes for an external preview with malformed config", async () => {
    fs.writeFileSync(writeConfig({}), "{");
    const cache = path.join(process.env.HOME!, "npm-cache");
    vi.stubEnv("npm_config_cache", cache);
    await runExternalDryRun();
    expect(fs.existsSync(cache)).toBe(false);
    expectJson({ ...externalPreview, mode: "unknown", currentVersion: "2026.9.3" });
    expectFreshStatePreserved(fixture);
  });

  it("preserves interrupted-restore guidance for readable external previews", async () => {
    writeStoredChannel("dev");
    const restoreDir = path.join(
      path.dirname(fixture.databasePath),
      ".openclaw-restore-00000000-0000-4000-8000-000000000001-0",
    );
    const displaced = path.join(restoreDir, "displaced");
    fs.mkdirSync(restoreDir, { recursive: true });
    fs.writeFileSync(displaced, "original-db-copy\n");
    await expect(runExternalDryRun()).rejects.toMatchObject({
      name: "InterruptedStateRestoreError",
      message: expect.stringContaining(".openclaw-restore-"),
    });
    expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
    expect(fs.readFileSync(displaced, "utf8")).toBe("original-db-copy\n");
    expectFreshStatePreserved(fixture);
  });

  it.each([
    [{ tag: "v2026.12.7" }, "2026.12.9-beta.1"],
    [{ tag: "v2026.12.7" }, null],
    [{ sha: "0123456789abcdef0123456789abcdef01234567" }, "2026.12.9-beta.1"],
  ] as const)(
    "uses the serving Gateway version for supervised Git pin previews (%j -> %s)",
    async (pinOpts, servingVersion) => {
      execFileSync("git", ["init", "--quiet", "--initial-branch=main", fixture.root]);
      vi.spyOn(installationIdentity, "readGitPinInstallation").mockResolvedValue({
        root: fixture.root,
        version: servingVersion,
      });
      await runExternalDryRun(pinOpts);
      expectJson({
        ...externalPreview,
        installKind: "git",
        mode: "git",
        switchToGit: false,
        switchToPackage: false,
        restart: false,
        currentVersion: servingVersion,
      });
      expect(fs.existsSync(fixture.databasePath)).toBe(false);
    },
  );

  it("keeps package-channel tags out of Git pin parsing in supervised Git previews", async () => {
    execFileSync("git", ["init", "--quiet", "--initial-branch=main", fixture.root]);
    const readPin = vi.spyOn(installationIdentity, "readGitPinInstallation");
    await runExternalDryRun({ channel: "stable", tag: "2026.12.x" });
    expect(readPin).not.toHaveBeenCalled();
    expectJson({
      ...externalPreview,
      installKind: "git",
      mode: "git",
      requestedChannel: "stable",
      switchToGit: false,
      switchToPackage: false,
      restart: false,
      currentVersion: "2026.9.3",
    });
    expect(fs.existsSync(fixture.databasePath)).toBe(false);
  });

  it("stops package-manager probes when an external preview is interrupted", async () => {
    writeStoredChannel("dev");
    const binDir = path.join(process.env.HOME!, "fake-bin");
    const pidFile = path.join(process.env.HOME!, "npm.pid");
    const scriptPath = path.join(binDir, "hold.cjs");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(
      scriptPath,
      `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);\n`,
    );
    if (process.platform === "win32") {
      fs.writeFileSync(path.join(binDir, "npm.cmd"), `@"${process.execPath}" "${scriptPath}"\r\n`);
    } else {
      fs.writeFileSync(
        path.join(binDir, "npm"),
        `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}"\n`,
        { mode: 0o755 },
      );
    }
    vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
    vi.mocked(updateGlobal.createGlobalInstallEnv).mockImplementation(async () => ({
      ...process.env,
    }));
    const beforeSigint = process.listeners("SIGINT");
    const previousExitCode = process.exitCode;
    let probePid: number | undefined;
    try {
      const preview = runExternalDryRun();
      await vi.waitFor(
        () => {
          expect(fs.existsSync(pidFile)).toBe(true);
          probePid = Number(fs.readFileSync(pidFile, "utf8").trim());
          expect(Number.isInteger(probePid) && probePid > 0).toBe(true);
        },
        { timeout: 10_000 },
      );
      const onSigint = process
        .listeners("SIGINT")
        .find((listener) => !beforeSigint.includes(listener));
      expect(onSigint).toBeDefined();
      onSigint!("SIGINT");
      await preview;
      expect(() => process.kill(probePid!, 0)).toThrow();
      expect(defaultRuntime.writeJson).not.toHaveBeenCalled();
      expect(await waitForCliSignalExit()).toBe(130);
      expect(process.exitCode).toBe(130);
      await vi.waitFor(() => {
        expect(process.listeners("SIGINT")).toEqual(beforeSigint);
      });
      expectFreshStatePreserved(fixture);
    } finally {
      process.exitCode = previousExitCode;
      if (probePid) {
        try {
          process.kill(probePid, "SIGKILL");
        } catch {}
      }
    }
  });

  it("previews an older stable without runtime state despite an inherited run", async () => {
    vi.stubEnv("OPENCLAW_UPDATE_RUN_ID", inheritedRunIds[0]);
    await updateCommand({ tag: "2026.9.2", dryRun: true, json: true, restart: false });

    expectJson({
      dryRun: true,
      currentVersion: "2026.9.3",
      targetVersion: "2026.9.2",
      downgradeRisk: true,
    });
    expectFreshStatePreserved(fixture);
  });

  function createNpmRelease(version = "2026.9.1") {
    const prefix = resolvePrefix();
    const selected = path.join(prefix, "releases", "selected", "openclaw");
    fs.mkdirSync(selected, { recursive: true });
    const manifest = writeFreshJson(path.join(selected, "package.json"), {
      name: "openclaw",
      version: "2026.9.3",
    });
    vi.mocked(shared.resolveGlobalManager).mockRestore();
    const npmPrefix = path.join(path.dirname(prefix), "npm");
    vi.stubEnv("npm_config_prefix", npmPrefix);
    const frontend = path.join(
      resolveNpmGlobalPrefixLayoutFromPrefix(npmPrefix).globalRoot,
      "openclaw",
    );
    fs.mkdirSync(frontend, { recursive: true });
    writeFreshJson(path.join(frontend, "package.json"), { name: "openclaw", version });
    const launcher = path.join(prefix, "openclaw-launcher.mjs");
    fs.writeFileSync(launcher, "");
    const slot = path.join(prefix, "openclaw");
    fs.symlinkSync(selected, slot, "junction");
    return { prefix, selected, manifest, frontend, launcher, slot };
  }

  it("previews a converted installation without changing its release ownership", async () => {
    const { prefix, selected, manifest, frontend, launcher, slot } = createNpmRelease();
    fixture.root = selected;
    await markForwarding(frontend, launcher, prefix);
    const bytes = fs.readFileSync(manifest);
    const status = () => checkUpdateStatus({ root: slot, includeRegistry: false });
    await expect(status()).resolves.toMatchObject({
      root: slot,
      installKind: "package",
      packageManager: "npm",
      deps: { manager: "npm" },
    });

    await updateCommand({ tag: "2026.9.2", dryRun: true, json: true, restart: false });

    expectJson({
      dryRun: true,
      mode: "npm",
      currentVersion: "2026.9.3",
      targetVersion: "2026.9.2",
    });
    expectFreshStatePreserved(fixture);
    expect(fs.readlinkSync(slot)).toBe(selected);
    expect(fs.readFileSync(manifest)).toEqual(bytes);
    expect(fs.existsSync(path.join(prefix, "releases", ".trial"))).toBe(false);
    writeFreshJson(manifest, { name: "openclaw", version: "2026.9.2" });
    await updateCommand({ dryRun: true, json: true });
    expectJson({
      actions: [
        expect.stringMatching(/already current.*plugin/i),
        expect.stringMatching(/restart.*only if plugins change/i),
      ],
    });

    await markForwarding(frontend, manifest, prefix);
    await expect(status()).resolves.toMatchObject({ packageManager: "unknown" });
    fs.unlinkSync(path.join(frontend, ".openclaw-launcher"));
    await expect(updateCommand({ dryRun: true, json: true })).rejects.toMatchObject({ code: 0 });
    expectJson({ status: "skipped", mode: "unknown" });
    await markForwarding(frontend, launcher, prefix);
    await runExternalDryRun({ tag: "2026.9.1" });
    expectJson({ ...externalPreview, mode: "npm", currentVersion: "2026.9.2" });
    expectFreshStatePreserved(fixture);
  });

  it.each(["redirect", "rebind"])(
    "previews a reinstalled CLI against the serving release (%s)",
    async (plan) => {
      const { frontend, selected, slot } = createNpmRelease("2026.9.4");
      fixture.root = frontend;
      fixture.servicePlan =
        plan === "redirect"
          ? { rootRedirect: { previousRoot: frontend, root: slot } }
          : { rootRedirect: null, serviceRoot: selected };

      await updateCommand({ dryRun: true, json: true });
      expectJson({
        dryRun: true,
        mode: "npm",
        root: plan === "redirect" ? slot : selected,
        currentVersion: "2026.9.3",
        targetVersion: "2026.9.4",
        tag: `file:${frontend}`,
        actions: expect.arrayContaining([expect.stringContaining("beside the serving release")]),
      });
      expect(fetchNpmPackageTargetStatus).not.toHaveBeenCalled();
      await updateCommand({ channel: "stable", dryRun: true, json: true });
      expectJson({
        requestedChannel: "stable",
        currentVersion: "2026.9.3",
        targetVersion: "2026.9.2",
      });
      await updateCommand({ tag: "2026.9.2", dryRun: true, json: true });
      expectJson({
        mode: "npm",
        requestedChannel: null,
        currentVersion: "2026.9.3",
        targetVersion: "2026.9.2",
        downgradeRisk: true,
      });
      expectFreshStatePreserved(fixture);
      expect(fs.readlinkSync(slot)).toBe(selected);
      await expect(
        checkUpdateStatus({ root: slot, includeRegistry: false }),
      ).resolves.toMatchObject({
        packageManager: "unknown",
      });
    },
  );

  it.runIf(process.platform === "linux").each([true, false])(
    "reports a loaded systemd release pin before staging a reinstalled CLI (restart=%s)",
    async (restart) => {
      const { prefix, selected, slot, frontend, launcher } = createNpmRelease("2026.9.4");
      fixture.root = frontend;
      fixture.servicePlan = restart
        ? { rootRedirect: null, serviceRoot: selected }
        : { rootRedirect: { previousRoot: frontend, root: slot } };
      const entry = path.join(selected, "dist", "index.js");
      fs.mkdirSync(path.dirname(entry));
      fs.writeFileSync(entry, "");
      const location = vi.spyOn(serviceFiles, "readSystemdServiceCommandLocation");
      const preview = async (script: string) => {
        location.mockResolvedValue({
          kind: "command",
          command: { programArguments: [process.execPath, script, "gateway"] },
        });
        await updateCommand({ dryRun: true, json: true, restart });
      };

      await preview(entry);
      expectJson({
        dryRun: true,
        currentVersion: "2026.9.3",
        targetVersion: "2026.9.4",
        tag: `file:${frontend}`,
        failures: [{ reason: "service-pins-release", message: expect.stringContaining(launcher) }],
        notes: expect.arrayContaining([expect.stringMatching(/Would refuse update: .*drop-in/u)]),
        actions: [],
      });

      await preview(launcher);
      expectJson({
        actions: expect.arrayContaining([expect.stringContaining("beside the serving release")]),
      });
      expect(fetchNpmPackageTargetStatus).not.toHaveBeenCalled();
      expect(fs.readlinkSync(slot)).toBe(selected);
      expect(fs.existsSync(path.join(prefix, "releases", ".trial"))).toBe(false);
      expectFreshStatePreserved(fixture);
    },
  );

  it("does not borrow a leftover release or lend npm ownership to a different service", async () => {
    const { frontend, selected } = createNpmRelease("2026.9.4");
    fixture.root = frontend;
    fixture.servicePlan = {
      rootRedirect: null,
      service: {
        running: true,
        serviceUpdateVerdict: {
          kind: "owned",
          root: frontend,
          fingerprint: "fixture",
          refreshDefinition: false,
        },
      },
    };
    await updateCommand({ tag: "2026.9.2", dryRun: true, json: true });
    expectJson({ root: frontend, currentVersion: "2026.9.4", targetVersion: "2026.9.2" });

    const unrelated = path.join(path.dirname(selected), "other");
    fs.mkdirSync(unrelated);
    writeFreshJson(path.join(unrelated, "package.json"), { name: "openclaw", version: "2026.9.3" });
    fixture.servicePlan = { rootRedirect: { previousRoot: frontend, root: unrelated } };
    await expect(updateCommand({ dryRun: true, json: true })).rejects.toMatchObject({ code: 0 });
    expectJson({ status: "skipped", mode: "unknown" });
    fixture.servicePlan = { rootRedirect: null, serviceRoot: unrelated };
    await updateCommand({ tag: "2026.9.2", dryRun: true, json: true });
    expectJson({
      root: frontend,
      currentVersion: "2026.9.4",
      actions: expect.arrayContaining([expect.stringContaining("Rebind the managed Gateway")]),
    });
    expectFreshStatePreserved(fixture);
  });

  it.skipIf(process.platform !== "linux")(
    "previews the refusal for a live sibling Gateway that runs from the release slot",
    async () => {
      const prefix = resolvePrefix();
      const selected = path.join(prefix, "releases", "selected", "openclaw");
      fs.mkdirSync(path.join(selected, "dist"), { recursive: true });
      writeFreshJson(path.join(selected, "package.json"), {
        name: "openclaw",
        version: "2026.9.3",
      });
      fs.writeFileSync(path.join(selected, "dist", "index.js"), "");
      fixture.root = selected;
      const slot = path.join(prefix, "openclaw");
      fs.symlinkSync(selected, slot, "junction");
      mockSiblingSystemdGateway({ prefix, unitDir: path.dirname(prefix) });

      await updateCommand({ tag: "2026.9.2", dryRun: true, json: true, restart: false });

      const refusal = 'Gateway "sibling" still uses this installation.';
      expectJson({
        dryRun: true,
        notes: expect.arrayContaining([expect.stringContaining(`Would refuse update: ${refusal}`)]),
        failures: expect.arrayContaining([
          expect.objectContaining({ reason: "runtime-artifact-publication" }),
        ]),
      });
      expect(fs.readlinkSync(slot)).toBe(selected);
      expect(fs.existsSync(path.join(prefix, "releases", ".trial"))).toBe(false);
    },
  );
});
