import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { removeSandboxBrowserContainer, removeSandboxContainer } from "./manage.js";
import { readBrowserRegistry, readRegistry, type SandboxRegistryEntry } from "./registry.js";

export type SandboxRecreateScope =
  | { all: true; sessionKey?: never; agent?: never }
  | { all?: false; sessionKey: string; agent?: never }
  | { all?: false; sessionKey?: never; agent: string };

export type SandboxRecreateError = {
  containerName: string;
  message: string;
};

export type SandboxRecreateResult = {
  ok: boolean;
  matched: number;
  removed: string[];
  errors: SandboxRecreateError[];
};

export function createSandboxRecreateMatcher(
  scope: SandboxRecreateScope,
): ((entry: Pick<SandboxRegistryEntry, "sessionKey">) => boolean) | undefined {
  if (scope.all) {
    return undefined;
  }
  if (scope.sessionKey) {
    return (entry) => entry.sessionKey === scope.sessionKey;
  }
  const agentPrefix = `agent:${scope.agent}`;
  return (entry) =>
    entry.sessionKey === agentPrefix || entry.sessionKey.startsWith(`${agentPrefix}:`);
}

export async function removeSandboxRuntimes(params: {
  containerNames: readonly string[];
  browser?: boolean;
  config?: OpenClawConfig;
  assertCurrent?: () => void;
  beforeEach?: () => void;
  onRemoved?: (containerName: string) => void;
  onError?: (containerName: string, message: string) => void;
}): Promise<SandboxRecreateResult> {
  const removed: string[] = [];
  const errors: SandboxRecreateError[] = [];
  let authorityError: unknown;
  let hasAuthorityError: boolean;
  const assertCurrent = params.assertCurrent
    ? () => {
        try {
          params.assertCurrent!();
        } catch (error) {
          authorityError = error;
          hasAuthorityError = true;
          throw error;
        }
      }
    : undefined;
  const removeOne = (containerName: string) => {
    if (params.browser) {
      return assertCurrent
        ? removeSandboxBrowserContainer(containerName, { assertCurrent })
        : removeSandboxBrowserContainer(containerName);
    }
    const options =
      params.config !== undefined || assertCurrent !== undefined
        ? {
            ...(params.config !== undefined ? { config: params.config } : {}),
            ...(assertCurrent !== undefined ? { assertCurrent } : {}),
          }
        : undefined;
    return options
      ? removeSandboxContainer(containerName, options)
      : removeSandboxContainer(containerName);
  };

  for (const containerName of params.containerNames) {
    hasAuthorityError = false;
    authorityError = undefined;
    params.beforeEach?.();
    assertCurrent?.();
    try {
      await removeOne(containerName);
      removed.push(containerName);
      params.onRemoved?.(containerName);
    } catch (error) {
      if (hasAuthorityError) {
        throw authorityError;
      }
      const message = formatErrorMessage(error);
      errors.push({ containerName, message });
      params.onError?.(containerName, message);
    }
  }

  return {
    ok: errors.length === 0,
    matched: params.containerNames.length,
    removed,
    errors,
  };
}

export async function recreateSandboxRuntimes(params: {
  scope: SandboxRecreateScope;
  browser?: boolean;
  config?: OpenClawConfig;
  assertCurrent?: () => void;
}): Promise<SandboxRecreateResult> {
  params.assertCurrent?.();
  const matches = createSandboxRecreateMatcher(params.scope);
  const registry = params.browser ? await readBrowserRegistry() : await readRegistry();
  params.assertCurrent?.();
  const containerNames = (matches ? registry.entries.filter(matches) : registry.entries).map(
    (entry) => entry.containerName,
  );
  return await removeSandboxRuntimes({
    containerNames,
    browser: params.browser,
    config: params.config,
    assertCurrent: params.assertCurrent,
  });
}
