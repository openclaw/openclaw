import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { formatCliCommand, formatRecoveryCommand } from "../cli/command-format.js";
import { resolveStateDir } from "../config/paths.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { pathExists } from "../infra/fs-safe.js";
import type { PackageUpdateTransaction } from "../infra/package-update-swap-contract.js";
import { resolveNpmGlobalPrefixLayoutFromPrefix } from "../infra/update-npm-prefix.js";
import { ignoreNonCleanupCommandError } from "../process/exec-result.js";
import { VERSION } from "../version.js";
import type { PlannedCliEntrypoint } from "./program-args.js";
import { readGatewayServiceCommandLocation } from "./service-command.js";

const realpathOrResolve = (target: string) => fs.realpath(target).catch(() => path.resolve(target));

export function isDisposableInstallPath(resolved: string): boolean {
  return resolved
    .split(path.sep)
    .some(
      (segment) =>
        segment === "_npx" ||
        segment === "dlx" ||
        /^dlx-\d+$/u.test(segment) ||
        /^\.?bunx-/u.test(segment),
    );
}

export async function isDisposableEntrypoint(entrypoint: string): Promise<boolean> {
  return isDisposableInstallPath(await realpathOrResolve(entrypoint));
}

function formatNpxCliCommand(
  version: string,
  args: string,
  env: NodeJS.ProcessEnv = process.env,
  format: typeof formatCliCommand = formatCliCommand,
): string {
  const command = format(args ? `openclaw ${args}` : "openclaw", env);
  return `npx ${command.replace(/^openclaw\b/u, `openclaw@${version}`)}`;
}

export async function formatUserCliCommand(args = ""): Promise<string> {
  if (await isDisposableEntrypoint(process.argv[1] ?? "")) {
    return formatNpxCliCommand(VERSION, args);
  }
  return formatCliCommand(args ? `openclaw ${args}` : "openclaw");
}

export async function formatUserRecoveryCliCommand(args = ""): Promise<string> {
  if (await isDisposableEntrypoint(process.argv[1] ?? "")) {
    return formatNpxCliCommand(VERSION, args, process.env, formatRecoveryCommand);
  }
  return formatRecoveryCommand(args ? `openclaw ${args}` : "openclaw");
}

export class DurableServiceCliError extends Error {
  override name = "DurableServiceCliError";
}

export function resolveDurableLayout(env: NodeJS.ProcessEnv) {
  const layout = resolveNpmGlobalPrefixLayoutFromPrefix(path.join(resolveStateDir(env), "npm"));
  const packageRoot = path.join(layout.globalRoot, "openclaw");
  return { layout, packageRoot };
}

export function resolveDurableServiceBinDir(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  options: { planned?: boolean } = {},
): string | undefined {
  const { binDir } = resolveDurableLayout(env).layout;
  const launcher = path.join(binDir, platform === "win32" ? "openclaw.cmd" : "openclaw");
  return options.planned || fsSync.existsSync(launcher) ? binDir : undefined;
}

export type DurableServiceCliReplacement = {
  service: "gateway" | "node";
  version: string;
  globalRoot: string;
  packageRoot: string;
  entrypoint: string;
};

async function collectDurableCopyErrors(packageRoot: string, version: string): Promise<string[]> {
  if (!(await pathExists(path.join(packageRoot, "openclaw.mjs")))) {
    return ["missing"];
  }
  const [{ collectPackageDistContentInventoryErrors }, { collectInstalledGlobalPackageErrors }] =
    await Promise.all([
      import("../infra/package-dist-inventory.js"),
      import("../infra/update-global.js"),
    ]);
  const errors = await collectInstalledGlobalPackageErrors({
    packageRoot,
    expectedVersion: version,
  });
  if (errors.length > 0) {
    return errors;
  }
  return await collectPackageDistContentInventoryErrors(packageRoot).catch((error: unknown) => [
    String(error),
  ]);
}

export async function resolveDurableServiceCli(
  env: NodeJS.ProcessEnv,
  options: { install: boolean; service: "gateway" | "node" },
  entrypoint = process.argv[1],
): Promise<
  { entrypoint: PlannedCliEntrypoint; replacement?: DurableServiceCliReplacement } | undefined
