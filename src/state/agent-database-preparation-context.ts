import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { AsyncContext } from "../shared/async-context.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";

export type AgentInputRecoveryAdmission = {
  sessions: ReadonlyMap<string, Promise<void>>;
  completion: Promise<void>;
  prioritize?: (sessionKey: string) => void;
  deferred?: ReadonlyMap<string, () => Promise<void>> & {
    readonly pending?: ReadonlySet<Promise<void>>;
    readonly waiting?: ReadonlyMap<string, Promise<void | { error: unknown }>>;
  };
};

export type AgentDatabasePreparation = {
  readonly hasPendingAgents: boolean;
  registerInputRecovery(agentId: string, recovery: AgentInputRecoveryAdmission): void;
  isAgentInputRecoveryPending(agentId: string): boolean;
  waitForAgentPreparation(
    this: void,
    agentId: string,
    options?: {
      env?: NodeJS.ProcessEnv;
      signal?: AbortSignal;
      forWrite?: boolean;
      forInput?: boolean;
      sessionKey?: string;
    },
  ): Promise<void> | undefined;
};

const preparation = new AsyncContext<() => AgentDatabasePreparation | undefined>(
  Symbol("agentDatabasePreparation"),
);
const inputRecovery = new AsyncContext<{
  owner: AgentDatabasePreparation;
  agentId: string;
  sessionKey?: string;
  active: boolean;
}>(Symbol("agentInputRecovery"));

const execResultHandoff = new AsyncContext<{ sessionKey: string | undefined }>(
  Symbol("execResultHandoff"),
);

// The batch timer can belong to an earlier command. Scope this marker to the current receipt.
export function withExecResultHandoff<T extends { settled: Promise<unknown> }>(
  sessionKey: string,
  dispatch: () => T,
): T {
  const scope: { sessionKey: string | undefined } = { sessionKey };
  const receipt = execResultHandoff.run(scope, dispatch);
  const clear = () => {
    scope.sessionKey = undefined;
  };
  void receipt.settled.then(clear, clear);
  return receipt;
}

export function isExecResultHandoff(sessionKey: string) {
  return execResultHandoff.getStore()?.sessionKey === sessionKey;
}

export async function withAgentInputRecovery<T>(
  owner: AgentDatabasePreparation | undefined,
  agentId: string,
  run: () => Promise<T>,
): Promise<T> {
  if (!owner) {
    return run();
  }
  const scope = { owner, agentId: normalizeAgentId(agentId), active: true };
  try {
    return await inputRecovery.run(scope, run);
  } finally {
    scope.active = false;
  }
}

export function continueAgentInputRecovery<T>(
  sessionKey: string,
  run: () => Promise<T>,
): Promise<T> {
  const current = inputRecovery.getStore();
  if (!current?.active) {
    return run();
  }
  const scope = { ...current, sessionKey };
  const completion = inputRecovery.run(scope, run);
  const release = () => {
    scope.active = false;
  };
  void completion.then(release, release);
  return completion;
}

export function withAgentDatabasePreparationContext<T>(
  resolveOwner: () => AgentDatabasePreparation | undefined,
  run: () => T,
): T {
  return preparation.getStore() === resolveOwner ? run() : preparation.run(resolveOwner, run);
}

export function waitForAgentDatabasePreparation(
  agentId: string,
  options?: { env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<void> | undefined {
  return preparation.getStore()?.()?.waitForAgentPreparation(agentId, options);
}

export function waitForAgentDatabaseWriteAdmission(
  agentId: string,
  options: {
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    owner?: AgentDatabasePreparation;
  } = {},
): Promise<void> | undefined {
  const signals = [options.signal, getAsyncWorkSignal()].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  return (options.owner ?? preparation.getStore()?.())?.waitForAgentPreparation(agentId, {
    env: options.env,
    signal: signals.length ? AbortSignal.any(signals) : undefined,
    forWrite: true,
  });
}

export function waitForAgentInputAdmission(
  agentId: string,
  options: (
    | { cfg: OpenClawConfig; storePath?: string }
    | { cfg?: undefined; storePath: string }
  ) & {
    sessionKey?: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    owner?: AgentDatabasePreparation;
  },
): Promise<void> | undefined {
  const owner = options.owner ?? preparation.getStore()?.();
  if (!owner?.hasPendingAgents) {
    return undefined;
  }
  const signals = [options.signal, getAsyncWorkSignal()].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const signal = signals.length ? AbortSignal.any(signals) : undefined;
  const recovering = (selected: string) => {
    const recovery = inputRecovery.getStore();
    return (
      recovery?.active &&
      recovery.owner === owner &&
      (recovery.sessionKey === undefined || recovery.sessionKey === options.sessionKey) &&
      recovery.agentId === normalizeAgentId(selected)
    );
  };
  const wait = (selected: string, sessionKey: string | undefined) =>
    owner.waitForAgentPreparation(selected, {
      env: options.env,
      signal,
      forWrite: recovering(selected) ? undefined : true,
      sessionKey,
      forInput: !recovering(selected),
    });
  return (async () => {
    let sessionKey = options.sessionKey;
    if (sessionKey) {
      const { resolveSessionStoreKey, canonicalizeSessionKeyForAgent } =
        await import("../gateway/session-store-key.js");
      sessionKey = options.cfg
        ? resolveSessionStoreKey({ cfg: options.cfg, storeAgentId: agentId, sessionKey })
        : canonicalizeSessionKeyForAgent(agentId, sessionKey);
    }
    await owner.waitForAgentPreparation(agentId, {
      env: options.env,
      signal,
      forWrite: recovering(agentId) ? undefined : true,
    });
    if (!owner.hasPendingAgents || (!options.storePath && !options.cfg?.session?.store)) {
      await wait(agentId, sessionKey);
      return;
    }
    const { isPerAgentSessionStoreConfig } =
      await import("../config/sessions/session-store-config.js");
    const [
      { prepareSqliteTargetFromSessionStorePath },
      { resolveSessionStorePathCore },
      { resolveSessionStoreCompatibilityAgentId },
    ] = await Promise.all([
      import("../config/sessions/session-sqlite-target.js"),
      import("../config/sessions/paths.js"),
      import("../config/legacy.default-agent-owner.js"),
    ]);
    const target = await prepareSqliteTargetFromSessionStorePath(
      options.storePath ??
        resolveSessionStorePathCore(options.cfg?.session?.store, { agentId, env: options.env }),
      {
        agentId,
        env: options.env,
        defaultAgentId:
          !options.cfg || isPerAgentSessionStoreConfig(options.cfg.session?.store)
            ? agentId
            : resolveSessionStoreCompatibilityAgentId(options.cfg),
      },
      signal,
    );
    await wait(target.agentId ?? agentId, sessionKey);
  })();
}
