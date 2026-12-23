import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type {
  ConfigExternalSaveStatus,
  RuntimeConfigExternalMutationOptions,
  RuntimeConfigExternalMutationResult,
} from "./config-gateway-operations.ts";
import { isCurrentConfigConnection, type RuntimeConfigState } from "./config-state-model.ts";

export function createConfigExternalSaveStatus(state: RuntimeConfigState, publish: () => void) {
  let failed: ConfigExternalSaveStatus | null = null;
  const reporting = new WeakSet<object>();
  const formIsQuiet = () =>
    state.configAutoSaveStatus === "idle" || state.configAutoSaveStatus === "saved";
  const report = <T>(
    result: RuntimeConfigExternalMutationResult<T>,
    owner: ConfigExternalSaveStatus,
  ): boolean => {
    let reported = true;
    if (result.ok) {
      state.configAutoSaveStatus = state.configFormDirty ? "idle" : "saved";
      if (!state.configFormDirty) {
        state.configSaveReceipts += 1;
      }
    } else if (result.reason === "unavailable" || result.reason === "suspended") {
      state.configAutoSaveStatus = "idle";
      reported = false;
    } else {
      state.lastError = result.error;
      state.configAutoSaveStatus = result.reason === "error" ? "error" : result.reason;
      failed = owner;
    }
    publish();
    return reported;
  };
  return {
    track<T>(
      task: (client: GatewayBrowserClient) => Promise<T>,
      options: RuntimeConfigExternalMutationOptions<T>,
    ) {
      return (client: GatewayBrowserClient) => {
        if (options.saveStatus && formIsQuiet()) {
          reporting.add(options.saveStatus);
          failed = null;
          state.lastError = null;
          state.configAutoSaveStatus = "saving";
          publish();
        }
        return task(client);
      };
    },
    settle<T>(
      result: RuntimeConfigExternalMutationResult<T>,
      options: RuntimeConfigExternalMutationOptions<T>,
      client: GatewayBrowserClient,
      connectionEpoch: number,
    ): RuntimeConfigExternalMutationResult<T> {
      if (!options.saveStatus) {
        return result;
      }
      const reported =
        (reporting.delete(options.saveStatus) &&
          isCurrentConfigConnection(state, client, connectionEpoch) &&
          (state.configAutoSaveStatus === "saving" || formIsQuiet()) &&
          report(result, options.saveStatus)) ||
        (!result.ok && result.reason === "deferred" && state.configAutoSaveStatus === "deferred");
      return result.ok ? result : { ...result, reported };
    },
    get hasRetry() {
      return failed !== null;
    },
    retry(): Promise<boolean> | null {
      if (!failed) {
        return null;
      }
      const { retry } = failed;
      failed = null;
      state.lastError = null;
      state.configAutoSaveStatus = "idle";
      publish();
      return retry().then(() => failed === null);
    },
    discard(clearPatches: () => void) {
      clearPatches();
      failed?.discard();
      failed = null;
    },
    clear() {
      failed = null;
    },
  };
}
