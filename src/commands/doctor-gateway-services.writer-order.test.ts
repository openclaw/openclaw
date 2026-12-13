import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as configModule from "../config/config.js";
import { readConfigFileSnapshot, type ConfigFileSnapshot } from "../config/config.js";
import { ConfigWritePostCommitError } from "../config/io.write-errors.js";
import { writeOpenClawConfig } from "../config/test-helpers.js";
import { runWriteConfigHealth } from "../flows/doctor-health-contribution-runners.config.js";
import { runGatewayServicesHealth } from "../flows/doctor-health-contribution-runners.gateway.js";
import {
  listSecretStoreEntries,
  readSecretStoreValue,
  writeSecretStoreEntry,
} from "../secrets/store/secret-store.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import { VERSION } from "../version.js";
import { withDoctorConfigPreflightHome } from "./doctor-config-preflight.test-support.js";
import { prepareWriterContext } from "./doctor-gateway-services.writer-order.test-support.js";

const service = vi.hoisted(() => ({
  readCommand: vi.fn(),
  install: vi.fn(),
  stage: vi.fn(),
  restart: vi.fn(),
  buildPlan: vi.fn(),
}));

// Start at the config-flow output contract. Snapshot validation, the registered
// gateway runner, and atomic config writes remain real; native effects are mocked.
vi.mock("./doctor-gateway-services.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./doctor-gateway-services.js")>()),
  maybeScanExtraGatewayServices: vi.fn(),
  maybeResolveDuelingSystemdGatewayScopes: vi.fn(),
}));
vi.mock("./doctor-foreign-launchd-jobs.js", () => ({ noteMacForeignLaunchdJobs: vi.fn() }));
vi.mock("./doctor-platform-notes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./doctor-platform-notes.js")>()),
  noteMacGatewayPlatformWarnings: vi.fn(),
}));
vi.mock("../infra/container-environment.js", () => ({ isContainerEnvironment: () => false }));
vi.mock("../daemon/service.js", () => ({
  resolveGatewayService: () => ({
    ...service,
    readDefinitionMutationCapability: async () => ({ kind: "writable" }),
  }),
}));
vi.mock("../daemon/service-audit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/service-audit.js")>()),
  auditGatewayServiceConfig: async () => ({
    ok: false,
    issues: [
      {
        code: "gateway-token-embedded",
        message: "Gateway service contains an embedded token.",
        level: "recommended",
      },
    ],
  }),
}));
vi.mock("./daemon-install-helpers.js", () => ({
  buildGatewayInstallPlan: service.buildPlan,
}));

function withGatewayServiceHome(run: (home: string) => Promise<void>, env: NodeJS.ProcessEnv = {}) {
  return withDoctorConfigPreflightHome(async (home) => {
    vi.spyOn(os, "userInfo").mockReturnValue({
      homedir: home,
      username: "doctor-fixture",
      uid: process.getuid?.() ?? 1000,
      gid: process.getgid?.() ?? 1000,
      shell: "/bin/sh",
    });
    return withEnvAsync(
      {
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        OPENCLAW_PROFILE: undefined,
        OPENCLAW_NIX_MODE: undefined,
        OPENCLAW_CONFIG_READONLY: undefined,
        OPENCLAW_SERVICE_REPAIR_POLICY: undefined,
        OPENCLAW_SUPERVISOR_MODE: undefined,
        OPENCLAW_SERVICE_KIND: undefined,
        OPENCLAW_SYSTEMD_UNIT: undefined,
        OPENCLAW_LAUNCHD_LABEL: undefined,
        OPENCLAW_WINDOWS_TASK_NAME: undefined,
        OPENCLAW_UPDATE_IN_PROGRESS: undefined,
        OPENCLAW_GATEWAY_TOKEN: undefined,
        OPENCLAW_GATEWAY_PASSWORD: undefined,
        OPENCLAW_GATEWAY_PORT: undefined,
        OPENCLAW_WRAPPER: undefined,
        KUBERNETES_SERVICE_HOST: undefined,
        KUBERNETES_SERVICE_PORT: undefined,
        ...env,
      },
      () => run(home),
    );
  });
}

