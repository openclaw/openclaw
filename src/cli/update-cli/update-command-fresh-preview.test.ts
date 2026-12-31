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
import { createManagedHandoffLeaseStore } from "../../infra/update-managed-service-handoff-lease.js";
import { resolveNpmGlobalPrefixLayoutFromPrefix } from "../../infra/update-npm-prefix.js";
import { createSystemPackageOwnershipInspection } from "../../infra/update-system-package-ownership.js";
import { defaultRuntime, ExitError } from "../../runtime.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
  WITHDRAWN_STATE_SCHEMA_VERSION,
} from "../../state/openclaw-schema-versions.js";
import { NEWER_DATABASE_SCHEMA_DOCS_URL } from "../../state/openclaw-state-db-contract.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { writeStateSchemaContentVersion } from "../../state/openclaw-state-schema-publication.js";
import { markForwarding } from "../../update/attach-launcher.js";
import * as installation from "../../update/installation-identity.js";
import { writeLauncher } from "../../update/launcher.js";
import { resolvePrefix } from "../../update/store.js";
import { invokeUpdateCli } from "../update-cli-invocation.test-support.js";
import { registerUpdateCli } from "../update-cli.js";
import { captureTargetDatabaseSchemaContext } from "./schema-preflight.js";
import * as shared from "./shared.js";
import * as databaseContext from "./update-command-database-context.js";
import {
  expectFreshStatePreserved,
  installFreshUpdateFixture,
  writeFreshJson,
} from "./update-command-fresh.test-support.js";
import * as commandRun from "./update-command-run.js";
import { updateCommand } from "./update-command.js";

