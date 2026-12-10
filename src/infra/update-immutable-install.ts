import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { UpdateImmutableInstall } from "../../packages/gateway-protocol/src/schema/config.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { requireDirectorySync, syncDirectory } from "./directory-durability.js";
import { hasErrnoCode } from "./errno.js";
import type { InstallOwner } from "./install-owner.js";
import {
  packageActivationRuntimeIdentity,
  resolveImmutableRecoveryCommand,
} from "./package-update-activation-paths.js";
import type { ImmutableUpdateCoverage } from "./update-immutable-inspection.js";
import { readImmutableInstallRecord } from "./update-immutable-install-record.js";
import type {
  ImmutableInstallDescriptor,
  ImmutableInstallRecord,
} from "./update-immutable-install-schema.js";
import {
  assertImmutableDescriptorCurrent,
  readImmutableLayout,
  directoryIdentity,
} from "./update-immutable-layout.js";
import { withImmutableUpdateOwner } from "./update-immutable-owner.js";
import { UPDATE_RUNNER_TIMEOUT_MS } from "./update-run-timeouts.js";
import { resolveGitNoLazyFetchArgs, type StepFactory } from "./update-runner-git-commands.js";
import type { CommandRunner } from "./update-runner-types.js";
import type { UpdateStepResult } from "./update-step-result.js";

const SHA = /^[a-f0-9]{40}$/u;
// Only owner-authored reason codes belong in broadly visible status, never stored error text.
const PUBLIC_ACTIVATION_FAILURES = new Set([
  "activation-interrupted",
  "candidate-start-failed",
  "candidate-still-starting",
  "candidate-verification-failed",
  "candidate-verification-pending",
  "post-start-canary-unverified",
  "post-start-generation-unverified",
  "predecessor-verification-failed",
  "recovery-verification-pending",
  "rollback-verification-pending",
  "verification-pending",
]);
const SOURCE = "https://github.com/openclaw/openclaw.git";

function inspectEntry(file: string, allowNotDirectory = false) {
  return fs.lstat(file).catch((error: unknown) => {
    if (hasErrnoCode(error, "ENOENT") || (allowNotDirectory && hasErrnoCode(error, "ENOTDIR"))) {
      return null;
    }
    throw error;
  });
}

export function projectImmutableInstall(record: ImmutableInstallRecord): UpdateImmutableInstall {
  const { descriptor, prepared } = record;
  const result: UpdateImmutableInstall = {
    root: descriptor.root,
    currentSha: descriptor.current.sha,
    currentPath: descriptor.current.path,
    ...(descriptor.activationEnabled ? { activationEnabled: true } : {}),
  };
  const operation = record.activation?.operation;
  if (operation) {
    result.activation = {
      operationId: operation.operationId,
      phase: operation.phase,
      previousSha: operation.previous.sha,
      candidateSha: operation.candidate.sha,
      ...(operation.failure !== undefined
        ? {
            failure: PUBLIC_ACTIVATION_FAILURES.has(operation.failure)
              ? operation.failure
              : "details-withheld",
          }
        : {}),
      recoveryCommand: resolveImmutableRecoveryCommand(operation.recovery, descriptor),
    };
  }
  const lastResult = record.activation?.lastResult;
  if (lastResult) {
    result.lastActivation = {
      operationId: lastResult.operationId,
      outcome: lastResult.outcome,
      selectedSha: lastResult.selectedSha,
      verifiedAtMs: lastResult.verifiedAtMs,
      ...(lastResult.gateway
        ? {
            gateway: {
              pid: lastResult.gateway.pid,
              bootId: lastResult.gateway.bootId,
              version: lastResult.gateway.version,
              buildId: lastResult.gateway.buildId,
            },
          }
        : {}),
    };
  }
  if (prepared) {
    result.prepared = {
      sha: prepared.sha,
      path: prepared.path,
      buildDigest: prepared.buildDigest,
      preparedAtMs: prepared.preparedAtMs,
    };
  }
  if (descriptor.releaseRetention) {
    result.releaseRetention = {
      ...descriptor.releaseRetention,
      generations: record.releases ?? [],
    };
  }
  return result;
}

