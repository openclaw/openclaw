import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type {
  AcceptedCallPlacement,
  PluginServiceAcceptedCallWork,
} from "./service-session-work.accepted-call.types.js";
import type { PluginServiceAcceptedCallOwner } from "./service-session-work.accepted-calls.js";
import type { PluginServiceSessionWorkV1 } from "./service-session-work.types.js";

const state = resolveGlobalSingleton(Symbol.for("openclaw.privateAcceptedCallWork"), () => ({
  owners: new WeakMap<
    PluginServiceSessionWorkV1,
    { serviceId: string; resolve: () => Promise<PluginServiceAcceptedCallWork> }
  >(),
  cli: new AsyncLocalStorage<
    ((serviceId: string) => Promise<PluginServiceAcceptedCallWork>) | undefined
  >(),
  placements: new WeakSet<object>(),
}));

export function issueAcceptedCallPlacement(
  placement: AcceptedCallPlacement,
): AcceptedCallPlacement {
  state.placements.add(placement);
  return placement;
}

export function acceptPluginServiceCallPlacement(
  placement: AcceptedCallPlacement,
  input: Parameters<AcceptedCallPlacement["accept"]>[0],
) {
  if (!state.placements.has(placement)) {
    throw new Error("Call placement is not host-admitted");
  }
  return placement.accept(input);
}

export function bindPluginServiceAcceptedCallOwner(
  service: PluginServiceSessionWorkV1,
  owner: PluginServiceAcceptedCallOwner,
): void {
  let accepted: Promise<PluginServiceAcceptedCallWork> | undefined;
  state.owners.set(service, {
    serviceId: owner.serviceId,
    resolve: () =>
      (accepted ??= import("./service-session-work.accepted-calls.js").then((module) =>
        module.createPluginServiceAcceptedCallWork(owner),
      )),
  });
}

export function withPluginCliAcceptedCallOwner<T>(
  owner: ((serviceId: string) => Promise<PluginServiceAcceptedCallWork>) | undefined,
  run: () => T,
): T {
  return state.cli.run(owner, run);
}

/** Capture the registered CLI issuer, never an admitted call or requester grant. */
export function getPluginCliAcceptedCallOwner() {
  return state.cli.getStore();
}

/** Production-private official-plugin adapter; only an existing host service/CLI lease issues it. */
export async function resolvePluginServiceAcceptedCallWork(
  serviceId: string,
  service?: PluginServiceSessionWorkV1,
) {
  const bound = service ? state.owners.get(service) : undefined;
  if (bound?.serviceId === serviceId) {
    return bound.resolve();
  }
  if (!service) {
    const cli = state.cli.getStore();
    if (cli) {
      return cli(serviceId);
    }
  }
  throw new Error("Accepted call work requires its original registered service owner");
}
