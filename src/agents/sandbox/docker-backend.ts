import path from "node:path";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { createAbortError, isAbortError } from "../../infra/abort-signal.js";
import { buildAgentGitShimInstallCommand } from "../../infra/agent-git-shim-install.js";
import { AGENT_GIT_SANDBOX_BIN, AGENT_GIT_SANDBOX_SCRIPT } from "../../infra/agent-git-shim.js";
import { createContainerEnvFile, withContainerEnvFile } from "../../infra/container-env-file.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { carryShellScript, SHELL_SCRIPT_ENV } from "../../infra/shell-script-carrier.js";
import { stripGatewayAllocatorEnv } from "../../process/child-env.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import { buildSandboxEnv } from "../bash-tools.shared.js";
import { buildGitHubExecLaunchArgv } from "../github-exec-launch.js";
import { CLEARED_GITHUB_CREDENTIALS } from "../github-host.js";
import type { PreparedGitHubToolEnvironment } from "../github-tool-identity.types.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import type { SandboxBackendCommandParams } from "./backend-handle.types.js";
import type {
  CreateSandboxBackendParams,
  SandboxBackendHandle,
  SandboxBackendManager,
} from "./backend.types.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { SANDBOX_GITHUB_CONFIG_DIR } from "./constants.js";
import { buildSandboxContainerEngineArgv } from "./container-engine.js";
import {
  containerHasTerminated,
  dockerSandboxIsStopped,
  inspectSharedDockerRuntime,
  recordedPodmanContainerState,
} from "./container-inspect.js";
import {
  captureSandboxContainerTermination,
  removeSandboxContainerRuntime,
} from "./container-lifecycle.js";
import {
  bindSelectedDockerDaemon,
  sandboxInspectionSignal,
  verifyDockerDaemon,
  bindDockerPersistentTarget,
  captureDockerPersistentTarget,
  dockerPersistentTargetToEngineTarget,
  dockerPersistentTargetFromEngineTarget,
  readDockerPersistentContainer,
} from "./docker-persistent-target.js";
import {
  allocateSandboxContainer,
  containerState,
  bindPodmanSandboxEngine,
  DOCKER_SANDBOX_ENGINE,
  ensureSandboxContainer,
  execContainer,
  execContainerRaw,
  PODMAN_SANDBOX_ENGINE,
  type SandboxContainerEngine,
  validateSandboxContainerEngineTarget,
} from "./docker.js";
import { createSandboxInputStager } from "./input-stager.js";
import { bindSandboxInputStager } from "./input-staging.js";
import { resolveSandboxContainerOnlyMounts } from "./mount-plan.js";
import {
  bindSandboxPersistentExecCapability,
  type SandboxPersistentExecCommand,
} from "./persistent-exec.types.js";
import { createSandboxProcessCleanup } from "./process-cleanup.js";
import { assertSandboxRegistryRetirementCurrent } from "./registry-currentness.js";
import type { SandboxRegistryEntry } from "./registry.js";
import { bindSandboxSkillRuntimeOwner } from "./skill-runtime.js";

type ContainerExecFinalizeToken = () => Promise<void>;

const dockerSandboxReadiness = new WeakMap<
  SandboxBackendHandle,
  (signal: AbortSignal) => Promise<boolean>
>();

export function getDockerSandboxProvisioningCheck(backend: SandboxBackendHandle) {
  return dockerSandboxReadiness.get(backend);
}

/** The parts of a container backend that are known before its container runs. */
export function describeContainerSandboxBackend(
  id: SandboxContainerEngine["id"],
  containerName: string,
  docker: CreateSandboxBackendParams["cfg"]["docker"],
) {
  return {
    id,
    runtimeId: containerName,
    runtimeLabel: containerName,
    workdir: docker.workdir,
    env: docker.env,
    configLabel: docker.image,
    configLabelKind: "Image",
    capabilities: { browser: id === "docker", readOnlyResourceMounts: true },
  };
}

