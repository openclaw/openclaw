import type { PairedDeviceTokenIdentity } from "../infra/device-pairing-core.types.js";

type CurrentCaller = () => boolean;

type SourceDependencies = Readonly<{
  client: object;
  context: object;
  authPolicyGeneration?: string;
  sharedGenerationOwner?: object;
  sharedGeneration?: string;
  authorityOwner?: object;
  reconnect?: Readonly<{
    device: Readonly<PairedDeviceTokenIdentity>;
    profileId: string;
    role: string;
    scopes: string;
    clientId: string;
    clientMode: string;
    pairedClientId?: string;
    transportPolicyGeneration?: string;
    verifiedIdentity?: string;
    origin?: string;
    requestHost?: string;
    isLocalClient?: boolean;
    accessOwner?: object | null;
  }>;
}>;

type SourceIdentity = {
  dependencies: Omit<SourceDependencies, "client">;
  token: object;
  references: number;
};

type RevocationState = {
  deviceId: string | undefined;
  role: string | undefined;
  references: number;
  revoked: boolean;
  controller?: AbortController;
  sourceAccepted: boolean;
};

type RevocationOwner = {
  closed: boolean;
  devices: Map<string, Set<RevocationState>>;
  reconnectSources?: Set<SourceIdentity>;
};

type CapturedRevocation = {
  owner: RevocationOwner;
  state: RevocationState;
  isCurrent: CurrentCaller;
  isSourceCurrent: CurrentCaller;
  hasSourceAuthority: boolean;
  isRevocationCurrent: CurrentCaller;
  sourceIdentity: object;
  reconnectSourceClient?: object;
  releaseSourceIdentity?: () => void;
  releaseClientRevocation?: () => void;
};

const owners = new WeakMap<object, RevocationOwner>();
const captures = new WeakMap<() => unknown, CapturedRevocation>();
const sourceIdentities = new WeakMap<object, Set<SourceIdentity>>();

function sameReconnectSource(
  left: SourceDependencies["reconnect"],
  right: SourceDependencies["reconnect"],
): boolean {
  return left && right
    ? left.device.deviceId === right.device.deviceId &&
        left.device.key === right.device.key &&
        left.profileId === right.profileId &&
        left.role === right.role &&
        left.scopes === right.scopes &&
        left.clientId === right.clientId &&
        left.clientMode === right.clientMode &&
        left.pairedClientId === right.pairedClientId &&
        left.transportPolicyGeneration === right.transportPolicyGeneration &&
        left.verifiedIdentity === right.verifiedIdentity &&
        left.origin === right.origin &&
        left.requestHost === right.requestHost &&
        left.isLocalClient === right.isLocalClient &&
        left.accessOwner === right.accessOwner
    : left === right;
}

function retainSourceIdentity(
  owner: RevocationOwner,
  { client, ...dependencies }: SourceDependencies,
) {
  let identities = dependencies.reconnect
    ? (owner.reconnectSources ??= new Set())
    : sourceIdentities.get(client);
  if (!identities) {
    identities = new Set();
    sourceIdentities.set(client, identities);
  }
  let source = [...identities].find(
    (entry) =>
      entry.dependencies.context === dependencies.context &&
      entry.dependencies.authPolicyGeneration === dependencies.authPolicyGeneration &&
      entry.dependencies.sharedGenerationOwner === dependencies.sharedGenerationOwner &&
      entry.dependencies.authorityOwner === dependencies.authorityOwner &&
      entry.dependencies.sharedGeneration === dependencies.sharedGeneration &&
      sameReconnectSource(entry.dependencies.reconnect, dependencies.reconnect),
  );
  if (!source) {
    source = { dependencies, token: Object.freeze({}), references: 0 };
    identities.add(source);
  }
  const retained = source;
  const bucket = identities;
  retained.references += 1;
  return {
    token: retained.token,
    release: () => {
      if (--retained.references === 0) {
        bucket.delete(retained);
      }
    },
  };
}

function getOwner(context: object): RevocationOwner {
  let owner = owners.get(context);
  if (!owner) {
    owner = { closed: false, devices: new Map() };
    owners.set(context, owner);
  }
  return owner;
}

function releaseHold(capture: CapturedRevocation): () => void {
  const { owner, state } = capture;
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    state.references -= 1;
    if (state.references !== 0) {
      return;
    }
    capture.releaseSourceIdentity?.();
    capture.releaseSourceIdentity = undefined;
    capture.releaseClientRevocation?.();
    capture.releaseClientRevocation = undefined;
    if (!state.deviceId) {
      return;
    }
    const bucket = owner.devices.get(state.deviceId);
    bucket?.delete(state);
    if (bucket?.size === 0) {
      owner.devices.delete(state.deviceId);
    }
  };
}

function revoke(state: RevocationState): void {
  state.revoked = true;
  state.controller?.abort();
}

