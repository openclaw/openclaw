import { createStore } from "solid-js";
import { GATEWAY_HTTP_AUTHORIZATION } from "../../../packages/gateway-protocol/src/server-capabilities.js";
import { CONTROL_UI_BOOTSTRAP_CONFIG_PATH } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { probeGatewayReachability } from "../api/gateway-browser-socket.ts";
import { normalizeBasePath } from "../app-route-paths.ts";
import { withPromiseModalHost } from "../components/promise-modal-host.ts";
import { isGatewayCapabilityAdvertised } from "../lib/gateway-methods.ts";
import { createIdleImport } from "../lib/idle-import.ts";
import { openExternalUrlSafe } from "../lib/open-external-url.ts";
import { listen } from "../lib/reactive/listener.ts";
import RecoveryDialog from "./browser-auth-recovery-dialog.tsx";
import {
  browserSignIn,
  notifyBrowserAuthRestored,
  bindBrowserHttpFailures,
  bindBrowserHttpAuthorization,
} from "./browser-http.ts";
import {
  fetchWithControlUiAuth,
  resolveControlUiAuthCandidates,
  type ControlUiAuthSource,
} from "./control-ui-auth.ts";
import { registerControlUiReloadGuard } from "./document-reload-guard.ts";
import { ensureCustomElementDefined } from "./lazy-custom-element.ts";
import { webKitHostWindow } from "./native-webkit-bridge.ts";

function renewBrowserSession(url: URL, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const frame = document.createElement("iframe");
    frame.hidden = true;
    frame.setAttribute("sandbox", "allow-same-origin");
    frame.referrerPolicy = "no-referrer";
    frame.src = url.href;
    const finish = () => {
      window.clearTimeout(timeout);
      stops.forEach((stop) => stop());
      frame.remove();
      resolve();
    };
    const timeout = window.setTimeout(finish, 10_000);
    const stops = [
      listen(frame, "load", finish, { once: true }),
      listen(frame, "error", finish, { once: true }),
      listen(signal, "abort", finish, { once: true }),
    ];
    document.body.append(frame);
  });
}

