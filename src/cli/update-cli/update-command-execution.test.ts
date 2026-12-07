// Install the fixture mocks before loading the execution owner and its dependencies.
import "./update-command-execution.test-support.js";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { mockSystemAccountHome } from "../../daemon/service.test-helpers.js";
import * as gatewayLock from "../../infra/gateway-lock.js";
import * as tempRoot from "../../infra/tmp-openclaw-dir.js";
import * as candidateState from "../../infra/update-candidate-state.js";
import { createUpdateRun } from "../../infra/update-run-ledger.js";
import type { OpenClawDatabaseSchemaPreflight } from "../../state/openclaw-database-preflight.js";
import { withTestDir } from "../../test-helpers/temp-dir.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import * as nodeInstallation from "../../update/installation-identity.js";
import { writeFixtureJson } from "../cli-fixtures.test-support.js";
import { UpdatePreMutationError, type UpdateCommandOptions } from "./shared.js";
import { registerExecutionFailureTests } from "./update-command-execution-failures.test-support.js";
import { registerNativeAdmissionTests } from "./update-command-execution-native-admission.test-support.js";
import { registerExecutionTimeoutTests } from "./update-command-execution-timeouts.test-support.js";
import { executeMutableUpdate } from "./update-command-execution.js";
import { withUpdateCommandExecutor } from "./update-command-executor.js";
import type { updateGitInstall } from "./update-command-git.js";
import { updateStep } from "./update-command-maintenance-fixtures.test-support.js";
import { restoreUpdateNode } from "./update-command-node-service.js";
import type { PackageInstallUpdateParams } from "./update-command-package.js";
import * as readiness from "./update-command-readiness.js";
import { registerServiceCollectionTests } from "./update-command-service-collection.test-support.js";
import type { PreManagedServiceStop } from "./update-command-service.js";

const {
  bindExecutionGuards,
  executionParams,
  inspectOrStopService,
  mocks,
  packageCandidate,
  readyCandidate,
  successfulUpdate,
} = await import("./update-command-execution.test-support.js");

async function execute(params = executionParams("package")) {
  return executeMutableUpdate(await bindExecutionGuards(params));
}

function schemaRefusal(supportedVersion: number): OpenClawDatabaseSchemaPreflight {
  return {
    incompatible: [
      {
        kind: "state",
        path: "/fixture/default/state.sqlite",
        foundVersion: 17,
        supportedVersion,
      },
    ],
    indeterminate: [],
  };
}

function expectNoPackageMutation() {
  expect(mocks.serviceStopped).toBe(false);
  expect(mocks.prepareMutableUpdate).not.toHaveBeenCalled();
  expect(mocks.runPackageUpdate).not.toHaveBeenCalled();
}

function serviceState(
  root: string,
  phase: "inspect" | "prepare" = "prepare",
  fingerprint = "service-fingerprint",
): PreManagedServiceStop {
  return {
    ...inspectOrStopService(phase),
    serviceUpdateVerdict: { kind: "owned", root, fingerprint, refreshDefinition: false },
  };
}

async function runParams(root: string, kind: "package" | "git", state = root) {
  const control = path.join(root, "leases");
  await fs.mkdir(control);
  vi.spyOn(tempRoot, "resolvePreferredOpenClawTmpDir").mockReturnValue(control);
  const env = { OPENCLAW_STATE_DIR: state };
  const params = { ...executionParams(kind), root };
  const run: NonNullable<UpdateCommandOptions["run"]> = {
    runId: createUpdateRun({ trigger: "cli" }, { env }).runId,
    env,
  };
  return { ...params, opts: { ...params.opts, run } };
}

