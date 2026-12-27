import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { CreateSessionMcpRuntime } from "./agent-bundle-mcp-runtime-shared.js";
import type { SessionMcpConfigReload, SessionMcpRuntime } from "./agent-bundle-mcp-types.js";

export function createMcpLeaseCounter(children: Iterable<SessionMcpRuntime>) {
  let count = 0;
  let drained: PromiseWithResolvers<void> | undefined;
  return {
    get count() {
      return count;
    },
    acquire(releases?: Array<(() => void) | undefined>) {
      count++;
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        count--;
        releases?.forEach((release) => release?.());
        if (!count && drained) {
          drained.resolve();
          drained = undefined;
        }
      };
    },
    async waitForLeases() {
      if (count) {
        await (drained ??= Promise.withResolvers<void>()).promise;
      }
      await Promise.all(Array.from(children, (child) => child.waitForLeases?.()));
    },
  };
}

type SessionMcpRuntimeOwner = {
  agentId?: string;
  hasServers: () => boolean;
  isCurrent: () => boolean;
  replace: (params: Parameters<CreateSessionMcpRuntime>[0]) => SessionMcpRuntime;
  reload: (params: SessionMcpConfigReload) => Promise<void>;
  retireUnusedServers: (retainedServerNames: ReadonlySet<string>) => Promise<void>;
};

export const sessionMcpRuntimeOwners = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionMcpRuntimeOwners"),
  () => new WeakMap<SessionMcpRuntime, SessionMcpRuntimeOwner>(),
);
