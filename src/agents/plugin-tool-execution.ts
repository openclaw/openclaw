import { fileURLToPath } from "node:url";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { resolveExternalPackageRuntimeEntrypointUrl } from "../infra/runtime-process-url.js";
import type { PluginToolRegistration } from "../plugins/registry-types.js";
import { createPluginRequesterModels } from "../plugins/requester-models.js";
import type { OpenClawPluginToolContext } from "../plugins/tool-types.js";
import { runOutsideCommandProcessScope } from "../process/exec-spawn.js";
import { runCommandWithTimeout } from "../process/exec.js";
import type { SkillSnapshot } from "../skills/types.js";
import {
  bindOperatorModelExecution,
  type AdmittedRunOperatorAuthority,
} from "./admitted-run-context.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
import type { SandboxInstalledSkillAttestation } from "./sandbox/backend-handle.types.js";
import { SANDBOX_COMMAND_MAX_BUFFER_BYTES } from "./sandbox/constants.js";
import { selectedInstalledSkills } from "./sandbox/installed-skills.js";
import { prepareSandboxProcessCleanup } from "./sandbox/process-cleanup.js";
import { shellEscape } from "./sandbox/remote-shell-command.js";
import { getSandboxStart } from "./sandbox/starting-context.js";
import type { SandboxContext } from "./sandbox/types.js";
import { assertCompleteToolResult, resolveToolResultBudget } from "./tool-result-limits.js";

export type PluginToolExecutionCapabilities = Pick<
  OpenClawPluginToolContext<2>,
  "sessionExec" | "sandbox" | "modelExecution" | "assertCompleteResult" | "runtimeContext"
>;

