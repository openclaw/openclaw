import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { parsePwaIconRoute, PWA_ICON_SIZE } from "../../../src/gateway/pwa-icon-contract.js";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import type { GatewayHelloOk } from "../api/gateway.ts";
import { listen } from "../lib/reactive/listener.ts";
import { getSafeLocalStorage } from "../local-storage.ts";
import type { ApplicationGateway } from "./gateway.ts";

type IconOwner = {
  basePath: string;
  profileId: string;
  storageKey: string;
  hello: GatewayHelloOk;
  controller: AbortController;
};

const changes = createChangeListeners({ snapshot: true });
const unsavedSelections = new Map<string, string | null>();
let owner: IconOwner | null = null;

export const installIconSelection = {
  subscribe(notify: () => void) {
    const picker = new AbortController();
    let observed = owner;
    void reconcileInstallPage(picker.signal);
    const stop = changes.subscribe(() => {
      if (observed !== owner) {
        observed = owner;
        void reconcileInstallPage(picker.signal);
      }
      notify();
    });
    return () => {
      stop();
      picker.abort();
    };
  },
  get owner() {
    return owner;
  },
  get temporaryLink() {
    return owner !== null && typeof unsavedSelections.get(owner.storageKey) === "string";
  },
  get icon() {
    if (!owner) {
      return null;
    }
    const unsaved = unsavedSelections.get(owner.storageKey);
    if (unsaved !== undefined) {
      return unsaved;
    }
    try {
      const path = getSafeLocalStorage()?.getItem(owner.storageKey);
      return path && isInstallIconPath(path, owner.basePath) ? path : null;
    } catch {
      return null;
    }
  },
  get installPage() {
    return this.icon?.replace(/icon\.png$/u, "install") ?? null;
  },
};

async function reconcileInstallPage(picker: AbortSignal): Promise<void> {
  const expected = owner;
  const page = installIconSelection.installPage;
  if (!expected || !page) {
    return;
  }
  try {
    const signal = AbortSignal.any([
      picker,
      expected.controller.signal,
      AbortSignal.timeout(10_000),
    ]);
    const response = await fetch(page, {
      method: "HEAD",
      mode: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal,
    });
    if (response.status === 404 && !signal.aborted && installIconSelection.installPage === page) {
      selectPwaInstallIcon(expected, null);
    }
  } catch {
    // Network and storage failures do not establish revocation.
  }
}

function isInstallIconPath(path: string, basePath: string): boolean {
  const route = parsePwaIconRoute(path, basePath);
  return route?.kind === "asset" && route.size === PWA_ICON_SIZE;
}

export function bindInstallIconProfile(
  gateway: ApplicationGateway,
  basePath: string,
  isDocumentGateway: () => boolean = () =>
    gatewayCredentialScope(gateway.connection.gatewayUrl) ===
    gatewayCredentialScope(
      `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}${basePath}`,
    ),
): () => void {
  const sync = () => {
    const { phase, hello, selfUser } = gateway.snapshot;
    const profileId =
      phase === "connected" &&
      hello &&
      selfUser?.identity?.type === "profile" &&
      isDocumentGateway()
        ? selfUser.identity.id
        : null;
    if (profileId && hello) {
      if (owner?.profileId === profileId && owner.hello === hello && owner.basePath === basePath) {
        return;
      }
      owner?.controller.abort();
      owner = {
        profileId,
        hello,
        basePath,
        controller: new AbortController(),
        storageKey: "openclaw.installIcon.v2:" + JSON.stringify([basePath, profileId]),
      };
    } else {
      if (!owner) {
        return;
      }
      owner.controller.abort();
      owner = null;
    }
    changes.publish();
  };
  const stop = gateway.subscribe(sync);
  const stopStorage = listen(window, "storage", (event) => {
    if (event.key === null) {
      unsavedSelections.clear();
    } else {
      unsavedSelections.delete(event.key);
    }
    if (owner && (event.key === null || event.key === owner.storageKey)) {
      changes.publish();
    }
  });
  sync();
  return () => {
    stop();
    stopStorage();
    owner?.controller.abort();
    owner = null;
    changes.publish();
  };
}

function rememberSelection(key: string, iconUrl: string | null): boolean {
  const storage = getSafeLocalStorage();
  if (!storage) {
    return false;
  }
  try {
    if (iconUrl === null) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, iconUrl);
    }
  } catch {
    if (iconUrl !== null) {
      try {
        storage.removeItem(key);
      } catch {
        // The previous, revoked link may still be in storage.
      }
    }
    return false;
  }
  try {
    return storage.getItem(key) === iconUrl;
  } catch {
    return false;
  }
}

export function selectPwaInstallIcon(expected: IconOwner, iconUrl: string | null): void {
  expected.controller.signal.throwIfAborted();
  if (iconUrl !== null && !isInstallIconPath(iconUrl, expected.basePath)) {
    throw new Error("Invalid install icon receipt");
  }
  if (rememberSelection(expected.storageKey, iconUrl)) {
    unsavedSelections.delete(expected.storageKey);
  } else {
    unsavedSelections.set(expected.storageKey, iconUrl);
  }
  changes.publish();
}