describe("mutable update execution", () => {
  registerServiceCollectionTests();
  it.each(
    (["package", "git"] as const).flatMap((kind) =>
      (["deferred", "advisory", "failure"] as const).map((outcome) => ({ kind, outcome })),
    ),
  )(
    "scopes $kind verification deferral to state contention ($outcome)",
    async ({ kind, outcome }) => {
      const options = executionParams(kind);
      options.opts.restart = options.shouldRestart = false;
      const deferred = updateStep("post-install-verify", {
        command: "verify installed package",
        cwd: options.root,
        exitCode: outcome === "advisory" ? 0 : null,
        durationMs: 0,
        advisory: {
          kind: "recoverable-maintenance" as const,
          message: "State verification deferred to the operator restart.",
        },
      });
      const install = kind === "package" ? mocks.runPackageUpdate : mocks.runGitUpdate;
      const result = {
        ...successfulUpdate,
        ...(outcome === "failure" ? { status: "error", reason: "post-update-failed" } : {}),
        steps: [deferred],
      };
      install.mockResolvedValueOnce(result);
      const execution = await execute(options);
      expect(execution?.result).toMatchObject({
        status: outcome === "deferred" ? "skipped" : outcome === "failure" ? "error" : "ok",
        steps: [deferred],
      });
      expect(execution?.result.reason).toBe(
        outcome === "deferred"
          ? "gateway-readiness-unverified"
          : outcome === "failure"
            ? "post-update-failed"
            : undefined,
      );
    },
  );

  registerExecutionTimeoutTests();

  registerNativeAdmissionTests();
  it("retains the live update run when stopped-service context capture fails", async () => {
    await withTestDir({ prefix: "partial-stop-recovery-owner-" }, async (dir) => {
      const params = await runParams(dir, "package");
      const { runId, env } = params.opts.run;
      mocks.maybeStopService.mockImplementation(async () => ({
        ...serviceState(dir, "prepare", "original"),
        serviceEnv: env,
      }));
      mocks.captureManagedContext.mockRejectedValueOnce(
        new Error("fixture config became unreadable"),
      );
      let recoveryRun: typeof params.opts.run;
      mocks.maybeRestartService.mockImplementation(async (request) => {
        recoveryRun = request.updateRun;
        recoveryRun?.executorFence?.assertCurrent();
        return "healthy";
      });
      await withUpdateCommandExecutor(runId, async (executor) => {
        params.opts.run.executorFence = await executor.enter(dir, { preflight: true });
        const result = await execute(params);
        expect(result?.result.status).toBe("error");
        expect(mocks.maybeRestartService).toHaveBeenCalledOnce();
        expect(recoveryRun).toBe(params.opts.run);
        expect(mocks.serviceStopped).toBe(true);
        expect(mocks.runPackageUpdate).not.toHaveBeenCalled();
      });
    });
  });

  it("refuses service admission before mutable startup housekeeping", async () => {
    mocks.maybeStopService.mockImplementation(async ({ phase, handoffFromGateway }) => {
      if (handoffFromGateway) {
        throw new UpdatePreMutationError("managed-service-preflight", "service owner changed");
      }
      return inspectOrStopService(phase);
    });
    expect(await execute()).toMatchObject({
      mutationStarted: false,
      result: { status: "error", reason: "managed-service-preflight" },
    });
    expectNoPackageMutation();
  });

  it("admits FreeBSD packages with a service advisory and no restart", async () =>
    withEnvAsync(
      {
        OPENCLAW_SUPERVISOR_MODE: undefined,
        OPENCLAW_HOME: undefined,
        OPENCLAW_PROFILE: undefined,
        OPENCLAW_STATE_DIR: undefined,
        OPENCLAW_CONFIG_PATH: undefined,
      },
      async () => {
        mockProcessPlatform("freebsd");
        mockSystemAccountHome();
        const maintenance = await vi.importActual<
          typeof import("./update-command-service-maintenance.js")
        >("./update-command-service-maintenance.js");
        mocks.maybeStopService.mockImplementation(
          maintenance.maybeStopManagedServiceBeforeMutableUpdate,
        );

        const execution = await execute({
          ...executionParams("package"),
          shouldRestart: false,
          opts: { json: true, restart: false },
        });

        expect(execution?.result.status).toBe("ok");
        expect(execution?.preManagedServiceStop).toMatchObject({
          serviceMutationAllowed: false,
          serviceUpdateVerdict: { kind: "unavailable" },
          serviceMutationSkipMessage: expect.stringContaining("rc.d or foreground process owner"),
        });
        expect(execution?.preManagedServiceStop?.serviceMutationSkipMessage).toContain(
          "openclaw gateway stop",
        );
        expect(mocks.serviceStopped).toBe(false);
        expect(mocks.runPackageUpdate).toHaveBeenCalled();
      },
    ));

  it("retains registry schema admission when staged metadata is missing", async () => {
    await withTestDir({ prefix: "openclaw-staged-schema-retention-" }, async (stage) => {
      await writeFixtureJson(path.join(stage, "package.json"), {
        name: "openclaw",
        version: "2026.9.2",
      });
      mocks.checkTargetSchemas.mockImplementation(async (versions) =>
        versions?.state === 15 ? schemaRefusal(15) : { incompatible: [], indeterminate: [] },
      );
      mocks.runPackageUpdate.mockImplementation(packageCandidate(stage));

      const execution = await execute({
        ...executionParams("package"),
        tag: "2026.9.2",
        packageInstallSpec: "openclaw@2026.9.2",
        packageTargetVersion: "2026.9.2",
      });

      expect(mocks.checkCandidate).toHaveBeenCalledOnce();
      expect(execution).toMatchObject({
        mutationStarted: false,
        result: { status: "error", reason: "database-schema-preflight" },
      });
      expect(mocks.serviceStopped).toBe(false);
    });
  });

  it.each([
    { migrating: true, owner: true, retained: false, owned: "none" },
    { migrating: true, owner: false, retained: false, owned: "none" },
    { migrating: false, owner: true, retained: false, owned: "none" },
    { migrating: true, owner: true, retained: true, owned: "none" },
    { migrating: true, owner: true, retained: false, owned: "running" },
    { migrating: true, owner: true, retained: false, owned: "stopped" },
  ] as const)(
    "admits activation only when Doctor can migrate (migrating=$migrating, live owner=$owner, retained=$retained, owned service=$owned)",
    async ({ migrating, owner, retained, owned }) => {
      await withTestDir({ prefix: "migration-owner-" }, async (state) => {
        // A Gateway this update does not stop keeps Doctor out of maintenance.
        vi.stubEnv("OPENCLAW_STATE_DIR", state);
        const external = path.join(state, "..", "archive-data", "openclaw-agent.sqlite");
        const read = vi
          .spyOn(candidateState, "readUpdateStateSchemaVersions")
          .mockImplementation(async ({ onInventory }) => {
            onInventory?.(
              new Map([[external, { spellings: [external], registeredPaths: [external] }]]),
            );
            return [
              {
                path: path.join(state, "state", "openclaw.sqlite"),
                userVersion: 15,
                ...(retained ? { retainedAgentPaths: [external] } : {}),
              },
              { path: external, userVersion: migrating ? 18 : 19 },
            ];
          });
        vi.spyOn(gatewayLock, "readActiveGatewayLockIdentity").mockResolvedValue(
          owner ? { pid: 4242, createdAt: "2026-11-21T00:00:00.000Z", port: 18789 } : undefined,
        );
        mocks.checkCandidate.mockResolvedValue({
          ...readyCandidate([]),
          candidateSchemaVersions: { state: 15, agent: 19 },
        });
        mocks.maybeStopService.mockResolvedValue(
          owned !== "none"
            ? { ...inspectOrStopService("inspect"), stopped: false, running: owned === "running" }
            : {
                stopped: false,
                inspected: false,
                serviceMutationAllowed: false,
                serviceMutationSkipMessage: "service management skipped: non-default install",
              },
        );
        mocks.runPackageUpdate.mockImplementation(packageCandidate(state));
        const params = executionParams("package");
        params.opts.restart = params.shouldRestart = false;

        const execution = await execute(params);

        if (migrating && owner && !retained && owned !== "running") {
          expect(execution).toMatchObject({
            mutationStarted: false,
            result: { status: "error", reason: "database-migration-owner-live" },
          });
          expect(JSON.stringify(execution?.result)).toContain(
            `${external} (schema 18 -> 19), which needs exclusive access to the state, but a Gateway (PID 4242)`,
          );
        } else {
          expect(execution).toMatchObject({ mutationStarted: true, result: { status: "ok" } });
        }
        expect(read).toHaveBeenCalledWith(
          expect.objectContaining({ includeRetainedAgentPaths: true }),
        );
      });
    },
  );

  it.each(["selected", "foreign", "old migrating target", "capable migrating target"] as const)(
    "keeps Doctor exclusive and restores only the %s node package",
    async (installation) => {
      await withTestDir({ prefix: "update-live-node-" }, async (root) => {
        vi.stubEnv("OPENCLAW_STATE_DIR", root);
        vi.spyOn(nodeInstallation, "isNodeOnlyUpdateInstallation").mockResolvedValue(true);
        const params = await runParams(root, "package");
        mocks.maybeStopService.mockResolvedValue({
          stopped: false,
          inspected: true,
          runtimeInspected: true,
          running: false,
          serviceUpdateVerdict: { kind: "absent" },
        });
        if (params.updateInstallKind !== "package") {
          throw new Error("expected a package fixture");
        }
        params.packageInstallTarget = { ...params.packageInstallTarget, packageRoot: root };
        const serviceRoot = installation === "foreign" ? path.join(root, "foreign") : root;
        await fs.mkdir(serviceRoot, { recursive: true });
        await writeFixtureJson(path.join(serviceRoot, "package.json"), {
          name: "openclaw",
          version: "1.0.0",
        });
        const entry = path.join(serviceRoot, "openclaw.mjs");
        const started = path.join(root, "started");
        const db = path.join(root, "live.sqlite");
        await fs.writeFile(
          entry,
          [
            'import fs from "node:fs"; import { DatabaseSync } from "node:sqlite";',
            'if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["node", "start", "--json"])) process.exit(2);',
            `const db = new DatabaseSync(${JSON.stringify(db)}); fs.writeFileSync(${JSON.stringify(started)}, String(db.prepare("SELECT v FROM work").get().v)); db.close();`,
          ].join("\n"),
        );
        // A retained runtime selector does not make the service definition foreign.
        await fs.mkdir(path.join(root, "node-runtime", "current"), { recursive: true });
        mocks.nodeServiceCommand.mockResolvedValue({
          programArguments: [process.execPath, entry, "node", "run"],
          sourcePath: path.join(root, "node.service"),
          environment: { OPENCLAW_SERVICE_KIND: "node", OPENCLAW_STATE_DIR: root },
        });
        let node: DatabaseSync | undefined = new DatabaseSync(db);
        node.exec("CREATE TABLE work (v); BEGIN; SELECT * FROM work;");
        mocks.nodeServiceRuntime.mockImplementation(async () =>
          node || existsSync(started) ? { status: "running", pid: 5151 } : { status: "stopped" },
        );
        mocks.nodeServiceStop.mockImplementation(async () => {
          node?.close();
          node = undefined;
        });
        vi.spyOn(candidateState, "readUpdateStateSchemaVersions").mockResolvedValue([
          {
            path: path.join(root, "state", "openclaw.sqlite"),
            userVersion: installation.endsWith("migrating target") ? 41 : 42,
          },
        ]);
        mocks.checkCandidate.mockResolvedValue({
          ...readyCandidate([]),
          candidateSchemaVersions: { state: 42, agent: 47 },
          nodeServiceCompletion: installation === "capable migrating target",
        });
        mocks.runPackageUpdate.mockImplementation(async (options: PackageInstallUpdateParams) => {
          await options.validateCandidate(root);
          await options.beforeActivate();
          using doctor = new DatabaseSync(db);
          doctor.exec("BEGIN EXCLUSIVE; INSERT INTO work VALUES (42); COMMIT;");
          return successfulUpdate;
        });
        try {
          await withUpdateCommandExecutor(params.opts.run.runId, async (executor) => {
            params.opts.run.executorFence = await executor.enter(root, { preflight: true });
            const execution = await execute(params);
            if (installation === "foreign" || installation === "old migrating target") {
              expect(execution).toMatchObject({
                mutationStarted: false,
                result: {
                  status: "error",
                  reason:
                    installation === "foreign"
                      ? "database-migration-owner-live"
                      : "target-native-unsupported",
                },
              });
              expect(node?.isOpen).toBe(true);
              expect(mocks.nodeServiceStop).not.toHaveBeenCalled();
            } else {
              expect(execution?.result.status).toBe("ok");
              expect(node).toBeUndefined();
              if (!execution?.stoppedNode) {
                throw new Error("Missing node stop receipt");
              }
              await restoreUpdateNode(
                execution.stoppedNode,
                root,
                params.opts.run,
                () => {},
                10_000,
                process.execPath,
              );
              expect(await fs.readFile(started, "utf8")).toBe("42");
            }
          });
        } finally {
          node?.close();
        }
      });
    },
  );

  it.each([
    { node: "running", nodeState: "same" },
    { node: "running", nodeState: "alias" },
    { node: "running", nodeState: "other" },
    { node: "running", nodeState: "default" },
    { node: "stopped", nodeState: "same" },
  ] as const)(
    "refuses before the Gateway stops while a node service keeps the state open (node=$node, node state=$nodeState)",
    async ({ node, nodeState }) => {
      await withTestDir({ prefix: "update-node-" }, async (state) => {
        // The node host keeps openclaw.sqlite open, so update Doctor cannot take exclusion.
        vi.stubEnv("OPENCLAW_STATE_DIR", state);
        const alias = path.join(path.dirname(state), `${path.basename(state)}-alias`);
        await fs.symlink(state, alias);
        const nodeStateDir = { same: state, alias, other: path.join(state, "other") };
        mocks.nodeServiceCommand.mockResolvedValue({
          programArguments: ["node", "openclaw.mjs", "node", "run"],
          // A default node omits the selector and must not inherit this CLI's.
          environment: {
            OPENCLAW_SERVICE_KIND: "node",
            ...(nodeState === "default" ? {} : { OPENCLAW_STATE_DIR: nodeStateDir[nodeState] }),
          },
        });
        mocks.nodeServiceRuntime.mockResolvedValue({ status: node, pid: 5151 });
        mocks.runPackageUpdate.mockImplementation(packageCandidate(state));
        const params = executionParams("package");
        params.opts.restart = params.shouldRestart = false;

        const execution = await execute(params);

        const refused = node === "running" && (nodeState === "same" || nodeState === "alias");
        if (refused) {
          expect(execution).toMatchObject({
            mutationStarted: false,
            result: { status: "error", reason: "database-migration-owner-live" },
          });
          expect(JSON.stringify(execution?.result)).toContain(
            `needs exclusive access to ${path.join(state, "state", "openclaw.sqlite")}, but the node host service (PID 5151) keeps it open`,
          );
        } else {
          expect(execution).toMatchObject({ mutationStarted: true, result: { status: "ok" } });
        }
        expect(mocks.serviceStopped).toBe(!refused);
      });
    },
  );

  it.each([false, true])(
    "keeps plugin availability advisory (incompatible=%s)",
    async (incompatible) =>
      withTestDir({ prefix: "plugin-admission-" }, async (installPath) => {
        await writeFixtureJson(path.join(installPath, "package.json"), {
          name: "@example/demo",
          version: "1.0.0",
          openclaw: incompatible
            ? { install: { minHostVersion: ">=1.0.2" } }
            : { compat: { pluginApi: ">=1.0.0" } },
        });
        mocks.pluginRecords.mockResolvedValue({
          demo: { source: "npm", spec: "@example/demo@1.0.1", version: "1.0.0", installPath },
        });
        mocks.pluginTargets.mockResolvedValue([{ pluginId: "demo", spec: "@example/demo@1.0.1" }]);
        mocks.npmMetadata.mockResolvedValue({
          ok: false,
          category: "metadata-env",
          error: "ECONNRESET",
        });
        const actual = await vi.importActual<typeof import("./update-command-plugin-preflight.js")>(
          "./update-command-plugin-preflight.js",
        );
        mocks.pluginPreflight.mockImplementation(actual.preflightConfiguredNpmPluginTargets);
        expect((await execute())?.result.status).toBe("ok");
        expect(mocks.serviceStopped).toBe(false);
        expect(mocks.npmMetadata).toHaveBeenCalledTimes(incompatible ? 1 : 0);
        const warnings = await mocks.pluginPreflight.mock.results[0]?.value;
        if (incompatible) {
          expect(warnings).toMatchObject([
            {
              pluginId: "demo",
              reason: expect.stringContaining("registry could not be reached: ECONNRESET"),
            },
          ]);
          expect(mocks.runtimeError).toHaveBeenCalledWith(warnings[0].message);
        } else {
          expect(warnings).toEqual([]);
        }
      }),
  );

  it("preserves a plugin preflight failure before mutation", async () => {
    const failure = new Error("registry connection failed");
    mocks.pluginPreflight.mockRejectedValueOnce(failure);
    const execution = await execute();
    expect(execution?.result).toMatchObject({ status: "error", reason: "update-failed" });
    expect(execution?.failure?.cause).toBe(failure);
    expectNoPackageMutation();
  });

  it("waits for plugin availability before preparing a package update", async () => {
    const available = createDeferred<[]>();
    mocks.pluginPreflight.mockImplementation(() => available.promise);
    const execution = executeMutableUpdate(await bindExecutionGuards(executionParams("package")));
    try {
      await vi.waitFor(() => expect(mocks.pluginPreflight).toHaveBeenCalledOnce());
      expectNoPackageMutation();
    } finally {
      available.resolve([]);
    }
    expect((await execution)?.result).toBe(successfulUpdate);
    expect(mocks.runPackageUpdate).toHaveBeenCalledOnce();
  });

  registerExecutionFailureTests();

  it.each([false, true])(
    "checks Git schema compatibility before activation: incompatible=%s",
    async (incompatible) => {
      await withTestDir({ prefix: "git-selection-online-" }, async (root) => {
        const events: string[] = [];
        const target = { schemaVersions: { state: 14, agent: 18 } };
        const onActivation = vi.fn();
        mocks.checkTargetSchemas.mockImplementation(async (versions) => {
          expect(mocks.serviceStopped).toBe(false);
          expect(versions).toEqual(target.schemaVersions);
          events.push("activation-schema");
          return incompatible ? schemaRefusal(14) : { incompatible: [], indeterminate: [] };
        });
        mocks.maybeStopService.mockImplementation(async ({ phase }) => {
          if (phase === "prepare") {
            events.push("stop");
          }
          return serviceState(root, phase);
        });
        // The predecessor-readiness suite owns real HTTP probes; this case owns activation order.
        vi.spyOn(readiness, "verifyPreviousGatewayForUpdate").mockImplementation(
          async ({ assertCurrent }) => {
            assertCurrent?.();
            expect(mocks.serviceStopped).toBe(false);
            events.push("verified");
            return true;
          },
        );
        mocks.runGitUpdate.mockImplementation(
          async (params: Parameters<typeof updateGitInstall>[0]) => {
            await params.inspectGitTarget(target);
            events.push("git");
            expect(mocks.serviceStopped).toBe(false);
            await params.beforeGitMutation(target);
            return { ...successfulUpdate, mode: "git" };
          },
        );

        const params = {
          ...(await runParams(root, "git", path.join(root, "state"))),
          onActivation,
        };
        const execution = await withUpdateCommandExecutor(
          params.opts.run.runId,
          async (executor) => {
            mocks.prepareMutableUpdate.mockImplementation(async (_env, _timeout, admitExecutor) => {
              events.push("mutable-prepare");
              admitExecutor(await executor.enter(root));
            });
            return execute(params);
          },
        );

        // A Git release activates beside the serving Gateway: it neither verifies nor stops it.
        expect(events).toEqual([
          "mutable-prepare",
          "git",
          "activation-schema",
          ...(incompatible ? [] : ["mutable-prepare"]),
        ]);
        expect(execution?.previousVerified).toBe(false);
        expect(onActivation).toHaveBeenCalledTimes(incompatible ? 0 : 1);
        expect(execution, JSON.stringify(execution?.failure)).toMatchObject({
          mutationStarted: !incompatible,
          result: { status: incompatible ? "error" : "ok", mode: "git" },
        });
        if (incompatible) {
          expect(execution?.result.reason).toBe("database-schema-preflight");
        }
        expect(mocks.runPackageUpdate).not.toHaveBeenCalled();
      });
    },
  );

  it.each(
    (["git", "package"] as const).flatMap((kind) =>
      (["postgres-held", "postgres-free", "sqlite-held"] as const).map((scenario) => ({
        kind,
        scenario,
      })),
    ),
  )(
    "settles PostgreSQL capture ownership before replacing a $kind install ($scenario)",
    async ({ kind, scenario }) =>
      withTestDir({ prefix: "postgres-capture-ownership-" }, async (root) => {
        const refused = scenario === "postgres-held";
        const params = await runParams(root, kind);
        const { env } = params.opts.run;
        await writeFixtureJson(path.join(root, "openclaw.json"), {
          database: {
            engine: scenario === "sqlite-held" ? "sqlite" : "postgres",
            postgres: { connection: "postgresql://synthetic.invalid/update-capture" },
          },
        });
        // Only the stopped control lets the updater release the simulated Gateway owner.
        mocks.maybeStopService.mockImplementation(async ({ phase }) => ({
          ...inspectOrStopService(scenario === "postgres-free" ? phase : "inspect"),
          running: false,
          serviceEnv: env,
          serviceUpdateVerdict: { kind: "absent" },
        }));
        const acquire = gatewayLock.acquireGatewayLock;
        vi.spyOn(gatewayLock, "acquireGatewayLock").mockImplementation(async (options) =>
          scenario !== "postgres-free" && options?.role === "sqlite-maintenance"
            ? null
            : acquire(options),
        );
        const events: string[] = [];
        const target = { schemaVersions: { state: 15, agent: 19 } };
        mocks.runGitUpdate.mockImplementation(
          async (options: Parameters<typeof updateGitInstall>[0]) => {
            await options.inspectGitTarget(target);
            await options.beforeGitMutation(target);
            events.push("install-replaced");
            return { ...successfulUpdate, mode: "git" };
          },
        );
        mocks.runPackageUpdate.mockImplementation(async (options: PackageInstallUpdateParams) => {
          await options.validateCandidate(root);
          await options.beforeActivate();
          events.push("install-replaced");
          return successfulUpdate;
        });
        const execution = await withUpdateCommandExecutor(
          params.opts.run.runId,
          async (executor) => {
            params.opts.run.executorFence = await executor.enter(root);
            return execute(params);
          },
        );

        // A Git release never stops the serving Gateway: it keeps its own release.
        expect(mocks.serviceStopped).toBe(scenario === "postgres-free" && kind === "package");
        expect(events).toEqual(refused ? [] : ["install-replaced"]);
        expect(execution, JSON.stringify(execution?.failure)).toMatchObject({
          mutationStarted: !refused,
          result: refused
            ? { status: "error", reason: "database-engine-preflight" }
            : { status: "ok" },
        });
        if (refused) {
          expect(execution?.failure?.detail).toContain("exclusive state ownership");
          expect(execution?.failure?.detail).toMatch(/Stop the Gateway through its service owner/);
        }
      }),
  );

  it.each(
    (["git", "package"] as const).flatMap((kind) =>
      (["absent", "owned", "unresolved"] as const).map((verdict) => ({ kind, verdict })),
    ),
  )(
    "refuses a held PostgreSQL owner before $kind validation when $verdict service cannot stop",
    async ({ kind, verdict }) =>
      withTestDir({ prefix: "postgres-capture-early-" }, async (root) => {
        const params = { ...(await runParams(root, kind)), shouldRestart: verdict === "absent" };
        const { env } = params.opts.run;
        await writeFixtureJson(path.join(root, "openclaw.json"), {
          database: {
            engine: "postgres",
            postgres: { connection: "postgresql://synthetic.invalid/update-capture" },
          },
        });
        // An absent service or --no-restart cannot release the held owner.
        mocks.maybeStopService.mockImplementation(async () => ({
          ...inspectOrStopService("inspect"),
          running: verdict !== "absent",
          serviceEnv: env,
          serviceUpdateVerdict:
            verdict === "absent"
              ? { kind: "absent" }
              : { kind: verdict, root, fingerprint: "fixture", refreshDefinition: false },
        }));
        const acquire = gatewayLock.acquireGatewayLock;
        vi.spyOn(gatewayLock, "acquireGatewayLock").mockImplementation(async (options) =>
          options?.role === "sqlite-maintenance" ? null : acquire(options),
        );
        const events: string[] = [];
        let refusal = "";
        mocks.runGitUpdate.mockImplementation(
          async (options: Parameters<typeof updateGitInstall>[0]) => {
            await options.inspectGitTarget({ schemaVersions: { state: 15, agent: 19 } });
            await options.validateCandidate!(root);
            events.push("validated");
            return { ...successfulUpdate, mode: "git" };
          },
        );
        // The package runner reports a thrown validation error as its own failed step.
        mocks.runPackageUpdate.mockImplementation(async (options: PackageInstallUpdateParams) => {
          try {
            await options.validateCandidate(root);
          } catch (error) {
            refusal = String(error);
            return { ...successfulUpdate, status: "error", reason: "global-install-failed" };
          }
          events.push("validated");
          return successfulUpdate;
        });
        const execution = await withUpdateCommandExecutor(
          params.opts.run.runId,
          async (executor) => {
            params.opts.run.executorFence = await executor.enter(root);
            return execute(params);
          },
        );

        expect(mocks.checkCandidate).not.toHaveBeenCalled();
        expect(events).toEqual([]);
        expect(execution, JSON.stringify(execution?.failure)).toMatchObject({
          mutationStarted: false,
          result: { status: "error", reason: "database-engine-preflight" },
        });
        expect(kind === "git" ? execution?.failure?.detail : refusal).toContain(
          "exclusive state ownership",
        );
      }),
  );

  it.each(["owned", "unresolved"] as const)(
    "keeps candidate validation when a running %s service will release the owner",
    async (verdict) =>
      withTestDir({ prefix: "postgres-capture-managed-" }, async (root) => {
        const params = await runParams(root, "package");
        mocks.nativeSupport.mockResolvedValue(true);
        const { env } = params.opts.run;
        await writeFixtureJson(path.join(root, "openclaw.json"), {
          database: {
            engine: "postgres",
            postgres: { connection: "postgresql://synthetic.invalid/update-capture" },
          },
        });
        mocks.maybeStopService.mockImplementation(async ({ phase }) => {
          const state = { ...inspectOrStopService(phase), serviceEnv: env };
          if (verdict === "unresolved") {
            state.serviceUpdateVerdict = { kind: "unresolved", root, fingerprint: "fixture" };
          }
          return state;
        });
        const acquire = gatewayLock.acquireGatewayLock;
        vi.spyOn(gatewayLock, "acquireGatewayLock").mockImplementation(async (options) =>
          options?.role === "sqlite-maintenance" && !mocks.serviceStopped ? null : acquire(options),
        );
        const events: string[] = [];
        mocks.runPackageUpdate.mockImplementation(async (options: PackageInstallUpdateParams) => {
          await options.validateCandidate(root);
          events.push("validated");
          return successfulUpdate;
        });
        const execution = await withUpdateCommandExecutor(
          params.opts.run.runId,
          async (executor) => {
            params.opts.run.executorFence = await executor.enter(root);
            return execute(params);
          },
        );

        expect(events, JSON.stringify(execution?.failure)).toEqual(["validated"]);
        expect(execution?.result.reason).not.toBe("database-engine-preflight");
      }),
  );
});
