import { listen } from "../reactive/listener.ts";

// Remote sign-out talks to the OpenClaw ID loader service worker, not the
// Gateway, so availability follows the page's controlling loader (the same
// identification signed-membership.ts uses) rather than Gateway status.
export function openClawIdLoaderController(): ServiceWorker | null {
  const controller = globalThis.navigator?.serviceWorker?.controller;
  if (!controller) {
    return null;
  }
  try {
    return new URL(controller.scriptURL).pathname === "/_loader/sw.js" ? controller : null;
  } catch {
    return null;
  }
}

export async function signOutOfRemoteOpenClawId(): Promise<void> {
  const controller = openClawIdLoaderController();
  if (!controller) {
    throw new Error("The remote session is unavailable. Reload this page and try again.");
  }
  const logoutUrl = await new Promise<string>((resolve, reject) => {
    const channel = new MessageChannel();
    const finish = (error?: Error, url?: string) => {
      window.clearTimeout(timeout);
      stop();
      channel.port1.close();
      channel.port2.close();
      if (error) {
        reject(error);
      } else {
        resolve(url!);
      }
    };
    const timeout = window.setTimeout(
      () => finish(undefined, "/_loader/?stay=1&end_issuer=1"),
      10_000,
    );
    const stop = listen(
      channel.port1,
      "message",
      (event) => {
        const url = event.data?.value?.logoutUrl;
        if (typeof url !== "string") {
          finish(new Error("The loader could not finish sign-out. Reload and try again."));
          return;
        }
        let target: URL;
        try {
          target = new URL(url);
        } catch {
          finish(new Error("The loader returned an invalid sign-out address."));
          return;
        }
        if (
          target.protocol !== "https:" ||
          target.pathname !== "/logout" ||
          target.username ||
          target.password
        ) {
          finish(new Error("The loader returned an invalid sign-out address."));
          return;
        }
        finish(undefined, target.href);
      },
      { once: true },
    );
    channel.port1.start();
    try {
      controller.postMessage({ type: "ocl-signout", endIssuer: true }, [channel.port2]);
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
  window.location.assign(logoutUrl);
}
