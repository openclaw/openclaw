import { assertReadableGitMetadata } from "../cli/update-cli/schema-preflight.js";
import { ensureGitCheckout, resolveGitInstallDir } from "../cli/update-cli/shared.js";
import { gitCommitPrefixesMatch } from "../infra/git-commit.js";
import { compareSemverStrings } from "../infra/npm-registry-spec.js";
import type { DevUpdateTarget, HistoricalDevTarget } from "../infra/update-dev-target.js";
import { UpdatePreMutationError } from "../infra/update-pre-mutation-error.js";
import { buildUpdateCommandRunner } from "../infra/update-runner-command.js";
import { describeUnsupportedGit } from "../infra/update-runner-git-commands.js";
import { updateGitRelease } from "../infra/update-runner-git-release.js";
import type { ServingRelease } from "./serving-release.js";
import type { UpdateTarget } from "./target.js";

const buildFailure =
  "The Git candidate could not be prepared. The current version is still running.";
type GitTarget = Extract<UpdateTarget, { kind: "git" }>;
export async function buildDevSwitch(params: {
  serving: ServingRelease;
  node: string;
  timeoutMs: number;
  devTarget?: DevUpdateTarget;
  checkCandidate: (target: GitTarget, allowHistorical?: boolean) => Promise<boolean>;
}) {
  const startedAt = Date.now();
  const remaining = () => {
    const ms = params.timeoutMs - (Date.now() - startedAt);
    if (ms <= 0) {
      throw new Error("Update preparation exceeded its deadline.");
    }
    return ms;
  };
  const { serving } = params;
  const runner = await buildUpdateCommandRunner();
  const runCommand: typeof runner.runCommand = (argv, options) =>
    runner.runCommand(argv, {
      ...options,
      // Cleanup commands have their own signal and budget. Candidate work shares one deadline.
      timeoutMs: options.signal
        ? options.timeoutMs
        : Math.min(options.timeoutMs ?? Infinity, remaining()),
    });
  const unsupported = await describeUnsupportedGit(runCommand, {
    cwd: serving.root,
    timeoutMs: remaining(),
  });
  if (unsupported) {
    throw new UpdatePreMutationError("git-version-unsupported", unsupported);
  }
  const { checkoutDir: checkout, step } = await ensureGitCheckout({
    dir: resolveGitInstallDir(),
    timeoutMs: remaining(),
    env: runner.defaultCommandEnv,
  });
  if (step && step.exitCode !== 0) {
    throw new UpdatePreMutationError("git-clone-failed", step.stderrTail || buildFailure);
  }
  let handback: HistoricalDevTarget | undefined;
  const historical = new Error("This target needs the in-place installer.");
  const result = await updateGitRelease(
    {
      defaultCommandEnv: runner.defaultCommandEnv,
      runCommand,
      gitRoot: checkout,
      previousPackageRoot: serving.root,
      timeoutMs: remaining(),
      startedAt,
      opts: {
        channel: "dev",
        devTarget: params.devTarget,
        timeoutMs: remaining(),
        releaseNode: params.node,
        inspectGitTarget: async (target, cursor) => {
          assertReadableGitMetadata(target.metadataUnreadable);
          if (!target.sha) {
            throw new UpdatePreMutationError(
              "target-metadata-unavailable",
              "The Git revision or version could not be read. The current installation was not switched.",
            );
          }
          // A higher reader floor always needs a trial. A genuinely older build must
          // reach its own downgrade and plugin admission before the first checkout.
          const before = serving.schemas;
          const next = target.schemaVersions;
          const forwardSchema =
            before && next && (next.state > before.state || next.agent > before.agent);
          let older = false;
          if (!forwardSchema) {
            const order = compareSemverStrings(target.version ?? null, serving.version);
            older =
              !before ||
              !next ||
              next.state < before.state ||
              next.agent < before.agent ||
              order === null ||
              order < 0;
            if (!older && serving.sha && /^[0-9a-f]{7,64}$/iu.test(serving.sha)) {
              const base = await runCommand(
                ["git", "-C", checkout, "merge-base", serving.sha, target.sha],
                { cwd: checkout, timeoutMs: remaining() },
              );
              const ancestor = base.code === 0 ? base.stdout.trim() : "";
              const descendant = Boolean(ancestor && gitCommitPrefixesMatch(ancestor, serving.sha));
              older = !descendant && (order === 0 || ancestor === target.sha);
            } else if (order === 0) {
              older = true;
            }
          }
          if (!older) {
            if (!target.version) {
              throw new UpdatePreMutationError(
                "target-metadata-unavailable",
                "A release trial needs a target version. The current installation was not switched.",
              );
            }
            if (
              await params.checkCandidate(
                { kind: "git", checkout, sha: target.sha, version: target.version },
                !forwardSchema,
              )
            ) {
              return;
            }
          }
          handback = { sha: target.sha, cursor };
          throw historical;
        },
        validateCandidate: async () => {},
        beforeGitMutation: async () => {
          throw new Error("A prepared dev switch cannot publish an in-place release.");
        },
      },
    },
    true,
  ).catch((error: unknown) => {
    if (
      handback &&
      (error === historical || (error instanceof Error && error.cause === historical))
    ) {
      return { status: "in-place" as const, ...handback };
    }
    throw error;
  });
  if ("releaseRoot" in result) {
    return { ok: true as const, kind: "git" as const, checkout, ...result };
  }
  if (result.status === "in-place") {
    return result;
  }
  throw new UpdatePreMutationError(
    result.reason ?? "preflight-no-good-commit",
    result.steps.at(-1)?.stderrTail || buildFailure,
  );
}
