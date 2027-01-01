import fs from "node:fs/promises";
import { TEMPORARY_EXEC_SANDBOX } from "../../config/paths.js";
import type { CapturedSessionEntryReadSource } from "../../config/sessions/session-entry-read-source.types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { AGENT_GIT_SANDBOX_BIN } from "../../infra/agent-git-shim.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { getGatewayAgentGitBinDir } from "../../infra/openclaw-cli-shim.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  ensureBrowserControlAuth,
  resolveBrowserControlAuth,
} from "../../plugin-sdk/browser-control-auth.js";
import {
  DEFAULT_BROWSER_EVALUATE_ENABLED,
  resolveBrowserConfig,
} from "../../plugin-sdk/browser-profiles.js";
import { defaultRuntime } from "../../runtime.js";
import { captureChannelReadAuthority } from "../../shared/channel-read-authority.js";
import { prepareSandboxFsContext } from "../../skills/runtime/refresh.js";
import type { SkillSnapshot } from "../../skills/types.js";
import {
  readAdmittedRunOperatorAuthority,
  type AdmittedRunContext,
  type AdmittedRunOperatorAuthority,
} from "../admitted-run-context.js";
import { resolveAgentConfig } from "../agent-scope-config.js";
import type { ExecPolicyOverrides } from "../exec-defaults.js";
import {
  resolveSubagentSessionAttachmentRootDir,
  SANDBOX_SUBAGENT_ATTACHMENTS_MOUNT,
} from "../subagents/subagent-attachment-paths.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import {
  timeWorktreePreparationPhase,
  withWorktreePreparationTiming,
} from "../worktrees/preparation-timing.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import {
  createSandboxBackend,
  getSandboxBackendWorkdirResolver,
  usesBuiltinSandboxBackend,
} from "./backend.js";
import { ensureSandboxBrowser } from "./browser.js";
import { resolveSandboxDependencyStore } from "./config-contract.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { SANDBOX_GITHUB_CONFIG_DIR } from "./constants.js";
import { retainSandboxContainerUsage } from "./container-usage.js";
import { describeContainerSandboxBackend } from "./docker-backend.js";
import { resolveDockerSourceNamespace } from "./docker-mount-source.js";
import {
  bindDockerPersistentTarget,
  captureDockerPersistentTarget,
} from "./docker-persistent-target.js";
import { resolveSandboxDockerUser } from "./docker-user.js";
import { resolveSandboxContainerName } from "./docker.js";
import { createSandboxFsBridge } from "./fs-bridge.js";
import { toSandboxProvisioningError } from "./provisioning-error.js";
import {
  resolveSandboxRuntimeStatus,
  resolveSandboxRuntimeStatusAsync,
  withSandboxRuntimeStatusInWorker,
} from "./runtime-status.js";
import { assertSshSandboxSecretOwnerAvailable } from "./secret-owner.js";
import { resolveSandboxSession } from "./session-selection.js";
import { createStartingSandboxContext } from "./starting-context.js";
import { captureSandboxStateOwner } from "./state-owner.js";
import { bindStreamSandboxContext } from "./stream-context.js";
import type { SandboxBrowserContext, SandboxContext, SandboxWorkspaceInfo } from "./types.js";
import { ensureSandboxWorkspaceLayout, type SandboxSkillDelivery } from "./workspace-layout.js";

const sandboxLog = createSubsystemLogger("agent/sandbox");

const unavailableBeforeStart = async (): Promise<never> => {
  throw new Error("The sandbox container has not finished starting.");
};

export type ResolveSandboxContextParams = {
  config?: OpenClawConfig;
  agentId?: string;
  execOverrides?: ExecPolicyOverrides;
  requireCurrentConfig?: boolean;
  assertCurrent?: () => void;
  abortSignal?: AbortSignal;
  admittedRunContext?: AdmittedRunContext;
  sessionKey?: string;
  skillsSnapshot?: SkillSnapshot;
  workspaceDir?: string;
  preparedRuntimeStatus?: ReturnType<typeof resolveSandboxRuntimeStatus>;
};

type ResolvedSandboxSession = NonNullable<Awaited<ReturnType<typeof resolveSandboxSession>>>;

function assertSandboxSessionSecretOwnerAvailable(
  config: OpenClawConfig | undefined,
  resolved: ResolvedSandboxSession,
): void {
  if (resolved.cfg.backend !== "ssh") {
    return;
  }
  assertSshSandboxSecretOwnerAvailable({
    config,
    scope: resolved.cfg.scope,
    agentId: resolved.runtime.agentId,
  });
}