> {
  if (!entrypoint || !(await isDisposableEntrypoint(entrypoint))) {
    return undefined;
  }
  const { layout, packageRoot } = resolveDurableLayout(env);
  const [{ resolveOpenClawPackageRoot }, { readPackageVersion }] = await Promise.all([
    import("../infra/openclaw-root.js"),
    import("../infra/package-json.js"),
  ]);
  const sourceRoot = await resolveOpenClawPackageRoot({
    argv1: await realpathOrResolve(entrypoint),
  });
  const version = sourceRoot ? await readPackageVersion(sourceRoot) : null;
  if (!sourceRoot || !version) {
    throw new Error("Cannot determine the running OpenClaw version for service installation.");
  }
  if (!options.install) {
    const errors = await collectDurableCopyErrors(packageRoot, version);
    if (errors.length > 0) {
      throw new DurableServiceCliError(
        `The background service's OpenClaw copy at ${packageRoot} cannot be reused (${errors.slice(0, 2).join("; ")}). Reinstall it with: ${formatNpxCliCommand(version, "gateway install --force", env)}`,
      );
    }
  }
  const { planCliEntrypoint } = await import("./program-args.js");
  const planned = await planCliEntrypoint({
    sourceEntrypoint: entrypoint,
    sourceRoot,
    packageRoot,
    service: options.service,
  });
  return {
    entrypoint: planned,
    ...(options.install
      ? {
          replacement: {
            service: options.service,
            version,
            globalRoot: layout.globalRoot,
            packageRoot,
            entrypoint: planned.planned,
          },
        }
      : {}),
  };
}

export async function installDurableServiceCli(params: {
  env: NodeJS.ProcessEnv;
  replacement: DurableServiceCliReplacement | undefined;
  install: (
    beforeMutation?: () => Promise<void>,
    beforeRecovery?: () => Promise<void>,
    updateHint?: string,
  ) => Promise<void>;
  verify: () => Promise<boolean>;
  warn: (message: string) => void;
}): Promise<void> {
  if (!params.replacement) {
    await params.install();
    return;
  }
  const replacement = params.replacement;
  const { prefix } = resolveDurableLayout(params.env).layout;
  await fs.mkdir(prefix, { recursive: true });
  const { withFileLock } = await import("../infra/file-lock.js");
  await withFileLock(
    path.join(prefix, ".openclaw-service-install"),
    {
      retries: { retries: 600, factor: 1.2, minTimeout: 100, maxTimeout: 1_000 },
      stale: 30_000,
      staleRecovery: "remove-if-definitely-stale",
    },
    () => installUnderPackageLock({ ...params, replacement }),
  );
}

async function gatewayUsesCopy(env: NodeJS.ProcessEnv, packageRoot: string) {
  const gateway = await readGatewayServiceCommandLocation(env);
  if (!gateway) {
    return false;
  }
  const { gatewayServiceCommandUsesTree, resolveServiceEntrypoint } =
    await import("./service-layout.js");
  if (!resolveServiceEntrypoint(gateway)) {
    return false;
  }
  return gatewayServiceCommandUsesTree(packageRoot, gateway);
}

