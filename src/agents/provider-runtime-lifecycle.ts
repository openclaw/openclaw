export type ManagedProviderLocalServicesStopOptions = {
  unloadLocalAiModels?: boolean;
};
type ManagedProviderLocalServicesStop = (
  options?: ManagedProviderLocalServicesStopOptions,
) => Promise<void>;

let hasServiceOrigin: ((origin: string) => boolean) | undefined;
let managedProviderLocalServicesStop: ManagedProviderLocalServicesStop | undefined;
let providerTransportDispatcherPoolActive = false;

export function setManagedProviderLocalServicesStop(
  stop: ManagedProviderLocalServicesStop | undefined,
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

export async function stopActiveManagedProviderLocalServices(
  options?: ManagedProviderLocalServicesStopOptions,
): Promise<void> {
  await managedProviderLocalServicesStop?.(options);
}

export function setProviderTransportDispatcherPoolActive(active: boolean): void {
  providerTransportDispatcherPoolActive = active;
}

export function hasProviderTransportDispatcherPool(): boolean {
  return providerTransportDispatcherPoolActive;
}
