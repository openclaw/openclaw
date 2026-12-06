import path from "node:path";
import { runGit } from "../agents/worktrees/git.js";
import type { OpenClawStateAsyncLeaseContext } from "../state/openclaw-state-lease.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { ProjectCheckoutError, resolveProjectCheckout } from "./project-checkout.js";
import type { ProjectRegistryRecord } from "./project-registry.types.js";

type ProjectRegistrationInput = {
  path: string;
  name?: string;
  originUrl?: string;
  source: "registered" | "cloned";
  reuseOrigin?: boolean;
};

type PreparedProjectRegistration = Awaited<ReturnType<typeof prepareProjectRegistration>>;

export async function prepareProjectRegistration(input: ProjectRegistrationInput) {
  const { path: requestedPath, name, originUrl, source, reuseOrigin } = input;
  const checkout = await resolveProjectCheckout(requestedPath);
  const origin = await runGit(checkout.repoRoot, ["config", "--get", "remote.origin.url"], {
    operation: "project.checkout",
  });
  return {
    requestedPath,
    project: {
      displayName: name?.trim() || path.basename(checkout.repoRoot) || "Project",
      repoRoot: checkout.repoRoot,
      originUrl: originUrl ?? (origin.code === 0 ? origin.stdout.trim() || undefined : undefined),
      source,
      ...(reuseOrigin === false ? { reuseOrigin } : {}),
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
  const current = await resolveProjectCheckout(prepared.project.repoRoot);
  if (current.repoRoot !== prepared.project.repoRoot) {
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