export function preparePluginToolExecutionCapabilities(params: {
  sandbox?: SandboxContext | null;
  skillsSnapshot?: SkillSnapshot;
  signal?: AbortSignal;
  authority?: AdmittedRunOperatorAuthority;
  preparedModelRuntime?: PreparedModelRuntimeSnapshot;
  config?: OpenClawConfig;
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  modelContextWindowTokens?: number;
}): (
  assertInvocationCurrent: () => void,
  signal?: AbortSignal,
  entry?: Pick<PluginToolRegistration, "contextVersion" | "workspaceAccess">,
) => PluginToolExecutionCapabilities {
  const sandbox = params.sandbox;
  const backend = sandbox?.backend;
  const workspaceDir = sandbox?.workspaceCwd
    ? sandbox.fsBridge?.resolvePath({ filePath: sandbox.workspaceCwd, cwd: sandbox.workspaceDir })
        .containerPath
    : sandbox?.containerWorkdir;
  const authority = params.authority;
  const hostRoot = authority
    ? resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url })
    : null;
  const installedSkillRoots: Record<string, string> = {};
  const attestedSkills = sandbox?.attestedSkills;
  const installationChecks = new Map<string, SandboxInstalledSkillAttestation["assertCommand"]>();
  const mountedSkills = backend?.capabilities?.readOnlyResourceMounts
    ? sandbox?.fsPreparation?.protectedSkills
    : undefined;
  if (attestedSkills?.length || mountedSkills?.length) {
    for (const { name, sourceFile } of selectedInstalledSkills(params.skillsSnapshot)) {
      const matches = (entry: { name: string; sourceFile: string }) =>
        entry.name === name && entry.sourceFile === sourceFile;
      const attestation = attestedSkills?.find(matches);
      const root = attestation?.containerRoot ?? mountedSkills?.find(matches)?.containerRoot;
      if (root) {
        installedSkillRoots[name] = root;
      }
      if (attestation) {
        installationChecks.set(name, attestation.assertCommand);
      }
    }
  }
  const resultBudget = resolveToolResultBudget(params.modelContextWindowTokens);
  Object.freeze(installedSkillRoots);
  const bind = (
    assertInvocationCurrent: () => void,
    pluginSignal: AbortSignal | undefined,
    roots: Readonly<Record<string, string>>,
    checks: ReadonlySet<SandboxInstalledSkillAttestation["assertCommand"]>,
    executingWorkspaceTool: boolean,
  ): PluginToolExecutionCapabilities => ({
    runtimeContext: {
      models: authority
        ? createPluginRequesterModels({
            ...params,
            assertCurrent: assertInvocationCurrent,
            signal: AbortSignal.any(
              [params.signal, pluginSignal].filter((value): value is AbortSignal => Boolean(value)),
            ),
          })
        : undefined,
    },
    assertCompleteResult(text) {
      assertInvocationCurrent();
      assertCompleteToolResult(text, resultBudget);
    },
    ...(authority && hostRoot
      ? {
          modelExecution: {
            cliEntryPath: fileURLToPath(
              resolveExternalPackageRuntimeEntrypointUrl("cliLauncher", hostRoot),
            ),
            async run(selection, action, signal) {
              const callerSignal = AbortSignal.any(
                [params.signal, pluginSignal, signal, authority.signal].filter(
                  (value): value is AbortSignal => Boolean(value),
                ),
              );
              const assertCallerCurrent = () => {
                callerSignal.throwIfAborted();
                assertInvocationCurrent();
              };
              assertCallerCurrent();
              const [
                { resolveAmbientOwnerAgentId },
                { resolveDefaultModelForAgent },
                { resolveModelRefFromString },
                { createModelVisibilityPolicy },
                { resolveOperatorModelDefault },
              ] = await Promise.all([
                import("./agent-scope-config.js"),
                import("./model-selection-config.js"),
                import("./model-selection-resolve.js"),
                import("./model-visibility-policy.js"),
                import("./operator-model-policy.js"),
              ]);
              assertCallerCurrent();
              const cfg = params.config ?? {};
              const agentId = resolveAmbientOwnerAgentId(cfg, params.agentId);
              const modelContext = {
                cfg,
                agentId,
                manifestPlugins: params.preparedModelRuntime?.metadataSnapshot,
              };
              const primary = resolveDefaultModelForAgent(modelContext);
              const visibility = createModelVisibilityPolicy({
                ...modelContext,
                catalog: params.preparedModelRuntime?.modelCatalog.entries ?? [],
                defaultProvider: primary?.provider ?? DEFAULT_PROVIDER,
                defaultModel: primary,
              });
              const requested =
                selection.model === null
                  ? primary
                  : resolveModelRefFromString({
                      ...modelContext,
                      raw: selection.model,
                      defaultProvider: primary?.provider ?? DEFAULT_PROVIDER,
                      aliasIndex: visibility.selectionAliasIndex,
                    })?.ref;
              const allowed =
                requested &&
                (visibility.allows(requested)
                  ? requested
                  : selection.explicit || !primary
                    ? undefined
                    : visibility.resolveSelection({ ...primary, routeResolution: "resolved" }));
              if (!allowed) {
                throw new Error("No permitted reviewer model is available for this agent.");
              }
              const selected = selection.explicit
                ? allowed
                : resolveOperatorModelDefault({
                    ...modelContext,
                    policy: authority.modelPolicy,
                    model: allowed,
                    allows: visibility.allows,
                  });
              if (!selected) {
                throw new Error("No permitted reviewer model is available for this caller.");
              }
              const scope = bindOperatorModelExecution(authority, selected)!;
              const combined = AbortSignal.any([scope.signal, callerSignal]);
              const assertCurrent = () => {
                combined.throwIfAborted();
                assertCallerCurrent();
                scope.assertCurrent();
              };
              try {
                assertCurrent();
                const result = await action({
                  signal: combined,
                  assertCurrent,
                  model: `${selected.provider}/${selected.model}`,
                  agentId,
                });
                assertCurrent();
                return result;
              } finally {
                scope.release();
              }
            },
          },
        }
      : {}),
    ...(backend && workspaceDir
      ? {
          sandbox: {
            workspaceDir,
            installedSkillRoots: roots,
            ...(executingWorkspaceTool &&
            backend.capabilities?.installedSkillExchange &&
            authority &&
            installationChecks.size
              ? ({
                  runInstalledSkillExchange: async (options, action) => {
                    const { bindInstalledSkillExchange } =
                      await import("./sandbox/installed-skill-exchange.js");
                    return bindInstalledSkillExchange(
                      backend,
                      workspaceDir,
                      installedSkillRoots,
                      installationChecks,
                      checks,
                      AbortSignal.any(
                        [params.signal, pluginSignal, authority.signal].filter(
                          (value): value is AbortSignal => Boolean(value),
                        ),
                      ),
                      assertInvocationCurrent,
                      params.sessionKey,
                    )(options, action);
                  },
                } satisfies Pick<
                  NonNullable<PluginToolExecutionCapabilities["sandbox"]>,
                  "runInstalledSkillExchange"
                >)
              : {}),
            async run({ argv, input, signal, maxOutputBytes = 4_000_000 }) {
              const combined = AbortSignal.any(
                [params.signal, pluginSignal, signal].filter((value): value is AbortSignal =>
                  Boolean(value),
                ),
              );
              const assertCurrent = () => {
                combined.throwIfAborted();
                assertInvocationCurrent();
              };
              assertCurrent();
              if (
                !Number.isSafeInteger(maxOutputBytes) ||
                maxOutputBytes < 1 ||
                maxOutputBytes > SANDBOX_COMMAND_MAX_BUFFER_BYTES
              ) {
                throw new Error("Sandbox command output limit is outside the supported range.");
              }
              const start = getSandboxStart(backend);
              if (start) {
                await start(combined);
                assertCurrent();
              }
              const cleanup = prepareSandboxProcessCleanup(backend, {});
              const commandArgv = [...argv];
              const spec = await backend.buildExecSpec({
                command: commandArgv.map(shellEscape).join(" "),
                argv: commandArgv,
                workdir: workspaceDir,
                env: cleanup.env,
                usePty: false,
                stdin: input !== undefined,
              });
              let completed = false;
              let exitCode: number | null = null;
              let timedOut = false;
              await using resources = new AsyncDisposableStack();
              resources.defer(async () => {
                await backend.finalizeExec?.({
                  status: completed ? "completed" : "failed",
                  exitCode,
                  timedOut,
                  token: spec.finalizeToken,
                });
              });
              if (!spec.launch && input !== undefined && spec.stdinMode !== "pipe-open") {
                throw new Error("This sandbox backend does not support piped command input.");
              }
              await spec.prepareCurrent?.();
              for (const assertInstallation of checks) {
                assertCurrent();
                await assertInstallation(spec);
              }
              assertCurrent();
              spec.assertCurrent?.();
              resources.defer(async () => {
                if (!completed) {
                  await runOutsideCommandProcessScope(() => cleanup.terminate());
                }
              });
              if (spec.launch) {
                const remote = await spec.launch(combined);
                resources.defer(() => remote.dispose());
                const output = { stdout: "", stderr: "" };
                let outputBytes = 0;
                let outputLimitExceeded = false;
                const capture = (stream: keyof typeof output) => (chunk: string) => {
                  if (outputLimitExceeded) {
                    return;
                  }
                  outputBytes += Buffer.byteLength(chunk);
                  if (outputBytes > maxOutputBytes) {
                    outputLimitExceeded = true;
                    remote.kill("SIGKILL");
                    return;
                  }
                  output[stream] += chunk;
                };
                remote.onStdout(capture("stdout"));
                remote.onStderr(capture("stderr"));
                const stdin = remote.stdin;
                if (input !== undefined) {
                  if (!stdin) {
                    throw new Error("This sandbox backend does not support piped command input.");
                  }
                  await new Promise<void>((resolve, reject) => {
                    stdin.write(input, (error) => {
                      if (error) {
                        reject(error);
                      } else {
                        resolve();
                      }
                    });
                  });
                }
                stdin?.end();
                const exit = await remote.wait();
                exitCode = exit.code;
                completed = !outputLimitExceeded && exit.code !== null;
                assertCurrent();
                if (!completed) {
                  throw new Error(
                    `Sandbox command did not complete (${outputLimitExceeded ? "output-limit" : "signal"}).`,
                  );
                }
                return { ...output, code: exit.code ?? 1 };
              }
              const result = await runCommandWithTimeout(spec.argv, {
                executionIntent: "agent-tool",
                executionScopeKey: params.sessionKey,
                cwd: spec.cwd,
                baseEnv: spec.env,
                input: input ?? "",
                signal: combined,
                killProcessTree: true,
                maxOutputBytes,
                outputCapture: "head",
                terminateOnOutputLimit: true,
              });
              completed =
                result.termination === "exit" &&
                !result.outputLimitExceeded &&
                !result.stdoutTruncatedBytes &&
                !result.stderrTruncatedBytes &&
                result.cleanup !== "uncertain";
              exitCode = result.code;
              timedOut = result.termination === "timeout";
              assertCurrent();
              if (!completed) {
                throw new Error(`Sandbox command did not complete (${result.termination}).`);
              }
              return { stdout: result.stdout, stderr: result.stderr, code: result.code ?? 1 };
            },
          },
        }
      : {}),
  });
  return (assertInvocationCurrent, pluginSignal, entry) => {
    const checks = new Set<SandboxInstalledSkillAttestation["assertCommand"]>();
    let roots = installedSkillRoots;
    if (installationChecks.size) {
      roots = { ...installedSkillRoots };
      for (const [name, check] of installationChecks) {
        Object.defineProperty(roots, name, {
          enumerable: true,
          get() {
            checks.add(check);
            return installedSkillRoots[name];
          },
        });
      }
      Object.freeze(roots);
    }
    return bind(
      assertInvocationCurrent,
      pluginSignal,
      roots,
      checks,
      entry?.contextVersion === 2 && entry.workspaceAccess === "execute",
    );
  };
}
