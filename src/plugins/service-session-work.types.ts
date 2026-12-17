export type PluginServiceSessionWorkContextV1 = {
  readonly target: Readonly<{
    agentId: string;
    sessionKey: string;
    sessionId: string;
    lifecycleRevision?: string;
  }>;
  readonly signal: AbortSignal;
  readonly nativeWebSearch?: true;
  assertCurrent: () => void;
};

export type PluginServiceSessionWorkV1 = {
  readonly version: 1;
  withCurrent: <T>(
    input: { agentId: string; sessionKey: string; toolName: string },
    work: (context: PluginServiceSessionWorkContextV1) => Promise<T>,
  ) => Promise<T>;
  admit: (input: {
    id: string;
    agentId: string;
    sessionKey: string;
    toolName: string;
    delegatedTools?: readonly string[];
    nativeWebSearch?: true;
  }) => Promise<{ recoverable: boolean; target: PluginServiceSessionWorkContextV1["target"] }>;
  run: <T>(
    id: string,
    work: (context: PluginServiceSessionWorkContextV1) => Promise<T>,
    options?: { foreground?: true },
  ) => Promise<
    | { status: "completed"; value: T }
    | { status: "unavailable"; reason: string; retryAfterMs?: number }
  >;
};
