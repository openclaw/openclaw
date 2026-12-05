import { assertReadableGitMetadata } from "../cli/update-cli/schema-preflight.js";
import { ensureGitCheckout, resolveGitInstallDir } from "../cli/update-cli/shared.js";
import { gitCommitPrefixesMatch } from "../infra/git-commit.js";
import { compareSemverStrings } from "../infra/npm-registry-spec.js";
import type { DevUpdateTarget } from "../infra/update-dev-target.js";
import { UpdatePreMutationError } from "../infra/update-pre-mutation-error.js";
import { buildUpdateCommandRunner } from "../infra/update-runner-command.js";
import { describeUnsupportedGit } from "../infra/update-runner-git-commands.js";
import { updateGitRelease } from "../infra/update-runner-git-release.js";
import type { OpenClawSchemaVersions } from "../state/openclaw-schema-versions.js";
import type { UpdateTarget } from "./target.js";

type GitTarget = Extract<UpdateTarget, { kind: "git" }>;
export async function buildDevSwitch(params: {
  runningRoot: string;
  servingVersion: string;
  servingSha: string | null;
  servingSchemas?: OpenClawSchemaVersions;
  env: NodeJS.ProcessEnv;
  node: string;
  timeoutMs: number;
  devTarget?: DevUpdateTarget;
  checkCandidate: (target: GitTarget) => Promise<void>;
}) {
  const startedAt = Date.now();
  const remaining = () => Math.max(1, params.timeoutMs - (Date.now() - startedAt));
  const dir = resolveGitInstallDir();
  const runner = await buildUpdateCommandRunner();
  const unsupported = await describeUnsupportedGit(runner.runCommand, {
    cwd: params.runningRoot,
    timeoutMs: remaining(),
  });
  if (unsupported) throw new UpdatePreMutationError("git-version-unsupported", unsupported);
  const { checkoutDir: checkout, step } = await ensureGitCheckout({
    dir,
    timeoutMs: remaining(),
    env: runner.defaultCommandEnv,
  });
  if (step && step.exitCode !== 0) {
    return { ok: false as const, reason: "git-clone-failed", detail: step.stderrTail ?? undefined };
  }
  let historicalSha: string | undefined;
  const historical = new Error("This target needs the in-place installer.");
  const result = await updateGitRelease(
    {
      ...runner,
      gitRoot: checkout,
      previousPackageRoot: params.runningRoot,
      timeoutMs: remaining(),
      startedAt,
      opts: {
        channel: "dev",
        devTarget: params.devTarget,
        timeoutMs: remaining(),
        releaseNode: params.node,
        inspectGitTarget: async (target) => {
          assertReadableGitMetadata(target.metadataUnreadable);
          if (!target.sha || !target.version)
            throw new UpdatePreMutationError(
              "target-metadata-unavailable",
              "The Git revision or version could not be read. The current installation was not switched.",
            );
          // A higher reader floor always needs a trial. A genuinely older build must
          // reach its own downgrade and plugin admission before the first checkout.
          const before = params.servingSchemas;
          const next = target.schemaVersions;
          const forwardSchema =
            before && next && (next.state > before.state || next.agent > before.agent);
          if (!forwardSchema) {
            const order = compareSemverStrings(target.version, params.servingVersion);
            let older =
              !before ||
              !next ||
              next.state < before.state ||
              next.agent < before.agent ||
              order === null ||
              order < 0;
            if (!older && params.servingSha && /^[0-9a-f]{7,64}$/iu.test(params.servingSha)) {
              const base = await runner.runCommand(
                ["git", "-C", checkout, "merge-base", params.servingSha, target.sha],
                { cwd: checkout, timeoutMs: remaining() },
              );
              const ancestor = base.code === 0 ? base.stdout.trim() : "";
              const descendant = Boolean(
                ancestor && gitCommitPrefixesMatch(ancestor, params.servingSha),
              );
              older = !descendant && (order === 0 || ancestor === target.sha);
            } else if (order === 0) {
              older = true;
            }
            if (older) {
              historicalSha = target.sha;
              throw historical;
            }
          }
          try {
            await params.checkCandidate({
              kind: "git",
              checkout,
              sha: target.sha,
              version: target.version,
            });
          } catch (error) {
            if (
              !forwardSchema &&
              error instanceof UpdatePreMutationError &&
              error.reason === "release-updates-unsupported"
            ) {
              historicalSha = target.sha;
              throw historical;
            }
            throw error;
          }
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
      historicalSha &&
      (error === historical || (error instanceof Error && error.cause === historical))
    ) {
      return { ok: false as const, reason: "in-place" as const, sha: historicalSha };
    }
    throw error;
  });
  if ("sha" in result && !("releaseRoot" in result)) return result;
  if (!("releaseRoot" in result))
    return {
      ok: false as const,
      reason: result.reason ?? "preflight-no-good-commit",
      detail: result.steps.at(-1)?.stderrTail ?? undefined,
    };
  return { ok: true as const, checkout, ...result };
}