async function createContainerSandboxBackend(
  engine: SandboxContainerEngine,
  params: CreateSandboxBackendParams,
  operatorAuthority?: AdmittedRunOperatorAuthority,
  githubIdentity?: PreparedGitHubToolEnvironment,
  stateGuard?: WorkspaceStateGuard,
): Promise<SandboxBackendHandle> {
  using phases = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.backend.target");
  const assertCurrent = () => params.assertRuntimeCurrent?.();
  assertCurrent();
  if (engine.id === "podman" && params.cfg.browser.enabled) {
    throw new Error(
      "Podman sandboxing does not support browser sandboxes. Install Docker and select the docker backend, or disable sandbox.browser.enabled.",
    );
  }
  const inspection =
    engine.id === "docker" ? sandboxInspectionSignal(operatorAuthority?.signal) : undefined;
  const dockerTarget =
    engine.id === "docker" ? await captureDockerPersistentTarget(inspection) : undefined;
  assertCurrent();
  const selected =
    !dockerTarget && engine.id === "docker" && params.scopeKey === "shared"
      ? await bindSelectedDockerDaemon(undefined, inspection)
      : undefined;
  assertCurrent();
  const configuredEngine = {
    ...(dockerTarget ? bindDockerPersistentTarget(dockerTarget) : (selected?.engine ?? engine)),
    stateGuard,
  };
  phases.mark("attempt.setup.sandbox.backend.container");
  return await ensureSandboxContainer(
    {
      engine: configuredEngine,
      ...(dockerTarget ? { dockerTarget } : {}),
      dockerDaemonId: selected?.dockerDaemonId,
      scopeKey: params.scopeKey,
      workspaceDir: params.workspaceDir,
      workspaceSource: params.workspaceSource,
      assertCurrent,
      operatorAuthority,
      agentWorkspaceDir: params.agentWorkspaceDir,
      skillsWorkspaceDir: params.skillsWorkspaceDir,
      readOnlyResourceMounts: params.readOnlyResourceMounts,
      cfg: params.cfg,
      ...(params.requireCurrentConfig !== undefined
        ? { requireCurrentConfig: params.requireCurrentConfig }
        : {}),
    },
    async ({
      containerName,
      containerId,
      configHash,
      mountPlan,
      mounts,
      currentConfig,
      podmanTarget,
    }) => {
      assertCurrent();
      const boundEngine = podmanTarget
        ? { ...bindPodmanSandboxEngine(podmanTarget), stateGuard }
        : configuredEngine;
      phases.mark("attempt.setup.sandbox.backend.mount_snapshot");
      const containerOnlyMounts = await resolveSandboxContainerOnlyMounts({
        engine: boundEngine,
        containerName: containerId,
        assertCurrent,
        mounts,
      });
      assertCurrent();
      phases.mark("attempt.setup.sandbox.backend.bridge_import");
      const { createSandboxFsBridge } = await import("./fs-bridge.js");
      assertCurrent();
      phases.mark("attempt.setup.sandbox.backend.handle");
      const { workdir: defaultWorkdir, env: configuredEnv } = params.cfg.docker;
      const tempDir =
        params.cfg.workspaceAccess === "ro"
          ? "/tmp"
          : path.posix.join(defaultWorkdir, ".openclaw", "tmp");
      const scratchEnv = { TMPDIR: tempDir, TMP: tempDir, TEMP: tempDir, ...configuredEnv };
      const gitBinDir = params.readOnlyResourceMounts?.some(
        (mount) => mount.containerPath === AGENT_GIT_SANDBOX_BIN,
      )
        ? `${AGENT_GIT_SANDBOX_BIN}/container`
        : undefined;
      const engineTarget =
        podmanTarget ??
        (dockerTarget ? dockerPersistentTargetToEngineTarget(dockerTarget) : undefined);
      const run = async (
        command: SandboxBackendCommandParams,
        assertCommandCurrent?: () => void,
        execFlags: string[] = [],
      ) => {
        if (boundEngine.id === "docker") {
          const signal =
            engineTarget || selected ? sandboxInspectionSignal(command.signal) : command.signal;
          await validateSandboxContainerEngineTarget(boundEngine, engineTarget, signal);
          if (selected) {
            await verifyDockerDaemon(boundEngine, selected.dockerDaemonId, signal);
          }
        }
        assertCommandCurrent?.();
        return execContainerRaw(
          boundEngine,
          [
            "exec",
            "-i",
            ...execFlags,
            containerId,
            "sh",
            "-c",
            command.script,
            "openclaw-sandbox-fs",
            ...(command.args ?? []),
          ],
          {
            input: command.stdin,
            allowFailure: command.allowFailure,
            signal: command.signal,
            assertCurrent: assertCommandCurrent,
          },
        );
      };
      const prepareGit = gitBinDir
        ? buildAgentGitShimInstallCommand(
            path.posix.dirname(AGENT_GIT_SANDBOX_SCRIPT),
            `${AGENT_GIT_SANDBOX_BIN}/git`,
          )
        : undefined;
      if (prepareGit) {
        await run({ script: prepareGit }, assertCurrent);
      }
      const containerCommand = (
        requestedEnv: Record<string, string>,
        identity?: PreparedGitHubToolEnvironment,
      ) => {
        const env: Record<string, string> = identity
          ? {
              ...scratchEnv,
              ...requestedEnv,
              ...identity.credentialScrubEnv,
              ...identity.localIdentityEnv,
              GH_CONFIG_DIR: SANDBOX_GITHUB_CONFIG_DIR,
            }
          : { ...scratchEnv, ...requestedEnv };
        const { PATH: requestedPath, ...containerEnv } = env;
        const prependPath = [gitBinDir, requestedPath].filter(Boolean).join(":");
        if (prependPath) {
          containerEnv.OPENCLAW_PREPEND_PATH = prependPath;
        }
        const pathExport = prependPath
          ? 'export PATH="${OPENCLAW_PREPEND_PATH}:$PATH"; unset OPENCLAW_PREPEND_PATH; '
          : "";
        const defaults = (["TMPDIR", "TMP", "TEMP"] as const).filter(
          (key) => configuredEnv?.[key] === undefined && requestedEnv[key] === undefined,
        );
        const fallback =
          tempDir !== "/tmp" && defaults.length > 0
            ? `if (
  d="$${defaults[0]}"
  while [ ! -e "$d" ] && [ ! -L "$d" ]; do
    case "$d" in */*) d=\${d%/*} ;; *) exit 1 ;; esac
    [ -n "$d" ] || d=/
  done
  [ -d "$d" ] && { [ ! -w "$d" ] || [ ! -x "$d" ]; }
); then export ${defaults.map((key) => `${key}=/tmp`).join(" ")}; fi; `
            : "";
        return {
          containerEnv,
          scriptPrefix: `${pathExport}${fallback}mkdir -p -- "$TMPDIR" || exit; `,
        };
      };
      const handle: SandboxBackendHandle = {
        ...describeContainerSandboxBackend(boundEngine.id, containerName, params.cfg.docker),
        async buildExecSpec({ command, workdir, env: requestedEnv, usePty, stdin }) {
          if (boundEngine.id === "docker") {
            await validateSandboxContainerEngineTarget(boundEngine, engineTarget);
            if (selected) {
              await verifyDockerDaemon(boundEngine, selected.dockerDaemonId);
            }
          }
          const identity = githubIdentity;
          const githubProfileDir = identity?.localIdentityEnv.GH_CONFIG_DIR;
          const externalCommandShell =
            githubProfileDir && process.platform === "win32"
              ? await (await import("../shell-utils.js")).getShellConfig()
              : undefined;
          assertCurrent();
          const { containerEnv, scriptPrefix } = containerCommand(requestedEnv, identity);
          const envFile = await createContainerEnvFile(containerEnv);
          try {
            await stateGuard?.prepareHost?.();
            assertCurrent();
            const argv = buildSandboxContainerEngineArgv(boundEngine, ["exec", "-i"]);
            if (usePty) {
              argv.push("-t");
            }
            const execWorkdir = workdir ?? defaultWorkdir;
            if (execWorkdir) {
              argv.push("-w", execWorkdir);
            }
            argv.push("--env-file", envFile.path);
            if (githubProfileDir) {
              argv.push(
                ...Object.keys(CLEARED_GITHUB_CREDENTIALS).flatMap((name) => ["--env", name]),
              );
            }
            const hostEnv = { ...(boundEngine.baseEnv ?? process.env) };
            stripGatewayAllocatorEnv(hostEnv);
            argv.push("--env", SHELL_SCRIPT_ENV);
            argv.push(
              containerId,
              "/bin/sh",
              "-lc",
              carryShellScript("/bin/sh", `${scriptPrefix}${command}`, hostEnv),
            );
            return {
              argv: githubProfileDir
                ? buildGitHubExecLaunchArgv(argv, githubProfileDir, {
                    githubHost: identity?.localIdentityEnv.GH_HOST,
                    externalCommandShell,
                  })
                : argv,
              env: hostEnv,
              stdinMode: usePty || stdin ? "pipe-open" : "pipe-closed",
              prepareCurrent: stateGuard?.prepareHost,
              assertCurrent,
              finalizeToken: envFile.cleanup satisfies ContainerExecFinalizeToken,
            };
          } catch (error) {
            await envFile.cleanup();
            throw error;
          }
        },
        async finalizeExec({ token }) {
          if (token === undefined) {
            return;
          }
          if (typeof token !== "function") {
            throw new Error("Invalid container sandbox execution cleanup token.");
          }
          await token();
        },
        prepareProcessCleanup(env) {
          assertCurrent();
          const wasTerminated = captureSandboxContainerTermination(
            boundEngine,
            containerName,
            containerId,
          );
          return createSandboxProcessCleanup(
            (command) => run(command, assertCurrent),
            env,
            async (command) => {
              const settled = { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
              try {
                if (wasTerminated()) {
                  return settled;
                }
                const result = await run(command);
                if (result.code === 0) {
                  return result;
                }
                if (
                  wasTerminated() ||
                  (await containerHasTerminated(boundEngine, containerId, command.signal)) ||
                  wasTerminated()
                ) {
                  return settled;
                }
                return result;
              } catch (error) {
                if (wasTerminated()) {
                  return settled;
                }
                throw error;
              }
            },
          );
        },
        runShellCommand(command) {
          return run(command, assertCurrent);
        },
      };
      handle.createFsBridge = ({ sandbox }) => {
        const bridge = createSandboxFsBridge({
          sandbox: { ...sandbox, backend: sandbox.backend ?? handle },
          containerOnlyMounts,
          assertCurrent,
        });
        bindSandboxInputStager(
          bridge,
          createSandboxInputStager({
            root: params.workspaceDir,
            bridge,
            assertCurrent,
          }),
        );
        return bridge;
      };
      bindSandboxSkillRuntimeOwner(handle, {
        engine: boundEngine,
        targetKey: engineTarget?.key ?? boundEngine.id,
        containerId,
        mountPlan,
        containerOnlyMounts,
        runRuntimeProbe: ({ script, args, pathPrepend, ...options }) => {
          const { containerEnv, scriptPrefix } = containerCommand(
            buildSandboxEnv({
              containerWorkdir: defaultWorkdir,
              sandboxEnv: configuredEnv,
              pathPrepend,
            }),
          );
          return withContainerEnvFile(containerEnv, (file) =>
            run(
              {
                ...options,
                script:
                  'probe=$1; shift; exec /bin/sh -lc "$probe" openclaw-skill-probe "$PATH" "$@" 3>&1 >/dev/null',
                args: [
                  "exec 1>&3 3>&-; imagePath=$1; shift; " + scriptPrefix + script,
                  ...(args ?? []),
                ],
              },
              assertCurrent,
              ["-w", defaultWorkdir, "--env-file", file],
            ),
          );
        },
        assertCurrent,
      });
      if (boundEngine.id === "docker") {
        dockerSandboxReadiness.set(handle, (signal) =>
          dockerSandboxIsStopped(boundEngine, containerId, signal, dockerTarget?.endpoint),
        );
      }
      if (dockerTarget && configHash && currentConfig) {
        phases.mark("attempt.setup.sandbox.backend.persistent_generation");
        const container = await readDockerPersistentContainer(
          boundEngine,
          containerId,
          AbortSignal.timeout(30_000),
        );
        assertCurrent();
        if (container.kind !== "running") {
          throw new Error("The admitted Docker sandbox container ended during preparation.");
        }
        phases.mark("attempt.setup.sandbox.backend.persistent_capability");
        const allocation = structuredClone({
          cfg: params.cfg.docker,
          dockerTmpfsSource: params.cfg.dockerTmpfsSource,
          workspaceDir: params.workspaceDir,
          workspaceAccess: params.cfg.workspaceAccess,
          agentWorkspaceDir: params.agentWorkspaceDir,
          skillsWorkspaceDir: params.skillsWorkspaceDir,
          scopeKey: params.scopeKey,
          configHash,
          mountPlan,
        });
        let imageId: Promise<string> | undefined;
        const resolveImage = () => {
          assertCurrent();
          return (imageId ??= (async () => {
            const inspected = await execContainer(
              boundEngine,
              ["image", "inspect", "--format", "{{.Id}}", allocation.cfg.image],
              { signal: AbortSignal.timeout(30_000) },
            );
            assertCurrent();
            const id = inspected.stdout.trim();
            if (!/^sha256:[a-f0-9]{64}$/u.test(id)) {
              throw new Error(
                "Persistent sandbox execution requires an immutable Docker image ID.",
              );
            }
            return id;
          })());
        };
        const capabilityParams = {
          target: dockerTarget,
          containerId,
          containerName,
          containerStartedAt: container.startedAt,
          workdir: params.cfg.docker.workdir,
          configHash,
          imageReference: allocation.cfg.image,
          resolveImage,
          assertCurrent,
          async allocate(input: {
            name: string;
            command: SandboxPersistentExecCommand;
            labels: Record<string, string>;
            assertCurrent: () => void;
          }) {
            const assertAllocationCurrent = () => {
              assertCurrent();
              input.assertCurrent();
            };
            assertAllocationCurrent();
            const resolvedImageId = await resolveImage();
            assertAllocationCurrent();
            return await allocateSandboxContainer({
              ...allocation,
              cfg: { ...allocation.cfg, image: resolvedImageId },
              engine: boundEngine,
              name: input.name,
              command: prepareGit
                ? {
                    ...input.command,
                    argv: [
                      "/bin/sh",
                      "-c",
                      `${prepareGit}\nexport PATH="${gitBinDir}:$PATH"\nexec "$@"`,
                      "openclaw-agent-git",
                      ...input.command.argv,
                    ],
                  }
                : input.command,
              labels: input.labels,
              assertCurrent: assertAllocationCurrent,
            });
          },
        };
        bindSandboxPersistentExecCapability(handle, {
          ...capabilityParams,
          async prepare(preparation) {
            const { createDockerPersistentExecCapability } =
              await import("./docker-persistent-exec.js");
            assertCurrent();
            return await createDockerPersistentExecCapability(capabilityParams).prepare(
              preparation,
            );
          },
        });
      }
      return handle;
    },
  );
}

export async function createDockerSandboxBackend(
  params: CreateSandboxBackendParams,
  operatorAuthority?: AdmittedRunOperatorAuthority,
  githubIdentity?: PreparedGitHubToolEnvironment,
  stateGuard?: WorkspaceStateGuard,
): Promise<SandboxBackendHandle> {
  return await createContainerSandboxBackend(
    DOCKER_SANDBOX_ENGINE,
    params,
    operatorAuthority,
    githubIdentity,
    stateGuard,
  );
}

export async function createPodmanSandboxBackend(
  params: CreateSandboxBackendParams,
  operatorAuthority?: AdmittedRunOperatorAuthority,
  githubIdentity?: PreparedGitHubToolEnvironment,
  stateGuard?: WorkspaceStateGuard,
): Promise<SandboxBackendHandle> {
  return await createContainerSandboxBackend(
    PODMAN_SANDBOX_ENGINE,
    params,
    operatorAuthority,
    githubIdentity,
    stateGuard,
  );
}

function createContainerSandboxBackendManager(
  engine: SandboxContainerEngine,
): SandboxBackendManager & {
  stopRuntime(
    entry: SandboxRegistryEntry,
    assertCurrent: () => void,
    prepareCurrent?: () => Promise<void>,
  ): Promise<void>;
} {
  const inspectShared = async (entry: SandboxRegistryEntry, signal?: AbortSignal) => {
    if (engine.id !== "docker" || entry.sessionKey !== "shared") {
      return undefined;
    }
    const inspection = signal ?? sandboxInspectionSignal();
    try {
      return await inspectSharedDockerRuntime(entry, {
        signal: inspection,
        browser: entry.configLabelKind === "BrowserImage",
      });
    } catch (error) {
      if (!signal && inspection.aborted && isAbortError(error)) {
        throw new Error("Shared Docker inspection timed out", { cause: error });
      }
      throw error;
    }
  };
  const resolveEngine = async (entry: SandboxRegistryEntry, signal?: AbortSignal) => {
    if (entry.backendTarget) {
      if (engine.id === "podman") {
        await validateSandboxContainerEngineTarget(engine, entry.backendTarget);
        return bindPodmanSandboxEngine(entry.backendTarget);
      }
      await validateSandboxContainerEngineTarget(engine, entry.backendTarget, signal);
      return bindDockerPersistentTarget(
        dockerPersistentTargetFromEngineTarget(entry.backendTarget),
      );
    }
    if (engine.id === "docker") {
      return engine;
    }
    throw Object.assign(
      new Error(
        `Podman sandbox runtime ${entry.containerName} has no recorded engine target. Remove that unshipped runtime manually before managing it.`,
      ),
      { code: "INVALID_CONFIG" },
    );
  };
  return {
    async stopRuntime(entry, assertCurrent, prepareCurrent) {
      let step: "inspect" | "unpause" | "stop" = "inspect";
      let signal = sandboxInspectionSignal();
      try {
        const shared = await inspectShared(entry, signal);
        const runtimeEngine = shared?.engine ?? (await resolveEngine(entry, signal));
        assertCurrent();
        const state =
          shared?.state ??
          (await containerState(runtimeEngine, entry.containerName, {
            strict: true,
            includePaused: true,
            signal,
          }));
        assertCurrent();
        if (!state.exists || (!state.running && !state.paused)) {
          return;
        }

        // A slow inspection must not spend the shared unpause and stop budget.
        signal = AbortSignal.timeout(resolveTimeoutMs("sandbox.idle-stop", 30_000));
        const options = { assertCurrent, prepareCurrent, signal };
        if (state.paused) {
          step = "unpause";
          await execContainer(runtimeEngine, ["unpause", state.id], options);
        }
        step = "stop";
        await shared?.verify(signal);
        assertCurrent();
        await execContainer(runtimeEngine, ["stop", "--time", "0", state.id], options);
      } catch (error) {
        if (signal.aborted && isAbortError(error)) {
          throw createAbortError(`Idle sandbox ${step} timed out`, { cause: error });
        }
        throw error;
      }
    },
    async describeRuntime({ entry, config, agentId }) {
      const shared = await inspectShared(entry);
      const runtimeEngine = shared?.engine ?? (await resolveEngine(entry));
      const state = shared?.state ?? (await containerState(runtimeEngine, entry.containerName));
      let actualConfigLabel = entry.image;
      let actualImageId: string | undefined;
      if (state.exists) {
        try {
          const result = await execContainer(
            runtimeEngine,
            [
              "inspect",
              "-f",
              runtimeEngine.id === "podman" ? "{{.ImageName}}\t{{.Image}}" : "{{.Config.Image}}",
              entry.containerName,
            ],
            { allowFailure: true },
          );
          if (result.code === 0) {
            const inspected = result.stdout.trim();
            if (runtimeEngine.id === "podman") {
              const [imageName, imageId] = inspected.split("\t", 2);
              actualConfigLabel = imageName || actualConfigLabel;
              actualImageId = imageId;
            } else {
              actualConfigLabel = inspected || actualConfigLabel;
            }
          }
        } catch {}
      }
      const sandboxCfg = resolveSandboxConfigForAgent(config, agentId);
      const configuredImage =
        entry.configLabelKind === "BrowserImage"
          ? sandboxCfg.browser.image
          : sandboxCfg.docker.image;
      let configLabelMatch = actualConfigLabel === configuredImage;
      if (runtimeEngine.id === "podman" && !configLabelMatch && actualImageId) {
        try {
          const result = await execContainer(
            runtimeEngine,
            ["image", "inspect", "-f", "{{.Id}}", configuredImage],
            { allowFailure: true },
          );
          if (result.code === 0) {
            const normalizeImageId = (value: string) => value.trim().replace(/^sha256:/u, "");
            configLabelMatch = normalizeImageId(actualImageId) === normalizeImageId(result.stdout);
          }
        } catch {}
      }
      return {
        running: state.running,
        actualConfigLabel,
        configLabelMatch,
      };
    },
    async removeRuntime({ entry, explicitRecreate }) {
      if (engine.id === "docker" && entry.sessionKey === "shared") {
        const remove = await prepareSharedDockerRemoval(entry, explicitRecreate);
        await remove();
        return;
      }
      const runtimeEngine = await resolveEngine(entry);
      if (engine.id === "podman" && entry.retainedParent) {
        const { containerName, instanceId } = entry;
        const state = await containerState(runtimeEngine, containerName, {
          strict: true,
          signal: sandboxInspectionSignal(),
        });
        if (!instanceId || (state.exists && state.id !== instanceId)) {
          throw new Error(
            "Shared Podman sandbox identity changed. Restore the original container before retrying.",
          );
        }
        if (state.exists) {
          await removeSandboxContainerRuntime(runtimeEngine, containerName, {
            id: instanceId,
            assertCurrent: () => assertSandboxRegistryRetirementCurrent("container", entry),
          });
        }
        const signal = sandboxInspectionSignal();
        if (
          (await recordedPodmanContainerState(runtimeEngine, instanceId, signal)).exists ||
          (await recordedPodmanContainerState(runtimeEngine, containerName, signal)).exists
        ) {
          throw new Error(
            "Shared Podman sandbox removal is unconfirmed. Check the original container and its name.",
          );
        }
        return;
      }
      await removeSandboxContainerRuntime(runtimeEngine, entry.containerName);
    },
  };
}

export async function prepareSharedDockerRemoval(
  entry: SandboxRegistryEntry,
  explicitRecreate = false,
  assertCurrent: () => void = () => {},
  guard?: SandboxContainerEngine["stateGuard"],
) {
  const { engine, state, verify } = await inspectSharedDockerRuntime(entry, {
    explicitRecreate,
    guard,
  });
  assertCurrent();
  return async () => {
    await verify(sandboxInspectionSignal());
    assertCurrent();
    await removeSandboxContainerRuntime(engine, entry.containerName, {
      id: state.exists ? state.id : null,
      assertCurrent,
    });
    const signal = sandboxInspectionSignal();
    if ((await containerState(engine, entry.containerName, { strict: true, signal })).exists) {
      throw new Error("Shared Docker sandbox removal is unconfirmed.");
    }
    await verify(signal);
    assertCurrent();
  };
}

export const dockerSandboxBackendManager =
  createContainerSandboxBackendManager(DOCKER_SANDBOX_ENGINE);
export const podmanSandboxBackendManager =
  createContainerSandboxBackendManager(PODMAN_SANDBOX_ENGINE);