const readText = (file: string) => fs.readFile(file, "utf8");
const readFiles = (files: string[]) => Promise.all(files.map(readText));
function planService(home: string, environment: Record<string, string> = {}) {
  const programArguments = [process.execPath, path.join(home, "openclaw.mjs"), "gateway"];
  service.readCommand.mockResolvedValue({ programArguments, environment });
  service.buildPlan.mockResolvedValue({ programArguments, environment: {} });
}
function expectNoServiceChanges() {
  for (const effect of [service.install, service.stage, service.restart]) {
    expect(effect).not.toHaveBeenCalled();
  }
}
function expectPersistenceFinding(ctx: Awaited<ReturnType<typeof prepareWriterContext>>) {
  expect(ctx.healthFindings).toContainEqual(
    expect.objectContaining({
      category: "fix-now",
      severity: "error",
      message: expect.stringContaining(
        "Failed to persist gateway.auth.token before service repair",
      ),
      fixHint: expect.stringContaining("gateway status --deep"),
    }),
  );
}

describe("Doctor gateway config writer ordering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeOpenClawStateDatabaseAsync();
  });

  it.each([false, true])(
    "preserves an environment token through a store SecretRef (existing=%s)",
    async (existing) => {
      await withGatewayServiceHome(async (home) => {
        const token = "doctor-service-synthetic-credential";
        const configPath = await writeOpenClawConfig(home, {
          gateway: { mode: "local" },
          plugins: { enabled: false },
          secrets: { providers: { team: { source: "store" } } },
        });
        const scope = { kind: "team" as const };
        if (existing) {
          await writeSecretStoreEntry({
            scope,
            name: "EXISTING_GATEWAY_TOKEN",
            value: token,
            kind: "secret",
            updatedBy: "fixture",
          });
        }
        const entriesBefore = await listSecretStoreEntries({ scope });
        const originalBytes = await fs.readFile(configPath, "utf8");
        const ctx = await prepareWriterContext(configPath);
        planService(home);
        service.install.mockResolvedValue(undefined);
        ctx.prompter.confirmRuntimeRepair = async () => true;
        await withEnvAsync({ OPENCLAW_GATEWAY_TOKEN: token }, () => runGatewayServicesHealth(ctx));

        const bytes = await fs.readFile(configPath, "utf8");
        expect(bytes.includes(token)).toBe(false);
        const ref = JSON.parse(bytes).gateway.auth.token;
        expect(ref).toMatchObject({ source: "store", provider: "team" });
        const stored = await readSecretStoreValue({ scope, name: ref.id });
        expect(stored.ok && stored.value === token).toBe(true);
        const entriesAfter = await listSecretStoreEntries({ scope });
        if (existing) {
          expect(ref.id).toBe("EXISTING_GATEWAY_TOKEN");
          expect(entriesAfter).toEqual(entriesBefore);
        } else {
          expect(entriesAfter).toHaveLength(1);
        }
        expect(await fs.readFile(`${configPath}.bak`, "utf8")).toBe(originalBytes);
        expect(service.install).toHaveBeenCalledOnce();
      });
    },
  );

  it.each(["validation-refusal", "service-failure", "post-commit-failure"])(
    "uses Doctor's persisted baseline through service repair (%s)",
    async (outcome) => {
      await withGatewayServiceHome(async (home) => {
        const configPath = await writeOpenClawConfig(home, {
          gateway: { mode: "local" },
          plugins: { enabled: false },
        });
        const paths = [configPath, `${configPath}.bak`];
        const ctx = await prepareWriterContext(configPath);
        ctx.cfg = { ...ctx.cfg, gateway: { ...ctx.cfg.gateway, port: 19090 } };
        expect(await runWriteConfigHealth(ctx, { runPostWriteRepairs: false })).toBe(true);
        expect(ctx.cfg.gateway?.auth?.token).toBeUndefined();
        const before = await readFiles(paths);
        const baseline = ctx.cfgForPersistence;
        const token = "recovered-fixture-token";
        planService(home, { OPENCLAW_GATEWAY_TOKEN: token });
        let installed: ConfigFileSnapshot | undefined;
        let installedBaseline: typeof ctx.cfg | undefined;
        service.install.mockImplementation(async () => {
          installed = await readConfigFileSnapshot();
          installedBaseline = structuredClone(ctx.cfgForPersistence);
          throw new Error("fixture service install failed");
        });
        if (outcome === "validation-refusal") {
          // Port zero reaches the real writer's schema refusal, not an earlier service guard.
          ctx.cfg = { ...ctx.cfg, gateway: { ...ctx.cfg.gateway, port: 0 } };
        }
        const candidate = ctx.cfg;
        ctx.prompter.confirmRuntimeRepair = async () => true;
        if (outcome === "post-commit-failure") {
          const transform = configModule.transformConfigFile;
          const failure = new ConfigWritePostCommitError({
            configPath,
            rollbackStatus: "not-restored",
            cause: new Error("fixture post-write failure"),
          });
          vi.spyOn(configModule, "transformConfigFile").mockImplementationOnce(async (...args) => {
            await transform(...args);
            throw failure;
          });
          await expect(runGatewayServicesHealth(ctx)).rejects.toBe(failure);
          expect(ctx.configWriteError).toBe(failure);
          expectNoServiceChanges();
          const committed = await readFiles(paths);
          expect(JSON.parse(committed[0]!).gateway.auth.token).toMatchObject({ source: "store" });
          expect(committed[0]).not.toContain(token);
          ctx.cfg = { ...ctx.cfg, gateway: { ...ctx.cfg.gateway, port: 19092 } };
          await expect(runWriteConfigHealth(ctx, { runPostWriteRepairs: false })).rejects.toBe(
            failure,
          );
          expect(await readFiles(paths)).toEqual(committed);
          return;
        }
        await runGatewayServicesHealth(ctx);
        if (outcome === "validation-refusal") {
          expect(ctx.configWriteRefusal).toBe("validation");
          expect(ctx.cfg).toBe(candidate);
          expect(ctx.cfgForPersistence).toBe(baseline);
          expect(ctx.cfg.gateway?.auth?.token).toBeUndefined();
          expect(service.install).not.toHaveBeenCalled();
          expect(ctx.updateWarnings).toContainEqual(
            expect.stringContaining("Failed to persist gateway.auth.token before service repair"),
          );
          expectPersistenceFinding(ctx);
          expect(await readFiles(paths)).toEqual(before);
        } else {
          expect(service.install).toHaveBeenCalledOnce();
          expect(installed).toMatchObject({
            valid: true,
            sourceConfig: { gateway: { auth: { token: { source: "store" } } } },
          });
          expect(installedBaseline).toEqual(ctx.cfg);
          expect(ctx.configWriteRefusal).toBeUndefined();
          expect(ctx.cfg).toEqual(ctx.cfgForPersistence);
          expect(ctx.cfg.gateway?.auth?.token).toEqual(
            installed?.sourceConfig.gateway?.auth?.token,
          );
          const message = "Gateway service update failed: Error: fixture service install failed";
          expect(ctx.updateWarnings).toContain(`core/doctor/gateway-service: ${message}`);
          expect(ctx.healthFindings).toContainEqual(
            expect.objectContaining({
              category: "fix-now",
              severity: "error",
              message,
              fixHint: expect.stringContaining("doctor --fix"),
            }),
          );
          ctx.cfg = { ...ctx.cfg, gateway: { ...ctx.cfg.gateway, port: 19091 } };
          expect(await runWriteConfigHealth(ctx, { runPostWriteRepairs: false })).toBe(true);
          const snapshot = await readConfigFileSnapshot();
          expect(snapshot.sourceConfig.gateway?.auth?.token).toEqual(
            installed?.sourceConfig.gateway?.auth?.token,
          );
          expect(ctx.configResult.confirmedConfigSource?.hash).toBe(snapshot.hash);
        }
        expect(service.stage).not.toHaveBeenCalled();
        expect(service.restart).not.toHaveBeenCalled();
        const final = await readFiles(paths);
        expect(final[0]).not.toContain(token);
        expect(await runWriteConfigHealth(ctx, { runPostWriteRepairs: false })).toBe(
          outcome !== "validation-refusal",
        );
        expect(await readFiles(paths)).toEqual(final);
      });
    },
  );

  const legacyVersion = "2026.5.16-beta.4";
  const primary = "local-fixture/chat";
  // A chosen primary makes the legacy parent's version override observable.
  it.each([
    { parent: "legacy writable", defer: undefined, model: undefined, stamp: legacyVersion },
    { parent: "explicit deferral", defer: "1", model: undefined, stamp: legacyVersion },
    { parent: "legacy writable", defer: undefined, model: primary, stamp: legacyVersion },
    { parent: "explicit deferral", defer: "1", model: primary, stamp: VERSION },
  ])("keeps update recovery bytes ($parent, primary=$model)", async ({ defer, model, stamp }) => {
    await withDoctorConfigPreflightHome(async (home) => {
      await withEnvAsync(
        {
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
          OPENCLAW_PROFILE: undefined,
          OPENCLAW_NIX_MODE: undefined,
          OPENCLAW_CONFIG_READONLY: undefined,
          OPENCLAW_UPDATE_IN_PROGRESS: "1",
          OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE: "1",
          OPENCLAW_UPDATE_POST_CORE_CONVERGENCE: undefined,
          OPENCLAW_UPDATE_DEFER_CONFIGURED_PLUGIN_INSTALL_REPAIR: defer,
        },
        async () => {
          const configPath = await writeOpenClawConfig(home, {
            meta: { lastTouchedVersion: legacyVersion },
            ...(model ? { agents: { defaults: { model } } } : {}),
            gateway: { mode: "local" },
            plugins: { enabled: false },
          });
          const originalBytes = await fs.readFile(configPath, "utf8");
          const preUpdatePath = `${configPath}.pre-update`;
          await fs.writeFile(preUpdatePath, originalBytes);
          const ctx = await prepareWriterContext(configPath);
          expect(ctx.configResult.sourceLastTouchedVersion).toBe(legacyVersion);
          const initialBaseline = ctx.cfgForPersistence;
          ctx.cfg = { ...ctx.cfg, gateway: { ...ctx.cfg.gateway, port: 19090 } };

          await runWriteConfigHealth(ctx, { runPostWriteRepairs: false });

          const committedBytes = await fs.readFile(configPath, "utf8");
          expect(JSON.parse(committedBytes)).toMatchObject({
            meta: { lastTouchedVersion: stamp },
            gateway: { port: 19090 },
          });
          expect(ctx.cfgForPersistence).not.toBe(initialBaseline);
          expect(ctx.cfgForPersistence).toEqual(ctx.cfg);
          expect(await fs.readFile(`${configPath}.bak`, "utf8")).toBe(originalBytes);
          expect(await fs.readFile(preUpdatePath, "utf8")).toBe(originalBytes);

          await runWriteConfigHealth(ctx, { runPostWriteRepairs: false });
          expect(await fs.readFile(configPath, "utf8")).toBe(committedBytes);
          expect(await fs.readFile(`${configPath}.bak`, "utf8")).toBe(originalBytes);
          expect(await fs.readFile(preUpdatePath, "utf8")).toBe(originalBytes);
        },
      );
    });
  });

  it("refuses mixed include repairs before service changes after an earlier config commit", async () => {
    await withGatewayServiceHome(async (home) => {
      const configPath = await writeOpenClawConfig(home, {
        browser: { $include: "./browser.json" },
        gateway: { mode: "local" },
        plugins: { enabled: false },
      });
      const includePath = path.join(path.dirname(configPath), "browser.json");
      await fs.writeFile(includePath, JSON.stringify({ enabled: true }));
      await fs.writeFile(`${includePath}.bak`, JSON.stringify({ enabled: false }));
      const originalBytes = await fs.readFile(configPath, "utf8");
      const ctx = await prepareWriterContext(configPath);
      ctx.cfg = { ...ctx.cfg, gateway: { ...ctx.cfg.gateway, port: 19090 } };
      await runWriteConfigHealth(ctx, { runPostWriteRepairs: false });
      expect(await fs.readFile(`${configPath}.bak`, "utf8")).toBe(originalBytes);
      const persistedBaseline = ctx.cfgForPersistence;
      const retainedPaths = [configPath, `${configPath}.bak`, includePath, `${includePath}.bak`];
      const retainedBytes = await readFiles(retainedPaths);

      ctx.cfg = { ...ctx.cfg, browser: { ...ctx.cfg.browser, enabled: false } };
      const candidateBeforeService = ctx.cfg;
      planService(home, { OPENCLAW_GATEWAY_TOKEN: "recovered-fixture-token" });
      ctx.prompter.confirmRuntimeRepair = async () => true;

      await runGatewayServicesHealth(ctx);

      expect(ctx.configWriteRefusal).toBe("include-ownership");
      expect(ctx.cfg).toBe(candidateBeforeService);
      expect(ctx.cfgForPersistence).toBe(persistedBaseline);
      expect(ctx.cfg.gateway?.auth?.token).toBeUndefined();
      expectNoServiceChanges();
      expectPersistenceFinding(ctx);
      expect(await readFiles(retainedPaths)).toEqual(retainedBytes);
      expect(await runWriteConfigHealth(ctx, { runPostWriteRepairs: false })).toBe(false);
      expect(await readFiles(retainedPaths)).toEqual(retainedBytes);
    });
  });
});
