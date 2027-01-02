import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export const SecretsRuntimeRefreshConflictError = resolveGlobalSingleton(
  Symbol.for("openclaw.secretsRuntimeRefreshConflictError"),
  () =>
    class RefreshConflictError extends Error {
      constructor() {
        super(
          "Secrets runtime refresh could not settle after concurrent changes. Retry the operation.",
        );
        this.name = "SecretsRuntimeRefreshConflictError";
      }
    },
);
