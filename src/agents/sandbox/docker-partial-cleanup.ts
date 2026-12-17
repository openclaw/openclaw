import { addAbortListener } from "node:events";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { execContainer, type SandboxContainerEngine } from "./container-engine.js";
import { removeRegistryEntry } from "./registry.js";

const PARTIAL_CLEANUP_WAIT_MS = 30_000;
const PARTIAL_CLEANUP_REMOVAL_TIMEOUT_MS = 300_000;

export async function throwAfterPartialSandboxCleanup(params: {
  engine: SandboxContainerEngine;
  containerName: string;
  containerId: string;
  creationError: unknown;
  reportFailure: (error: AggregateError) => void;
  onRetained: () => Promise<void>;
  onRemoved?: () => void;
}): Promise<never> {
  const wait = AbortSignal.timeout(PARTIAL_CLEANUP_WAIT_MS);
  using _ = addAbortListener(wait, () => {
    const note = new Error(
      `Cleanup of partially created sandbox ${params.containerName} is still running after ${Math.round(PARTIAL_CLEANUP_WAIT_MS / 1000)}s and will continue in the background.`,
    );
    params.reportFailure(combined([note], true));
  });
  const cleanupErrors: unknown[] = [];
  let removalConfirmed = false;
  try {
    const signal = AbortSignal.timeout(PARTIAL_CLEANUP_REMOVAL_TIMEOUT_MS);
    const removal = await racePromiseWithAbortSignal(
      execContainer(params.engine, ["rm", "-f", params.containerId], {
        allowFailure: true,
        signal,
      }),
      signal,
    );
    const detail = removal.stderr.trim() || removal.stdout.trim() || `exit ${removal.code}`;
    removalConfirmed =
      removal.code === 0 || /No such (container|object)|does not exist/iu.test(detail);
    if (!removalConfirmed) {
      cleanupErrors.push(
        new Error(`Failed to remove partially created sandbox ${params.containerName}: ${detail}`),
      );
    }
  } catch (cleanupError) {
    cleanupErrors.push(cleanupError);
  }
  try {
    if (removalConfirmed) {
      params.onRemoved?.();
      await removeRegistryEntry(params.containerName, { preserveRemovalIntent: true });
    } else {
      await params.onRetained();
    }
  } catch (cleanupError) {
    cleanupErrors.push(cleanupError);
  }
  if (cleanupErrors.length > 0) {
    const failure = combined(cleanupErrors);
    if (wait.aborted) {
      createSubsystemLogger("docker").warn(formatErrorMessage(failure));
    }
    throw failure;
  }
  throw params.creationError;

  function combined(errors: unknown[], pending = false) {
    const primary = formatErrorMessage(params.creationError);
    const suffix = pending
      ? ""
      : ` | Sandbox ${params.containerName} creation and cleanup both failed.`;
    return new AggregateError([params.creationError, ...errors], primary + suffix, {
      cause: params.creationError,
    });
  }
}
