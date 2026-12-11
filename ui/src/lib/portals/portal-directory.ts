import type {
  ClosedPermanentPortal,
  PortalListResult,
  PortalSummary,
} from "@openclaw/gateway-protocol";
import { serializeSidebarEntry } from "../../app-navigation.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { canCallGatewayMethod } from "../gateway-methods.ts";

type ApplicationGateway = ApplicationContext["gateway"];

/** Navigation surfaces (rail pins, the Pages menu) read open portals here; the Portals page keeps its own model. */
export type PortalDirectory = {
  readonly portals: readonly PortalSummary[];
  find(key: string): PortalSummary | undefined;
  subscribe(notify: () => void): () => void;
};

/** Generated IDs start with a port; a leading dot distinguishes config names in that namespace. */
export function permanentPortalKey(name: string): string {
  return /^p\d/u.test(name) ? `.${name}` : name;
}

export function portalPinKey(portal: Pick<PortalSummary, "id" | "permanent">): string {
  return portal.permanent ? permanentPortalKey(portal.permanent.name) : portal.id;
}

export function portalSidebarEntry(key: string): string {
  return serializeSidebarEntry({ type: "portal", key });
}

/** A route or pin key names a portal by ID or by its permanent config name. */
export function findPortal(
  portals: readonly PortalSummary[],
  key: string | null | undefined,
): PortalSummary | undefined {
  return key
    ? portals.find((portal) => portal.id === key || portalPinKey(portal) === key)
    : undefined;
}

/** Closed permanent portals still resolve by config name or port. */
export function findClosedPermanentPortal(
  portals: readonly ClosedPermanentPortal[],
  key: string | null | undefined,
): ClosedPermanentPortal | undefined {
  return key
    ? portals.find((portal) => permanentPortalKey(portal.name) === key || key === "p" + portal.port)
    : undefined;
}

const directories = new WeakMap<ApplicationGateway, PortalDirectory>();

/** One shared list per Gateway store, loaded once per connection and kept current by `portal.changed`. */
export function portalDirectory(gateway: ApplicationGateway): PortalDirectory {
  let directory = directories.get(gateway);
  if (!directory) {
    directory = createPortalDirectory(gateway);
    directories.set(gateway, directory);
  }
  return directory;
}

function createPortalDirectory(gateway: ApplicationGateway): PortalDirectory {
  const listeners = new Set<() => void>();
  let portals: readonly PortalSummary[] = [];
  let byKey: Map<string, PortalSummary> | undefined;
  let client = gateway.snapshot.client;
  let loadedClient: typeof client | undefined;
  let generation = 0;
  const publish = (next: readonly PortalSummary[]) => {
    portals = next;
    byKey = undefined;
    for (const listener of listeners) {
      listener();
    }
  };
  const load = () => {
    const snapshot = gateway.snapshot;
    const requestClient = snapshot.client;
    if (
      !requestClient ||
      loadedClient === requestClient ||
      // Ask only a Gateway that advertises portals, like the Portals page does.
      !canCallGatewayMethod(snapshot, "portal.list", "operator.read")
    ) {
      return;
    }
    loadedClient = requestClient;
    const requested = ++generation;
    void requestClient.request<PortalListResult>("portal.list", {}).then(
      (result) => {
        if (requested === generation && gateway.snapshot.client === requestClient) {
          publish(result.portals);
        }
      },
      () => {
        // A failed read leaves the list empty for this connection; pins still open the Portals page.
        if (loadedClient === requestClient) {
          loadedClient = undefined;
        }
      },
    );
  };
  gateway.subscribe((snapshot) => {
    if (snapshot.client !== client) {
      client = snapshot.client;
      loadedClient = undefined;
      generation += 1;
      publish([]);
    }
    if (snapshot.phase !== "connected") {
      loadedClient = undefined;
      return;
    }
    load();
  });
  gateway.subscribeEvents((event) => {
    if (event.event === "portal.changed") {
      generation += 1;
      // SAFETY: `portal.changed` payloads follow PortalChangedEventSchema.
      publish((event.payload as PortalListResult).portals);
    }
  });
  load();
  return {
    get portals() {
      return portals;
    },
    find(key) {
      if (!byKey) {
        byKey = new Map();
        // Match findPortal's first match, including when an ID and a pin key coincide.
        for (let i = portals.length - 1; i >= 0; i--) {
          const portal = portals[i]!;
          byKey.set(portal.id, portal);
          if (portal.permanent) {
            byKey.set(portalPinKey(portal), portal);
          }
        }
      }
      return byKey.get(key);
    },
    subscribe(notify) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
  };
}
