import { createEffect, onCleanup } from "solid-js";
import type { SessionsListResult } from "../api/types.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import type { ApplicationGateway } from "../app/gateway.ts";
import { isRestrictedSessionGuest } from "../app/operator-access.ts";
import {
  loadStoredSidebarSessionOwnerFilter,
  storeSidebarSessionOwnerFilter,
  type SidebarSessionOwnerFilter,
} from "./app-sidebar-session-types.ts";

/** Saved query membership stays synchronous, including the first session-list subscription. */
export class SessionOwnerFilter {
  private value: SidebarSessionOwnerFilter & { scope: string | null } = {
    ownerId: null,
    involvingMe: false,
    scope: null,
  };
  private userIntent = false;
  private unscopedChoiceScope?: number;
  private ownerFacet: { agentId: string; multiple: boolean } | null = null;

  constructor(
    private readonly getGateway: () => ApplicationGateway | undefined,
    private readonly notify: () => void,
  ) {}

  get selfUserId(): string | undefined {
    const gateway = this.getGateway();
    if (gateway?.snapshot.phase === "connected") {
      const viewerId = gateway.snapshot.hello?.auth?.profileActivityViewerId;
      if (viewerId !== undefined) {
        return viewerId ?? undefined;
      }
    }
    return gateway ? gatewayPresentationScope(gateway).displayUser?.id.trim() : undefined;
  }

  /** Only a confirmed profileless connection (or an explicit choice) should show all rows. */
  get awaitingProfile(): boolean {
    const gateway = this.getGateway();
    const snapshot = gateway?.snapshot;
    return (
      gateway !== undefined &&
      snapshot?.phase === "connected" &&
      snapshot.hello?.policy?.hasMultipleSessionSharingIdentities === true &&
      snapshot.selfUser === undefined &&
      snapshot.hello.auth?.profileActivityViewerId === undefined &&
      !this.selfUserId &&
      this.unscopedChoiceScope !== gatewayPresentationScope(gateway).key
    );
  }

  read() {
    const gateway = this.getGateway();
    const selfUserId = this.selfUserId;
    const hello = gateway?.snapshot.phase === "connected" ? gateway.snapshot.hello : undefined;
    const viewerId = hello?.auth?.profileActivityViewerId;
    const scope =
      gateway && selfUserId ? JSON.stringify([gateway.connection.gatewayUrl, selfUserId]) : null;
    const scopeChanged =
      scope !== this.value.scope ||
      (this.unscopedChoiceScope !== undefined &&
        (!gateway || this.unscopedChoiceScope !== gatewayPresentationScope(gateway).key));
    let value = this.value;
    if (scopeChanged) {
      value = {
        ...(gateway && selfUserId
          ? loadStoredSidebarSessionOwnerFilter(gateway.connection.gatewayUrl, selfUserId, {
              guest: typeof viewerId === "string" || isRestrictedSessionGuest(hello?.auth ?? null),
            })
          : { ownerId: null, involvingMe: false }),
        scope,
      };
    }
    if (value !== this.value) {
      this.unscopedChoiceScope = undefined;
      this.userIntent = false;
      this.ownerFacet = null;
      this.value = value;
    }
    return value;
  }

  hasMultipleOwners(agentId: string): boolean {
    this.read();
    return this.ownerFacet?.agentId === agentId && this.ownerFacet.multiple;
  }

  observeOwnerFacet(agentId: string, owners: SessionsListResult["owners"]): void {
    this.read();
    // Filtered rows never replace the complete owner facet that selected their query.
    if (owners !== undefined) {
      const selfUserId = this.selfUserId;
      this.ownerFacet = {
        agentId,
        multiple: owners.some((owner) => owner.type !== "human" || owner.id !== selfUserId),
      };
    }
  }

  takeUserIntent(): boolean {
    const intent = this.userIntent;
    this.userIntent = false;
    return intent;
  }

  set(ownerId: string | null, involvingMe = false): void {
    this.read();
    this.value = {
      ownerId: involvingMe ? null : ownerId?.trim() || null,
      involvingMe,
      scope: this.value.scope,
    };
    this.userIntent = true;
    const gateway = this.getGateway();
    const selfUserId = this.selfUserId;
    if (gateway && selfUserId) {
      storeSidebarSessionOwnerFilter(gateway.connection.gatewayUrl, selfUserId, this.value);
    } else if (gateway && this.awaitingProfile) {
      this.unscopedChoiceScope = gatewayPresentationScope(gateway).key;
    }
    this.notify();
  }
}

/** Solid observes query changes; the session capability owns reads and admission. */
export function createSessionOwnerFilterQuery(
  filter: SessionOwnerFilter,
  getHost: () => {
    isConnected: boolean;
    sidebarSessionOwnerFilter(): SidebarSessionOwnerFilter;
    sessionData: {
      resetSessionList(): void;
      refreshSidebarSessions(): Promise<void>;
      scheduleSidebarSessions(): Promise<void>;
      synchronizeSessionScope(): void;
      refreshSessionCatalogs(): Promise<void>;
    };
  },
) {
  let previous: string | undefined;
  createEffect(
    () => {
      const host = getHost();
      const query = host.sidebarSessionOwnerFilter();
      return {
        host,
        current: JSON.stringify([query.ownerId, query.involvingMe, filter.read().scope]),
      };
    },
    ({ host, current }) => {
      const userIntent = filter.takeUserIntent();
      if (!host.isConnected) {
        previous = undefined;
        return;
      }
      const prior = previous;
      previous = current;
      if (prior !== current) {
        if (prior) {
          host.sessionData.resetSessionList();
          host.sessionData.synchronizeSessionScope();
          void host.sessionData.refreshSessionCatalogs();
        }
        // Empty owner facets never replace an explicit selection with a broader query.
        void (userIntent
          ? host.sessionData.refreshSidebarSessions()
          : host.sessionData.scheduleSidebarSessions());
      }
    },
  );
  onCleanup(() => filter.takeUserIntent());
}
