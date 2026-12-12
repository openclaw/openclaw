import path from "node:path";
import { resolveDefaultAgentId } from "../agents/agent-scope.js";
import { commandError, runGit } from "../agents/worktrees/git.js";
import {
  withOwnedWorktreeSource,
  WorktreeSourceCaptureRequiredError,
} from "../agents/worktrees/source-access.js";
import {
  registerAuthorizedHostWorktreeSource,
  withSessionWorktreeSource,
} from "../agents/worktrees/source-owner.js";
import { getRuntimeConfig } from "../config/config.js";
import type { OpenClawStateAsyncLeaseContext } from "../state/openclaw-state-lease.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { ProjectCheckoutError, resolveProjectCheckout } from "./project-checkout.js";
import type { ProjectRegistryRecord } from "./project-registry.types.js";

type ProjectRegistrationInput = {
  path: string;
  name?: string;
  originUrl?: string;
  source: "registered" | "cloned";
};

type PreparedProjectRegistration = Awaited<ReturnType<typeof prepareProjectRegistration>>;

export async function prepareProjectRegistration(
  input: ProjectRegistrationInput,
  options: { env?: NodeJS.ProcessEnv; assertCurrent?: () => void } = {},
) {
  const { path: requestedPath, name, originUrl, source } = input;
  const env = options.env ?? process.env;
  const assertCurrent = options.assertCurrent ?? (() => {});
  let owned;
  try {
    owned = await registerAuthorizedHostWorktreeSource({
      env,
      repoRoot: requestedPath,
      assertCurrent,
    });
  } catch (error) {
    if (!(error instanceof WorktreeSourceCaptureRequiredError)) {
      throw error;
    }
    const cfg = getRuntimeConfig();
    const agentId = resolveDefaultAgentId(cfg);
    owned = await withSessionWorktreeSource(
      {
        env,
        cfg,
        agentId,
        sessionKey: `agent:${agentId}:worktree-source`,
        repoRoot: requestedPath,
        sourceBoundary: path.parse(path.resolve(requestedPath)).root,
        assertCurrent,
      },
      async (current) => current.source,
    );
  }
  const currentOrigin = await withOwnedWorktreeSource(
    { env, source: owned, commitGuard: assertCurrent },
    async ({ source: current }) => {
      await resolveProjectCheckout(current.storagePath);
      const origin = await runGit(current.storagePath, ["config", "--get", "remote.origin.url"], {
        beforeRun: assertCurrent,
      });
      if (origin.code !== 0 && origin.code !== 1) {
        throw commandError("git config project origin", origin);
      }
      return origin.code === 0 ? origin.stdout.trim() || undefined : undefined;
    },
  );
  return {
    requestedPath,
    source: owned,
    project: {
      displayName: name?.trim() || path.basename(owned.repoRoot) || "Project",
      repoRoot: owned.repoRoot,
      originUrl: originUrl ?? currentOrigin,
      source,
    },
  };
}

export async function registerPreparedProjectRegistry(
  prepared: PreparedProjectRegistration,
  leases: readonly [OpenClawStateAsyncLeaseContext, ...OpenClawStateAsyncLeaseContext[]],
  context: OpenClawStateWorkerContext,
  onRegistered?: () => void,
  assertCurrent?: () => void,
): Promise<ProjectRegistryRecord> {
  // A deletion can win after planning; revalidate under the original checkout owner.
  const current = await withOwnedWorktreeSource(
    { env: context.environment, source: prepared.source, commitGuard: assertCurrent },
    ({ source }) => resolveProjectCheckout(source.storagePath),
  );
  if (current.repoRoot !== prepared.source.storagePath) {
    throw new ProjectCheckoutError(
      `project checkout changed while registering: ${prepared.requestedPath}`,
    );
  }
  const { runWithOpenClawStateLeasesWorker } =
    await import("../state/openclaw-state-lease-worker-operation.js");
  return await runWithOpenClawStateLeasesWorker(
    leases,
    context,
    async (scope, identities) => {
      const project = await scope.execute({
        type: "projects.insert",
        input: { project: prepared.project, leases: identities },
      });
      // Preserve acknowledgement before worker and lease finalization can fail.
      onRegistered?.();
      return project;
    },
    assertCurrent ? { assertCurrent, beforeCommit: assertCurrent } : undefined,
  );
}