export async function installationRoot(input: string): Promise<string | null> {
  const root = path.resolve(input);
  if (
    path.basename(path.dirname(root)) === "releases" &&
    /^[a-f0-9]{40}$/iu.test(path.basename(root))
  ) {
    return path.dirname(path.dirname(root));
  }
  if (path.basename(root) === "current") {
    const stat = await inspectEntry(root);
    if (stat?.isSymbolicLink()) {
      return path.dirname(root);
    }
  }
  const current = await inspectEntry(path.join(root, "current"), true);
  if (!current) {
    return null;
  }
  const releases = await inspectEntry(path.join(root, "releases"));
  return releases ? root : null;
}

/** Shape is only a hint. Unadopted releases must never fall through to mutable Git. */
export async function inspectImmutableInstall(
  root: string,
  options: { allowExternalOwner?: boolean } = {},
): Promise<(UpdateImmutableInstall & { installOwner?: InstallOwner }) | null> {
  const installation = await installationRoot(root);
  if (!installation) {
    return null;
  }
  const record = await readImmutableInstallRecord(installation);
  if (!record) {
    if (options.allowExternalOwner) {
      const layout = readImmutableLayout(installation);
      return {
        root: installation,
        currentSha: layout.current.sha,
        currentPath: layout.current.path,
        installOwner: {
          schemaVersion: 1,
          owner: "immutable-deployer",
          displayName: "immutable release deployment owner",
          updateHint:
            "Update through the deployment owner. Native updates require explicit adoption after its previous updater has stopped.",
        },
      };
    }
    throw new Error(
      "Immutable release layout is not adopted. Use openclaw update adopt-immutable after its previous updater has stopped.",
    );
  }
  const operation = record.activation?.operation;
  if (operation?.pointerIntent) {
    const layout = readImmutableLayout(record.descriptor.root);
    const intent = operation.pointerIntent;
    const selected =
      intent.targetSha === operation.candidate.sha ? operation.candidate : operation.previous;
    if (
      layout.current.pointerIdentity === intent.temporaryIdentity &&
      layout.current.sha === selected.sha &&
      layout.current.identity === selected.identity
    ) {
      const descriptor = {
        ...record.descriptor,
        current: { ...layout.current, buildDigest: selected.buildDigest },
      };
      assertImmutableDescriptorCurrent(descriptor);
      return projectImmutableInstall({ ...record, descriptor });
    }
  }
  assertImmutableDescriptorCurrent(record.descriptor);
  return projectImmutableInstall(record);
}

function requireUpdater(): void {
  if (process.platform !== "linux" || process.geteuid?.() !== 0) {
    throw new Error(
      "Immutable preparation and adoption require the root updater on Linux; the current Gateway remains running.",
    );
  }
}