async function installUnderPackageLock(
  params: Parameters<typeof installDurableServiceCli>[0] & {
    replacement: DurableServiceCliReplacement;
  },
): Promise<void> {
  const replacement = params.replacement;
  const reusable =
    (await collectDurableCopyErrors(replacement.packageRoot, replacement.version)).length === 0;
  const exists = reusable || (await pathExists(replacement.packageRoot));
  if (exists && replacement.service === "node") {
    const shared = await gatewayUsesCopy(params.env, replacement.packageRoot).catch(
      reusable ? ignoreNonCleanupCommandError : undefined,
    );
    if (shared !== false) {
      const hint = shared
        ? "The node and Gateway share this copy of OpenClaw. To update both, update the Gateway first. Learn more at https://docs.openclaw.ai/install/updating/automatic-updates#update-a-node-by-hand"
        : "If this node shares its copy of OpenClaw with the Gateway, update the Gateway first.";
      if (!reusable) {
        throw new Error(`Neither service changed. ${hint}`);
      }
      return params.install(undefined, undefined, hint);
    }
  }
  if (reusable) {
    return params.install();
  }
  const staged = await stageDurableCopy(params.env, replacement);
  let activation: Promise<void> | undefined;
  let swapped = false;
  let settled = false;
  let outcome: "installed" | "verified" | "failed" = "failed";
  const settle = async (decision: "restore" | "retain" | "retire") => {
    settled = true;
    try {
      for (const warning of await staged.settle(decision)) {
        params.warn(warning);
      }
    } catch (error) {
      params.warn(`Durable OpenClaw copy cleanup failed: ${String(error)}`);
    }
  };
  const beforeRecovery = async () => {
    if (!activation || settled) {
      return;
    }
    await activation.catch(() => undefined);
    if (swapped) {
      await settle(exists ? "restore" : "retire");
    }
  };
  try {
    await params.install(
      () =>
        (activation ??= staged.activate().then(() => {
          swapped = true;
        })),
      beforeRecovery,
    );
    if (!activation) {
      throw new Error(
        "The service install finished without its mutation hook; the durable OpenClaw copy was not installed.",
      );
    }
    outcome = "installed";
    outcome = (await params.verify()) ? "verified" : "installed";
  } finally {
    if (!activation) {
      try {
        for (const warning of await staged.cancel()) {
          params.warn(warning);
        }
      } catch (error) {
        params.warn(`Durable OpenClaw copy cleanup failed: ${String(error)}`);
      }
    } else if (!settled && outcome === "failed" && exists && staged.published()) {
      params.warn(
        `The service install failed without a settled service recovery, so the durable OpenClaw copy at ${replacement.packageRoot} was left as installed and the previous copy's backup was kept. Check the service, then rerun the install.`,
      );
      await settle("retain");
    } else if (!settled) {
      await settle(outcome === "installed" ? "retain" : "retire");
    }
  }
}

