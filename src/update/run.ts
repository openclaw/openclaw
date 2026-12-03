// One update, as the running release does it: admit, resolve, preflight, prepare, check with
// the new code, publish a pending trial. Everything after that belongs to the launcher (the
// switch and its trial) and to the new build (migration at boot, `ready`).
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import {
  assertGlobalUpdateOwner,
  assertMacosGitForUnownedCheckout,
  UpdatePreMutationError,
} from "../cli/update-cli/shared.js";
import type { PostCorePluginUpdateResult } from "../cli/update-cli/update-command-plugins-internals.js";
import { resolveStateDir } from "../config/paths.js";
import { isBunRuntime } from "../daemon/runtime-binary.js";
import { hasErrnoCode } from "../infra/errno.js";
import { formatErrorMessage, formatUncaughtError } from "../infra/errors.js";
import { gitCommitPrefixesMatch } from "../infra/git-commit.js";
import { gitCommandArgv } from "../infra/git-exec.js";
import { resolveNpmCommand } from "../infra/npm-command.js";
import { compareSemverStrings } from "../infra/npm-registry-spec.js";
import type { UpdateChannel } from "../infra/update-channels.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import { isPackageTargetAlreadyCurrent } from "../infra/update-global.js";
import { describeUnavailableMacosSystemGit } from "../infra/update-macos-git.js";
import { UPDATE_RUN_DIAGNOSTIC_LIMIT, UPDATE_RUN_TEXT_LIMIT } from "../infra/update-run-limits.js";
import { listUpdateRunsAsync } from "../infra/update-run-reader.js";
import type { UpdateRunStep } from "../infra/update-run-record.js";
import { assertUpdateRecoveryDirectoryAdmission } from "../infra/update-run-recovery-admission.js";
import {
  finishUpdateRunAsync,
  recordUpdateRunPhaseAsync,
  recordUpdateRunStepAsync,
} from "../infra/update-run-write.async.js";
import { SystemPackageOwnershipError } from "../infra/update-system-package-ownership.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { formatUpdatePluginRetryLine } from "../shared/update-plugin-retry-line.js";
import { parsePackageOpenClawSchemaVersions } from "../state/openclaw-schema-versions.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { checkRelease } from "./check-release.js";
import { stageReleaseService } from "./convert-service.js";
import {
  checkUpdateInstallationSlot,
  detectUpdateInstall,
  isNodeOnlyUpdateInstallation,
  resolveInstalledPackageFrontend,
} from "./installation-identity.js";
import { writeLauncher } from "./launcher.js";
import { preflight } from "./preflight.js";
import { prepareGit, type PrepareResult } from "./prepare-git.js";
import { preparePackage } from "./prepare-package.js";
import {
  captureServingRelease,
  ServingReleaseError,
  verifyServingRelease,
  type ServingRelease,
} from "./serving-release.js";
import {
  acquireUpdateLock,
  allocateStaging,
  collectReleases,
  createTrialPending,
  hasReleaseUpdateOwner,
  publishStaging,
  readTrial,
  resolvePrefix,
  switchLink,
} from "./store.js";
import { gitTargetSupportsReleaseUpdates, resolveTarget } from "./target.js";

/** Preparation budget; an overrun keeps custody until its owner releases or exits. */
export const PREPARE_DEADLINE_MS = 45 * 60_000;
const CHECK_RELEASE_TIMEOUT_MS = 3 * 60_000;

export type UpdateRunOutcome =
  | { status: "pending"; target: { version: string }; releaseRoot: string }
  | { status: "current"; version: string; pluginsChanged: boolean }
  | { status: "failed"; reason: string; message: string };

/**
 * Prepares and publishes the next release for `runId`. The caller restarts the Gateway when
 * this returns "pending"; the launcher then switches on its next child start.
 */
