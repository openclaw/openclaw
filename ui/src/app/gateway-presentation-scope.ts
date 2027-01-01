import { readOfflineStorageScope } from "./boot-record.ts";
import type { ApplicationGatewaySnapshot } from "./gateway.ts";
import type { AuthenticatedUser } from "./user-profile.ts";

type GatewayPresentationScope = {
  readonly key: number;
  displayUser: AuthenticatedUser | null;
  readyOnce: boolean;
  writerReady: boolean;
};
type OwnedPresentationScope = {
  scope: GatewayPresentationScope;
  revision: number | undefined;
  userId?: string;
  recoveryScope?: string;
};
type GatewayPresentationSource = {
  readonly snapshot: Pick<ApplicationGatewaySnapshot, "client" | "phase"> &
    Partial<Pick<ApplicationGatewaySnapshot, "hello" | "selfUser" | "accessLost">>;
  readonly connectionRevision?: number;
};

const scopes = new WeakMap<GatewayPresentationSource, OwnedPresentationScope>();
let nextScopeKey = 0;

export function retireGatewayPresentationScope(gateway: GatewayPresentationSource) {
  scopes.delete(gateway);
}

export function gatewayPresentationScope(
  gateway: GatewayPresentationSource,
): Readonly<GatewayPresentationScope> {
  const revision = gateway.connectionRevision;
  const snapshot = gateway.snapshot;
  const ready = snapshot.phase === "connected" && snapshot.client?.recoveryScopeReady !== false;
  const user = snapshot.phase === "connected" ? snapshot.selfUser : undefined;
  const userId = user?.id;
  const recoveryScope = snapshot.client?.offlineRecoveryRetired
    ? undefined
    : (snapshot.hello?.auth?.recoveryScope ?? readOfflineStorageScope({ client: snapshot.client }));
  const writerReady = Boolean(
    user !== undefined &&
    snapshot.client?.recoveryScopeReady &&
    recoveryScope &&
    !snapshot.accessLost,
  );
  const previous = scopes.get(gateway);
  if (
    !previous ||
    previous.revision !== revision ||
    (previous.recoveryScope !== undefined &&
      recoveryScope !== undefined &&
      previous.recoveryScope !== recoveryScope) ||
    (snapshot.client?.offlineRecoveryRetired === true && previous.recoveryScope !== undefined) ||
    (userId !== undefined && previous.userId !== undefined && previous.userId !== userId)
  ) {
    const next = {
      scope: { key: ++nextScopeKey, displayUser: user ?? null, readyOnce: ready, writerReady },
      revision,
      userId,
      recoveryScope,
    };
    scopes.set(gateway, next);
    return next.scope;
  }
  previous.userId ??= userId;
  previous.recoveryScope ??= recoveryScope;
  previous.scope.readyOnce ||= ready;
  if (
    snapshot.accessLost ||
    !recoveryScope ||
    (snapshot.phase !== "offline" && snapshot.phase !== "reconnecting")
  ) {
    previous.scope.writerReady = writerReady;
  }
  if (user !== undefined) {
    previous.scope.displayUser = user;
  } else if (snapshot.phase === "stopped") {
    previous.scope.displayUser = null;
  }
  return previous.scope;
}
