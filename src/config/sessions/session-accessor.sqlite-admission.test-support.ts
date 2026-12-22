import { beforeEach, vi } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { revokeSqliteDatabaseAdmissionsForPath } from "../../infra/sqlite-database-admission.js";
import { invalidateOpenClawAgentDatabaseValidation } from "../../state/openclaw-agent-db-validation-cache.js";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../config.js";

export function createAdmissionWork() {
  const pending: Promise<unknown>[] = [];
  const releases: Array<() => void> = [];

  return {
    releases,
    own: <T>(promise: Promise<T>): Promise<T> => {
      pending.push(promise);
      void promise.catch(() => {});
      return promise;
    },
    releaseAndSettle: () => {
      for (const release of releases.splice(0)) {
        release();
      }
      return Promise.allSettled(pending.splice(0));
    },
  };
}

export function useAdmissionTestState() {
  const roots = createTempDirTracker();

  beforeEach(() => {
    resetConfigRuntimeState();
    const config = { session: { maintenance: { mode: "warn" as const } } };
    setRuntimeConfigSnapshot(config, config);
  });

  return {
    ...createAdmissionWork(),
    invalidateAdmission: (databasePath: string) => {
      invalidateOpenClawAgentDatabaseValidation(databasePath, "a maintenance write");
      revokeSqliteDatabaseAdmissionsForPath(databasePath);
    },
    makeRoot: (prefix: string) => {
      const root = roots.make(prefix);
      vi.stubEnv("OPENCLAW_STATE_DIR", root);
      return root;
    },
    cleanup: () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      resetConfigRuntimeState();
      roots.cleanup();
    },
  };
}