export async function prepareUpdate(params: {
  runId: string;
  runningRoot: string;
  runningVersion: string;
  channel: UpdateChannel;
  tag?: string;
  sha?: string;
  node?: string;
  env?: NodeJS.ProcessEnv;
  /** The operator's overall budget (`--timeout`); without it, the default preparation deadline. */
  timeoutMs?: number;
  /** `--accept-capabilities`: plugin maintenance may accept widened plugin capabilities. */
  acceptCapabilities?: boolean;
}): Promise<UpdateRunOutcome> {
  const timeoutMs = params.timeoutMs ?? PREPARE_DEADLINE_MS;
  const deadline = Date.now() + timeoutMs;
  const env = params.env ?? process.env;
  const prefix = resolvePrefix(env);
  const node = params.node ?? process.execPath;
  let serving: ServingRelease;
  // Already current: plugins are still maintained, by the running core; the caller restarts
  // a running Gateway only when they changed.
  const current = async (version: string): Promise<UpdateRunOutcome> => {
    await verifyServingRelease(serving);
    const { plugins, step, nextAction } = await runPluginMaintenance({
      root: serving.root,
      node,
      env,
      channel: params.channel,
      timeoutMs: Math.max(1, deadline - Date.now()),
      acceptCapabilities: params.acceptCapabilities,
    });
    await recordUpdateRunStepAsync(params.runId, step, { env });
    await finishUpdateRunAsync(
      params.runId,
      {
        status: "skipped",
        reason: "already-current",
        ...(nextAction ? { nextAction } : {}),
      },
      { env },
    );
    return { status: "current", version, pluginsChanged: plugins?.changed === true };
  };
  const fail = async (
    reason: string,
    message: string,
    output?: string,
  ): Promise<UpdateRunOutcome> => {
    // The ledger bounds detail from the head; preserve the command's final error first.
    const detail = output
      ? sliceUtf16Safe(stripAnsi(output).trim(), -UPDATE_RUN_TEXT_LIMIT)
      : undefined;
    await finishUpdateRunAsync(
      params.runId,
      {
        status: "failed",
        reason,
        nextAction: message,
        ...(detail ? { diagnostics: { failure: { step: "outcome", detail } } } : {}),
      },
      { env },
    );
    return { status: "failed", reason, message };
  };
  let staging: Awaited<ReturnType<typeof allocateStaging>> | undefined;
  let releaseRoot: string | undefined;
  let gitCheckout: string | undefined;
  try {
    const lock = await acquireUpdateLock({ runId: params.runId, deadlineMs: timeoutMs }, prefix);
    if (!lock.acquired) {
      return await fail("update-running", `Update ${lock.lock.runId} is already running.`);
    }
    try {
      const trial = await readTrial(prefix);
      if (trial && ["pending", "trial", "restoring"].includes(trial.phase)) {
        return await fail(
          "update-running",
          "Another update is switching releases. Try again in a few minutes.",
        );
      }
      await checkUpdateInstallationSlot(params.runningRoot, env);
      await assertUpdateRecoveryDirectoryAdmission(resolveOpenClawStateSqlitePath(env));
      serving = await captureServingRelease({
        runningRoot: params.runningRoot,
        runningVersion: params.runningVersion,
        prefix,
        trial,
        env,
      });
      const runningRoot = serving.root;
      if (serving.selection) {
        await recordUpdateRunPhaseAsync(
          params.runId,
          "requested",
          {
            before: {
              version: serving.version,
              sha: serving.sha,
              buildId: serving.selection.capture.release.build,
            },
          },
          { env },
        );
      }
      const handedOverRunId = serving.handedOverRunId;
      for (;;) {
        const unfinished = await listUpdateRunsAsync(
          {
            active: true,
            limit: 100,
            excludeRunIds: handedOverRunId ? [params.runId, handedOverRunId] : [params.runId],
          },
          { env },
          { current: true },
        );
        if (unfinished.length === 0) {
          break;
        }
        for (const run of unfinished) {
          await finishUpdateRunAsync(
            run.runId,
            { status: "failed", reason: "interrupted" },
            { env },
          );
        }
      }
      const missingGit = await describeUnavailableMacosSystemGit(runCommandWithTimeout, {
        timeoutMs: Math.min(10_000, Math.max(1, deadline - Date.now())),
      });
      const install = missingGit
        ? ({ kind: "package" } as const)
        : await detectUpdateInstall(runningRoot);
      if (
        install.kind === "package" &&
        !(await hasReleaseUpdateOwner(env)) &&
        (await isNodeOnlyUpdateInstallation(env))
      ) {
        return await fail(
          "package-installer-owned",
          "No local Gateway can activate a release trial on this node-only installation. Nothing was staged. Rerun openclaw update to use its package installer.",
        );
      }
      try {
        const ownership = {
          root: runningRoot,
          installKind: install.kind,
          timeoutMs: Math.max(1, deadline - Date.now()),
        };
        await assertGlobalUpdateOwner(ownership);
        if (missingGit) {
          await assertMacosGitForUnownedCheckout(ownership, { missingGit });
        }
      } catch (error) {
        if (
          error instanceof SystemPackageOwnershipError ||
          error instanceof UpdatePreMutationError
        ) {
          return await fail(error.reason, error.message);
        }
        throw error;
      }
      // Releases left by an earlier update; never on the critical path.
      void collectReleases(prefix).catch(() => undefined);
      staging = await allocateStaging({ kind: install.kind }, prefix);
      let target;
      try {
        target = await resolveTarget({
          kind: install.kind,
          channel: params.channel,
          checkout: install.kind === "git" ? install.checkout : undefined,
          tag: params.tag,
          sha: params.sha,
          timeoutMs: Math.max(1, deadline - Date.now()),
          archiveWorkspace: staging.path,
        });
      } catch (error) {
        return await fail("no-target", `No update target: ${formatErrorMessage(error)}`);
      }
      const frontend = params.tag?.startsWith("file:")
        ? await resolveInstalledPackageFrontend(path.resolve(params.tag.slice(5)))
        : undefined;
      await recordUpdateRunPhaseAsync(
        params.runId,
        "staging",
        {
          target: {
            kind: install.kind,
            version: target.version,
            ...(target.kind === "git" ? { sha: target.sha } : {}),
          },
        },
        { env },
      );
      if (
        target.kind === "package" &&
        isPackageTargetAlreadyCurrent({
          currentVersion: serving.version,
          targetVersion: target.version,
          target: target.spec,
        })
      ) {
        return await current(target.version);
      }
      // The serving build decides, not the checkout HEAD: a pull without a rebuild still runs the
      // old code. An unknown build commit prepares a release.
      const loaded = target.kind === "git" ? serving.sha : null;
      if (target.kind === "git" && loaded && gitCommitPrefixesMatch(loaded, target.sha)) {
        return await current(target.version);
      }
      // System-level services can keep their definition: both package entry points already
      // forward through this marker. Refuse an unwritable global package before preparing.
      if (
        install.kind === "package" &&
        !runningRoot.startsWith(path.join(prefix, "releases") + path.sep)
      ) {
        const marker = path.join(runningRoot, ".openclaw-launcher");
        try {
          const exists = await fs.stat(marker).catch((error: unknown) => {
            if (!hasErrnoCode(error, "ENOENT")) {
              throw error;
            }
            return null;
          });
          await fs.access(exists ? marker : runningRoot, fsConstants.W_OK);
        } catch {
          return await fail(
            "package-not-writable",
            `The global package at ${runningRoot} is not writable. Update it as its owning user.`,
          );
        }
      }
      const releaseAwareGit =
        target.kind !== "git" ||
        (await gitTargetSupportsReleaseUpdates(
          target.checkout,
          target.sha,
          Math.max(1, deadline - Date.now()),
        ));
      const checked = await preflight({
        kind: install.kind,
        target,
        runningRoot,
        prefix,
        stateDir: resolveStateDir(env),
        node,
        env,
      });
      if (!checked.ok) {
        return await fail(checked.reason, checked.message);
      }
      if (target.kind === "git" && !releaseAwareGit) {
        return await fail(
          "release-updates-unsupported",
          `This commit predates release updates. In your OpenClaw Git checkout, run: git checkout ${target.sha} && pnpm install --frozen-lockfile && pnpm build && pnpm ui:build. The current version is still running.`,
        );
      }
      const onStep = async (name: string, status: "in_progress" | "completed") => {
        await recordUpdateRunStepAsync(
          params.runId,
          {
            step: `prepare:${name}`,
            status,
            ...(status === "in_progress" ? { startedAtMs: Date.now() } : { endedAtMs: Date.now() }),
          },
          { env },
        );
      };
      gitCheckout = target.kind === "git" ? target.checkout : undefined;
      const prepared: PrepareResult =
        target.kind === "git"
          ? await prepareGit({
              checkout: target.checkout,
              runningRoot,
              sha: target.sha,
              staging: staging.path,
              node,
              timeoutMs: Math.max(1, deadline - Date.now()),
              onStep,
            })
          : await preparePackage({
              spec: target.spec,
              archivePath: target.archivePath,
              staging: staging.path,
              npm:
                isBunRuntime(node) || (node === process.execPath && process.versions.bun)
                  ? resolveNpmCommand([])
                  : [npmBesideNode(node)],
              node,
              timeoutMs: Math.max(1, deadline - Date.now()),
              env,
              onStep,
            });
      if (!prepared.ok) {
        return await fail(
          prepared.reason,
          "The new version could not be built. The current version is still running.",
          prepared.stderrTail,
        );
      }
      // An explicit artifact can be rebuilt at the same version: only the same known build
      // identity is current. Missing identity is not equality.
      if (
        target.kind === "package" &&
        prepared.buildId &&
        prepared.version === serving.version &&
        prepared.buildId === (await readBuiltGatewayBuildId(runningRoot))
      ) {
        return await current(prepared.version);
      }
      await recordUpdateRunPhaseAsync(params.runId, "validating", {}, { env });
      // Missing modules identify an unsupported old target; command failures never bypass checks.
      if (target.kind === "package") {
        const modules = await fs.readdir(path.join(prepared.releaseRoot, "dist"));
        if (
          !["check-release", "gateway-trial"].every((name) =>
            modules.some((file) => new RegExp(`^${name}(?:-[\\w-]+)?\\.m?js$`).test(file)),
          )
        ) {
          return await fail(
            "release-updates-unsupported",
            `This version predates release updates. To install it manually, run: npm i -g ${JSON.stringify(`openclaw@${target.version}`)}. The current version is still running.`,
          );
        }
      }
      const checkStartedAtMs = Date.now();
      const verdict = await runCheckRelease(prepared.releaseRoot, node, env);
      if (verdict.candidate) {
        await recordUpdateRunPhaseAsync(
          params.runId,
          "validating",
          {
            origin: {
              releaseAdmission: {
                owner: "candidate",
                candidateVersion: prepared.version,
                verdict: verdict.ok ? "admit" : "refuse",
                ...(verdict.reason ? { reason: verdict.reason } : {}),
                warnings: (verdict.candidate.warnings ?? []).slice(0, UPDATE_RUN_DIAGNOSTIC_LIMIT),
              },
            },
            step: {
              step: "candidate-release-check",
              status: verdict.ok ? "completed" : "failed",
              startedAtMs: checkStartedAtMs,
              endedAtMs: Date.now(),
            },
          },
          { env },
        );
      }
      if (!verdict.ok) {
        return await fail(
          "release-check-failed",
          `The new version failed its checks: ${verdict.reason ?? "unknown"}. The current version is still running.`,
          verdict.detail,
        );
      }
      await verifyServingRelease(serving);
      releaseRoot = await publishStaging(staging);
      staging = undefined;
      if (target.kind === "git") {
        // The worktree was registered at its staging path; record where it now lives.
        const repaired = await runCommandWithTimeout(
          ["git", "-C", target.checkout, "worktree", "repair", releaseRoot],
          { timeoutMs: 30_000 },
        );
        if (repaired.code !== 0) {
          return await fail(
            "release-registration-failed",
            "The new version could not be registered with Git. The current version is still running.",
            repaired.stderr,
          );
        }
      }
      const launcher = await writeLauncher(prefix);
      // Preserve the selected runtime even when a newer linked worktree invoked this update.
      // Only a first conversion needs to attach the running tree to the launcher.
      const slot = path.join(prefix, "openclaw");
      let previous: string;
      if (serving.selection) {
        previous = serving.selection.capture.target;
      } else {
        const served = await fs.realpath(slot).catch(() => null);
        if (served !== runningRoot) {
          await switchLink(path.relative(prefix, runningRoot), prefix);
        }
        previous = await fs.readlink(slot);
      }
      if (
        install.kind === "package" &&
        !runningRoot.startsWith(path.join(prefix, "releases") + path.sep)
      ) {
        const warnings: string[] = [];
        await stageReleaseService({
          runningRoot,
          launcher,
          env,
          warn: (message) => warnings.push(message),
        });
        if (warnings.length > 0) {
          await recordUpdateRunStepAsync(
            params.runId,
            { step: "service-definition", status: "completed", detail: warnings.join("\n") },
            { env },
          );
        }
      }
      await markForwarding(runningRoot, launcher, prefix);
      // Older releases lack post-ready maintenance, but a lower semver can still have
      // newer schemas. Never let that candidate migrate live state before the trial.
      if ((compareSemverStrings(serving.version, prepared.version) ?? 0) > 0) {
        const schemas = parsePackageOpenClawSchemaVersions(
          JSON.parse(await fs.readFile(path.join(releaseRoot, "package.json"), "utf8")),
        );
        if (
          !schemas ||
          (serving.schemas &&
            schemas.state <= serving.schemas.state &&
            schemas.agent <= serving.schemas.agent)
        ) {
          const { step } = await runPluginMaintenance({
            root: releaseRoot,
            node,
            env,
            channel: params.channel,
            timeoutMs: Math.max(1, deadline - Date.now()),
            acceptCapabilities: params.acceptCapabilities,
          });
          await recordUpdateRunStepAsync(params.runId, step, { env });
        }
      }
      // Only an admitted global frontend is attached; arbitrary local artifacts stay independent.
      if (frontend) {
        try {
          await markForwarding(frontend.root, launcher, prefix);
        } catch (error) {
          await recordUpdateRunStepAsync(
            params.runId,
            {
              step: "forwarding",
              status: "failed",
              detail: `The npm entry could not be attached to the resident launcher: ${formatErrorMessage(error)}. It remains a separate CLI.`,
            },
            { env },
          );
        }
      }
      await recordUpdateRunPhaseAsync(
        params.runId,
        "activating",
        {
          after: {
            version: prepared.version,
            ...(prepared.buildId ? { buildId: prepared.buildId } : {}),
          },
        },
        { env },
      );
      await verifyServingRelease(serving);
      await createTrialPending(
        {
          runId: params.runId,
          target: path.relative(prefix, releaseRoot),
          previous,
          version: prepared.version,
          buildId: prepared.buildId,
          ...(params.acceptCapabilities !== undefined
            ? { acceptCapabilities: params.acceptCapabilities }
            : {}),
        },
        prefix,
      );
      return { status: "pending", target: { version: prepared.version }, releaseRoot };
    } finally {
      const abandonedRoot = staging?.releaseRoot ?? releaseRoot;
      // Trial publication can succeed before its directory sync reports an error.
      if (
        abandonedRoot &&
        (!releaseRoot || (await readTrial(prefix))?.target !== path.relative(prefix, releaseRoot))
      ) {
        if (gitCheckout) {
          // Retire Git's registration before deleting a candidate without a pending trial.
          await runCommandWithTimeout(
            gitCommandArgv(gitCheckout, ["worktree", "remove", "--force", abandonedRoot]),
            { timeoutMs: 30_000, killProcessTree: true },
          ).catch(() => undefined);
        }
        await fs
          .rm(staging?.path ?? path.dirname(abandonedRoot), { recursive: true, force: true })
          .catch(() => undefined);
      }
      await lock.release().catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof ServingReleaseError) {
      return await fail(error.reason, error.message);
    }
    return await fail(
      "update-failed",
      "The update failed before anything changed. The current version is still running.",
      // Exceptions put the cause first; fail() retains command-output tails.
      sliceUtf16Safe(formatUncaughtError(error), 0, UPDATE_RUN_TEXT_LIMIT),
    );
  }
}

