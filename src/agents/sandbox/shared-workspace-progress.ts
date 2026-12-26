import { formatErrorMessage } from "../../infra/errors.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  formatSandboxWorkspacePreparation,
  SANDBOX_WORKSPACE_PREPARATION_NOTICE,
  type SandboxWorkspacePreparation,
} from "../../shared/sandbox-workspace-preparation.js";
import { registerOpenClawStateDatabaseAsyncResource } from "../../state/openclaw-state-db-cache.js";
import { captureOpenClawStateReadWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";

export type SharedWorkspaceProgressReporter = (
  status: SandboxWorkspacePreparation,
) => Promise<void>;
type Root = { ready: boolean; active: Map<symbol, string>; warning?: string; recovery?: string };
const log = createSubsystemLogger("sandbox");

function createSharedWorkspaceProgress(publish: SharedWorkspaceProgressReporter) {
  const roots = new Map<string, Root>();
  let announced = false;
  let discovery: "pending" | "deferred" | "complete" = "pending";
  let published = "";
  let tail = Promise.resolve();
  const root = (key: string) => {
    let value = roots.get(key);
    if (!value) {
      value = { ready: false, active: new Map() };
      roots.set(key, value);
    }
    return value;
  };
  const snapshot = (): SandboxWorkspacePreparation | undefined => {
    if (!roots.size && !announced && discovery === "complete") {
      return undefined;
    }
    const entries = [...roots.values()];
    const active = entries.flatMap((entry) => [...entry.active.values()]);
    const remaining = entries.filter((entry) => !entry.ready || entry.active.size).length;
    const warnings = entries
      .flatMap((entry) =>
        [entry.warning, entry.recovery].filter((value): value is string => Boolean(value)),
      )
      .slice(0, 10);
    return {
      state: active.length
        ? "running"
        : remaining || discovery !== "complete"
          ? entries.some((entry) => !entry.ready && entry.warning)
            ? "blocked"
            : "pending"
          : "completed",
      completed: entries.length - remaining,
      remaining,
      ...(active.length ? { operation: active.at(-1) } : {}),
      warnings,
    };
  };
  const emit = async (force = false) => {
    if (discovery === "deferred" || (discovery === "pending" && !roots.size)) {
      return;
    }
    const status = snapshot() ?? {
      state: "completed" as const,
      completed: 0,
      remaining: 0,
      warnings: [],
    };
    const key = JSON.stringify(status);
    if (!announced && status.remaining) {
      announced = true;
      log.info(SANDBOX_WORKSPACE_PREPARATION_NOTICE);
    }
    tail = tail
      .then(async () => {
        if (!force && key === published) {
          return;
        }
        await publish(status);
        published = key;
      })
      .catch((error: unknown) => {
        log.warn(`Could not publish sandbox workspace preparation: ${formatErrorMessage(error)}`);
      });
    await tail;
  };
  return {
    snapshot,
    hasWork: () => announced,
    republish: () => emit(true),
    async plan(
      pending: readonly string[],
      completed: readonly string[],
      recovery: ReadonlyMap<string, string> = new Map(),
      deferred = false,
    ) {
      const planned = new Set([...pending, ...completed]);
      for (const [key, entry] of roots) {
        if (!planned.has(key) && !entry.active.size) {
          roots.delete(key);
        }
      }
      for (const key of completed) {
        const entry = root(key);
        entry.ready = true;
        entry.warning = undefined;
        entry.recovery = recovery.get(key);
      }
      for (const key of pending) {
        const entry = root(key);
        entry.ready = false;
        entry.recovery = recovery.get(key) ?? entry.recovery;
      }
      discovery = deferred ? "deferred" : "complete";
      await emit();
    },
    async begin(key: string, operation: string) {
      if (discovery === "deferred") {
        discovery = "complete";
      }
      const entry = root(key);
      const token = Symbol(operation);
      entry.active.set(token, operation);
      entry.warning = undefined;
      await emit();
      return async (result: { completed?: boolean; error?: unknown } = {}) => {
        entry.active.delete(token);
        if (result.completed) {
          entry.ready = true;
          entry.warning = undefined;
        }
        if (result.error !== undefined) {
          entry.ready = false;
          entry.warning = redactSensitiveText(`${key}: ${formatErrorMessage(result.error)}`, {
            mode: "tools",
          });
        }
        await emit();
      };
    },
    async complete(key: string, recovery?: string) {
      const entry = recovery ? root(key) : roots.get(key);
      if (entry) {
        entry.recovery = recovery ?? entry.recovery;
        entry.ready = true;
        entry.warning = undefined;
        await emit();
      }
    },
  };
}

type Progress = ReturnType<typeof createSharedWorkspaceProgress>;
const owners = new Map<
  string,
  { progress: Progress; reporter?: () => Promise<SharedWorkspaceProgressReporter | undefined> }
>();

function progressOwner(context = captureOpenClawStateReadWorkerContext()) {
  context.admission.assertCurrent();
  const key = context.admission.identity.key;
  let owner = owners.get(key);
  if (!owner) {
    const value: {
      progress: Progress;
      reporter?: () => Promise<SharedWorkspaceProgressReporter | undefined>;
    } = {
      progress: createSharedWorkspaceProgress(async (status) => {
        const report = await value.reporter?.();
        if (report) {
          await report(status);
        }
        if (status.state === "blocked") {
          log.warn(formatSandboxWorkspacePreparation(status));
        }
      }),
    };
    owners.set(key, value);
    owner = value;
  }
  return owner;
}

export function captureSharedWorkspaceProgress() {
  return progressOwner().progress;
}

export function readSharedWorkspaceProgress(): SandboxWorkspacePreparation | undefined {
  const context = captureOpenClawStateReadWorkerContext();
  context.admission.assertCurrent();
  return owners.get(context.admission.identity.key)?.progress.snapshot();
}

export function attachSharedWorkspaceProgressReporter(
  context: OpenClawStateWorkerContext,
  createReporter: (hasWork: boolean) => Promise<SharedWorkspaceProgressReporter | undefined>,
) {
  const owner = progressOwner(context);
  let pending: Promise<SharedWorkspaceProgressReporter | undefined> | undefined;
  const reporter = () =>
    (pending ??= createReporter(owner.progress.hasWork()).catch((error: unknown) => {
      pending = undefined;
      throw error;
    }));
  owner.reporter = reporter;
  void owner.progress.republish();
  return () => {
    if (owner.reporter === reporter) {
      owner.reporter = undefined;
    }
  };
}

registerOpenClawStateDatabaseAsyncResource({
  async close(identity) {
    if (identity) {
      owners.delete(identity.key);
    } else {
      owners.clear();
    }
  },
});