export async function adoptImmutableInstall(params: {
  root: string;
  service: ImmutableInstallDescriptor["service"];
  runtime: string;
  build?: ImmutableInstallDescriptor["build"];
  previousUpdaterStopped: true;
  enableActivation?: boolean;
  inspectReleaseRetention?: boolean;
}): Promise<UpdateImmutableInstall> {
  requireUpdater();
  const {
    installImmutableLauncher,
    verifyImmutableGeneration,
    assertImmutableGenerationControlVersion,
  } = await import("./update-immutable-generation.js");
  const { readImmutableService } = await import("./update-immutable-service.js");
  const { ImmutableInstallDescriptorSchema } = await import("./update-immutable-install-schema.js");
  if (!params.previousUpdaterStopped) {
    throw new Error("The previous updater must be stopped before adoption.");
  }
  const root = await fs.realpath(params.root);
  if (params.inspectReleaseRetention) {
    if (!params.enableActivation) {
      throw new Error("Release retention inspection requires --enable-activation.");
    }
    // Check the installed bridge before executor admission can create metadata.
    const layout = readImmutableLayout(root);
    await assertImmutableGenerationControlVersion(layout.current.path, 3);
    const existing = await readImmutableInstallRecord(root);
    if (existing?.activation?.operation || existing?.descriptor.version === 1) {
      throw new Error(
        "Complete version-2 bridge activation and recovery before adopting retention inspection.",
      );
    }
  }
  return withImmutableUpdateOwner(root, async (assertOwner) => {
    const layout = readImmutableLayout(root);
    const runtime = await fs.realpath(params.runtime);
    const runtimeStat = await fs.lstat(runtime);
    if (
      !runtimeStat.isFile() ||
      runtimeStat.uid !== 0 ||
      (runtimeStat.mode & 0o022) !== 0 ||
      runtime.startsWith(`${root}/`)
    ) {
      throw new Error("Immutable installation requires a protected external Node runtime.");
    }
    for (let parent = path.dirname(runtime); ; parent = path.dirname(parent)) {
      directoryIdentity(parent);
      if (parent === path.dirname(parent)) {
        break;
      }
    }
    const generation = await verifyImmutableGeneration(layout.current.path, layout.current.sha);
    const descriptor: ImmutableInstallDescriptor = {
      version: params.inspectReleaseRetention ? 3 : params.enableActivation ? 2 : 1,
      ...(params.enableActivation ? { activationEnabled: true as const } : {}),
      ...(params.inspectReleaseRetention
        ? {
            releaseRetention: {
              version: 1 as const,
              mode: "inspect" as const,
              keepVerifiedGenerations: 3 as const,
              pins: [],
            },
          }
        : {}),
      kind: "immutable",
      root,
      ...layout,
      current: { ...layout.current, buildDigest: generation.buildDigest },
      service: params.service,
      runtime: { path: runtime, identity: packageActivationRuntimeIdentity(runtime) },
      source: SOURCE,
      ...(params.build ? { build: params.build } : {}),
    };
    ImmutableInstallDescriptorSchema.parse(descriptor);
    const assertCurrent = () => {
      assertOwner();
      assertImmutableDescriptorCurrent(descriptor);
    };
    const {
      createImmutableInstallRecord,
      updateImmutableInstallRecord,
      assertImmutableInstallRecordCurrent,
    } = await import("./package-update-activation-immutable.js");
    const existing = await readImmutableInstallRecord(root);
    if (existing?.descriptor.releaseRetention) {
      descriptor.version = existing.descriptor.version;
      descriptor.activationEnabled = existing.descriptor.activationEnabled;
      descriptor.releaseRetention = existing.descriptor.releaseRetention;
    }
    if (descriptor.version === 3) {
      await assertImmutableGenerationControlVersion(layout.current.path, 3);
    }
    assertCurrent();
    if (existing) {
      if (existing.activation?.operation) {
        throw new Error("Immutable activation recovery is pending; run openclaw update recover.");
      }
      const {
        version: _version,
        activationEnabled: _enabled,
        current: previous,
        releaseRetention: _retention,
        ...original
      } = existing.descriptor;
      const {
        version: _nextVersion,
        activationEnabled: _nextEnabled,
        current: selected,
        releaseRetention: _nextRetention,
        ...requested
      } = descriptor;
      const retentionUpgrade =
        params.inspectReleaseRetention && !existing.descriptor.releaseRetention;
      const upgrade =
        (params.enableActivation && existing.descriptor.version === 1) || retentionUpgrade;
      if (
        !isDeepStrictEqual(original, requested) ||
        ((!upgrade || retentionUpgrade) && !isDeepStrictEqual(previous, selected))
      ) {
        throw new Error("Existing immutable adoption differs; preserve its original owner.");
      }
      if (upgrade) {
        const { withGatewayServiceOperationLock } =
          await import("../daemon/service-operation-lock.js");
        const { inspectImmutableActivationService, assertImmutableServiceProcessCurrent } =
          await import("./update-immutable-service.js");
        return withGatewayServiceOperationLock(
          { OPENCLAW_SYSTEMD_UNIT: descriptor.service.unit },
          async (assertNative) => {
            const assertUpgrade = () => {
              assertCurrent();
              assertNative();
              assertImmutableInstallRecordCurrent(existing, assertCurrent);
              if (directoryIdentity(previous.path) !== previous.identity) {
                throw new Error(
                  "Previous sealed immutable generation changed; adoption is unchanged.",
                );
              }
            };
            assertUpgrade();
            const retained =
              previous.path === selected.path
                ? generation
                : await verifyImmutableGeneration(previous.path, previous.sha);
            assertUpgrade();
            if (
              retained.identity !== previous.identity ||
              retained.buildDigest !== previous.buildDigest
            ) {
              throw new Error(
                "Previous sealed immutable generation changed; adoption is unchanged.",
              );
            }
            const service = await inspectImmutableActivationService({
              descriptor,
              generationPath: selected.path,
              assertCurrent: assertUpgrade,
            });
            const assertServing = () => {
              assertUpgrade();
              assertImmutableServiceProcessCurrent(service);
            };
            assertServing();
            await installImmutableLauncher({
              root,
              runtimePath: runtime,
              upgrade: {
                version: existing.descriptor.version === 1 ? 1 : 2,
                assertCurrent: assertServing,
              },
            });
            assertServing();
            const prepared = existing.prepared;
            const selectedPrepared =
              prepared?.sha === selected.sha &&
              prepared.path === selected.path &&
              prepared.identity === selected.identity &&
              prepared.buildDigest === selected.buildDigest;
            const { pointerIdentity: _pointerIdentity, ...predecessor } = previous;
            return projectImmutableInstall(
              updateImmutableInstallRecord(
                existing,
                {
                  ...existing,
                  descriptor,
                  prepared: selectedPrepared ? null : prepared,
                  ...(previous.sha !== selected.sha
                    ? { activation: { ...existing.activation, previous: predecessor } }
                    : {}),
                },
                assertServing,
              ),
            );
          },
        );
      }
    }
    await readImmutableService(descriptor.service, root, descriptor.current.path, runtime);
    assertCurrent();
    await installImmutableLauncher({ root, runtimePath: runtime });
    assertCurrent();
    return projectImmutableInstall(
      existing ?? createImmutableInstallRecord(descriptor, assertCurrent),
    );
  });
}

