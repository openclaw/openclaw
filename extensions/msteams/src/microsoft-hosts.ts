export const GRAPH_HOSTS = [
  "graph.microsoft.com",
  "graph.microsoft.us",
  "dod-graph.microsoft.us",
  "graph.microsoft.de",
  "graph.microsoft.cn",
] as const;

export function isGraphHost(host: string): boolean {
  return GRAPH_HOSTS.some((graphHost) => host === graphHost || host.endsWith(`.${graphHost}`));
}

export const SHAREPOINT_HOSTS = [
  "sharepoint.com",
  "sharepoint.us",
  "sharepoint.de",
  "sharepoint.cn",
  "sharepoint-df.com",
] as const;

const BOT_FRAMEWORK_MEDIA_AUTH_HOSTS: Readonly<Record<string, readonly string[]>> = {
  "api.botframework.com": ["api.botframework.com", "botframework.com", "smba.trafficmanager.net"],
  "api.botframework.azure.cn": ["botframework.azure.cn"],
};

export function resolveMSTeamsMediaAuthHosts(scopes: {
  botScope: string;
  graphScope: string;
}): string[] {
  return [
    ...(BOT_FRAMEWORK_MEDIA_AUTH_HOSTS[new URL(scopes.botScope).hostname] ?? []),
    new URL(scopes.graphScope).hostname,
  ];
}
