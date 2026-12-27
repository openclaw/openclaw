import { sleepWithAbort } from "@openclaw/retry";
import { createMemo, Loading, onCleanup, Show } from "solid-js";
import { lookupClientGeolocation, type ClientGeolocation } from "../lib/geolocation-lookup.ts";
import { OperationRetryWindow } from "../lib/operation-retry-window.ts";
import { Icon } from "./solid/icon.tsx";

const RETRY_DELAYS_MS = [5_000, 15_000, 45_000];

export function IpLocation(props: { ip?: string }) {
  let host!: HTMLElement;
  const ip = createMemo(() => props.ip?.trim());
  const location = createMemo(async (): Promise<ClientGeolocation | null> => {
    const address = ip();
    if (!address) {
      return null;
    }
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    const retries = new OperationRetryWindow("ui.geolocation.retry-window");
    for (let attempt = 0; !controller.signal.aborted; attempt++) {
      const result = await lookupClientGeolocation(address);
      if (controller.signal.aborted || !host.isConnected) {
        return null;
      }
      if (result.status !== "unavailable") {
        return result.status === "located" ? result.location : null;
      }
      const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]!;
      if (!retries.admits(delay, attempt < RETRY_DELAYS_MS.length)) {
        return null;
      }
      await sleepWithAbort(delay, controller.signal).catch(() => undefined);
    }
    return null;
  });
  const label = () =>
    [location()?.city, location()?.region ?? location()?.country].filter(Boolean).join(", ");
  return (
    <openclaw-ip-location ref={(element) => (host = element)} style="display: contents">
      <Loading on={ip()} fallback={null}>
        <Show when={label()}>
          <span class="activity-feed__device-location">
            {label()}
            <Show when={location()?.attribution}>
              {(attribution) => (
                <a
                  class="activity-feed__device-attribution"
                  href={attribution().url}
                  target="_blank"
                  rel="noreferrer noopener"
                  aria-label={attribution().text}
                  title={attribution().text}
                >
                  <Icon name="info" />
                </a>
              )}
            </Show>
          </span>
        </Show>
      </Loading>
    </openclaw-ip-location>
  );
}
