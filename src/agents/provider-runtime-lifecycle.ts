export type ManagedProviderLocalServicesStopOptions = {
  unloadLocalAiModels?: boolean;
};
type ManagedProviderLocalServicesStop = (
  options?: ManagedProviderLocalServicesStopOptions,
) => Promise<void>;

let managedProviderLocalServicesStop: ManagedProviderLocalServicesStop | undefined;
let providerTransportDispatcherPoolActive = false;

export function setManagedProviderLocalServicesStop(
  stop: ManagedProviderLocalServicesStop | undefined,
): void {
  managedProviderLocalServicesStop = stop;
}

export function hasManagedProviderLocalServices(): boolean {
  return managedProviderLocalServicesStop !== undefined;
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
