export type SubagentLaunchAuthorization = {
  modelOverride: {
    provider?: string;
    model: string;
  };
};

export function applySubagentLaunchAuthorization(
  request: Record<string, unknown>,
  authorization?: SubagentLaunchAuthorization,
): Record<string, unknown> {
  const modelOverride = authorization?.modelOverride;
  if (!modelOverride) {
    return request;
  }
  return {
    ...request,
    ...(modelOverride.provider ? { provider: modelOverride.provider } : {}),
    model: modelOverride.model,
  };
}
