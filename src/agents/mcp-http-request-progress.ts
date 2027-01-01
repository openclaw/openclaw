const requestProgress = Symbol("mcpHttpRequestProgress");
type RequestProgress = { started?: boolean; receivedResponse?: boolean };
type McpRequestInit = RequestInit & { [requestProgress]?: RequestProgress };

export function trackMcpHttpRequest(init: RequestInit) {
  const progress: RequestProgress = {};
  return { init: { ...init, [requestProgress]: progress }, progress };
}

export function beginMcpHttpRequest(init?: McpRequestInit) {
  const progress = init?.[requestProgress];
  if (progress) {
    progress.started ??= false;
  }
  return progress;
}
