let hasServiceOrigin: ((origin: string) => boolean) | undefined;
let managedProviderLocalServicesStop: (() => Promise<void>) | undefined;
let providerTransportDispatcherPoolActive = false;

export function setManagedProviderLocalServicesStop(
  stop: (() => Promise<void>) | undefined,
  hasOrigin?: (origin: string) => boolean,
): void {
  hasServiceOrigin = hasOrigin;
  managedProviderLocalServicesStop = stop;
}

export function hasManagedProviderLocalServices(origin?: string): boolean {
  return origin === undefined
    ? managedProviderLocalServicesStop !== undefined
    : hasServiceOrigin?.(origin) === true;
}

export async function stopActiveManagedProviderLocalServices(): Promise<void> {
  await managedProviderLocalServicesStop?.();
}

export function setProviderTransportDispatcherPoolActive(active: boolean): void {
  providerTransportDispatcherPoolActive = active;
}

export function hasProviderTransportDispatcherPool(): boolean {
  return providerTransportDispatcherPoolActive;
}
