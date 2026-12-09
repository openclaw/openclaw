import {
  cloneEnvWithPlatformSemantics,
  createConfigRuntimeEnv,
} from "../../config/config-env-vars.js";
import {
  ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS_ENV,
  formatFutureConfigActionBlock,
  resolveFutureConfigActionBlock,
} from "../../config/future-version-guard.js";
// Gateway-specific future-config actions shared by pre-bootstrap and runtime startup.
import type { ConfigFileSnapshot, OpenClawConfig } from "../../config/types.js";
import {
  isUpdateRehearsalReadOnlyPath,
  resolveUpdateRehearsalRoot,
} from "../../infra/update-rehearsal-paths.js";
import type { RuntimeEnv } from "../../runtime.js";
import type { GatewayRunOpts } from "./run-options.js";

export type GatewayRunPreBootstrapOptions = Pick<GatewayRunOpts, "force" | "reset">;

export async function enforceGatewayRunFutureConfigGuard(params: {
  opts: GatewayRunPreBootstrapOptions;
  snapshot?: ConfigFileSnapshot | null;
  config?: Pick<OpenClawConfig, "env" | "meta"> | null;
  runtime: RuntimeEnv;
}): Promise<boolean> {
  const processServiceMode = Boolean(process.env.OPENCLAW_SERVICE_MARKER?.trim());
  const candidateConfig =
    params.config ??
    (params.snapshot?.valid ? (params.snapshot.sourceConfig ?? params.snapshot.config) : undefined);
  const candidateServiceMode =
    !params.opts.reset &&
    Boolean(
      candidateConfig
        ? createConfigRuntimeEnv(candidateConfig, process.env).OPENCLAW_SERVICE_MARKER?.trim()
        : undefined,
    );
  const serviceMode = processServiceMode || candidateServiceMode;
  // Reset precedes service startup, port cleanup, and ordinary state preparation.
  const futureAction = params.opts.reset
    ? { action: "reset the dev gateway state", exitCode: 1 }
    : serviceMode
      ? { action: "start the gateway service", exitCode: 78 }
      : params.opts.force
        ? { action: "force-kill gateway port listeners", exitCode: 1 }
        : { action: "run gateway state preparation", exitCode: 1 };
  const guardEnv = serviceMode ? cloneEnvWithPlatformSemantics(process.env) : process.env;
  if (serviceMode) {
    delete guardEnv[ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS_ENV];
  }
  const block = resolveFutureConfigActionBlock({
    action: futureAction.action,
    snapshot: params.snapshot,
    config: params.config,
    env: guardEnv,
    serviceMode,
  });
  if (!block) {
    return true;
  }
  if (
    !params.opts.reset &&
    !params.opts.force &&
    params.snapshot?.valid &&
    process.env.OPENCLAW_LAUNCHER_IPC === "1" &&
    process.connected &&
    process.send
  ) {
    const [fs, path, { readTrial, resolvePrefix }, { resolveOpenClawPackageRoot }, version] =
      await Promise.all([
        import("node:fs/promises"),
        import("node:path"),
        import("../../update/store.js"),
        import("../../infra/openclaw-root.js"),
        import("../../version.js"),
      ]);
    const prefix = resolvePrefix();
    const [trial, root] = await Promise.all([
      readTrial(prefix),
      resolveOpenClawPackageRoot({ moduleUrl: import.meta.url }),
    ]);
    if (
      trial?.v === 2 &&
      trial.phase === "trial" &&
      trial.version === version.VERSION &&
      (!trial.buildId || trial.buildId === version.resolveRuntimeServiceBuildId()) &&
      root
    ) {
      const [running, target, selectedConfig, trialConfig] = await Promise.all(
        [
          root,
          path.resolve(prefix, trial.target),
          params.snapshot.path,
          trial.config ?? params.snapshot.path,
        ].map((file) => fs.realpath(file).catch(() => undefined)),
      );
      // The selected candidate reconciles its writer stamp under startup custody,
      // with the original config in the trial restore manifest before any write.
      if (running && running === target && selectedConfig && selectedConfig === trialConfig) {
        return true;
      }
    }
  }
  if (
    !serviceMode &&
    !params.opts.reset &&
    !params.opts.force &&
    params.snapshot?.valid &&
    resolveUpdateRehearsalRoot(process.env) &&
    !isUpdateRehearsalReadOnlyPath(params.snapshot.path, process.env)
  ) {
    // Rehearsal preserves writer stamps for shipped-driver capture comparisons.
    // The target's live finalizer restamps validated downgrade config before restart.
    return true;
  }
  if (serviceMode) {
    delete process.env[ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS_ENV];
  }
  params.runtime.error(formatFutureConfigActionBlock(block));
  params.runtime.exit(futureAction.exitCode);
  return false;
}
