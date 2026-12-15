import { statSync } from "node:fs";
import { resolveGlobalMap } from "../../shared/global-singleton.js";
import { resolveNativeCliLoginFile } from "../cli-credentials.js";
import { resolveCliExecutableIdentity } from "../cli-executable-identity.js";
import { CLI_USAGE_LIMIT_HELD_ERROR_CODE } from "../failover/error.js";
import { createCliFailoverError } from "./exit-error.js";
import { resolvePreparedChildEnv } from "./history-boundary.js";
import type { PreparedCliRunContext } from "./types.js";

const usageLimits = resolveGlobalMap<string, { signIn: string; resetAtMs: number }>(
  Symbol.for("openclaw.cliUsageLimits"),
  "close-and-restart",
);

const MAX_RESET_HORIZON_MS = 7 * 24 * 60 * 60_000 + 60 * 60_000;

export type NativeCliLogin = {
  file: string;
  signIn: string;
  /** Whether the command is the backend's own verified runtime, checked once and only on demand. */
  verifyRuntime: () => Promise<boolean>;
  /** Set when the turn ran on a warm process, which keeps the sign-in it started with. */
  processReused?: boolean;
};

/**
 * The native sign-in a prepared run will start its CLI with, from its actual environment and
 * arguments, or undefined when OpenClaw cannot tell without reading a credential or the probe
 * fails. Only an identified sign-in on a verified runtime may hold or obey a usage limit.
 */
export function resolveNativeCliLogin(
  context: PreparedCliRunContext,
  resolveArgs: () => readonly string[],
): NativeCliLogin | undefined {
  const { params, preparedBackend } = context;
  const backendId = context.backendResolved.id;
  const runtimeArtifact = context.backendResolved.runtimeArtifact;
  if (
    context.executionTarget.kind === "node" ||
    context.effectiveAuthProfileId ||
    preparedBackend.secretInput ||
    !runtimeArtifact
  ) {
    return undefined;
  }
  try {
    const env = resolvePreparedChildEnv(params, preparedBackend);
    const file = resolveNativeCliLoginFile(backendId, env, resolveArgs);
    const stat = file ? statSync(file, { throwIfNoEntry: false }) : undefined;
    if (!file || !stat) {
      return undefined;
    }
    let verified: Promise<boolean> | undefined;
    // A wrapper can choose another login, so only the backend's own runtime counts. Hashing it is
    // costly, so this runs only when a limit would be read, recorded or cleared. The trust is the
    // runtime-artifact policy OpenClaw already uses for auth binding: the package tree, or a
    // native executable with the runtime's name.
    const verifyRuntime = () =>
      (verified ??= resolveCliExecutableIdentity({
        command: preparedBackend.backend.command,
        cwd: context.cwd ?? context.workspaceDir,
        env,
        runtimeArtifact,
      }).then(
        (identity) => identity !== undefined,
        () => false,
      ));
    return {
      file,
      signIn: [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":"),
      verifyRuntime,
    };
  } catch {
    return undefined;
  }
}

function readCliUsageLimit(login: NativeCliLogin): number | undefined {
  const limit = usageLimits.get(login.file);
  return limit?.signIn === login.signIn && limit.resetAtMs > Date.now()
    ? limit.resetAtMs
    : undefined;
}

export async function recordCliUsageLimit(login: NativeCliLogin, resetAtMs: number) {
  const remainingMs = resetAtMs - Date.now();
  if (
    !login.processReused &&
    remainingMs > 0 &&
    remainingMs <= MAX_RESET_HORIZON_MS &&
    (await login.verifyRuntime())
  ) {
    usageLimits.set(login.file, { signIn: login.signIn, resetAtMs });
  }
}

export async function clearCliUsageLimit(login: NativeCliLogin) {
  const limit = usageLimits.get(login.file);
  if (!login.processReused && limit?.signIn === login.signIn && (await login.verifyRuntime())) {
    // Another run may have recorded a newer limit while the runtime was checked.
    if (usageLimits.get(login.file) === limit) {
      usageLimits.delete(login.file);
    }
  }
}

/**
 * Holds a new process back while this sign-in is limited and another fallback candidate remains.
 * Callers use it only where a new process is certain and nothing has been launched yet.
 */
export async function assertCliUsageAvailable(
  context: PreparedCliRunContext,
  login: NativeCliLogin | undefined,
) {
  const { params, modelId } = context;
  const resetAtMs =
    login && params.isFinalFallbackAttempt === false ? readCliUsageLimit(login) : undefined;
  if (resetAtMs !== undefined && (await login?.verifyRuntime())) {
    throw createCliFailoverError(
      `${context.backendResolved.id} was not started: its sign-in reported a usage limit until ${new Date(resetAtMs).toISOString()}`,
      "rate_limit",
      {
        provider: params.provider,
        model: modelId,
        sessionId: params.sessionId,
        lane: params.lane,
      },
      { code: CLI_USAGE_LIMIT_HELD_ERROR_CODE },
    );
  }
}
