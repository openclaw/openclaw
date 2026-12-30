import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { createEffect, onCleanup } from "solid-js";
import type { SessionsListResult } from "../api/types.ts";
import { readBootRecordProfileId } from "../app/boot-record.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import type { ApplicationGateway } from "../app/gateway.ts";
import { isRestrictedSessionGuest } from "../app/operator-access.ts";
import {
  loadStoredSidebarSessionOwnerFilter,
  storeSidebarSessionOwnerFilter,
  type SidebarSessionOwnerFilter,
} from "./app-sidebar-session-types.ts";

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
    return gateway && (resolvedSessionOwnerProfileId(gateway) ?? rememberedProfileId(gateway));
  }

  get awaitingProfile(): boolean {
    const gateway = this.getGateway();
    return (
      gateway !== undefined &&
      profileUnresolved(gateway) &&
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
    const retired =
      this.unscopedChoiceScope !== undefined &&
      this.unscopedChoiceScope !== (gateway && gatewayPresentationScope(gateway).key);
    let value = this.value;
    if (scope !== value.scope || retired) {
      value =
        value.scope === null && this.unscopedChoiceScope !== undefined && !retired
          ? { ...value, scope }
          : {
              ...(gateway && selfUserId
                ? loadStoredSidebarSessionOwnerFilter(gateway.connection.gatewayUrl, selfUserId, {
                    guest:
                      typeof viewerId === "string" || isRestrictedSessionGuest(hello?.auth ?? null),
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
    const selfUserId = gateway && resolvedSessionOwnerProfileId(gateway);
    if (gateway && selfUserId) {
      storeSidebarSessionOwnerFilter(gateway.connection.gatewayUrl, selfUserId, this.value);
    } else if (gateway && profileUnresolved(gateway)) {
      this.unscopedChoiceScope = gatewayPresentationScope(gateway).key;
    }
    this.notify();
  }
}

export function resolvedSessionOwnerProfileId(gateway: ApplicationGateway): string | undefined {
  if (gateway.snapshot.phase === "connected") {
    const viewerId = gateway.snapshot.hello?.auth?.profileActivityViewerId;
    if (viewerId !== undefined) {
      return viewerId ?? undefined;
    }
  }
  return gatewayPresentationScope(gateway).displayUser?.id.trim();
}

let remembered: [key: string, profileId: string | undefined] | undefined;

function rememberedProfileId(gateway: ApplicationGateway): string | undefined {
  const recoveryScope = profileUnresolved(gateway) && gateway.snapshot.hello?.auth?.recoveryScope;
  if (!recoveryScope) {
    remembered = undefined;
    return undefined;
  }
  const scope = gatewayCredentialScope(gateway.connection.gatewayUrl);
  const key = `${gateway.connectionRevision}\n${scope}\n${recoveryScope}`;
  if (remembered?.[0] !== key) {
    remembered = [key, readBootRecordProfileId(scope, recoveryScope)];
  }
  return remembered[1];
}

function profileUnresolved(gateway: ApplicationGateway): boolean {
  const snapshot = gateway.snapshot;
  return (
    snapshot.hello?.policy?.hasMultipleSessionSharingIdentities === true &&
    snapshot.selfUser === undefined &&
    snapshot.hello.auth?.profileActivityViewerId === undefined
  );
}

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
  let previous: { audience: string; scope: string | null } | undefined;
  createEffect(
    () => {
      const host = getHost();
      const query = host.sidebarSessionOwnerFilter();
      return {
        host,
        current: {
          audience: JSON.stringify([query.ownerId, query.involvingMe]),
          scope: filter.read().scope,
        },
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
      const audienceChanged = prior?.audience !== current.audience;
      if (audienceChanged || prior?.scope !== current.scope) {
        if (prior) {
          host.sessionData.resetSessionList();
          host.sessionData.synchronizeSessionScope();
          if (audienceChanged || prior.scope !== null) {
            void host.sessionData.refreshSessionCatalogs();
          }
        }
        void (userIntent
          ? host.sessionData.refreshSidebarSessions()
          : host.sessionData.scheduleSidebarSessions());
      }
    },
  );
  onCleanup(() => filter.takeUserIntent());
}
