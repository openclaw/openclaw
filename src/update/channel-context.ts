import {
  requireGitUpdateIdentity,
  resolveUpdateInstallKind,
  type UpdateInstallIdentity,
} from "../infra/update-check.js";
import type { UpdateInstallKind } from "../infra/update-install-kind.js";
import { UpdatePreMutationError } from "../infra/update-pre-mutation-error.js";
import { scheduleAbsoluteDeadline } from "../utils/absolute-deadline.js";
import { VERSION } from "../version.js";
import { readGitUpdateInstallation } from "./installation-identity.js";

/** Read serving facts without replacing the invoking installation's admission identity. */
export async function readUpdateChannelContext(params: {
  root: string;
  admittedInstallKind?: UpdateInstallKind;
  fallback?: { root: string; version: string | null };
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}) {
  const deadline =
    params.timeoutMs === undefined ? undefined : performance.now() + params.timeoutMs;
  const controller = deadline === undefined ? undefined : new AbortController();
  const timeoutError = new Error("Update installation inspection timed out.");
  const remainingMs =
    deadline === undefined
      ? undefined
      : () => {
          controller?.signal.throwIfAborted();
          const remaining = Math.ceil(deadline - performance.now());
          if (remaining <= 0) {
            controller?.abort(timeoutError);
            throw timeoutError;
          }
          return remaining;
        };
  const cancelDeadline =
    deadline === undefined
      ? undefined
      : scheduleAbsoluteDeadline(
          deadline,
          () => controller?.abort(timeoutError),
          () => performance.now(),
        );
  try {
    const installKind = await resolveUpdateInstallKind(params.root, {
      timeoutMs: remainingMs?.(),
      ...(controller ? { signal: controller.signal } : {}),
    });
    remainingMs?.();
    if (params.admittedInstallKind === "git") {
      requireGitUpdateIdentity({ installKind });
    }
    const installation =
      installKind === "git"
        ? remainingMs
          ? await readGitUpdateInstallation(
              params.root,
              params.env,
              remainingMs,
              controller?.signal,
            )
          : await readGitUpdateInstallation(params.root, params.env)
        : undefined;
    remainingMs?.();
    return {
      installKind,
      installation,
      root: installation?.root ?? params.fallback?.root ?? params.root,
      currentVersion: installation
        ? installation.version
        : params.fallback
          ? params.fallback.version
          : VERSION,
    };
  } finally {
    cancelDeadline?.();
  }
}

/** Keep an observed Git source unknown if a later read loses that installation's identity. */
export function reconcileUpdateChannelIdentity(
  context: { installKind: UpdateInstallKind },
  identity: UpdateInstallIdentity,
): { identity: UpdateInstallIdentity; error?: string } {
  if (context.installKind !== "git" || (identity.installKind === "git" && identity.git)) {
    return { identity };
  }
  let git: NonNullable<UpdateInstallIdentity["git"]>;
  try {
    git = requireGitUpdateIdentity(identity);
  } catch (error) {
    if (!(error instanceof UpdatePreMutationError)) {
      throw error;
    }
    git = { branch: null, tag: null, error: error.message };
  }
  return { identity: { installKind: "git", git }, error: git.error };
}
