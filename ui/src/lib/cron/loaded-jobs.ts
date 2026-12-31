import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayEventFrame, GatewayHelloOk } from "../../api/gateway.ts";
import type { CronCompactJob } from "../../api/types.ts";
import { browserSignIn } from "../../app/browser-http.ts";
import { isSameOriginGateway } from "../../app/gateway-control-ui-reload.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { canCallGatewayMethod } from "../gateway-methods.ts";
import { listen } from "../reactive/listener.ts";
import { isCronInventoryInvalidation } from "./inventory-connection.ts";

type LoadedJobs = {
  hello: GatewayHelloOk | null;
  jobs: Map<string, CronCompactJob[]>;
};

const loaded = new WeakMap<ApplicationGateway, LoadedJobs>();

export function subscribeSignInRefused(listener: () => void): () => void {
  return listen(window, "openclaw:sign-in-refused", listener);
}

export function forgetLoadedCronJobs(gateway: ApplicationGateway): void {
  const { phase, hello } = gateway.snapshot;
  const accepted = phase === "connected" ? hello : (loaded.get(gateway)?.hello ?? null);
  loaded.set(gateway, { hello: accepted, jobs: new Map() });
}

function synchronize(gateway: ApplicationGateway): void {
  const { snapshot } = gateway;
  const outdated =
    snapshot.phase === "connected"
      ? snapshot.hello !== loaded.get(gateway)?.hello ||
        !canCallGatewayMethod(snapshot, "cron.list", "operator.read")
      : snapshot.accessLost ||
        snapshot.phase === "stopped" ||
        (browserSignIn.refused && isSameOriginGateway(gateway.connection.gatewayUrl));
  if (outdated) {
    forgetLoadedCronJobs(gateway);
  }
}

function mayChangeVisibleJobs(event: GatewayEventFrame): boolean {
  if (event.event !== "config.changed") {
    return isCronInventoryInvalidation(event);
  }
  const paths = asOptionalRecord(event.payload)?.changedPaths;
  return (
    !Array.isArray(paths) ||
    paths.some((path) => /^(session|agents|bindings)(\.|$)/u.test(String(path)))
  );
}

export function loadedCronJobs(gateway: ApplicationGateway): LoadedJobs["jobs"] {
  if (!loaded.has(gateway)) {
    forgetLoadedCronJobs(gateway);
    gateway.subscribe(() => synchronize(gateway));
    subscribeSignInRefused(() => synchronize(gateway));
    gateway.subscribeEvents((event) => {
      if (mayChangeVisibleJobs(event)) {
        forgetLoadedCronJobs(gateway);
      }
    });
  }
  synchronize(gateway);
  return loaded.get(gateway)!.jobs;
}