async function stageDurableCopy(env: NodeJS.ProcessEnv, replacement: DurableServiceCliReplacement) {
  const [
    { runGlobalPackageUpdateSteps },
    { createGlobalInstallEnv, resolveGlobalInstallTarget },
    { runStep },
    { runCommandWithTimeout },
    { applyPathPrepend },
    { createDeferredCore },
  ] = await Promise.all([
    import("../infra/package-update-steps.js"),
    import("../infra/update-global.js"),
    import("../infra/update-runner-command.js"),
    import("../process/exec.js"),
    import("../infra/path-prepend.js"),
    import("../shared/deferred.js"),
  ]);
  const installEnv = await createGlobalInstallEnv(env, { manager: "npm" });
  applyPathPrepend(installEnv, [path.dirname(process.execPath)]);
  const target = await resolveGlobalInstallTarget({
    manager: "npm",
    runCommand: runCommandWithTimeout,
    timeoutMs: resolveTimeoutMs("daemon.durable-service-entrypoint.stage-durable-copy", 30_000),
    env: installEnv,
  });
  await fs.mkdir(replacement.globalRoot, { recursive: true });
  const prepared = createDeferredCore();
  const gate = createDeferredCore<boolean>();
  const cancelled = new Error("Durable OpenClaw copy replacement cancelled before activation");
  let transaction: PackageUpdateTransaction | undefined;
  type Identity = { dev: bigint; ino: bigint };
  let original: Identity | undefined;
  let replacedByAnotherInstall = false;
  const identityOf = (entry: string): Identity | undefined => {
    const stat = fsSync.lstatSync(entry, { bigint: true, throwIfNoEntry: false });
    return stat ? { dev: stat.dev, ino: stat.ino } : undefined;
  };
  const sameIdentity = (a: Identity | undefined, b: Identity | undefined) =>
    a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
  let baseline: Identity | undefined;
  let candidate: Identity | undefined;
  const failure = (step: { name: string; stderrTail?: string | null }) =>
    new Error(
      `Cannot install durable OpenClaw ${replacement.version} for the background service: ${step.stderrTail || step.name}`,
    );
  const completed = runGlobalPackageUpdateSteps({
    installTarget: {
      ...target,
      globalRoot: replacement.globalRoot,
      packageRoot: replacement.packageRoot,
    },
    installSpec: `openclaw@${replacement.version}`,
    requirePackageReplacement: true,
    packageName: "openclaw",
    packageRoot: replacement.packageRoot,
    validateCandidate: async (candidateRoot) => {
      candidate = identityOf(candidateRoot);
      baseline = identityOf(replacement.packageRoot);
      const entry = path.join(
        candidateRoot,
        path.relative(replacement.packageRoot, replacement.entrypoint),
      );
      return (await fs.access(entry).then(
        () => true,
        () => false,
      ))
        ? []
        : [
            {
              name: "durable-cli-entrypoint",
              command: `verify ${entry}`,
              cwd: candidateRoot,
              durationMs: 0,
              exitCode: 1,
              stderrTail: `The staged copy has no ${path.relative(candidateRoot, entry)}, which the service would run.`,
            },
          ];
    },
    runCommand: runCommandWithTimeout,
    runStep: (step) =>
      runStep({
        ...step,
        cwd: step.cwd ?? process.cwd(),
        runCommand: runCommandWithTimeout,
        stepIndex: 0,
        totalSteps: 0,
      }),
    timeoutMs: resolveTimeoutMs("daemon.durable-service-entrypoint.stage-durable-copy", 30_000),
    workTimeoutMs: null,
    env: installEnv,
    beforeActivate: async () => {
      prepared.resolve();
      if (!(await gate.promise)) {
        throw cancelled;
      }
      const live = identityOf(replacement.packageRoot);
      if (live === undefined ? baseline !== undefined : !sameIdentity(live, baseline)) {
        throw new Error(
          `The durable OpenClaw copy at ${replacement.packageRoot} changed while this install waited to replace it, probably by another update; nothing was replaced. Rerun the install to replace it with OpenClaw ${replacement.version}.`,
        );
      }
    },
    onTransaction: (registered) => {
      transaction = registered;
      original = identityOf(replacement.packageRoot);
    },
  });
  const outcome = await Promise.race([prepared.promise.then(() => null), completed]);
  if (outcome) {
    throw failure(outcome.failedStep ?? { name: "the package update stopped before activation" });
  }
  const unfenced = () => undefined;
  const restoreAuthority = (owned: Array<Identity | undefined>) => () => {
    const live = identityOf(replacement.packageRoot);
    if (live && !owned.some((identity) => sameIdentity(live, identity))) {
      replacedByAnotherInstall = true;
      throw new Error(
        `The durable OpenClaw copy at ${replacement.packageRoot} was replaced by another install before this failed install could restore it; keeping the current copy.`,
      );
    }
  };
  return {
    published: () => transaction !== undefined,
    activate: async () => {
      gate.resolve(true);
      const result = await completed;
      if (result.failedStep) {
        throw failure(result.failedStep);
      }
    },
    cancel: async (): Promise<string[]> => {
      gate.resolve(false);
      return await completed.then(
        () => [],
        (error: unknown) =>
          error === cancelled ? [] : [`Durable OpenClaw staging cleanup failed: ${String(error)}`],
      );
    },
    settle: async (decision: "restore" | "retain" | "retire"): Promise<string[]> => {
      await completed.catch(() => undefined);
      if (!transaction) {
        return [];
      }
      const warnings: string[] = [];
      if (decision === "restore") {
        const authority = restoreAuthority([
          candidate,
          original,
          identityOf(transaction.backupRoot),
        ]);
        const restored = await transaction.rollback(authority).catch((error: unknown) => {
          if (!replacedByAnotherInstall) {
            throw error;
          }
          return undefined;
        });
        if (replacedByAnotherInstall) {
          warnings.push(
            `The durable OpenClaw copy at ${replacement.packageRoot} was replaced by another install before this failed install could restore it; keeping the current copy and the previous copy's backup at ${transaction.backupRoot}.`,
          );
          return warnings;
        }
        if (restored && restored.exitCode !== 0) {
          warnings.push(
            `Could not restore the previous durable OpenClaw copy: ${restored.stderrTail ?? restored.name}`,
          );
        }
      }
      const retirement = await transaction.complete(
        { activationVerified: decision !== "retain" },
        unfenced,
      );
      if (retirement && retirement.exitCode !== 0) {
        warnings.push(retirement.stderrTail ?? retirement.name);
      }
      return warnings;
    },
  };
}