export function captureGatewayDeviceRevocation(
  context: object,
  identity: { deviceId?: string; role?: string },
  hasCurrentClientAuthority: CurrentCaller,
  connectionSignal?: AbortSignal,
  sourceAuthority?: {
    isCurrent: CurrentCaller;
    subscribe: (onRevoked: () => void) => () => void;
    dependencies?: SourceDependencies;
  },
): { isCurrent: CurrentCaller; release: () => void } {
  const owner = getOwner(context);
  const state: RevocationState = {
    deviceId: identity.deviceId,
    role: identity.role,
    references: 1,
    revoked: false,
    sourceAccepted: false,
  };
  if (state.deviceId && !owner.closed) {
    let bucket = owner.devices.get(state.deviceId);
    if (!bucket) {
      bucket = new Set();
      owner.devices.set(state.deviceId, bucket);
    }
    bucket.add(state);
  }
  const isRevocationCurrent = () =>
    !owner.closed &&
    !state.revoked &&
    (state.references > 0 || (!state.sourceAccepted && connectionSignal?.aborted === false));
  const isCurrent = () =>
    isRevocationCurrent() &&
    (state.sourceAccepted && sourceAuthority
      ? sourceAuthority.isCurrent()
      : hasCurrentClientAuthority());
  const isSourceCurrent = sourceAuthority
    ? () => isRevocationCurrent() && sourceAuthority.isCurrent()
    : isCurrent;
  const capture: CapturedRevocation = {
    owner,
    state,
    isCurrent,
    isSourceCurrent,
    hasSourceAuthority: sourceAuthority !== undefined,
    isRevocationCurrent,
    sourceIdentity: Object.freeze({}),
  };
  captures.set(isCurrent, capture);
  capture.releaseClientRevocation = sourceAuthority?.subscribe(() => revoke(state));
  if (sourceAuthority?.dependencies) {
    const source = retainSourceIdentity(owner, sourceAuthority.dependencies);
    capture.reconnectSourceClient = sourceAuthority.dependencies.reconnect
      ? sourceAuthority.dependencies.client
      : undefined;
    capture.sourceIdentity = source.token;
    capture.releaseSourceIdentity = source.release;
  }
  return { isCurrent, release: releaseHold(capture) };
}

export function bindGatewayDeviceRevocation<T extends () => unknown>(
  guard: T,
  isCurrent: (() => unknown) | undefined,
): T {
  const capture = isCurrent ? captures.get(isCurrent) : undefined;
  if (capture) {
    captures.set(guard, capture);
  }
  return guard;
}

export function readGatewayDeviceRevocationSignal(
  guard: (() => unknown) | undefined,
): AbortSignal | undefined {
  const capture = guard && captures.get(guard);
  if (!capture) {
    return undefined;
  }
  if (!capture.isRevocationCurrent()) {
    return AbortSignal.abort();
  }
  return (capture.state.controller ??= new AbortController()).signal;
}

export function readGatewayDeviceRevocationGuard(
  guard: (() => unknown) | undefined,
): CurrentCaller | undefined {
  return guard ? captures.get(guard)?.isRevocationCurrent : undefined;
}

export function readGatewayDeviceSourceAuthority(
  guard: (() => unknown) | undefined,
): CurrentCaller | undefined {
  return guard ? captures.get(guard)?.isSourceCurrent : undefined;
}

export function acceptGatewayDeviceSourceAuthority(guard: (() => unknown) | undefined): boolean {
  const capture = guard ? captures.get(guard) : undefined;
  if (
    !capture?.hasSourceAuthority ||
    capture.state.references === 0 ||
    !capture.isSourceCurrent()
  ) {
    return false;
  }
  capture.state.sourceAccepted = true;
  return true;
}

export function readAcceptedGatewayDeviceSourceAuthority(
  guard: (() => unknown) | undefined,
): CurrentCaller | undefined {
  const capture = guard ? captures.get(guard) : undefined;
  return capture?.state.sourceAccepted ? capture.isSourceCurrent : undefined;
}

export function hasPreparedGatewayDeviceAuthority(
  client: { invalidated?: boolean } | null | undefined,
  guard: (() => unknown) | undefined,
): boolean {
  const accepted = readAcceptedGatewayDeviceSourceAuthority(guard);
  return (
    (accepted ? accepted() : !client?.invalidated) &&
    readGatewayDeviceRevocationGuard(guard)?.() !== false
  );
}

export function readGatewayDeviceSourceIdentity(
  guard: (() => unknown) | undefined,
): object | undefined {
  return guard ? captures.get(guard)?.sourceIdentity : undefined;
}

export function readGatewayDeviceReconnectSourceIdentity(
  guard: (() => unknown) | undefined,
  sourceClient: object,
): object | undefined {
  const capture = guard ? captures.get(guard) : undefined;
  return capture?.reconnectSourceClient === sourceClient ? capture.sourceIdentity : undefined;
}

export function retainGatewayDeviceRevocation(
  guard: (() => unknown) | undefined,
): (() => void) | undefined {
  const capture = guard ? captures.get(guard) : undefined;
  if (!capture) {
    return undefined;
  }
  if (capture.owner.closed || capture.state.references === 0) {
    throw new Error("Gateway request ended. Start a new request.");
  }
  capture.state.references += 1;
  return releaseHold(capture);
}

export function invalidateGatewayDeviceRevocation(
  context: object,
  deviceId: string,
  role?: string,
): void {
  for (const state of owners.get(context)?.devices.get(deviceId) ?? []) {
    if (!role || state.role === role) {
      revoke(state);
    }
  }
}

export function closeGatewayDeviceRevocation(context: object): void {
  const owner = getOwner(context);
  owner.closed = true;
  owner.devices.clear();
}
