export function isOpenClawIdEnabled(config: { enabled?: boolean } | undefined): boolean {
  return config?.enabled === true;
}

/** The protocol for new setups and upgrades. A linked claw keeps the protocol it was linked with. */
export function offeredOpenClawIdProtocol(
  config: { protocol?: "v1" | "v2" } | undefined,
): "v1" | "v2" {
  return config?.protocol ?? "v2";
}