export function startBrowserAuthRecovery(
  resourceBasePath: string,
  getAuth: () => ControlUiAuthSource = () => ({}),
): () => void {
  const root = new URL(`${normalizeBasePath(resourceBasePath)}/`, window.location.origin);
  const probeUrl = new URL(CONTROL_UI_BOOTSTRAP_CONFIG_PATH.slice(1), root);
  const lifetime = new AbortController();
  const stopHttpAuthorization = bindBrowserHttpAuthorization(root, () => {
    const source = getAuth();
    return source.hello
      ? isGatewayCapabilityAdvertised(source, GATEWAY_HTTP_AUTHORIZATION) === true
      : resolveControlUiAuthCandidates(source).length > 0
        ? null
        : undefined;
  });
  const modalHost = createIdleImport(() =>
    ensureCustomElementDefined(
      "openclaw-modal-dialog",
      () => import("../components/modal-dialog.tsx"),
    ),
  );
  modalHost.schedule();
  let pending: Promise<void> | undefined;
  let lastProbeAt = Number.NEGATIVE_INFINITY;
  let signInRequired = false;
  let dismissed = false;
  let openedSignIn = false;
  let dialog: { close: () => void; update: () => void } | undefined;
  let probeResult: "unavailable" | "sign-in" | undefined;

  const showDialog = () => {
    if (dialog || dismissed || lifetime.signal.aborted) {
      return;
    }
    void withPromiseModalHost<void>({ signal: lifetime.signal, value: undefined }, (modal) => {
      const dismiss = () => {
        dismissed = true;
        modal.finish(undefined);
      };
      let update: (() => void) | undefined;
      async function signIn() {
        if (webKitHostWindow()?.webkit?.messageHandlers?.openclawGateways) {
          const { nativeGatewaysCapability } = await import("./native-gateways.runtime.ts");
          if (lifetime.signal.aborted || dismissed) {
            return;
          }
          const native = nativeGatewaysCapability();
          const currentId = native?.snapshot?.currentId;
          if (native?.reconnect && currentId) {
            native.reconnect(currentId);
            return;
          }
        }
        openedSignIn = true;
        probeResult = undefined;
        openExternalUrlSafe(root.href);
        update?.();
      }
      const content = () => {
        const [view, setView] = createStore(
          { openedSignIn, probe: pending, probeResult },
          { shallow: true },
        );
        update = () =>
          setView((draft) => {
            draft.openedSignIn = openedSignIn;
            draft.probe = pending;
            draft.probeResult = probeResult;
          });
        return (
          <RecoveryDialog
            view={view}
            readProbeResult={() => probeResult}
            onSignIn={() => void signIn()}
            onCheck={() => void check(true)}
            onDismiss={dismiss}
          />
        );
      };
      dialog = { close: () => modal.finish(undefined), update: () => update?.() };
      modal.render(content);
    }).finally(() => {
      dialog = undefined;
    });
  };

  const stopReloadGuard = registerControlUiReloadGuard(
    () => !pending && !signInRequired,
    () => {
      if (signInRequired) {
        showDialog();
      }
    },
  );

  function check(explicit = false): Promise<void> | undefined {
    if (lifetime.signal.aborted || pending || (!explicit && Date.now() - lastProbeAt < 30_000)) {
      return pending;
    }
    lastProbeAt = Date.now();
    const auth = getAuth();
    const checkingOffline = explicit && !auth.hello;
    const authCandidates = resolveControlUiAuthCandidates(auth);
    const isCurrent = (source = getAuth()) => {
      const current = resolveControlUiAuthCandidates(source);
      return (
        !lifetime.signal.aborted &&
        current.length === authCandidates.length &&
        current.every((candidate, index) => candidate === authCandidates[index])
      );
    };
    pending = (async () => {
      try {
        const probeSignal = () => AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]);
        const probe = async () => {
          const signal = probeSignal();
          const init = {
            method: "HEAD",
            credentials: "same-origin",
            cache: "no-store",
            redirect: "manual",
            signal,
          } satisfies RequestInit;
          try {
            return await fetchWithControlUiAuth(probeUrl.href, init, authCandidates, isCurrent);
          } catch (error) {
            signal.throwIfAborted();
            if (!isCurrent()) {
              throw error;
            }
            return fetch(probeUrl.href, init);
          }
        };
        let response = await probe();
        if (!isCurrent()) {
          return;
        }
        if (response.type === "opaqueredirect" && !signInRequired) {
          signInRequired = true;
          await renewBrowserSession(probeUrl, lifetime.signal);
          if (!isCurrent()) {
            return;
          }
          response = await probe();
        }
        const refused =
          response.type === "opaqueredirect" ||
          ((response.status === 401 || response.status === 403) &&
            (await probeGatewayReachability(root.href, probeSignal())) === "access-denied");
        if (!isCurrent()) {
          return;
        }
        if (refused) {
          signInRequired = true;
          probeResult = openedSignIn ? "sign-in" : undefined;
          browserSignIn.refused = true;
          dispatchEvent(new Event("openclaw:sign-in-refused"));
          showDialog();
        } else if (
          response.ok &&
          response.headers.get("content-type")?.split(";")[0]?.trim() === "application/json"
        ) {
          const recovered = signInRequired;
          signInRequired = false;
          browserSignIn.refused = false;
          dismissed = false;
          openedSignIn = false;
          dialog?.close();
          if (recovered) {
            notifyBrowserAuthRestored();
          }
        } else {
          probeResult = "unavailable";
        }
      } catch {
        if (isCurrent()) {
          probeResult = "unavailable";
        }
      } finally {
        pending = undefined;
        if (checkingOffline && signInRequired && !dismissed && !lifetime.signal.aborted) {
          const current = getAuth();
          if (current.hello && !isCurrent(current)) {
            await check(true);
          }
        }
        dialog?.update();
      }
    })();
    dialog?.update();
    return pending;
  }

  const stopFailures = bindBrowserHttpFailures(
    (url) => {
      const request = url === null ? root : URL.parse(url, window.location.href);
      if (request?.origin === root.origin && request.pathname.startsWith(root.pathname)) {
        void check();
      }
    },
    () => pending,
  );
  const serviceWorker = navigator.serviceWorker;
  const onWorkerMessage = (event: MessageEvent) => {
    if (
      serviceWorker?.controller &&
      event.source === serviceWorker.controller &&
      event.data?.type === "openclaw-http-request-failed"
    ) {
      void check();
    }
  };
  const onFocus = () => {
    if (signInRequired) {
      void check(true);
    }
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") {
      onFocus();
    }
  };
  const options = { signal: lifetime.signal };
  if (serviceWorker) {
    listen(serviceWorker, "message", onWorkerMessage, options);
  }
  listen(window, "focus", onFocus, options);
  listen(document, "visibilitychange", onVisibilityChange, options);
  return () => {
    lifetime.abort();
    stopReloadGuard();
    modalHost.dispose();
    stopFailures();
    stopHttpAuthorization();
  };
}
