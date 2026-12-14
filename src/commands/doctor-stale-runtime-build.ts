import type { HealthFinding } from "../flows/health-checks.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { gitCommitPrefixesMatch, resolveCommitHash } from "../infra/git-commit.js";
import { readInstallOwner } from "../infra/install-owner.js";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { readBuiltRuntimeCommit, readBuiltRuntimeIsolation } from "../infra/update-git-runtime.js";

const STALE_RUNTIME_BUILD_CHECK_ID = "core/doctor/stale-runtime-build";

export async function collectStaleRuntimeBuildFindings(
  params: { env?: NodeJS.ProcessEnv; root?: string } = {},
): Promise<readonly HealthFinding[]> {
  const env = params.env ?? process.env;
  if (isTruthyEnvValue(env.OPENCLAW_UPDATE_IN_PROGRESS)) {
    return [];
  }
  const root = params.root ?? resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  if (!root || (await readInstallOwner(root))) {
    return [];
  }
  const [builtCommit, isolation] = await Promise.all([
    readBuiltRuntimeCommit(root),
    readBuiltRuntimeIsolation(root),
  ]);
  const findings: HealthFinding[] = isolation
    ? [
        {
          checkId: STALE_RUNTIME_BUILD_CHECK_ID,
          severity: "warning",
          message: `This immutable release was built by the operator${isolation.account ? ` ${isolation.account} (uid ${isolation.uid}, gid ${isolation.gid})` : ""} without an isolated build account.`,
          path: root,
          details: isolation,
          fixHint:
            "See https://docs.openclaw.ai/cli/update for build-account provisioning. The sealed release remains usable.",
        },
      ]
    : [];
  if (!builtCommit) {
    return findings;
  }
  const { GIT_COMMIT: _gitCommit, GIT_SHA: _gitSha, ...checkoutEnv } = env;
  const checkoutCommit = resolveCommitHash({ cwd: root, env: checkoutEnv });
  if (!checkoutCommit || gitCommitPrefixesMatch(builtCommit, checkoutCommit)) {
    return findings;
  }
  return [
    ...findings,
    {
      checkId: STALE_RUNTIME_BUILD_CHECK_ID,
      severity: "warning",
      category: "fix-now",
      docsUrl: "https://docs.openclaw.ai/install/updating",
      message: `Running build came from commit ${builtCommit.slice(0, 7)}, but the checkout is at ${checkoutCommit.slice(0, 7)}; the loaded runtime is older than its source.`,
      path: root,
      fixHint:
        "Run `openclaw update` to rebuild and restart through the update lifecycle. For a manual build, stop the Gateway before running `pnpm build`, then start it again.",
    },
  ];
}