async function prepareSandboxWorkspaceSelection(
  params: ResolveSandboxContextParams,
  resolved: ResolvedSandboxSession,
  guard?: WorkspaceStateGuard,
  operatorAuthority = readAdmittedRunOperatorAuthority(params.admittedRunContext),
  persistentExecution = false,
  checkReuseInBackground = false,
) {
  const { rawSessionKey, runtime } = resolved;
  params.assertCurrent?.();
  const localWorkspace = params.config
    ? await (
        await import("./local-workspace.js")
      ).prepareLocalSandboxWorkspace({
        cfg: params.config,
        agentId: runtime.agentId,
        sessionKey: rawSessionKey,
        workspaceDir: params.workspaceDir,
        sandbox: resolved.cfg,
        signal:
          params.abortSignal && operatorAuthority?.signal
            ? AbortSignal.any([params.abortSignal, operatorAuthority.signal])
            : (params.abortSignal ?? operatorAuthority?.signal),
        assertCurrent: persistentExecution ? undefined : params.assertCurrent,
        stateOwnerPath: guard?.stateOwnerPath,
        checkReuseInBackground,
        assertHost: () => {
          if (persistentExecution || params.admittedRunContext) {
            guard?.assertHost?.();
          } else {
            params.assertCurrent?.();
          }
        },
      })
    : undefined;
  try {
    const cfg = localWorkspace
      ? {
          ...resolved.cfg,
          scope: "session" as const,
          docker: resolveSandboxDependencyStore(resolved.cfg.docker),
          workspaceAccess:
            resolveSandboxConfigForAgent(params.config, runtime.agentId).workspaceAccess === "ro"
              ? ("ro" as const)
              : ("rw" as const),
        }
      : resolved.cfg;

    if (
      !localWorkspace &&
      runtime.sandboxRequired &&
      resolveSandboxConfigForAgent(params.config, runtime.agentId).workspaceAccess === "rw"
    ) {
      sandboxLog.warn(
        'Configured sandbox workspaceAccess "rw" is capped to "ro" for a role-required session; guests cannot share the writable agent workspace.',
      );
    }
    return { rawSessionKey, runtime, cfg, localWorkspace };
  } catch (error) {
    localWorkspace?.[Symbol.dispose]();
    throw error;
  }
}

export async function resolveSandboxContext(
  params: ResolveSandboxContextParams,
): Promise<SandboxContext | null> {
  return await resolveSandboxContextWithAuthority(
    params,
    readAdmittedRunOperatorAuthority(params.admittedRunContext),
    false,
  );
}

/** Returns once the sandbox is configured; operations that need its container wait for it. */
export async function resolveSandboxContextBeforeStart(
  params: ResolveSandboxContextParams,
): Promise<SandboxContext | null> {
  return await resolveSandboxContextWithAuthority(
    params,
    readAdmittedRunOperatorAuthority(params.admittedRunContext),
    false,
    true,
  );
}

export async function resolveSandboxContextForPersistentExecution(
  params: ResolveSandboxContextParams,
  operatorAuthority: AdmittedRunOperatorAuthority | undefined,
): Promise<SandboxContext | null> {
  return await resolveSandboxContextWithAuthority(params, operatorAuthority, true);
}

