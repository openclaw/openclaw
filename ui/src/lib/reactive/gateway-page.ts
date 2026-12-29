import { createEffect, createSignal, onCleanup, onSettled } from "solid-js";
import { GatewayPageBinding, type GatewayPageBindingOptions } from "../gateway-page-binding.ts";

export type { GatewayPageChange } from "../gateway-page-binding.ts";

export function useGatewayPage(options: GatewayPageBindingOptions) {
  const [revision, setRevision] = createSignal(0, { ownedWrite: true });
  const binding = new GatewayPageBinding(() => setRevision((value) => value + 1), options);
  let connected = false;
  createEffect(options.getGateway, (gateway) => {
    if (connected) {
      binding.refresh(gateway ?? null);
    } else {
      connected = true;
      binding.connect(gateway ?? null);
    }
  });
  onSettled(() => () => binding.dispose());
  onCleanup(() => binding.dispose());
  return {
    get gateway() {
      revision();
      return binding.gateway;
    },
    get snapshot() {
      revision();
      return binding.snapshot;
    },
    get client() {
      revision();
      return binding.client;
    },
    get connected() {
      revision();
      return binding.connected;
    },
    get epoch() {
      revision();
      return binding.epoch;
    },
    readGateway: () => binding.gateway,
    readEpoch: () => binding.epoch,
    capture: () => binding.capture(),
    isCurrent: (scope: Parameters<GatewayPageBinding["isCurrent"]>[0]) => binding.isCurrent(scope),
    invalidate: () => binding.invalidate(),
    isRouteDataCurrent: (data: Parameters<GatewayPageBinding["isRouteDataCurrent"]>[0]) =>
      binding.isRouteDataCurrent(data),
  };
}