const { fixture, dirs } = installFreshUpdateFixture();
const inheritedRunIds = ["  1c5a25f3-f46a-408b-a87f-a0f0d1f80ee7  "] as const;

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

  const profiles = process.platform === "linux" ? [undefined, "work"] : [undefined];
  it.each(profiles)("previews the first package update for profile %s", async (profile) => {
    vi.stubEnv("OPENCLAW_PROFILE", profile);
    writeFreshJson(path.join(fixture.root, "package.json"), {
      name: "openclaw",
      version: "2026.9.1",
    });

    await updateCommand({ dryRun: true, json: true, yes: true });

    expectJson({
      currentVersion: "2026.9.1",
      targetVersion: "2026.9.2",
      actions: [
        expect.stringMatching(/^Prepare package release .* under the state directory$/),
        profile
          ? expect.stringContaining("Leave the global openclaw command unchanged if")
          : "Make the global openclaw command forward to the managed release launcher",
        "Run plugin update sync after core update",
        "Refresh shell completion cache (if needed)",
        expect.stringMatching(/^Restart the Gateway to activate the prepared release/),
      ],
    });
    expectFreshStatePreserved(fixture);
    expect(fs.existsSync(resolvePrefix())).toBe(false);
  });

  it("defers package update planning when configuration is malformed", async () => {
    const configPath = process.env.OPENCLAW_CONFIG_PATH!;
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, "{ malformed\n");
    vi.spyOn(shared, "assertGlobalUpdateOwner").mockResolvedValue(undefined);

    await updateCommand({ dryRun: true, json: true });

    expectJson({
      actions: expect.arrayContaining([
        "Determine the package update plan after repairing the configuration",
      ]),
      failures: expect.arrayContaining([expect.objectContaining({ reason: "invalid-config" })]),
    });
    expectFreshStatePreserved(fixture);
    expect(fs.readFileSync(configPath, "utf8")).toBe("{ malformed\n");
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
    await markForwarding(frontend, launcher);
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

    await markForwarding(frontend, manifest);
    await expect(status()).resolves.toMatchObject({ packageManager: "unknown" });
    fs.unlinkSync(path.join(frontend, ".openclaw-launcher"));
    await expect(updateCommand({ dryRun: true, json: true })).rejects.toMatchObject({ code: 0 });
    expectJson({ status: "skipped", mode: "unknown" });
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

  it("previews a reinstalled CLI against the selected release without a Gateway service", async () => {
    const { frontend, selected, slot } = createNpmRelease("2026.9.4");
    const lookup = vi.spyOn(installation, "resolveInstalledPackageFrontend");
    fixture.root = frontend;
    await writeLauncher(resolvePrefix());

    await updateCommand({ dryRun: true, json: true });
    expectJson({
      dryRun: true,
      mode: "npm",
      root: selected,
      currentVersion: "2026.9.3",
      targetVersion: "2026.9.4",
      tag: `file:${frontend}`,
      downgradeRisk: false,
      actions: expect.arrayContaining([expect.stringContaining("beside the serving release")]),
    });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(fetchNpmPackageTargetStatus).not.toHaveBeenCalled();
    await updateCommand({ tag: "2026.9.2", dryRun: true, json: true });
    expectJson({
      root: selected,
      currentVersion: "2026.9.3",
      targetVersion: "2026.9.2",
      downgradeRisk: true,
    });
    expectFreshStatePreserved(fixture);
    expect(fs.readlinkSync(slot)).toBe(selected);
  });

  function createNpmServiceWithRelease() {
    const release = createNpmRelease("2026.9.4");
    const { frontend } = release;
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
    return release;
  }

  const state = OPENCLAW_STATE_SCHEMA_VERSION;
  const withdrawn = WITHDRAWN_STATE_SCHEMA_VERSION;
  it.each([
    { reader: "incompatible", warning: "floor" },
    { reader: "compatible", supported: state },
    { reader: "incompatible service", warning: "floor" },
    { reader: "compatible service" },
    { reader: "readable floor" },
    {
      reader: "withdrawn schema below floor",
      retained: true,
      recovery: withdrawn,
      warning: "floor",
    },
    {
      reader: "withdrawn schema without recovery",
      retained: true,
      supported: 42,
      warning: "recovery",
    },
    {
      reader: "withdrawn schema with invalid recovery metadata",
      retained: true,
      supported: 42,
      recovery: "43",
      warning: "recovery",
    },
    {
      reader: "withdrawn schema with recovery",
      retained: true,
      supported: 42,
      recovery: withdrawn,
    },
    { reader: "withdrawn schema supported directly", retained: true, supported: withdrawn },
    { reader: "missing metadata" },
    { reader: "missing entrypoint" },
    { reader: "unknown launcher" },
    { reader: "git checkout" },
  ])("previews the delegated reader before a compatible package target ($reader)", async (row) => {
    const { reader, supported, retained, recovery, warning } = row;
    const { prefix, frontend, manifest, selected, slot } = createNpmServiceWithRelease();
    if (reader === "git checkout") {
      execFileSync("git", ["init", "-q", selected]);
    }
    if (reader !== "unknown launcher") {
      await writeLauncher(prefix);
    }
    if (reader !== "missing entrypoint") {
      fs.mkdirSync(path.join(selected, "dist"));
      fs.writeFileSync(
        path.join(selected, "dist", "entry.js"),
        'throw new Error("preview ran the updater");',
      );
    }
    const agent = OPENCLAW_AGENT_SCHEMA_VERSION;
    vi.mocked(shared.resolveTargetVersion).mockResolvedValue({ version: "2026.9.5" });
    vi.mocked(fetchNpmPackageTargetStatus).mockResolvedValue({
      version: "2026.9.5",
      nodeEngine: null,
      schemaVersions: { state, agent },
    });
    if (reader !== "missing metadata") {
      writeFreshJson(manifest, {
        name: "openclaw",
        version: "2026.9.3",
        openclaw: {
          schemaVersions: { agent, state: supported ?? state - 1 },
          recoverableStateSchema: recovery,
        },
      });
    }
    const { db } = openOpenClawStateDatabase({ env: process.env });
    if (reader === "readable floor" || reader === "incompatible service") {
      writeStateSchemaContentVersion(db, state - 1);
    } else if (retained) {
      db.exec(`UPDATE schema_meta SET schema_version = ${withdrawn};
        PRAGMA user_version = ${withdrawn};`);
    }
    closeOpenClawStateDatabaseForTest();
    const caller = process.env.OPENCLAW_STATE_DIR;
    if (reader === "incompatible service" || reader === "compatible service") {
      const serviceDir = dirs.make("openclaw-reader-service-");
      const serviceEnv = {
        ...process.env,
        OPENCLAW_STATE_DIR: serviceDir,
        OPENCLAW_CONFIG_PATH: path.join(serviceDir, "openclaw.json"),
      };
      const servicePrefix = resolvePrefix(serviceEnv);
      const release = path.join(servicePrefix, "releases", "service", "openclaw");
      fs.mkdirSync(path.join(release, "dist"), { recursive: true });
      fs.writeFileSync(path.join(release, "dist", "entry.js"), "");
      writeFreshJson(path.join(release, "package.json"), {
        name: "openclaw",
        version: "2026.9.2",
        openclaw: { schemaVersions: { agent, state: state - 1 } },
      });
      fs.symlinkSync(release, path.join(servicePrefix, "openclaw"), "junction");
      await writeLauncher(servicePrefix);
      const serviceDb = openOpenClawStateDatabase({ env: serviceEnv });
      if (reader === "compatible service") {
        writeStateSchemaContentVersion(serviceDb.db, state - 1);
      }
      closeOpenClawStateDatabaseForTest();
      const inspect = vi.mocked(databaseContext.inspectUpdateDatabaseContexts);
      const inspectFresh = inspect.getMockImplementation()!;
      const managed = await captureTargetDatabaseSchemaContext(serviceEnv);
      inspect.mockImplementation(async (params) => {
        const callerInspection = await inspectFresh(params);
        return {
          ...callerInspection,
          contexts: [...callerInspection.contexts, managed],
          service: {
            ...fixture.servicePlan!.service!,
            stopped: false,
            inspected: true,
            runtimeInspected: true,
            serviceEnv,
            serviceDefinitionEnv: serviceEnv,
          },
          managedEnv: managed.env,
        };
      });
    }

    await updateCommand({ tag: "2026.9.5", dryRun: true, json: true });
    expect(process.env.OPENCLAW_STATE_DIR).toBe(caller);

    expectJson({ root: frontend, currentVersion: "2026.9.4", targetVersion: "2026.9.5" });
    const preview = expect(vi.mocked(defaultRuntime.writeJson).mock.calls[0]?.[0]);
    if (warning) {
      const version = reader === "incompatible service" ? "2026.9.2" : "2026.9.3";
      const message = expect.stringContaining(
        warning === "recovery"
          ? `resident updater ${version} supports state schema 42, but this database needs recovery from withdrawn schema 43`
          : `resident updater ${version} supports state schema ${state - 1}, but this database requires ${state}`,
      );
      preview.toMatchObject({
        failures: [{ reason: "database-schema-preflight", message }],
        notes: expect.arrayContaining([
          message,
          expect.stringContaining("Leave the Gateway running"),
          expect.stringContaining(NEWER_DATABASE_SCHEMA_DOCS_URL),
        ]),
      });
    } else {
      preview.not.toHaveProperty("failures");
    }
    expect(fs.readlinkSync(slot)).toBe(selected);
    expect(fs.existsSync(path.join(frontend, ".openclaw-launcher"))).toBe(false);
  });

  it("does not borrow a leftover release or lend npm ownership to a different service", async () => {
    const { frontend, selected } = createNpmServiceWithRelease();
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

  const unsafeDefinition =
    'SERVICE_DEFINITION_UNKNOWN: [unsafe-permissions] The service file "/u/50-x.conf" is group/world-writable.';
  it.skipIf(process.platform === "win32").each([
    [undefined, "package", unsafeDefinition, true],
    [undefined, "package", undefined, false],
    ["dev", "package", unsafeDefinition, true],
    ["dev", "checkout", unsafeDefinition, false],
  ] as const)(
    "previews a %s release service definition refusal for the %s service: %s",
    async (channel, owner, definitionRefusal, refused) => {
      writeFreshJson(path.join(fixture.root, "package.json"), {
        name: "openclaw",
        version: "2026.9.1",
      });
      const checkout = path.join(fixture.root, "missing-checkout");
      vi.stubEnv("OPENCLAW_GIT_DIR", checkout);
      const inspect = vi.mocked(databaseContext.inspectUpdateDatabaseContexts);
      const inspectFresh = inspect.getMockImplementation()!;
      inspect.mockImplementation(async (params) => ({
        ...(await inspectFresh(params)),
        service: {
          stopped: false,
          running: false,
          inspected: true,
          runtimeInspected: true,
          serviceUpdateVerdict: {
            kind: "owned",
            root: owner === "checkout" ? checkout : params.roots[0]!,
            fingerprint: "fixture",
            refreshDefinition: !definitionRefusal,
            ...(definitionRefusal ? { definitionRefusal } : {}),
          },
        },
      }));

      await updateCommand({ channel, dryRun: true, json: true, yes: true });

      const preview = expect(vi.mocked(defaultRuntime.writeJson).mock.calls[0]?.[0]);
      if (refused) {
        preview.toMatchObject({
          failures: [{ reason: "service-definition", message: definitionRefusal }],
        });
      } else {
        preview.not.toHaveProperty("failures");
      }
    },
  );

  it("previews managed Git release preparation and launcher forwarding for a source checkout", async () => {
    const base = dirs.make("update-git-preview-");
    const remote = path.join(base, "remote.git");
    const source = path.join(base, "source");
    const checkout = path.join(base, "checkout");
    const git = (root: string, ...args: string[]) =>
      execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
    fs.mkdirSync(source);
    git(base, "init", "--bare", "--initial-branch=main", remote);
    git(source, "init", "--initial-branch=main");
    git(source, "config", "user.name", "OpenClaw Test");
    git(source, "config", "user.email", "openclaw@example.com");
    writeFreshJson(path.join(source, "package.json"), { name: "openclaw", version: "2026.9.3" });
    git(source, "add", "package.json");
    git(source, "commit", "-m", "init");
    git(source, "tag", "-a", "v2026.9.3", "-m", "release");
    git(source, "remote", "add", "origin", remote);
    git(source, "push", "--set-upstream", "origin", "main", "refs/tags/v2026.9.3");
    git(base, "clone", remote, checkout);

    const headBefore = git(checkout, "rev-parse", "HEAD");
    vi.spyOn(commandRun, "prepareUpdateCommand").mockImplementation(async (opts) => ({
      startedAt: Date.now(),
      postCoreUpdateResume: false,
      postCoreUpdateChannel: undefined,
      timeoutMs: 5_000,
      shouldRestart: opts.restart !== false,
      requestedChannel:
        opts.channel === "dev" || opts.channel === "stable" || opts.channel === "beta"
          ? opts.channel
          : null,
      devTarget: undefined,
      controlPlaneUpdateSentinelMeta: null,
      discoveredRoot: checkout,
      installKind: "git",
      servicePlan: { rootRedirect: null },
      pkgOwnership: createSystemPackageOwnershipInspection(5_000),
    }));

    await updateCommand({ channel: "dev", dryRun: true, json: true, yes: true });
    expectJson({
      dryRun: true,
      installKind: "git",
      updateInstallKind: "git",
      actions: [
        "Persist update.channel=dev in config",
        "Prepare Git release on channel dev under the state directory (leaving the source checkout unchanged)",
        "Make the openclaw command and Gateway forward to the managed release launcher",
        "Run plugin update sync after core update",
        "Refresh shell completion cache (if needed)",
        "Restart the Gateway to activate the prepared release (without a Gateway service, at its next start)",
      ],
      notes: expect.arrayContaining([
        expect.stringContaining(
          "When the serving build already matches the target, it normally prepares no release, updates plugins and restarts the Gateway only if plugins change.",
        ),
      ]),
    });
    expect(git(checkout, "rev-parse", "HEAD")).toBe(headBefore);
    expect(fs.existsSync(resolvePrefix())).toBe(false);

    vi.mocked(defaultRuntime.writeJson).mockClear();
    await updateCommand({ tag: "v2026.9.3", dryRun: true, json: true, restart: false });
    expectJson({
      dryRun: true,
      installKind: "git",
      actions: [
        "Select Git release v2026.9.3 and prepare a separate release under the state directory (leaving the source checkout unchanged)",
        "Make the openclaw command and Gateway forward to the managed release launcher",
        "Run plugin update sync after core update",
        "Refresh shell completion cache (if needed)",
        "Skip restart (because --no-restart is set)",
      ],
    });

    const prefix = resolvePrefix();
    const selected = path.join(prefix, "releases", "selected", "openclaw");
    fs.mkdirSync(selected, { recursive: true });
    writeFreshJson(path.join(selected, "package.json"), { name: "openclaw", version: "2026.9.3" });
    fs.symlinkSync(selected, path.join(prefix, "openclaw"), "junction");

    vi.mocked(defaultRuntime.writeJson).mockClear();
    await updateCommand({ channel: "dev", dryRun: true, json: true, yes: true });
    expectJson({
      dryRun: true,
      installKind: "git",
      actions: [
        "Persist update.channel=dev in config",
        "Prepare Git release on channel dev beside the serving release (leaving the source checkout unchanged)",
        "Run plugin update sync after core update",
        "Refresh shell completion cache (if needed)",
        "Restart the Gateway to activate the prepared release (without a Gateway service, at its next start)",
      ],
    });
    expect(git(checkout, "rev-parse", "HEAD")).toBe(headBefore);
  });
});
