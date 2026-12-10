import {
  runOutsidePluginLifecycleLease,
  withPluginLifecycleLeaseAsync,
} from "../plugins/plugin-lifecycle-lease.js";
import type { GatewayHotReloadApplication } from "./config-reload-status.types.js";
import type { GatewayConfigReloadTransactionOwnership } from "./config-reload.types.js";
import { GatewayConfigReloadSupersededError } from "./server-reload-contracts.js";

export function assertReloadApplicationSettled(application: GatewayHotReloadApplication | void) {
  if (
    application === "superseded" ||
    (typeof application === "object" && application.status === "superseded")
  ) {
    throw new GatewayConfigReloadSupersededError();
  }
}

export function createReloadRestartPreparation(signal: AbortSignal) {
  return <T>(
    ownership: GatewayConfigReloadTransactionOwnership,
    checkpointOwned: (assertOwned: () => void) => Promise<void>,
    run: (ownership: GatewayConfigReloadTransactionOwnership) => Promise<T>,
  ): Promise<T> =>
    runOutsidePluginLifecycleLease(() =>
      withPluginLifecycleLeaseAsync({ signal, processBound: true }, async (lease) => {
        const current = {
          ...ownership,
          assertInvokerOwned: () => lease.assertCurrent(),
          checkpoint: async () => {
            await lease.assertOwned();
            await checkpointOwned(() => lease.assertCurrent());
          },
        };
        await current.checkpoint();
        const result = await run(current);
        await current.checkpoint();
        return result;
      }),
    );
}

export type ReloadTransactionSupersession = {
  signal: AbortSignal;
  arm(superseded: () => boolean): void;
};

export function createReloadSupersessionTracker() {
  let current: (() => void) | undefined;
  return {
    observe: () => current?.(),
    async run<T>(
      lifecycle: AbortSignal,
      transaction: (supersession: ReloadTransactionSupersession) => Promise<T>,
    ): Promise<T> {
      const controller = new AbortController();
      let superseded: (() => boolean) | undefined;
      const observe = () => {
        if (!controller.signal.aborted && superseded?.()) {
          controller.abort(new GatewayConfigReloadSupersededError());
        }
      };
      current = observe;
      try {
        return await transaction({
          signal: AbortSignal.any([controller.signal, lifecycle]),
          arm: (check) => {
            superseded = check;
          },
        });
      } finally {
        if (current === observe) {
          current = undefined;
        }
      }
    },
  };
}
