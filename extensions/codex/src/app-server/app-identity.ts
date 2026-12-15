export function codexAppIdentityKey(id: string): string {
  return id.replace(/^connector_([a-f0-9]{32})$/, "asdk_app_$1");
}

export function findCodexAppById<App extends { id: string }>(
  apps: readonly App[],
  id: string,
): App | undefined {
  return (
    apps.find((app) => app.id === id) ??
    apps.find((app) => codexAppIdentityKey(app.id) === codexAppIdentityKey(id))
  );
}
