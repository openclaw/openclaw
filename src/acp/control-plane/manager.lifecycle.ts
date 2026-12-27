type AcpSessionManagerDisposer = (reason: string) => Promise<void>;

const ACP_SESSION_MANAGER_DISPOSERS = new WeakMap<object, AcpSessionManagerDisposer>();

export function registerAcpSessionManagerDisposer(
  manager: object,
  dispose: AcpSessionManagerDisposer,
): void {
  ACP_SESSION_MANAGER_DISPOSERS.set(manager, dispose);
}

export async function disposeAcpSessionManagerInstance(
  manager: object,
  reason: string,
): Promise<void> {
  const dispose = ACP_SESSION_MANAGER_DISPOSERS.get(manager);
  if (!dispose) {
    throw new Error("ACP session manager disposer unavailable");
  }
  await dispose(reason);
}
