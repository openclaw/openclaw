export function isOpenClawIdEnabled(config: { enabled?: boolean } | undefined): boolean {
  return config?.enabled === true;
}