async function resolveSandboxContextWithAuthority(
  params: ResolveSandboxContextParams,
  operatorAuthority: AdmittedRunOperatorAuthority | undefined,
  persistentExecution: boolean,
  startInBackground = false,
): Promise<SandboxContext | null> {
  using phases = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.selection");
  const preparedRuntimeStatus =
    params.preparedRuntimeStatus ??
    (await resolveSandboxRuntimeStatusAsync({
      cfg: params.config,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
    }));
  const resolved = await resolveSandboxSession({ ...params, preparedRuntimeStatus });
  if (!resolved) {
    return null;
  }
  phases.mark("attempt.setup.sandbox.state_owner");
  const stateOwner = await captureSandboxStateOwner();
  const assertStateOwner = stateOwner.assertCurrent;
  const assertCallerCurrent = params.assertCurrent;
  const assertCurrent = () => {
    assertCallerCurrent?.();
    assertStateOwner();
  };
  const ownedParams = { ...params, assertCurrent };
  try {
    assertSandboxSessionSecretOwnerAvailable(params.config, resolved);
    const returned = Promise.withResolvers<SandboxContext>();
    const resolution = withWorktreePreparationTiming(
      "sandbox",
      async (): Promise<SandboxContext> => {
        const guard: WorkspaceStateGuard = {
          assertHost: assertStateOwner,
          stateOwnerPath: stateOwner.stateOwnerPath,
          prepareHost: stateOwner.prepareCurrent,
          beforeLegacyApply: assertCurrent,
        };
        phases.mark("attempt.setup.sandbox.workspace_selection");
        const selected = await prepareSandboxWorkspaceSelection(
          ownedParams,
          resolved,
          guard,
          operatorAuthority,
          persistentExecution,
          startInBackground && !ownedParams.skillsSnapshot?.librarySelections?.length,
        );
        const lifetime = new DisposableStack();
        let ownedByTurn = false;
        lifetime.use(selected.localWorkspace);
        try {
          phases.mark("attempt.setup.sandbox.github_identity");
          ownedParams.assertCurrent?.();
          const { rawSessionKey, runtime, cfg, localWorkspace } = selected;
          const config = ownedParams.config;
          const allowGitHub =
            config &&
            resolveAgentConfig(config, runtime.agentId)?.tools?.github?.allowInSandbox === true;
          if (allowGitHub && cfg.scope === "shared") {
            const message = `GitHub identity for agent "${runtime.agentId}" cannot enter a shared sandbox; use agent or session scope.`;
            sandboxLog.warn(message);
            throw new Error(message);
          }
          const githubIdentity = allowGitHub
            ? (await import("../github-tool-identity.js")).prepareGitHubToolEnvironment({
                config,
                agentId: runtime.agentId,
              })
            : undefined;
          const githubMount = githubIdentity
            ? await (async () => {
                const hostPath = githubIdentity.localIdentityEnv.GH_CONFIG_DIR;
                const stat = hostPath ? await fs.lstat(hostPath).catch(() => undefined) : undefined;
                if (!hostPath || !stat?.isDirectory() || stat.isSymbolicLink()) {
                  throw new Error(
                    "Sandbox GitHub identity profile is unavailable; reconnect GitHub Identity.",
                  );
                }
                return {
                  hostPath: await fs.realpath(hostPath),
                  containerPath: SANDBOX_GITHUB_CONFIG_DIR,
                };
              })()
            : undefined;
          let readOnlyResourceMounts =
            cfg.scope === "shared"
              ? undefined
              : await (async () => {
                  const hostPath = resolveSubagentSessionAttachmentRootDir({
                    agentId: runtime.agentId,
                    childSessionKey: rawSessionKey,
                  });
                  try {
                    if (!(await fs.stat(hostPath)).isDirectory()) {
                      return undefined;
                    }
                    return [
                      {
                        hostPath: await fs.realpath(hostPath),
                        containerPath: SANDBOX_SUBAGENT_ATTACHMENTS_MOUNT,
                      },
                    ];
                  } catch {
                    return undefined;
                  }
                })();
          if (githubMount) {
            (readOnlyResourceMounts ??= []).push(githubMount);
          }
          const gitBinDir = getGatewayAgentGitBinDir();
          if (gitBinDir && (cfg.backend === "docker" || cfg.backend === "podman")) {
            (readOnlyResourceMounts ??= []).push({
              hostPath: gitBinDir,
              containerPath: AGENT_GIT_SANDBOX_BIN,
            });
          }
          phases.mark("attempt.setup.sandbox.layout");
          const preparedDocker =
            TEMPORARY_EXEC_SANDBOX &&
            cfg.workspaceAccess === "rw" &&
            cfg.scope !== "session" &&
            !cfg.browser.enabled &&
            runtime.isolationSubject?.kind !== "session" &&
            cfg.backend === "docker" &&
            usesBuiltinSandboxBackend(cfg.backend)
              ? { target: await captureDockerPersistentTarget() }
              : undefined;
          const dockerNamespace = preparedDocker?.target
            ? await resolveDockerSourceNamespace(bindDockerPersistentTarget(preparedDocker.target))
            : undefined;
          ownedParams.assertCurrent?.();
          const layout = await timeWorktreePreparationPhase("workspaceLayout", () =>
            ensureSandboxWorkspaceLayout(
              {
                ...ownedParams,
                deferRuntimeAdmission: true,
                abortSignal:
                  ownedParams.abortSignal && operatorAuthority?.signal
                    ? AbortSignal.any([ownedParams.abortSignal, operatorAuthority.signal])
                    : (ownedParams.abortSignal ?? operatorAuthority?.signal),
                dockerDaemonId: preparedDocker?.target?.daemonId,
                dockerNamespace,
                readOnlyResourceMounts,
              },
              selected,
              guard,
              lifetime,
            ),
          );
          const { agentWorkspaceDir, scopeKey, skillsWorkspaceDir, workspaceDir } = layout;
          let delivery: SandboxSkillDelivery = layout;
          localWorkspace?.assertCurrent();
          const setupUse =
            cfg.backend === "docker" ||
            cfg.backend === "podman" ||
            (cfg.backend === "ssh" && cfg.workspaceAccess === "rw")
              ? lifetime.adopt(retainSandboxContainerUsage(scopeKey), (release) => release())
              : undefined;

          phases.mark("attempt.setup.sandbox.mounts");
          const docker = await resolveSandboxDockerUser({
            backend: cfg.backend,
            docker: cfg.docker,
            workspaceDir,
          });
          const resolvedCfg = docker === cfg.docker ? cfg : { ...cfg, docker };
          const executionCfg = githubIdentity
            ? {
                ...resolvedCfg,
                docker: {
                  ...docker,
                  env: {
                    ...docker.env,
                    ...githubIdentity.credentialScrubEnv,
                    ...githubIdentity.localIdentityEnv,
                    GH_CONFIG_DIR: SANDBOX_GITHUB_CONFIG_DIR,
                  },
                },
              }
            : resolvedCfg;

          const provisionBackend = () => {
            ownedParams.assertCurrent?.();
            return createSandboxBackend(
              {
                sessionKey: rawSessionKey,
                scopeKey,
                workspaceDir,
                ...(localWorkspace
                  ? {
                      workspaceSource: "managed-worktree" as const,
                    }
                  : {}),
                assertRuntimeCurrent: () => {
                  ownedParams.assertCurrent?.();
                  localWorkspace?.assertCurrent();
                },
                agentWorkspaceDir,
                skillsWorkspaceDir,
                readOnlyResourceMounts,
                cfg: executionCfg,
                ...(ownedParams.requireCurrentConfig !== undefined
                  ? { requireCurrentConfig: ownedParams.requireCurrentConfig }
                  : {}),
              },
              operatorAuthority,
              githubIdentity,
              guard,
              preparedDocker && { ...preparedDocker, temporarySkills: layout.temporarySkills },
            );
          };

          const streamContext = {
            agentId: runtime.agentId,
            scopeKey,
            operatorAuthority,
            assertCurrent: () => {
              ownedParams.assertCurrent?.();
              localWorkspace?.assertCurrent();
            },
          };
          const buildContext = async (
            backend: SandboxBackendHandle,
            browser?: SandboxBrowserContext,
            preparation?: SandboxContext["fsPreparation"],
          ) => {
            const { skillsEligibility, skillUsagePaths, skillsSelectionBound, skillsPending } =
              delivery;
            const sandboxContext = {
              [Symbol.dispose]: () => lifetime.dispose(),
              enabled: true as const,
              ...(runtime.sandboxRequired ? { required: true as const } : {}),
              ...(localWorkspace
                ? {
                    workspaceSource: "managed-worktree" as const,
                    workspaceCwd: localWorkspace.workspaceCwd,
                  }
                : {}),
              backendId: backend.id,
              sessionKey: rawSessionKey,
              agentId: runtime.agentId,
              workspaceDir,
              agentWorkspaceDir,
              skillsWorkspaceDir,
              ...(skillsEligibility ? { skillsEligibility } : {}),
              ...(skillUsagePaths ? { skillUsagePaths } : {}),
              ...(skillsSelectionBound ? { skillsSelectionBound } : {}),
              ...(skillsPending ? { skillsPending } : {}),
              ...(readOnlyResourceMounts ? { readOnlyResourceMounts } : {}),
              workspaceAccess: resolvedCfg.workspaceAccess,
              runtimeId: backend.runtimeId,
              runtimeLabel: backend.runtimeLabel,
              containerName: backend.runtimeId,
              containerWorkdir: backend.workdir,
              docker: executionCfg.docker,
              tools: resolvedCfg.tools,
              browserAllowHostControl: resolvedCfg.browser.allowHostControl,
              browser,
              backend,
            } satisfies SandboxContext;

            const fsPreparation =
              preparation ??
              (!backend.createFsBridge || backend.capabilities?.readOnlyResourceMounts
                ? await prepareSandboxFsContext(sandboxContext)
                : undefined);
            ownedParams.assertCurrent?.();
            localWorkspace?.assertCurrent();
            const prepared = { ...sandboxContext, ...(fsPreparation ? { fsPreparation } : {}) };
            const fsBridge =
              backend.createFsBridge?.({ sandbox: prepared }) ??
              createSandboxFsBridge({ sandbox: prepared });
            return Object.assign(prepared, { fsBridge });
          };
          const start = async (preparation?: SandboxContext["fsPreparation"]) => {
            const rechecked = await localWorkspace?.reuseChecked();
            if (rechecked) {
              await layout.ensureSkillMounts();
            }
            using startPhases = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.backend");
            const backend = await timeWorktreePreparationPhase("containerStart", () =>
              localWorkspace ? localWorkspace.provision(provisionBackend) : provisionBackend(),
            );
            ownedParams.assertCurrent?.();

            if (layout.completeSkillRuntime) {
              delivery = await layout.completeSkillRuntime(backend, setupUse);
              ownedParams.assertCurrent?.();
            }

            startPhases.mark("attempt.setup.sandbox.browser");
            const resolvedBrowserConfig = resolvedCfg.browser.enabled
              ? resolveBrowserConfig(ownedParams.config?.browser, ownedParams.config)
              : undefined;
            const evaluateEnabled =
              resolvedBrowserConfig?.evaluateEnabled ?? DEFAULT_BROWSER_EVALUATE_ENABLED;

            const bridgeAuth = cfg.browser.enabled
              ? await (async () => {
                  const cfgForAuth =
                    ownedParams.config ??
                    (await import("../../config/config.js")).getRuntimeConfig();
                  let browserAuth = resolveBrowserControlAuth(cfgForAuth);
                  try {
                    ownedParams.assertCurrent?.();
                    const ensured = await ensureBrowserControlAuth({ cfg: cfgForAuth });
                    ownedParams.assertCurrent?.();
                    browserAuth = ensured.auth;
                  } catch (error) {
                    ownedParams.assertCurrent?.();
                    const message = error instanceof Error ? error.message : JSON.stringify(error);
                    defaultRuntime.error?.(`Sandbox browser auth setup failed: ${message}`);
                  }
                  return browserAuth;
                })()
              : undefined;
            if (resolvedCfg.browser.enabled && backend.capabilities?.browser !== true) {
              throw new Error(
                `Sandbox backend "${backend.id}" does not support browser sandboxes yet.`,
              );
            }
            const browser =
              resolvedCfg.browser.enabled && backend.capabilities?.browser === true
                ? await ensureSandboxBrowser({
                    scopeKey,
                    workspaceDir,
                    agentWorkspaceDir,
                    skillsWorkspaceDir,
                    cfg: resolvedCfg,
                    evaluateEnabled,
                    bridgeAuth,
                    ssrfPolicy: resolvedBrowserConfig?.ssrfPolicy,
                    withWorkspace: localWorkspace?.provision,
                    guard,
                    lifetime,
                    assertCurrent: localWorkspace?.assertCurrent ?? ownedParams.assertCurrent,
                  })
                : undefined;

            startPhases.mark("attempt.setup.sandbox.finalize");
            const sandboxContext = await buildContext(
              backend,
              browser ?? undefined,
              rechecked ? undefined : preparation,
            );
            if (localWorkspace) {
              localWorkspace.assertCurrent();
              (await import("./local-workspace.js")).bindLocalSandboxWorkspace(
                sandboxContext,
                localWorkspace,
              );
            }
            bindStreamSandboxContext(sandboxContext, streamContext);
            if (cfg.prune.idleHours !== 0 || cfg.prune.maxAgeDays !== 0) {
              (await import("./prune.js")).scheduleSandboxPrune(
                assertStateOwner,
                false,
                stateOwner,
              );
            }
            return sandboxContext;
          };
          phases[Symbol.dispose]();
          if (
            !startInBackground ||
            layout.temporarySkills ||
            localWorkspace?.unsaved ||
            layout.completeSkillRuntime ||
            resolvedCfg.browser.enabled ||
            // A setup command may outlast a short reply, whose end would discard the new container.
            executionCfg.docker.setupCommand?.trim() ||
            (cfg.backend !== "docker" && cfg.backend !== "podman") ||
            !usesBuiltinSandboxBackend(cfg.backend)
          ) {
            return await start();
          }
          const planned = await buildContext({
            ...describeContainerSandboxBackend(
              cfg.backend,
              resolveSandboxContainerName(cfg.backend, executionCfg, scopeKey),
              executionCfg.docker,
            ),
            buildExecSpec: unavailableBeforeStart,
            runShellCommand: unavailableBeforeStart,
          });
          const started = start(planned.fsPreparation).catch((error: unknown) => {
            ownedParams.assertCurrent();
            const failure = hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED")
              ? error
              : toSandboxProvisioningError(error, cfg.backend);
            sandboxLog.warn(`The ${cfg.backend} sandbox failed to start after its turn began.`);
            throw failure;
          });
          const starting = createStartingSandboxContext(
            planned,
            started,
            localWorkspace?.leftUnsaved,
          );
          bindStreamSandboxContext(starting, streamContext);
          ownedByTurn = true;
          returned.resolve(starting);
          await started;
          return starting;
        } catch (error) {
          if (!ownedByTurn) {
            lifetime.dispose();
          }
          throw error;
        }
      },
    );
    void resolution.then(returned.resolve, returned.reject);
    const context = await returned.promise;
    try {
      assertStateOwner();
      return context;
    } catch (error) {
      context[Symbol.dispose]?.();
      throw error;
    }
  } catch (error) {
    if (hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED")) {
      throw error;
    }
    throw toSandboxProvisioningError(error, resolved.cfg.backend);
  }
}