/**
 * Leaves the marker `release-launcher-forward.mjs` reads, so entry points written for the
 * running tree (service definitions, PATH shims) start the launcher. Never inside a release.
 */
export async function markForwarding(runningRoot: string, launcher: string, prefix: string) {
  if (runningRoot.startsWith(path.join(prefix, "releases") + path.sep)) {
    return;
  }
  // A main working tree keeps the marker inside `.git`; a linked worktree's `.git` is a file,
  // so it and package trees use the root-level marker the forwarder also reads.
  const gitDir = await fs.stat(path.join(runningRoot, ".git")).catch(() => null);
  const marker = gitDir?.isDirectory()
    ? path.join(runningRoot, ".git", "openclaw-launcher")
    : path.join(runningRoot, ".openclaw-launcher");
  await fs.writeFile(marker, `${launcher}\n`);
}

function npmBesideNode(node: string): string {
  return path.join(path.dirname(node), process.platform === "win32" ? "npm.cmd" : "npm");
}

/** The new code judges itself, at the path it will serve from. */
async function runCheckRelease(releaseRoot: string, node: string, env: NodeJS.ProcessEnv) {
  const result = await runReleaseCommand(
    releaseRoot,
    node,
    env,
    ["check-release", "--json"],
    CHECK_RELEASE_TIMEOUT_MS,
  );
  // SAFETY: the child is this release's own `update check-release --json`, which writes checkRelease's result.
  const parsed = result.parsed as Awaited<ReturnType<typeof checkRelease>> | undefined;
  if (!parsed) {
    return {
      ok: false,
      reason: result.code === null ? "timed out" : `exited ${result.code}`,
      detail: result.stderr,
    };
  }
  const failed = parsed.surfaces.filter((surface) => surface.error);
  return {
    ok: parsed.ok && result.code === 0,
    candidate: parsed,
    reason: parsed.reason,
    detail: failed.map((s) => `${s.plugin}/${s.surface}: ${s.error}`).join("\n") || result.stderr,
  };
}