export type ImmutableUpdateResult = {
  status: "prepared" | "already-current" | "dry-run" | "error";
  reason?: string;
  installation: UpdateImmutableInstall;
  targetSha?: string;
  steps: UpdateStepResult[];
  warnings: string[];
  coverage?: ImmutableUpdateCoverage;
};

/** Build and record a sealed generation without stopping or selecting it. */
export async function prepareImmutableUpdate(params: {
  root: string;
  sha?: string;
  dryRun?: boolean;
  timeoutMs?: number;
  onWarning?: (warning: string) => void;
}): Promise<ImmutableUpdateResult> {
  const installation = await inspectImmutableInstall(params.root);
  if (!installation) {
    throw new Error("Installation is not an adopted immutable release.");
  }
  const steps: UpdateStepResult[] = [];
  const warnings: string[] = [];
  const warn = (warning: string) => {
    warnings.push(warning);
    params.onWarning?.(warning);
  };
  let targetSha: string | undefined;
  const result = (
    status: ImmutableUpdateResult["status"],
    reason?: string,
  ): ImmutableUpdateResult => ({ status, reason, installation, targetSha, steps, warnings });
  const preparedResult = (record: ImmutableInstallRecord): ImmutableUpdateResult => ({
    ...result("prepared", "activation unavailable"),
    installation: projectImmutableInstall(record),
  });
  try {
    if (params.sha !== undefined && !SHA.test(params.sha)) {
      throw new Error("--sha requires a full lowercase 40-hex commit SHA.");
    }
    const { buildUpdateCommandRunner, runStep } = await import("./update-runner-command.js");
    const {
      copyImmutableGeneration,
      resolveImmutableGenerationEnv,
      sealImmutableGeneration,
      verifyImmutableGeneration,
      assertImmutableGenerationControlVersion,
      recordImmutableOperatorBuild,
    } = await import("./update-immutable-generation.js");
    const runner = await buildUpdateCommandRunner();
    const defaultCommandEnv = resolveImmutableGenerationEnv({
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1",
    });
    const timeoutMs = params.timeoutMs ?? UPDATE_RUNNER_TIMEOUT_MS;
    const runIsolatedCommand: CommandRunner = (argv, options) =>
      runner.runCommand(argv, {
        ...options,
        baseEnv: {},
        env: resolveImmutableGenerationEnv({ ...defaultCommandEnv, ...options.env }),
      });
    let noLazyFetchArgs: Promise<string[]> | undefined;
    const runCommand: CommandRunner = async (argv, options) => {
      if (argv[0] !== "git") {
        return runIsolatedCommand(argv, options);
      }
      noLazyFetchArgs ??= resolveGitNoLazyFetchArgs(runIsolatedCommand, {
        cwd: installation.root,
        timeoutMs,
      });
      return runIsolatedCommand(
        [
          "git",
          ...(await noLazyFetchArgs),
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "submodule.recurse=false",
          ...argv.slice(1),
        ],
        options,
      );
    };
    const step: StepFactory = (name, argv, cwd, env) => ({
      name,
      argv,
      cwd,
      env,
      runCommand,
      timeoutMs,
      results: steps,
      stepIndex: steps.length,
      totalSteps: 0,
    });
    const command = async (name: string, argv: string[], cwd: string) => {
      const outcome = await runStep(step(name, argv, cwd));
      if (outcome.exitCode !== 0 || (outcome.termination && outcome.termination !== "exit")) {
        throw new Error(`${name} failed; current was not modified.`);
      }
      return outcome.stdoutTail?.trim() ?? "";
    };
    targetSha = params.sha;
    if (!targetSha) {
      const head = await command(
        "immutable-resolve-main",
        ["git", "ls-remote", "--exit-code", SOURCE, "refs/heads/main"],
        installation.root,
      );
      const match = head.match(/^([a-f0-9]{40})\s+refs\/heads\/main$/u);
      if (!match?.[1]) {
        throw new Error("Official main did not resolve to one exact commit.");
      }
      targetSha = match[1];
    }
    if (params.dryRun) {
      const { inspectImmutableUpdateCoverage } = await import("./update-immutable-inspection.js");
      return {
        ...result("dry-run", "inspection-only; no preparation or activation"),
        coverage: await inspectImmutableUpdateCoverage({ root: installation.root, targetSha }),
      };
    }
    requireUpdater();
    const { readImmutableService } = await import("./update-immutable-service.js");
    const { runImmutableBuild } = await import("./update-immutable-build.js");
    const { resolveImmutableOperatorBuildAccount } =
      await import("./update-immutable-build-account.js");
    const { readGitTargetSchemaVersions } = await import("./update-runner-git-schema.js");
    const selectedSha = targetSha;
    const admitted = await readImmutableInstallRecord(installation.root);
    if (!admitted) {
      throw new Error("Immutable adoption record disappeared.");
    }
    const needsBuild =
      selectedSha !== admitted.descriptor.current.sha &&
      !(await inspectEntry(path.join(installation.root, "releases", selectedSha)));
    const operator =
      needsBuild && !admitted.descriptor.build
        ? await resolveImmutableOperatorBuildAccount(admitted.descriptor)
        : undefined;
    if (operator) {
      warn(
        `The isolated build account is missing; building as ${operator.account} (uid ${operator.uid}, gid ${operator.gid}) (built-by: operator; isolation: none). See https://docs.openclaw.ai/cli/update#immutable-release-installations for build-account provisioning status.`,
      );
    }
    return await withImmutableUpdateOwner(installation.root, async (assertOwner) => {
      const record = await readImmutableInstallRecord(installation.root);
      if (!record) {
        throw new Error("Immutable adoption record disappeared.");
      }
      if (record.activation?.operation) {
        throw new Error("Immutable activation recovery is pending; run openclaw update recover.");
      }
      const descriptor = record.descriptor;
      if (!isDeepStrictEqual(descriptor, admitted.descriptor)) {
        throw new Error(
          "Immutable installation changed after build account selection; retry update.",
        );
      }
      if ((await fs.realpath(process.execPath)) !== descriptor.runtime.path) {
        throw new Error(
          `Run preparation with the adopted Node executable: ${descriptor.runtime.path}`,
        );
      }
      const assertCurrent = () => {
        assertOwner();
        assertImmutableDescriptorCurrent(descriptor);
      };
      const verifyService = () =>
        readImmutableService(
          descriptor.service,
          descriptor.root,
          descriptor.current.path,
          descriptor.runtime.path,
        );
      assertCurrent();
      await verifyService();
      const current = await verifyImmutableGeneration(
        descriptor.current.path,
        descriptor.current.sha,
        runCommand,
      );
      if (current.buildDigest !== descriptor.current.buildDigest) {
        throw new Error("Current sealed generation has changed since adoption.");
      }
      await assertImmutableGenerationControlVersion(descriptor.current.path, descriptor.version);
      assertCurrent();
      if (selectedSha === descriptor.current.sha) {
        return result("already-current");
      }
      const destination = path.join(descriptor.root, "releases", selectedSha);
      if (await inspectEntry(destination)) {
        if (record.prepared?.sha !== selectedSha) {
          throw new Error(
            "Generation already exists without a matching preparation receipt; preserved for inspection.",
          );
        }
        const existing = await verifyImmutableGeneration(destination, selectedSha, runCommand);
        await assertImmutableGenerationControlVersion(destination, descriptor.version);
        if (
          existing.identity !== record.prepared.identity ||
          existing.buildDigest !== record.prepared.buildDigest
        ) {
          throw new Error(
            "Existing prepared generation differs from its receipt; preserved for inspection.",
          );
        }
        assertCurrent();
        return preparedResult(record);
      }
      assertCurrent();
      const stage = await fs.mkdtemp(path.join(descriptor.root, ".openclaw-immutable-"));
      let cleanupUncertain = false;
      try {
        // The builder can populate its child, never pre-create the privileged copy target.
        await fs.chmod(stage, 0o755);
        const buildStage = path.join(stage, "build");
        await fs.mkdir(buildStage, { mode: 0o700 });
        await runImmutableBuild({
          descriptor,
          operator,
          stage: buildStage,
          sha: selectedSha,
          timeoutMs,
          workTimeoutMs: params.timeoutMs,
          assertCurrent,
          steps,
        });
        assertCurrent();
        await fs.chmod(stage, 0o700);
        // Copy only after the build cgroup is extinct. Root owns the materialized release,
        // including files that pnpm linked to its unprivileged package store.
        const candidate = path.join(stage, "sealed");
        await copyImmutableGeneration(path.join(buildStage, "generation"), candidate);
        await verifyImmutableGeneration(candidate, selectedSha, runCommand, { sealed: false });
        if (operator) {
          await recordImmutableOperatorBuild(candidate, operator);
        }
        const metadata = await readGitTargetSchemaVersions({
          runCommand,
          root: candidate,
          revision: selectedSha,
          timeoutMs,
        });
        if (metadata.status !== "ok" || !metadata.schemaVersions) {
          throw new Error("Candidate schema metadata is unreadable.");
        }
        assertCurrent();
        await assertImmutableGenerationControlVersion(candidate, descriptor.version);
        await sealImmutableGeneration(candidate);
        const verified = await verifyImmutableGeneration(candidate, selectedSha, runCommand);
        await verifyService();
        assertCurrent();
        if (fsSync.existsSync(destination)) {
          throw new Error("Generation publication conflict; existing generation preserved.");
        }
        await fs.rename(candidate, destination);
        requireDirectorySync(await syncDirectory(path.dirname(destination)), "Immutable releases");
        const prepared = {
          sha: selectedSha,
          path: destination,
          ...verified,
          preparedAtMs: Date.now(),
          schemaVersions: metadata.schemaVersions,
        };
        assertCurrent();
        const { recordImmutablePreparedGeneration } =
          await import("./package-update-activation-immutable.js");
        const recorded = recordImmutablePreparedGeneration(record, prepared, assertCurrent);
        return preparedResult(recorded);
      } catch (error) {
        cleanupUncertain = hasCommandProcessCleanupError(error);
        throw error;
      } finally {
        assertCurrent();
        if (cleanupUncertain) {
          warn(`Preparation processes did not settle; retained ${stage} for inspection.`);
        } else {
          await fs.rm(stage, { recursive: true, force: true }).catch(() => {
            warn(`Preparation scratch retained at ${stage}; current is unchanged.`);
          });
        }
      }
    });
  } catch (error) {
    return result(
      "error",
      error instanceof Error
        ? error.message
        : "Immutable preparation failed; current was not modified.",
    );
  }
}