export async function ensureSandboxWorkspaceForSession(
  params: Parameters<typeof prepareSandboxWorkspaceForSession>[0],
  readSource?: CapturedSessionEntryReadSource,
): Promise<SandboxWorkspaceInfo | null> {
  using prepared = await prepareSandboxWorkspaceForSession(params, readSource);
  return prepared?.workspace ?? null;
}

export async function prepareSandboxWorkspaceForSession(
  params: {
    skillsSnapshot?: SkillSnapshot;
    config?: OpenClawConfig;
    agentId?: string;
    sessionKey?: string;
    workspaceDir?: string;
    abortSignal?: AbortSignal;
  },
  readSource?: CapturedSessionEntryReadSource,
): Promise<{
  workspace: SandboxWorkspaceInfo;
  assertCurrent: () => void;
  [Symbol.dispose]: () => void;
} | null> {
  const readAuthority = captureChannelReadAuthority();
  const assertCurrent = () => {
    params.abortSignal?.throwIfAborted();
    readAuthority?.();
  };
  const ownedParams = { ...params, assertCurrent };
  using resources = new DisposableStack();
  let assertWorkspaceCurrent = assertCurrent;
  const workspaceInfo = await withSandboxRuntimeStatusInWorker(
    { cfg: params.config, agentId: params.agentId, sessionKey: params.sessionKey },
    { env: process.env, cwd: process.cwd(), assertCurrent, readSource },
    async (preparedRuntimeStatus) => {
      const resolved = await resolveSandboxSession({ ...params, preparedRuntimeStatus });
      if (!resolved) {
        return null;
      }
      assertSandboxSessionSecretOwnerAvailable(params.config, resolved);
      const selected = await prepareSandboxWorkspaceSelection(ownedParams, resolved);
      resources.use(selected.localWorkspace);
      assertWorkspaceCurrent = selected.localWorkspace?.assertCurrent ?? assertCurrent;
      assertWorkspaceCurrent();
      const { rawSessionKey, cfg } = selected;

      const { agentWorkspaceDir, scopeKey, workspaceDir, ...workspace } =
        await ensureSandboxWorkspaceLayout(ownedParams, selected, undefined, resources);
      assertCurrent();
      const containerWorkdir = getSandboxBackendWorkdirResolver(cfg.backend)?.({
        cfg,
        sessionKey: rawSessionKey,
        scopeKey,
        workspaceDir,
        agentWorkspaceDir,
        skillsWorkspaceDir: workspace.skillsWorkspaceDir,
      });
      return {
        backendId: cfg.backend,
        workspaceDir,
        ...(containerWorkdir ? { containerWorkdir } : {}),
        ...workspace,
        workspaceAccess: cfg.workspaceAccess,
      };
    },
  );
  if (!workspaceInfo) {
    return null;
  }
  assertWorkspaceCurrent();
  const lifetime = resources.move();
  return {
    workspace: workspaceInfo,
    assertCurrent: assertWorkspaceCurrent,
    [Symbol.dispose]: () => lifetime.dispose(),
  };
}
