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
const unsavedSelections = new Map<string, { icon: string | null; stored: string | null }>();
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
    return owner !== null && typeof unsavedSelections.get(owner.storageKey)?.icon === "string";
  },
  get icon() {
    if (!owner) {
      return null;
    }
    const unsaved = unsavedSelections.get(owner.storageKey);
    if (unsaved) {
      return unsaved.icon;
    }
    const path = readStoredSelection(owner.storageKey);
    return path && isInstallIconPath(path, owner.basePath) ? path : null;
  },
  get installPage() {
    return installPageFor(this.icon);
  },
};

function installPageFor(icon: string | null) {
  return icon?.replace(/icon\.png$/u, "install") ?? null;
}

async function reconcileInstallPage(picker: AbortSignal): Promise<void> {
  const expected = owner;
  const icon = installIconSelection.icon;
  const page = installPageFor(icon);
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
    if (response.status === 404 && !signal.aborted && installIconSelection.icon === icon) {
      const key = expected.storageKey;
      if (refreshStoredSelection(key) === icon) {
        selectPwaInstallIcon(expected, null);
      } else {
        const temporary = unsavedSelections.get(key);
        if (temporary) {
          temporary.icon = null;
        }
        changes.publish();
      }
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
      refreshStoredSelection(owner.storageKey);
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

function readStoredSelection(key: string) {
  try {
    return getSafeLocalStorage()?.getItem(key);
  } catch {
    return undefined;
  }
}

function refreshStoredSelection(key: string) {
  const stored = readStoredSelection(key);
  const temporary = unsavedSelections.get(key);
  if (temporary && stored !== undefined && stored !== temporary.stored) {
    unsavedSelections.delete(key);
  }
  return stored;
}

export function selectPwaInstallIcon(expected: IconOwner, iconUrl: string | null): void {
  expected.controller.signal.throwIfAborted();
  if (iconUrl !== null && !isInstallIconPath(iconUrl, expected.basePath)) {
    throw new Error("Invalid install icon receipt");
  }
  const key = expected.storageKey;
  const storage = getSafeLocalStorage();
  try {
    if (iconUrl === null) {
      storage?.removeItem(key);
    } else {
      storage?.setItem(key, iconUrl);
    }
  } catch {
    // The previous, revoked link may still be in storage.
  }
  const stored = readStoredSelection(key);
  if (stored === iconUrl) {
    unsavedSelections.delete(key);
  } else {
    unsavedSelections.set(key, { icon: iconUrl, stored: stored ?? null });
  }
  changes.publish();
}
