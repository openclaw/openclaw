import { isAbortError } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { removeSandboxContainer } from "./manage.js";
import { withSandboxRuntimePrune } from "./registry-lifecycle.js";
import { readRegistry } from "./registry.js";
import type { SandboxRegistryEntry } from "./registry.types.js";
import { isSandboxScopeOfSession } from "./shared.js";

type SandboxRecreateScope = { sessionKey?: string; agent?: string; all?: boolean };
type SandboxRecreateResult = {
  containerName: string;
  sessionKey: string;
  status: "removed" | "in-use" | "failed";
  error?: string;
};

class SandboxInUseError extends Error {}

export function createSandboxScopeMatcher({ sessionKey, agent }: SandboxRecreateScope) {
  const agentPrefix = `agent:${agent}`;
  return (item: Pick<SandboxRegistryEntry, "sessionKey">) =>
    sessionKey
      ? item.sessionKey === sessionKey
      : !agent || item.sessionKey === agentPrefix || item.sessionKey.startsWith(`${agentPrefix}:`);
}

export async function removeSandboxRuntimes<T>(
  items: readonly T[],
  remove: (item: T) => Promise<void>,
  onSettled: (item: T, failure?: { error: unknown }) => void,
): Promise<void> {
  for (const item of items) {
    let failure: { error: unknown } | undefined;
    try {
      await remove(item);
    } catch (error) {
      failure = { error };
    }
    onSettled(item, failure);
  }
}

const isDocker = (entry: SandboxRegistryEntry) => (entry.backendId ?? "docker") === "docker";

async function removeIdleDockerSandbox(
  entry: SandboxRegistryEntry,
  assertCurrent: () => void,
): Promise<void> {
  if (!isDocker(entry)) {
    throw new Error(
      `Sandbox backend "${entry.backendId}" is not supported here. Stop the Gateway and run openclaw sandbox recreate.`,
    );
  }
  let idle = false;
  await withSandboxRuntimePrune(entry, async () => {
    idle = true;
    try {
      await removeSandboxContainer(entry.containerName, assertCurrent);
    } catch (error) {
      const detail = isAbortError(error)
        ? "Docker did not answer in time."
        : formatErrorMessage(error);
      throw new Error(
        `Removal not confirmed: ${detail} Fix the cause, then run this again with this sandbox's full key.`,
        {
          cause: error,
        },
      );
    }
  });
  if (!idle) {
    throw new SandboxInUseError(
      "Sandbox is in use. Wait for the running turn to finish, or disable the stream automation that uses it, then run this again. A chat can't recreate its own sandbox.",
    );
  }
}

export async function recreateDockerSandboxes(
  scope: SandboxRecreateScope,
  assertCurrent: () => void,
): Promise<SandboxRecreateResult[] | "unsupported"> {
  const matches = createSandboxScopeMatcher(scope);
  const entries = (await readRegistry()).entries.filter(
    (entry) =>
      matches(entry) ||
      (scope.sessionKey && isSandboxScopeOfSession(entry.sessionKey, scope.sessionKey)),
  );
  if (entries.length > 0 && !entries.some(isDocker)) {
    return "unsupported";
  }
  const results: SandboxRecreateResult[] = [];
  const remove = (entry: SandboxRegistryEntry) => removeIdleDockerSandbox(entry, assertCurrent);
  await removeSandboxRuntimes(entries, remove, (entry, failure) => {
    const { containerName, sessionKey } = entry;
    results.push({
      containerName,
      sessionKey,
      status: !failure
        ? "removed"
        : failure.error instanceof SandboxInUseError
          ? "in-use"
          : "failed",
      ...(failure?.error instanceof Error ? { error: failure.error.message } : {}),
    });
  });
  return results;
}