/**
 * Plugins follow the serving core and report their required maintenance result separately
 * from core activation. A failed step keeps the core serving and records how to retry.
 */
export async function runPluginMaintenance(params: {
  root: string;
  node: string;
  env: NodeJS.ProcessEnv;
  channel: UpdateChannel;
  timeoutMs: number;
  acceptCapabilities?: boolean;
}): Promise<{
  plugins: PostCorePluginUpdateResult | undefined;
  step: UpdateRunStep;
  nextAction?: string;
}> {
  const startedAtMs = Date.now();
  const args = [
    "plugins",
    "--json",
    "--channel",
    params.channel,
    "--timeout",
    String(Math.max(1, Math.ceil(params.timeoutMs / 1000))),
    ...(params.acceptCapabilities ? ["--accept-capabilities"] : []),
  ];
  const result = await runReleaseCommand(
    params.root,
    params.node,
    params.env,
    args,
    params.timeoutMs,
    // The maintenance CLI must unwind package work and release its lease before the next boot.
    5_000,
  );
  // SAFETY: the child is this release's own `update plugins --json`, which writes updatePluginsAfterCoreUpdate's result.
  const plugins = result.parsed as PostCorePluginUpdateResult | undefined;
  if (plugins) {
    // A later convergence repair supersedes an earlier failure for the same plugin.
    plugins.npm.outcomes = [
      ...new Map(plugins.npm.outcomes.map((outcome) => [outcome.pluginId, outcome])).values(),
    ];
  }
  const failures = plugins?.npm.outcomes.filter((outcome) => outcome.status === "error") ?? [];
  // Failed maintenance remains a failed step, not a failed core update.
  const failed =
    result.code !== 0 ||
    !plugins ||
    plugins.status === "error" ||
    plugins.sync.errors.length > 0 ||
    failures.length > 0;
  const messages = plugins
    ? [
        ...(plugins.warnings ?? []).map((warning) => warning.message),
        ...plugins.sync.warnings,
        ...plugins.sync.errors,
        ...failures.map((outcome) => outcome.message),
        ...(plugins.reason ? [plugins.reason] : []),
      ]
    : [];
  if (failed && messages.length === 0) {
    // The CLI's failure renderer owns this prefix; earlier stderr may be runtime warnings.
    const reasonPrefix = "[openclaw] Reason: ";
    const reason = stripAnsi(result.stderr)
      .split(/\r?\n/u)
      .find((line) => line.startsWith(reasonPrefix))
      ?.slice(reasonPrefix.length);
    messages.push(
      reason ||
        result.stderr.trim() ||
        (result.code === null ? "timed out" : `exited ${result.code}`),
    );
  }
  const nextAction = failed
    ? `openclaw plugins update ${failures.map((outcome) => outcome.pluginId).join(" ") || "--all"}`
    : undefined;
  let detail = messages.join("\n");
  if (nextAction) {
    const retry = formatUpdatePluginRetryLine(nextAction);
    const diagnostic = sliceUtf16Safe(
      detail,
      0,
      Math.max(0, UPDATE_RUN_TEXT_LIMIT - retry.length - 1),
    );
    detail = diagnostic ? `${diagnostic}\n${retry}` : retry;
  }
  return {
    plugins,
    ...(nextAction ? { nextAction } : {}),
    step: {
      step: "plugins",
      status: failed ? "failed" : "completed",
      startedAtMs,
      endedAtMs: Date.now(),
      ...(messages.length > 0 ? { detail } : {}),
    },
  };
}

/** Runs one of the release's own `openclaw update` subcommands; its JSON is the last stdout line. */
async function runReleaseCommand(
  root: string,
  node: string,
  env: NodeJS.ProcessEnv,
  args: string[],
  timeoutMs: number,
  killGraceMs?: number,
) {
  // The child is not a launcher child, whatever this process is.
  const childEnv = { ...env };
  delete childEnv.OPENCLAW_LAUNCHER_IPC;
  // The process owner ends the whole tree (npm and its children too) and waits for it at timeout.
  const result = await runCommandWithTimeout(
    [node, path.join(root, "openclaw.mjs"), "update", ...args],
    { cwd: root, baseEnv: childEnv, timeoutMs, killProcessTree: true, killGraceMs },
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
  } catch {
    parsed = undefined;
  }
  return {
    code: result.termination === "exit" ? result.code : null,
    parsed,
    stderr: result.stderr.slice(-8192),
  };
}
