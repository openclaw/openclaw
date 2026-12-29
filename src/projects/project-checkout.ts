import fs from "node:fs/promises";
import { insideGitCheckout, runGit } from "../agents/worktrees/git.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import {
  OpenClawStateLeaseError,
  type OpenClawStateAsyncLeaseContext,
  withOpenClawStateLeaseAsync,
} from "../state/openclaw-state-lease.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";

const PROJECT_CHECKOUT_LEASE_MS = 30_000;
const PROJECT_CHECKOUT_WAIT_MS = 30_000;

export class ProjectCheckoutError extends Error {
  override name = "ProjectCheckoutError";
}

export class ProjectCheckoutBusyError extends OpenClawStateLeaseError {
  constructor(cause: OpenClawStateLeaseError) {
    super(cause.message, { code: cause.code, cause });
  }
}

export type ProjectCheckoutAcquisition = { waitMs?: number; maxWaitMs?: number };

export async function withProjectCheckoutLifecycle<T>(
  repoRoot: string,
  options: ProjectCheckoutAcquisition & {
    context: OpenClawStateWorkerContext;
    signal?: AbortSignal;
    operation?: string;
  },
  run: (lease: OpenClawStateAsyncLeaseContext) => Promise<T>,
): Promise<T> {
  const requestedWaitMs =
    options.waitMs ?? resolveTimeoutMs("projects.project-checkout-wait", PROJECT_CHECKOUT_WAIT_MS);
  const waitMs = Math.min(requestedWaitMs, options.maxWaitMs ?? requestedWaitMs);
  let entered = false;
  try {
    return await withOpenClawStateLeaseAsync(
      {
        scope: "projects.checkout",
        key: repoRoot,
        signal: options.signal,
        leaseMs: PROJECT_CHECKOUT_LEASE_MS,
        waitMs,
        leaseLabel: "project checkout lease",
        operationLabel: options.operation ?? "projects.checkout.lifecycle",
      },
      options.context,
      (lease) => {
        entered = true;
        return run(lease);
      },
    );
  } catch (error) {
    if (
      !entered &&
      waitMs === 0 &&
      error instanceof OpenClawStateLeaseError &&
      error.code === "OPENCLAW_STATE_LEASE_HELD"
    ) {
      throw new ProjectCheckoutBusyError(error);
    }
    throw error;
  }
}

export async function resolveProjectDirectory(projectPath: string): Promise<string> {
  const requested = await fs.realpath(projectPath).catch(() => {
    throw new ProjectCheckoutError(`project path does not exist: ${projectPath}`);
  });
  const stat = await fs.stat(requested).catch(() => null);
  if (!stat?.isDirectory()) {
    throw new ProjectCheckoutError(`project path is not a directory: ${projectPath}`);
  }
  return requested;
}

export async function resolveProjectCheckout(projectPath: string) {
  const requested = await resolveProjectDirectory(projectPath);
  if (!(await insideGitCheckout(requested))) {
    throw new ProjectCheckoutError(`project path is not a git checkout: ${projectPath}`);
  }
  const rootResult = await runGit(requested, ["rev-parse", "--show-toplevel"], {
    operation: "project.checkout",
  });
  if (rootResult.code !== 0) {
    throw new ProjectCheckoutError(`project path is not a git checkout: ${projectPath}`);
  }
  const repoRoot = await fs.realpath(rootResult.stdout.replace(/\n$/, "")).catch(() => {
    throw new ProjectCheckoutError(`project checkout root is unavailable: ${projectPath}`);
  });
  const headResult = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"], {
    operation: "project.checkout",
  });
  if (headResult.code !== 0) {
    throw new ProjectCheckoutError(`project checkout has no commits: ${projectPath}`);
  }
  return { path: requested, repoRoot };
}
